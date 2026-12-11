'use strict';
/* 湖泊水温账本：一阶热储模型，逐日递推
 *
 * 为什么不满足于「15 天均温 × 0.85 + 1.5」：
 *   那是个静态回归，气温突然回暖它立刻跟着涨，气温骤降它也立刻掉，
 *   而水体比热容大、有几十天的热惯性——真实湖温是「慢慢爬」的，不是随气温跳的。
 *
 * 模型（一阶热储，等价于一个 RC 低通滤波）：
 *   T_w(t) = T_w(t-1) + k · (T_a(t) − T_w(t-1))
 *   k 是热交换速率：湖越浅越小、越深越大（深湖热容大，响应慢 → k 小）。
 *   默认 k=0.05，即时间常数约 20 天；比热容大的深湖（青海湖、喀纳斯）实测应更低。
 *   这个 k 以后可以用 Earthdata 的观测反拟合，所以 lake 表里留了 k 字段。
 *
 * 两道保险，都是为了不让页面上的数字「跳」：
 *   1) 单日变化钳制在 ±3℃。数据源在 OM/wttr/和风之间切换时，日气温能差 15℃
 *      （青海湖实测过），但湖温一天不可能跳 15℃，钳住才不会暴露源切换的痕迹。
 *   2) 下限 0℃。液态水不会低于冰点，结冰后的湖面就是 0。
 */

const path = require('path');
const C = require('./core');
const DB = require('./lakedb');
const WT = require('./water');

const MAX_STEP = 3;      // 单日水温变化上限（℃）
const MIN_DAYS = 5;      // 账本少于这么多天才启用，否则可信度不如旧公式

const dayNum = (s) => Math.floor(Date.parse(s + 'T00:00:00+08:00') / 86400000);
const ymd = (d = new Date()) => new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);

function bandOf(t) {
  if (t < 4) return 'cold';
  if (t < 12) return 'cool';
  if (t < 22) return 'mild';
  if (t < 28) return 'warm';
  return 'hot';
}

/* 冷启动：没有前一天的值时，退回到旧的均温回归做初值，保证切换当天前后连续 */
function initOf(tMean) {
  return Math.max(0, Number(tMean) * 0.85 + 1.5);
}

/* 递推一天，写库。返回 { tWater, delta } */
function step(lake, date, tMean, tMin, tMax, src) {
  const prev = lake.t_water;
  let tw;
  let delta = null;
  if (prev == null) {
    tw = initOf(tMean);
    /* 初值不是「演进」出来的，别把它记成一天的变化量 */
    delta = null;
  } else {
    delta = Number(lake.k || 0.05) * (Number(tMean) - Number(prev));
    if (delta > MAX_STEP) delta = MAX_STEP;
    if (delta < -MAX_STEP) delta = -MAX_STEP;
    tw = Number(prev) + delta;
  }
  tw = Math.max(0, tw);
  tw = Math.round(tw * 10) / 10;

  DB.putDaily(lake.id, date, {
    t_mean: tMean == null ? null : Number(tMean),
    t_min: tMin == null ? null : Number(tMin),
    t_max: tMax == null ? null : Number(tMax),
    t_water: tw,
    src,
  });
  DB.setWater(lake.id, tw, date);
  return { tWater: tw, delta };
}

/* 从景区库播种：凡是被 water.js 判定为水体的景区，都进账本 */
function seed() {
  const { DatabaseSync } = require('node:sqlite');
  const sdb = new DatabaseSync('/data/scenic.db');
  let rows = [];
  try {
    rows = sdb.prepare('SELECT name, lon, lat, elev, level FROM scenic').all();
  } catch (e) {
    return { added: 0, err: e.message };
  }
  let added = 0;
  for (const r of rows) {
    if (!WT.isWater(r.name)) continue;
    if (r.lat == null || r.lon == null) continue;
    const before = DB.lakeByName(r.name);
    DB.upsertLake({ name: r.name, lat: Number(r.lat), lon: Number(r.lon), elev: Number(r.elev) || 0 });
    if (!before) added++;
  }
  try { sdb.close(); } catch (e) {}

  /* 库外水体：景区库里根本没有这一行（滇池、洱海都不在 A 级景区名录里），
     但用户问起时不该回答「查不到就算了」。清单见 server/lake-extra.json，
     每条坐标和海拔都有来源，不靠猜。 */
  let extraAdded = 0;
  try {
    const extra = require('./lake-extra.json').items || [];
    for (const it of extra) {
      if (!it.name || it.lat == null || it.lon == null) continue;
      const before = DB.lakeByName(it.name);
      DB.upsertLake({ name: it.name, lat: Number(it.lat), lon: Number(it.lon), elev: Number(it.elev) || 0 });
      if (!before) extraAdded++;
    }
  } catch (e) { /* 没有这个文件也照常工作 */ }

  return { added, extraAdded, total: DB.countLakes() };
}

