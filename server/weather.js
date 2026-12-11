'use strict';
/* 业务编排：实况包 / 双源曲线 / AI 融合 / 建议 / 对比 / 实况指标 / 预警 / 逐日图表 */

const C = require('./core');
const P = require('./providers');
const ST = require('./scenic-temp');
const { CFG, rd, num, int, md5, ymd } = C;

/* 景区温度三件套（逐小时平移 / 逐日平移 / 海拔重算）已迁到 scenic-temp.js，
   那里用分层直减率 + 豆包地形判别，比原来固定 0.65℃/100m 更贴近山地实况 */
const elevShift = ST.elevShift;
const elevDayShift = ST.elevDayShift;
/* hfGridShift() 用它给「华风与和风的逐日落差」封顶。
   这个常量以前只写在 scenic.js 里（模块私有、也没导出），这边直接引用，
   于是 chart=1 + 景区 + 华风有 ≥4 天重叠数据时抛 ReferenceError，整张 7 天图 500。
   今天因为华风配额耗尽、重叠数据为 0，走不到那行，才一直没暴露。 */
const ELEV_CLAMP = ST.ELEV_CLAMP;

/* ---------- 双源逐小时曲线 ---------- */
async function curve(pl) {
  const ck = 'curve:' + pl.ck + (Number(pl.elev) > 0 ? ':' + int(pl.elev) : '');
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;

  /* 和风与华风的 key 解析互不依赖，并行发；hfHourly 依赖 hfKey 才能发，二段并行 */
  const [qw, hfKey] = await Promise.all([
    P.qwHourly(pl.loc).catch(() => null),
    P.hfKeyFor(pl).catch(() => null),
  ]);
  const hf = hfKey ? await P.hfHourly(hfKey.key) : null;
  if (!qw && !hf) return null;

  const shift = await elevShift(pl, [qw, hf]);
  const nz = (v) => (v == null ? null : (shift ? rd(v + shift, 1) : v));

  const src = qw || hf;
  const hfMap = {};
  if (hf) for (const h of hf) hfMap[h.key] = h;

  const hours = [];
  const diffs = [];
  for (const h of src) {
    const m = hfMap[h.key] || null;
    const row = {
      time: h.time, date: h.date,
      qwT: qw ? nz(h.temp) : null,
      hfT: m ? nz(m.temp) : null,
      icon: h.icon, text: h.text, pop: h.pop,
      diff: (qw && m) ? rd(Math.abs(h.temp - m.temp), 1) : null,
    };
    if (row.diff !== null) diffs.push(row.diff);
    hours.push(row);
  }
  const stat = {
    n: diffs.length,
    maxDiff: diffs.length ? Math.max(...diffs) : 0,
    avgDiff: diffs.length ? rd(diffs.reduce((a, b) => a + b, 0) / diffs.length, 2) : 0,
    sameRate: diffs.length ? rd((diffs.filter((v) => v < 0.5).length / diffs.length) * 100) : 0,
  };
  const out = {
    code: '200', hours, stat,
    /* curve 只跑和风 + 华风两条国内逐小时源；UApiPro 是逐日口径，
       放在 chart 里比，别在这里引用一个不存在的变量（曾把整条曲线打成 500） */
    cover: { qweather: qw ? qw.length : 0, huafeng: hf ? hf.length : 0 },
  };
  C.cacheWrite(ck, out, 900);
  return out;
}

/* ---------- 三源加权 + 模型校准 ---------- */
const FUSE_SYS = '你是气象数据融合助手。输入是未来 24 小时逐小时气温（℃），列依次为：序号|时间|和风气温|华风气温|Open-Meteo气温|降水概率%。'
  + '其中和风与华风为国内实况同化产品，Open-Meteo 是 ECMWF/GFS/CMA 的全球模式集合。'
  + '你的任务：给出融合后的气温曲线建议。规则：'
  + '1) 三源接近（差 ≤1℃）时以国内源为主，不要轻易偏离；'
  + '2) 只有当日夜温差或相邻小时趋势明显不合理（跳变）时才提出校准，全球模式系统性偏高/偏低只在其间差异很大时参考；'
  + '3) 校准量 d 必须在 -1.5 到 1.5 之间，最多 3 个小时，宁可不改也不要凑数；'
  + '4) 大多数情况应该是 adjust 为空数组；5) 只输出 JSON 对象，不要解释文字。';

/* 实况锚定：整条曲线按实况平移，幅度封顶 ±2℃。
   这一步是纯算术，不耗任何上游配额，所以放在缓存出口按调用方的 nowT 现算。
   以前它写在缓存之前，还把 nowT 拼进缓存键——nowT 来自 ?nowT= 查询参数，
   用户每换一个值就多一份缓存，既能撑爆缓存表，也让同一地点反复走完整条链路。 */
