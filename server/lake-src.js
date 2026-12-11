'use strict';
/* 湖泊数据源：wttr.in 主 + Open-Meteo 备
 *
 * 为什么湖泊不走和风：
 *   1) 和风的逐时数据只有 windScale（平均风级），拿不到阵风。而游船停航看的是阵风——
 *      平均 3 级、阵风 6 级，湖面照样出不了船，用平均风会给出「可以坐船」的错误结论；
 *   2) 和风测试 Key 是 500 次/天，还要和 MCP 共用同一个值，城市页对分钟级降水和
 *      雷达回波是真需要，湖泊不该抢这份配额。
 *
 * 湖泊真正缺的是三样：wind_gusts_10m（阵风）、visibility（能见度）、dew_point_2m（露点）。
 *   - wttr.in（WWO）：三样都有，外加 chanceoffog，但只有 3 小时粒度；
 *   - Open-Meteo：三样都有且是逐小时，但按 IP 计日额度，共享 IP 上会被别人打满；
 *   - 和风：三样都没有，只能兜底。
 *
 * 默认顺序 wttr.in → OM → 上层退和风，不是拍脑袋定的：青海湖实测同日
 *   wttr.in 报 -11.7℃，OM（ERA5，网格高程 3195m）报 -26.7℃，差 15℃。
 *   ERA5 在青藏高原冬季系统性偏冷是已知问题，而湖面气温最终是给「穿什么、会不会结冰」用的，
 *   宁可用粒度粗一点的 WWO，也不要一个差 15℃ 的「逐小时」。OM 只当备源。
 * OM 一旦回 429 就熔断 30 分钟，不让每个湖泊页请求都先等一次超时。
 *
 * 水温没有免费的实测源：Copernicus 的 LSWT 是 10 天合成产品，要注册、拉 NetCDF、
 * 在容器里跑科学栈，对一台 2 核 4G 的小站成本不对等。所以用 15 天滑动均温做代理，
 * 只给区间不给精确数字，并在 UI 上标「估算」——宁可承认是估的，也不假装知道水温。
 * 这一步只有 OM 能算（要 15 天历史），拿不到就不显示，不拿 3 天预报硬凑。
 */

const C = require('./core');
const { rd, num, int } = C;

const OM = 'https://api.open-meteo.com/v1/forecast';
const WTTR = 'https://wttr.in';

/* OM 熔断：429 是「今日额度用尽」，重试没有意义，半小时内不再碰它 */
let omDownAt = 0;
const OM_COOL = 30 * 60 * 1000;

/* km/h → 蒲福风级（0~12）。内部所有风力判断都按风级，和 qwHourlyRich 保持同一量纲，
   否则 lake.js 里 `wind <= 1` 那套分档会整体错位一档以上。 */
function bft(kmh) {
  const v = Math.max(0, Number(kmh) || 0);
  if (v < 1) return 0;
  if (v <= 5) return 1;
  if (v <= 11) return 2;
  if (v <= 19) return 3;
  if (v <= 28) return 4;
  if (v <= 38) return 5;
  if (v <= 49) return 6;
  if (v <= 61) return 7;
  if (v <= 74) return 8;
  if (v <= 88) return 9;
  if (v <= 102) return 10;
  if (v <= 117) return 11;
  return 12;
}

/* WMO 天气码 → 四个字以内的中文短语。湖泊只用它判「雾/霾」，不追求准确度 */
function codeText(c) {
  const n = Number(c);
  if (n === 0) return '晴';
  if (n === 1) return '晴间多云';
  if (n === 2) return '多云';
  if (n === 3) return '阴';
  if (n === 45 || n === 48) return '雾';
  if (n >= 51 && n <= 57) return '毛毛雨';
  if (n >= 61 && n <= 67) return '雨';
  if (n >= 71 && n <= 77) return '雪';
  if (n >= 80 && n <= 82) return '阵雨';
  if (n === 85 || n === 86) return '阵雪';
  if (n >= 95) return '雷雨';
  return '多云';
}

