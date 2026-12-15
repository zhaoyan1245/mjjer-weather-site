'use strict';
/* 上游适配：和风 / 华风爱科 / Open-Meteo / 火山方舟 */

const crypto = require('crypto');
const C = require('./core');
const U = require('./usage');
const { CFG, md5, rd, num, int, ymd } = C;

/* ===================== 和风 ===================== */
const QW_OK = (r) => r && r.code === '200';

/* ---------- 和风额度闸门 ----------
 * 以前只有 weather.js 的 bundle() 查 srcOk/outOfQuota，chart / curve / fused /
 * hourly / extra / warning 六条路径全部绕开——所以「配额闸门前置」只在一条路上成立，
 * 交接当天和风仍打了 4216 次，比把它列成最严重事故的那天还多。
 * 现在下沉到所有 qw* 出口：额度耗尽就返回 null，上层按既有降级链退到
 * 华风 / Open-Meteo / UApiPro，行为与「和风挂了」完全一致，不需要上层改。
 *
 * 只查额度，不动熔断：熔断由 core 的 HTTP 层按真实失败记分，
 * 在这里重复记会让一次失败被算两次。
 * 30 秒内存缓存——leftToday() 每次都读 usage.json，9 个出口逐次读会拖住事件循环；
 * 额度是按天计的，晚 30 秒停不会多打几次。 */
let qwGateAt = 0;
let qwGateOk = true;
function qwAllowed() {
  const t = Date.now();
  if (t - qwGateAt < 30000) return qwGateOk;
  qwGateAt = t;
  try {
    qwGateOk = !C.outOfQuota('qweather');
  } catch (e) {
    qwGateOk = true;   // 记账本身出错时放行，不能因为统计故障把主源全停
  }
  return qwGateOk;
}

async function qwNow(loc) {
  if (!qwAllowed()) return null;
  const r = await C.httpJson(`https://${CFG.qweather.api}/v7/weather/now?location=${loc}&lang=zh&key=${CFG.qweather.key}`, CFG.timeout);
  if (!QW_OK(r) || !r.now) return null;
  const n = r.now;
  return {
    temp: num(n.temp),
    feelsLike: num(n.feelsLike),
    text: n.text,
    icon: C.iconQw(n.icon),
    humidity: int(n.humidity),
    windDir: n.windDir,
    windScale: String(n.windScale),
    windSpeed: n.windSpeed != null ? num(n.windSpeed) : 0,
    pressure: int(n.pressure),
    vis: num(n.vis),
    precip: n.precip != null ? num(n.precip) : 0,
    cloud: n.cloud != null ? int(n.cloud) : null,
    dew: C.dew(num(n.temp), num(n.humidity)),
    obsTime: n.obsTime,
  };
}

async function qwDaily(loc) {
  if (!qwAllowed()) return null;
  const r = await C.httpJson(`https://${CFG.qweather.api}/v7/weather/3d?location=${loc}&lang=zh&key=${CFG.qweather.key}`, CFG.timeout);
  if (!QW_OK(r) || !r.daily) return null;
  return r.daily.slice(0, 3).map((d) => ({
    date: d.fxDate,
    text: d.textDay,
    icon: C.iconQw(d.iconDay),
    tempMax: num(d.tempMax),
    tempMin: num(d.tempMin),
  }));
}

async function qwDailyN(n, loc) {
  if (!qwAllowed()) return null;
  /* 8~14 天没有专门接口，用 15 天接口取前 n 天（调用方负责截断） */
  const p = n >= 30 ? '30d' : n >= 8 ? '15d' : '7d';
  const r = await C.httpJson(`https://${CFG.qweather.api}/v7/weather/${p}?location=${loc}&lang=zh&key=${CFG.qweather.key}`, CFG.timeout);
  if (!QW_OK(r) || !r.daily) return null;
  return r.daily.map((d) => ({
    date: d.fxDate, text: d.textDay, icon: C.iconQw(d.iconDay),
    tempMax: num(d.tempMax), tempMin: num(d.tempMin),
  }));
}

async function qwCity(loc) {
  if (!qwAllowed()) return null;
  const r = await C.httpJson(`https://${CFG.qweather.geo}/v2/city/lookup?location=${loc}&key=${CFG.qweather.key}&number=1`, CFG.timeout);
  if (!QW_OK(r) || !r.location || !r.location[0]) return null;
  const l = r.location[0];
  const adm2 = l.adm2 || '';
  const city = adm2 && adm2 !== l.name ? `${adm2} · ${l.name}` : l.name;
  return { city, name: l.name };
}

async function qwHourly(loc) {
  if (!qwAllowed()) return null;
  const r = await C.httpJson(`https://${CFG.qweather.api}/v7/weather/24h?location=${loc}&lang=zh&key=${CFG.qweather.key}`, CFG.timeout);
  if (!QW_OK(r) || !r.hourly) return null;
  return r.hourly.map((h) => ({
    key: h.fxTime.substr(0, 10) + ' ' + h.fxTime.substr(11, 2),
    time: h.fxTime.substr(11, 5),
    date: h.fxTime.substr(5, 5),
    temp: num(h.temp),
    icon: C.iconQw(h.icon),
    text: h.text,
    pop: h.pop != null ? int(h.pop) : 0,
  }));
}

/* 逐小时富字段：景观概率要用 */
async function qwHourlyRich(loc) {
  if (!qwAllowed()) return null;
  const ck = 'qwrich:' + loc;
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;
  const r = await C.httpJson(`https://${CFG.qweather.api}/v7/weather/24h?location=${loc}&lang=zh&key=${CFG.qweather.key}`, CFG.timeout);
  if (!QW_OK(r) || !r.hourly) return [];
  const out = r.hourly.map((h) => ({
    time: h.fxTime.substr(11, 5),
    hour: int(h.fxTime.substr(11, 2)),
    date: h.fxTime.substr(0, 10),
    ts: Math.floor(new Date(h.fxTime).getTime() / 1000),
    temp: num(h.temp),
    cloud: h.cloud != null ? num(h.cloud) : 50,
    hum: h.humidity != null ? num(h.humidity) : 60,
    wind: h.windScale != null ? num(h.windScale) : 2,
    pop: h.pop != null ? num(h.pop) : 0,
    prec: h.precip != null ? num(h.precip) : 0,
    text: h.text || '',
    icon: C.iconQw(h.icon != null ? h.icon : '100'),
  }));
  C.cacheWrite(ck, out, 900);
  return out;
}

async function qwMinutely(loc) {
  if (!qwAllowed()) return null;
  const r = await C.httpJson(`https://${CFG.qweather.api}/v7/minutely/5m?location=${loc}&lang=zh&key=${CFG.qweather.key}`, CFG.timeout);
  if (!QW_OK(r) || !r.minutely) return null;
  return r;
}

async function qw15d(loc) {
  if (!qwAllowed()) return null;
  const r = await C.httpJson(`https://${CFG.qweather.api}/v7/weather/15d?location=${loc}&lang=zh&key=${CFG.qweather.key}`, CFG.timeout);
  if (!QW_OK(r) || !r.daily) return null;
  return r.daily;
}

async function qw72h(loc) {
  if (!qwAllowed()) return null;
  const r = await C.httpJson(`https://${CFG.qweather.api}/v7/weather/72h?location=${loc}&lang=zh&key=${CFG.qweather.key}`, CFG.timeout);
  if (!QW_OK(r) || !r.hourly) return null;
  return r.hourly;
}

/* ===================== 华风爱科 ===================== */
/* 华风免费档 5 QPS（平台硬限 200ms 一次）：全站共用 core 的串行锁，相邻间隔 260ms，
   留出网络抖动余量，避免并发突刺把自己打成 429。 */
const HF_MIN_GAP = 260;
let hfChain = Promise.resolve();
let hfLastAt = 0;

async function hfOnce(pathQ, query) {
  const wait = HF_MIN_GAP - (Date.now() - hfLastAt);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  hfLastAt = Date.now();
  const q = new URLSearchParams(Object.assign({}, query, { apikey: CFG.huafeng.key })).toString();
  const url = `https://${CFG.huafeng.host}${pathQ}${pathQ.includes('?') ? '&' : '?'}${q}`;
  const r = await C.httpJsonRaw(url, CFG.timeout);
  C.quotaInc();
  /* 只要响应头带了真实剩余额度就以平台为准，429 的响应也会带这个头；
     同时记一笔响应头健康度，供 hf-probe 体检（平台悄悄删头时能第一时间发现） */
  if (r && r.h && r.h.remDay != null) { C.quotaSync(r.h.remDay); C.headerMark(true); }
  else if (r && r.status !== 0) C.headerMark(false);
  if (!r || r.status === 0) { C.srcResult('huafeng', false, true); return null; }
  if (r.status === 429) {
    /* 429 = 秒级 5 QPS 超限，不是当日额度。
       这里的文案是 "API rate limit exceeded"，历史 bug 就是把它当额度耗尽，
       接着 quotaExhaust() 把当天锁死。只留痕，不动额度。 */
    C.noteLimit('huafeng', { status: 429, msg: (r.body && r.body.message) || 'API rate limit exceeded', retryAfter: (r.h && r.h.retryAfter) || '', url: pathQ.slice(0, 80) });
    return null;
  }
  if (r.status === 403) {
    const msg = String((r.body && (r.body.message || r.body.code)) || '');
    C.noteLimit('huafeng', { status: 403, msg: msg || 'forbidden', url: pathQ.slice(0, 80) });
    /* 只有明确是「日额度」才判定用尽：rate limit 的文案里也有 limit，旧正则就是在这里把限频错判成没额度 */
    if (/daily|quota|用量|额度|超额|exceeded\s+the\s+daily/i.test(msg) && !/rate\s*limit/i.test(msg)) C.quotaExhaust('403:' + msg.slice(0, 60));
    return null;
  }
  if (r.status !== 200) return null;
  return r.body;
}