function anchorNow(out, nowT) {
  if (!out || !Array.isArray(out.hours) || nowT === null || !isFinite(nowT)) return out;
  const firstRow = out.hours.find((h) => h.base !== null && h.base !== undefined);
  if (!firstRow || Math.abs(nowT - firstRow.base) < 0.8) return out;
  const shift = Math.max(-2, Math.min(2, rd(nowT - firstRow.base, 1)));
  if (!shift) return out;
  return {
    ...out,
    hours: out.hours.map((h) => {
      if (h.base === null || h.base === undefined) return h;
      const base = rd(h.base + shift, 1);
      /* t 在 AI 校准后可能带 adj，平移时保持那段修正差，不要被 base 覆盖 */
      const t = h.t === null || h.t === undefined ? base : rd(h.t + shift, 1);
      return { ...h, base, t };
    }),
  };
}

async function fused(pl, nowT = null) {
  const ck = 'fuse:' + pl.ck + (Number(pl.elev) > 0 ? ':' + int(pl.elev) : '');
  const hit = C.cacheRead(ck);
  if (hit) return anchorNow(hit.data, nowT);

  const T0 = Date.now();
  /* curve 内部要连打两三家国内源，Open-Meteo 与它完全独立：并行发，省 1~2 个来回 */
  const [cv, om] = await Promise.all([
    curve(pl),
    P.omHourly(pl.lat, pl.lon).catch(() => null),
  ]);
  if (!cv || !cv.hours.length) return null;
  /* 注意：这里不再平移 omT——Open-Meteo 本身就是按地形海拔给的，
     需要平移的只有 curve 里那两条国内源。 */
  const T1 = Date.now();

  const omMap = om ? om.map : {};
  const T2 = Date.now();

  let W_QW = 0.55, W_HF = 0.15, W_OM = 0.30;
  if (pl.hf) { W_QW = 0.30; W_HF = 0.55; W_OM = 0.15; }

  const hours = [];
  const spreads = [];
  cv.hours.forEach((h, i) => {
    const omT = omMap[h.date + 'T' + String(h.time).substr(0, 2)];
    const omV = omT === undefined ? null : omT;
    let acc = 0, wsum = 0;
    const vals = [];
    if (h.qwT !== null) { acc += h.qwT * W_QW; wsum += W_QW; vals.push(h.qwT); }
    if (h.hfT !== null) { acc += h.hfT * W_HF; wsum += W_HF; vals.push(h.hfT); }
    if (omV !== null) { acc += omV * W_OM; wsum += W_OM; vals.push(omV); }
    const base = wsum > 0 ? rd(acc / wsum, 1) : null;
    if (vals.length >= 2) spreads.push(rd(Math.max(...vals) - Math.min(...vals), 1));
    hours.push({
      i, time: h.time, date: h.date,
      base, t: base, adj: 0,
      qwT: h.qwT, hfT: h.hfT, omT: omV,
      pop: h.pop, icon: h.icon, text: h.text, diff: h.diff,
      srcN: vals.length,
    });
  });

  const table = hours.map((h) => [h.i, h.time,
    h.qwT === null ? '-' : h.qwT,
    h.hfT === null ? '-' : h.hfT,
    h.omT === null ? '-' : h.omT, h.pop].join('|')).join('\n');

  const usr = '逐小时数据：\n' + table
    + '\n\n输出 JSON：{"adjust":[{"i":序号,"d":相对基准的修正量(℃),"why":"不超过10字"}],'
    + '"summary":"不超过 60 个汉字，口语化 1~2 句","confidence":0到100的整数}'
    + '\n摘要要求：像天气预报主持人说话，先一句话说未来一天气温怎么走（例：白天升到 6℃ 左右，入夜回落到 2℃），'
    + '再一句生活提示（穿衣、带伞、风大之类）。'
    + '禁止逐小时罗列时间点，最多提到 1 个时间点；'
    + '禁止出现 跳变、校准、调整、修正、基准、三源、融合、模型、置信度 这类专业词；'
    + '若提到气温必须引用表格里的数值，不要自己编区间。';

  const res = await P.arkChat(FUSE_SYS, usr, 700, 0.1, true);
  const T3 = Date.now();

  let summary = '', confidence = null, adjusted = 0;
  if (res) {
    let raw = String(res.text).trim().replace(/^```(?:json)?|```$/gm, '');
    let j = null;
    try { j = JSON.parse(raw.trim()); } catch (e) { j = null; }
    if (j && typeof j === 'object') {
      if (j.confidence != null && isFinite(j.confidence)) {
        confidence = Math.max(0, Math.min(100, int(j.confidence)));
      }
      if (j.summary != null) {
        summary = String(j.summary).trim();
        if (summary.includes('{') || summary.includes('"adjust"')) summary = '';
        summary = Array.from(summary).slice(0, 90).join('');
      }
      const list = Array.isArray(j.adjust) ? j.adjust : [];
      if (list.length <= 3) {
        for (const a of list) {
          const i = a.i != null ? int(a.i) : -1;
          if (!hours[i] || hours[i].base === null) continue;
          let delta;
          if (a.d != null && isFinite(a.d)) delta = parseFloat(a.d);
          else if (a.t != null && isFinite(a.t)) delta = parseFloat(a.t) - hours[i].base;
          else continue;
          if (Math.abs(delta) < 0.1) continue;
          delta = Math.max(-1.5, Math.min(1.5, delta));
          delta = rd(delta * 2) / 2;
          hours[i].t = rd(hours[i].base + delta, 1);
          hours[i].adj = delta;
          adjusted++;
        }
      }
    }
  }

  /* 摘要自检：提到的温度必须在真实曲线范围内 */
  if (summary) {
    const vals = hours.filter((h) => h.t !== null).map((h) => h.t);
    if (vals.length) {
      const lo = Math.min(...vals) - 1.5, hi = Math.max(...vals) + 1.5;
      const nums = summary.match(/(?<![0-9.])-?\d+(?:\.\d+)?\s*(?:℃|度)/gu) || [];
      for (const s of nums) {
        const v = parseFloat(s);
        if (v < lo || v > hi) { summary = ''; break; }
      }
    }
  }
  if (summary) {
    summary = summary
      .replace(/(\d+(?:\.\d+)?)\s*到\s*(\d+(?:\.\d+)?)\s*℃\s*左右/gu, '$1–$2℃')
      .replace(/左右\s*左右/gu, '左右');
  }
  if (summary) {
    if (/跳变|校准|调整|修正|基准|三源|融合|模型|置信|权重|偏差|数据源/u.test(summary)) summary = '';
    else {
      const m = summary.match(/\d{1,2}\s*[时点]/gu);
      if (m && m.length >= 3) summary = '';
    }
  }

  /* 兜底：本地数据写一句，绝不把 JSON 甩到页面 */
  if (!summary) {
    const bases = hours.filter((h) => h.base !== null);
    if (bases.length) {
      const vals = bases.map((h) => h.base);
      const hi = Math.max(...vals), lo = Math.min(...vals);
      const first = vals[0], last = vals[vals.length - 1];
      const trend = last < first - 0.5 ? '慢慢往下降' : last > first + 0.5 ? '慢慢往上走' : '一直挺稳';
      let hiRow = bases[0], loRow = bases[0];
      for (const h of bases) {
        if (h.t !== null && h.t >= hiRow.t) hiRow = h;
        if (h.t !== null && h.t <= loRow.t) loRow = h;
      }
      const span = hi - lo;
      let tip;
      if (hi <= 5) tip = '天挺冷，出门记得穿厚点。';
      else if (span >= 8) tip = '昼夜温差大，早晚一定要添件衣服。';
      else if (hi >= 30) tip = '天热，注意防晒多补水。';
      else if (hi >= 22) tip = '体感比较舒服，短袖加件薄外套就够。';
      else tip = '早晚偏凉，出门带件外套比较稳妥。';
      summary = `接下来一天气温${trend}，最高 ${rd(hi, 1)}℃ 出现在 ${hiRow.time} 前后，最低 ${rd(lo, 1)}℃，${tip}`;
    }
  }

  const out = {
    code: '200',
    hours, summary, confidence, adjusted,
    weights: { qweather: W_QW, huafeng: W_HF, openmeteo: W_OM },
    cover: {
      qweather: cv.cover.qweather,
      huafeng: cv.cover.huafeng,
      openmeteo: om ? Object.keys(omMap).length : 0,
    },
    omModels: om ? om.models : 0,
    ms: { curve: T1 - T0, om: T2 - T1, ark: T3 - T2, total: Date.now() - T0 },
    spreadAvg: spreads.length ? rd(spreads.reduce((a, b) => a + b, 0) / spreads.length, 1) : null,
  };
  C.cacheWrite(ck, out, 3600);
  return anchorNow(out, nowT);
}

