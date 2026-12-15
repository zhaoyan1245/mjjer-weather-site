#!/usr/bin/env node
'use strict';
/* ================= 海拔契约回归测试 =================
 *
 * 起因：12-13 那次「点山脚档，主卡还是山顶 6.1℃」不是算错了，是**口径断了**——
 * 彩云不认 elev、bundle 缓存键漏了海拔维、剖面基准钉在山顶。单独看每条链路都对，
 * 只有连续切档才暴露。所以这里不校验「多少度」（那要跟实测比），只校验
 * **同一份数据在不同接口、不同档位之间是否自洽**，这才是能自动跑的判据。
 *
 * 断言：
 *   A. now.elevAdj 必须等于本次请求的档位（±40 m）——这次 bug 的正面拦截
 *   B. 主卡温度与剖面里同海拔那个点的温度差 < 0.6℃
 *   C. 相邻档：越低越暖；100 m 落差不低于 0.25℃、不高于 1.1℃
 *   D. 同一 URL 连打两次，关键字段完全一致（缓存键漏维会在这里露出来）
 *   E. 子景点页的 elevAdj 必须等于景点自身海拔，不能被下推逻辑带偏
 *
 * 用法：
 *   node scripts/check-elev-contract.js            # 5 座山全跑
 *   node scripts/check-elev-contract.js --quick    # 只跑三清山
 *   node scripts/check-elev-contract.js --base=http://127.0.0.1:8081
 */

const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const QUICK = args.includes('--quick');
const BASE = (args.find((a) => a.startsWith('--base=')) || '').slice(7)
  || process.env.WX_BASE || 'https://weather.mjjer.cn';

/* 用运行时真实的景区表（BASE_TABLE + scenic-spots.json 合并后），
   不能只读 scenic-spots.json：峨眉山、泰山、衡山这些在内置表里，
   而「金顶」「南天门」的重名恰恰就出在它们之间 */
const SPOTS_FILE = path.join(__dirname, '..', 'server', 'scenic-spots.json');
let table;
try {
  table = require(path.join(__dirname, '..', 'server', 'scenic.js')).scenicTable();
} catch (e) {
  table = JSON.parse(fs.readFileSync(SPOTS_FILE, 'utf8'));
  console.log('[elev-contract] 无法加载运行时景区表，退回 scenic-spots.json：' + e.message);
}

/* 选这 5 座：三清山是本次事故现场（三入口 + 彩云源），黄山/九华山有山顶站，
   天柱山、武功山是低山脚，能把「直减率区间」两头都压到 */
const PICK = ['三清山', '九华山风景区', '天柱山', '武功山景区', '太白山旅游景区'].filter((n) => table[n]);

const fail = [];
const pass = [];
function ok(cond, msg) {
  if (cond) pass.push(msg);
  else fail.push(msg);
}

/* 用 curl 而不是内置 fetch：Node 22 的 fetch 在这台云主机上走 IPv6 会直接 ECONNREFUSED，
   而 curl 走的是系统解析（同一台机器上一直正常）。脚本只做测试，不引额外依赖。 */
const { execFile } = require('child_process');
function curlJson(url, timeout = 45) {
  return new Promise((resolve, reject) => {
    execFile('curl', ['-sS', '--max-time', String(timeout), '-A', 'weather-elev-contract/1.0', url],
      { maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
        if (err) return reject(new Error(err.message));
        try { resolve(JSON.parse(stdout)); } catch (e) { reject(new Error('返回非 JSON：' + stdout.slice(0, 80))); }
      });
  });
}
async function getJson(url, tries = 2) {
  for (let i = 0; i < tries; i++) {
    try {
      return await curlJson(url);
    } catch (e) {
      if (i === tries - 1) throw e;
      await new Promise((z) => setTimeout(z, 800));
    }
  }
}

const q = (o) => Object.keys(o).map((k) => k + '=' + encodeURIComponent(o[k])).join('&');

function centerOf(info) {
  const n = (info.spots && info.spots.length) || 1;
  const lat = (info.spots || []).reduce((a, x) => a + x.lat, 0) / n;
  const lon = (info.spots || []).reduce((a, x) => a + x.lon, 0) / n;
  return { lat: lat.toFixed(4), lon: lon.toFixed(4) };
}

/* 剖面里的温度：先找 ±60m 内的实体点，找不到就按首尾线性插值。
   剖面只画「山脚 / 各景点 / 山顶」几个关键点，山腰档常常没有实体点，
   硬要求存在只会产生假失败（天柱山 962m 就是这种情况）。 */
