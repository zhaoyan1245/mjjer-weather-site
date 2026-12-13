'use strict';
/* ================= 山川（景区）温度解算 =================
 * 为什么单独一个文件：
 * 平原站点的活儿只是「格点 → 站点」的微调，山区要处理七八百米到两千米的高差。
 * 原来这三条路径（华风点位差量 / Open-Meteo 按海拔重算 / 逐小时整体平移）散在
 * weather.js 里，用的还是全国统一 0.65℃/100m 的直减率——冬天山谷逆温时它系统性偏冷，
 * 夏天对流旺盛时又偏暖，这就是和中国天气网对不上的主要来源。
 *
 * 现在的四步：
 *   1) 锚点：华风景区点位实际观测（最可信，代表 baseElev 那个高度）
 *   2) 分层直减：按季节 × 海拔段积分，不再一个数字走天下
 *   3) 地形判别：跨度超过 500m 时，让豆包判断当前是逆温 / 焚风 / 正常，给 ±1.5℃ 的修正
 *   4) 物理截断：按海拔差给上限（0.95℃/100m），替代原来雷打不动的 ±8℃
 *
 * 中国天气网的景区页本质是「本地站 + 人工订正」，人工订正我们拿不到，
 * 只能把物理过程拆细，再用模型补那部分"这张山今天到底什么脾气"。
 * 拿不到任何一路数据时，退回旧算法，绝不让页面空掉。
 */

const fs = require('fs');
const path = require('path');
const C = require('./core');
const P = require('./providers');
const FM = require('./foot-mode');
const FS_ = require('./foot-station');

const { rd, num, int } = C;

/* ---------- 分层直减率（℃/m） ----------
 * 山地实测梯度一般在 0.40–0.70℃/100m 之间摆动：
 *   冬季低海拔常有逆温（谷底冷池、坡上反而暖），梯度低到 0.45 都常见；
 *   夏季对流活跃，梯度接近干绝热，0.62~0.66；
 *   高海拔段受自由大气控制，各季都更接近 0.62~0.66。
 * 这套表比全国统一 0.65 更贴近"本地订正过"的观感，也能解释冬季山谷为何没那么冷。 */
/* 海拔订正的总限幅（℃）。定义在这里而不是各模块各写一份：
   weather.js 与 scenic.js 都要用，以前 scenic.js 有一份、weather.js 忘了写，
   于是 weather.js:605 引用到未定义变量，景区 7 天图一取就和风 500。 */
const ELEV_CLAMP = 8;

const LAPSE = {
  winter: { low: 0.0048, mid: 0.0056, high: 0.0062 },   // 11–2 月
  spring: { low: 0.0058, mid: 0.0060, high: 0.0064 },   // 3–4 月
  summer: { low: 0.0062, mid: 0.0064, high: 0.0066 },   // 5–8 月
  autumn: { low: 0.0056, mid: 0.0058, high: 0.0062 },   // 9–10 月
};

function seasonOf(d) {
  const m = (d || new Date()).getMonth();   // 0–11
  if (m === 11 || m <= 1) return 'winter';
  if (m <= 3) return 'spring';
  if (m <= 7) return 'summer';
  return 'autumn';
}

/* 从低往高逐段积分，返回"目标海拔相对基准海拔的温差"（正数=更暖，负数=更冷）
   hour 可选：傍晚以后谷底辐射冷却比坡面快，低海拔段的有效梯度会明显变小（冷池），
   这时还按白天的 0.62℃/100m 去推，山头就会算得过冷——冬季清晨尤其明显。 */
function lapseDrop(baseElev, targetElev, date, hour) {
  const a = Math.min(num(baseElev), num(targetElev));
  const b = Math.max(num(baseElev), num(targetElev));
  if (!(b > a)) return 0;
  const t = LAPSE[seasonOf(date)];
  const h = hour == null ? new Date().getHours() : hour;
  const night = (h >= 20 || h < 8);
  /* 夜间：低海拔段 ×0.78（谷底冷池）；白天：×1.05（太阳加热坡面，垂直温差更陡） */
  const lowRate = t.low * (night ? 0.78 : 1.05);

  const seg = (lo, hi, rate) => {
    const s = Math.max(a, lo), e = Math.min(b, hi);
    return e > s ? (e - s) * rate : 0;
  };
  const drop = seg(0, 800, lowRate) + seg(800, 1500, t.mid) + seg(1500, 9999, t.high);
  /* 目标更高 → 更冷，所以差值是负的 */
  return targetElev > baseElev ? -rd(drop, 1) : rd(drop, 1);
}

/* 物理上限：再离谱的地形也不该超过 0.95℃/100m（极端焚风/逆温也到不了更陡） */
function clampByElev(diff, baseElev, targetElev) {
  const span = Math.abs(num(targetElev) - num(baseElev));
  const cap = Math.max(2, span * 0.0095 + 1);
  return Math.max(-cap, Math.min(cap, diff));
}

/* ================= 山头实测偏差（抗限流的关键） =================
 * 华风给的是山上点位实测，和风给的是 9km 网格（基本是山脚）。
 * 两者同时可用时把差值记下来——这就是「这座山比网格到底冷多少」的实测证据。
 * 一旦华风被限流，我们照样能拿这份历史偏差去校准网格，而不是直接退化成纯物理推算。
 * 存 /data/scenic-calib.json，按景区坐标 + 月份分开，滑动平均，保留 90 天。 */
const CALIB_FILE = path.join(C.CACHE_DIR, 'scenic-calib.json');

function calibAll() {
  try { return JSON.parse(fs.readFileSync(CALIB_FILE, 'utf8')) || {}; } catch (e) { return {}; }
}
function calibSave(o) {
  try {
    const tmp = CALIB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(o));
    fs.renameSync(tmp, CALIB_FILE);
  } catch (e) { /* 忽略 */ }
}
/* 键按 0.1°（约 11km）取，不按 0.01°。
 * 景区没有唯一坐标：中文搜索取的是精修表 spots 的平均点，拼音搜索取的是名录点，
 * 探针又用第三套，同一座黄山于是落成 30.13/30.14/30.15/30.17 四条样本，
 * bias 分别是 −4 / −2.7 / 0.5 / −4 —— 每条只有几十个样本，谁也长不大，
 * 而且用户换个入口进来就换一套校准值。粗化到 0.1° 后合并成一条。 */
function calibKey(pl, month) {
  return `${rd(pl.lat, 1)},${rd(pl.lon, 1)}|${month}`;
}