/* ---------- 双源对比结论（模型） ---------- */
async function compare(pl, cv) {
  const ck = 'cmp:' + pl.ck;
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;
  if (!CFG.ark.enable || !CFG.ark.key) return null;

  const st = cv.stat;
  const rain = cv.hours.filter((h) => h.pop >= 50).map((h) => `${h.time}(${h.pop}%)`);
  const temps = cv.hours.filter((h) => h.qwT !== null).map((h) => h.qwT);
  const tmin = Math.min(...temps), tmax = Math.max(...temps);
  let trend = '';
  if (temps.length > 3) {
    const delta = temps[temps.length - 1] - temps[0];
    trend = delta <= -3 ? '整体走低' : delta >= 3 ? '整体回升' : '变化平稳';
  }
  const facts = {
    时段: '未来 24 小时',
    对比小时数: st.n,
    最大温差: st.maxDiff + '℃',
    平均温差: st.avgDiff + '℃',
    完全一致比例: st.sameRate + '%',
    气温区间: `${tmin}℃ ~ ${tmax}℃`,
    走势: trend,
    高概率降水: rain.length ? rain.slice(0, 6).join('、') : '无',
  };
  const sys = '你是天气数据核验助手。只依据给定统计写结论，严禁编造或改动数字，严禁提及数据来源名称，'
    + '不超过 90 个汉字，语气客观，不用列表符号。';
  const usr = '统计：\n' + JSON.stringify(facts)
    + '\n\n请先用一句话概括两套预报的一致程度，再点出用户最该注意的时段（降水或气温变化）。';

  const res = await P.arkChat(sys, usr, 200, 0.4, false);
  if (!res) return null;
  const text = res.text.replace(/\s+/gu, ' ').trim();
  if (!text) return null;
  const out = { text, stat: st, tokens: res.tokens };
  C.cacheWrite(ck, out, 1800);
  return out;
}