function tempAt(profile, elev) {
  const pts = ((profile && profile.points) || [])
    .filter((p) => isFinite(Number(p.temp)) && isFinite(Number(p.elev)))
    .map((p) => ({ elev: Number(p.elev), temp: Number(p.temp) }))
    .sort((a, b) => a.elev - b.elev);
  if (!pts.length) return null;
  const near = pts.find((p) => Math.abs(p.elev - elev) <= 60);
  if (near) return { temp: near.temp, elev: near.elev, interp: false };
  if (elev <= pts[0].elev) return { temp: pts[0].temp, elev: pts[0].elev, interp: true };
  const last = pts[pts.length - 1];
  if (elev >= last.elev) return { temp: last.temp, elev: last.elev, interp: true };
  for (let i = 1; i < pts.length; i++) {
    if (pts[i].elev >= elev) {
      const a = pts[i - 1];
      const b = pts[i];
      const w = (elev - a.elev) / (b.elev - a.elev);
      return { temp: Number((a.temp + (b.temp - a.temp) * w).toFixed(2)), elev, interp: true };
    }
  }
  return null;
}

/* OM 在 200m 的模型值：整条剖面整体偏移时，梯度断言（C）抓不到——
   三清山那次「397m 21.7℃ vs 县城 12℃」的梯度 0.56℃/100m 完全正常，
   因为整条线被彩云的谷地值抬高了 8℃。所以要有绝对锚。 */
async function omAt(lat, lon, elev) {
  const j = await curlJson('https://api.open-meteo.com/v1/forecast?latitude=' + lat + '&longitude=' + lon
    + '&elevation=' + elev + '&current=temperature_2m&timezone=Asia%2FShanghai');
  return j && j.current && isFinite(Number(j.current.temperature_2m)) ? Number(j.current.temperature_2m) : null;
}

async function checkOne(name) {
  const info = table[name];
  const { lat, lon } = centerOf(info);
  const summit = info.elev;

  /* 先拿三档：山顶 / 山腰 / 最低山脚 */
  const base = await getJson(`${BASE}/api?${q({ landscape: '1', name, lat, lon, elev: summit })}`);
  const ev = (base.scenic && base.scenic.elevs) || {};
  const feet = (ev.feet || []).map((f) => Number(f.elev)).filter((x) => x > 0);
  const tiers = [
    { label: '山顶', elev: Number(ev.summit || summit) },
    { label: '山腰', elev: Number(ev.median || 0) },
    { label: '山脚', elev: feet.length ? Math.min.apply(null, feet) : Number(ev.footElev || 0) },
  ].filter((t) => t.elev > 0);

  const rows = [];
  for (const t of tiers) {
    const url = `${BASE}/api?${q({ location: lon + ',' + lat, elev: t.elev, name, scenic: '1' })}`;
    const d1 = await getJson(url);
    const now1 = d1.now || {};
    const land = await getJson(`${BASE}/api?${q({ landscape: '1', name, lat, lon, elev: t.elev })}`);

    /* A：口径标签 */
    const adj = Number(now1.elevAdj);
    ok(isFinite(adj) && Math.abs(adj - t.elev) <= 40,
      `${name}/${t.label} ${t.elev}m · elevAdj=${now1.elevAdj} 必须是 ${t.elev}±40`);

    /* B：主卡 vs 剖面同海拔 */
    const pt = tempAt(land.profile, t.elev);
    const nt = Number(now1.temp);
    if (pt) {
      const tol = pt.interp ? 0.9 : 0.6;
      ok(Math.abs(nt - pt.temp) < tol,
        `${name}/${t.label} · 主卡 ${nt}℃ 与剖面 ${pt.elev}m 处 ${pt.temp}℃${pt.interp ? '(插值)' : ''} 差 <${tol}（实际 ${Math.abs(nt - pt.temp).toFixed(2)}）`);
    } else {
      ok(false, `${name}/${t.label} · 剖面为空，无法对照 ${t.elev}m`);
    }

    /* D：缓存一致性 */
    const d2 = await getJson(url);
    const now2 = d2.now || {};
    ok(now2.temp === now1.temp && String(now2.elevAdj) === String(now1.elevAdj),
      `${name}/${t.label} · 二次请求一致（${now1.temp}/${now1.elevAdj} vs ${now2.temp}/${now2.elevAdj}）`);

    rows.push({ ...t, temp: nt, adj });
  }

  /* C：档间梯度 */
  const desc = rows.slice().sort((a, b) => b.elev - a.elev);
  for (let i = 1; i < desc.length; i++) {
    const hi = desc[i - 1];
    const lo = desc[i];
    const dE = hi.elev - lo.elev;
    if (dE < 200) continue;
    const dT = lo.temp - hi.temp;
    const per100 = (dT / dE) * 100;
    ok(dT > 0 && per100 >= 0.25 && per100 <= 1.1,
      `${name} · ${lo.label}${lo.elev}m 比 ${hi.label}${hi.elev}m 暖 ${dT.toFixed(1)}℃，`
      + `折合 ${per100.toFixed(2)}℃/100m 落在 0.25~1.1`);
  }

  /* F：绝对锚——最低档的温度不能被整体抬高 */
  const low = rows.reduce((a, b) => (b.elev < a.elev ? b : a), rows[0]);
  if (low && low.elev > 0) {
    const base200 = await omAt(lat, lon, 200).catch(() => null);
    if (base200 != null) {
      const expect = base200 + (200 - low.elev) * 0.0065;
      ok(Math.abs(low.temp - expect) <= 4,
        `${name} · 最低档 ${low.elev}m 实测 ${low.temp}℃ 与「OM 200m ${base200.toFixed(1)}℃ + 直减」推算 ${expect.toFixed(1)}℃ 差 ≤4`
        + `（实际 ${Math.abs(low.temp - expect).toFixed(1)}，超出说明整条剖面被整体抬高/压低）`);
    }
  }

  /* E：子景点口径 */
  const sp = (info.spots || []).filter((s) => Number(s.elev) > 0 && Number(s.elev) < summit - 200)[0];
  if (sp) {
    const d = await getJson(`${BASE}/api?${q({ location: sp.lon + ',' + sp.lat, elev: sp.elev, name: sp.name, scenic: '1' })}`);
    const a = Number((d.now || {}).elevAdj);
    ok(isFinite(a) && Math.abs(a - sp.elev) <= 40,
      `${name}/${sp.name} · 子景点 elevAdj=${a} 必须等于自身 ${sp.elev}±40（不能被下推带偏）`);
  }
}

