#!/usr/bin/env node
'use strict';
/* ============================================================================
 * 景区温度对照探针（只读，不改任何数据）
 *
 * 解决的问题：靠"随机抽一个景点，和天气 App 比一下"来验收，只能得到一句
 *   "差 7 度"。这句话既不能定位，也不能复现——因为分钟级的气温、降级到的源、
 *   走的是哪条海拔订正路线，全都没记下来。
 *
 * 这个脚本把一次"人肉对比"变成一条固定记录：
 *   地点 + 我们给出的值 + 参考站真值 + 走的哪条路 + 和时间序列里的偏差形状
 *
 * 用法（在容器里跑，零依赖，Node 22 原生）：
 *   docker exec weather-node node /app/scripts/probe-sites.js
 *   docker exec weather-node node /app/scripts/probe-sites.js --hist
 *   docker exec weather-node node /app/scripts/probe-sites.js --site=黄山
 *   docker exec weather-node node /app/scripts/probe-sites.js --json
 *
 * 也可以从外面打线上：
 *   BASE=https://weather.mjjer.cn node scripts/probe-sites.js
 *
 * 环境变量：
 *   BASE           接口地址，默认 http://127.0.0.1:80
 *   PROBE_HIST     历史记录文件，默认 $HOME/.wx-probe-history.json
 *   LAPSE          订正用的直减率（℃/100m），默认 0.6，只用于"把参考站折算到目标海拔"
 *   NO_COLOR=1     关掉颜色
 *
 * 判读规则（--hist）：
 *   连续 3 天以上同一地点、同一时段，看差值的"形状"：
 *     · 标准差 < 0.6 且 |均值| > 1.5  → 系统性偏置：公式/参数/限幅错了，改代码
 *     · 标准差 ≥ 1.5                  → 抖动：数据源或降级链问题，改调度/缓存
 *   这个区分比"今天又差 7 度"有用得多——前者能直接定位到某一行。
 * ========================================================================== */

const fs = require('fs');
const os = require('os');
const path = require('path');

const BASE = (process.env.BASE || 'http://127.0.0.1:80').replace(/\/+$/, '');
function histPath() {
  if (process.env.PROBE_HIST) return process.env.PROBE_HIST;
  // 容器里 /data 是挂载卷，重启不丢；没有就退回 HOME
  try { fs.accessSync('/data', fs.constants.W_OK); return '/data/probe-sites.json'; } catch (e) {}
  return path.join(os.homedir(), '.wx-probe-history.json');
}
const HIST_FILE = histPath();
const LAPSE = Number(process.env.LAPSE || 0.6);      // ℃/100m，仅用于折算参考站
const ARG = process.argv.slice(2);
const WANT_JSON = ARG.includes('--json');
const WANT_HIST = ARG.includes('--hist');
const ONLY = (ARG.find((a) => a.startsWith('--site=')) || '').slice(7);
const COLOR = !process.env.NO_COLOR && process.stdout.isTTY;

const C = (n) => (COLOR ? `\x1b[${n}m` : '');
const RED = C(31), GRN = C(32), YEL = C(33), DIM = C(2), RST = C(0);

/* ---------------------------------------------------------------------------
 * 采样点：按"走哪条路"分层，不按"名气"分层。
 * 每一行都要能回答"这个点代表代码里的哪个分支"。
 *
 *   cn/cnElev  中国天气网景区站号，和站点海拔（来自 scenic.js 的 cnElev 表）。
 *              没有站的点给空字符串——它们的意义是覆盖"无真值"那条路。
 * ------------------------------------------------------------------------- */