/* 海拔订正实现同样在 scenic-temp.js；这里保留同名引用，图表与其它模块照旧调用 */
const omAtElev = ST.omAtElev;
const applyElev = ST.applyElev;
const elevDelta = ST.elevDelta;
function applyElevDelta(bd, target, base) {
  const k = ST.elevDelta(target, base);
  return ST.applyDelta(bd, k, target, base, { regime: 'normal', note: '' });
}

/* ---------- 实况包 ---------- */
async function bundle(pl) {
  const loc = pl.loc, lat = pl.lat, lon = pl.lon;
  const ck = 'weather:' + pl.ck;
  const hit = C.cacheRead(ck);
  if (hit) return Object.assign({}, hit.data, { cached: true });
  const stale = C.cacheRead(ck, true);

  let bd = null, source = '';
  const preferHf = !!pl.hf;

  /* 香港专属源：HKO 开放数据只覆盖香港及邻近海域。命中香港的城市点位独立走它，
     不参与内地兜底链、不做山上锚点订正；HKO 失败再往下走现有链路。
     HKO 实况不返回风 / 气压 / 能见度 / 云量，这些缺额用 Open-Meteo 格点值补齐，
     温度、湿度、现象文案仍以香港天文台为准，不被 OM 覆盖。 */
  if (!bd && !pl.scenic && P.hkoIsHk(lat, lon, pl.name)) {
    const n = await P.hkoNow().catch(() => null);
    if (n) {
      C.srcResult('hko', true);
      const om = await P.omNow(lat, lon).catch(() => null);
      if (om) {
        const empty = (v) => v == null || v === '';
        for (const k of ['windDir', 'windScale', 'windSpeed', 'pressure', 'vis', 'cloud', 'precip']) {
          if (empty(n[k]) && !empty(om[k])) n[k] = om[k];
        }
        /* OM 给的是海平面气压，补上口径说明，别让前端当本站气压 */
        if (n.pressure != null && om.pressure != null && !n.note) n.note = om.note || '海平面气压';
      }
      let dy = [];
      try { dy = (await P.hkoDaily().catch(() => null)) || []; } catch (e) { dy = []; }
      bd = { now: n, daily: dy };
      source = 'hko';
    } else C.srcResult('hko', false);
  }

  if (preferHf && C.srcOk('huafeng') && C.quotaOk()) {
    const geo = await P.hfKeyFor(pl);
    if (geo) {
      const n = await P.hfNow(geo.key);
      if (n) {
        C.srcResult('huafeng', true);
        bd = { now: n, daily: await P.hfDaily(geo.key) };
        source = 'huafeng';
      } else C.srcResult('huafeng', false);
    } else C.srcResult('huafeng', false);
  }

  if (!bd && C.srcOk('qweather')) {
    const n = await P.qwNow(loc);
    if (n) {
      C.srcResult('qweather', true);
      bd = { now: n, daily: await P.qwDaily(loc) };
      source = 'qweather';
    } else C.srcResult('qweather', false);
  }

  if (!preferHf && !bd && C.srcOk('huafeng') && C.quotaOk()) {
    const geo = await P.hfKeyFor(pl);
    if (geo) {
      const n = await P.hfNow(geo.key);
      if (n) {
        C.srcResult('huafeng', true);
        bd = { now: n, daily: await P.hfDaily(geo.key) };
        source = 'huafeng';
      } else C.srcResult('huafeng', false);
    } else C.srcResult('huafeng', false);
  }

  /* 第三层：Open-Meteo 模式兜底。
     和风、华风都是按次计费，一天额度打完就彻底罢工；OM 一天一万次基本打不满，
     而且能出实况 + 逐日，所以让它顶上来做「有完整页面」的兜底，而不是残废页。 */
  if (!bd && C.srcOk('openmeteo')) {
    const n = await P.omNow(lat, lon);
    if (n) {
      C.srcResult('openmeteo', true);
      const d = await P.omDaily(lat, lon, 7);
      bd = { now: n, daily: d || [] };
      source = 'openmeteo';
    } else C.srcResult('openmeteo', false);
  }

  /* 第四层：OpenWeatherMap 海外格点兜底。和风/华风/OM 都不可用时再顶上来，
     口径与 OM 同为格点模式值，只保证页面有实况和逐日，不参与山上锚点校准。 */
  if (!bd && C.srcOk('owm')) {
    const n = await P.owmNow(lat, lon);
    if (n) {
      C.srcResult('owm', true);
      const d = await P.owmDaily(lat, lon, 7);
      bd = { now: n, daily: d || [] };
      source = 'owm';
    } else C.srcResult('owm', false);
  }

  /* 第五层：中央气象台官网公开接口（城市级实况 + 7 天预报，免费无 key）。
     非官方开放接口，只给城市天气兜底；景区页不走这层——它是城市站口径，
     不能参与山上点位锚点订正。 */
  if (!bd && !pl.scenic && C.srcOk('nmc')) {
    const nm = (pl.name || '').trim();
    const n = nm ? await P.nmcNow(nm) : null;
    if (n) {
      C.srcResult('nmc', true);
      let dy = [];
      try { dy = (nm && await P.nmcDaily(nm)) || []; } catch (e) { dy = []; }
      bd = { now: n, daily: dy };
      source = 'nmc';
    } else C.srcResult('nmc', false);
  }

  /* 最后一层兜底：UAPI 城市实况（只有温度/天气/风/湿度）。
     它其实还有 forecast 接口，能出逐日，就别只回空数组了。 */
  if (!bd && C.srcOk('uapi')) {
    let nm = (pl.name || '').trim();
    if (!nm) {
      const c = await P.qwCity(loc).catch(() => null);
      nm = c ? c.city : '';
    }
    const u = nm ? await P.uapiNow(nm) : null;
    if (u) {
      C.srcResult('uapi', true);
      let dy = [];
      try { dy = (nm && await P.uapiDaily(nm)) || []; } catch (e) { dy = []; }
      bd = { now: u, daily: dy };
      source = 'uapi';
    } else C.srcResult('uapi', false);
  }

  if (!bd) {
    if (stale) return Object.assign({}, stale.data, { stale: true, degraded: true, cached: true });
    return { code: 'ALL_FAIL', msg: '所有天气源均不可用' };
  }

  const cityKey = 'city:' + loc;
  const cityHit = C.cacheRead(cityKey);
  let cityName;
  if (cityHit) cityName = cityHit.data;
  else {
    const c = await P.qwCity(loc);
    cityName = c ? c.city : '';
    if (!cityName) cityName = '当前位置';
    C.cacheWrite(cityKey, cityName, 604800);
  }

  /* 景区温度处理：
     - 华风有点位时，以该点位为基准做海拔差增量（点位已是景区实况，不能再全量重算）
     - 华风不可用、走和风网格时，才用 Open-Meteo 在目标海拔重算绝对值 */
  if (pl.scenic && pl.elev > 0) {
    try {
      /* 统一交给 scenic-temp：华风点位走差量、和风网格走 OM 重算，
         两条路都会再过一遍分层直减率与豆包地形判别（逆温/焚风） */
      await ST.apply(pl, bd, source);
      /* 华风点位在的情况下，后台再取一份和风网格日值，记一条实测偏差（不 await，不拖慢响应） */
      if (source === 'huafeng' && bd && Array.isArray(bd.daily) && bd.daily.length) {
        P.qwDaily(loc).then((q) => { if (q) ST.saveBias(pl, q, bd.daily); }).catch(() => {});
      }
    } catch (e) { /* 订正失败退回原值，不让接口整体挂掉 */ }
  }

  const preferred = source === 'hko' ? 'hko' : (preferHf ? 'huafeng' : 'qweather');
  const res = {
    code: '200', city: cityName, source,
    preferred,
    fallback: source !== preferred,
    degraded: source !== 'qweather' && source !== 'hko',
    scenicFallback: preferHf && source !== 'huafeng',
    stale: false, cached: false,
    now: bd.now,
    daily: bd.daily || [],
    /* 非主力源要在前端挂一条说明：
       uapi      = 中国气象局公共数据兜底，气压/云量缺
       openmeteo = 和风、华风额度打完后由模式数据顶上，能出实况与逐日 */
    partial: source === 'uapi' ? 'uapi' : (source === 'openmeteo' ? 'openmeteo' : (source === 'owm' ? 'owm' : (source === 'nmc' ? 'nmc' : ''))),
  };
  C.cacheWrite(ck, res, source === 'huafeng' ? CFG.huafeng.ttl_now : CFG.qweather.ttl_now);
  return res;
}