/* ============ 站点偏差账本（不带配额的那一路） ============
 * 上面 saveBias 吃的是「华风点位 − 和风网格」，两家缺一家就停更——华风 500 次/天
 * 一耗尽，山头档案立刻过期，7 天图只能退回纯 OM 推算，而 OM 的 9km 网格对孤峰保守，
 * 黄山这种山顶能偏 7~9℃。
 * 中国天气网的景区站不吃配额，可以持续提供「模式在这座山上系统性偏冷/偏热多少」。
 * 存的是 st.temp − cur，即站点海拔处的纯数据源偏差，不含地形订正（7 天图那边地形增量
 * 已由 shiftDelta / shiftFull 单独算过，这里再叠就会重复计高差）。
 * 与华风档案同库不同 key（st: 前缀），互不覆盖。 */
const ST_THROTTLE_MS = 10 * 60 * 1000;

/* 同上，0.1° 粒度。今天实测：同一座黄山从三个入口进来，记成了 9.8 / 2.6 两条，
 * 差 7℃ —— 不是站点变了，是入口坐标不同、模式基线不同。 */
function stBiasKey(pl) {
  return 'st:' + rd(pl.lat, 1) + ',' + rd(pl.lon, 1);
}

/* 记一笔「站点实测 − 模式值」。当天做累计平均，跨天与旧值 EM A 一下保留惯性；
   同一景区 10 分钟内只记一次，避免被高频刷新的请求喂成偏样本。 */
function saveStBias(pl, diff) {
  if (!pl || !isFinite(diff) || Math.abs(diff) > 20) return null;
  const now = Date.now();
  const today = new Date(now + 8 * 3600e3).toISOString().slice(0, 10);
  const db = calibAll();
  const k = stBiasKey(pl);
  const old = db[k];
  if (old && old.day === today && now - (old.at || 0) < ST_THROTTLE_MS) return old;
  let bias, n;
  if (old && old.day === today && isFinite(old.bias)) {
    n = (old.n || 0) + 1;
    bias = rd((old.bias * (old.n || 0) + diff) / n, 1);
  } else if (old && isFinite(old.bias)) {
    bias = rd(old.bias * 0.5 + diff * 0.5, 1);
    n = 1;
  } else {
    bias = rd(diff, 1);
    n = 1;
  }
  db[k] = { bias, n, day: today, at: now, elev: int(pl.elev) };
  calibSave(db);
  return db[k];
}

/* 读回来。超过 36 小时没更新就作废——站点断更时不能拿旧偏差硬套。 */
function loadStBias(pl) {
  if (!pl) return null;
  const o = calibAll()[stBiasKey(pl)];
  if (!o || !isFinite(o.bias)) return null;
  if (Date.now() - (o.at || 0) > 36 * 3600e3) return null;
  return o;
}

/* 记录「华风点位 − 和风网格」的实测落差（正数=山上比网格暖，负数=更冷） */
function saveBias(pl, qw, hf) {
  if (!pl || !qw || !hf || !qw.length || !hf.length) return null;
  const qm = {};
  for (const d of qw) qm[d.date] = d;
  let n = 0, sum = 0;
  for (const d of hf) {
    const a = qm[d.date];
    if (!a) continue;
    if (a.tempMax != null && d.tempMax != null) { sum += num(d.tempMax) - num(a.tempMax); n++; }
    if (a.tempMin != null && d.tempMin != null) { sum += num(d.tempMin) - num(a.tempMin); n++; }
  }
  if (n < 4) return null;
  const now = new Date().getMonth() + 1;
  const v = Math.max(-4, Math.min(4, rd(sum / n, 1)));
  const db = calibAll();
  const k = calibKey(pl, now);
  const old = db[k];
  const bias = old && isFinite(old.bias) ? rd(old.bias * 0.65 + v * 0.35, 1) : v;
  db[k] = { bias, n: (old ? old.n : 0) + n, at: Date.now(), elev: int(pl.elev), base: int(pl.baseElev || 0) };
  calibSave(db);
  return db[k];
}

/* 读某景区当年的实测落差；超过 90 天没更新就当没有 */
function loadBias(pl, month) {
  const db = calibAll();
  const m = month || (new Date().getMonth() + 1);
  const hit = db[calibKey(pl, m)] || db[calibKey(pl, m === 12 ? 1 : m + 1)] || db[calibKey(pl, m === 1 ? 12 : m - 1)];
  if (!hit || !isFinite(hit.bias)) return null;
  if (Date.now() - (hit.at || 0) > 90 * 86400000) return null;
  return hit;
}

/* ---------- 多源分歧时的数值复核（豆包） ----------
 * 只让模型在已有候选值之间挑，不允许它自己外推；
 * 结果再夹回 [min, max]，就算模型判错，页面数字也不会跑出数据范围。 */
const PICK_SYS = '你是山地气温校验助手。给你同一个山头位置的几个不同来源的温度估计，选一个最可信的融合值。'
  + '\n只输出 JSON：{"pick":数字,"why":"不超过16字"}'
  + '\n规则：1) 只能在这几个候选值的区间内取值，绝不允许超出最小值和最大值；'
  + '2) 优先相信标注为「实测偏差校准」和「按海拔重算」的来源；'
  + '3) 纯直减率推算在逆温天气里最容易偏，权重最低；'
  + '4) 拿不准就取中位数。';

async function aiPick(pl, cand) {
  if (!cand || cand.length < 2) return null;
  const vals = cand.map((c) => c.v);
  const lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
  if (hi - lo < 2.5) return null;
  if (!C.CFG.ark || !C.CFG.ark.enable) return null;

  const hour = new Date().getHours();
  const ck = `stpick2:${pl.loc}:${int(pl.elev)}:${C.ymd()}:${Math.floor(hour / 3)}:${rd(lo, 0)}_${rd(hi, 0)}`;
  const hit = C.cacheRead(ck);
  if (hit && hit.data) return hit.data;

  const usr = [
    `山：${pl.name || '未知'}　目标海拔 ${int(pl.elev)}m　基准 ${int(pl.baseElev || 0)}m`,
    `时刻 ${hour} 时　季节 ${seasonOf()}　当前天气 ${(pl._text || '未知')}`,
    ...cand.map((c) => `- ${c.name}：${c.v}℃`),
  ].join('\n');

  let out = null;
  try {
    const r = await P.arkChat(PICK_SYS, usr, 120, 0.1, true);
    if (r && r.text) {
      const j = JSON.parse(r.text);
      const p = Number(j.pick);
      if (isFinite(p)) {
        out = {
          v: rd(Math.max(lo, Math.min(hi, p)), 1),
          why: String(j.why || '').slice(0, 18),
        };
      }
    }
  } catch (e) { /* 模型不可用：退回加权平均 */ }

  if (out) C.cacheWrite(ck, out, 3600);
  return out;
}

