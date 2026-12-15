'use strict';
/* 全国 A 级景区库（SQLite，Node 22 内置 node:sqlite，零第三方依赖）
   数据文件：$WX_DATA/scenic.db；库不存在或打不开时静默降级，不影响搜索主流程 */

const fs = require('fs');
const path = require('path');
const C = require('./core');
const B = require('./cnbbox');

let db = null;
let ready = false;

function open() {
  if (ready) return db;
  ready = true;
  try {
    const { DatabaseSync } = require('node:sqlite');
    const p = path.join(C.CFG.dataDir, 'scenic.db');
    if (!fs.existsSync(p)) return (db = null);
    db = new DatabaseSync(p, { readOnly: true });
  } catch (e) {
    db = null;
  }
  return db;
}

/* 人工校正表：库里的坐标错了但机器修不回来的，在这里覆盖，
   每条都要写清楚来源，别让它变成第二份不可信数据。
   文件：$WX_DATA/scenic-patch.json，形如 {"景区名": {"lon":..,"lat":..,"elev":..,"note":".."}} */
let PATCH = null;
let PATCH_MT = 0;
function patches() {
  const p = path.join(C.CFG.dataDir, 'scenic-patch.json');
  try {
    const st = fs.statSync(p);
    if (PATCH && st.mtimeMs === PATCH_MT) return PATCH;
    PATCH = JSON.parse(fs.readFileSync(p, 'utf8')) || {};
    PATCH_MT = st.mtimeMs;
    return PATCH;
  } catch (e) {
    return PATCH || (PATCH = {});
  }
}

/* 给一行加两件事：
   1) 人工校正表里有就用表里的坐标与海拔；
   2) 算 coordOk —— 坐标是否落在它自己声称的省份里。
   coordOk=false 的行，上层不能拿它的经纬度去取天气，否则就是「北京景区报日本天气」。 */
function checked(row) {
  if (!row) return row;
  const o = Object.assign({}, row);
  /* 重名景区用「名字|省份」当 key，先查精确键，再退回老的单名键 */
  const all = patches();
  const pt = all[o.name + '|' + (o.province || '')] || all[o.name];
  /* 坐标与海拔要能分开补：龙虎山、崀山这种「坐标本来就在景区里、只是海拔取了
     山脚值」的条目，只填 elev 就该生效。老逻辑要求 lon/lat 同时存在才应用，
     于是这类补丁静默失效（2026-12 实测踩到）。 */
  if (pt) {
    if (isFinite(Number(pt.lon)) && isFinite(Number(pt.lat))) {
      o.lon = Number(pt.lon);
      o.lat = Number(pt.lat);
    }
    if (Number(pt.elev) > 0) o.elev = Number(pt.elev);
    o.patched = 1;
  }
  o.coordOk = B.plausible(o.province, o.lon, o.lat) ? 1 : 0;
  return o;
}

/* 按名称/别名模糊查，最多 limit 条 */
function find(kw, limit = 6) {
  const d = open();
  if (!d || !kw || String(kw).trim().length < 2) return [];
  try {
    const k = String(kw).trim();
    const q = '%' + k + '%';
    const pre = k + '%';
    /* 排序的三层，顺序不能换：
       ① 匹配质量：完全相同 > 以关键词开头 > 别名完全相同 > 只是包含。
          "泰山" 必须让 "泰山景区"（开头匹配）压过 "西泰山"（只是包含），
          否则一个 4A 会盖住真正的 5A。
       ② A 级：5A > 4A > 未定级。
       ③ rank ASC：库里的 rank 是 1=5A、2=4A、0=未定级，和等级同向，
          原来写成 rank DESC 正好把 4A 顶到前面，这是「泰山显示 4A」的根因。
       末位用 name 长度兜底，让更短更通用的名字排在前面。 */
    const rows = d.prepare(
      'SELECT name,alias,level,province,city,county,lon,lat,elev,foot_name,foot_elev,foot_src,hf_key,spots ' +
      'FROM scenic WHERE name LIKE ? OR alias LIKE ? ' +
      'ORDER BY ' +
      'CASE WHEN name = ? THEN 0 WHEN name LIKE ? THEN 1 WHEN alias = ? THEN 2 ELSE 3 END, ' +
      "CASE level WHEN '5A' THEN 0 WHEN '4A' THEN 1 ELSE 2 END, " +
      'rank ASC, length(name) ASC LIMIT ?'
    ).all(q, q, k, pre, k, limit) || [];
    return rows.map(checked);
  } catch (e) {
    return [];
  }
}

function get(name) {
  const d = open();
  if (!d || !name) return null;
  try {
    return checked(d.prepare('SELECT * FROM scenic WHERE name = ? LIMIT 1').get(String(name)) || null);
  } catch (e) {
    return null;
  }
}

function count() {
  const d = open();
  if (!d) return 0;
  try {
    const r = d.prepare('SELECT COUNT(*) AS n FROM scenic').get();
    return r ? Number(r.n) : 0;
  } catch (e) {
    return 0;
  }
}

/* 导入任务要写库，写完让只读连接重新打开 */
function close() {
  try { if (db) db.close(); } catch (e) { /* 忽略 */ }
  db = null;
  ready = false;
}

/* 离某点最近的景区：GPS 定位后判断「人是不是已经站在景区里/门口」。
   km 建议 8——再大就开始把「住在城郊」误判成「在景区游玩」。
   坐标不可信（coordOk=0）的直接跳过，不然会把「门头沟某公园」推给站在北宫的人。 */
function haversine(aLat, aLon, bLat, bLon) {
  const R = 6371;
  const dLat = ((bLat - aLat) * Math.PI) / 180;
  const dLon = ((bLon - aLon) * Math.PI) / 180;
  const x = Math.sin(dLat / 2) ** 2 +
    Math.cos((aLat * Math.PI) / 180) * Math.cos((bLat * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(x)));
}

function nearby(lat, lon, km = 8, limit = 3) {
  const d = open();
  if (!d || !isFinite(lat) || !isFinite(lon)) return [];
  let rows = [];
  try {
    /* 先用粗框筛（0.15° 约 16km），避免全表 2570 条每次都算球面距离 */
    const dLat = km / 111 + 0.05;
    const dLon = km / (111 * Math.max(0.2, Math.cos((lat * Math.PI) / 180))) + 0.05;
    rows = d.prepare(
      'SELECT name,level,province,city,county,lon,lat,elev FROM scenic ' +
      'WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?'
    ).all(lat - dLat, lat + dLat, lon - dLon, lon + dLon) || [];
  } catch (e) {
    return [];
  }
  const out = [];
  for (const r of rows) {
    const o = checked(r);
    if (!o.coordOk) continue;
    const dk = haversine(lat, lon, Number(o.lat), Number(o.lon));
    if (dk <= km) out.push({ name: o.name, level: o.level || '', adm: [o.province, o.city].filter(Boolean).join(' '), lon: Number(o.lon), lat: Number(o.lat), elev: Number(o.elev) || 0, distKm: Math.round(dk * 10) / 10 });
  }
  out.sort((a, b) => a.distKm - b.distKm);
  return out.slice(0, limit);
}

module.exports = { find, get, count, open, close, checked, nearby };