/* ---------- 出行提示 ---------- */
function alerts(now, days) {
  const a = [];
  if (now) {
    if (now.vis != null && now.vis < 2) a.push('能见度很低');
    if (now.humidity != null && now.humidity >= 90 && now.temp <= 8) a.push('湿冷');
    if (now.windScale != null && int(now.windScale) >= 5) a.push('风力较大');
    if (now.temp != null && now.temp <= 0) a.push('气温在冰点以下');
  }
  if (days && days[0]) {
    const d = days[0];
    if (d.tempMax - d.tempMin >= 8) a.push('昼夜温差大');
    if (d.icon === 'rain' || d.icon === 'thunder') a.push('有降水');
    if (d.icon === 'snow') a.push('有降雪');
    if (d.icon === 'fog') a.push('有雾');
  }
  if (days && days[1] && days[0]) {
    const drop = days[1].tempMax - days[0].tempMax;
    if (drop <= -5) a.push('明天明显降温');
    if (drop >= 5) a.push('明天明显回暖');
  }
  return a;
}

async function advice(pl, bd, showName = '') {
  if (!CFG.ark.enable || !CFG.ark.key) return null;
  const ck = 'advice:' + pl.ck + '|' + md5(String(showName));
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;

  const now = bd.now || null;
  const days = bd.daily || [];
  const city = showName || bd.city || '';
  const flags = alerts(now, days);

  const facts = {
    城市: city,
    现在: now ? {
      天气: now.text, 气温: now.temp + '℃', 体感: now.feelsLike + '℃',
      湿度: now.humidity + '%', 风: now.windDir + now.windScale + '级', 能见度: now.vis + 'km',
    } : null,
    未来三天: days.slice(0, 3).map((d) => ({ 日期: d.date, 天气: d.text, 最高: d.tempMax + '℃', 最低: d.tempMin + '℃' })),
    需要提醒: flags,
  };
  const sys = '你是中文天气播报助手。只根据给定数据写提示，不得编造或修改任何数字，'
    + '不得提及数据来源，不要使用列表符号，控制在 80 个汉字以内，语气自然口语化。'
    + '特别注意：气温、体感、湿度、风向风力只能照抄数据里的值，一个都不许改写；'
    + '数据里没有的指标（阵风、气压、紫外线、海拔等）一律不许出现。';
  const usr = '数据：\n' + JSON.stringify(facts)
    + '\n\n请写一段出行提示：先说穿衣，再说是否需要带伞，若「需要提醒」非空则自然融入。';

  const res = await P.arkChat(sys, usr, 220, 0.3, false);
  if (!res) return null;
  const text = res.text.replace(/\s+/gu, ' ').trim();
  if (!text) return null;
  const out = { text, alerts: flags, model: CFG.ark.model, tokens: res.tokens };
  C.cacheWrite(ck, out, CFG.ark.ttl);
  return out;
}