/* ---------- 地形判别（豆包） ----------
 * 模型在这里不做数值外推，只做「今天这座山是逆温还是正常」的判别，返回一个有界的修正。
 * 这样即使模型判断错了，误差也被 ±1.5℃ 框死，不会把页面数字带飞。 */
const AI_SYS = '你是山地气象订正助手。给你一座山的温度换算背景，判断当前的垂直温度结构属于哪种，只输出 JSON。'
  + '\n输出格式：{"regime":"normal|inversion|foehn","adj":数字,"note":"不超过20字的中文说明"}'
  + '\n规则：'
  + '\n1) inversion 逆温：冬季晴朗少云的清晨/夜间，山谷冷池，实际山顶比按直减率算的更暖，adj 取 +0.3~+1.5；'
  + '\n2) foehn 焚风：背风坡、干燥、阵风大，下沉增温，adj 取 +0.5~+1.5；'
  + '\n3) normal 正常：其余情况 adj 取 -0.3~+0.3；'
  + '\n4) adj 是"实际温度减去直减率推算值"的修正量，单位 ℃，必须落在 -1.5 到 1.5；'
  + '\n5) 拿不准就用 normal、adj=0，不要凑数。';

async function aiRegime(pl, bd, drop) {
  const span = Math.abs(num(pl.elev) - num(pl.baseElev || 0));
  if (span < 500) return { regime: 'normal', adj: 0, note: '' };
  if (!C.CFG.ark || !C.CFG.ark.enable) return { regime: 'normal', adj: 0, note: '' };

  const now = bd && bd.now ? bd.now : {};
  const hour = new Date().getHours();
  /* 缓存 6 小时：同一个景区同一个天气形态没必要反复问模型 */
  const ck = `stregime:${pl.loc}:${int(pl.elev)}:${C.ymd()}:${Math.floor(hour / 6)}:${now.icon || ''}`;
  const hit = C.cacheRead(ck);
  if (hit && hit.data) return hit.data;

  const usr = [
    `山：${pl.name || '未知'}　山顶 ${int(pl.elev)}m　基准站 ${int(pl.baseElev || 0)}m`,
    `季节：${seasonOf()}（${new Date().getMonth() + 1} 月）　时刻：${hour} 时`,
    `当前天气：${now.text || '未知'}　湿度 ${now.humidity != null ? now.humidity : '?'}%　`
      + `风 ${now.windDir || ''}${now.windScale || '?'} 级`,
    `按分层直减率推算，山顶比基准站 ${drop}℃`,
  ].join('\n');

  let out = { regime: 'normal', adj: 0, note: '' };
  try {
    const r = await P.arkChat(AI_SYS, usr, 200, 0.1, true);
    if (r && r.text) {
      const j = JSON.parse(r.text);
      const adj = Number(j.adj);
      if (isFinite(adj)) {
        out = {
          regime: ['normal', 'inversion', 'foehn'].includes(j.regime) ? j.regime : 'normal',
          adj: Math.max(-1.5, Math.min(1.5, Math.round(adj * 10) / 10)),
          note: String(j.note || '').slice(0, 24),
        };
      }
    }
  } catch (e) { /* 模型不可用：退回纯物理，不报错 */ }

  C.cacheWrite(ck, out, 21600);
  return out;
}

/* ================= 以下为原有能力的搬迁 ================= */

/* 景区逐小时整体平移：拿按目标海拔重算的 OM 当基准，保留国内源的时间形态 */
/* 景点口径的逐小时平移量，分源返回：和风、华风各自对齐到「景点点位值」。
   锚点优先级：彩云逐小时（带 DEM 订正）> Mapbox / Open-Meteo 按海拔重算。
   为什么必须分源：华风在黄山的点位是「黄山区」城区站（2332458），给 10℃；和风网格 8℃；
   彩云山顶 5.2℃。两个源用同一个平移量，会把华风城区值抬到 16℃ 这种离谱数字。
   为什么锚点先取彩云：OM 9km 网格对孤峰系统性偏冷，黄山光明顶按 1860 m 重算只有 −0.2℃，
   而彩云给 5.1℃、山顶站实测 4.4℃——用 OM 当锚点会让整条曲线从 −0.2℃ 起步、和实况打架。 */
async function elevShiftPair(pl, qwList, hfList) {
  if (!pl || !pl.scenic || !(Number(pl.elev) > 0)) return { qw: 0, hf: 0, anchor: '' };
  const ck = `elevshift3:${rd(pl.lat, 3)},${rd(pl.lon, 3)},${int(pl.elev)}`;
  const hit = C.cacheRead(ck);
  if (hit && hit.data && typeof hit.data === 'object' && hit.data.anchor !== undefined) return hit.data;
  if (!qwList && !hfList) return { qw: 0, hf: 0, anchor: '' };

  let am = null, anchor = '', keyOf = null;
  if (C.srcOk('caiyun')) {
    const cy = await P.cyWeather(pl.lat, pl.lon, 7).catch(() => null);
    if (cy && Array.isArray(cy.hourly) && cy.hourly.length) {
      am = {};
      for (const h of cy.hourly) {
        if (!h || h.temp == null || !h.time) continue;
        /* 彩云 datetime 形如 2026-12-12T11:00+08:00，统一成 2026-12-12 11 */
        am[String(h.time).substr(0, 10) + ' ' + String(h.time).substr(11, 2)] = num(h.temp);
      }
      anchor = 'caiyun';
      keyOf = (k) => String(k).substr(0, 10) + ' ' + String(k).substr(11, 2);
    }
  }
  if (!am) {
    let a = null;
    try { a = await P.mbHourlyAtElev(pl.lat, pl.lon, pl.elev); } catch (e) { a = null; }
    if (!a) a = await omHourlyAtElev(pl.lat, pl.lon, pl.elev);
    am = a && a.map;
    anchor = 'om';
    /* OM 的键没有年份（MM-DDT HH），沿用原来的匹配口径 */
    keyOf = (k) => String(k).substr(5, 5) + 'T' + String(k).substr(11, 2);
  }
  if (!am) return { qw: 0, hf: 0, anchor: '' };

  const calc = (list) => {
    if (!list) return 0;
    let n = 0, sum = 0;
    for (const h of list) {
      if (!h || h.temp == null || !h.key) continue;
      const v = am[keyOf(h.key)];
      if (v == null || !isFinite(v)) continue;
      sum += v - h.temp; n++;
    }
    let sh = n >= 6 ? rd(sum / n, 1) : 0;
    if (Math.abs(sh) < 1.5) sh = 0;
    return sh;
  };
  const out = { qw: calc(qwList), hf: calc(hfList), anchor };
  C.cacheWrite(ck, out, 900);
  return out;
}

