'use strict';
/* 历史距平：今年这一段比常年同期暖/冷多少
 * 数据源 Open-Meteo Archive（ERA5 再分析），免费额度大但**不是无限**：
 *   - 一次请求只取一年的同期窗口（约 30 天 × 30 年 = 30 次请求），并发 6 发放；
 *   - 结果按 0.1° 网格 + 月份缓存 30 天，同一个城市一个月只算一次；
 *   - ERA5 有约 5 天延迟，所以窗口右端取「今天 - 5 天」，绝不拿空数据去算。
 * 窗口策略：取本月 1 日至 (今天-5)。若月初不足一天（1~5 号），改用上月整月。
 */
const C = require('./core');

const CFG = {
  years: 30,          // 常年参考年数
  lag: 5,             // ERA5 延迟（天）
  ttl: 30 * 86400,    // 缓存秒数
  conc: 6,            // 并发请求数
  timeout: 9000,
};

const pad = (n) => (n < 10 ? '0' + n : '' + n);
const ymd = (d) => d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());

/* 算出比较窗口（月份用 1-12，日期用 DD），以北京时间为基准 */
function windowOf(now) {
  const bj = new Date(now + 8 * 3600 * 1000);
  const y = bj.getUTCFullYear(), m = bj.getUTCMonth(); // 0-11
  const day = bj.getUTCDate();
  const endDay = day - CFG.lag;

  /* 月初样本太少（比如 12 月 9 日只能取到 1–4 日共 4 天），4 天的均温对「常年同期」没有说服力，
     一次冷空气就能让距平翻倍。不足 7 天就退回上月整月，样本 30 天，结论稳得多。 */
  if (endDay >= 7) {
    const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    return {
      year: y,
      from: `${y}-${pad(m + 1)}-01`,
      to: `${y}-${pad(m + 1)}-${pad(Math.min(endDay, last))}`,
      label: `${m + 1} 月 1–${Math.min(endDay, last)} 日`,
      month: m + 1,
    };
  }
  /* 月初几天：拿上月整月来比，样本更完整 */
  const pm = m === 0 ? 12 : m, py = m === 0 ? y - 1 : y;
  const last = new Date(Date.UTC(py, pm, 0)).getUTCDate();
  return {
    year: py,
    from: `${py}-${pad(pm)}-01`,
    to: `${py}-${pad(pm)}-${pad(last)}`,
    label: `${pm} 月 1–${last} 日`,
    month: pm,
  };
}

async function fetchOne(lat, lon, year, from, to) {
  const mmdd = from.slice(5);
  const toMMDD = to.slice(5);
  const u = 'https://archive-api.open-meteo.com/v1/archive'
    + `?latitude=${lat}&longitude=${lon}`
    + `&start_date=${year}-${mmdd}&end_date=${year}-${toMMDD}`
    + '&daily=temperature_2m_mean,snowfall_sum&timezone=auto';
  const j = await C.httpJson(u, CFG.timeout);
  const d = j && j.daily;
  if (!d || !Array.isArray(d.time)) return null;

  let tSum = 0, tN = 0, sSum = 0, sN = 0;
  for (let i = 0; i < d.time.length; i++) {
    const t = d.temperature_2m_mean ? d.temperature_2m_mean[i] : null;
    if (t !== null && t !== undefined) { tSum += t; tN++; }
    const s = d.snowfall_sum ? d.snowfall_sum[i] : null;
    if (s !== null && s !== undefined) { sSum += s; sN++; }
  }
  if (!tN) return null;
  return {
    year,
    temp: tSum / tN,
    snow: sN ? sSum : null,     // 窗口内累计降雪量（cm）
    days: tN,
  };
}

/* 并发池：手写，不引依赖 */
async function pool(tasks, limit) {
  const out = new Array(tasks.length);
  let i = 0;
  const workers = new Array(Math.min(limit, tasks.length)).fill(0).map(async () => {
    while (i < tasks.length) {
      const k = i++;
      try { out[k] = await tasks[k](); } catch (e) { out[k] = null; }
    }
  });
  await Promise.all(workers);
  return out;
}

const rd = (v, n = 1) => Math.round(v * Math.pow(10, n)) / Math.pow(10, n);

async function build(lat, lon) {
  const la = Number(lat), lo = Number(lon);
  if (!isFinite(la) || !isFinite(lo)) return { code: '400', msg: 'bad location' };

  const win = windowOf(Date.now());
  const ck = `hist:v1:${la.toFixed(1)}:${lo.toFixed(1)}:${win.month}:${win.to.slice(-2)}`;
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;

  const gridLat = la.toFixed(1), gridLon = lo.toFixed(1);
  const years = [];
  for (let i = CFG.years; i >= 1; i--) years.push(win.year - i);

  const tasks = years.map((y) => () => fetchOne(gridLat, gridLon, y, win.from, win.to));
  const rows = (await pool(tasks, CFG.conc)).filter(Boolean);

  /* 今年：单独一次，窗口同构；拿不到就只给常年值 */
  const cur = await fetchOne(gridLat, gridLon, win.year, win.from, win.to);

  if (!rows.length && !cur) return { code: '503', msg: '历史数据暂不可用' };

  let normT = null, normS = null;
  if (rows.length) {
    normT = rows.reduce((a, r) => a + r.temp, 0) / rows.length;
    const snowRows = rows.filter((r) => r.snow !== null);
    if (snowRows.length) normS = snowRows.reduce((a, r) => a + r.snow, 0) / snowRows.length;
  }

  const out = {
    code: '200',
    lat: la, lon: lo,
    year: win.year,
    label: win.label,
    years: rows.length,
    cur: cur ? rd(cur.temp) : null,
    norm: normT === null ? null : rd(normT),
    delta: (cur && normT !== null) ? rd(cur.temp - normT) : null,
    curDays: cur ? cur.days : 0,
    snowCur: cur && cur.snow !== null ? rd(cur.snow) : null,
    snowNorm: normS === null ? null : rd(normS),
    snowDelta: (cur && cur.snow !== null && normS !== null) ? rd(cur.snow - normS) : null,
    t: Date.now(),
  };
  C.cacheWrite(ck, out, CFG.ttl);
  return out;
}

module.exports = { build, windowOf, CFG };