async function hfGet(pathQ, query = {}) {
  if (!C.quotaOk()) return null;
  /* 用 core 的全局锁，和 search.js 的直连共用一条队，避免两处各自排队却仍然并发 */
  return C.serialize('huafeng', () => hfOnce(pathQ, query));
}

async function hfKeyByGeo(lat, lon) {
  /* 按 0.1° 取键缓存 7 天：hfKeyFor 在 bundle / curve / chart 各调一次，
     不缓存等于同一城市每 15 分钟花 3 次华风额度做「坐标→点位 Key」换算，
     而华风只有 500 次/天。与 hfByName 的 7 天缓存策略对齐。
     失败不写缓存——临时故障不能被记成永久结论。 */
  const ck = 'hfgeo:' + rd(lat, 1) + ',' + rd(lon, 1);
  const hit = C.cacheRead(ck);
  if (hit && hit.data) return hit.data;
  const r = await hfGet('/locations/v1/cities/geoposition/search.json', { q: `${lat},${lon}`, language: 'zh-cn' });
  if (!r || !r.Key) return null;
  const out = {
    key: r.Key,
    name: r.LocalizedName || '',
    adm1: (r.AdministrativeArea && r.AdministrativeArea.LocalizedName) || '',
  };
  C.cacheWrite(ck, out, 604800);
  return out;
}

async function hfNow(key) {
  const r = await hfGet(`/currentconditions/v1/${key}.json`, { language: 'zh-cn', details: 'true' });
  if (!r || !r[0]) return null;
  const c = r[0];
  if (!c.Temperature || !c.Temperature.Metric) return null;
  const t = num(c.Temperature.Metric.Value, NaN);
  if (!isFinite(t)) return null;
  return {
    temp: t,
    feelsLike: c.RealFeelTemperature && c.RealFeelTemperature.Metric ? num(c.RealFeelTemperature.Metric.Value) : t,
    text: c.WeatherText || '',
    icon: C.iconHf(c.WeatherIcon != null ? c.WeatherIcon : 4),
    humidity: c.RelativeHumidity != null ? int(c.RelativeHumidity) : 0,
    windDir: c.Wind && c.Wind.Direction ? c.Wind.Direction.Localized || '' : '',
    windScale: c.LocalSource && c.LocalSource.WindLevel != null ? String(c.LocalSource.WindLevel) : '',
    windSpeed: c.Wind && c.Wind.Speed && c.Wind.Speed.Metric ? num(c.Wind.Speed.Metric.Value) : 0,
    pressure: c.Pressure && c.Pressure.Metric ? int(rd(c.Pressure.Metric.Value)) : 0,
    vis: c.Visibility && c.Visibility.Metric ? num(c.Visibility.Metric.Value) : 0,
    obsTime: c.LocalObservationDateTime || '',
  };
}

function hfDailyMap(list, limit) {
  const today = ymd();
  const out = [];
  for (const d of (list || []).slice(0, 6)) {
    const day = String(d.Date).slice(0, 10);
    if (day < today) continue;
    if (out.length >= limit) break;
    out.push({
      date: day,
      text: d.Day && d.Day.IconPhrase ? d.Day.IconPhrase : '',
      icon: C.iconHf(d.Day && d.Day.Icon != null ? d.Day.Icon : 4),
      tempMax: num(d.Temperature.Maximum.Value),
      tempMin: num(d.Temperature.Minimum.Value),
    });
  }
  return out;
}

async function hfDaily(key) {
  const r = await hfGet(`/forecasts/v1/daily/5day/${key}.json`, { language: 'zh-cn', details: 'true', metric: 'true' });
  if (!r || !r.DailyForecasts) return null;
  return hfDailyMap(r.DailyForecasts, 3);
}

async function hfDailyN(key, n = 5) {
  const r = await hfGet(`/forecasts/v1/daily/5day/${key}.json`, { language: 'zh-cn', details: 'true', metric: 'true' });
  if (!r || !r.DailyForecasts) return null;
  return hfDailyMap(r.DailyForecasts, n);
}

async function hfHourly(key) {
  const r = await hfGet(`/forecasts/v1/hourly/24hour/${key}.json`, { language: 'zh-cn', metric: 'true', details: 'true' });
  if (!r || !Array.isArray(r) || !r[0]) return null;
  const out = [];
  for (const h of r) {
    if (!h.DateTime || !h.Temperature || h.Temperature.Value == null) continue;
    out.push({
      key: h.DateTime.substr(0, 10) + ' ' + h.DateTime.substr(11, 2),
      /* date/time 必须给全：和风是 curve() 的兜底源，和风挂了、华风独活时
         src 会退成这个数组，缺 date 会让每一行的日期变成 undefined，
         OM 按 'undefinedT14' 查不到值，前端也按 undefined 分组。 */
      date: h.DateTime.substr(0, 10),
      time: h.DateTime.substr(11, 5),
      temp: num(h.Temperature.Value),
      icon: C.iconHf(h.WeatherIcon != null ? h.WeatherIcon : 4),
      text: h.IconPhrase || '',
      pop: h.PrecipitationProbability != null ? int(h.PrecipitationProbability) : 0,
    });
  }
  return out;
}

/* 景区名 → 华风 LocationKey（名字 + 坐标双重校验，避免同名串省） */
async function hfByName(name, lat, lon, adm1 = '') {
  name = String(name || '').trim();
  if (!name) return '';
  const ck = 'hfname:' + md5(`${name}|${rd(lat, 1)},${rd(lon, 1)}`);
  const hit = C.cacheRead(ck);
  if (hit) return String(hit.data);
  if (!C.quotaOk() || !C.srcOk('huafeng')) return '';

  /* 走 hfGet 串行队列：这里以前直接 httpJson 直连，绕开了 260ms 的间隔闸门，
     是 5 QPS 被打爆的主因（一次景区页要查好几个名字，并发一上来必 429） */
  const r = await hfGet('/locations/v1/cities/translate', { q: name, language: 'zh-cn', alias: 'always' });
  if (!Array.isArray(r) || !r.length) return '';

  let best = '', bestD = 1e9;
  for (const it of r) {
    const g = it.GeoPosition || {};
    if (!g.Latitude || !it.Key) continue;
    const d = Math.sqrt(Math.pow(num(g.Latitude) - lat, 2) + Math.pow(num(g.Longitude) - lon, 2));
    if (d > 0.45) continue;
    let score = d;
    if ((it.LocalizedName || '') === name) score -= 0.5;
    if (adm1 && it.AdministrativeArea && it.AdministrativeArea.LocalizedName === adm1) score -= 0.2;
    if (score < bestD) { bestD = score; best = String(it.Key); }
  }
  if (best) C.cacheWrite(ck, best, 604800);
  /* 负缓存：子景点名在华风 translate 里匹配不到时，一次景区页会发 6 个请求，
     每个都落空，下次刷新继续 6 次——不记住就是持续漏额度。1 小时后重试。 */
  else C.cacheWrite(ck, '', 3600);
  return best;
}

async function hfKeyFor(pl) {
  if (pl.hf) return { key: pl.hf, name: '', adm1: '' };
  return hfKeyByGeo(pl.lat, pl.lon);
}

/* ===================== Open-Meteo ===================== */
/* 同一套多模式逐小时，但按指定海拔重算：用来算“这座山相对山下网格的高度差” */
/* ===================== meteoblue（景区高海拔专用） =====================
 * 免费档一年约 2500 次调用，所以只给「正在看的景区点位」用：
 * 缓存 6 小时 + 每天最多 6 次，超了就回退 Open-Meteo。
 * 关键参数是 asl（海拔米），不传它会用 80m DEM 自己猜，山顶会算成山腰。
 */
const MB_DAY_LIMIT = 6;

async function mbHourlyAtElev(lat, lon, elev) {
  const key = String(process.env.MB_KEY || '').trim();
  if (!key) return null;
  const ck = 'mb1h:' + rd(lat, 3) + ',' + rd(lon, 3) + ':' + int(elev);
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;

  const dk = 'mbday:' + ymd();
  const dc = C.cacheRead(dk);
  const used = dc && dc.data != null ? Number(dc.data) || 0 : 0;
  if (used >= MB_DAY_LIMIT) return null;

  const url = 'https://my.meteoblue.com/packages/basic-1h'
    + `?lat=${lat}&lon=${lon}&asl=${int(elev)}`
    + '&tz=Asia%2FShanghai&format=json&apikey=' + encodeURIComponent(key);
  const j = await C.httpJson(url, 6000);
  C.cacheWrite(dk, used + 1, 90000);
  if (!j || !j.data_1h || !Array.isArray(j.data_1h.time)) return null;

  const T = j.data_1h.time;
  const V = j.data_1h.temperature;
  if (!Array.isArray(V)) return null;
  const map = {};
  for (let i = 0; i < T.length; i++) {
    const s = String(T[i]);
    if (s.length < 13) continue;
    const v = num(V[i], NaN);
    if (isFinite(v)) map[s.substr(5, 5) + 'T' + s.substr(11, 2)] = rd(v, 1);
  }
  if (!Object.keys(map).length) return null;

  const out = {
    map, models: 1, src: 'meteoblue',
    asl: j.metadata && j.metadata.height != null ? int(j.metadata.height) : int(elev),
  };
  C.cacheWrite(ck, out, 21600);
  return out;
}