/* ---------- 子景点归属 ----------
 * 12-13 的现场：峨眉山景区点「金顶」，跳到梵净山「红云金顶」。
 * 根因是子景点匹配「名字长的赢」+ 表里有 3 个「金顶」（峨眉/武当/武功）、2 个「南天门」。
 * 这里把全部重名/互为子串的景点过一遍：带父景区名和只带坐标两种入口都必须回本家。 */
function conflictSpots() {
  const all = [];
  for (const [scenic, info] of Object.entries(table)) {
    for (const sp of (info.spots || [])) {
      if (Number(sp.elev) > 0 && isFinite(Number(sp.lat))) all.push({ scenic, name: sp.name, elev: sp.elev, lat: sp.lat, lon: sp.lon });
    }
  }
  const out = [];
  for (const a of all) {
    const clash = all.some((b) => b !== a
      && (b.name === a.name || b.name.includes(a.name) || a.name.includes(b.name)));
    if (clash) out.push(a);
  }
  return out;
}

async function checkSpots() {
  const list = conflictSpots();
  if (!list.length) return;
  console.log(`[elev-contract] 重名/近名子景点 ${list.length} 个`);
  for (const sp of list) {
    const base = q({ name: sp.name, lat: sp.lat, lon: sp.lon, elev: sp.elev });
    const A = await getJson(`${BASE}/api?landscape=1&${base}&scenic=${encodeURIComponent(sp.scenic)}`).catch(() => null);
    const a = (A && A.scenic) || {};
    ok(a.name === sp.scenic && a.spot === sp.name,
      `${sp.scenic}/${sp.name} · 带父景区入口回本家（实际 ${a.name || '-'}/${a.spot || '-'}）`);
    const B = await getJson(`${BASE}/api?landscape=1&${base}&scenic=1`).catch(() => null);
    const b = (B && B.scenic) || {};
    ok(b.name === sp.scenic,
      `${sp.scenic}/${sp.name} · 仅坐标入口也回本家（实际 ${b.name || '-'}/${b.spot || '-'}）`);
  }
}

/* 雁荡山：全库原生 elev=492（某山谷点），主峰百岗尖 1108m。
   精修表若不生效，山顶温度会偏高 4~5℃，所以单独钉一条。 */
async function checkYandang() {
  const base = q({ name: '雁荡山风景名胜区', lat: 28.3731, lon: 121.0803, elev: 1108 });
  const j = await getJson(`${BASE}/api?landscape=1&${base}`).catch(() => null);
  const s = (j && j.scenic) || {};
  const ev = s.elevs || {};
  ok(String(s.name || '').includes('雁荡'), '雁荡山 · 命中精修条目（实际 ' + (s.name || '-') + '）');
  ok(Math.abs(Number(ev.summit) - 1108) <= 20, '雁荡山 · 主峰 1108±20m（实际 ' + ev.summit + '）');
  ok(Number(ev.summit) - Number(ev.footElev || ev.low || 0) > 800, '雁荡山 · 主峰与山脚落差 >800m（实际 ' + ev.summit + '/' + (ev.footElev || ev.low) + '）');
}

async function main() {
  const list = QUICK ? PICK.slice(0, 1) : PICK;
  console.log(`[elev-contract] ${BASE} · ${list.join(' / ')}`);
  for (const n of list) {
    try {
      await checkOne(n);
    } catch (e) {
      fail.push(`${n} · 请求失败：${e.message}`);
    }
  }
  try { await checkYandang(); } catch (e) { fail.push('雁荡山 · 请求失败：' + e.message); }
  if (!QUICK) {
    try { await checkSpots(); } catch (e) { fail.push('子景点归属 · 请求失败：' + e.message); }
  }
  for (const p of pass) console.log('  ✓ ' + p);
  for (const f of fail) console.log('  ✗ ' + f);
  console.log(`[elev-contract] ${pass.length} 通过 / ${fail.length} 失败`);
  process.exit(fail.length ? 1 : 0);
}

main();