const SITES = [
  /* —— 路线 0：中国天气网山顶站，站就在目标海拔附近（最容易被限幅砍掉的一档）—— */
  { name: '黄山风景区', lon: 118.18, lat: 30.09, elev: 1860, cn: '101221008', cnElev: 1799, why: '路线0/山顶站(差100m)' },
  /* —— 路线 0：半山站，需要按海拔推到目标（限幅够用的对照）—— */
  { name: '九华山风景区', lon: 117.8, lat: 30.48, elev: 1342, cn: '101221704', cnElev: 567, why: '路线0/半山站(差775m)' },
  /* —— 路线 0：高海拔站，跨度最大的极端值 —— */
  { name: '峨眉山', lon: 103.3683, lat: 29.55, elev: 3079, cn: '101271409', cnElev: 3001, why: '路线0/高海拔(3079m)' },

  /* —— 精修景区但无站：只能靠直减/OM —— */
  { name: '泰山', lon: 117.09, lat: 36.26, elev: 1296, cn: '', cnElev: 0, why: '精修/无站' },
  { name: '华山景区', lon: 110.0895, lat: 34.5654, elev: 348, cn: '', cnElev: 0, why: '名录海拔=山门(348m)' },

  /* —— 纯名录景区：只有坐标和海拔，走路线 B —— */
  { name: '灵山景区', lon: 114.2762, lat: 26.7466, elev: 1298, cn: '', cnElev: 0, why: '名录/纯推算' },
  { name: '天门山景区（张家界武陵源—天门山旅游区）', lon: 110.47, lat: 29.06, elev: 848, cn: '', cnElev: 0, why: '名录/纯推算' },

  /* —— 城市主链路：没有海拔订正，用来确认主链路没被景区逻辑污染 —— */
  { name: '无锡', lon: 120.30, lat: 31.57, elev: 0, cn: '', cnElev: 0, why: '城市/主链路' },

  /* —— 湖泊体系：名录里存的是「景区代表点」，不是水面，两条路各自的风险不同 ——
     青海湖：海拔 3306m，参照刚察站 3301m。若哪天这里冒出 -20℃ 以下，
             基本可以断定是把低价站按直减率推到了高原，而不是真降雪。
     太湖：平原湖，elev≈1m。它守的是另一头——不该被任何海拔逻辑碰到，
           出现「太湖比苏州城区低 5℃」就是岭回归/基准站判错。
     两处都无中国天气网站号（站只扫了 8 个，无湖站），所以它们和泰山一样
     只提供「路径 + 时间序列」，不产生真值差。 */
  { name: '青海湖景区', lon: 100.138, lat: 37.326, elev: 3306, cn: '', cnElev: 0, why: '湖泊/高原(3306m)' },
  { name: '太湖国家湿地公园', lon: 120.357, lat: 31.322, elev: 1, cn: '', cnElev: 0, why: '湖泊/平原(1m)' },
];

/* -------------------------------------------------------------------------- */

const stripTags = (s) => String(s || '').replace(/\u001b\[[0-9;]*m/g, '');
function pad(s, n) {
  const w = [...stripTags(String(s))].reduce((a, ch) => a + (ch.charCodeAt(0) > 127 ? 2 : 1), 0);
  return String(s) + ' '.repeat(Math.max(0, n - w));
}
async function getJSON(url, ms = 25000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) return { __http: r.status };
    return await r.json();
  } catch (e) {
    return { __err: String(e.message || e) };
  } finally { clearTimeout(t); }
}

/* 中国天气网景区站：返回 `var dataSK={...}`，不是合法 JSON */
async function cnStation(code) {
  if (!code) return null;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(`http://d1.weather.com.cn/sk_2d/${code}.html`, {
      signal: ctl.signal,
      headers: {
        Referer: 'http://www.weather.com.cn/',
        'User-Agent': 'Mozilla/5.0 (compatible; wx-probe/1.0)',
      },
    });
    if (!r.ok) return null;
    const txt = await r.text();
    const m = txt.match(/\{[\s\S]*\}/);
    if (!m) return null;
    const d = JSON.parse(m[0]);
    const temp = parseFloat(d.temp);
    if (!isFinite(temp)) return null;
    return { temp, city: d.cityname || '', pressure: Number(d.qy) || null, time: d.time || '', weather: d.weather || '' };
  } catch (e) { return null; }
  finally { clearTimeout(t); }
}

function urlQS(loc) {
  const p = new URLSearchParams({ location: `${loc.lon},${loc.lat}`, scenic: '1', elev: String(loc.elev), name: loc.name });
  return p.toString();
}

/* 一次探测：一条记录，包含"值"和"路" */
async function probe(site) {
  const rec = { at: Date.now(), ...site, ok: false };
  const j = await getJSON(`${BASE}/api?${urlQS(site)}`);
  if (j && j.__http) { rec.err = 'HTTP ' + j.__http; return rec; }
  if (j && j.__err) { rec.err = j.__err; return rec; }
  if (!j || !j.now) { rec.err = (j && j.code) || 'no data'; return rec; }

  const n = j.now;
  const f = n.elevFuse || {};
  Object.assign(rec, {
    ok: true,
    temp: n.temp,
    feels: n.feelsLike,
    source: j.source,
    partial: j.partial || '',
    degraded: !!j.degraded,
    elevMode: n.elevMode || '',
    elevNote: n.elevNote || '',
    srcTemp: n.srcTemp,
    elevBase: n.elevBase,
    elevAdj: n.elevAdj,
    stTemp: f.stTemp != null ? f.stTemp : null,
    stElev: f.stElev != null ? f.stElev : null,
    pick: f.pick != null ? f.pick : null,
    spread: f.spread != null ? f.spread : null,
    stale: !!j.stale || !!j.cached,
  });

  /* 参考值：优先用站点实测；站不在目标海拔上就按直减率折算过去 */
  const st = await cnStation(site.cn);
  if (st) {
    const dElev = (site.elev || 0) - (site.cnElev || 0);
    rec.cnTemp = st.temp;
    rec.cnTime = st.time;
    rec.cnPressure = st.pressure;
    rec.dElev = dElev;
    rec.refTemp = Math.round((st.temp - LAPSE * dElev / 100) * 10) / 10;
    rec.diff = Math.round((n.temp - rec.refTemp) * 10) / 10;
    rec.diffRaw = Math.round((n.temp - st.temp) * 10) / 10;
  }
  return rec;
}

