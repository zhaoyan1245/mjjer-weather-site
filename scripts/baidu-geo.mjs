#!/usr/bin/env node
// 百度地图核验景区坐标 / AOI 边界
// 用法：
//   source secrets/baidu-map.env
//   node scripts/baidu-geo.mjs 西樵山景区
//   node scripts/baidu-geo.mjs --scan=5A --limit=30
//
// 关键：百度返回 BD09，站内库坐标是 WGS84，比较前必须转换，
// 否则 500~600m 的系统偏差会把正常坐标判成"偏 1km"。
'use strict';

const AK = process.env.BAIDU_AK || '';
if (!AK) { console.error('缺少 BAIDU_AK：先 source secrets/baidu-map.env'); process.exit(2); }

const X_PI = (Math.PI * 3000) / 180;
function outOfChina(lon, lat) { return lon < 72.004 || lon > 137.8347 || lat < 0.8293 || lat > 55.8271; }

function bd09ToGcj02(bdLon, bdLat) {
  const x = bdLon - 0.0065, y = bdLat - 0.006;
  const z = Math.sqrt(x * x + y * y) - 0.00002 * Math.sin(y * X_PI);
  const th = Math.atan2(y, x) - 0.000003 * Math.cos(x * X_PI);
  return [z * Math.cos(th), z * Math.sin(th)];
}
function tLat(x, y) {
  let r = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  r += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
  r += ((20 * Math.sin(y * Math.PI) + 40 * Math.sin((y / 3) * Math.PI)) * 2) / 3;
  r += ((160 * Math.sin((y / 12) * Math.PI) + 320 * Math.sin((y * Math.PI) / 30)) * 2) / 3;
  return r;
}
function tLon(x, y) {
  let r = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  r += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
  r += ((20 * Math.sin(x * Math.PI) + 40 * Math.sin((x / 3) * Math.PI)) * 2) / 3;
  r += ((150 * Math.sin((x / 12) * Math.PI) + 300 * Math.sin((x / 30) * Math.PI)) * 2) / 3;
  return r;
}
function gcj02ToWgs84(lon, lat) {
  if (outOfChina(lon, lat)) return [lon, lat];
  const a = 6378245.0, ee = 0.00669342162296594323;
  let dLat = tLat(lon - 105, lat - 35), dLon = tLon(lon - 105, lat - 35);
  const rad = (lat / 180) * Math.PI;
  let magic = Math.sin(rad); magic = 1 - ee * magic * magic;
  const sq = Math.sqrt(magic);
  dLat = (dLat * 180) / (((a * (1 - ee)) / (magic * sq)) * Math.PI);
  dLon = (dLon * 180) / ((a / sq) * Math.cos(rad) * Math.PI);
  return [lon - dLon, lat - dLat];
}
const bd09ToWgs84 = (lon, lat) => { const g = bd09ToGcj02(lon, lat); return gcj02ToWgs84(g[0], g[1]); };

function distKm(lat1, lon1, lat2, lon2) {
  const R = 6371, d = Math.PI / 180;
  const x = (lon2 - lon1) * d * Math.cos(((lat1 + lat2) / 2) * d);
  const y = (lat2 - lat1) * d;
  return Math.hypot(x, y) * R;
}

/* 配额闸门：百度个人认证地点检索日配额约 100 次，默认留 10 次余量；
   一旦本进程调用数触顶立刻抛错，避免把账号日配额吃满触发风控短信。 */
const BUDGET = Number(process.env.BAIDU_BUDGET || 90);
let used = 0;
function spend(what) {
  if (++used > BUDGET) {
    throw new Error(`本轮已用 ${used - 1} 次百度配额，达到自设上限 ${BUDGET}，主动停止（余量留给明日）`);
  }
  if (used === Math.ceil(BUDGET * 0.8)) {
    process.stderr.write(`[baidu] 已用 ${used}/${BUDGET} 次（80%），注意收敛\n`);
  }
}

async function jget(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'weather-mjjer-scenic/1.0' } });
  const j = await r.json();
  if (j.status !== 0) throw new Error(`百度 status=${j.status} ${j.message || ''}`);
  return j;
}

async function searchPoi(kw, city) {
  const q = new URLSearchParams({ query: kw, region: city || '全国', output: 'json', scope: '2', page_size: '10', ak: AK });
  spend('search');
  const j = await jget('https://api.map.baidu.com/place/v2/search?' + q);
  return (j.results || []).map((o) => {
    const [lon, lat] = bd09ToWgs84(o.location.lng, o.location.lat);
    return { name: o.name, addr: o.address || '', tag: o.detail_info && o.detail_info.tag, lon, lat, uid: o.uid };
  });
}