async function omHourlyAtElev(lat, lon, elev) {
  const ck = 'omel2:' + rd(lat, 2) + ',' + rd(lon, 2) + ':' + int(elev);
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;
  if (!C.srcOk('openmeteo')) return null;

  const url = 'https://api.open-meteo.com/v1/forecast'
    + `?latitude=${lat}&longitude=${lon}&elevation=${int(elev)}`
    + '&hourly=temperature_2m&forecast_days=2&timezone=Asia%2FShanghai'
    + '&models=ecmwf_ifs025,gfs_seamless,cma_grapes_global';
  const j = await C.httpJson(url, 3500);
  if (!j || !j.hourly || !j.hourly.time) return null;

  const H = j.hourly;
  const cols = Object.keys(H).filter((k) => k.startsWith('temperature_2m_') && Array.isArray(H[k]));
  if (!cols.length) return null;

  const map = {};
  H.time.forEach((t, i) => {
    const vals = [];
    for (const c of cols) {
      if (H[c][i] != null && isFinite(H[c][i])) vals.push(num(H[c][i]));
    }
    if (vals.length) {
      map[t.substr(5, 5) + 'T' + t.substr(11, 2)] = rd(vals.reduce((a, b) => a + b, 0) / vals.length, 1);
    }
  });
  C.srcResult('openmeteo', true);
  const out = { map, models: cols.length };
  C.cacheWrite(ck, out, 1800);
  return out;
}

async function omHourly(lat, lon) {
  const ck = 'om:' + rd(lat, 2) + ',' + rd(lon, 2);
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;
  if (!C.srcOk('openmeteo')) return null;

  const url = 'https://api.open-meteo.com/v1/forecast'
    + `?latitude=${lat}&longitude=${lon}`
    + '&hourly=temperature_2m&forecast_days=2&timezone=Asia%2FShanghai'
    + '&models=ecmwf_ifs025,gfs_seamless,cma_grapes_global';
  const j = await C.httpJson(url, 3500);
  if (!j || !j.hourly || !j.hourly.time) { C.srcResult('openmeteo', false); return null; }

  const H = j.hourly;
  const cols = Object.keys(H).filter((k) => k.startsWith('temperature_2m_') && Array.isArray(H[k]));
  if (!cols.length) { C.srcResult('openmeteo', false); return null; }

  const map = {};
  H.time.forEach((t, i) => {
    const vals = [];
    for (const c of cols) {
      if (H[c][i] != null && isFinite(H[c][i])) vals.push(num(H[c][i]));
    }
    if (!vals.length) return;
    map[t.substr(5, 5) + 'T' + t.substr(11, 2)] = rd(vals.reduce((a, b) => a + b, 0) / vals.length, 1);
  });
  C.srcResult('openmeteo', true);
  const out = { map, models: cols.length };
  C.cacheWrite(ck, out, 1800);
  return out;
}

/* ===================== 火山方舟 ===================== */
async function arkChat(sys, usr, maxTokens = 700, temp = 0.3, jsonMode = false) {
  if (!CFG.ark.enable || !CFG.ark.key) return null;
  const payload = {
    model: CFG.ark.model,
    messages: [{ role: 'system', content: sys }, { role: 'user', content: usr }],
    max_tokens: maxTokens,
    temperature: temp,
    thinking: { type: 'disabled' },
  };
  if (jsonMode) payload.response_format = { type: 'json_object' };

  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 12000);
  try {
    const r = await fetch(CFG.ark.host, {
      method: 'POST',
      signal: ctl.signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + CFG.ark.key },
      body: JSON.stringify(payload),
    });
    if (!r.ok) return null;
    const j = await r.json();
    const txt = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
    if (typeof txt !== 'string') return null;
    /* 记账：输入/输出分开累计，后台按两档单价折钱（见 usage.js 的 ARK_PRICE）。
       这里吞掉异常——记账失败不能影响文案返回。 */
    const us = (j && j.usage) || {};
    const pin = int(us.prompt_tokens) || 0;
    const pout = int(us.completion_tokens) || 0;
    try { U.arkBump(pin, pout); } catch (e) { /* 忽略 */ }
    return { text: txt, tokens: int(us.total_tokens) || (pin + pout), prompt: pin, completion: pout };
  } catch (e) {
    return null;
  } finally { clearTimeout(t); }
}

/* ===================== 位置解析 ===================== */
async function parseLoc(raw, latIn, lonIn, hfIn, nameIn, scenicIn) {
  raw = String(raw == null ? '' : raw).trim();
  /* 前端旧版在坐标缺项时会拼出 "NaN,31.30"：既不是合法坐标、也不能拿去当关键词
     让和风模糊匹配出一个城市（那正是「芜湖 · 无为」配外国气温的由来）。
     这类请求直接判无效，让调用方回 400，不要瞎猜。 */
  /* 只按「整段就是 NaN」精确匹配，避免误伤 Nanjing/Nanning 这类含 nan 字母的拼音地名 */
  const isNanSeg = (v) => /^nan$/i.test(String(v == null ? '' : v).trim());
  const rawSegs = raw.split(',');
  if (isNanSeg(raw) || (rawSegs.length === 2 && rawSegs.some(isNanSeg)) ||
      isNanSeg(latIn) || isNanSeg(lonIn)) return null;
  let hf = String(hfIn == null ? '' : hfIn).trim();
  if (!/^[0-9]{6,}$/.test(hf)) hf = '';
  const isNumStr = (v) => v !== '' && v != null && isFinite(parseFloat(v));
  const mk = (lon, lat, name) => ({
    lon, lat, loc: `${lon},${lat}`,
    ck: `${lon},${lat}${hf ? '|' + hf : ''}`,
    hf: hf || '',
    name: name != null ? String(name).trim() : undefined,
  });

  /* A：前端带精确坐标（景点走这条） */
  if (isNumStr(latIn) && isNumStr(lonIn)) {
    const lon = rd(parseFloat(lonIn), 2), lat = rd(parseFloat(latIn), 2);
    if (!hf && String(scenicIn || '') !== '' && String(scenicIn) !== '0') {
      hf = await hfByName(nameIn, lat, lon);
    }
    return mk(lon, lat, nameIn);
  }
  if (raw === '') return null;

  /* B：经度,纬度 */
  if (/^-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(raw)) {
    const p = raw.split(',');
    return mk(rd(parseFloat(p[0]), 2), rd(parseFloat(p[1]), 2));
  }

  /* C：城市 → 景点 POI */
  const g = await C.httpJson(`https://${CFG.qweather.geo}/v2/city/lookup?location=${encodeURIComponent(raw)}&key=${CFG.qweather.key}&number=1`, 1200);
  if (g && g.location && g.location[0] && g.location[0].lon) {
    return mk(rd(num(g.location[0].lon), 2), rd(num(g.location[0].lat), 2));
  }
  const poi = await C.httpJson(`https://${CFG.qweather.geo}/v2/poi/lookup?location=${encodeURIComponent(raw)}&type=scenic&number=1&key=${CFG.qweather.key}`, 1200);
  if (poi && poi.poi && poi.poi[0] && poi.poi[0].lon) {
    return mk(rd(num(poi.poi[0].lon), 2), rd(num(poi.poi[0].lat), 2));
  }
  return null;
}


/* ===================== 中国天气网景区站（公共免费页，无 key） =====================
 * d1.weather.com.cn/sk_2d/{城市代码}.html 返回 `var dataSK={...}`，是各地气象站的实测。
 * 景区专用代码（如 101221008 = 黄山风景区 光明顶）给的正是山顶站的观测，
 * 这正是「和中国天气网对得上」的关键一手数据，且没有配额限制。
 * 该接口非官方承诺，因此：短 TTL 缓存 + 失败回过期缓存，绝不阻塞主链路太久。
 */
const CN_SK_TTL = 480;      /* 8 分钟，气温变化慢，够用且省请求 */
const cnSkCache = new Map();

function cnParse(txt) {
  if (!txt) return null;
  const m = String(txt).match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch (e) { return null; }
}

/* 气压 → 海拔（国际标准大气近似），用来判断某个站点是不是山上站 */
function presToElev(p) {
  const v = num(p);
  if (!(v > 0) || v > 1080) return null;
  return Math.round(44330 * (1 - Math.pow(v / 1013.25, 0.1903)));
}

async function cnSk(cityId) {
  const id = String(cityId || '').trim();
  if (!/^\d{9}(\w{3})?$/.test(id)) return null;
  /* 这条走的是网页内部接口、不经过 srcOk，所以开关要单独拦一次 */
  if (!C.srcEnabled('cnweather')) return null;
  const now = Date.now();
  const hit = cnSkCache.get(id);
  if (hit && now - hit.t < CN_SK_TTL * 1000) return hit.data;
  let data = null;
  try {
    const txt = await C.httpText(
      `http://d1.weather.com.cn/sk_2d/${id}.html`,
      4000,
      { Referer: 'http://www.weather.com.cn/', 'User-Agent': 'Mozilla/5.0 (compatible; wx-weather/1.0)' },
    );
    const d = cnParse(txt);
    if (d && d.temp != null && d.temp !== '') {
      const temp = num(d.temp);
      if (isFinite(temp)) {
        data = {
          city: d.cityname || '',
          temp,
          text: d.weather || '',
          humidity: int(String(d.SD || '').replace('%', '')),
          pressure: int(d.qy),
          windDir: d.WD || '',
          windScale: String(d.WS || '').replace(/级$/, ''),
          vis: d.njd != null ? num(String(d.njd).replace('km', '')) : null,
          elev: presToElev(d.qy),
          time: d.time || '',
          /* 站点断更保护：观测时次离现在太久（>3 小时）就别当新鲜实况用 */
          ageH: (() => {
            const m = String(d.time || '').match(/^(\d{1,2}):(\d{2})$/);
            if (!m) return null;
            const nowH = new Date().getHours() + new Date().getMinutes() / 60;
            const t = parseInt(m[1], 10) + parseInt(m[2], 10) / 60;
            let diff = Math.abs(nowH - t);
            if (diff > 12) diff = 24 - diff;
            return Math.round(diff * 10) / 10;
          })(),
          raw: d,
        };
        cnSkCache.set(id, { t: now, data });
        return data;
      }
    }
  } catch (e) { /* 落到过期缓存 */ }
  if (hit) return Object.assign({}, hit.data, { stale: true });
  return null;
}

