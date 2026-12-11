'use strict';
/* 景区数据体检 + 修复候选
   —— 只体检、只出候选，绝不自动改库。

   为什么不自动改：本轮实测里，和风 POI 的模糊名匹配把「蒙山景区」（太原）匹到
   晋城「珏山景区」；按 DEM 网格找峰，三清山采到 15km 外的山体（749m，真值 1819m）、
   武当山采到 37km 外（495m）。自动写库等于把「明显错」换成「看着像对、其实错」，
   比现状更难发现。所以这里只产 diff，等人在 admin-tools 里勾选。

   数据落到 $WX_DATA/scenic-audit.json，只保留最近一次结果 + 一份已应用记录。 */

const fs = require('fs');
const path = require('path');
const C = require('./core');
const SD = require('./scenicdb');
const B = require('./cnbbox');

const FILE = () => path.join(C.CFG.dataDir, 'scenic-audit.json');
/* 已核实清单：DEM 也证明它就是低海拔（名字带山但实为低丘/平地景区）的条目。
   周任务 scenic-peaks 写，体检读 —— 不跳过的话这几十条会每周报一次，把真问题淹掉。 */
const VERIFIED = () => path.join(C.CFG.dataDir, 'elev-verified.json');

/* 名字带山体字样、但实际在平地上的，海拔本来就该是几十米 */
const MT = ['山', '峰', '顶', '岳', '岭', '嶂', '尖'];
const FLAT = ['古镇', '园林', '寺', '庙', '街', '村', '园', '佛', '祠', '陵', '墓', '宫',
  '塔', '湖', '洞', '泉', '瀑布', '渡', '港', '桥', '门', '站', '城', '居', '窟', '故里'];

function readJson(p, dft) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return dft; }
}

function writeJson(p, v) {
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p + '.tmp', JSON.stringify(v));
    fs.renameSync(p + '.tmp', p);
    return true;
  } catch (e) { return false; }
}

function isMountainish(name) {
  const n = String(name || '');
  if (!MT.some((k) => n.includes(k))) return false;
  return !FLAT.some((x) => n.includes(x));
}

/* 纯本地体检：不发任何外部请求，毫秒级 */
function audit() {
  const prev = readJson(FILE(), {});
  const verifiedMap = readJson(VERIFIED(), {}) || {};
  const d = SD.open();
  const out = { t: Date.now(), total: 0, bad: [], elevSuspect: [], patched: [], prevBad: 0, applied: prev.applied || [] };
  if (!d) {
    out.err = '景区库打不开';
    writeJson(FILE(), out);
    return out;
  }
  let rows = [];
  try {
    rows = d.prepare('SELECT name,level,province,city,lon,lat,elev FROM scenic').all() || [];
  } catch (e) {
    out.err = '查询失败: ' + e.message;
    writeJson(FILE(), out);
    return out;
  }
  out.total = rows.length;
  /* 人工核定表：{景区名|省份: {elev, peak, note, t}}，本轮修的低海拔景区都记在这里 */
  const manualMap = readJson(path.join(C.CFG.dataDir, 'elev-manual.json'), {}) || {};
  for (const r of rows) {
    const o = SD.checked(r);
    if (o.patched) out.patched.push(o.name);
    if (!o.coordOk) {
      out.bad.push({
        name: o.name, level: o.level || '', province: o.province || '',
        lon: Number(o.lon), lat: Number(o.lat), elev: Number(o.elev) || 0,
        why: '坐标不在' + (B.keyOf(o.province) || '该省') + '范围内',
      });
      continue;
    }
    /* 海拔可疑：山名景区却报出山脚/河谷高度 —— 会让山顶温度高出 8~10℃ */
    const el = Number(o.elev) || 0;
    if (isMountainish(o.name) && el < 300 && (o.level === '5A' || o.level === '4A')) {
      const mk = o.name + '|' + (o.province || '');
      /* 人工核定优先：值来自公开资料的主峰海拔，比 DEM 推算可信，
         既不再进可疑列表，也不允许周任务按 DEM 去覆盖它。 */
      if (manualMap[mk] || manualMap[o.name]) {
        out.manual = (out.manual || 0) + 1;
      } else if (verifiedMap[mk] || verifiedMap[o.name]) {
        out.verified = (out.verified || 0) + 1;   /* 已核实：DEM 也涨不动，不再算可疑 */
      } else {
        out.elevSuspect.push({ name: o.name, level: o.level, province: o.province || '', elev: el });
      }
    }
  }
  out.first = !prev.t;   /* 首次体检只建基线，别把存量 40 条当「新增」发一封告警轰炸 */
  out.prevBad = (prev.bad || []).length;
  out.newBad = out.bad.filter((x) => !(prev.bad || []).some((p) => p.name === x.name));
  writeJson(FILE(), out);
  return out;
}

/* 修复候选：以库坐标为中心开 7×7 网格问 SRTM，取最高点。
   只出候选，不写库。一次最多 limit 条，避免后台请求挂太久。 */