/* 旧接口：只要和风口径的位移（hourly() 的和风 24 小时曲线走这条） */
async function elevShift(pl, lists) {
  const p = await elevShiftPair(pl, lists ? lists[0] : null, lists ? lists[1] : null);
  return p.qw;
}

async function elevDayShift(pl, lists) {
  if (!pl || !pl.scenic || !(Number(pl.elev) > 0)) return 0;
  const ck = `elevshiftd:${rd(pl.lat, 3)},${rd(pl.lon, 3)},${int(pl.elev)}`;
  const hit = C.cacheRead(ck);
  if (hit && typeof hit.data === 'number') return hit.data;

  const a = await omAtElev(pl.lat, pl.lon, pl.elev);
  if (!a || !a.day.length) return 0;
  const map = {};
  for (const d of a.day) map[d.date] = d;

  let n = 0, sum = 0;
  for (const list of (lists || [])) {
    if (!list) continue;
    for (const d of list) {
      const m = map[d.date];
      if (!m || d.tempMax == null) continue;
      sum += m.tempMax - d.tempMax; n++;
      if (d.tempMin != null) { sum += m.tempMin - d.tempMin; n++; }
    }
  }
  let sh = n >= 6 ? rd(sum / n, 1) : 0;
  if (Math.abs(sh) < 1.5) sh = 0;
  C.cacheWrite(ck, sh, 1800);
  return sh;
}

/* OM 逐小时按指定海拔重算（elevation 参数） */
async function omHourlyAtElev(lat, lon, elev) {
  const ck = `omelevh:${rd(lat, 3)},${rd(lon, 3)},${int(elev)}`;
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;
  const u = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}`
    + `&elevation=${int(elev)}&hourly=temperature_2m`
    + '&timezone=Asia%2FShanghai&forecast_days=4';
  const j = await C.httpJson(u, C.CFG.timeout);
  if (!j || !j.hourly || !j.hourly.time) return null;
  const map = {};
  j.hourly.time.forEach((t, i) => {
    const v = j.hourly.temperature_2m[i];
    if (v != null) map[t.substr(5, 5) + 'T' + t.substr(11, 2)] = num(v);
  });
  const out = { map, gridElev: int(j.elevation) };
  C.cacheWrite(ck, out, 900);
  return out;
}

/* OM 实况 + 逐日按指定海拔重算 */
async function omAtElev(lat, lon, elev) {
  const ck = `omelev:${rd(lat, 3)},${rd(lon, 3)},${int(elev)}`;
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;
  const u = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}`
    + `&elevation=${int(elev)}`
    + '&current=temperature_2m,apparent_temperature,relative_humidity_2m'
    + '&daily=temperature_2m_max,temperature_2m_min'
    + '&timezone=Asia%2FShanghai&forecast_days=7';
  const j = await C.httpJson(u, C.CFG.timeout);
  if (!j || !j.current || j.current.temperature_2m == null) return null;
  const day = (j.daily && Array.isArray(j.daily.time)) ? j.daily.time.map((d, k) => ({
    date: d,
    tempMax: num(j.daily.temperature_2m_max[k]),
    tempMin: num(j.daily.temperature_2m_min[k]),
  })) : [];
  const out = {
    temp: num(j.current.temperature_2m),
    feelsLike: num(j.current.apparent_temperature),
    hum: j.current.relative_humidity_2m != null ? int(j.current.relative_humidity_2m) : null,
    day,
    gridElev: int(j.elevation),
  };
  C.cacheWrite(ck, out, 900);
  return out;
}

/* 差量：按分层直减率算「目标海拔 − 基准海拔」的温度差（同步，供图表复用） */
function elevDelta(target, base, date) {
  return lapseDrop(base, target, date || new Date());
}

/* ---------- 彩云温度：以「低地基线 + 直减」为物理锚，不再把它当山顶值 ----------
 * 12-13 12:29 的现场：彩云在玉京峰坐标（1817m）返回 13.8℃，而玉山县城实测 12℃——
 * 山顶比县城还暖 1.8℃。原实现把 13.8 当成山顶值再往 397m 推，报出 21.7℃，
 * 山脚比县城高 10℃，用户一眼就看穿。
 * 彩云的格点并不保证落在峰顶上，有时是谷地值、有时接近山顶（黄山那次 5.1 与山顶站 4.4 很贴）。
 * 所以这里不再猜它是哪一层，直接用 OM 在 200 m 的模型值 + 分层直减算出目标海拔的物理值：
 *   · 彩云与物理值相差 ≤1℃ —— 说明它这次确实在目标高度附近，采信（保留分钟级实时性）；
 *   · 相差更大 —— 判定格点不在目标海拔，用物理值。
 * 三清山 1817m 由此得 4.4℃、397m 得 12.7℃（县城 12℃），全域自洽。
 */
async function caiyunTarget(pl, target, cur) {
  const BASE_E = 200;
  const low = await omAtElev(pl.lat, pl.lon, BASE_E).catch(() => null);
  const lowT = low && isFinite(num(low.temp)) ? num(low.temp) : null;
  if (lowT == null) return null;
  const phys = lowT + elevDelta(target, BASE_E);
  const useCy = isFinite(cur) && Math.abs(cur - phys) <= 1;
  return { T: useCy ? cur : phys, phys: rd(phys, 1), lowT: rd(lowT, 1), baseE: BASE_E, useCy };
}

