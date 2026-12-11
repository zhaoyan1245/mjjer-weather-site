'use strict';
/* 行程窗口：未来 10 天里，哪几天真正值得上山
   数据只用两家免费接口：Open-Meteo 日级（16 天）+ 和风 7 天交叉校验，
   山顶温度按海拔梯度从 OM 网格值换算，云海/日出用日级指标做启发式估计。
   定位不是"报天气"，而是替人做取舍：给出 2~3 个候选日和理由，其余日子直接不推荐。 */

const C = require('./core');
const P = require('./providers');
const S = require('./scenic');
const T = require('./terrain');

const LAPSE = 0.0062;      /* ℃/m，冬季偏干的自由大气近似 */
const KEEP = 1800;         /* 缓存 30 分钟 */

function rd1(v) { return Math.round(Number(v) * 10) / 10; }
function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

function weekday(ds) {
  const t = Date.parse(ds + 'T00:00:00+08:00');
  if (!isFinite(t)) return '';
  return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][new Date(t + 8 * 3600e3).getUTCDay()];
}

function md(ds) {
  const p = String(ds || '').split('-');
  if (p.length < 3) return ds;
  return Number(p[1]) + '月' + Number(p[2]) + '日';
}

async function omDaily(lat, lon, days) {
  const vars = [
    'temperature_2m_max', 'temperature_2m_min', 'precipitation_sum',
    'precipitation_probability_max', 'wind_speed_10m_max', 'cloud_cover_mean',
    'relative_humidity_2m_mean', 'weather_code', 'snowfall_sum',
  ].join(',');
  const u = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}`
    + `&daily=${vars}&timezone=Asia%2FShanghai&forecast_days=${days}`;
  const j = await C.httpJson(u, 6000);
  if (!j || !j.daily || !Array.isArray(j.daily.time)) return null;
  const d = j.daily;
  const rows = d.time.map((t, i) => ({
    date: t,
    tmax: C.num(d.temperature_2m_max[i]),
    tmin: C.num(d.temperature_2m_min[i]),
    prec: C.num(d.precipitation_sum[i]),
    pop: C.num(d.precipitation_probability_max[i]),
    wind: C.num(d.wind_speed_10m_max[i]),
    cloud: C.num(d.cloud_cover_mean[i]),
    hum: C.num(d.relative_humidity_2m_mean[i]),
    code: C.num(d.weather_code[i]),
    /* snowfall_sum 单位是 cm。之前漏接了这一列，「预计 X cm」永远是空的 */
    snowCm: C.num(d.snowfall_sum[i]),
  }));
  return { rows, elev: C.num(j.elevation) };
}

/* 和风 7 天只有天气现象、没有云量/湿度/风速。这些日级代理值是按天气码给的粗估，
   只在 Open-Meteo 挂掉时用来撑住页面，并在输出里明确标成「估算」，不假装和 OM 一个精度。 */
function proxyOfIcon(ic) {
  const s = String(ic || '');
  if (/thunder/.test(s)) return { pop: 65, cloud: 95, hum: 86, prec: 6 };
  if (/rain|shower/.test(s)) return { pop: 62, cloud: 92, hum: 88, prec: 5 };
  if (/snow|sleet/.test(s)) return { pop: 55, cloud: 88, hum: 85, prec: 3 };
  if (/fog|haze|mist/.test(s)) return { pop: 15, cloud: 85, hum: 92, prec: 0.2 };
  if (/overcast/.test(s)) return { pop: 30, cloud: 90, hum: 78, prec: 0.6 };
  if (/cloud/.test(s)) return { pop: 18, cloud: 55, hum: 66, prec: 0.2 };
  return { pop: 5, cloud: 12, hum: 48, prec: 0 };
}

/* 冬季窗口：12 月到次年 3 月。看雪景、看雾凇的都挤在这几个月，
   所以这几天的窗口里多算两项：这场降水到底会落成雨还是雪，树上有没有可能结凇。 */
const WINTER = [12, 1, 2, 3];
function isWinter(ds) {
  const m = Number(String(ds || '').split('-')[1]);
  return WINTER.indexOf(m) >= 0;
}

/* 雨雪分界沿用景区卡 24 小时那条口径：0℃ 以下全算雪，2℃ 以上全算雨，中间线性过渡。
   日级拿不到逐时温度，用日高低温的中点近似。 */
function snowOf(p, hi, lo) {
  if (!isFinite(hi) || !isFinite(lo)) return null;
  const mid = (hi + lo) / 2;
  const share = mid <= 0 ? 1 : mid >= 2 ? 0 : (2 - mid) / 2;
  let v = p.pop * share;
  /* 模式已经算出降雪量，说明它判断会落雪，概率按八折托底，避免被中点温度抹平 */
  if (p.snowCm > 0.05) v = Math.max(v, p.pop * 0.8);
  return clamp(Math.round(v), 0, 100);
}

/* 雾凇：得先有湿气再冻住。日级只能粗估——低温 + 高湿 + 有降水，风大反而挂不住 */
function rimeOf(p, lo) {
  if (!isFinite(lo) || lo > -1 || p.hum < 82) return 0;
  let v = p.pop * 0.85;
  if (lo <= -5) v += 10;
  if (p.wind > 25) v -= 10;
  return clamp(Math.round(v), 0, 90);
}

/* 云海：低层湿、风小、有弱降水（水汽补给）、云量不满天——四条同时满足才叫条件好。
   湿度是硬门槛：没有低层水汽就没有云海，风再合适也补不回来（原来只看风与云量，
   干旱区会常年报出四五十的假高分）。cap 是气候带给的上限。 */
function cloudSea(p, elev, cap) {
  if (elev < 800) return 0;
  const lim = cap || 85;
  if (p.hum < 70) return clamp(Math.round(p.hum * 0.12), 0, 10);
  let v = 10;
  if (p.hum >= 88) v += 26; else if (p.hum >= 80) v += 13;
  if (p.prec > 0.2 && p.prec < 8) v += 20;
  else if (p.prec >= 8) v -= 8;
  if (p.wind >= 5 && p.wind <= 18) v += 18; else if (p.wind < 5) v += 6; else if (p.wind > 30) v -= 10;
  if (p.cloud >= 45 && p.cloud <= 88) v += 12; else if (p.cloud > 95) v -= 16;
  return clamp(Math.round(v), 5, lim);
}

/* 气候带 → 云海权重与上限。干区的云海是稀客，权重降下来，省出的份额给晴天；
   四档加起来始终等于原来的 (0.24 云海 + 0.18 晴天)，总分不会被整体拉高或压低。 */
const CLIMATE_W = {
  '湿润': { cs: 0.24, cap: 85 },
  '半湿润': { cs: 0.20, cap: 78 },
  '偏干': { cs: 0.08, cap: 55 },
  '高寒': { cs: 0.14, cap: 70 },
};
let CLIMATE = {};
try { CLIMATE = require('./climate.json'); } catch (e) { CLIMATE = {}; }

function climateOf(name) {
  const c = CLIMATE[name];
  return c && c.tag ? c.tag : '';
}

function weightOf(tag) {
  const w = CLIMATE_W[tag] || CLIMATE_W['半湿润'];
  return { cs: w.cs, cap: w.cap, sun: 0.18 + (0.24 - w.cs) };
}

/* 雾：平原景区真正会毁掉一天的东西，山区不用这一项。
   只算辐射雾的条件——近地水汽饱和 + 风小 + 夜里放晴降温，锋面雾和平流雾日级看不到。 */
function fogOf(p) {
  if (!(p.hum >= 85)) return 0;
  let v = p.hum >= 92 ? 35 : 18;
  if (p.wind <= 8) v += 25; else if (p.wind > 20) v -= 20;
  if (p.cloud < 40) v += 15;
  if (p.prec >= 3) v -= 15;
  return clamp(Math.round(v), 0, 90);
}

/* 晴天概率：云量是主因、降水是次因。全年通用——冬天也想知道哪天能见度好、能看远景，
   所以不像降雪/雾凇那样只在 12—3 月算，任何季节都给出这个数。 */
function sunnyOf(p) {
  let v = 100 - p.cloud * 0.95 - p.pop * 0.35;
  if (p.prec >= 3) v -= 12;
  return clamp(Math.round(v), 5, 98);
}

function sunRise(p) {
  let v = 100 - p.cloud * 0.9 - p.pop * 0.3;
  if (p.prec >= 3) v -= 15;
  return clamp(Math.round(v), 5, 95);
}

function windScore(w) {
  if (w <= 12) return 100;
  if (w <= 20) return 78;
  if (w <= 30) return 50;
  return 22;
}

/* 镜面倒影：湖泊唯一独有的指标
 * 水面能不能照出东西，只有一个硬条件——风。降水把水面打碎，按打折处理。
 * 日级数据没有逐时的风谷，所以这里回答的是「这天有没有可能」，
 * 具体几点钟能成镜，交给实时观景（scenic.js 里按逐时风算）。
 * 分档按蒲福风级换算（wind 是 km/h）：12 以下 2~3 级，水面基本平整；
 * 20 上下 4 级起波纹；30 以上 5 级，全是白浪，倒影不成立。 */
function mirrorOf(p) {
  const w = Number(p.wind) || 0;
  let s = w <= 12 ? 100 : w <= 20 ? 80 : w <= 30 ? 55 : w <= 40 ? 28 : 10;
  if (p.prec > 0) s *= 0.45;
  else if (p.pop > 60) s -= 18;
  return clamp(Math.round(s), 4, 100);
}

/* 山顶体感：换算后的温度 + 风速，冬天真正难受的是这个 */
function chill(t, w) {
  if (t >= 10 || w < 4.8) return t;
  const v = Math.pow(w, 0.16);
  return 13.12 + 0.6215 * t - 11.37 * v + 0.3965 * t * v;
}

function grade(s) {
  if (s >= 82) return '极佳';
  if (s >= 70) return '推荐';
  if (s >= 58) return '可去';
  if (s >= 45) return '一般';
  return '不建议';
}

/* 理由文案跟地形走：平原景区说「山顶最高」是把山坡的话套在山门外，
   所以这里按模型换主语，不适用的指标（cs/sun 为 null）自然不出现。 */
function reasonOf(p, cs, sun, hi, lo, snow, sunny, model, fog, mirror) {
  const top = model && model.key === 'mountain' ? '山顶' : '';
  const lake = model && model.key === 'lake';
  const bits = [];
  if (p.pop <= 20) bits.push('降水概率仅 ' + Math.round(p.pop) + '%');
  else bits.push('降水概率 ' + Math.round(p.pop) + '%');
  if (snow != null && snow >= 45) bits.push('降雪概率 ' + snow + '%，' + (top ? '上面' : '地面') + '可能积雪');
  if (cs != null && cs >= 55) bits.push('云海条件不错（' + cs + '%）');
  if (sun != null && sun >= 70) bits.push('日出台面大概率能看');
  else if (sunny != null && sunny >= 75) bits.push('晴天概率 ' + sunny + '%，视野通透');
  if (mirror != null && mirror >= 80) bits.push('水面平静，倒影条件好');
  else if (mirror != null && mirror <= 40) bits.push('湖面有浪，倒影难成');
  if (fog != null && fog >= 45) bits.push('起雾概率 ' + fog + '%，能见度可能不佳');
  if (p.wind >= 25) bits.push(lake ? '风大 ' + Math.round(p.wind) + ' km/h，游船可能停航' : '风大 ' + Math.round(p.wind) + ' km/h，注意失温');
  if (hi != null && hi <= 0) bits.push(top + '最高 ' + rd1(hi) + '℃，全天零下');
  else if (lo != null && lo <= -3) bits.push(top + '最低 ' + rd1(lo) + '℃，有结冰');
  return bits.join('，');
}

/* 底部那行注脚也按模型写，别让平原景区还背着「山顶换算温度」 */
function noteOf(model, terr) {
  if (model.key === 'mountain') {
    return '按日级降水概率、云量、风速与山顶换算温度综合打分；云海、晴天与日出为启发式估计，只用来排行程，不当作承诺。';
  }
  if (model.key === 'hill') {
    return '按日级降水概率、云量、风速与' + (terr.relief > 0 ? '换算后的' : '') + '气温综合打分；这个高度够不到云底，不算云海，只给雾凇与日出。';
  }
  if (model.key === 'lake') {
    return '按日级降水概率、云量、风速、湖面换算温度与水面平静度综合打分；倒影、湖雾为启发式估计，只用来排行程，不当作承诺。';
  }
  return '按日级降水概率、云量、风速、气温与起雾概率综合打分；平原没有山顶这回事，海拔不做订正，也不算云海和雾凇。';
}

async function compute(q) {
  const name = String(q.name || q.trip || '').trim();
  let lat = q.lat !== '' && q.lat != null ? C.num(q.lat) : null;
  let lon = q.lon !== '' && q.lon != null ? C.num(q.lon) : null;
  let elev = q.elev !== '' && q.elev != null ? C.num(q.elev) : null;

  let ctx = name ? S.scenicCtx(name) : null;
  if (!ctx && lat != null && lon != null && isFinite(lat) && isFinite(lon)) {
    ctx = { scenic: name || '此处', adm: '', elev: elev || 0, lat, lon, spots: [], hf: '' };
  }
  if (!ctx) return { code: 'BAD_LOCATION', msg: '缺少景区名或坐标' };
  if (elev > 0) ctx.elev = elev;
  if (isFinite(lat) && lat != null) ctx.lat = lat;
  if (isFinite(lon) && lon != null) ctx.lon = lon;

  const ck = `trip:${C.md5(String(ctx.scenic) + '|' + rd1(ctx.lat) + ',' + rd1(ctx.lon) + '|' + ctx.elev)}`;
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;

  /* 和风 7 天：既是交叉校验源，也是 OM 挂掉时的兜底源（免费档 7 天，够排行程） */
  let qw = [];
  try {
    qw = (await P.qwDailyN(7, rd1(ctx.lon) + ',' + rd1(ctx.lat))) || [];
  } catch (e) { qw = []; }
  const qwMap = {};
  for (const d of qw) if (d && d.date) qwMap[d.date] = d;

  let om = null;
  try { om = await omDaily(rd1(ctx.lat), rd1(ctx.lon), 10); } catch (e) { om = null; }

  let usedFallback = false;
  if (!om || !om.rows.length) {
    /* OM 当日额度打满（429）时不能让整个窗口消失：改用和风 7 天 + 天气码代理值顶上 */
    if (!qw.length) return { code: '503', msg: '预报暂时取不到' };
    usedFallback = true;
    om = {
      elev: 0,
      rows: qw.map((d) => {
        const px = proxyOfIcon(d.icon);
        return { date: d.date, tmax: d.tempMax, tmin: d.tempMin, prec: px.prec,
          pop: px.pop, wind: 12, cloud: px.cloud, hum: px.hum, code: 0,
          snowCm: /snow|sleet/i.test(String(d.icon || '')) ? 0.5 : null };
      }),
    };
  }

  const gridElev = isFinite(om.elev) ? om.elev : 0;
  /* 地形分型决定用哪套指标：平原景区不该算云海、不该叫「山顶气温」 */
  const terr = T.describe(ctx);
  const model = T.modelOf(terr.key);
  /* 回退到和风时拿不到网格海拔：气象站本身就在城区（几十米），按 30 m 估，误差远小于不订正 */
  const drop = (model.lapse && ctx.elev > 0)
    ? (ctx.elev - (gridElev > 0 ? gridElev : 30)) * LAPSE
    : 0;

  const climTag = climateOf(ctx.scenic);
  const cw = weightOf(climTag);

  const days = [];
  for (const p of om.rows) {
    let hi = p.tmax, lo = p.tmin;
    if (isFinite(hi)) hi = hi - drop;
    if (isFinite(lo)) lo = lo - drop;

    /* 和风同一天有值就取两者均值，缩小单源偏差；差值记下来当置信指标 */
    const q2 = qwMap[p.date];
    let spread = null;
    if (q2 && isFinite(q2.tempMax) && isFinite(hi)) {
      spread = Math.abs(q2.tempMax - (p.tmax));
      hi = (hi + (q2.tempMax - drop)) / 2;
      lo = (lo + (q2.tempMin - drop)) / 2;
    }

    const winter = isWinter(p.date);
    const snow = winter && model.feats.snow ? snowOf(p, hi, lo) : null;
    const rime = winter && model.feats.rime ? rimeOf(p, lo) : null;

    const cs = model.feats.cloudsea ? cloudSea(p, ctx.elev, cw.cap) : null;
    const sun = model.feats.sunrise ? sunRise(p) : null;
    const sunny = sunnyOf(p);
    const fog = model.feats.fog ? fogOf(p) : null;
    const mirror = model.feats.mirror ? mirrorOf(p) : null;
    const ws = windScore(p.wind);
    const feels = isFinite(hi) ? chill(hi, p.wind) : null;
    let ts = 60;
    if (hi >= 4 && hi <= 22) ts = 100;
    else if (hi > 22 && hi <= 28) ts = 74;
    else if (hi > -4 && hi < 4) ts = 68;
    else if (hi <= -4) ts = 38;

    let rain = clamp(100 - p.pop * 1.05, 0, 100);
    /* 冬季的取舍和夏天相反：要看雪的人盼着下，落成雪不该按「坏天气」扣分。
       所以这一项取「干燥度」和「降雪概率」里更有利的那个——下雨仍然是减分项。 */
    if (winter && snow != null) rain = Math.max(rain, clamp(snow * 0.92, 0, 100));
    /* 三套模型的权重都在 terrain.js 里，这里只做加权求和；
       山川的云海/晴天权重随气候带走，丘陵与平原用固定权重，四类权重各自加起来等于 1。 */
    let score;
    if (model.key === 'mountain') {
      score = model.w.rain * rain + cw.cs * cs + cw.sun * sun + model.w.ws * ws + model.w.ts * ts;
    } else if (model.key === 'lake') {
      /* 湖泊：日照用全天晴天概率，多加一项镜面倒影。
         雾对湖泊是双面的——拍得到雾是好事，看不远是坏事，
         所以扣分比平原轻（0.12 对 0.18），不至于把雾天一律判死 */
      score = model.w.rain * rain + model.w.sun * sunny + model.w.ws * ws
        + model.w.ts * ts + model.w.mirror * mirror;
      if (fog) score -= fog * 0.12;
    } else {
      /* 丘陵/平原的「日照」项用全天晴天概率；日出具不具观赏性只对山川有意义 */
      const sunPart = sun != null ? sun : sunny;
      score = model.w.rain * rain + model.w.sun * sunPart + model.w.ws * ws + model.w.ts * ts;
      /* 雾对平原是硬伤：能见度差、体感湿冷，最多扣 16 分 */
      if (fog) score -= fog * 0.18;
    }
    score = clamp(Math.round(score), 0, 100);

    days.push({
      date: p.date,
      md: md(p.date),
      week: weekday(p.date),
      hi: isFinite(hi) ? rd1(hi) : null,
      lo: isFinite(lo) ? rd1(lo) : null,
      feels: feels != null ? rd1(feels) : null,
      pop: Math.round(p.pop),
      prec: rd1(p.prec),
      wind: Math.round(p.wind),
      cloud: Math.round(p.cloud),
      hum: Math.round(p.hum),
      cloudsea: cs,
      sun,
      sunny,
      spread: spread != null ? rd1(spread) : null,
      score,
      level: grade(score),
      winter,
      snow,
      snowCm: winter && p.snowCm != null && isFinite(p.snowCm) ? rd1(p.snowCm) : null,
      rime,
      fog,
      mirror,
      /* 各分项（未加权）：给对比脚本和排查用，前端不渲染 */
      comp: { rain: Math.round(rain), sun, cs, sunny, ws, ts, fog, mirror },
      reason: reasonOf(p, cs, sun, hi, lo, snow, sunny, model, fog, mirror),
    });
  }

  /* 候选：分数过 62 的前三个；一个都没有时给最高分那天当「勉强」参考 */
  const ranked = days.slice().sort((a, b) => b.score - a.score);
  const picks = ranked.filter((d) => d.score >= 62).slice(0, 3);
  if (!picks.length && ranked.length) picks.push(ranked[0]);

  const out = {
    code: '200',
    scenic: {
      name: ctx.scenic, adm: ctx.adm || '', elev: Math.round(ctx.elev || 0),
      lat: rd1(ctx.lat), lon: rd1(ctx.lon), climate: climTag,
      terrain: terr.key, terrainLabel: terr.label, relief: Math.round(terr.relief || 0),
      words: model.words,
    },
    days,
    picks: picks.map((d) => d.date),
    best: picks.length ? picks[0].date : '',
    gridElev: Math.round(gridElev),
    drop: rd1(drop),
    sources: usedFallback ? ['qw'] : (qw.length ? ['om', 'qw'] : ['om']),
    fallback: usedFallback,
    note: usedFallback
      ? 'Open-Meteo 今日额度已满，这一版用和风 7 天 + 天气现象代理值估算，云海与日出仅供参考，明天会自动回到双源。'
      : noteOf(model, terr),
  };
  C.cacheWrite(ck, out, KEEP);
  return out;
}

module.exports = { compute };