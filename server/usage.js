'use strict';
/* API 用量记账 + 配额配置 + 告警阈值（后台看板与邮件告警共用）
   - 只在 core 的 HTTP 出口埋一个点，按域名归类，不漏也不会重复计
   - 数据落 data/usage.json：{ month, days: { 'YYYY-MM-DD': { src: n } }, totals: { src: n }, last: { src: ts } }
   - 配额/邮箱落 data/api-quota.json，后台可改，代码里只留默认值
*/
const fs = require('fs');
const path = require('path');

const ROOT = process.env.WX_DATA || path.join(__dirname, '.wxcache');

/* 数据源域名的归类表：命中谁算谁，顺序有意义（先匹配更具体的） */
const RULES = [
  { src: 'qweather', re: /qweather\.com/i },
  { src: 'huafeng', re: /weathercn\.com/i },
  { src: 'uapi', re: /uapis\.cn/i },
  { src: 'caiyun', re: /caiyunapp\.com/i },
  { src: 'openmeteo', re: /open-meteo\.com/i },
  { src: 'opentopo', re: /opentopodata\.org/i },
  { src: 'owm', re: /openweathermap\.org/i },
  { src: 'mapbox', re: /api\.mapbox\.com|mapbox\.com\/styles/i },
  { src: 'tianditu', re: /tianditu\.gov\.cn/i },
  { src: 'rainviewer', re: /rainviewer\.com/i },
  { src: 'ark', re: /ark\.cn-beijing\.volces\.com/i },
  { src: 'ipgeo', re: /ip-api\.com|ipinfo\.io|ipwho\.is/i },
  { src: 'osm', re: /nominatim\.openstreetmap\.org|overpass-api/i },
  { src: 'cnweather', re: /weather\.com\.cn|weathercn\.com/i },
  { src: 'nmc', re: /nmc\.cn/i },
  { src: 'hko', re: /weather\.gov\.hk/i },
];

/* 默认配额：没有官方「查余额」接口的源，只能拿本地调用次数跟这个上限比，标成「估算」 */
const DEFAULTS = {
  qweather: { label: '和风天气', monthly: 300000, precise: false, note: '官方无查额接口。实测 2026-12-10 一天 4484 次、零 429，「1000 次/天」的旧估计明显偏低，改按 1 万次/天（月 30 万）估；真到顶会和风 429，由熔断接手' },
  huafeng: { label: '华风爱科', monthly: 15000, precise: false, note: '测试 Key 500 次/天，月约 1.5 万，按本地调用计' },
  uapi: { label: 'UApiPro', monthly: 3500, precise: true, note: '积分制，余额由响应头直读，看板直接展示平台剩余积分，不按本地月额度折算占比' },
  caiyun: { label: '彩云天气', monthly: 20000, precise: false, note: '个人开发包总量 2 万次（含免费额度），不是每月重置；官方无查余接口，这里按本地调用次数估，跨月累计会低估，实际以彩云控制台为准' },
  openmeteo: { label: 'Open-Meteo', monthly: 300000, precise: false, note: '免费非商用额度按「坐标数」算，约 1 万 locations/天（月 30 万）；本地按坐标数记账，不再按请求数' },
  opentopo: { label: 'OpenTopoData', monthly: 30000, precise: false, note: 'SRTM 30m 公开实例 1000 次/天、1 次/秒，每次最多 100 点' },
  owm: { label: 'OWM', monthly: 30000, precise: false, note: 'OpenWeatherMap 免费档 1000 次/天、60 次/分，按 3 万次/月估；只统计调用次数，超限由熔断接手' },
  mapbox: { label: 'Mapbox', monthly: 50000, precise: false, note: '免费 5 万次/月地图加载，按瓦片请求数估' },
  tianditu: { label: '天地图', monthly: 300000, precise: false, note: '个人开发者约 1 万次/天/服务（月按 30 万估），「今日」列就是当天瓦片数，过 1 万就该熔断了。瓦片由浏览器直连、不经过服务端，所以这个数是前端逐片上报累加的，跟天地图控制台基本一致但不会更准' },
  rainviewer: { label: 'RainViewer', monthly: 0, precise: false, note: '雷达瓦片由浏览器直连，服务端只统计代理请求' },
  ark: { label: '豆包大模型', monthly: 0, precise: false, note: '按 token 计费：输入 0.2 / 输出 2 元每百万（doubao-seed-2.0-mini ≤32k），钱数是按这两档折的估算，以方舟账单为准' },
  ipgeo: { label: 'IP 定位库', monthly: 0, precise: false, note: 'ip-api/ipinfo/ipwho 免费额度，分散三家用' },
  osm: { label: 'OSM 地理编码', monthly: 0, precise: false, note: '4A 坐标采集用，限速 1 req/s' },
  cnweather: { label: '中国天气网', monthly: 0, precise: false, note: '景区站巡检用，无公开配额' },
  nmc: { label: '中央气象台', monthly: 0, precise: false, note: '官网公开接口，无公开配额，仅城市级兜底' },
  hko: { label: '香港天文台', monthly: 0, precise: false, note: 'HKO 开放数据免 key，仅香港地区城市天气独立使用；无气压/风要素' },
};