/* 应用一个温度差（℃），同步改实况与逐日 */
function applyDelta(bd, k, target, base, meta) {
  if (!bd || !bd.now) return false;
  const m = meta || {};
  if (bd.now.temp != null) {
    if (bd.now.srcTemp == null) bd.now.srcTemp = bd.now.temp;
    bd.now.temp = rd(num(bd.now.temp) + k, 1);
    if (bd.now.feelsLike != null) bd.now.feelsLike = rd(num(bd.now.feelsLike) + k, 1);
    try { bd.now.dew = C.dew(bd.now.temp, bd.now.humidity); } catch (e) { /* 忽略 */ }
  }
  bd.now.elevAdj = int(target);
  bd.now.elevBase = int(base);
  bd.now.elevMode = m.regime && m.regime !== 'normal' ? m.regime : 'delta';
  bd.now.elevNote = m.note || '';
  if (Array.isArray(bd.daily)) {
    bd.daily = bd.daily.map((d) => Object.assign({}, d, {
      tempMax: rd(num(d.tempMax) + k, 1),
      tempMin: rd(num(d.tempMin) + k, 1),
    }));
  }
  return true;
}

/* 把 OM 按海拔重算的结果回填进 bd（物理上限截断） */
function applyElev(bd, om, elev, base) {
  if (!bd || !bd.now || !om) return false;
  let omv = om;
  const srcT = num(bd.now.temp);
  if (isFinite(srcT) && isFinite(num(om.temp))) {
    const cap = Math.max(2, Math.abs(num(elev) - num(base || 0)) * 0.0095 + 1);
    const diff = num(om.temp) - srcT;
    if (Math.abs(diff) > cap) {
      const fix = srcT + (diff > 0 ? cap : -cap);
      omv = Object.assign({}, om, {
        temp: fix,
        feelsLike: isFinite(num(om.feelsLike)) ? rd(num(om.feelsLike) - (num(om.temp) - fix), 1) : om.feelsLike,
      });
    }
  }
  if (bd.now.temp != null) {
    bd.now.srcTemp = bd.now.temp;
    bd.now.srcHum = bd.now.humidity;
  }
  bd.now.temp = omv.temp;
  if (isFinite(omv.feelsLike)) bd.now.feelsLike = rd(omv.feelsLike, 1);
  if (omv.hum != null) bd.now.humidity = omv.hum;
  try { bd.now.dew = C.dew(omv.temp, omv.hum != null ? omv.hum : bd.now.humidity); } catch (e) { /* 忽略 */ }
  bd.now.elevAdj = int(elev);
  bd.now.elevGrid = omv.gridElev;
  if (Array.isArray(bd.daily) && omv.day && omv.day.length) {
    bd.daily = bd.daily.map((d) => {
      const m = omv.day.find((x) => x.date === d.date);
      return m ? Object.assign({}, d, { tempMax: m.tempMax, tempMin: m.tempMin }) : d;
    });
  }
  return true;
}

/* ================= 统一入口：多源融合 ================= */
/* 画风变了：以前是「二选一」（华风点位 or OM 重算），
   现在是「把能拿到的几路都摆出来，按可信度加权，分歧大时让模型在区间内挑」。
   这样华风被限流也不会一夜之间从"实测校准"掉回"纯物理猜"。
   路线 A（华风可用）：点位本身就是山上实测，只补高度增量，权重最高、逻辑最简。
   路线 B（华风缺失）：分层直减 / OM 按海拔重算 / 历史实测偏差校准 三路融合。 */