/* 强制新鲜：跳过 8 分钟内存缓存，直接打一次上游。
   巡检（cn-probe）专供——它要判断的是「站点现在还活着吗」，
   读缓存等于永远看不见断更（站点挂了以后缓存会一直命中旧的、还带 stale 标记）。 */
async function cnSkFresh(cityId) {
  const id = String(cityId || '').trim();
  if (id) cnSkCache.delete(id);
  return cnSk(id);
}

/* 按名字在中国天气网搜城市/景区代码（结果缓存 30 天，只作为内置映射缺失时的兜底） */
const cnCodeCache = new Map();
async function cnCode(name) {
  const key = String(name || '').trim();
  if (!key) return null;
  if (!C.srcEnabled('cnweather')) return null;
  const hit = cnCodeCache.get(key);
  if (hit && Date.now() - hit.t < 30 * 86400 * 1000) return hit.v;
  let v = null;
  try {
    const txt = await C.httpText(
      'http://toy1.weather.com.cn/search?cityname=' + encodeURIComponent(key),
      4000,
      { Referer: 'http://www.weather.com.cn/', 'User-Agent': 'Mozilla/5.0' },
    );
    const arr = JSON.parse(String(txt).trim().replace(/^\('?/, '').replace(/'?\)$/, '').replace(/'/g, '"'));
    if (Array.isArray(arr) && arr.length) {
      const norm = arr.map((x) => {
        const p = String(x.ref || '').split('~');
        return { id: p[0], name: p[2] || '' };
      }).filter((x) => /^\d{9}(\w{3})?$/.test(x.id));
      /* 优先景区/山顶站，其次完全同名 */
      const pick = norm.find((x) => /景区|山顶|光明顶|金顶|主峰/.test(x.name))
        || norm.find((x) => x.name === key)
        || norm[0];
      v = pick || null;
    }
  } catch (e) { v = null; }
  if (v) cnCodeCache.set(key, { t: Date.now(), v });
  return v;
}


/* ===================== UAPI（备选实况源，仅兜底） =====================
 * 只在大盘两家都拿不到数时启用：按城市名 / adcode 查询，返回温度、天气、风、湿度。
 * 它没有气压、云量、能见度，也不支持经纬度，所以不能进主链路、不能参与景区换算，
 * 作用只有一个——三源全挂时页面别空白。失败静默返回 null，绝不拖慢主链路。
 */
async function uapiNow(city, adcode) {
  const key = String(CFG.uapi.key || '').trim();
  if (!key) return null;
  const ck = 'uapi:' + (adcode || city || '');
  if (!city && !adcode) return null;
  const hit = C.cacheRead(ck);
  if (hit && hit.data) return hit.data;
  const qs = adcode ? `adcode=${encodeURIComponent(adcode)}` : `city=${encodeURIComponent(city)}`;
  const r = await C.httpJson(`https://${CFG.uapi.host}/api/v1/misc/weather?${qs}`, 3500, {
    Authorization: 'Bearer ' + key,
  });
  if (!r || r.temperature == null || !isFinite(num(r.temperature))) return null;
  const t = num(r.temperature);
  const out = {
    temp: t,
    feelsLike: t,
    text: r.weather || '',
    icon: uapiIcon(r.weather_icon, r.weather),
    humidity: r.humidity != null ? int(r.humidity) : null,
    windDir: r.wind_direction || '',
    windScale: String(r.wind_power || '').replace(/-.*$/, ''),
    windSpeed: null,
    pressure: null,
    vis: null,
    precip: null,
    cloud: null,
    dew: Math.round((t - (100 - (r.humidity != null ? num(r.humidity) : 60)) / 5) * 10) / 10,
    obsTime: r.report_time || '',
    src: 'uapi',
    srcName: [r.province, r.city, r.district].filter(Boolean).join('·'),
  };
  C.cacheWrite(ck, out, CFG.uapi.ttl_now);
  return out;
}


/* ===================== Open-Meteo 兜底（实况 + 逐日） =====================
 * 和风、华风都按次计配额，一天额度打完就彻底没数据；Open-Meteo 免费额度宽松得多
 * （约 1 万次/天），所以把它做成第三层主源：两家都挂时页面照样有实况和逐日预报，
 * 不再是「只有温度、没有预报」的残废页面。
 * 口径要注意：OM 给的是模式输出（ECMWF / GFS / CMA），天气现象只有 WMO 代码，
 * 文案比和风粗一档；气压是海平面气压，不是本站气压；能见度取自逐小时序列。
 */
const WMO = {
  0: ['晴', 'sun'], 1: ['晴间多云', 'suncloud'], 2: ['多云', 'suncloud'], 3: ['阴', 'cloud'],
  45: ['雾', 'fog'], 48: ['冻雾', 'fog'],
  51: ['小毛毛雨', 'rain'], 53: ['毛毛雨', 'rain'], 55: ['大毛毛雨', 'rain'],
  56: ['冻毛毛雨', 'rain'], 57: ['强冻毛毛雨', 'rain'],
  61: ['小雨', 'rain'], 63: ['中雨', 'rain'], 65: ['大雨', 'rain'],
  66: ['冻雨', 'rain'], 67: ['强冻雨', 'rain'],
  71: ['小雪', 'snow'], 73: ['中雪', 'snow'], 75: ['大雪', 'snow'], 77: ['米雪', 'snow'],
  80: ['小阵雨', 'rain'], 81: ['阵雨', 'rain'], 82: ['强阵雨', 'rain'],
  85: ['小阵雪', 'snow'], 86: ['强阵雪', 'snow'],
  95: ['雷阵雨', 'thunder'], 96: ['雷阵雨伴冰雹', 'thunder'], 99: ['强雷雨伴冰雹', 'thunder'],
};
function wmo(code, isDay) {
  const hit = WMO[int(code)] || ['多云', 'cloud'];
  let icon = hit[1];
  if (!isDay && icon === 'sun') icon = 'moon';
  if (!isDay && icon === 'suncloud') icon = 'mooncloud';
  return { text: hit[0], icon };
}
const DIRS = ['北', '东北', '东', '东南', '南', '西南', '西', '西北'];
function windDirName(deg) {
  const d = num(deg);
  if (d === null || d === undefined || isNaN(d)) return '';
  return DIRS[Math.round(((d % 360) + 360) % 360 / 45) % 8] + '风';
}

async function omNow(lat, lon) {
  const ck = 'omnow:' + rd(lat, 2) + ',' + rd(lon, 2);
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;
  if (!C.srcOk('openmeteo')) return null;
  const url = 'https://api.open-meteo.com/v1/forecast'
    + `?latitude=${lat}&longitude=${lon}`
    + '&current=temperature_2m,relative_humidity_2m,apparent_temperature,is_day,weather_code,'
    + 'cloud_cover,pressure_msl,wind_speed_10m,wind_direction_10m,precipitation'
    + '&hourly=visibility&forecast_days=1&timezone=Asia%2FShanghai&wind_speed_unit=kmh';
  let j = null;
  try {
    j = await C.httpJson(url, CFG.timeout);
  } catch (e) { j = null; }
  if (!j || !j.current) { C.srcResult('openmeteo', false); return null; }
  const c = j.current;
  const w = wmo(c.weather_code, c.is_day === 1 || c.is_day === undefined);
  /* visibility 在 hourly 里，取当前小时那一格；取不到就留 null，前端画破折号 */
  let vis = null;
  try {
    const hs = j.hourly && j.hourly.time;
    if (hs && hs.length) {
      const nowH = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 13);
      let ix = hs.findIndex((t) => String(t).slice(0, 13) === nowH);
      if (ix < 0) ix = 0;
      const v = j.hourly.visibility && j.hourly.visibility[ix];
      if (v != null) vis = Math.round(num(v) / 100) / 10;   /* 米 → 公里，留一位小数 */
    }
  } catch (e) { /* 忽略 */ }
  const ws = num(c.wind_speed_10m);
  const out = {
    temp: num(c.temperature_2m),
    feelsLike: num(c.apparent_temperature),
    text: w.text,
    icon: w.icon,
    humidity: int(c.relative_humidity_2m),
    windDir: windDirName(c.wind_direction_10m),
    windScale: ws === null ? '' : String(Math.max(0, Math.round(Math.pow(ws / 3.6, 0.6) * 1.6))),
    windSpeed: ws,
    pressure: c.pressure_msl != null ? int(c.pressure_msl) : null,
    vis,
    precip: c.precipitation != null ? num(c.precipitation) : null,
    cloud: c.cloud_cover != null ? int(c.cloud_cover) : null,
    dew: C.dew(num(c.temperature_2m), int(c.relative_humidity_2m)),
    obsTime: c.time ? String(c.time).replace('T', ' ') + ':00' : '',
    note: '海平面气压',
  };
  C.srcResult('openmeteo', true);
  C.cacheWrite(ck, out, 600);
  return out;
}

async function omDaily(lat, lon, days) {
  const n = Math.min(Math.max(int(days) || 7, 3), 16);
  const ck = 'omday:' + rd(lat, 2) + ',' + rd(lon, 2) + ':' + n;
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;
  if (!C.srcOk('openmeteo')) return null;
  const url = 'https://api.open-meteo.com/v1/forecast'
    + `?latitude=${lat}&longitude=${lon}`
    + '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max'
    + `&forecast_days=${n}&timezone=Asia%2FShanghai`;
  let j = null;
  try { j = await C.httpJson(url, CFG.timeout); } catch (e) { j = null; }
  if (!j || !j.daily || !j.daily.time) { C.srcResult('openmeteo', false); return null; }
  const D = j.daily;
  const out = D.time.map((t, i) => {
    const w = wmo(D.weather_code && D.weather_code[i], true);
    return {
      date: t,
      text: w.text,
      icon: w.icon,
      tempMax: num(D.temperature_2m_max && D.temperature_2m_max[i]),
      tempMin: num(D.temperature_2m_min && D.temperature_2m_min[i]),
      pop: D.precipitation_probability_max && D.precipitation_probability_max[i] != null
        ? int(D.precipitation_probability_max[i]) : null,
    };
  });
  C.srcResult('openmeteo', true);
  C.cacheWrite(ck, out, 1800);
  return out;
}

/* OM 空气质量：和风空气站缺覆盖时（如香港），用 Open-Meteo 空气格点补 AQI/颗粒物 */
function omAirCat(a) {
  if (a <= 50) return ['优', 1];
  if (a <= 100) return ['中等', 2];
  if (a <= 150) return ['敏感人群不健康', 3];
  if (a <= 200) return ['不健康', 4];
  if (a <= 300) return ['很不健康', 5];
  return ['危险', 6];
}

async function omAir(lat, lon) {
  const ck = 'omair:' + rd(lat, 2) + ',' + rd(lon, 2);
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;
  if (!C.srcOk('openmeteo')) return null;
  const url = 'https://air-quality-api.open-meteo.com/v1/air-quality'
    + `?latitude=${lat}&longitude=${lon}`
    + '&current=us_aqi,pm2_5,pm10,ozone&timezone=Asia%2FShanghai';
  let j = null;
  try { j = await C.httpJson(url, 3500); } catch (e) { j = null; }
  if (!j || !j.current) { C.srcResult('openmeteo', false); return null; }
  const c = j.current;
  const aqi = int(c.us_aqi);
  if (!isFinite(aqi)) { C.srcResult('openmeteo', false); return null; }
  const [cat, level] = omAirCat(aqi);
  const out = {
    aqi, level, cat, primary: '',
    pm25: c.pm2_5 != null ? int(c.pm2_5) : null,
    pm10: c.pm10 != null ? int(c.pm10) : null,
    o3: c.ozone != null ? int(c.ozone) : null,
    pubTime: c.time ? String(c.time).substr(11, 5) : '',
  };
  C.srcResult('openmeteo', true);
  C.cacheWrite(ck, out, 1800);
  return out;
}

/* ===================== OpenWeatherMap 兜底（实况 + 逐日） =====================
 * 免费档 100 万次/月、60 次/分。海外格点源，口径与 OM 同：格点值、海平面气压、
 * 现象码比国内源粗。只在和风/华风/OM 都不可用时顶上来；没配 OWM_KEY 整段静默返回 null。 */
function owmIcon(code, text, isDay) {
  const c = int(code);
  let icon = 'cloud';
  if (c >= 200 && c < 300) icon = 'thunder';
  else if (c >= 300 && c < 500) icon = 'rain';
  else if (c >= 500 && c < 600) icon = 'rain';
  else if (c >= 600 && c < 700) icon = 'snow';
  else if (c >= 700 && c < 800) icon = 'fog';
  else if (c === 800) icon = isDay ? 'sun' : 'moon';
  else if (c === 801) icon = isDay ? 'suncloud' : 'mooncloud';
  return { icon, text: text || '多云' };
}

async function owmNow(lat, lon) {
  const key = String(process.env.OWM_KEY || '').trim();
  if (!key) return null;
  const ck = 'owmnow:' + rd(lat, 2) + ',' + rd(lon, 2);
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;
  if (!C.srcOk('owm')) return null;
  const url = `https://api.openweathermap.org/data/2.5/weather?lat=${lat}&lon=${lon}&appid=${encodeURIComponent(key)}&units=metric&lang=zh_cn`;
  let j = null;
  try { j = await C.httpJson(url, CFG.timeout); } catch (e) { j = null; }
  if (!j || !j.main) { C.srcResult('owm', false); return null; }
  const w0 = (j.weather && j.weather[0]) || {};
  const w = owmIcon(w0.id, w0.description, true);
  const ws = num(j.wind && j.wind.speed);   /* OWM 风速单位 m/s */
  const out = {
    temp: num(j.main.temp),
    feelsLike: num(j.main.feels_like),
    text: w.text,
    icon: w.icon,
    humidity: int(j.main.humidity),
    windDir: windDirName(j.wind && j.wind.deg),
    windScale: ws == null || !isFinite(ws) ? '' : String(Math.max(0, Math.round(Math.pow(ws, 0.6) * 1.6))),
    windSpeed: ws == null ? null : ws * 3.6,
    pressure: j.main.pressure != null ? int(j.main.pressure) : null,
    vis: j.visibility != null ? Math.round(num(j.visibility) / 100) / 10 : null,
    precip: null,
    cloud: j.clouds && j.clouds.all != null ? int(j.clouds.all) : null,
    dew: C.dew(num(j.main.temp), int(j.main.humidity)),
    obsTime: j.dt ? C.cst(j.dt * 1000).toISOString().replace('T', ' ').slice(0, 16) : '',
    note: '海平面气压',
  };
  C.srcResult('owm', true);
  C.cacheWrite(ck, out, 600);
  return out;
}

async function owmDaily(lat, lon, days) {
  const key = String(process.env.OWM_KEY || '').trim();
  if (!key) return null;
  const n = Math.min(Math.max(int(days) || 7, 3), 16);
  const ck = 'owmday:' + rd(lat, 2) + ',' + rd(lon, 2) + ':' + n;
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;
  if (!C.srcOk('owm')) return null;
  const url = `https://api.openweathermap.org/data/2.5/forecast?lat=${lat}&lon=${lon}&appid=${encodeURIComponent(key)}&units=metric&lang=zh_cn`;
  let j = null;
  try { j = await C.httpJson(url, CFG.timeout); } catch (e) { j = null; }
  if (!j || !Array.isArray(j.list) || !j.list.length) { C.srcResult('owm', false); return null; }
  const by = {};
  j.list.forEach((it) => {
    const d = String(it.dt_txt || '').slice(0, 10);
    if (!d || !it.main) return;
    const w0 = (it.weather && it.weather[0]) || {};
    const w = owmIcon(w0.id, w0.description, true);
    if (!by[d]) {
      by[d] = { date: d, text: w.text, icon: w.icon,
        tempMax: num(it.main.temp_max), tempMin: num(it.main.temp_min),
        pop: it.pop != null ? int(num(it.pop) * 100) : null };
    } else {
      const o = by[d];
      if (isFinite(num(it.main.temp_max))) o.tempMax = Math.max(o.tempMax, num(it.main.temp_max));
      if (isFinite(num(it.main.temp_min))) o.tempMin = Math.min(o.tempMin, num(it.main.temp_min));
      if (it.pop != null) o.pop = Math.max(o.pop || 0, int(num(it.pop) * 100));
    }
  });
  const out = Object.values(by).slice(0, n);
  if (!out.length) { C.srcResult('owm', false); return null; }
  C.srcResult('owm', true);
  C.cacheWrite(ck, out, 1800);
  return out;
}

/* ===================== 彩云天气 Caiyun（App Key + Secret 签名，按次计费） =====================
 * 2026-12-12 接入。个人开发包共 2 万次额度，按调用次数扣、没有「剩余次数」响应头，
 * 所以用量只能靠本地记账（usage.js 的 caiyun 行）看趋势，真打光了彩云回 401/403。
 *
 * 认证走官方的 App Key & App Secret 签名（Token 明写在 URL 里那种已不推荐）：
 *   待签串 = {method}:{path}:{按参数名排序的 query}:{app_key}:{nonce}:{timestamp}
 *   签名   = urlSafeBase64(HMAC-SHA256(待签串, app_secret))
 * 三个头 x-cy-nonce / x-cy-timestamp / x-cy-signature 缺一个就是 401。
 * path 必须与真实请求路径逐字符一致（连经纬度的小数位都不能改），所以下面统一用同一个变量拼。
 *
 * 只用 weather 综合接口：一次请求同拿 realtime + hourly + daily，按 1 次额度算；
 * 拆成 realtime/daily 两个接口打就是双倍开销。缓存 15 分钟，一个点位一小时最多 4 次。
 *
 * 该 token 没有分钟级（minutely）权限——它属企业套餐，调用只会返回 primary，
 * 所以本站的分钟级降水仍由和风 minutely 负责，别把「没返回 minutely 块」当故障。
 */
const CY_BASE = 'https://api.caiyunapp.com';
const CY_TTL = 900;

/* 彩云 weather 代码 → 本站图标/文案。没收录的一律按多云处理，别让页面挂空文案 */
const CY_SKY = {
  CLEAR_DAY: ['sun', '晴'], CLEAR_NIGHT: ['moon', '晴'],
  PARTLY_CLOUDY_DAY: ['suncloud', '多云'], PARTLY_CLOUDY_NIGHT: ['mooncloud', '多云'],
  CLOUDY: ['cloud', '阴'],
  LIGHT_HAZE: ['fog', '轻度雾霾'], MODERATE_HAZE: ['fog', '中度雾霾'], HEAVY_HAZE: ['fog', '重度雾霾'],
  LIGHT_RAIN: ['rain', '小雨'], MODERATE_RAIN: ['rain', '中雨'],
  HEAVY_RAIN: ['rain', '大雨'], STORM_RAIN: ['rain', '暴雨'],
  FOG: ['fog', '雾'],
  LIGHT_SNOW: ['snow', '小雪'], MODERATE_SNOW: ['snow', '中雪'],
  HEAVY_SNOW: ['snow', '大雪'], STORM_SNOW: ['snow', '暴雪'],
  DUST: ['fog', '浮尘'], SAND: ['fog', '沙尘'], WIND: ['cloud', '大风'],
};

/* RFC3986 + 空格转 +：与彩云官方示例的 query 编码保持一致 */
function cyEnc(v) {
  return encodeURIComponent(String(v))
    .replace(/[!'()*]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%20/g, '+');
}
function cySign(key, secret, path, query, nonce, ts) {
  const qs = Object.keys(query).sort().map((k) => cyEnc(k) + '=' + cyEnc(query[k])).join('&');
  const sts = ['GET', path, qs, key, nonce, String(ts)].join(':');
  return crypto.createHmac('sha256', secret).update(sts).digest('base64')
    .replace(/\+/g, '-').replace(/\//g, '_');
}

/* 彩云的降水概率是 0-100 的百分比（realtime 的湿度 / 云量才是 0-1）：
   daily/hourly 的 probability 直接给 60 这种整数。早先按 0-1 处理，
   末日预报的 60% 被算成 6000%，页面直接露出数字，所以这里统一收口。 */
function cyPct(v) {
  const n = num(v);
  if (!isFinite(n)) return null;
  return Math.round(n <= 1 ? n * 100 : n);
}

function cyToNow(rt, serverTime) {
  if (!rt) return null;
  const temp = num(rt.temperature);
  if (!isFinite(temp)) return null;
  const sky = CY_SKY[rt.skycon] || ['cloud', '多云'];
  const ws = rt.wind ? num(rt.wind.speed) : null;          /* 彩云风速单位 m/s */
  const pa = rt.pressure != null ? num(rt.pressure) : null; /* 彩云气压单位 Pa，且是本站气压 */
  const hum = rt.humidity != null ? Math.round(num(rt.humidity) * 100) : null;
  const precipLocal = rt.precipitation && rt.precipitation.local;
  return {
    temp: rd(temp, 1),
    feelsLike: rt.apparent_temperature != null ? rd(num(rt.apparent_temperature), 1) : null,
    text: sky[1], icon: sky[0],
    humidity: hum,
    /* 风级沿用 OWM 那套 m/s → 蒲福级近似，跨源口径一致 */
    windDir: rt.wind ? windDirName(rt.wind.direction) : '',
    windScale: isFinite(ws) ? String(Math.max(0, Math.round(Math.pow(ws, 0.6) * 1.6))) : '',
    windSpeed: isFinite(ws) ? rd(ws * 3.6, 1) : null,
    pressure: pa == null ? null : (pa > 2000 ? Math.round(pa / 100) : Math.round(pa)),
    vis: rt.visibility != null ? rd(num(rt.visibility), 1) : null,
    precip: precipLocal && precipLocal.intensity != null ? rd(num(precipLocal.intensity), 2) : null,
    cloud: rt.cloudrate != null ? Math.round(num(rt.cloudrate) * 100) : null,
    dew: hum != null ? C.dew(temp, hum) : null,
    obsTime: serverTime ? C.cst(serverTime * 1000).toISOString().replace('T', ' ').slice(0, 16) : '',
    note: '本站气压',
  };
}

function cyToDaily(d, days) {
  if (!d || !Array.isArray(d.temperature)) return [];
  const sky = {}, pop = {};
  (d.skycon || []).forEach((x) => { if (x && x.date) sky[String(x.date).slice(0, 10)] = x.value; });
  /* 优先用「全天」降水概率：用户问的是「今天下不下」，
     白天 08-20 时那一段只在夜雨的日子会给出 0，和当天的中雨文案自相矛盾 */
  (d.precipitation || []).forEach((x) => {
    const k = x && x.date ? String(x.date).slice(0, 10) : '';
    if (k && x.probability != null) pop[k] = cyPct(x.probability);
  });
  (d.precipitation_08h_20h || []).forEach((x) => {
    const k = x && x.date ? String(x.date).slice(0, 10) : '';
    if (k && pop[k] == null && x.probability != null) pop[k] = cyPct(x.probability);
  });
  const out = [];
  for (const t of d.temperature) {
    const date = String((t && t.date) || '').slice(0, 10);
    if (!date) continue;
    const s0 = CY_SKY[sky[date]] || ['cloud', '多云'];
    const mx = num(t.max), mn = num(t.min);
    if (!isFinite(mx) || !isFinite(mn)) continue;
    out.push({
      date, text: s0[1], icon: s0[0],
      tempMax: rd(mx, 1), tempMin: rd(mn, 1),
      pop: pop[date] != null ? pop[date] : null,
    });
  }
  return out.slice(0, days);
}

function cyToHourly(h) {
  if (!h || !Array.isArray(h.temperature)) return [];
  const sky = {}, pr = {};
  (h.skycon || []).forEach((x) => { if (x && x.datetime) sky[x.datetime] = x.value; });
  (h.precipitation || []).forEach((x) => { if (x && x.datetime) pr[x.datetime] = x; });
  const out = [];
  for (const t of h.temperature) {
    if (!t || !t.datetime) continue;
    const tv = num(t.value);
    if (!isFinite(tv)) continue;
    const s0 = CY_SKY[sky[t.datetime]] || ['cloud', '多云'];
    const p = pr[t.datetime];
    out.push({
      time: t.datetime, temp: rd(tv, 1), icon: s0[0], text: s0[1],
      pop: p && p.probability != null ? cyPct(p.probability) : null,
      precip: p && p.value != null ? rd(num(p.value), 2) : null,
    });
  }
  return out;
}

/* 一次调用拿全量，返回 { now, daily, hourly, alert }；失败 null，让上层按降级链往下走 */
async function cyWeather(lat, lon, days) {
  const key = String(process.env.CAIYUN_KEY || '').trim();
  const sec = String(process.env.CAIYUN_SECRET || '').trim();
  if (!key || !sec) return null;
  const n = Math.min(Math.max(int(days) || 7, 1), 15);
  const la = rd(lat, 4), lo = rd(lon, 4);
  if (!isFinite(la) || !isFinite(lo)) return null;
  const ck = 'cywx:' + rd(lat, 2) + ',' + rd(lon, 2) + ':' + n;
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;
  if (!C.srcOk('caiyun')) return null;

  const path = '/v2.6/' + key + '/' + lo + ',' + la + '/weather';
  const query = { alert: 'true', dailysteps: String(n), hourlysteps: '48' };
  const nonce = crypto.randomUUID();
  const ts = Math.floor(Date.now() / 1000);
  const sig = cySign(key, sec, path, query, nonce, ts);
  const qs = Object.keys(query).sort().map((k) => cyEnc(k) + '=' + cyEnc(query[k])).join('&');
  let j = null;
  try {
    j = await C.httpJson(CY_BASE + path + '?' + qs, 4000, {
      'x-cy-nonce': nonce,
      'x-cy-timestamp': String(ts),
      'x-cy-signature': sig,
    });
  } catch (e) { j = null; }
  if (!j || j.status !== 'ok' || !j.result) { C.srcResult('caiyun', false); return null; }

  const r = j.result;
  const now = cyToNow(r.realtime, j.server_time);
  if (!now) { C.srcResult('caiyun', false); return null; }
  const out = {
    now,
    daily: cyToDaily(r.daily, n),
    hourly: cyToHourly(r.hourly),
    alert: (r.alert && Array.isArray(r.alert.content)) ? r.alert.content : [],
  };
  C.srcResult('caiyun', true);
  C.cacheWrite(ck, out, CY_TTL);
  return out;
}

async function caiyunNow(lat, lon) {
  const b = await cyWeather(lat, lon, 7);
  return b ? b.now : null;
}

async function caiyunDaily(lat, lon, days) {
  const b = await cyWeather(lat, lon, days);
  return b ? b.daily : [];
}

/* ===================== 香港天文台 HKO（开放数据，免费无 key，仅香港） =====================
 * data.weather.gov.hk 官方开放 JSON：rhrread 实况、fnd 九天预报、flw 本港预报。
 * 只覆盖香港及邻近海域，因此仅在定位落香港时独立启用：独立缓存键、独立记账、
 * 独立后台标签，不混进内地兜底链。rhrread 不返回气压与风要素，这两类字段留空；
 * 接口非 SLA 承诺，短 TTL 缓存 + 失败静默 null。 */
const HKO_BASE = 'https://data.weather.gov.hk/weatherAPI/opendata/weather.php';
const HKO_BB = [113.80, 114.45, 22.13, 22.58];

function hkoIsHk(lat, lon, name) {
  if (/香港|hong\s*kong/i.test(String(name || ''))) return true;
  const y = Number(lat), x = Number(lon);
  if (!isFinite(x) || !isFinite(y)) return false;
  return x >= HKO_BB[0] && x <= HKO_BB[1] && y >= HKO_BB[2] && y <= HKO_BB[3];
}

/* HKO 天气图标码：50 晴 / 51-52 间晴 / 53-54 骤雨 / 60 多云 / 61 密云 /
   62-64 雨 / 65 雷暴 / 70-77 夜间 / 83-85 雾霾；80-93 是风/干湿/冷热修饰码 */
function hkoIcon(code, text) {
  const c = int(code);
  if (c === 65) return 'thunder';
  if ([53, 54, 62, 63, 64].includes(c)) return 'rain';
  if (c === 50) return 'sun';
  if ([51, 52, 60].includes(c)) return 'suncloud';
  if (c === 61) return 'cloud';
  if ([70, 71, 72, 73, 74, 75, 77].includes(c)) return 'moon';
  if (c === 76) return 'mooncloud';
  if ([83, 84, 85].includes(c)) return 'fog';
  const s = String(text || '');
  if (/雷/.test(s)) return 'thunder';
  if (/雪/.test(s)) return 'snow';
  if (/雨|驟雨/.test(s)) return 'rain';
  if (/霧|霧|霾|霞/.test(s)) return 'fog';
  if (/晴|陽光|阳光/.test(s)) return 'sun';
  if (/多雲|多云/.test(s)) return 'suncloud';
  return 'cloud';
}

/* 显著降雨概率 PSR：高中低文案 → 百分比粗映射 */
function hkoPop(s) {
  const v = String(s || '');
  if (/中高/.test(v)) return 65;
  if (/中低/.test(v)) return 35;
  if (/高/.test(v)) return 80;
  if (/中/.test(v)) return 50;
  if (/低/.test(v)) return 20;
  return null;
}

async function hkoGet(dataType) {
  return C.httpJson(`${HKO_BASE}?dataType=${dataType}&lang=sc`, 5000);
}

function hkoPick(arr, prefer) {
  if (!Array.isArray(arr) || !arr.length) return null;
  return arr.find((x) => x.place && String(x.place).includes(prefer)) || arr[0];
}

async function hkoNow() {
  const ck = 'hko:now';
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;
  if (!C.srcOk('hko')) return null;
  let rhr = null, flw = null;
  try { rhr = await hkoGet('rhrread'); } catch (e) { rhr = null; }
  if (!rhr) { C.srcResult('hko', false); return null; }
  try { flw = await hkoGet('flw'); } catch (e) { flw = null; }

  const t = hkoPick(rhr.temperature && rhr.temperature.data, '香港天文台')
    || hkoPick(rhr.temperature && rhr.temperature.data, '京士柏');
  const h = hkoPick(rhr.humidity && rhr.humidity.data, '香港天文台');
  if (!t || t.value == null || !isFinite(num(t.value))) { C.srcResult('hko', false); return null; }

  const iconArr = Array.isArray(rhr.icon) ? rhr.icon : [];
  const text = (flw && flw.forecastDesc) || '';
  const hum = h && h.value != null ? int(h.value) : null;
  const out = {
    temp: num(t.value),
    feelsLike: num(t.value),
    text: text || '多云',
    icon: hkoIcon(iconArr[0], text),
    humidity: hum,
    windDir: '',
    windScale: '',
    windSpeed: null,
    pressure: null,
    vis: null,
    precip: null,
    cloud: null,
    dew: C.dew(num(t.value), hum == null ? 60 : hum),
    obsTime: rhr.updateTime || (flw && flw.updateTime) || '',
    src: 'hko',
    srcName: '香港天文台',
  };
  C.srcResult('hko', true);
  C.cacheWrite(ck, out, 600);
  return out;
}

async function hkoDaily() {
  const ck = 'hko:daily';
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;
  if (!C.srcOk('hko')) return null;
  let j = null;
  try { j = await hkoGet('fnd'); } catch (e) { j = null; }
  if (!j || !Array.isArray(j.weatherForecast) || !j.weatherForecast.length) { C.srcResult('hko', false); return null; }
  const out = j.weatherForecast.map((d) => {
    const ds = String(d.forecastDate || '');
    return {
      date: ds.length === 8 ? `${ds.slice(0, 4)}-${ds.slice(4, 6)}-${ds.slice(6, 8)}` : '',
      text: d.forecastWeather || '',
      icon: hkoIcon(d.ForecastIcon, d.forecastWeather),
      tempMax: d.forecastMaxtemp && d.forecastMaxtemp.value != null ? num(d.forecastMaxtemp.value) : null,
      tempMin: d.forecastMintemp && d.forecastMintemp.value != null ? num(d.forecastMintemp.value) : null,
      pop: hkoPop(d.PSR),
      windScale: (String(d.forecastWind || '').match(/(\d+)\s*级/) || [])[1] || '',
    };
  }).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.date) && d.tempMax !== null && d.tempMin !== null);
  if (!out.length) { C.srcResult('hko', false); return null; }
  C.srcResult('hko', true);
  C.cacheWrite(ck, out, 1800);
  return out;
}


/* ===================== 中央气象台 NMC（官网内部 REST，免费无 key） =====================
 * 接口是 nmc.cn 前端自用的公开 JSON：/rest/province、/rest/province/{省码}、
 * /rest/weather?stationid=token。非官方开放 API，无 SLA、无配额承诺，因此只做
 * 城市级兜底：短 TTL 缓存 + 失败静默 null，不参与景区山上锚点订正。
 * 城市 token 是页面随机串（如庐山 PCWyN），先拉省份/城市表建「名字→token」映射，
 * 映射表缓存 30 天，避免每次请求遍历。 */
const NMC_BASE = 'https://www.nmc.cn';
const NMC_HEADERS = { Referer: NMC_BASE + '/', 'User-Agent': 'Mozilla/5.0 (compatible; wx-weather/1.0)' };
const NMC_MAP_TTL = 30 * 86400 * 1000;
const nmcProvCache = { at: 0, list: null };
const nmcCityCache = new Map();   /* 省码 → { at, list } */
const nmcNameCache = new Map();   /* 原始名 → { at, v } */

function nmcNorm(s) {
  return String(s || '').replace(/[（(].*?[)）]/g, '').replace(/[市县区省]$/g, '').trim();
}

async function nmcProvinces() {
  if (nmcProvCache.list && Date.now() - nmcProvCache.at < NMC_MAP_TTL) return nmcProvCache.list;
  const j = await C.httpJson(NMC_BASE + '/rest/province', 5000, NMC_HEADERS);
  if (!Array.isArray(j)) return nmcProvCache.list || [];
  nmcProvCache.list = j;
  nmcProvCache.at = Date.now();
  return j;
}

async function nmcCities(provCode) {
  const hit = nmcCityCache.get(provCode);
  if (hit && Date.now() - hit.at < NMC_MAP_TTL) return hit.list;
  const j = await C.httpJson(`${NMC_BASE}/rest/province/${provCode}`, 5000, NMC_HEADERS);
  const list = Array.isArray(j) ? j : [];
  nmcCityCache.set(provCode, { at: Date.now(), list });
  return list;
}

async function nmcResolve(name) {
  const raw = String(name || '').trim();
  if (!raw) return null;
  const hit = nmcNameCache.get(raw);
  if (hit && Date.now() - hit.at < NMC_MAP_TTL) return hit.v;
  const provs = await nmcProvinces();
  const target = nmcNorm(raw);
  let v = null;
  for (const p of provs) {
    const cities = await nmcCities(p.code);
    const exact = cities.find((c) => c.city === raw);
    const loose = cities.find((c) => nmcNorm(c.city) === target)
      || cities.find((c) => {
        const n = nmcNorm(c.city);
        return n && target && (target.includes(n) || n.includes(target));
      });
    const m = exact || loose;
    if (m) { v = { code: m.code, city: m.city, province: p.name }; break; }
  }
  /* 解析不到就不缓存：可能是源被关掉或临时抽风，缓存成 null 会把故障粘住 */
  if (v) nmcNameCache.set(raw, { at: Date.now(), v });
  return v;
}

function nmcIcon(text, isDay) {
  const s = String(text || '');
  if (/雷/.test(s)) return 'thunder';
  if (/雪/.test(s)) return 'snow';
  if (/雨/.test(s)) return 'rain';
  if (/雾|霾|沙|尘/.test(s)) return 'fog';
  if (/晴/.test(s)) return isDay ? 'sun' : 'moon';
  if (/多云/.test(s)) return isDay ? 'suncloud' : 'mooncloud';
  return 'cloud';
}

async function nmcNow(name) {
  /* 开关/熔断要放在「按名字解析站点」之前：解析本身就要打好几次列表接口，
     而且解析失败的结果会进 30 天缓存，关闭期间的 null 会一直粘到恢复之后 */
  if (!C.srcOk('nmc')) return null;
  const st = await nmcResolve(name);
  if (!st) return null;
  const ck = 'nmcnow:' + st.code;
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;
  if (!C.srcOk('nmc')) return null;
  const j = await C.httpJson(`${NMC_BASE}/rest/weather?stationid=${encodeURIComponent(st.code)}`, 5000, NMC_HEADERS);
  if (!j || j.code !== 0 || !j.data || !j.data.real) { C.srcResult('nmc', false); return null; }
  const r = j.data.real, w = r.weather || {}, wd = r.wind || {};
  const t = num(w.temperature);
  if (!isFinite(t) || t === 9999 || t === -9999 || t < -60 || t > 60) { C.srcResult('nmc', false); return null; }
  const hum = int(w.humidity);
  const pressure = Number(w.airpressure);
  /* 实况现象缺测（info="-" 或哨兵 9999）时，取当天白天预报文案顶上，别让实况文案空白 */
  const pd = (j.data.predict && j.data.predict.detail && j.data.predict.detail[0]) || {};
  const dayInfo = (pd.day && pd.day.weather && pd.day.weather.info) || '';
  const text = w.info && w.info !== '-' && w.info !== '9999' ? w.info : dayInfo;
  const cleanTxt = (s) => (s && s !== '9999' && s !== '-' ? String(s) : '');
  const out = {
    temp: t,
    feelsLike: num(w.feelst),
    text,
    icon: nmcIcon(text, true),
    humidity: hum || null,
    windDir: cleanTxt(wd.direct),
    windScale: String(cleanTxt(wd.power) || '').replace(/级$/, ''),
    windSpeed: wd.speed != null ? num(wd.speed) : null,
    pressure: isFinite(pressure) && pressure < 9000 ? int(pressure) : null,
    vis: null,
    precip: w.rain != null ? num(w.rain) : null,
    cloud: null,
    dew: C.dew(t, hum),
    obsTime: r.publish_time || '',
    src: 'nmc',
    srcName: [r.station && r.station.province, r.station && r.station.city].filter(Boolean).join('·'),
  };
  C.srcResult('nmc', true);
  C.cacheWrite(ck, out, 600);
  return out;
}

async function nmcDaily(name) {
  if (!C.srcOk('nmc')) return null;
  const st = await nmcResolve(name);
  if (!st) return null;
  const ck = 'nmcday:' + st.code;
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;
  if (!C.srcOk('nmc')) return null;
  const j = await C.httpJson(`${NMC_BASE}/rest/weather?stationid=${encodeURIComponent(st.code)}`, 5000, NMC_HEADERS);
  if (!j || j.code !== 0 || !j.data || !Array.isArray(j.data.predict.detail) || !j.data.predict.detail.length) {
    C.srcResult('nmc', false);
    return null;
  }
  const f1 = (v) => {
    const n = parseFloat(v);
    /* NMC 缺测哨兵 9999/-9999/999 以及越界值一律按缺测处理 */
    if (!Number.isFinite(n) || n === 9999 || n === -9999 || n === 999 || n < -60 || n > 60) return null;
    return n;
  };
  const cleanTxt = (s) => (s && s !== '9999' && s !== '-' ? String(s) : '');
  const out = j.data.predict.detail.map((d) => {
    const day = d.day || {}, night = d.night || {};
    const dw = day.weather || {}, nw = night.weather || {};
    return {
      date: String(d.date || ''),
      text: cleanTxt(dw.info) || cleanTxt(nw.info),
      icon: nmcIcon(dw.info || nw.info, true),
      tempMax: f1(dw.temperature),
      tempMin: f1(nw.temperature),
      windDir: cleanTxt(day.wind && day.wind.direct),
      windScale: cleanTxt(day.wind && day.wind.power),
    };
  }).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.date) && d.tempMax !== null && d.tempMin !== null);
  if (!out.length) { C.srcResult('nmc', false); return null; }
  C.srcResult('nmc', true);
  C.cacheWrite(ck, out, 1800);
  return out;
}