/* WWO 天气码 → 中文。和 WMO 是两套编号，混用会把大雾说成「晴」 */
function wwoText(c) {
  const n = Number(c);
  if (n === 113) return '晴';
  if (n === 116) return '多云';
  if (n === 119 || n === 122) return '阴';
  if (n === 143 || n === 248 || n === 260) return '雾';
  if (n >= 176 && n <= 185) return n === 179 || n === 182 ? '雨夹雪' : '阵雨';
  if (n === 200 || n === 386 || n === 389) return '雷雨';
  if (n === 227 || n === 230) return '吹雪';
  if (n >= 263 && n <= 284) return '毛毛雨';
  if (n >= 293 && n <= 299) return '小雨';
  if (n >= 302 && n <= 308) return '大雨';
  if (n === 311 || n === 314 || n === 350 || n === 374 || n === 377) return '冻雨';
  if (n >= 317 && n <= 320) return '雨夹雪';
  if (n >= 323 && n <= 326) return '小雪';
  if (n >= 329 && n <= 338) return '大雪';
  if (n >= 353 && n <= 359) return '阵雨';
  if (n >= 362 && n <= 371) return '阵雪';
  if (n === 392 || n === 395) return '阵雪';
  return '多云';
}

const pad2 = (v) => (v < 10 ? '0' : '') + v;

/* 北京时刻（容器 TZ 可能是 UTC，不能依赖本地时区） */
const bjParts = (ts) => {
  const d = new Date(ts + 8 * 3600 * 1000);
  return {
    y: d.getUTCFullYear(),
    mo: d.getUTCMonth() + 1,
    d: d.getUTCDate(),
    h: d.getUTCHours(),
  };
};

/* ---------- Open-Meteo ---------- */

async function omHourly(lat, lon, elev) {
  const vars = [
    'temperature_2m', 'relative_humidity_2m', 'dew_point_2m',
    'wind_speed_10m', 'wind_gusts_10m', 'visibility',
    'precipitation', 'precipitation_probability', 'cloud_cover', 'weather_code',
  ].join(',');
  const u = `${OM}?latitude=${rd(lat, 3)}&longitude=${rd(lon, 3)}`
    + (Number(elev) > 0 ? `&elevation=${int(elev)}` : '')
    + `&hourly=${vars}&wind_speed_unit=kmh&timezone=Asia%2FShanghai&past_days=1&forecast_days=3`;

  let j = null;
  try { j = await C.httpJson(u, 5000); } catch (e) { j = null; }
  if (!j || !j.hourly || !Array.isArray(j.hourly.time)) {
    if (j === null) omDownAt = Date.now();   /* 429/超时一律熔断，别让下个请求再等 */
    return null;
  }

  const H = j.hourly;
  const nowH = C.hourOf();
  const today = C.ymd();
  const hrs = [];
  for (let i = 0; i < H.time.length && hrs.length < 26; i++) {
    const t = H.time[i];
    const hour = int(t.substr(11, 2));
    const date = t.substr(0, 10);
    /* 只要当前小时之后的 26 小时：景观概率看的都是「往后」，过去的时段没意义 */
    if (date < today) continue;
    if (date === today && hour < nowH) continue;

    const temp = num(H.temperature_2m[i]);
    const hum = num(H.relative_humidity_2m[i]);
    const dew = H.dew_point_2m ? num(H.dew_point_2m[i]) : null;
    const ws = num(H.wind_speed_10m[i]);
    const gu = H.wind_gusts_10m ? num(H.wind_gusts_10m[i]) : null;
    const vis = H.visibility ? num(H.visibility[i]) : null;
    const code = H.weather_code ? num(H.weather_code[i]) : 3;

    hrs.push({
      time: pad2(hour) + ':00',
      hour,
      date,
      temp: isFinite(temp) ? rd(temp, 1) : null,
      hum: isFinite(hum) ? hum : 60,
      dew: isFinite(dew) ? rd(dew, 1) : null,
      wind: bft(ws),
      gust: isFinite(gu) ? bft(gu) : null,
      gustKmh: isFinite(gu) ? Math.round(gu) : null,
      vis: isFinite(vis) ? Math.round(vis) : null,
      windKmh: isFinite(ws) ? Math.round(ws) : null,
      pop: H.precipitation_probability ? (num(H.precipitation_probability[i]) || 0) : 0,
      prec: H.precipitation ? (num(H.precipitation[i]) || 0) : 0,
      cloud: num(H.cloud_cover[i]) || 0,
      text: codeText(code),
      code,
    });
  }
  if (!hrs.length) return null;
  return { hrs, gridElev: int(j.elevation), lat: rd(lat, 3), lon: rd(lon, 3), src: 'om' };
}

