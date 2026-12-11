'use strict';
/* 行政区划入库：从阿里 DataV 的区划边界数据抓省/市/县三级中心点，写进 $WX_DATA/geo.db
   - 一次跑完即可（区划变动很慢），也可在后台手动重跑刷新
   - 只取 properties 里的 center / centroid，不落地边界几何，整体 3000 行左右
   - 表结构：area(adcode, name, level, province, city, county, lon, lat) */

const fs = require('fs');
const path = require('path');
const C = require('../core');

const DB = path.join(C.CFG.dataDir, 'geo.db');
const BASE = 'https://geo.datav.aliyun.com/areas_v3/bound/';
const PROG = path.join(C.CFG.dataDir, 'geo-import.json');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function readJson(p, dft) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return dft; }
}

async function getJson(adcode) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(BASE + adcode + '_full.json', {
        signal: AbortSignal.timeout(25000),
        headers: { 'User-Agent': 'weather-site geo import' },
      });
      if (r.status === 404) return null;
      if (!r.ok) { await sleep(600 * (i + 1)); continue; }
      return await r.json();
    } catch (e) {
      await sleep(600 * (i + 1));
    }
  }
  return null;
}

function centerOf(p) {
  const c = p.center || p.centroid;
  if (!Array.isArray(c) || c.length < 2) return null;
  const lon = Number(c[0]);
  const lat = Number(c[1]);
  if (!isFinite(lon) || !isFinite(lat) || !lon || !lat) return null;
  return { lon: +lon.toFixed(5), lat: +lat.toFixed(5) };
}

function openDb() {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(DB);
  db.exec(`CREATE TABLE IF NOT EXISTS area(
    adcode TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    level TEXT NOT NULL,
    province TEXT,
    city TEXT,
    county TEXT,
    lon REAL,
    lat REAL
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_area_ll ON area(lon,lat)');
  return db;
}

async function run(force) {
  const prog = readJson(PROG, { done: false, t: 0 });
  if (prog.done && !force) return 'SKIP 已入库（重跑请带 force）';

  const db = openDb();
  const ins = db.prepare(
    'INSERT INTO area(adcode,name,level,province,city,county,lon,lat) VALUES(?,?,?,?,?,?,?,?) ' +
    'ON CONFLICT(adcode) DO UPDATE SET name=excluded.name,level=excluded.level,' +
    'province=excluded.province,city=excluded.city,county=excluded.county,lon=excluded.lon,lat=excluded.lat'
  );

  db.exec('DELETE FROM area');
  let n = 0;
  const put = (adcode, name, level, province, city, county, c) => {
    if (!c) return;
    try { ins.run(String(adcode), name, level, province, city, county, c.lon, c.lat); n++; } catch (e) { /* 跳过异常行 */ }
  };

  /* 1) 省级 */
  const top = await getJson('100000');
  const provinces = (top && top.features) || [];
  if (!provinces.length) { db.close(); return 'FAIL 拿不到省级列表'; }

  for (const pf of provinces) {
    const p = pf.properties;
    if (!p || p.adcode === 100000) continue;
    const pname = p.name;
    const pc = centerOf(p);
    put(p.adcode, pname, 'province', pname, '', '', pc);

    /* 2) 省下面一层：可能是市，也可能是直辖市的区 */
    const sub = await getJson(p.adcode);
    if (!sub || !sub.features) continue;

    for (const cf of sub.features) {
      const c = cf.properties;
      if (!c) continue;
      const cc = centerOf(c);
      if (c.level === 'district' || c.level === 'city' && p.childrenNum === 0) {
        /* 直辖市 / 省直辖县级单位：这一层直接是县 */
        put(c.adcode, c.name, 'district', pname, pname, c.name, cc);
        continue;
      }
      const cname = c.name;
      put(c.adcode, cname, 'city', pname, cname, '', cc);

      /* 3) 市下面一层：区县 */
      const leaf = await getJson(c.adcode);
      if (!leaf || !leaf.features) continue;
      for (const lf of leaf.features) {
        const l = lf.properties;
        if (!l) continue;
        put(l.adcode, l.name, 'district', pname, cname, l.name, centerOf(l));
      }
      await sleep(40);
    }
    await sleep(40);
  }

  db.close();
  fs.writeFileSync(PROG, JSON.stringify({ done: true, t: Date.now(), rows: n }));
  return `OK 写入 ${n} 条行政区`;
}

module.exports = { run };

if (require.main === module) {
  run(process.argv.includes('force')).then((r) => {
    console.log(r);
    process.exit(0);
  }).catch((e) => {
    console.log('ERR', e.message);
    process.exit(1);
  });
}