/* ===================== UAPI IP 解析 =====================
 * 标准源 1 积分：只到「国家 省 市」，用来给三家 IP 库当裁判；
 * commercial 2 积分：多给 district 和 city_code（就是 adcode，如 110105 朝阳区），
 *   只有在校正后仍停在市一级时才升级调用，并且结果缓存 24 小时。
 * 另外每次响应头里带回剩余积分（ratelimit: billing-quota;r=3299），剩余低于 400 就自我熔断，
 * 别把一个月的额度在几天里烧光。
 */
function quotaLeft() {
  const q = C.cacheRead('uapi_quota');
  return q && typeof q.data === 'number' ? q.data : null;
}

async function uapiIp(ip, commercial) {
  const key = String(CFG.uapi.key || '').trim();
  if (!key || !ip) return null;
  /* 这条是直连 fetch，不经过 core 的出口闸，开关要单独认一次 */
  if (!C.srcEnabled('uapi')) return null;
  /* commercial 按 /24 段缓存：同一个 C 段（同一片小区、同一个 NAT 出口）地理归属基本一致，
     一个段 30 天只花一次 2 积分 */
  const seg = String(ip).split('.').slice(0, 3).join('.');
  const ck = (commercial ? 'uapiipc:' + seg : 'uapiip:' + ip);
  const hit = C.cacheRead(ck);
  if (hit && hit.data) return hit.data;
  if (commercial) {
    const left = quotaLeft();
    if (left != null && left < 400) return null;
  }
  const url = `https://${CFG.uapi.host}/api/v1/network/ipinfo?ip=${encodeURIComponent(ip)}` + (commercial ? '&source=commercial' : '');
  let r = null;
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 3500);
    const resp = await fetch(url, { signal: ctl.signal, headers: { Authorization: 'Bearer ' + key } });
    const txt = await resp.text();
    clearTimeout(t);
    const rl = resp.headers.get('ratelimit') || '';
    const m = /billing-quota";r=(\d+)/.exec(rl);
    if (m) {
      C.cacheWrite('uapi_quota', Number(m[1]), 1800);
      try { require('./usage').setUapiQuota(Number(m[1])); } catch (e) { /* 忽略 */ }
    }
    try { r = JSON.parse(txt); } catch (e) { r = null; }
  } catch (e) { r = null; }
  if (!r || !r.region) return null;

  const parts = String(r.region).split(/\s+/).filter((x) => x && x !== '中国');
  /* 中国 广东 深圳 龙岗 → 省=广东 市=深圳 区=龙岗；中国 江苏 南京 → 省=江苏 市=南京 */
  const out = {
    province: parts.length > 1 ? parts[0] : '',
    city: parts.length > 1 ? parts[1] : (parts[0] || ''),
    district: r.district || (parts.length > 2 ? parts[parts.length - 1] : ''),
    cityCode: /^\d{6}$/.test(String(r.city_code || '')) ? String(r.city_code) : '',
    lat: num(r.latitude),
    lon: num(r.longitude),
    isp: r.isp || '',
    asn: r.asn || '',
    commercial: !!commercial,
  };
  C.cacheWrite(ck, out, commercial ? 2592000 : 21600);
  return out;
}

