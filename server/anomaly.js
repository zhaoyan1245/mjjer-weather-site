'use strict';
/* 历史距平：最近 30 天的日均温 vs 常年同期（ERA5 再分析，2015–2024 十年平均）
   为什么要做：用户最常问的是「今年怎么这么暖 / 雪怎么这么少」，一句话给答案，
   比全国地图更常被看，而且不花 forecast 的每日额度（历史接口走 archive，单独限速）。
   缓存：当期 6 小时（今天的观测还在长），基线 30 天（十年平均几乎不变）。 */

const C = require('./core');

const WINDOW = 30;          // 比较窗口（完整日）
const BASE_YEARS = 10;      // 常年基线取多少年
const FORECAST_Q = 'https://api.open-meteo.com/v1/forecast';
const ARCHIVE_Q = 'https://archive-api.open-meteo.com/v1/archive';

const p2 = (n) => String(n).padStart(2, '0');
const ymd = (d) => d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
const md = (s) => s.slice(5);   // '12-09'

/* ---------- 当期：最近 30 个完整日 ---------- */
/* 走 archive 而不是 forecast：forecast 免费档有每日额度，额度一满（今天就被全国格点打满过）
   这行字就永远出不来；archive 是再分析数据，单独限速、不占那 10000 次，代价是滞后约 5 天。
   距平本来就是"近一个月 vs 常年"的粗粒度结论，滞后 5 天不影响判断。 */
async function current(lat, lon) {
  const ck = `anom:cur:${C.rd(lat, 2)},${C.rd(lon, 2)}`;
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;

  const end = new Date(Date.now() - 6 * 86400000);
  const start = new Date(end.getTime() - 40 * 86400000);
  const url = ARCHIVE_Q
    + `?latitude=${C.rd(lat, 3)}&longitude=${C.rd(lon, 3)}`
    + `&start_date=${ymd(start)}&end_date=${ymd(end)}`
    + '&daily=temperature_2m_mean&timezone=Asia%2FShanghai';
  const j = await C.httpJson(url, 9000);
  const d = j && j.daily;
  if (!d || !d.time || !d.time.length) return null;

  const list = [];
  for (let i = 0; i < d.time.length; i++) {
    const v = d.temperature_2m_mean && d.temperature_2m_mean[i];
    if (v == null || !isFinite(v)) continue;
    list.push({ d: d.time[i], v: Number(v) });
  }
  const use = list.slice(-WINDOW);
  if (use.length < 10) return null;

  const out = {
    days: use.length,
    from: use[0].d, to: use[use.length - 1].d,
    cur: C.rd(use.reduce((a, b) => a + b.v, 0) / use.length, 1),
    keys: use.map((x) => md(x.d)),
  };
  C.cacheWrite(ck, out, 21600);
  return out;
}

/* ---------- 常年：十年同窗口平均 ---------- */
async function normal(lat, lon, keys) {
  const ck = `anom:base:${C.rd(lat, 2)},${C.rd(lon, 2)}`;
  const hit = C.cacheRead(ck);
  if (hit && hit.data && hit.data.map) return hit.data;

  const year = new Date().getFullYear();
  const y0 = year - BASE_YEARS, y1 = year - 1;
  /* 一次抓十年逐日均温：约 3650 条，60~80 KB，缓存 30 天，代价可忽略 */
  const url = ARCHIVE_Q
    + `?latitude=${C.rd(lat, 3)}&longitude=${C.rd(lon, 3)}`
    + `&start_date=${y0}-01-01&end_date=${y1}-12-31`
    + '&daily=temperature_2m_mean&timezone=Asia%2FShanghai';
  const j = await C.httpJson(url, 12000);
  const d = j && j.daily;
  if (!d || !d.time) return null;

  const map = {};
  for (let i = 0; i < d.time.length; i++) {
    const v = d.temperature_2m_mean && d.temperature_2m_mean[i];
    if (v == null || !isFinite(v)) continue;
    const k = md(d.time[i]);
    (map[k] || (map[k] = [])).push(Number(v));
  }
  const out = { map, years: BASE_YEARS, at: Date.now() };
  C.cacheWrite(ck, out, 30 * 86400);
  return out;
}

/* ---------- 汇总 ---------- */
async function get(lat, lon) {
  try {
    const cur = await current(lat, lon);
    if (!cur) return null;
    const base = await normal(lat, lon, cur.keys);
    if (!base) return null;

    let n = 0, sum = 0;
    for (const k of cur.keys) {
      const arr = base.map[k];
      if (!arr || !arr.length) continue;
      sum += arr.reduce((a, b) => a + b, 0) / arr.length;
      n += 1;
    }
    if (n < 8) return null;

    const norm = C.rd(sum / n, 1);
    const diff = C.rd(cur.cur - norm, 1);
    return {
      code: '200',
      diff, cur: cur.cur, norm,
      days: cur.days, from: cur.from, to: cur.to,
      years: base.years,
      abs: Math.abs(diff),
      warmer: diff > 0,
      /* 一句人话，前端直接用，避免各端各写一套阈值 */
      text: Math.abs(diff) < 0.5
        ? `近 ${cur.days} 天 ${cur.cur}℃，与常年同期基本持平`
        : `近 ${cur.days} 天 ${cur.cur}℃，比常年同期${diff > 0 ? '暖' : '冷'} ${Math.abs(diff)}℃`,
    };
  } catch (e) {
    console.error('[anomaly]', e && e.message);
    return null;
  }
}

module.exports = { get };