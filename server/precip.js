'use strict';
/* 降水：分钟级 / 72 小时相态 / 本月雪况 / 水文曲线 */

const C = require('./core');
const P = require('./providers');
const { CFG, rd, num, int, ymd } = C;

/* 降水 → 雪深（cm）：按气温重算相态，不信模型自带的 snowfall */
function snowCm(p, t) {
  if (p <= 0) return 0;
  if (t <= 0.5) return p * 0.9;
  if (t <= 1.5) return p * 0.5;
  if (t <= 2.5) return p * 0.2;
  return 0;
}

/* ---------- 水文曲线（Open-Meteo） ---------- */
async function hydro(lat, lon, elev = 0) {
  const ck = `hydro2:${rd(lat, 3)},${rd(lon, 3)},${int(elev)}`;
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;

  const url = 'https://api.open-meteo.com/v1/forecast'
    + `?latitude=${lat}&longitude=${lon}`
    + (elev > 0 ? `&elevation=${int(elev)}` : '')
    + '&hourly=precipitation,rain,showers,snowfall,relative_humidity_2m,wind_speed_10m,'
    + 'cloud_cover,surface_pressure,temperature_2m,weather_code'
    + '&forecast_days=4&timezone=Asia%2FShanghai';
  const j = await C.httpJson(url, 4500);
  if (!j || !j.hourly || !j.hourly.time) {
    /* 上游挂了（429 / 超时 / 断网）先给过期缓存，别让观星、积雪这些依赖它的面板直接空掉 */
    const stale = C.cacheRead(ck, true);
    if (stale) return Object.assign({}, stale.data, { stale: true });
    return { code: '500', msg: 'hydro unavailable' };
  }

  const H = j.hourly;
  const idx = {};
  H.time.forEach((t, i) => { idx[t] = i; });

  /* 时间轴固定东八区，从当前整点起 72 小时 */
  const baseTs = Date.now();
  const startHour = Math.floor(baseTs / 3600000) * 3600000 - 8 * 3600000; // 东八区整点（毫秒基准偏移后按 UTC 取整）
  const cstNow = new Date(baseTs + 8 * 3600000);
  const y = cstNow.getUTCFullYear(), mo = cstNow.getUTCMonth(), da = cstNow.getUTCDate(), hh = cstNow.getUTCHours();
  const t0 = Date.UTC(y, mo, da, hh, 0, 0);

  const hours = [];
  for (let k = 0; k < 72; k++) {
    const ts = t0 + k * 3600000;
    const d = new Date(ts);
    const key = `${d.getUTCFullYear()}-${C.pad2(d.getUTCMonth() + 1)}-${C.pad2(d.getUTCDate())}T${C.pad2(d.getUTCHours())}:00`;
    if (idx[key] === undefined) continue;
    const i = idx[key];
    const g = (col, def = 0) => (H[col] && H[col][i] != null && isFinite(H[col][i]) ? num(H[col][i]) : def);
    const tw = rd(g('temperature_2m'), 1);
    const p = rd(g('precipitation'), 1);
    let sn = rd(snowCm(p, tw), 1);
    if (sn < 0.05) sn = 0;
    hours.push({
      d: `${C.pad2(d.getUTCMonth() + 1)}-${C.pad2(d.getUTCDate())}`,
      t: `${C.pad2(d.getUTCHours())}:00`,
      p,
      rain: rd(Math.max(0, p - sn / 0.9), 1),
      snow: sn,
      hum: int(rd(g('relative_humidity_2m'))),
      wind: rd(g('wind_speed_10m'), 1),
      pres: int(rd(g('surface_pressure'))),
      cloud: int(rd(g('cloud_cover'))),
      temp: tw,
      code: int(g('weather_code')),
    });
  }
  if (!hours.length) return { code: '500', msg: 'no hourly' };

  let sumP = 0, sumS = 0, maxP = 0, maxS = 0;
  for (const h of hours) {
    sumP += h.p; sumS += h.snow;
    if (h.p > maxP) maxP = h.p;
    if (h.snow > maxS) maxS = h.snow;
  }
  const out = {
    code: '200', elev: int(elev), hours,
    sum: { p: rd(sumP, 1), snow: rd(sumS, 1) },
    peak: { p: maxP, snow: maxS },
    unit: { p: 'mm', snow: 'cm', wind: 'km/h' },
    source: 'Open-Meteo', est: 1,
  };
  C.cacheWrite(ck, out, 1200);
  return out;
}