/* 取 POI 的边界多边形（BD09），转 WGS84 */
async function poiBoundary(uid) {
  const q = new URLSearchParams({ uid, scope: '2', output: 'json', ak: AK });
  spend('detail');
  const j = await jget('https://api.map.baidu.com/place/v2/detail?' + q);
  const info = (j.result && j.result.detail_info) || {};
  const b = info.boundary || info.geo || null;
  if (!b) return null;
  /* 格式："lng,lat|lng,lat|..." 或 "lng,lat;" */
  const raw = String(b).split(/[|;]/).map((s) => s.trim()).filter(Boolean);
  const pts = raw.map((s) => s.split(',').map(Number)).filter((p) => p.length === 2 && isFinite(p[0]) && isFinite(p[1]));
  return pts.length >= 3 ? pts.map(([lon, lat]) => bd09ToWgs84(lon, lat)) : null;
}

function inPoly(lon, lat, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    const hit = yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (hit) inside = !inside;
  }
  return inside;
}

async function checkOne(name, dbRow) {
  const city = dbRow ? String(dbRow.city || dbRow.province || '').replace(/(省|自治区|维吾尔|壮族|回族|特别行政区|市)$/g, '') : '';
  let list = [];
  try { list = await searchPoi(name, city); } catch (e) { return { name, err: e.message }; }
  if (!list.length) { try { list = await searchPoi(name, ''); } catch (e) { return { name, err: e.message }; } }
  if (!list.length) return { name, err: '百度无结果' };

  /* POI 选优不能只按距离：全国搜出来的最近点常是「管委会」「规划局」「停车场」。
     名字命中景区本体 +100，附属机构 -50，旅游类 tag +30，距离每 20km 再扣 1 分。 */
  const core0 = String(name).replace(/(风景名胜区|旅游景区|旅游区|风景区|景区|旅游度假区|度假区)$/,'');
  /* 「福鼎太姥山旅游区」在百度里叫「太姥山」，去掉县级地名前缀再比一次 */
  const cores = core0.length > 4 ? [core0, core0.slice(2)] : [core0];
  const core = cores[cores.length - 1];
  const NUIS = ['管委会', '管理委员会', '管理局', '规划局', '办事处', '居委会', '村委会', '公司',
    '停车场', '售票', '入口', '出口', '大门', '游客中心', '派出所', '公交', '地铁', '卫生院'];
  const scored = list.map((p) => {
    let sc = 0;
    const SUF = /^(风景名胜区|旅游景区|旅游区|风景区|景区|旅游度假区|度假区|国家森林公园|森林公园|地质公园)$/;
    let hitScore = -40;
    for (const c of cores) {
      if (p.name === c) { hitScore = Math.max(hitScore, 120); continue; }
      if (p.name.startsWith(c) && SUF.test(p.name.slice(c.length))) { hitScore = Math.max(hitScore, 95); continue; }
      if (p.name.startsWith(c)) hitScore = Math.max(hitScore, 15);
      else if (p.name.includes(c)) hitScore = Math.max(hitScore, 0);
    }
    sc += hitScore;
    if (/宫|庙|寺|祠|村|镇|乡|街|路|桥|塔|亭|碑/.test(p.name.slice(core.length))) sc -= 30;
    if (/索道|缆车|观光|酒店|宾馆|餐厅|商店|车站|停车场|码头|游客|博物馆|纪念馆/.test(p.name)) sc -= 45;
    if (NUIS.some((x) => p.name.includes(x))) sc -= 50;
    if (p.tag && /风景|旅游|景点|公园|名胜/.test(p.tag)) sc += 30;
    const dist = dbRow ? distKm(dbRow.lat, dbRow.lon, p.lat, p.lon) : null;
    if (dist != null) sc -= dist / 20;
    return { ...p, dist, sc };
  });
  scored.sort((a, b) => b.sc - a.sc);
  const best = scored[0];

  let inAoi = null;
  try {
    const poly = await poiBoundary(best.uid);
    if (poly && dbRow) inAoi = inPoly(dbRow.lon, dbRow.lat, poly);
  } catch (e) { /* 边界拿不到不影响主结论 */ }

  return { name, best, dist: best.dist, inAoi, poiCount: list.length, province: dbRow && dbRow.province };
}