/* 豆包按 token 计费，单价取火山方舟 doubao-seed-2.0-mini（输入 ≤32k 档），单位：元 / 百万 tokens。
   换模型时改这里，后台看的钱数跟着变。后台展示的是按这两档算的估算值，实际以方舟账单为准。 */
const ARK_PRICE = { model: 'doubao-seed-2.0-mini', in: 0.2, out: 2.0 };

const USAGE_FILE = path.join(ROOT, 'usage.json');
const CFG_FILE = path.join(ROOT, 'api-quota.json');

function ymd(ts) {
  const d = new Date((ts || Date.now()) + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}
function ym(ts) {
  return ymd(ts).slice(0, 7);
}

let db = null;
let dirty = false;
let timer = null;

function load() {
  if (db) return db;
  try {
    const o = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8'));
    if (o && o.month === ym()) { db = o; return db; }
  } catch (e) { /* 首次或换了月份 */ }
  db = { month: ym(), days: {}, totals: {}, last: {} };
  return db;
}

function save() {
  dirty = false;
  try {
    fs.writeFileSync(USAGE_FILE + '.tmp', JSON.stringify(db));
    fs.renameSync(USAGE_FILE + '.tmp', USAGE_FILE);
  } catch (e) { /* 忽略：记账失败不能影响业务 */ }
}

function later() {
  if (timer) return;
  timer = setTimeout(() => { timer = null; if (dirty) save(); }, 4000);
  if (timer.unref) timer.unref();
}

/* 归类：给一个 URL 返回源名，认不出来就返回 ''（不记账） */
function srcOf(url) {
  const u = String(url || '');
  for (const r of RULES) if (r.re.test(u)) return r.src;
  return '';
}

/* 记一次调用。命中归类才记；跨月自动翻篇 */
function bump(url, n) {
  const src = srcOf(url);
  if (!src) return;
  const d = load();
  if (d.month !== ym()) { db = { month: ym(), days: {}, totals: {}, last: {} }; }
  const day = ymd();
  if (!db.days[day]) db.days[day] = {};
  db.days[day][src] = (db.days[day][src] || 0) + (n || 1);
  db.totals[src] = (db.totals[src] || 0) + (n || 1);
  db.last[src] = Date.now();
  dirty = true;
  if (db.totals[src] % 25 === 0) save(); else later();
}

/* 豆包按 token 记账：次数仍进 days/totals（和其它源一致），tokens 另存 db.ai，
   因为别的源只有次数，混在一起会把结构搅乱。 */
function arkBump(pin, pout) {
  const pi = Math.max(0, Math.round(Number(pin) || 0));
  const po = Math.max(0, Math.round(Number(pout) || 0));
  const d = load();
  if (d.month !== ym()) db = { month: ym(), days: {}, totals: {}, last: {}, ai: {} };
  if (!db.ai) db.ai = {};
  const day = ymd();
  const a = db.ai[day] || (db.ai[day] = { c: 0, pi: 0, po: 0 });
  a.c += 1; a.pi += pi; a.po += po;
  if (!db.days[day]) db.days[day] = {};
  db.days[day].ark = (db.days[day].ark || 0) + 1;
  db.totals.ark = (db.totals.ark || 0) + 1;
  db.last.ark = Date.now();
  dirty = true;
  later();
}

/* 按 token 折钱（元）。输入、输出分开计价 */
function arkCost(pi, po) {
  return (pi * ARK_PRICE.in + po * ARK_PRICE.out) / 1e6;
}

/* UAPI 剩余积分是真实值：拿到响应头后写进来，看板优先用它 */
function setUapiQuota(left) {
  const n = Number(left) || 0;
  const o = cfg();
  if (!o.uapiLive) o.uapiLive = {};
  if (o.uapiLive.left === n && Date.now() - (o.uapiLive.t || 0) < 600000) return;   /* 没变就不写盘 */
  o.uapiLive.left = n;
  o.uapiLive.t = Date.now();
  saveCfg(o);
}

/* ---------- 配置 ---------- */
function cfg() {
  try {
    const o = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));
    return Object.assign({ sources: {}, email: '', threshold: 85, enabled: true, sent: {} }, o || {});
  } catch (e) {
    return {
      sources: {},
      email: '',   /* 开源版留空；部署后在后台「API 用量」里填自己的告警收件地址 */
      threshold: 85,
      enabled: true,
      sent: {},
    };
  }
}

