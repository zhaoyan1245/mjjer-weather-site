'use strict';
/* 顶部实时天气播报（nowcast）：把「马上要变」的天气压成一行字。
   覆盖三类：
     1) 雨 —— 还在下多久停 / 几分钟后开始下、下多久
     2) 雪 —— 同上，相态认和风 minutely 的 type
     3) 雾 —— 实况已经起雾（带能见度），或未来 3 小时内有雾
   雷暴、大风、冰雹、沙尘这类有正式预警的，交给顶部预警条，这里不抢戏。
   降水只算未来 2 小时（雾看 3 小时），更远交给逐小时预报，不硬猜。 */

const C = require('./core');
const P = require('./providers');

const STEP_MIN = 5;
/* 一个 5 分钟时段的降水量下限（mm）。0.02mm/5min ≈ 0.24mm/h，
   已经把「湿度大但没落地」的毛毛值排除在外 */
const WET_MM = 0.02;
/* 未来几小时内找雾 */
const FOG_LOOKAHEAD_H = 3;

const LEVEL_RAIN = [
  [0.5, '毛毛雨'], [2.5, '小雨'], [8, '中雨'], [16, '大雨'], [999, '暴雨'],
];
/* 雪的分级按水当量（mm/h）。5 分钟一格的数据撑不起「暴雪」这种结论，
   最高只说到「大雪」——真暴雪交给预警和逐小时去讲 */
const LEVEL_SNOW = [
  [0.2, '零星小雪'], [0.6, '小雪'], [1.5, '中雪'], [999, '大雪'],
];

function levelOf(kind, mmh) {
  const table = kind === 'snow' ? LEVEL_SNOW : LEVEL_RAIN;
  for (const [cap, name] of table) if (mmh < cap) return name;
  return table[table.length - 1][1];
}

function hm(ts) {
  const d = new Date(ts + 8 * 3600e3);
  return C.pad2(d.getUTCHours()) + ':' + C.pad2(d.getUTCMinutes());
}

function hmShift(deltaH) {
  return hm(Date.now() + deltaH * 3600e3);
}

/* 分钟数说成人话：80 → 「1 小时 20 分钟」 */
function durText(min) {
  min = Math.max(5, Math.round(min / 5) * 5);
  if (min < 60) return min + ' 分钟';
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h + ' 小时' + (m ? ' ' + m + ' 分钟' : '');
}

