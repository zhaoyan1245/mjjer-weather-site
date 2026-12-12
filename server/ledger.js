'use strict';
/* 预报准确率账本：每天把各家（和风 / UApiPro / Open-Meteo / 中央气象台）对当天的日高低温存一份，
   第二天用 Open-Meteo 的再分析实况对账，滚动累计 MAE。
   零依赖，数据落 /data/ledger.json。 */

const fs = require('fs');
const path = require('path');
const C = require('./core');
const P = require('./providers');
/* 山顶站实况采样：给山头提供「实测极值」基准，替代 9km 再分析 */
const PL = require('./jobs/peak-log');

const FILE = path.join(C.CACHE_DIR, 'ledger.json');
const KEEP_DAYS = 45;

/* 记账用的代表点：九个城市铺开从东北到西南，六座山覆盖主要山地气候带。
   刻意不用「访问量自动选点」——这个站明确不埋统计，账本的点位也不该跟人走。 */
const PLACES = [
  { key: '北京', lat: 39.90, lon: 116.40, scenic: false, ua: '110000' },
  { key: '哈尔滨', lat: 45.75, lon: 126.63, scenic: false, ua: '230100' },
  { key: '西安', lat: 34.34, lon: 108.94, scenic: false, ua: '610100' },
  { key: '上海', lat: 31.23, lon: 121.47, scenic: false, ua: '310000' },
  { key: '合肥', lat: 31.86, lon: 117.28, scenic: false, ua: '340100' },
  { key: '武汉', lat: 30.59, lon: 114.31, scenic: false, ua: '420100' },
  { key: '成都', lat: 30.57, lon: 104.07, scenic: false, ua: '510100' },
  { key: '昆明', lat: 25.04, lon: 102.71, scenic: false, ua: '530100' },
  { key: '广州', lat: 23.13, lon: 113.26, scenic: false, ua: '440100' },

  { key: '黄山风景区', lat: 30.14, lon: 118.16, hf: '2598781', scenic: true, elev: 1860 },
  { key: '庐山', lat: 29.57, lon: 115.98, scenic: true, elev: 1474 },
  { key: '九华山', lat: 30.46, lon: 117.82, scenic: true, elev: 1344 },
  { key: '峨眉山', lat: 29.52, lon: 103.33, scenic: true, elev: 3079 },
  { key: '五台山', lat: 39.07, lon: 113.57, scenic: true, elev: 3061 },
  { key: '泰山', lat: 36.26, lon: 117.10, scenic: true, elev: 1532 },
];

/* 华风免费档没有逐日接口（5day 返回 403），只在实况与景点点位里用，不上账。
   UApiPro 有日级预报但没有景区点位——只有城市能查，山头那一列会一直是空的；
   中央气象台 NMC 同样只解析城市站点、无景区点位。
   所以山顶点位只跟和风 / Open-Meteo 记，避免拿市区预报去评山上的准确率。 */
const SRCS = ['qw', 'om', 'caiyun', 'uapi', 'nmc'];

function load() {
  try {
    const o = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (!o || typeof o !== 'object') throw new Error('bad');
    if (!o.days) o.days = {};
    if (!o.score) o.score = {};
    for (const s of SRCS) {
      for (const p of PLACES) {
        const k = s + '|' + p.key;
        if (!o.score[k]) o.score[k] = { n: 0, hit: 0, eMax: 0, eMin: 0, last: '' };
      }
    }
    return o;
  } catch (e) {
    const o = { days: {}, score: {}, updated: 0 };
    for (const s of SRCS) {
      for (const p of PLACES) o.score[s + '|' + p.key] = { n: 0, hit: 0, eMax: 0, eMin: 0, last: '' };
    }
    return o;
  }
}

function save(o) {
  const tmp = FILE + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(o));
    fs.renameSync(tmp, FILE);
  } catch (e) { console.error('[ledger] save', e && e.message); }
}