(async () => {
  const argv = process.argv.slice(2);
  const scan = argv.find((a) => a.startsWith('--scan='));
  const listArg = argv.find((a) => a.startsWith('--list='));

  if (listArg) {
    const fs = await import('node:fs');
    const names = fs.readFileSync(listArg.split('=')[1], 'utf8').split('\n').map((x) => x.trim()).filter(Boolean);
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync('/data/scenic.db', { readOnly: true });
    const out = [];
    let inCnt = 0, outCnt = 0, far = 0;
    for (const n of names) {
      let row = null;
      try { row = db.prepare('SELECT name,province,city,elev,lon,lat FROM scenic WHERE name LIKE ?').get(n); } catch (e) { row = null; }
      const x = await checkOne(row ? row.name : n, row);
      if (x.err) { console.log(n + ' | ' + x.err); continue; }
      const inn = x.inAoi === true ? 'AOI内' : x.inAoi === false ? 'AOI外' : '无边界';
      if (x.inAoi === true) inCnt += 1;
      if (x.inAoi === false) outCnt += 1;
      if (x.dist != null && x.dist >= 3) far += 1;
      out.push({ name: n, dbLon: row && row.lon, dbLat: row && row.lat, bd: [x.best.lon, x.best.lat], poi: x.best.name, dist: x.dist, inAoi: x.inAoi });
      console.log(`${n} | 距 ${x.dist == null ? '-' : x.dist.toFixed(1)}km | ${inn} | ${x.best.name}`);
      await new Promise((s) => setTimeout(s, 250));
    }
    fs.writeFileSync('/data/baidu-geo-result.json', JSON.stringify({ t: Date.now(), rows: out }));
    console.log(`--- ${names.length} 条：AOI内 ${inCnt}，AOI外 ${outCnt}，距离≥3km ${far}`);
    return;
  }

  if (scan) {
    const lim = Number((argv.find((a) => a.startsWith('--limit=')) || '=30').split('=')[1]) || 30;
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync('/data/scenic.db', { readOnly: true });
    const rows = db.prepare("SELECT name,province,city,elev,lon,lat FROM scenic WHERE level=? AND lon IS NOT NULL LIMIT ?").all(scan.split('=')[1], lim);
    let ok = 0, far = 0, noAoi = 0;
    for (const r of rows) {
      const x = await checkOne(r.name, r);
      if (x.err) { console.log(`${r.name} | ${x.err}`); continue; }
      const inn = x.inAoi === true ? 'AOI内' : x.inAoi === false ? 'AOI外' : '无边界';
      if (x.inAoi == null) noAoi += 1;
      if (x.dist != null && x.dist < 2) ok += 1; else far += 1;
      console.log(`${r.name} | 库${r.elev}m | 百度「${x.best.name}」距 ${x.dist == null ? '-' : x.dist.toFixed(1)}km | ${inn}`);
      await new Promise((s) => setTimeout(s, 250));
    }
    console.log(`--- 合计 ${rows.length} 条：<2km ${ok}，≥2km ${far}，无 AOI ${noAoi}`);
    return;
  }

  const names = argv.filter((a) => !a.startsWith('--'));
  if (!names.length) { console.error('用法：node scripts/baidu-geo.mjs <景区名…> 或 --scan=5A --limit=30'); process.exit(1); }

  const { DatabaseSync } = await import('node:sqlite');
  let db = null;
  try { db = new DatabaseSync('/data/scenic.db', { readOnly: true }); } catch (e) { db = null; }

  for (const n of names) {
    let row = null;
    if (db) {
      try { row = db.prepare('SELECT name,province,city,elev,lon,lat FROM scenic WHERE name LIKE ?').get('%' + n + '%'); } catch (e) { row = null; }
    }
    const x = await checkOne(row ? row.name : n, row);
    if (x.err) { console.log(`■ ${n}: ${x.err}`); continue; }
    console.log(`■ ${row ? row.name : n}  库 ${row ? row.elev : '?'}m @${row ? row.lon + ',' + row.lat : '-'}`);
    console.log(`  百度: 「${x.best.name}」${x.best.addr}  WGS84 ${x.best.lon.toFixed(5)},${x.best.lat.toFixed(5)}`);
    console.log(`  距离: ${x.dist == null ? '-' : x.dist.toFixed(1) + 'km'}   AOI: ${x.inAoi === true ? '库坐标在景区边界内 ✓' : x.inAoi === false ? '库坐标在景区边界外 ✗' : '该 POI 无边界'}`);
  }
})();