/* 模式网格代表海拔（只取 elevation） */
async function gridElev(lat, lon) {
  const ck = `gelev:${rd(lat, 2)},${rd(lon, 2)}`;
  const hit = C.cacheRead(ck);
  if (hit) return int(hit.data);
  const j = await C.httpJson(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=temperature_2m&forecast_days=1`, 3000);
  const e = (j && j.elevation != null) ? int(rd(j.elevation)) : 0;
  C.cacheWrite(ck, e, 86400 * 30);
  return e;
}

/* ---------- 降水总入口 ---------- */
async function precip(pl, elev = 0) {
  const ck = `precip3:${rd(pl.lat, 3)},${rd(pl.lon, 3)},${int(elev)}`;
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;

  const loc = rd(pl.lon, 2) + ',' + rd(pl.lat, 2);
  const out = {
    code: '200', elev: int(elev),
    min: null, snow: null,
    src: { min: '和风 · 5 分钟', snow: '和风 · 相态折算', hour: '和风天气 · 72 小时' },
  };

  /* 1) 分钟级：precip 是每 5 分钟毫米数，×12 换成 mm/h */
  const m = await P.qwMinutely(loc);
  if (m) {
    const items = [];
    let peak = 0, peakAt = '', s1 = 0, s2 = 0, kind = 'none', snowSeen = false;
    m.minutely.forEach((it, k) => {
      const mm = it.precip != null ? num(it.precip) : 0;
      const tp = it.type === 'snow' ? 'snow' : 'rain';
      if (mm > 0) {
        if (tp === 'snow') snowSeen = true;
        else if (kind === 'none') kind = 'rain';
      }
      const v = rd(mm * 12, 1);
      const hhmm = String(it.fxTime).substr(11, 5);
      if (v > peak) { peak = v; peakAt = hhmm; }
      if (k < 12) s1 += mm;
      s2 += mm;
      const tsm = it.fxTime ? Math.floor(Date.parse(String(it.fxTime)) / 1000) || 0 : 0;
      items.push({ ts: tsm, t: hhmm, v, mm: rd(mm, 2), type: tp });
    });
    if (snowSeen) kind = 'snow';
    out.min = {
      step: 5,
      unit: kind === 'snow' ? 'cm/h' : 'mm/h',
      kind, items,
      peak: { v: peak, t: peakAt },
      sum1h: rd(s1, 1),
      sum2h: rd(s2, 1),
      summary: m.summary != null ? String(m.summary) : '',
    };
  }

  /* 2) 未来 72 小时逐小时（和风优先） */
  const qh = await P.qw72h(loc);
  const ge = await gridElev(pl.lat, pl.lon);
  const dh = (elev > 0 && ge > 0) ? (elev - ge) : 0;
  out.grid = int(ge);
  out.dh = int(rd(dh));

  let hours = [];
  if (qh) {
    for (const h of qh) {
      if (!h.fxTime) continue;
      const tsMs = Date.parse(h.fxTime);
      if (!isFinite(tsMs)) continue;
      const d = C.cst(tsMs);
      const qT = h.temp != null && isFinite(h.temp) ? num(h.temp) : 0;
      const qP = h.precip != null && isFinite(h.precip) ? num(h.precip) : 0;
      const t2 = qT - (0.6 * dh) / 100;
      let sn = rd(snowCm(qP, t2), 1);
      if (sn < 0.05) sn = 0;
      hours.push({
        ts: Math.floor(tsMs / 1000),
        t: `${C.pad2(d.getUTCHours())}:${C.pad2(d.getUTCMinutes())}`,
        d: `${C.pad2(d.getUTCMonth() + 1)}-${C.pad2(d.getUTCDate())}`,
        mm: rd(qP, 1),
        rain: rd(Math.max(0, qP - sn / 0.9), 1),
        snow: sn,
        temp: rd(t2, 1),
        pop: h.pop != null ? int(h.pop) : 0,
        pres: h.pressure != null ? int(h.pressure) : 0,
        cloud: h.cloud != null ? int(h.cloud) : 0,
        hum: h.humidity != null ? int(h.humidity) : 0,
        wind: h.windSpeed != null ? int(rd(num(h.windSpeed))) : 0,
        text: h.text != null ? String(h.text) : '',
      });
    }
    if (hours.length) out.src.hour = '和风天气 · 72 小时';
  }

  if (!hours.length) {
    const hy = await hydro(pl.lat, pl.lon, elev);
    if (hy && hy.hours && hy.hours.length) {
      const year = ymd().substr(0, 4);
      for (const hn of hy.hours) {
        const ts = Math.floor(Date.parse(`${year}-${hn.d}T${hn.t}:00+08:00`) / 1000) || 0;
        hours.push({
          ts, t: hn.t, d: hn.d,
          mm: num(hn.p), rain: num(hn.rain), snow: num(hn.snow),
          temp: num(hn.temp), pop: 0, pres: int(hn.pres),
          cloud: int(hn.cloud), hum: int(hn.hum), wind: int(rd(num(hn.wind))), text: '',
        });
      }
      out.src.hour = 'Open-Meteo · 1 小时';
    }
  }

  if (hours.length) {
    let p24 = 0, p72 = 0, s72 = 0;
    let maxP = 0, maxPAt = '', maxS = 0, maxSAt = '';
    let firstSnow = '', firstDay = '';
    hours.forEach((hn, i) => {
      if (i < 24) p24 += hn.mm;
      p72 += hn.mm; s72 += hn.snow;
      if (hn.mm > maxP) { maxP = hn.mm; maxPAt = `${hn.d} ${hn.t}`; }
      if (hn.snow > maxS) { maxS = hn.snow; maxSAt = `${hn.d} ${hn.t}`; }
      if (hn.snow >= 0.1 && !firstSnow) { firstSnow = `${hn.d} ${hn.t}`; firstDay = hn.d; }
    });
    let acc = 0;
    hours.forEach((hn) => { acc += hn.mm; hn.acc = rd(acc, 1); });

    out.hours = hours;
    out.sum = {
      p24: rd(p24, 1), p72: rd(p72, 1), snow72: rd(s72, 1),
      maxP: rd(maxP, 1), maxPAt,
      maxS: rd(maxS, 1), maxSAt,
      firstSnow, firstDay,
      hasRain: p72 >= 0.1 ? 1 : 0, hasSnow: s72 >= 0.3 ? 1 : 0,
    };
    const temps = hours.map((x) => x.temp).filter((v) => v != null && isFinite(v));
    out.snow = {
      series: hours.map((x) => ({ d: x.d, t: x.t, cm: x.snow, temp: x.temp })),
      total: rd(s72, 1), max: rd(maxS, 1), maxAt: maxSAt,
      firstAt: firstSnow, firstDay,
      /* 雪段最低温：取整个 72 小时序列的最低值，不是首小时（首小时常常只是傍晚温度） */
      minTemp: temps.length ? Math.min(...temps) : null, est: 1,
    };
  }

  /* 3) 本月雪况：和风 15 天，拿不到退回 Open-Meteo 逐日 */
  let days = null;
  const qd = await P.qw15d(loc);
  if (qd) {
    days = [];
    for (const d of qd) {
      if (!d.fxDate) continue;
      const pp = d.precip != null && isFinite(d.precip) ? num(d.precip) : 0;
      const tmn = d.tempMin != null && isFinite(d.tempMin) ? num(d.tempMin) - (0.6 * dh) / 100 : 99;
      const tmx = d.tempMax != null && isFinite(d.tempMax) ? num(d.tempMax) - (0.6 * dh) / 100 : 99;
      if (pp <= 0 || tmn > 6) continue;
      let cm;
      if (tmx <= 1.5) cm = pp * 0.9;
      else if (tmn <= 0.5) cm = pp * 0.45;
      else continue;
      if (cm > 80) cm = 80;
      days.push({ date: d.fxDate.substr(5), cm: rd(cm, 1), p: rd(pp, 1), tmin: rd(tmn, 1), tmax: rd(tmx, 1) });
    }
    out.src.outlook = '和风天气 · 15 天';
  }
  if (days === null) {
    const omd = await C.httpJson('https://api.open-meteo.com/v1/forecast'
      + `?latitude=${pl.lat}&longitude=${pl.lon}`
      + (elev > 0 ? `&elevation=${int(elev)}` : '')
      + '&daily=precipitation_sum,temperature_2m_min,temperature_2m_max'
      + '&forecast_days=16&timezone=Asia%2FShanghai', 4500);
    if (omd && omd.daily && omd.daily.time) {
      const D = omd.daily;
      days = [];
      D.time.forEach((d, i) => {
        const pp = D.precipitation_sum[i] != null ? num(D.precipitation_sum[i]) : 0;
        const tmn = D.temperature_2m_min[i] != null ? num(D.temperature_2m_min[i]) : 99;
        const tmx = D.temperature_2m_max[i] != null ? num(D.temperature_2m_max[i]) : 99;
        if (pp <= 0 || tmn > 6) return;
        let cm;
        if (tmx <= 1.5) cm = pp * 0.9;
        else if (tmn <= 0.5) cm = pp * 0.45;
        else return;
        if (cm > 80) cm = 80;
        days.push({ date: d.substr(5), cm: rd(cm, 1), p: rd(pp, 1), tmin: rd(tmn, 1), tmax: rd(tmx, 1) });
      });
      out.src.outlook = 'Open-Meteo · 16 天';
    }
  }
  if (Array.isArray(days)) {
    const tot = days.reduce((a, x) => a + x.cm, 0);
    out.outlook = { days, total: rd(tot, 1), n: days.length };
  }

  C.cacheWrite(ck, out, 420);
  return out;
}

module.exports = { snowCm, hydro, gridElev, precip };