async function peaks(opts = {}) {
  const limit = Math.max(1, Math.min(320, Number(opts.limit) || 12));
  const only = String(opts.only || '').trim();
  const levels = String(opts.levels || '').trim();          /* 例：5A,4A；空=全等级 */
  const a = readJson(FILE(), null) || audit();
  let list = (a.elevSuspect || []).slice();
  if (levels) {
    const want = levels.split(',').map((x) => x.trim()).filter(Boolean);
    list = list.filter((x) => want.includes(x.level));
  }
  if (only) list = list.filter((x) => x.name.includes(only));
  const off = Math.max(0, Number(opts.offset) || 0);
  const skip = !opts.all;   /* all=1 时连已应用过的也算进来（周任务全量重算） */
  if (skip) list = list.filter((x) => !(a.applied || []).some((y) => y.name === x.name));
  list = list.slice(off, off + limit);

  const SPAN = 0.12;
  const N = 7;
  const out = [];
  for (const it of list) {
    const row = SD.get(it.name);
    if (!row || !isFinite(Number(row.lat)) || !isFinite(Number(row.lon))) continue;
    const lat = Number(row.lat);
    const lon = Number(row.lon);
    const pts = [];
    for (let i = 0; i < N; i += 1) {
      for (let j = 0; j < N; j += 1) {
        pts.push([lat + (i / (N - 1) - 0.5) * 2 * SPAN, lon + (j / (N - 1) - 0.5) * 2 * SPAN]);
      }
    }
    const q = pts.map((p) => p[0].toFixed(4) + ',' + p[1].toFixed(4)).join('|');
    let res = null;
    try {
      const r = await fetch('https://api.opentopodata.org/v1/srtm90m?locations=' + q,
        { headers: { 'User-Agent': 'weather-mjjer-scenic-fix/1.0' }, signal: AbortSignal.timeout(20000) });
      res = await r.json();
    } catch (e) {
      out.push({ name: it.name, err: 'DEM 请求失败: ' + String((e && e.message) || e) });
      await new Promise((s) => setTimeout(s, 1200));
      continue;
    }
    let best = null;
    for (const x of (res && res.results) || []) {
      const el = x.elevation;
      if (el == null) continue;
      if (!best || el > best.el) best = { el, lat: x.location.lat, lon: x.location.lng };
    }
    if (!best) {
      out.push({ name: it.name, err: 'DEM 无数据' });
      continue;
    }
    const dKm = Math.round(Math.sqrt(
      ((best.lat - lat) * 111) ** 2 + ((best.lon - lon) * 96) ** 2) * 10) / 10;
    out.push({
      name: it.name, level: it.level, province: it.province,
      old: { lon, lat, elev: Number(row.elev) || 0 },
      next: { lon: Math.round(best.lon * 10000) / 10000, lat: Math.round(best.lat * 10000) / 10000, elev: Math.round(best.el) },
      gain: Math.round(best.el) - (Number(row.elev) || 0),
      moveKm: dKm,
      /* 位移越大越可疑：说明原坐标本身偏了，采到的可能不是这座山 */
      risk: dKm > 8 ? 'high' : (dKm > 4 ? 'mid' : 'low'),
      src: 'SRTM 90m 7×7 网格取峰 ' + new Date().toISOString().slice(0, 10),
    });
    await new Promise((s) => setTimeout(s, 1200));
  }
  return out;
}

/* 应用：只接受明确勾选的条目，逐条记审计 */
function apply(items) {
  const a = readJson(FILE(), {});
  const d = SD.open();
  if (!d) return { ok: false, msg: '景区库打不开' };
  const done = [];
  const fail = [];
  /* 只读连接不能写，关掉后用 node:sqlite 重新开一个写连接 */
  SD.close();
  let w = null;
  try {
    const { DatabaseSync } = require('node:sqlite');
    w = new DatabaseSync(path.join(C.CFG.dataDir, 'scenic.db'));
    w.exec('PRAGMA busy_timeout=8000');
  } catch (e) {
    SD.open();
    return { ok: false, msg: '打开写连接失败: ' + e.message };
  }
  try {
    /* 定位条件：给了 id 就用 id；否则 name(+province)。
       同名景区有 10 多组（天台山/二郎山 跨省重名），只按 name 会一次改掉好几条——
       2026-12-10 就踩过这个坑，21 条被写成同一个坐标。 */
    const upId = w.prepare('UPDATE scenic SET lat=?, lon=?, elev=? WHERE id=?');
    const upNP = w.prepare('UPDATE scenic SET lat=?, lon=?, elev=? WHERE name=? AND province=?');
    const upN = w.prepare('UPDATE scenic SET lat=?, lon=?, elev=? WHERE name=?');
    const cntN = w.prepare('SELECT COUNT(*) AS c FROM scenic WHERE name=?');
    const patchFile = path.join(C.CFG.dataDir, 'scenic-patch.json');
    const patch = readJson(patchFile, {}) || {};
    for (const it of items || []) {
      const la = Number(it.lat);
      const lo = Number(it.lon);
      const el = Number(it.elev);
      if (!it.name || !isFinite(la) || !isFinite(lo) || !isFinite(el)) { fail.push(it.name || '?'); continue; }
      if (Math.abs(la) > 90 || Math.abs(lo) > 180) { fail.push(it.name); continue; }
      try {
        let key = it.name;
        if (it.id != null) {
          upId.run(la, lo, Math.round(el), Number(it.id));
          if (it.province) key = it.name + '|' + it.province;
        } else if (it.province) {
          upNP.run(la, lo, Math.round(el), it.name, it.province);
          key = it.name + '|' + it.province;
        } else {
          const c = (cntN.get(it.name) || {}).c || 0;
          /* 没给 province 又撞名：拒绝改，让它去 admin 里带上省份重来 */
          if (c > 1) { fail.push(it.name + '(重名，需带 province)'); continue; }
          upN.run(la, lo, Math.round(el), it.name);
        }
        /* 同时写进人工校正表：scenic-import 以后重新跑也盖不掉 */
        patch[key] = {
          lon: Math.round(lo * 10000) / 10000,
          lat: Math.round(la * 10000) / 10000,
          elev: Math.round(el),
          note: (it.note || 'admin-tools 人工确认') + ' ' + new Date().toISOString().slice(0, 10),
        };
        done.push(key);
      } catch (e) {
        fail.push(it.name);
      }
    }
    if (done.length) writeJson(patchFile, patch);
    a.applied = (a.applied || []).concat(done.map((n) => ({ name: n, t: Date.now() })));
    writeJson(FILE(), a);
  } finally {
    try { w.close(); } catch (e) { /* 忽略 */ }
    SD.open();
  }
  return { ok: true, done, fail };
}