/* ---------- 实况指标：空气 / 紫外线 / 生活指数 ---------- */
async function extra(pl) {
  const ck = 'extra:' + pl.ck;
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;

  const loc = rd(pl.lon, 2) + ',' + rd(pl.lat, 2);
  const out = { code: '200', air: null, uv: null, idx: [], src: {} };

  const a = await C.httpJson(`https://${CFG.qweather.api}/v7/air/now?location=${loc}&lang=zh&key=${CFG.qweather.key}`, 3200);
  if (a && a.code === '200' && a.now) {
    const n = a.now;
    out.air = {
      aqi: n.aqi != null ? int(n.aqi) : 0,
      level: n.level != null ? int(n.level) : 0,
      cat: n.category != null ? String(n.category) : '',
      primary: n.primary && n.primary !== 'NA' ? String(n.primary) : '',
      pm25: n.pm2p5 != null ? int(n.pm2p5) : null,
      pm10: n.pm10 != null ? int(n.pm10) : null,
      o3: n.o3 != null ? int(n.o3) : null,
      pubTime: n.pubTime ? String(n.pubTime).substr(11, 5) : '',
    };
    out.src.air = '中国环境监测总站';
  }
  /* 和风空气站没覆盖的地方（如香港），用 Open-Meteo 空气格点补 AQI 与颗粒物 */
  if (!out.air) {
    const omA = await P.omAir(pl.lat, pl.lon).catch(() => null);
    if (omA) { out.air = omA; out.src.air = 'Open-Meteo 空气质量'; }
  }

  const ix = await C.httpJson(`https://${CFG.qweather.api}/v7/indices/1d?location=${loc}&lang=zh&type=0&key=${CFG.qweather.key}`, 3200);
  if (ix && ix.code === '200' && ix.daily) {
    const want = { 3: '穿衣', 9: '感冒', 14: '晾晒', 15: '交通' };
    for (const d of ix.daily) {
      const t = String(d.type == null ? '' : d.type);
      if (t === '5') {
        out.uv = { cat: d.category || '', level: d.level != null ? int(d.level) : 0, text: d.text || '' };
      }
      if (want[t]) out.idx.push({ k: want[t], v: d.category || '' });
    }
    out.src.idx = '和风天气 · 生活指数';
  }

  C.cacheWrite(ck, out, 1200);
  return out;
}