/* ---------------- 降水 ---------------- */
function precipEvent(m, nowText) {
  if (!m || !Array.isArray(m.minutely) || !m.minutely.length) return null;

  const nowMs = Date.now();
  const items = [];
  for (const it of m.minutely) {
    if (!it || !it.fxTime) continue;
    const ts = Date.parse(String(it.fxTime));
    if (!isFinite(ts)) continue;
    /* precip 是「这 5 分钟下了多少毫米」，×12 换成 mm/h */
    const mm = it.precip != null ? C.num(it.precip) : 0;
    items.push({
      ts, mm,
      v: C.rd(mm * 12, 1),
      wet: mm >= WET_MM,
      type: it.type === 'snow' ? 'snow' : 'rain',
    });
  }
  if (!items.length) return null;
  items.sort((a, b) => a.ts - b.ts);

  /* 当前时段：第一个还没走完的那个 5 分钟 */
  let cur = items.findIndex((x) => x.ts + STEP_MIN * 60000 > nowMs);
  if (cur < 0) cur = items.length - 1;

  const lastTs = items[items.length - 1].ts + STEP_MIN * 60000;
  let state = 'none';
  let startTs = 0, endTs = 0, kind = 'rain', peak = 0;

  if (items[cur].wet) {
    state = 'now';
    startTs = items[cur].ts;
    let k = cur;
    while (k < items.length && items[k].wet) {
      if (items[k].type === 'snow') kind = 'snow';
      peak = Math.max(peak, items[k].v);
      k++;
    }
    endTs = k < items.length ? items[k].ts : lastTs;
    if (items[cur].type === 'snow') kind = 'snow';
  } else {
    const next = items.findIndex((x, i) => i > cur && x.wet);
    if (next > 0) {
      state = 'soon';
      startTs = items[next].ts;
      let k = next;
      while (k < items.length && items[k].wet) {
        if (items[k].type === 'snow') kind = 'snow';
        peak = Math.max(peak, items[k].v);
        k++;
      }
      endTs = k < items.length ? items[k].ts : lastTs;
      if (items[next].type === 'snow') kind = 'snow';
    }
  }

  if (state === 'none') return { state: 'none', kind: 'none', peak: 0 };

  const isSnow = kind === 'snow';
  const word = isSnow ? '雪' : '雨';
  /* 「现在下的是多大的雨」看当前这一格；「等下要下多大」才看峰值 */
  let name = state === 'now'
    ? levelOf(kind, C.num(items[cur].v))
    : levelOf(kind, peak);

  /* 相态仲裁：实况是地面观测，雨雪相态以实况为准。和风 minutely 在雨雪转换
     边界常滞后——实况已转雪、分钟级整段还标 rain，条子会和主卡打架。
     只约束「正在下」这一段；实况没提雨雪相态就不动。 */
  if (nowText && state === 'now') {
    const obsSnow = SNOW_WORD.test(nowText), obsRain = RAIN_WORD.test(nowText);
    if (obsSnow && kind !== 'snow') { kind = 'snow'; name = nowText; }
    else if (obsRain && kind !== 'rain') { kind = 'rain'; name = levelOf('rain', peak); }
  }

  let text = '';
  let short = '';
  let minutesLeft = null, minutesUntil = null;

  if (state === 'now') {
    minutesLeft = Math.max(0, Math.round((endTs - nowMs) / 60000));
    if (endTs >= lastTs) {
      /* 一路下到窗口边缘：不能说「0 分钟后停」 */
      text = `${name}，两小时内不会停`;
      short = '看逐小时要下到几点';
    } else if (minutesLeft <= STEP_MIN) {
      text = `${name}，即将转停`;
      short = '就这几分钟了';
    } else {
      text = `${name}，预计 ${durText(minutesLeft)}后停`;
      short = `大约停到 ${hm(endTs)}`;
    }
  } else {
    minutesUntil = Math.max(0, Math.round((startTs - nowMs) / 60000));
    const dur = Math.round((endTs - startTs) / 60000);
    text = dur <= 10
      ? `${hm(startTs)} 起有${word}，一阵就过`
      : `${hm(startTs)} 起有${word}，约持续 ${durText(dur)}`;
    /* 主文案已经带了开始时刻，这里只在「快到了」时补一句有用的 */
    short = minutesUntil <= 20
      ? (isSnow ? '快到了，路面要滑' : '快到了，出门带伞')
      : '';
  }

  return {
    state, kind, name, text, short,
    minutesLeft, minutesUntil,
    startAt: startTs ? hm(startTs) : '',
    endAt: endTs ? hm(endTs) : '',
    peak: C.rd(peak, 1),
    tag: state === 'now' ? '实时' : '临近',
  };
}

/* 实况已经在下了，分钟级却没给（和风 minutely 偶尔整段空，雪天尤其常见）。
   这时候不能报「无降水」—— 抬头就能看见雪。 */
const RAIN_WORD = /雨|雷阵雨|阵雨|毛毛雨|冰粒|霰/;
const SNOW_WORD = /雪|阵雪|米雪|冰晶/;

function obsPrecipEvent(now, mHasData) {
  if (!now) return null;
  const text = String(now.text || '');
  const wet = C.num(now.precip) > 0 || RAIN_WORD.test(text) || SNOW_WORD.test(text);
  if (!wet) return null;
  const kind = SNOW_WORD.test(text) ? 'snow' : (RAIN_WORD.test(text) ? 'rain' : 'rain');
  const name = text || (kind === 'snow' ? '雪' : '雨');
  const t = now.obsTime ? String(now.obsTime).substr(11, 5) : '';
  return {
    state: 'now', kind, name,
    /* 别写「2 小时内不再下」——实况正在下的时候，这句话自己打自己的脸。
       分钟级没给时段就是没给，照实说，让用户以实况为准。 */
    text: `实况${name}，分钟级暂无停歇时间`,
    short: t ? `${t} 实况观测` : '以实况为准',
    tag: '实况',
    fromObs: 1,
  };
}

/* ---------------- 雾 ---------------- */
/* 实况「有雾」不只看字面：text 里有「雾」算，能见度掉到 1km 以下也算 */
function fogLevel(now) {
  if (!now) return null;
  const text = String(now.text || '');
  const vis = now.vis;
  const hasFogWord = /雾/.test(text);
  const thick = isFinite(vis) && vis < 1;
  if (!hasFogWord && !thick) return null;
  return {
    name: thick ? '浓雾' : (/浓雾/.test(text) ? '浓雾' : '雾'),
    vis: isFinite(vis) ? vis : null,
  };
}