/* ===================== UAPI 日级预报（forecast=true，最多 7 天） =====================
 * 城市名或 adcode 查询；返回逐日高低温、天气、风向风力、日出日落。
 * 注意上限：UAPI 只给 7 天，超过 7 天的日期它没有，调用方按日期自行取交集，
 * 不能拿它补 15/30 天的空档。
 */
async function uapiDaily(city, adcode) {
  const key = String(CFG.uapi.key || '').trim();
  if (!key) return null;
  if (!city && !adcode) return null;
  const ck = 'uapid:' + (adcode || city || '');
  const hit = C.cacheRead(ck);
  if (hit && hit.data) return hit.data;
  const qs = adcode ? `adcode=${encodeURIComponent(adcode)}` : `city=${encodeURIComponent(city)}`;
  let r = null;
  try {
    r = await C.httpJson(`https://${CFG.uapi.host}/api/v1/misc/weather?${qs}&forecast=true`, 4000, {
      Authorization: 'Bearer ' + key,
    });
  } catch (e) { return null; }
  if (!r || !Array.isArray(r.forecast) || !r.forecast.length) return null;

  /* 缺字段不能落成 0：0℃ 会当成真实低温混进融合 */
  const f1 = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };
  const out = r.forecast.map((d) => ({
    date: String(d.date || ''),
    tempMax: f1(d.temp_max),
    tempMin: f1(d.temp_min),
    text: d.weather_day || '',
    icon: uapiIcon(null, d.weather_day || ''),
    windDir: d.wind_dir_day || '',
    windScale: String(d.wind_scale_day || ''),
    sunrise: d.sunrise || '',
    sunset: d.sunset || '',
  })).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.date) && d.tempMax !== null && d.tempMin !== null);

  if (!out.length) return null;
  C.cacheWrite(ck, out, 1800);
  return out;
}