/* ---------- 气象预警 ---------- */
async function warning(pl) {
  const ck = 'warn:' + pl.ck;
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;

  const loc = rd(pl.lon, 2) + ',' + rd(pl.lat, 2);
  const out = { code: '200', list: [], src: '国家预警信息发布中心 · 12379' };
  const w = await C.httpJson(`https://${CFG.qweather.api}/v7/warning/now?location=${loc}&lang=zh&key=${CFG.qweather.key}`, 3200);
  if (w && w.code === '200' && w.warning) {
    const rank = { White: 1, Blue: 2, Yellow: 3, Orange: 4, Red: 5 };
    for (const x of w.warning) {
      if (x.status && x.status !== 'active') continue;
      const lvl = String(x.severityColor || 'Blue');
      const pub = String(x.pubTime || '');
      const end = String(x.endTime || '');
      out.list.push({
        id: x.id != null ? String(x.id) : '',
        type: x.typeName || '气象预警',
        level: x.level || '',
        tone: lvl.toLowerCase(),
        rank: rank[lvl] || 2,
        title: x.title || '',
        sender: x.sender || '',
        pub: pub ? pub.substr(5, 5) + ' ' + pub.substr(11, 5) : '',
        end: end ? end.substr(5, 5) + ' ' + end.substr(11, 5) : '',
        text: x.text || '',
      });
    }
    out.list.sort((a, b) => b.rank - a.rank);
  }
  C.cacheWrite(ck, out, 600);
  return out;
}

/* ---------- 未来 24 小时 ---------- */
async function hourly(pl) {
  const ck = 'hourly:' + pl.loc + (Number(pl.elev) > 0 ? ':' + int(pl.elev) : '');
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;

  /* elevShift 要原料才算得出来；先让 curve 跑一遍把平移量写进缓存，
     否则单独请求 hourly 时景区还是山下的温度 */
  if (pl.scenic && Number(pl.elev) > 0) await curve(pl);
  const shift = await elevShift(pl);
  const r = await C.httpJson(`https://${CFG.qweather.api}/v7/weather/24h?location=${pl.loc}&key=${CFG.qweather.key}`, CFG.timeout);
  const list = [];
  if (r && r.code === '200' && r.hourly) {
    for (const h of r.hourly) {
      list.push({
        time: h.fxTime.substr(11, 5),
        hour: int(h.fxTime.substr(11, 2)),
        temp: shift ? rd(num(h.temp) + shift, 1) : num(h.temp),
        icon: C.iconQw(h.icon),
        text: h.text,
        pop: h.pop != null ? int(h.pop) : 0,
      });
    }
  }
  const out = { code: list.length ? '200' : 'FAIL', list };
  if (list.length) C.cacheWrite(ck, out, 900);
  return out;
}

/* 华风点位实测 − 和风网格：重叠日期的平均落差。
   远期没有华风的日子，用这个实测落差校准和风网格，比拿 Open-Meteo 按高差外推可靠得多
   （OM 9km 网格把孤峰当山脚再干绝热抬升，会凭空多扣 8~10℃）。 */
function hfGridShift(qw, hf) {
  if (!qw || !hf || !qw.length || !hf.length) return 0;
  const qm = {};
  for (const d of qw) qm[d.date] = d;
  let n = 0, sum = 0;
  for (const d of hf) {
    const a = qm[d.date];
    if (!a || a.tempMax == null || d.tempMax == null) continue;
    sum += d.tempMax - a.tempMax; n++;
    if (a.tempMin != null && d.tempMin != null) { sum += d.tempMin - a.tempMin; n++; }
  }
  if (n < 4) return 0;
  let sh = rd(sum / n, 1);
  sh = Math.max(-ELEV_CLAMP, Math.min(ELEV_CLAMP, sh));
  if (Math.abs(sh) < 0.4) sh = 0;
  return sh;
}