/* 入口一致性：同一个景区，中文搜索和拼音搜索给出的海拔是不是同一个 */
async function entryCheck() {
  const out = [];
  const cases = [
    { q: '峨眉山', py: 'emeishan' },
    { q: '泰山', py: 'taishan' },
    { q: '华山', py: 'huashan' },
    { q: '黄山', py: 'huangshan' },
  ];
  for (const c of cases) {
    const [a, b] = await Promise.all([
      getJSON(`${BASE}/api?search=${encodeURIComponent(c.q)}`),
      getJSON(`${BASE}/api?py=${c.py}`),
    ]);
    const pick = (j) => {
      const l = (j && j.list) || [];
      return l.find((x) => x.fromDb || x.kind === 'scenic') || l[0] || null;
    };
    const A = pick(a), B = pick(b);
    if (!A || !B) continue;
    out.push({
      q: c.q,
      zh: { name: A.name, elev: A.elev, lon: A.lon, lat: A.lat },
      py: { name: B.name, elev: B.elev, lon: B.lon, lat: B.lat },
      dElev: (B.elev || 0) - (A.elev || 0),
      elevMismatch: A.elev !== B.elev,
      coordMismatch: Math.abs((A.lat || 0) - B.lat) > 0.01 || Math.abs((A.lon || 0) - B.lon) > 0.01,
    });
  }
  return out;
}

function verdict(rec) {
  if (!rec.ok || rec.diff == null) return null;
  const a = Math.abs(rec.diff);
  if (a > 5) return 'ERR';
  if (a > 2) return 'WARN';
  return 'OK';
}

function loadHist() {
  try { return JSON.parse(fs.readFileSync(HIST_FILE, 'utf8')) || {}; } catch (e) { return {}; }
}
function saveHist(h) {
  try { fs.writeFileSync(HIST_FILE, JSON.stringify(h)); } catch (e) { /* 记不下来不影响主流程 */ }
}
const dayKey = (ts) => new Date(ts + 8 * 3600e3).toISOString().slice(0, 10);