/* ---------- wttr.in（WWO） ---------- */

/* 3 小时一段，逐时值靠相邻两点线性插值补出来。
   阵风、能见量在 3 小时内变化平缓，插值误差远小于「缺这个字段」的代价。 */
function interp(pts, ts, key) {
  if (!pts.length) return null;
  if (ts <= pts[0].ts) return pts[0][key];
  const last = pts[pts.length - 1];
  if (ts >= last.ts) return last[key];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    if (ts >= a.ts && ts <= b.ts) {
      const va = a[key], vb = b[key];
      if (va == null) return vb;
      if (vb == null) return va;
      const r = (ts - a.ts) / (b.ts - a.ts || 1);
      return va + (vb - va) * r;
    }
  }
  return null;
}

async function wttrHourly(lat, lon) {
  const u = `${WTTR}/${rd(lat, 3)},${rd(lon, 3)}?format=j1`;
  let j = null;
  try { j = await C.httpJson(u, 5000); } catch (e) { j = null; }
  if (!j || !Array.isArray(j.weather)) return null;

  const pts = [];
  for (const day of j.weather) {
    const date = String(day.date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    for (const h of (day.hourly || [])) {
      const hh = Math.round(int(h.time) / 100) % 24;
      const ts = Date.parse(`${date}T${pad2(hh)}:00:00+08:00`);
      const visKm = num(h.visibility);
      pts.push({
        ts,
        temp: num(h.tempC),
        ws: num(h.windspeedKmph),
        gu: num(h.WindGustKmph),
        /* WWO 的 visibility 单位是公里，"10" 表示 ≥10km，够判雾了 */
        vis: isFinite(visKm) ? visKm * 1000 : null,
        dew: num(h.DewPointC),
        hum: num(h.humidity),
        cloud: num(h.cloudcover),
        pop: num(h.chanceofrain),
        prec: num(h.precipMM),
        code: int(h.weatherCode),
      });
    }
  }
  pts.sort((a, b) => a.ts - b.ts);
  if (pts.length < 8) return null;

  const base = Date.now();
  const baseHour = Math.floor(base / 3600000) * 3600000;
  const hrs = [];
  for (let k = 0; k < 26; k++) {
    const ts = baseHour + k * 3600000;
    const p = bjParts(ts);
    const temp = interp(pts, ts, 'temp');
    const ws = interp(pts, ts, 'ws');
    const gu = interp(pts, ts, 'gu');
    const vis = interp(pts, ts, 'vis');
    const dew = interp(pts, ts, 'dew');
    const humm = interp(pts, ts, 'hum');
    const cloud = interp(pts, ts, 'cloud');
    const pop = interp(pts, ts, 'pop');
    const prec = interp(pts, ts, 'prec');
    /* 天气码是离散值，插值没有意义，取最近的一点 */
    let code = 113;
    let best = Infinity;
    for (const q of pts) {
      const d = Math.abs(q.ts - ts);
      if (d < best) { best = d; code = q.code; }
    }
    hrs.push({
      time: pad2(p.h) + ':00',
      hour: p.h,
      date: `${p.y}-${pad2(p.mo)}-${pad2(p.d)}`,
      temp: isFinite(temp) ? rd(temp, 1) : null,
      hum: isFinite(humm) ? humm : 65,
      dew: isFinite(dew) ? rd(dew, 1) : null,
      wind: bft(ws),
      gust: isFinite(gu) ? bft(gu) : null,
      gustKmh: isFinite(gu) ? Math.round(gu) : null,
      vis: isFinite(vis) ? Math.round(vis) : null,
      windKmh: isFinite(ws) ? Math.round(ws) : null,
      pop: isFinite(pop) ? Math.round(pop) : 0,
      prec: isFinite(prec) ? rd(prec, 1) : 0,
      cloud: isFinite(cloud) ? Math.round(cloud) : 0,
      text: wwoText(code),
      code,
      /* 3 小时粒度的标记，AI 文案里不要把它说成逐时实测 */
      coarse: true,
    });
  }
  return { hrs, gridElev: int(0), lat: rd(lat, 3), lon: rd(lon, 3), src: 'wttr' };
}

/* 逐时：结构对齐 qwHourlyRich，额外带 gust / vis / dew 三个湖泊专用字段。
   湖面没有站点实测，只能取模式格点；elev 传湖面海拔，让 OM 据此重算气温。 */
async function hourly(lat, lon, elev) {
  const ck = `lakeh3:${rd(lat, 3)},${rd(lon, 3)},${int(elev)}`;
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;

  let out = await wttrHourly(lat, lon);
  if (!out && Date.now() - omDownAt > OM_COOL) out = await omHourly(lat, lon, elev);
  if (!out) return null;

  C.cacheWrite(ck, out, 900);
  return out;
}

/* 水温估算 + 封湖判断
 *
 * 水温：湖表温度与气温的滑动平均强相关，但水体比热容大，响应滞后十几天。
 *   取 15 天滑动均温 × 0.85 + 1.5，再夹到 0℃ 以上（水体在结冰前不会低于 0）。
 *   系数是经验值：浅水湖接近 1.0，深水湖（青海湖、喀纳斯）滞后更明显、系数更低。
 *   统一取 0.85，误差 ±2~3℃，所以只给分档，不给精确数字。
 *
 * 封湖：不需要水温，用积寒（Freezing Degree Days）判断——
 *   过去 15 天里日最低温低于 0 的部分逐日累加。北方湖 11 月底到 12 月初
 *   积寒过百就开始封湖，静水浅湖比深湖早。
 */
/* WWO 的日高低温：只有 3 天，够做弱代理，不够做 15 天滑动 */
async function wttrDaily(lat, lon) {
  const ck = `wtrd:${rd(lat, 2)},${rd(lon, 2)}`;
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;
  const u = `${WTTR}/${rd(lat, 3)},${rd(lon, 3)}?format=j1`;
  let j = null;
  try { j = await C.httpJson(u, 5000); } catch (e) { j = null; }
  if (!j || !Array.isArray(j.weather)) return null;
  const days = [];
  for (const d of j.weather) {
    const mx = num(d.maxtempC), mn = num(d.mintempC);
    if (isFinite(mx) && isFinite(mn)) {
      days.push({ date: String(d.date || ''), tmax: mx, tmin: mn, mean: (mx + mn) / 2 });
    }
  }
  if (days.length < 2) return null;
  const out = { days };
  C.cacheWrite(ck, out, 21600);
  return out;
}

/* OM 挂掉时的弱代理：用未来 3 天均温代替 15 天滑动均温。
 *   积寒没有再分析可用，只能假设「未来几天≈过去 15 天的平均态」，
 *   即 fdd ≈ 15 × max(0, -tMean)。寒潮刚过的头两天会低估，所以照样标估算，
 *   并带上 span 让前端把口径说清楚，不冒充 15 天。 */
async function waterFallback(lat, lon) {
  const d = await wttrDaily(lat, lon);
  if (!d) return null;
  const today = C.ymd();
  const use = d.days.filter((x) => x.date >= today).slice(0, 3);
  if (use.length < 2) return null;

  let sum = 0;
  for (const x of use) sum += x.mean;
  const tMean = sum / use.length;
  const est = Math.max(0, tMean * 0.85 + 1.5);

  let band = 'mild';
  if (est < 4) band = 'cold';
  else if (est < 12) band = 'cool';
  else if (est < 22) band = 'mild';
  else if (est < 28) band = 'warm';
  else band = 'hot';

  const fdd = Math.round(Math.max(0, -tMean) * 15);
  const ice = fdd >= 120 ? 'likely' : fdd >= 60 ? 'edge' : 'open';

  return {
    est: rd(est, 1),
    band,
    fdd,
    ice,
    tMean: rd(tMean, 1),
    days: use.length,
    span: use.length,
    estimated: true,
    approx: true,
  };
}

async function water(lat, lon, elev, name) {
  const ck = `lakew:${rd(lat, 2)},${rd(lon, 2)}`;
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;

  /* 第一优先：本地湖温账本。
     账本是一阶热储模型逐日递推出来的，有热惯性，比「15 天均温 × 0.85」那种静态回归
     更接近真实湖温；而且不依赖任何外部接口，OM/wttr 全挂它也照常出数。
     账本历史不足 5 天时 tempOf 返回 null，自动落到下面的在线估算。 */
  try {
    const book = require('./lakebook').tempOf(name, lat, lon, elev);
    if (book && book.est != null) {
      C.cacheWrite(ck, book, 21600);
      return book;
    }
  } catch (e) { /* 账本异常绝不能拖垮水温这条链路，静默降级 */ }

  if (Date.now() - omDownAt <= OM_COOL) return waterFallback(lat, lon);   /* OM 刚 429 过，别白等 */

  const u = `${OM}?latitude=${rd(lat, 2)}&longitude=${rd(lon, 2)}`
    + (Number(elev) > 0 ? `&elevation=${int(elev)}` : '')
    + '&daily=temperature_2m_mean,temperature_2m_min'
    + '&past_days=15&forecast_days=1&timezone=Asia%2FShanghai';

  let j = null;
  try { j = await C.httpJson(u, 5000); } catch (e) { j = null; }
  if (!j || !j.daily || !Array.isArray(j.daily.temperature_2m_mean)) {
    omDownAt = Date.now();
    return waterFallback(lat, lon);
  }

  const mean = j.daily.temperature_2m_mean.filter((v) => v != null);
  const min = j.daily.temperature_2m_min.filter((v) => v != null);
  if (mean.length < 5) return waterFallback(lat, lon);

  let sum = 0;
  for (const v of mean) sum += Number(v);
  const tMean = sum / mean.length;

  let fdd = 0;
  for (const v of min) if (Number(v) < 0) fdd += -Number(v);

  const est = Math.max(0, tMean * 0.85 + 1.5);

  let band = 'mild';
  if (est < 4) band = 'cold';
  else if (est < 12) band = 'cool';
  else if (est < 22) band = 'mild';
  else if (est < 28) band = 'warm';
  else band = 'hot';

  /* 积寒阈值：静水浅湖约 60 起边缘、120 基本封湖；
     流动水体（水库、河湖）会晚一些，这里不区分，宁可报「可能」 */
  const ice = fdd >= 120 ? 'likely' : fdd >= 60 ? 'edge' : 'open';

  const out = {
    est: rd(est, 1),
    band,
    fdd: Math.round(fdd),
    ice,
    tMean: rd(tMean, 1),
    days: mean.length,
    span: mean.length,
    /* 数据是估算，前端要如实标出来 */
    estimated: true,
  };
  C.cacheWrite(ck, out, 21600);   /* 6 小时，水温不会一小时变一次 */
  return out;
}

module.exports = { hourly, water, bft, codeText, wwoText, wttrHourly, waterFallback };