function fogEvent(now, hourly) {
  const lv = fogLevel(now);
  if (lv) {
    const v = lv.vis;
    let text = `${lv.name}，能见度偏低`;
    if (v != null && v < 10) {
      text = `${lv.name}，能见度约 ${v} 公里`;
    }
    return {
      state: 'now', kind: 'fog', name: lv.name, text,
      short: v != null && v < 1 ? '开雾灯，拉开车距' : '视距变差，注意车速',
      tag: '起雾',
    };
  }
  if (!Array.isArray(hourly)) return null;
  /* 逐小时里找第一个「雾」；和风 24h 从当前小时起算 */
  for (let i = 0; i < Math.min(hourly.length, FOG_LOOKAHEAD_H + 1); i++) {
    const h = hourly[i] || {};
    if (/雾/.test(String(h.text || ''))) {
      const t = h.time || hmShift(i);
      return {
        state: 'soon', kind: 'fog', name: '雾',
        text: `${t} 前后起雾`,
        short: '能见度可能转差',
        tag: '将起雾',
        startAt: t,
      };
    }
  }
  return null;
}

/* ---------------- 组装 ---------------- */
async function cachedNow(loc) {
  const ck = 'ncn:' + loc;
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;
  const n = await P.qwNow(loc).catch(() => null);
  if (n) C.cacheWrite(ck, n, 600);
  return n;
}

async function cachedHourly(loc) {
  const ck = 'nch:' + loc;
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;
  const h = await P.qwHourly(loc).catch(() => null);
  if (h) C.cacheWrite(ck, h, 1200);
  return h;
}

async function run(pl, elev) {
  const loc = C.rd(pl.lon, 2) + ',' + C.rd(pl.lat, 2);
  const ck = 'nowcast2:' + loc;
  const fresh = C.cacheRead(ck);
  if (fresh) return Object.assign({ code: '200', cached: 1 }, fresh.data);

  const [m, now] = await Promise.all([
    P.qwMinutely(loc).catch(() => null),
    cachedNow(loc),
  ]);

  let pe = null;
  try { pe = precipEvent(m, now && now.text); } catch (e) { pe = null; }

  /* 只有「雨雪这边没话可说」时才去要逐小时，省一次和风调用 */
  let hourly = null;
  if (!pe || pe.state === 'none') hourly = await cachedHourly(loc);
  const fe = fogEvent(now, hourly);

  /* 优先级：正在下 > 正在起雾 > 即将下 > 即将起雾 > 无事。
     雨雪和雾能同时成立（雾天飘雨），主行给降水、副行挂雾 */
  const mHasData = !!(m && Array.isArray(m.minutely) && m.minutely.length);
  const oe = (!pe || pe.state === 'none') ? obsPrecipEvent(now, mHasData) : null;

  let main = null, extra = '';
  if (pe && pe.state === 'now') {
    main = pe;
    if (fe) extra = fe.text;
  } else if (oe) {
    /* 实况在下、分钟级没给：实况优先于雾，但把雾挂在副行 */
    main = oe;
    if (fe) extra = fe.text;
  } else if (fe && fe.state === 'now') {
    main = fe;
    if (pe && pe.state === 'soon') extra = pe.text;
  } else if (pe && pe.state === 'soon') {
    main = pe;
    if (fe) extra = fe.text;
  } else if (fe) {
    main = fe;
  }

  const at = Date.now();
  let out;
  if (!main) {
    out = {
      state: 'none', kind: 'none', text: '未来两小时无降水',
      short: '再往后看逐小时', tag: '2 小时',
      fog: 0, precip: 0,
    };
  } else {
    out = Object.assign({}, main, {
      short: [main.short, extra].filter(Boolean).join(' · '),
      fog: main.kind === 'fog' || fe ? 1 : 0,
      precip: main.kind === 'rain' || main.kind === 'snow' ? 1 : 0,
    });
  }
  out.at = at;
  out.summary = m && m.summary != null ? String(m.summary) : '';
  out.vis = now && isFinite(now.vis) ? now.vis : null;
  out.obs = now && now.text ? String(now.text) : '';

  if (!m && !now) {
    const last = C.cacheRead(ck, true);
    if (last) return Object.assign({ code: '200', stale: 1 }, last.data);
    return { code: '503', msg: '临近天气暂时取不到' };
  }

  C.cacheWrite(ck, out, 300);
  return Object.assign({ code: '200' }, out);
}

module.exports = { run, precipEvent, fogEvent, fogLevel };