async function main() {
  const sites = ONLY ? SITES.filter((s) => s.name.includes(ONLY)) : SITES;
  if (!sites.length) { console.error('没有匹配的地点：' + ONLY); process.exit(2); }

  const recs = [];
  for (const s of sites) recs.push(await probe(s));

  const hist = loadHist();
  for (const r of recs) {
    if (!r.ok) continue;
    (hist[r.name] = hist[r.name] || []).push({
      day: dayKey(r.at), at: r.at, temp: r.temp, ref: r.refTemp, diff: r.diff,
      src: r.source, mode: r.elevMode,
    });
    hist[r.name] = hist[r.name].slice(-120);
  }
  saveHist(hist);

  if (WANT_JSON) { console.log(JSON.stringify({ at: Date.now(), base: BASE, recs }, null, 2)); return; }

  if (WANT_HIST) { printHist(hist, sites); return; }

  /* ---------- 主表 ---------- */
  console.log('');
  console.log(`${DIM}探针 ${BASE}  ${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}${RST}`);
  console.log('');
  console.log(DIM + pad('地点', 26) + pad('我们', 7) + pad('参考', 7) + pad('差', 7)
    + pad('源', 10) + pad('路线', 9) + '说明' + RST);
  console.log(DIM + '─'.repeat(96) + RST);

  for (const r of recs) {
    if (!r.ok) {
      console.log(pad(r.name, 26) + RED + pad('失败', 21) + RST + (r.err || ''));
      continue;
    }
    const v = verdict(r);
    const col = v === 'ERR' ? RED : v === 'WARN' ? YEL : v === 'OK' ? GRN : DIM;
    const mark = v === 'ERR' ? '✗' : v === 'WARN' ? '△' : v === 'OK' ? '✓' : ' ';
    const ours = r.temp != null ? r.temp.toFixed(1) + '℃' : '—';
    const ref = r.refTemp != null ? r.refTemp.toFixed(1) + '℃' : '无真值';
    const diff = r.diff != null ? (r.diff > 0 ? '+' : '') + r.diff.toFixed(1) : '—';
    console.log(
      pad(r.name.length > 12 ? r.name.slice(0, 11) + '…' : r.name, 26)
      + pad(ours, 7)
      + pad(ref, 7)
      + col + pad(mark + ' ' + diff, 8) + RST
      + pad(r.source || '', 11)
      + pad(r.elevMode || '', 9)
      + DIM + r.elevNote.slice(0, 40) + RST
    );
  }

  /* ---------- 路径覆盖 ---------- */
  const modes = {};
  for (const r of recs) if (r.ok) modes[r.elevMode || '?'] = (modes[r.elevMode || '?'] || 0) + 1;
  console.log('');
  console.log(DIM + '路径覆盖：' + Object.entries(modes).map(([k, v]) => `${k}×${v}`).join('  ') + RST);

  /* ---------- 入口一致性 ---------- */
  const ec = await entryCheck();
  const bad = ec.filter((x) => x.elevMismatch);
  if (ec.length) {
    console.log('');
    console.log(DIM + '入口一致性（中文搜索 vs 拼音搜索）：' + RST);
    for (const x of ec) {
      const dT = Math.abs(x.dElev) * 0.6 / 100;
      const tag = x.elevMismatch
        ? RED + `✗ 海拔差 ${x.dElev} m ≈ ${dT.toFixed(1)}℃` + RST
        : (x.coordMismatch ? YEL + '△ 海拔一致、坐标略有出入' + RST : GRN + '✓' + RST);
      console.log(`  ${pad(x.q, 8)} 中文 ${pad(x.zh.elev, 6)} 拼音 ${pad(x.py.elev, 6)} ${tag}`);
    }
    if (bad.length) console.log(YEL + `  → ${bad.length} 个景区用拼音搜和用汉字搜，落到的海拔不同；同一座山会报出两个温度` + RST);
  }

  /* ---------- 结语 ---------- */
  const errs = recs.filter((r) => verdict(r) === 'ERR');
  console.log('');
  if (errs.length) {
    console.log(RED + `${errs.length} 个点偏差 >5℃，且都走了 ${errs.map((r) => r.elevMode).join('/')} 路线。` + RST);
    console.log(DIM + '  若 elevMode=cn 却偏这么多，先查 scenic-temp.js 里 clampByElev 的限幅。' + RST);
    console.log(DIM + '  若 elevMode=fuse 且 elevBase 很小，查传上来的 elev 是不是山门海拔。' + RST);
  } else {
    console.log(GRN + '本轮全部在 2℃ 以内（或无可比真值）。' + RST);
  }
  console.log(DIM + `历史已追加：${HIST_FILE}（跑三天后执行 --hist 看偏差形状）` + RST);
  console.log('');
}

function printHist(hist, sites) {
  console.log('');
  for (const s of sites) {
    const rows = (hist[s.name] || []).filter((r) => r.diff != null);
    if (!rows.length) { console.log(`${pad(s.name, 24)} ${DIM}还没有可比对的历史${RST}`); continue; }
    const byDay = {};
    for (const r of rows) (byDay[r.day] = byDay[r.day] || []).push(r);
    const days = Object.keys(byDay).sort();
    console.log(`${pad(s.name, 24)} ${DIM}${s.why}${RST}`);
    for (const d of days) {
      const v = byDay[d].map((x) => x.diff);
      const avg = v.reduce((a, b) => a + b, 0) / v.length;
      const bar = '█'.repeat(Math.min(30, Math.round(Math.abs(avg) * 3)));
      const col = Math.abs(avg) > 5 ? RED : Math.abs(avg) > 2 ? YEL : GRN;
      console.log(`  ${d}  ${col}${pad((avg > 0 ? '+' : '') + avg.toFixed(1) + '℃', 8)}${bar}${RST} ${DIM}${byDay[d][0].src}/${byDay[d][0].mode}${RST}`);
    }
    if (days.length >= 2) {
      const all = rows.map((x) => x.diff);
      const mean = all.reduce((a, b) => a + b, 0) / all.length;
      const sd = Math.sqrt(all.reduce((a, b) => a + (b - mean) ** 2, 0) / all.length);
      let msg;
      if (Math.abs(mean) > 1.5 && sd < 0.6) msg = RED + `系统性偏置（均值 ${mean.toFixed(1)}，标准差 ${sd.toFixed(1)}）→ 改算法/参数，不是数据源问题` + RST;
      else if (sd >= 1.5) msg = YEL + `抖动（标准差 ${sd.toFixed(1)}）→ 查数据源与降级链` + RST;
      else msg = GRN + `稳定在 ±${Math.abs(mean).toFixed(1)}℃ 内（标准差 ${sd.toFixed(1)}）` + RST;
      console.log('  ' + msg);
    }
    console.log('');
  }
}

main().catch((e) => { console.error('[probe]', e && e.stack || e); process.exit(1); });