function saveCfg(o) {
  try {
    fs.writeFileSync(CFG_FILE + '.tmp', JSON.stringify(o, null, 2));
    fs.renameSync(CFG_FILE + '.tmp', CFG_FILE);
  } catch (e) { /* 忽略 */ }
}

function sourceCfg(key) {
  const c = cfg();
  const d = DEFAULTS[key] || { label: key, monthly: 0, precise: false, note: '' };
  const o = (c.sources && c.sources[key]) || {};
  return {
    key,
    label: o.label || d.label,
    monthly: o.monthly != null ? Number(o.monthly) : d.monthly,
    precise: d.precise,
    note: o.note || d.note,
  };
}

/* ---------- 报告 ---------- */
function report() {
  const d = load();
  const c = cfg();
  const day = ymd();
  const today = d.days[day] || {};
  const keys = new Set([...Object.keys(DEFAULTS), ...Object.keys(d.totals || {}), ...Object.keys(today)]);
  const list = [...keys].map((k) => {
    const s = sourceCfg(k);
    let used = Number(d.totals[k]) || 0;
    let left = s.monthly > 0 ? Math.max(0, s.monthly - used) : null;
    let live = null;
    /* UApiPro 有平台真实余额（响应头 billing-quota）：直接展示，不拿本地月额度去折百分比 */
    if (k === 'uapi' && c.uapiLive && c.uapiLive.t && Date.now() - c.uapiLive.t < 7 * 86400000) {
      live = Number(c.uapiLive.left) || 0;
      left = live;
    }
    const pct = s.monthly > 0 && live == null ? Math.min(100, Math.round((used / s.monthly) * 100)) : null;
    return {
      key: k,
      label: s.label,
      today: Number(today[k]) || 0,
      month: used,
      quota: s.monthly,
      left,
      pct,
      live,
      precise: s.precise,
      note: s.note,
      last: d.last[k] || 0,
    };
  }).sort((a, b) => (b.month - a.month));

  /* AI 花费：今日与本月各一项，前端直接显示「今天花了多少钱」 */
  const ai = d.ai || {};
  const at = ai[day] || { c: 0, pi: 0, po: 0 };
  let mc = 0, mpi = 0, mpo = 0;
  for (const k of Object.keys(ai)) {
    if (k.slice(0, 7) !== d.month) continue;
    mc += ai[k].c || 0; mpi += ai[k].pi || 0; mpo += ai[k].po || 0;
  }
  const aiToday = { calls: at.c, tin: at.pi, tout: at.po, tokens: at.pi + at.po, cost: Math.round(arkCost(at.pi, at.po) * 1e5) / 1e5 };
  const aiMonth = { calls: mc, tin: mpi, tout: mpo, tokens: mpi + mpo, cost: Math.round(arkCost(mpi, mpo) * 1e4) / 1e4 };

  return {
    month: d.month,
    day,
    list,
    aiToday,
    aiMonth,
    arkPrice: ARK_PRICE,
    email: c.email || '',
    threshold: Number(c.threshold) || 85,
    enabled: c.enabled !== false,
    updated: Date.now(),
  };
}

/* 当日还剩多少次。返回 null 表示这个源不按次数计配额（比如 OSM、RainViewer）。
   给 core.srcOk 当闸门用：<=0 就当天别再打这个源，省得拿 402 当心跳。 */
function leftToday(key) {
  const c = sourceCfg(key);
  if (!c || !c.monthly) return null;
  const d = load();
  const used = (d.days && d.days[ymd()] && d.days[ymd()][key]) || 0;
  return Math.round(c.monthly / 30) - used;
}

/* 今日某源调用数。给天地图熔断用：瓦片由浏览器直连、前端逐片上报，
   这里只读不回写，避免为了一个数字把整份 report() 算一遍 */
function todayOf(key) {
  const d = load();
  const t = (d.days && d.days[ymd()]) || {};
  return Number(t[key]) || 0;
}

module.exports = { bump, arkBump, arkCost, srcOf, report, cfg, saveCfg, sourceCfg, setUapiQuota, leftToday, todayOf, DEFAULTS, ARK_PRICE, ymd, ym };