/* 供 lake-src.water() 调用：账本够厚就用账本，否则返回 null 让它走旧估算 */
function tempOf(name, lat, lon, elev) {
  let lake = name ? DB.lakeByName(name) : null;
  if (!lake && lat != null && lon != null) lake = DB.lakeNear(Number(lat), Number(lon));
  if (!lake) return null;

  const st = DB.dailyStats(lake.id, 15);
  if (!st || st.n < MIN_DAYS) return null;

  /* 积寒用日最低温累加，和 lake-src 里的口径一致，避免两处给出不同封冻结论 */
  const recent = DB.recentDaily(lake.id, 15);
  let fdd = 0;
  for (const r of recent) if (r.t_min != null && Number(r.t_min) < 0) fdd += -Number(r.t_min);
  fdd = Math.round(fdd);

  const est = lake.t_water == null ? st.tWater : Number(lake.t_water);
  const ice = fdd >= 120 ? 'likely' : fdd >= 60 ? 'edge' : 'open';

  return {
    est: Math.round(est * 10) / 10,
    band: bandOf(est),
    fdd,
    ice,
    tMean: st.tMean == null ? null : Math.round(st.tMean * 10) / 10,
    days: st.n,
    span: st.n,
    estimated: true,
    book: true,          /* 让前端知道这是账本值，不是卫星观测 */
  };
}

/* 账本自检：哪些湖断档了、哪些水温长期没动 */
function audit() {
  const lakes = DB.allLakes();
  const today = ymd();
  const stale = [];
  let noData = 0;
  for (const l of lakes) {
    const last = DB.lastDaily(l.id);
    if (!last) { noData++; continue; }
    const gap = dayNum(today) - dayNum(last.date);
    if (gap > 3) stale.push({ name: l.name, gap });
  }
  return { lakes: lakes.length, noData, stale: stale.slice(0, 20), staleCount: stale.length };
}

/* 深度体检：纯只读，不动任何一行数据。
 * 用来回答「账本和景区库混在一起会不会炸锅」——存储上本来就是两个文件，
 * 剩下会出问题的只有「账本里的这条湖还站不站得住」两件事：
 *   1) 疑似重复：两湖相距 < 1.5km 却名字不同，多半是景区改名后旧条目没清掉，
 *      于是同一个湖在账本里被算成两条、各推各的水温；
 *   2) 孤立：名字在景区库和 lake-extra 里都找不到，说明来源已经消失。
 * 只报告不自动合并：东湖和西湖这种真·相邻双湖合并掉的代价，
 * 比留着一条死数据大得多，所以这里只给线索，让人来定。
 */
function deepAudit() {
  const lakes = DB.allLakes();
  const near = [];
  const R = 1500;                                  // 米
  for (let i = 0; i < lakes.length; i++) {
    const a = lakes[i];
    for (let j = i + 1; j < lakes.length; j++) {
      const b = lakes[j];
      const dy = (a.lat - b.lat) * 111320;
      if (Math.abs(dy) > R) continue;
      const dx = (a.lon - b.lon) * 111320 * Math.cos((a.lat * Math.PI) / 180);
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d < R) near.push({ a: a.name, b: b.name, d: Math.round(d) });
    }
  }
  near.sort((x, y) => x.d - y.d);

  /* 名字来源：景区库 + 库外清单。读不到景区库就不断言孤立，避免误报一片 */
  const src = new Set();
  let err = null;
  try {
    const { DatabaseSync } = require('node:sqlite');
    const sdb = new DatabaseSync(path.join(C.CACHE_DIR, 'scenic.db'), { readOnly: true });
    for (const r of sdb.prepare('SELECT name FROM scenic').all()) src.add(r.name);
    try { sdb.close(); } catch (e) {}
  } catch (e) { err = e.message; }
  try {
    for (const it of (require('./lake-extra.json').items || [])) src.add(it.name);
  } catch (e) { /* 没有清单就只按景区库判 */ }

  const orphan = err ? [] : lakes.filter((l) => !src.has(l.name)).map((l) => l.name);
  return {
    near: near.slice(0, 20), nearCount: near.length,
    orphan: orphan.slice(0, 20), orphanCount: orphan.length,
    err,
  };
}

module.exports = { step, seed, tempOf, audit, deepAudit, bandOf, initOf, ymd };