/* ---------- 逐日图表（双源） ---------- */
async function chart(pl, range) {
  if (![7, 14, 15, 30, 40].includes(range)) range = 7;
  /* v2：改成和逐小时一致的两种口径，缓存键必须换，否则会读到旧口径的结果 */
  const ck = 'chart3:' + pl.ck + (Number(pl.elev) > 0 ? ':' + int(pl.elev) : '') + ':' + range;
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;

  let qw = await P.qwDailyN(range, pl.loc);
  /* 15 天接口一次给满，切到调用方要的天数，否则 14 天档会多吐一天 */
  if (qw && qw.length > range) qw = qw.slice(0, range);
  const key = await P.hfKeyFor(pl);
  const hf = key ? await P.hfDailyN(key.key, 5) : null;
  /* UApiPro 只有 7 天日级预报，但每一档都请求：14/30 天档的前 7 天也能凑成三源中位数，
     多出来的日期它在 uaMap 里查不到，自然退回两源，不会出现半张空表 */
  let ua = null;
  try { ua = await P.uapiDaily(pl.name || (await P.qwCity(pl.loc) || {}).name || ''); } catch (e) { ua = null; }
  /* 两家同时在手：把「华风点位 − 和风网格」的实测落差记进山头档案，
     华风被限流的那几天就靠它保住准确性 */
  if (pl.scenic && qw && hf) { try { ST.saveBias(pl, qw, hf); } catch (e) { /* 忽略 */ } }

  const qwMap = {}, hfMap = {}, uaMap = {};
  if (qw) for (const d of qw) qwMap[d.date] = d;
  if (hf) for (const d of hf) hfMap[d.date] = d;
  if (ua) for (const d of ua) uaMap[d.date] = d;

  let dates = Object.keys(qwMap);
  if (!dates.length) dates = Object.keys(hfMap).sort();

  /* 华风点位覆盖的日期：点位本身已是景区实测，只按“目标海拔 − 景区基准海拔”做小幅增量；
     华风看不到的远期日期：和风给的是网格值（山脚），才用 Open-Meteo 目标海拔做全量重算。
     没有华风点位（hf 为空）时整段退回全量，与逐小时保持一致。 */
  const base = Number(pl.baseElev) > 0 ? Number(pl.baseElev) : 0;
  const hasHf = !!(key && hf && hf.length);
  const shiftDelta = (hasHf && pl.scenic && pl.elev > 0 && base > 0) ? elevDelta(pl.elev, base) : 0;
  const farDates = dates.filter((dt) => !hfMap[dt]);
  /* 远期只有和风网格时，优先用“华风实测 − 和风网格”的实测落差校准；
     连华风点位都没有（hf 为空）才退回 Open-Meteo 全量重算 */
  const shiftHf = hasHf ? hfGridShift(qw, hf) : 0;
  const shiftFull = (!hasHf && pl.scenic && pl.elev > 0) ? await elevDayShift(pl, [qw]) : 0;
  /* 华风缺席时，OM 全量推算对孤峰偏保守（9km 网格把山体抹平），黄山这类山顶能偏 7~9℃，
     需要站点实测兜一把。站点账本给的是「站点海拔处的数据源偏差」，是瞬时量，
     推到日最高/最低要打折（0.6），再夹 ±6℃——超过基本是站号配错或站点挂了，宁可不用。
     华风在的时候不叠：华风点位本身就是山上实测，再叠站点偏差等于重复计。 */
  const st = (!hasHf && pl.scenic) ? ST.loadStBias(pl) : null;
  const stShift = st ? Math.max(-6, Math.min(6, rd(st.bias * 0.6, 1))) : 0;
  /* 远端：先用实测落差把网格拉回景区基准，再叠加目标海拔相对基准的增量，两端才接得上 */
  const shiftFar = hasHf ? rd(shiftHf + shiftDelta, 1) : rd(shiftFull + stShift, 1);

  const shiftOf = (dt) => (hfMap[dt] ? shiftDelta : shiftFar);
  const nz = (v, sh) => (v == null ? null : (sh ? rd(v + sh, 1) : v));

  const days = dates.map((dt) => {
    const a = qwMap[dt] || null, b = hfMap[dt] || null;
    const sh = shiftOf(dt);
    const row = {
      date: dt, qwMax: null, qwMin: null, hfMax: null, hfMin: null, uaMax: null, uaMin: null,
      max: null, min: null, diff: null, spread: null, nsrc: 0, text: '', icon: 'cloud',
    };
    if (a) { row.qwMax = nz(a.tempMax, sh); row.qwMin = nz(a.tempMin, sh); row.text = a.text; row.icon = a.icon; }
    if (b) {
      row.hfMax = nz(b.tempMax, sh); row.hfMin = nz(b.tempMin, sh);
      if (!a) { row.text = b.text; row.icon = b.icon; }
    }
    const u = uaMap[dt] || null;
    if (u) { row.uaMax = nz(u.tempMax, sh); row.uaMin = nz(u.tempMin, sh); }
    if (a && b) row.diff = rd(Math.abs(row.qwMax - row.hfMax), 1);

    /* 三源取中位数：两家里有一家偏离时，中位数会把离群值让出去；
       只有两家时就是平均，只有一家时直取——口径和原来一致，只是多了一个裁判 */
    const mx = [row.qwMax, row.hfMax, row.uaMax].filter((v) => v != null).sort((x, y) => x - y);
    const mn = [row.qwMin, row.hfMin, row.uaMin].filter((v) => v != null).sort((x, y) => x - y);
    const mid = (arr) => (!arr.length ? null : arr.length % 2 ? arr[(arr.length - 1) / 2] : rd((arr[arr.length / 2 - 1] + arr[arr.length / 2]) / 2, 1));
    row.max = mid(mx);
    row.min = mid(mn);
    row.nsrc = mx.length;
    if (mx.length >= 2) row.spread = rd(mx[mx.length - 1] - mx[0], 1);
    return row;
  });

  const out = {
    code: '200', range, got: days.length, days,
    mode: hasHf ? (farDates.length ? 'mixed' : 'delta') : 'full',
    elevBase: base || null,
    shift: {
      delta: shiftDelta, hfGrid: shiftHf, full: shiftFull,
      stBias: stShift, stBiasRaw: st ? st.bias : null, stBiasN: st ? st.n : 0,
    },
    cover: { qweather: qw ? qw.length : 0, huafeng: hf ? hf.length : 0, uapi: ua ? ua.length : 0 },
  };
  if (days.length) C.cacheWrite(ck, out, 1800);
  return out;
}

module.exports = {
  applyElevDelta, elevDelta, applyElev, curve, fused, compare, bundle, advice, alerts, extra, warning, hourly, chart };