/* UAPI 的 weather_icon 是中国气象局那套三位码（1xx 晴/云、3xx 雨、4xx 雪、5xx 雾霾） */
function uapiIcon(code, text) {
  const c = int(code);
  if (c >= 400 && c < 500) return 'snow';
  if (c >= 300 && c < 400) return 'rain';
  if (c === 302 || c === 303 || c === 304) return 'thunder';
  if (c >= 500 && c < 600) return 'fog';
  const s = String(text || '');
  if (/雪/.test(s)) return 'snow';
  if (/雨/.test(s)) return 'rain';
  if (/雷/.test(s)) return 'thunder';
  if (/雾|霾|沙|尘/.test(s)) return 'fog';
  if (c === 100 || c === 150) return 'sun';
  if (c === 104 || c === 154) return 'cloud';
  if (c >= 101 && c <= 103) return 'suncloud';
  if (c >= 151 && c <= 153) return 'mooncloud';
  return 'cloud';
}

module.exports = {
  qwNow, qwDaily, qwDailyN, qwCity, qwHourly, qwHourlyRich,
  qwMinutely, qw15d, qw72h,
  qwAllowed, hfGet, hfKeyByGeo, hfNow, hfDaily, hfDailyN, hfHourly, hfByName, hfKeyFor,
  omHourly, omHourlyAtElev, omNow, omDaily, omAir, mbHourlyAtElev, arkChat, parseLoc,
  owmNow, owmDaily,
  caiyunNow, caiyunDaily, cyWeather,
  nmcNow, nmcDaily,
  hkoIsHk, hkoNow, hkoDaily,
  cnSk, cnCode, cnSkFresh, presToElev, uapiNow, uapiDaily, uapiIp,
};