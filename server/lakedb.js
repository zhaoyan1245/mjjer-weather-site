'use strict';
/* 湖泊账本的存储层：SQLite（Node 22 自带的 node:sqlite，零依赖）
 *
 * 为什么不用 JSON 落盘：账本是「209 个湖 × 每天一行」的时序数据，一年就是 7.6 万行。
 *   JSON 每次读写都要整份解析，跑一年就变成几百 KB 的读放大；SQLite 按 (lake_id,date)
 *   建主键，按日期范围查一个湖只是索引扫描，还能直接 SQL 出「近 30 天均温」这种统计。
 *
 * 为什么用 DatabaseSync 而不是异步驱动：Node 22.23 的 node:sqlite 只有同步 API，
 *   而这里的写入是每天一次的定时任务、读取是单次点查（微秒级），同步反而是最简单的，
 *   不会在 event loop 上排队等 IO。better-sqlite3 要编译，alpine 上得装一堆 build tools，
 *   为一个账本不值得。
 *
 * 落盘位置 /data/lake.db，和 scenic.db/ledger.json 同级，随 ./data 卷持久化。
 */

const path = require('path');
const C = require('./core');

let db = null;

const FILE = () => path.join(C.CACHE_DIR, 'lake.db');

function open() {
  if (db) return db;
  let DatabaseSync;
  try {
    /* 22.23 起不需要 --experimental-sqlite，但模块仍是 experimental，会打一条 warning */
    ({ DatabaseSync } = require('node:sqlite'));
  } catch (e) {
    throw new Error('node:sqlite 不可用：' + e.message);
  }
  db = new DatabaseSync(FILE());
  /* WAL：定时任务写的时候，接口读不被阻塞 */
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS lake (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      name      TEXT UNIQUE NOT NULL,
      lat       REAL NOT NULL,
      lon       REAL NOT NULL,
      elev      INTEGER DEFAULT 0,
      k         REAL DEFAULT 0.05,
      t_water   REAL,
      t_water_at TEXT,
      tile      TEXT,
      in_cci    INTEGER DEFAULT 0,
      created   TEXT,
      updated   TEXT
    );
    CREATE TABLE IF NOT EXISTS daily (
      lake_id  INTEGER NOT NULL,
      date     TEXT NOT NULL,
      t_mean   REAL,
      t_min    REAL,
      t_max    REAL,
      t_water  REAL,
      src      TEXT,
      PRIMARY KEY (lake_id, date)
    );
    CREATE INDEX IF NOT EXISTS idx_daily_date ON daily(date);
    CREATE TABLE IF NOT EXISTS calib (
      lake_id INTEGER NOT NULL,
      date    TEXT NOT NULL,
      t_obs   REAL,
      t_est   REAL,
      bias    REAL,
      src     TEXT,
      PRIMARY KEY (lake_id, date)
    );
  `);
  return db;
}

const nowStr = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');

/* ---------- lake ---------- */

function upsertLake(o) {
  const d = open();
  const row = d.prepare('SELECT id FROM lake WHERE name = ?').get(o.name);
  if (row) return row.id;
  const r = d.prepare(
    'INSERT INTO lake (name, lat, lon, elev, k, created, updated) VALUES (?,?,?,?,?,?,?)'
  ).run(o.name, o.lat, o.lon, o.elev || 0, o.k || 0.05, nowStr(), nowStr());
  return Number(r.lastInsertRowid);
}

function allLakes(limit = 0) {
  const d = open();
  const sql = 'SELECT * FROM lake ORDER BY id' + (limit ? ` LIMIT ${Number(limit)}` : '');
  return d.prepare(sql).all();
}

function lakeByName(name) {
  return open().prepare('SELECT * FROM lake WHERE name = ?').get(name) || null;
}

function lakeById(id) {
  return open().prepare('SELECT * FROM lake WHERE id = ?').get(id) || null;
}

function countLakes() {
  const r = open().prepare('SELECT COUNT(*) AS n FROM lake').get();
  return r ? Number(r.n) : 0;
}

/* 按经纬度就近找湖：景区坐标有几十米误差，不该因为小数点后三位不同就新建一条 */
function lakeNear(lat, lon, tol = 0.02) {
  return open().prepare(
    'SELECT * FROM lake WHERE ABS(lat - ?) < ? AND ABS(lon - ?) < ? ORDER BY ABS(lat - ?) + ABS(lon - ?) LIMIT 1'
  ).get(lat, tol, lon, tol, lat, lon) || null;
}

/* ---------- daily ---------- */

function putDaily(lakeId, date, row) {
  open().prepare(
    `INSERT INTO daily (lake_id, date, t_mean, t_min, t_max, t_water, src)
     VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(lake_id, date) DO UPDATE SET
       t_mean = excluded.t_mean, t_min = excluded.t_min, t_max = excluded.t_max,
       t_water = excluded.t_water, src = excluded.src`
  ).run(lakeId, date, row.t_mean ?? null, row.t_min ?? null, row.t_max ?? null, row.t_water ?? null, row.src || '');
}

function lastDaily(lakeId) {
  return open().prepare(
    'SELECT * FROM daily WHERE lake_id = ? ORDER BY date DESC LIMIT 1'
  ).get(lakeId) || null;
}

function recentDaily(lakeId, days = 30) {
  return open().prepare(
    'SELECT * FROM daily WHERE lake_id = ? ORDER BY date DESC LIMIT ?'
  ).all(lakeId, days);
}

function dailyStats(lakeId, days = 15) {
  const r = open().prepare(
    `SELECT COUNT(*) AS n, AVG(t_mean) AS tmean, MIN(t_min) AS tmin, AVG(t_water) AS twater
     FROM (SELECT * FROM daily WHERE lake_id = ? ORDER BY date DESC LIMIT ?)`
  ).get(lakeId, days);
  if (!r || !r.n) return null;
  return {
    n: Number(r.n),
    tMean: r.tmean == null ? null : Number(r.tmean),
    tMin: r.tmin == null ? null : Number(r.tmin),
    tWater: r.twater == null ? null : Number(r.twater),
  };
}

function setWater(lakeId, tWater, date) {
  open().prepare('UPDATE lake SET t_water = ?, t_water_at = ?, updated = ? WHERE id = ?')
    .run(tWater, date, nowStr(), lakeId);
}

/* ---------- calib（Earthdata 校准后回写） ---------- */

function putCalib(lakeId, date, tObs, tEst, src) {
  open().prepare(
    `INSERT INTO calib (lake_id, date, t_obs, t_est, bias, src) VALUES (?,?,?,?,?,?)
     ON CONFLICT(lake_id, date) DO UPDATE SET t_obs = excluded.t_obs, t_est = excluded.t_est,
       bias = excluded.bias, src = excluded.src`
  ).run(lakeId, date, tObs, tEst, tObs != null && tEst != null ? tObs - tEst : null, src || '');
}

function calibSummary(lakeId, days = 90) {
  const r = open().prepare(
    `SELECT COUNT(*) AS n, AVG(bias) AS bias, AVG(ABS(bias)) AS mae
     FROM calib WHERE lake_id = ? AND bias IS NOT NULL
       AND date >= date('now','-${Number(days)} day')`
  ).get(lakeId);
  if (!r || !r.n) return null;
  return { n: Number(r.n), bias: Number(r.bias), mae: Number(r.mae) };
}

function overallStats() {
  const d = open();
  const l = d.prepare('SELECT COUNT(*) AS n FROM lake').get();
  const r = d.prepare('SELECT COUNT(*) AS n, MIN(date) AS d0, MAX(date) AS d1 FROM daily').get();
  return {
    lakes: Number(l ? l.n : 0),
    rows: Number(r ? r.n : 0),
    from: r ? r.d0 : null,
    to: r ? r.d1 : null,
  };
}

module.exports = {
  open, FILE,
  upsertLake, allLakes, lakeByName, lakeById, lakeNear, countLakes,
  putDaily, lastDaily, recentDaily, dailyStats, setWater,
  putCalib, calibSummary, overallStats,
};