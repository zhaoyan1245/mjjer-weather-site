'use strict';
/* 4A 入库 + 补海拔
   把 geo4a.json 里「地址含省名」的成果写进 scenic.db（只更新 4A 行，不动 5A），
   再用 Open-Meteo 的 DEM 补 elev=0 的条目（90 点一批）。
   写库期间先关掉只读连接，写完再重开，避免 SQLITE_BUSY。 */
const fs = require('fs');
const { execFile } = require('child_process');
const path = require('path');
const C = require('../core');
const SD = require('../scenicdb');
const B = require('../cnbbox');

const DIR = process.env.WX_SCENIC_DIR || path.join(C.CFG.dataDir, 'scenic');
const GRID = path.join(DIR, 'grid4a.json');
const PROG = path.join(DIR, 'geo4a.json');
const DB = path.join(C.CFG.dataDir, 'scenic.db');
const ELEV_BATCH = 90;

function readJson(p, dft) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return dft; }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function core(p) {
  return String(p || '').replace(/(省|市|自治区|特别行政区|维吾尔|壮族|回族|自治州)/g, '');
}

async function run() {
  if (!fs.existsSync(GRID) || !fs.existsSync(DB)) return 'SKIP 缺 grid4a.json 或 scenic.db';
  const grid = readJson(GRID, []);
  const prog = readJson(PROG, {});
  const rows = [];
  for (const g of grid) {
    const p = prog[`${g.province}|${g.name}`];
    if (!p || !p.hit || !p.lon || !p.lat) continue;
    /* 入库前先过省界：导入源里混着飘到境外的坐标（北宫落到日本、太原森林公园落到日本），
       这种值一旦写库就盖掉人工校正的结果，直接扔掉 */
    if (!B.plausible(g.province, Number(p.lon), Number(p.lat))) continue;
    rows.push([g.name, '4A', g.province, p.lon, p.lat]);
  }
  if (!rows.length) return 'SKIP 暂无命中数据';

  /* 库里 4A 条数已经追平命中数，说明没必要重跑（省掉一轮 4000 条的海拔查询） */
  const cur = SD.count();
  let inDb = 0;
  try {
    const d0 = SD.open();
    if (d0) inDb = Number(d0.prepare("SELECT COUNT(*) n FROM scenic WHERE level='4A'").get().n) || 0;
  } catch (e) { inDb = 0; }
  if (cur && inDb >= rows.length) return `SKIP 无新增（库内 4A ${inDb}，命中 ${rows.length}）`;

  SD.close();
  const { DatabaseSync } = require('node:sqlite');
  let db;
  try {
    db = new DatabaseSync(DB);
  } catch (e) {
    SD.open();
    return 'ERR 打开库失败 ' + e.message;
  }

  let added = 0;
  let moved = 0;
  let elev = 0;
  try {
    try { db.exec('PRAGMA busy_timeout=8000'); } catch (e) {}
    const ins = db.prepare(
      'INSERT INTO scenic(name,level,province,lon,lat,rank) VALUES(?,?,?,?,?,2) ' +
      "ON CONFLICT(name,province) DO UPDATE SET lon=excluded.lon, lat=excluded.lat WHERE scenic.level='4A'"
    );
    const before = Number(db.prepare('SELECT COUNT(*) n FROM scenic').get().n) || 0;
    db.exec('BEGIN');
    for (const r of rows) {
      try { ins.run(r[0], r[1], r[2], r[3], r[4]); } catch (e) { /* 单条失败不影响整体 */ }
    }
    db.exec('COMMIT');
    const after = Number(db.prepare('SELECT COUNT(*) n FROM scenic').get().n) || 0;
    added = after - before;
    moved = rows.length - added;

    /* 补海拔：只补 4A 且没海拔的 */
    const need = db.prepare(
      "SELECT id,lon,lat FROM scenic WHERE level='4A' AND lon IS NOT NULL AND lat IS NOT NULL AND (elev IS NULL OR elev=0)"
    ).all() || [];
    const upd = db.prepare('UPDATE scenic SET elev=? WHERE id=?');
    for (let i = 0; i < need.length; i += ELEV_BATCH) {
      const chunk = need.slice(i, i + ELEV_BATCH);
      const lat = chunk.map((r) => r.lat.toFixed(5)).join(',');
      const lon = chunk.map((r) => r.lon.toFixed(5)).join(',');
      const url = `https://api.open-meteo.com/v1/elevation?latitude=${lat}&longitude=${lon}`;
      let arr = null;
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
        if (r.ok) arr = (await r.json()).elevation;
      } catch (e) { arr = null; }
      if (!Array.isArray(arr)) break;
      for (let j = 0; j < chunk.length; j++) {
        const v = Math.round(arr[j] || 0);
        if (v > 0) { try { upd.run(v, chunk[j].id); elev++; } catch (e) {} }
      }
      await sleep(400);
    }
  } finally {
    try { db.close(); } catch (e) {}
    SD.open();
  }

  const total = Number(SD.open() ? SD.open().prepare("SELECT COUNT(*) n FROM scenic WHERE level='4A'").get().n : 0) || 0;

  /* 拼音库是派生数据：景区名字变了就得跟着重建，否则新景区用拼音搜不到。
     只在真有新增时跑（通常半小时一次里 new=0，不会白耗 CPU）。*/
  let pyNote = '';
  if (added > 0) {
    pyNote = await new Promise((res) => {
      execFile('python3', ['/app/scripts/build_pinyin.py'], { timeout: 120000 }, (e, out, errOut) => {
        if (e) res(' 拼音库重建失败:' + (e.message || String(errOut || '').slice(0, 80)));
        else res(' 拼音库 ' + String(out || '').trim().replace(/^OK\|/, ''));
      });
    });
  }

  return `rows=${rows.length} new=${added} moved=${moved} elev=${elev} 4A总计=${total} 库存=${SD.count()}` + pyNote;
}

module.exports = { run };

if (require.main === module) {
  run().then((r) => require('./log').line('scenic-import', String(r)));
}