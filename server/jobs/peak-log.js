'use strict';
/* 山顶站实况采样 —— 给准确率账本提供「山头真值」
 *
 * 问题：ledger 一直拿 Open-Meteo 再分析当实况基准。城市点位这么做没问题（1km 格点），
 * 但在山头，OM 的 9km 网格对孤峰系统性偏冷（黄山光明顶实测过 −0.2℃ vs 站点 4.4℃），
 * 用它当基准去评彩云，会把最准的那个源记成"偏差最大"。
 *
 * 做法：每小时把有中国天气网站号的景区实况采一次，按北京时间当日累计 max/min。
 * 一天 24 个样本，日极值误差通常在 0.3℃ 内——足以替代再分析做山头的对账基准。
 *
 * 只在「当日样本 ≥ MIN_N 且当日已结束」之后才被账本采用（见 ledger.js），
 * 采样当天不参与结算，第二天开始生效。
 *
 * 存储 /data/peak-log.json：
 *   { "2026-12-12": { "黄山风景区": { cn, elev, max, min, n, first, last } } }
 * 保留 45 天，与账本同步。
 */

const fs = require('fs');
const path = require('path');
const C = require('../core');
const P = require('../providers');
const S = require('../scenic');

const FILE = () => path.join(C.CACHE_DIR, 'peak-log.json');
const KEEP_DAYS = 45;
/* 少于这个样本数不认为极值可靠（半夜上线、任务漏跑都会导致样本稀疏） */
const MIN_N = 8;

function bjNow() {
  const b = new Date(Date.now() + 8 * 3600e3);
  const p = (x) => String(x).padStart(2, '0');
  return {
    date: b.getUTCFullYear() + '-' + p(b.getUTCMonth() + 1) + '-' + p(b.getUTCDate()),
    time: p(b.getUTCHours()) + ':' + p(b.getUTCMinutes()),
  };
}

function load() {
  try {
    const o = JSON.parse(fs.readFileSync(FILE(), 'utf8'));
    return o && typeof o === 'object' ? o : {};
  } catch (e) { return {}; }
}

function save(o) {
  const p = FILE();
  const tmp = p + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(o));
    fs.renameSync(tmp, p);
  } catch (e) { console.error('[peak-log] save', e && e.message); }
}

/* 有站号的景区列表（来自 scenic 表，cn 为空的一律跳过） */
function stations() {
  const out = [];
  let tbl = {};
  try { tbl = S.scenicTable ? S.scenicTable() : {}; } catch (e) { tbl = {}; }
  for (const name of Object.keys(tbl)) {
    const v = tbl[name];
    if (v && v.cn) out.push({ name, cn: String(v.cn), elev: Number(v.elev) || 0 });
  }
  return out;
}

/* 给账本用：某天某座山的站点极值。样本不足返回 null（宁可用 OM，也不用半天的极值） */
function obsOf(date, name) {
  const o = load();
  const day = o[date];
  if (!day) return null;
  const key = Object.keys(day).find((k) => k === name || k.indexOf(name) >= 0 || name.indexOf(k) >= 0);
  if (!key) return null;
  const c = day[key];
  if (!c || !(c.n >= MIN_N) || !isFinite(c.max) || !isFinite(c.min)) return null;
  return { tmax: c.max, tmin: c.min, n: c.n, site: key, cn: c.cn, elev: c.elev };
}

async function run() {
  const now = bjNow();
  const o = load();
  const day = o[now.date] || (o[now.date] = {});
  const list = stations();
  let got = 0;

  for (const st of list) {
    if (!C.srcEnabled('cnweather')) break;
    const d = await P.cnSk(st.cn).catch(() => null);
    if (!d || !isFinite(Number(d.temp))) continue;
    const t = Number(d.temp);
    const cell = day[st.name] || (day[st.name] = {
      cn: st.cn, elev: st.elev, max: null, min: null, n: 0, first: '', last: '',
    });
    cell.max = cell.max == null ? t : Math.max(cell.max, t);
    cell.min = cell.min == null ? t : Math.min(cell.min, t);
    cell.n += 1;
    if (!cell.first) cell.first = now.time;
    cell.last = now.time;
    got += 1;
  }

  /* 裁剪过期日期 */
  const cut = new Date(Date.now() - KEEP_DAYS * 86400000 + 8 * 3600e3);
  const p2 = (x) => String(x).padStart(2, '0');
  const cutKey = cut.getUTCFullYear() + '-' + p2(cut.getUTCMonth() + 1) + '-' + p2(cut.getUTCDate());
  for (const k of Object.keys(o)) if (k < cutKey) delete o[k];

  save(o);
  return { ok: 1, sites: got, total: list.length, date: now.date };
}

module.exports = { run, obsOf, stations, MIN_N, FILE };