/* 记「已核实低海拔」：只在 DEM 复核后调用（周任务），命中即可从体检里消失 */
function markVerified(items) {
  const m = readJson(VERIFIED(), {}) || {};
  const t = new Date().toISOString().slice(0, 10);
  let n = 0;
  for (const it of items || []) {
    if (!it || !it.name) continue;
    const key = it.province ? it.name + '|' + it.province : it.name;
    m[key] = { elev: Number(it.elev) || 0, peak: Number(it.peak) || 0, t };
    n += 1;
  }
  writeJson(VERIFIED(), m);
  return { ok: true, n };
}

/* 坐标完全重合检测：两条不同景区被填了同一个经纬度。
 * 这不是「差几十米」的精度问题，而是同一个点被复用——多数是补坐标时同一批
 * 地理编码结果被反复写进不同条目。
 * 危害具体到湖泊：lakebook 按景区坐标去取气温，西溪湿地要是顶着西湖的坐标，
 * 账本里算出来的就是西湖的水温，数字看着正常、其实整条都是别人的。
 * 判定：组内 province|city 出现两种以上 = 跨市错填（cross）；
 *       组内出现同名条目 = 重复录入（sameName）。同城同区的共用点多半是
 *       一个景区群拆成多条（镇江三山那种），只列出、不标记。 */
function dups() {
  const t0 = Date.now();
  const d = SD.open();
  if (!d) return { err: '景区库打不开', total: 0, cross: 0, groups: [], ms: Date.now() - t0 };
  let groups = [];
  try {
    groups = d.prepare('SELECT lon, lat, COUNT(*) c FROM scenic GROUP BY lon, lat HAVING COUNT(*) > 1 ORDER BY c DESC, lon').all() || [];
    for (const g of groups) {
      g.items = d.prepare('SELECT name, level, province, city, county FROM scenic WHERE lon = ? AND lat = ? ORDER BY id').all(g.lon, g.lat) || [];
      const cities = new Set(g.items.map((x) => (x.province || '') + '|' + (x.city || '')));
      const names = new Set(g.items.map((x) => x.name));
      g.cross = cities.size > 1;
      g.sameName = names.size < g.items.length;
      /* 坐标有效位数极少 = 手工粗填的痕迹（119.45,32.21 这种） */
      g.coarse = /^\d+(\.\d{1,2})?$/.test(String(g.lon)) || /^\d+(\.\d{1,2})?$/.test(String(g.lat));
      /* 同一景区群：名字括号里是同一串群名（镇江三山、矮寨·德夯这种），
         它们的坐标本来就该共用一个中心点，不算错 */
      const brackets = g.items.map((x) => {
        const m = String(x.name || '').match(/[（(](.+?)[）)]/);
        return m ? m[1] : '';
      });
      const groupName = brackets[0] || '';
      g.sameGroup = !!groupName && brackets.every((b) => b === groupName);
      /* 除了「括号里群名相同」这一种确定合理的，其余一律待核：
         机器分不清「两个相邻真景点」和「两条抄错坐标的记录」——
         白龟湖和龟山湖坐标一模一样、西湖和西溪共用一个点，
         从字段上看都没有任何异常。宁可全部人工过一遍，也不给假绿灯。 */
      g.suspect = !g.sameGroup;
    }
  } catch (e) { return { err: e.message, total: 0, cross: 0, groups: [], ms: Date.now() - t0 }; }
  return {
    t: Date.now(),
    ms: Date.now() - t0,
    total: groups.length,
    cross: groups.filter((g) => g.suspect).length,
    groups,
  };
}

module.exports = { audit, peaks, apply, isMountainish, markVerified, dups };