/* 从字符串日期算天数差，用于裁剪历史 */
function dayDiff(a, b) {
  const ta = Date.parse(a + 'T00:00:00Z');
  const tb = Date.parse(b + 'T00:00:00Z');
  if (!isFinite(ta) || !isFinite(tb)) return 0;
  return Math.round((tb - ta) / 86400000);
}

function ymdOffset(n) {
  const d = new Date(Date.now() + n * 86400000);
  const p = (x) => String(x).padStart(2, '0');
  /* 用北京时间切日 */
  const bj = new Date(d.getTime() + 8 * 3600e3);
  return bj.getUTCFullYear() + '-' + p(bj.getUTCMonth() + 1) + '-' + p(bj.getUTCDate());
}

async function omDaily(lat, lon) {
  const u = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}`
    + '&daily=temperature_2m_max,temperature_2m_min&timezone=Asia%2FShanghai&past_days=3&forecast_days=3';
  const j = await C.httpJson(u, 4000);
  if (!j || !j.daily || !Array.isArray(j.daily.time)) return null;
  const out = {};
  j.daily.time.forEach((t, i) => {
    out[t] = {
      tmax: Number(j.daily.temperature_2m_max[i]),
      tmin: Number(j.daily.temperature_2m_min[i]),
    };
  });
  return out;
}

function pickDay(list, date) {
  if (!Array.isArray(list)) return null;
  const hit = list.find((d) => d && d.date === date);
  if (!hit) return null;
  const tmax = Number(hit.tempMax);
  const tmin = Number(hit.tempMin);
  if (!isFinite(tmax) || !isFinite(tmin)) return null;
  return { tmax, tmin };
}

/* 取三家对「今天」的日高低温 */
async function collect(place, today) {
  const row = {};

  /* 后台关掉的源不再取数：账本上一格空白，比记一串「关掉后才有的失败」干净 */
  if (C.srcEnabled('qweather')) {
    try {
      const qw = await P.qwDaily(`${place.lon.toFixed(2)},${place.lat.toFixed(2)}`);
      const v = pickDay(qw, today);
      if (v) row.qw = v;
    } catch (e) {}
  }

  if (C.srcEnabled('openmeteo')) {
    try {
      const om = await omDaily(place.lat, place.lon);
      const v = om && om[today];
      if (v && isFinite(v.tmax) && isFinite(v.tmin)) row.om = v;
    } catch (e) {}
  }

  /* 彩云天气：格点 + 雷达同化，城市和山头都能按坐标取，
     所以它是账本里少数能同时覆盖两类点位的源 */
  if (C.srcEnabled('caiyun')) {
    try {
      const cy = await P.caiyunDaily(place.lat, place.lon, 7);
      const v = pickDay(cy, today);
      if (v) row.caiyun = v;
    } catch (e) {}
  }

  /* UApiPro：只认城市 adcode，山顶点位没有对应记录，直接跳过 */
  if (place.ua && C.srcEnabled('uapi')) {
    try {
      const ua = await P.uapiDaily('', place.ua);
      const v = pickDay(ua, today);
      if (v) row.uapi = v;
    } catch (e) {}
  }

  /* 中央气象台 NMC：按城市名解析站点，只有城市、无景区点位，山头跳过 */
  if (!place.scenic && C.srcEnabled('nmc')) {
    try {
      const nm = await P.nmcDaily(place.key);
      const v = pickDay(nm, today);
      if (v) row.nmc = v;
    } catch (e) {}
  }

  return row;
}

/* Open-Meteo 再分析值当作「实况」基准，用来复盘前一日的预报。
   omDaily 带 past_days=3，所以 OM 今天限流、明天恢复时，最多能补记前面三天的账——
   按地点一次请求覆盖多天，不为了补账把额度再打满一次。 */
async function settle(o, today) {
  let changed = 0;
  const dates = Object.keys(o.days).filter((d) => d < today && dayDiff(d, today) <= 5).sort();
  if (!dates.length) return 0;

  for (const place of PLACES) {
    const need = dates.filter((d) => {
      const rec = o.days[d] && o.days[d][place.key];
      return rec && !rec.settled;
    });
    if (!need.length) continue;

    /* 山头优先用山顶站实测极值当基准：OM 的 9km 网格对孤峰系统性偏冷
       （黄山光明顶实测 −0.2℃ vs 站点 4.4℃），拿它评彩云会把最准的源记成最差。
       城市点位没有站，照旧用再分析；站点样本不足（< MIN_N）时回落 OM。
       只有在「这一批里没有任何一天缺站点真值」时，才不请求 OM。 */
    const obsMap = {};
    let needOm = false;
    for (const d of need) {
      const so = place.scenic ? PL.obsOf(d, place.key) : null;
      if (so) obsMap[d] = so;
      else needOm = true;
    }

    let om = null;
    if (needOm) {
      /* 再分析是本轮还需要的基准，被后台关掉就整段跳过，不做「自我对账」 */
      if (!C.srcEnabled('openmeteo')) continue;
      try { om = await omDaily(place.lat, place.lon); } catch (e) { om = null; }
      if (!om) continue;
    }

    for (const d of need) {
      const rec = o.days[d][place.key];
      let obs = null, obsSrc = 'station';
      if (obsMap[d]) {
        obs = { tmax: obsMap[d].tmax, tmin: obsMap[d].tmin };
      } else {
        const v = om && om[d];
        if (!v || !isFinite(v.tmax) || !isFinite(v.tmin)) continue;
        obs = v;
        obsSrc = 'om';
      }
      /* 趋势按天落一行：[命中数, 总数]，只存聚合值，
         一天一个源两个数字，90 天也就三四十 KB，不会把文件撑大 */
      const tr = o.trend || (o.trend = {});
      const cell = tr[d] || (tr[d] = {});
      for (const s of SRCS) {
        const f = rec[s];
        if (!f) continue;
        const k = s + '|' + place.key;
        const st = o.score[k] || (o.score[k] = { n: 0, hit: 0, eMax: 0, eMin: 0, last: '' });
        const dMax = Math.abs(f.tmax - obs.tmax);
        const dMin = Math.abs(f.tmin - obs.tmin);
        const ok = dMax <= 2 && dMin <= 2;
        st.n += 1;
        if (ok) st.hit = (st.hit || 0) + 1;
        st.eMax += dMax;
        st.eMin += dMin;
        st.last = d;
        /* 这一格是用站点实测还是再分析基准算出来的，分开存，看板上能看出可信度 */
        if (obsSrc === 'station') st.stn = (st.stn || 0) + 1;
        else st.omn = (st.omn || 0) + 1;
        const c = cell[s] || (cell[s] = [0, 0]);
        c[1] += 1;
        if (ok) c[0] += 1;
      }
      rec.settled = true;
      rec.obs = obs;
      rec.obsSrc = obsSrc;
      changed++;
    }
  }
  return changed;
}

/* 回填：老数据在加趋势之前就结算完了（settled 已置位），不会再走一遍。
   但每天每个地点的 obs 和各源原始预测都还留在 days 里，
   直接本地重算一遍就能把历史补成趋势，不额外请求任何接口。 */
function backfillTrend(o) {
  const tr = o.trend || (o.trend = {});
  let added = 0;
  for (const d of Object.keys(o.days)) {
    if (tr[d]) continue;
    const day = o.days[d];
    const cell = {};
    let any = false;
    for (const pk of Object.keys(day)) {
      const rec = day[pk];
      if (!rec || !rec.settled || !rec.obs) continue;
      for (const s of SRCS) {
        const f = rec[s];
        if (!f) continue;
        const dMax = Math.abs(f.tmax - rec.obs.tmax);
        const dMin = Math.abs(f.tmin - rec.obs.tmin);
        const c = cell[s] || (cell[s] = [0, 0]);
        c[1] += 1;
        if (dMax <= 2 && dMin <= 2) c[0] += 1;
        any = true;
      }
    }
    if (any) { tr[d] = cell; added++; }
  }
  return added;
}

async function run(force) {
  const o = load();
  const today = ymdOffset(0);
  if (!o.days[today] || force) {
    const day = {};
    for (const place of PLACES) {
      const row = await collect(place, today);
      if (Object.keys(row).length) day[place.key] = row;
    }
    if (Object.keys(day).length) o.days[today] = day;
  }
  await settle(o, today);
  const filled = backfillTrend(o);
  if (filled) console.log('[ledger] 回填趋势 ' + filled + ' 天');

  /* 裁掉太老的历史，避免文件无限长 */
  for (const d of Object.keys(o.days)) {
    if (dayDiff(d, today) > KEEP_DAYS) delete o.days[d];
  }
  /* 趋势单独留 90 天：天数多但每行只有几个数字 */
  if (o.trend) {
    for (const d of Object.keys(o.trend)) {
      if (dayDiff(d, today) > 90) delete o.trend[d];
    }
  }
  o.updated = Date.now();
  save(o);
  return o;
}

/* 对外：给前端一张表 */
function report() {
  const o = load();
  const rows = PLACES.map((p) => {
    const cells = {};
    for (const s of SRCS) {
      const st = o.score[s + '|' + p.key] || { n: 0, hit: 0, eMax: 0, eMin: 0, last: '' };
      cells[s] = {
        n: st.n,
        hit: st.hit || 0,
        /* 准确度 = 当天最高温与最低温都在 ±2℃ 内的天数占比。
           MAE 只说明平均偏了多少，说不清「有几天是报对的」，所以主指标换成命中率，
           MAE 留作小字辅助 */
        acc: st.n ? Math.round(((st.hit || 0) / st.n) * 100) : null,
        maeMax: st.n ? Math.round((st.eMax / st.n) * 10) / 10 : null,
        maeMin: st.n ? Math.round((st.eMin / st.n) * 10) / 10 : null,
        last: st.last || '',
        /* 基准来源：山头自 2026-12-12 起用山顶站实测极值，城市仍是再分析。
           两者混在一起算 MAE 会让前后不可比，所以把次数透出去让看板标明。 */
        stn: st.stn || 0,
        omn: st.omn || 0,
      };
    }
    let best = '', bestAcc = null;
    for (const s of SRCS) {
      const c = cells[s];
      if (!c || c.acc == null) continue;
      if (bestAcc == null || c.acc > bestAcc) { bestAcc = c.acc; best = s; }
    }
    return { place: p.key, scenic: !!p.scenic, cells, best, bestAcc };
  });
  const days = Object.keys(o.days).sort().reverse();
  const total = rows.reduce((m, r) => Math.max(m, ...SRCS.map((s) => r.cells[s].n)), 0);
  /* 趋势给前端画线：按日期升序，每个源一条 pct 序列；没数据的日子留 null 让线断开 */
  const trend = [];
  const tr = o.trend || {};
  const start = ymdOffset(89);
  for (const d of Object.keys(tr).sort()) {
    if (d < start) continue;
    const row = { date: d };
    for (const s of SRCS) {
      const c = tr[d] && tr[d][s];
      row[s] = c && c[1] ? Math.round((c[0] / c[1]) * 100) : null;
      row[s + 'N'] = c ? c[1] : 0;
    }
    trend.push(row);
  }
  return {
    code: '200',
    places: rows,
    srcs: SRCS,
    days: days.slice(0, 30),
    trend,
    total,
    updated: o.updated || 0,
    /* 基准不再只有一种：山头用山顶站实测极值，城市仍用再分析 */
    basis: '城市＝Open-Meteo 再分析；山头＝山顶站当日实测极值（每小时采样，样本≥8 才采用，样本不足回落再分析）',
    rule: '当天最高温、最低温误差都在 ±2℃ 以内算报对',
  };
}

let started = false;
function start() {
  if (started) return;
  started = true;
  setTimeout(() => { run().catch((e) => console.error('[ledger] init', e && e.message)); }, 90e3);
  /* 每 6 小时复查一次；当天已记录则只做结算 */
  setInterval(() => { run().catch((e) => console.error('[ledger] tick', e && e.message)); }, 6 * 3600e3);
  console.log('[ledger] 准确率账本已启动');
}

module.exports = { start, run, report, PLACES };