async function apply(pl, bd, source) {
  if (!pl || !pl.scenic || !(num(pl.elev) > 0) || !bd || !bd.now) return bd;

  const target = num(pl.elev);
  const cur = num(bd.now.temp);
  if (!isFinite(cur)) return bd;

  const om = await omAtElev(pl.lat, pl.lon, target).catch(() => null);

  /* ---------- 两条路线的「基准站海拔」不是一回事 ----------
   * 路线 A（华风）：给的是景区山上点位，基准就该是山上——用点位海拔，退而用景区代表海拔。
   * 路线 B（和风城市网格）：网格值是山下城区站，基准必须是山脚——用显式传入的
   *   baseElev → OM 网格海拔 → 200m 经验值，绝不能拿景区代表海拔（那是山顶）。
   * 旧代码两条路共用 baseElev，还把景区表的山顶海拔当基准，1860m 的黄山于是算出
   *   「落差 0」→ 不订正 → 报出山脚 4℃，而且失败完全静默。 */
  const tableE = num(pl.tableElev) > 0 ? num(pl.tableElev) : 0;

  /* ---------- 路线 0：中国天气网景区站实测（最准，且不带配额） ----------
   * 景区专用代码给的就是山顶站观测：黄山风景区(光明顶) 101221008 气压 815hPa≈1800m，
   * 用户拿它跟中国天气网对照，这就是同一份数据。有它就不必再推算，
   * 只按「站点海拔 → 目标海拔」补一小段直减（站点本来就在山顶时这段接近 0）。 */
  let cnSt = null;      /* 山顶站实况，山脚档的判定还要用它，所以提到块外 */
  if (pl.cn) {
    const st = await P.cnSk(pl.cn).catch(() => null);
    cnSt = st;
    /* 站点必须在山上才算「景区山顶站」，判据是气压反算的海拔与目标海拔相差 600m 以内。
       以前 stElev 拿不到就默认等于 target，于是给九华山配了池州城区站（1024hPa≈海平面）时，
       城区 3.8℃ 被原样当成 1342m 山顶温度，比实际高 5℃ 以上。 */
    /* 判据分两级：
       a) 站点海拔与目标差 ≤600m —— 就是山顶站，直接采信；
       b) 站点在山上但仍低于目标（最多 900m）—— 当「基准站」用，按干绝热/湿绝热梯度推到目标。
          九华山 101221704「九华山」气压 947hPa≈567m，是九华街（化城寺 604m）的实况站，
          以前因为 567 与 1342 差 775m 被一刀切丢掉，只能退回用池州城区站插值 1200m，
          反而是全场最不准的一档。有半山实况时用它做锚点，比城市站可靠得多。 */
    const stElevRaw = st ? num(st.elev) : NaN;
    const usable = isFinite(stElevRaw) && stElevRaw > 300
      && stElevRaw <= target + 200 && stElevRaw >= target - 900;
    if (st && isFinite(num(st.temp)) && usable) {
      const stElev = stElevRaw;
      /* 彩云在场时口径以彩云为准：彩云是目标坐标的 DEM 订正值，曲线与 24 小时条都直接采信它。
         站点实测只作对照挂进 cand——否则同一次访问会出现「主卡 3.7 / 曲线 4.3 / 逐小时 5.0」
         三个数（实测 12-12 11:10 黄山光明顶），用户看到的是同一页面自相矛盾。
         这不是否定中国天气网：它仍是 cand 里可对照的那一份，note 里也写明。 */
      if (source === 'caiyun') {
        const gapCn = rd(cur - st.temp, 1);
        bd.now.elevFuse = {
          mode: 'caiyun',
          cand: [{ k: 'cy', v: rd(cur, 1) }, { k: 'cn', v: rd(st.temp, 1) }],
          spread: Math.abs(gapCn),
          pick: rd(cur, 1), why: '', bias: null, biasN: 0,
          cnTemp: rd(st.temp, 1), cnElev: stElev, cnCity: st.city || '', cnTime: st.time || '',
          cnStale: !!st.stale,
        };
        /* 彩云只认坐标、不认 elev：切到山脚/山腰档时它仍是山顶点位的温度，
           必须按分层直减率往下推，否则点「金沙 395」看到的还是山顶 6.1℃。 */
        const ct0 = await caiyunTarget(pl, target, cur);
        if (ct0) {
          if (!ct0.useCy) bd.now.elevFuse.pick = ct0.phys;
          return applyDelta(bd, ct0.T - cur, target, ct0.baseE, {
            regime: ct0.useCy ? 'caiyun' : 'caiyun-lapse',
            note: (ct0.useCy
              ? `彩云 ${rd(cur, 1)}℃ 与低地基线推算 ${ct0.phys}℃ 一致（基线 ${ct0.lowT}℃，${ct0.baseE} m），采信`
              : `彩云 ${rd(cur, 1)}℃ 不在 ${Math.round(target)} m 的高度上，改用低地基线 ${ct0.lowT}℃（${ct0.baseE} m）+ 分层直减 = ${ct0.phys}℃`)
              + `；对照中国天气网${st.city || '景区站'} ${rd(st.temp, 1)}℃（站点 ${Math.round(stElev)} m）`,
          });
        }
        return applyDelta(bd, 0, target, target, {
          regime: 'caiyun',
          note: `彩云天气已按地形订正到 ${Math.round(target)} m，直接采信`
            + `；对照中国天气网${st.city || '景区站'} ${rd(st.temp, 1)}℃（站点 ${Math.round(stElev)} m）`,
        });
      }
      const peakMode = Math.abs(stElev - target) <= 600;
      /* 死区原来 150m：黄山山顶站 1760m，山腰档 1690m 只差 70m 就被判成 0，
         于是「山顶 1.6℃ / 山腰 1.6℃」点了没反应，看着像按钮坏了。
         70m 的物理差约 0.35℃，该算就得算；30m 以内仍留死区，避免站点抖动来回跳。 */
      const adj = Math.abs(stElev - target) >= 30 ? elevDelta(target, stElev) : 0;
      /* 修正量 = 数据源偏差（站点实测 − 模式值）+ 地形订正 adj。
         clampByElev 是按「地形温差」设计的，cap 随站点与目标的落差走（span×0.0095+1，下限 2）。
         以前把整段塞进去：站点越接近目标、越该直接采信，span 越小、被削得越狠。
         黄山站 1760 m → 目标 1860 m，span=100 → cap=max(2,1.95)=2℃，
         9.1℃ 的实测偏差被砍成 2℃，页面写着「山顶站直接采信」，实际比光明顶低 7℃。
         现在只在偏差明显离谱（>20℃，跨 900 m 地形最多约 8℃ 加常态分歧 3~5℃）时
         才回退到地形限幅兜底，正常情况照实采信。 */
      const kRaw = st.temp + adj - cur;
      const k = Math.abs(kRaw) > 20 ? clampByElev(kRaw, stElev, target) : kRaw;
      /* 顺手记一笔数据源偏差，供 7 天图在华风缺席时校准整条曲线 */
      try { saveStBias(pl, st.temp - cur); } catch (e) { /* 忽略 */ }
      bd.now.elevFuse = {
        mode: 'cn', stTemp: st.temp, stElev, stCity: st.city, stTime: st.time,
        cand: [{ k: 'cn', v: rd(st.temp, 1) }], spread: 0, pick: rd(st.temp + adj, 1),
        why: '', bias: null, biasN: 0, stale: !!st.stale,
      };
      const staleObs = st.ageH != null && st.ageH > 3;
      return applyDelta(bd, k, target, stElev, {
        regime: 'cn',
        note: `中国天气网${st.city || '景区站'}实测（站点 ${stElev} m）`
          /* 死区降到 30m 后，差 70m 也会有订正，再说「直接采信」就不实了 */
          + (Math.abs(adj) < 0.05 ? '，山顶站直接采信' : `，站点 ${Math.round(stElev)} m 按海拔推到 ${target} m`)
          + (staleObs ? `（观测 ${st.time}，可能已断更）` : ''),
      });
    }
  }

  /* ---------- 路线 0.4：山脚实测站（山脚档首选）----------
   * 山脚旁边就有气象站的话，它测的就是山脚，比「顺推」「格点」都准。
   * 梯度不用气候表，用当天两站实测现算：
   *   梯度 = (山脚站温度 − 山顶站温度) / (山顶站海拔 − 山脚站海拔)
   * 这样阴天、逆温、谷底冷池都在里面。实例：屯溪 6.6@140 − 光明顶 1.9@1760
   *   → 0.29℃/100m → 汤口 400m = 5.85℃，而 LAPSE 表给 5.35℃、山顶顺推给 8.4℃。
   * 只在「目标海拔贴着山脚」时启用（±120m），山腰档继续走 0.5 的判定。 */
  if (pl.foot && num(pl.foot.elev) > 0 && Math.abs(target - num(pl.foot.elev)) <= 120) {
    const fcfg = FS_.get(pl.scenicName || pl.name || '');
    if (fcfg && fcfg.cn) {
      const fs2 = await P.cnSk(fcfg.cn).catch(() => null);
      /* 站址海拔用配置的真实地面高程：气压反算对城区站不准（屯溪反算 35m，实际 140m） */
      const fe = num(fcfg.elev) > 0 ? num(fcfg.elev) : (fs2 ? num(fs2.elev) : NaN);
      if (fs2 && isFinite(num(fs2.temp)) && isFinite(fe) && fe > -100) {
        /* 有山顶站就拿两站实测算当天梯度，否则退回季节表 */
        let g = null, src = 'lapse';
        const se = cnSt ? num(cnSt.elev) : NaN;
        if (cnSt && isFinite(num(cnSt.temp)) && isFinite(se) && (se - fe) >= 300) {
          const raw = (num(fs2.temp) - num(cnSt.temp)) / (se - fe);   /* ℃/m */
          /* 逆温时 raw 可能为负（山上反而暖），允许，但限在合理区间；
             超出说明有站点毛刺，别让它主导 */
          if (raw > -0.004 && raw < 0.0095) { g = raw; src = 'pair'; }
        }
        if (g == null) g = (LAPSE[seasonOf(new Date())].mid || 0.0056);
        const tTarget = num(fs2.temp) - g * (target - fe);
        /* 目标海拔与站址几乎重合时直接采信实测：0 高差会被 clampByElev 的
           ±(span*0.0095+1) 限到 2℃，等于「标了实测、值没改」（衡山 100m 踩到过：
           站点 7.6℃、彩云 12.5℃，clamp 只让降到 10.5）。差 8℃ 以上视为站点毛刺，仍走限幅。 */
        const gapRaw = num(fs2.temp) - cur;
        const k = Math.abs(target - fe) <= 30 && Math.abs(gapRaw) <= 8
          ? gapRaw
          : clampByElev(tTarget - cur, fe, target);
        /* 彩云同点位值挂进 cand 做对照：山脚以站点实测为准，但用户有权知道
           另一家给了多少。衡山现场两者差 4.9℃（站点 7.6 / 彩云 12.5），
           只显示一个数字会让人以为天下无异议。 */
        const cyV = source === 'caiyun' && cur != null && isFinite(cur) ? rd(cur, 1) : null;
        const gapCy = cyV == null ? 0 : rd(Math.abs(cyV - tTarget), 1);
        bd.now.elevFuse = {
          mode: 'cn-foot', footStation: fcfg.name || fs2.city || '山脚站',
          stTemp: num(fs2.temp), stElev: fe, stTime: fs2.time,
          grad: +(g * 100).toFixed(2), gradSrc: src,
          cand: cyV == null
            ? [{ k: 'cn-foot', v: rd(tTarget, 1) }]
            : [{ k: 'cn-foot', v: rd(tTarget, 1) }, { k: 'cy', v: cyV }],
          spread: gapCy, pick: rd(tTarget, 1),
          why: '', bias: null, biasN: 0, stale: !!fs2.stale,
          cyGap: cyV == null ? null : gapCy,
        };
        return applyDelta(bd, k, target, fe, {
          regime: 'cn-foot',
          note: `中国天气网${fcfg.name || fs2.city}站实测 ${rd(num(fs2.temp), 1)}℃（${Math.round(fe)} m）`
            + (src === 'pair'
              /* 只有真的用了两站差值才敢说「实时」；否则是季节表，措辞必须区分 */
              ? `，按山顶站与山脚站实测算的梯度 ${(g * 100).toFixed(2)}℃/100m 推到 ${Math.round(target)} m`
              : `，按季节梯度 ${(g * 100).toFixed(2)}℃/100m 推到 ${Math.round(target)} m（山顶站缺测，无法算当天梯度）`)
            + (cyV == null ? '' : `；彩云同点位 ${cyV}℃（差 ${gapCy}℃，以站点实测为准）`),
        });
      }
    }
  }

  /* ---------- 路线 0.5：山顶站在，但目标远低于它（山脚 / 山腰）----------
   * 8 个带中国天气网站号的景区，山顶档是实测，山脚档必然推算。推两条路：
   *   从山顶站往下递减（station）——混合层下对，夜里忽略谷底冷池，常偏暖 3~6℃；
   *   直接取山脚格点（grid）——冷池、逆温、山谷雾都能吃到，白天则可能偏冷。
   * 哪条对取决于这座山的地形，逐山配置在 data/foot-mode.json，判定逻辑见 foot-mode.js。 */
  if (cnSt && isFinite(num(cnSt.temp)) && num(cnSt.elev) > 300 && num(cnSt.elev) - target >= 600) {
    const stElev = num(cnSt.elev);
    let b0 = num(pl.baseElev) > 0 ? num(pl.baseElev) : 0;
    if (!b0) {
      const ge = om && num(om.gridElev);
      b0 = ge > 0 ? Math.min(ge, 500) : 200;
    }
    const d = FM.decide(pl.name, num(cnSt.temp), stElev, cur, b0, elevDelta);
    if (d.mode === 'station') {
      const desc = elevDelta(target, stElev);
      const k = clampByElev(num(cnSt.temp) + desc - cur, stElev, target);
      bd.now.elevFuse = {
        mode: 'cn-descend', stTemp: num(cnSt.temp), stElev, stCity: cnSt.city, stTime: cnSt.time,
        footMode: 'station', footWhy: d.why, inv: d.inv,
        cand: [{ k: 'cn', v: rd(num(cnSt.temp), 1) }], spread: 0,
        pick: rd(num(cnSt.temp) + desc, 1), why: '', bias: null, biasN: 0, stale: !!cnSt.stale,
      };
      return applyDelta(bd, k, target, stElev, {
        regime: 'cn-descend',
        note: `中国天气网${cnSt.city || '景区站'}实测 ${stElev} m，按海拔下推到 ${target} m（${d.why}）`,
      });
    }
    /* grid：继续走路线 B 取山脚格点，只把判定结果挂上去，便于后台看为什么这么选 */
    bd._footNote = d;
  }

  /* ---------- 路线 C：彩云天气（点位值已含地形订正）----------
   * 彩云的格点是用 DEM 订正过的「该坐标温度」，不是山脚值。实测 12-12 10:00 黄山光明顶
   * （118.171,30.129，1860 m）：彩云 5.1℃ / 中国天气网山顶站 4.4℃ / 和风城市网格 8.0℃ /
   * OM 按 1860 m 重算 −0.2℃。若沿用路线 B 的「网格值 + 直减」，会把 5.1℃ 再减 8℃ 报成
   * −0.2℃，比不订正还糟（旧实现实测就是这个结果）。
   * 所以彩云直接采信，只把 OM 目标海拔重算的值挂进 elevFuse 供后台对照：两者分歧大也以
   * 彩云为准——OM 9km 网格对孤峰系统性偏冷，这一点路线 B 的注释里已经确认过。 */
  if (source === 'caiyun') {
    /* 彩云只认坐标、不认 elev：同一个点切到「金沙 395m」时它仍返回山顶点位的温度。
       景区整体页（pl.spot 为空）切档与代表海拔差得远时，必须自己按直减率往下推，
       否则点山脚看到的是山顶的 6.1℃；子景点页坐标本身就是那个高度，保持采信。 */
    const ct = await caiyunTarget(pl, target, cur);
    if (ct) {
      bd.now.elevFuse = {
        mode: ct.useCy ? 'caiyun' : 'caiyun-lapse',
        cand: [{ k: 'cy', v: rd(cur, 1) }, { k: 'phys', v: ct.phys }],
        spread: rd(Math.abs(cur - ct.phys), 1),
        pick: rd(ct.T, 1), why: '', bias: null, biasN: 0,
      };
      return applyDelta(bd, ct.T - cur, target, ct.baseE, {
        regime: ct.useCy ? 'caiyun' : 'caiyun-lapse',
        note: ct.useCy
          ? `彩云 ${rd(cur, 1)}℃ 与低地基线推算 ${ct.phys}℃ 一致，采信`
          : `彩云 ${rd(cur, 1)}℃ 不在 ${Math.round(target)} m 的高度上，改用低地基线 ${ct.lowT}℃（${ct.baseE} m）+ 分层直减 = ${ct.phys}℃`,
      });
    }
    const omV = om && isFinite(num(om.temp)) ? num(om.temp) : null;
    const gap = omV == null ? null : rd(cur - omV, 1);
    bd.now.elevFuse = {
      mode: 'caiyun',
      cand: omV == null ? [] : [{ k: 'cy', v: rd(cur, 1) }, { k: 'om', v: rd(omV, 1) }],
      spread: gap == null ? 0 : Math.abs(gap),
      pick: rd(cur, 1), why: '', bias: null, biasN: 0, omGap: gap,
    };
    return applyDelta(bd, 0, target, target, {
      regime: 'caiyun',
      note: `彩云天气已按地形订正到 ${Math.round(target)} m，直接采信`
        + (gap != null && Math.abs(gap) >= 3
          ? `；模式按海拔重算为 ${rd(omV, 1)}℃（差 ${Math.abs(gap)}℃，孤峰偏冷不采信）`
          : ''),
    });
  }

  /* ---------- 路线 A：华风景区点位（山上站）---------- */
  const baseA = num(pl.baseElev) > 0 ? num(pl.baseElev) : (num(pl.hfElev) > 0 ? num(pl.hfElev) : tableE);
  if (source === 'huafeng' && baseA > 0 && Math.abs(target - baseA) >= 40) {
    const base = baseA;
    const drop = elevDelta(target, base);
    const ai = await aiRegime(pl, bd, drop);
    const k = clampByElev(drop + ai.adj, base, target);
    bd.now.elevFuse = { mode: 'station', drop, ai: ai.adj };
    return applyDelta(bd, k, target, base, ai);
  }

  /* ---------- 路线 B：多源融合 ---------- */
  /* 路线 B 的基准：山脚站海拔 */
  let base = num(pl.baseElev) > 0 ? num(pl.baseElev) : 0;
  let baseGuess = false;
  if (!base) {
    const ge = om && num(om.gridElev);
    /* OM 网格海拔对孤峰可能接近山顶，夹在 500m 以内更像城区站的位置 */
    base = ge > 0 ? Math.min(ge, 500) : 200;
    baseGuess = true;
  }
  const month = new Date().getMonth() + 1;
  const bias = loadBias(pl, month);
  const drop = base > 0 ? elevDelta(target, base) : 0;

  pl._text = (bd.now && bd.now.text) || '';
  const cand = [];
  /* 1) 纯物理：网格值 + 分层直减率（逆温天最容易偏，权重最低） */
  if (base > 0) cand.push({ k: 'lapse', name: '分层直减', v: rd(cur + drop, 1) });
  /* 2) OM 按目标海拔重算（模型自带地形，但 9km 网格对孤峰仍偏保守） */
  if (om && isFinite(num(om.temp))) cand.push({ k: 'om', name: '按海拔重算', v: rd(num(om.temp), 1) });
  /* 3) 历史实测偏差：华风在的时候攒下来的「这座山的脾气」 */
  if (bias && bias.n >= 4) cand.push({ k: 'calib', name: '实测偏差校准', v: rd(cur + drop + bias.bias, 1) });

  if (!cand.length) return bd;

  /* 权重：有实测偏差就让它主导；OM 网格海拔与目标差太多时降权 */
  const W = (bias && bias.n >= 4)
    ? { calib: 0.50, om: 0.35, lapse: 0.15 }
    : { om: 0.70, lapse: 0.30 };
  if (om && om.gridElev && Math.abs(num(om.gridElev) - target) > 400) W.om = (W.om || 0) * 0.75;

  let sw = 0, sum = 0;
  for (const c of cand) {
    const w = W[c.k] || 0;
    sw += w; sum += c.v * w;
  }
  let T = sw > 0 ? sum / sw : cand[0].v;
  let why = '';
  let picked = null;

  /* 分歧过大（>=2.5℃）说明几路说法打架，让模型在候选区间里挑一次 */
  const vals = cand.map((c) => c.v);
  const spread = rd(Math.max.apply(null, vals) - Math.min.apply(null, vals), 1);
  if (spread >= 2.5) {
    picked = await aiPick(pl, cand);
    if (picked && isFinite(picked.v)) { T = picked.v; why = picked.why; }
  }

  const k = clampByElev(T - cur, base, target);
  bd.now.elevFuse = {
    mode: picked ? 'ai' : ((bias && bias.n >= 4) ? 'calib' : 'om'),
    cand: cand.map((c) => ({ k: c.k, v: c.v })),
    spread, pick: T, why,
    bias: bias ? bias.bias : null, biasN: bias ? bias.n : 0,
  };
  if (bd._footNote) {
    bd.now.elevFuse.footMode = bd._footNote.mode;
    bd.now.elevFuse.footWhy = bd._footNote.why;
    bd.now.elevFuse.inv = bd._footNote.inv;
    delete bd._footNote;
  }

  const note = picked && picked.why
    ? picked.why
    : ((bias && bias.n >= 4) ? '实测偏差校准'
      : (baseGuess ? `推算：按海拔重算（基准 ${Math.round(base)} m 为估算）` : '推算：按海拔重算'));
  const regime = picked ? 'fuse-ai' : 'fuse';
  return applyDelta(bd, k, target, base, { regime, note });
}

module.exports = {
  apply, lapseDrop, lapseRateTable: LAPSE, seasonOf, clampByElev, elevDelta, ELEV_CLAMP,
  applyElev, applyDelta, elevShift, elevShiftPair, elevDayShift, omAtElev, omHourlyAtElev, aiRegime,
  saveBias, loadBias, saveStBias, loadStBias, aiPick, calibAll,
};