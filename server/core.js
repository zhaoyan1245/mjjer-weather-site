'use strict';
/* 基础设施：配置 / 缓存 / 上游状态 / HTTP 封装 / 通用小工具 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const U = require('./usage');

const ROOT = process.env.WX_DATA || path.join(__dirname, '.wxcache');

/* 华风平台的真值与本地保守阈值，只在这里定义一次：
   470 是「本地计数到这儿就停」，500 是「平台实际给的上限」，
   usage.js 的 15000/月 也是 500×30 折算出来的。 */
const HF_DAILY = 500;
const HF_SAFE = HF_DAILY - 30;

const CFG = {
  dataDir: ROOT,
  timeout: 2000,
  ark: {
    enable: !!(process.env.ARK_KEY || ''),
    host: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions',
    key: process.env.ARK_KEY || '',          // 火山方舟 API Key（缺省则关闭 AI 文案）
    model: 'doubao-seed-2-0-mini-260428',
    ttl: 1800,
  },
  qweather: {
    key: process.env.QW_KEY || '',           // 和风天气 API Key
    api: process.env.QW_HOST || 'devapi.qweather.com',
    geo: 'geoapi.qweather.com',
    ttl_now: 600,
    ttl_day: 3600,
  },
  huafeng: {
    key: process.env.HF_KEY || '',           // 华风爱科 API Key
    host: 'openapi.weathercn.com',
    ttl_now: 1800,
    /* 官方标准测试 Key 每日 500 次、5 QPS。
       实测平台侧一天能记到 1900+ 次（一次景区页刷新会打 7~12 次接口），
       所以本地预算压到 470：留 30 次余量给手动排查，别再像以前那样拍 350 把自己锁死。
       真实值以响应头 x-ratelimit-remaining-day 为准，quotaSync() 会实时校准。
       平台真值只在 HF_DAILY 定义一次，下面 quotaSync 也引用它——
       这两个数以前各写各的（470 与硬编码 500），改一个必忘另一个。 */
    quota_day: HF_SAFE,
  },
  /* 备选实况源（UAPI）：只在和风与华风都拿不到数时兜底，按城市名查询，
     字段只有 温度/天气/风/湿度，没有气压云量，因此只用于「别让页面空白」 */
  uapi: {
    key: process.env.UAPI_KEY || '',   /* 只在 .env 里配，仓库不留明文 */
    host: 'uapis.cn',
    ttl_now: 600,
  },
};

/* ---------- 目录 ---------- */
function dir(p) {
  try { fs.mkdirSync(p, { recursive: true }); } catch (e) {}
  return p;
}
const CACHE_DIR = dir(CFG.dataDir);
const GATE_DIR = dir(path.join(CACHE_DIR, 'gate'));

/* ---------- 小工具 ---------- */
const md5 = (s) => crypto.createHash('md5').update(String(s)).digest('hex');

/* PHP round(半值远离零) 对齐 */
function rd(v, n = 0) {
  if (!isFinite(v)) return 0;
  const k = Math.pow(10, n);
  const x = Math.abs(v) * k;
  const r = Math.floor(x + 0.5 + 1e-9) / k;
  return (v < 0 ? -r : r) * 1;
}
const num = (v, d = 0) => {
  const n = parseFloat(v);
  return isFinite(n) ? n : d;
};
const int = (v, d = 0) => {
  const n = parseInt(v, 10);
  return isFinite(n) ? n : d;
};

/* 东八区时间工具（不依赖容器时区） */
const CST_OFF = 8 * 3600 * 1000;
function cst(ts = Date.now()) {
  return new Date(ts + CST_OFF);
}
function pad2(n) { return n < 10 ? '0' + n : '' + n; }
function ymd(ts = Date.now(), sep = '-') {
  const d = cst(ts);
  return `${d.getUTCFullYear()}${sep}${pad2(d.getUTCMonth() + 1)}${sep}${pad2(d.getUTCDate())}`;
}
function hm(ts = Date.now()) {
  const d = cst(ts);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}
function hourOf(ts = Date.now()) { return cst(ts).getUTCHours(); }

/* ---------- 构建指纹：部署或数据一变，所有缓存自动失效 ----------
 *  指纹 = server 下所有 .js 的 size+mtime + scenic.db 的 size+mtime。
 *  不靠手写版本号，改代码、换库、甚至直接改库，都会让旧缓存认不出来。
 * -------------------------------------------------------------------- */
let _ver = null, _verAt = 0;
function buildVer() {
  const now = Date.now();
  if (_ver && now - _verAt < 30000) return _ver;
  const h = crypto.createHash('md5');
  let dirs = [];
  try { dirs = fs.readdirSync(__dirname).filter((f) => f.endsWith('.js')).sort(); } catch (e) { dirs = []; }
  for (const f of dirs) {
    try {
      const st = fs.statSync(path.join(__dirname, f));
      h.update(f + ':' + st.size + ':' + Math.floor(st.mtimeMs));
    } catch (e) {}
  }
  /* 注意：这里故意不掺 scenic.db 的指纹。
     scenic-import 每 30 分钟检查一次，库里有新增就会写盘，mtime 一变，
     如果算进构建指纹，全站天气缓存（和风逐小时、逐日、融合曲线）会跟着集体作废，
     一次景区补录就能把当天的和风额度打掉一大截。景区库自己的缓存失效由
     jobs/scenic-sync.js 单独负责：库变了才清搜索缓存，天气缓存不受影响。 */
  _ver = h.digest('hex').slice(0, 10);
  _verAt = now;
  return _ver;
}

/* ---------- 缓存：文件 kv（exp + data），写临时文件后 rename 保证原子 ---------- */
let HITS = 0, MISS = 0;
const cachePath = (key) => path.join(CACHE_DIR, md5(key) + '.json');

function cacheRead(key, allowStale = false) {
  try {
    const raw = fs.readFileSync(cachePath(key), 'utf8');
    const o = JSON.parse(raw);
    if (!o || typeof o !== 'object' || !('data' in o)) { MISS++; return null; }
    /* 版本不对 = 数据/代码换过了，旧条目当未命中 */
    if (o.v !== buildVer()) { MISS++; return null; }
    const fresh = (o.exp || 0) > Math.floor(Date.now() / 1000);
    if (!fresh && !allowStale) { MISS++; return null; }
    HITS++;
    return { data: o.data, fresh };
  } catch (e) { MISS++; return null; }
}

function cacheWrite(key, data, ttl) {
  const p = cachePath(key);
  const tmp = p + '.' + process.pid + '.tmp';
  const body = JSON.stringify({ exp: Math.floor(Date.now() / 1000) + ttl, v: buildVer(), data });
  try { fs.writeFileSync(tmp, body); fs.renameSync(tmp, p); } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) {}
  }
  /* 过期数据清理交给 jobs/cache-clean.js：它每 20 分钟跑一次、且已按 32 位 md5 名过滤。
     以前这里按 1/200 概率顺手全量扫一遍（readdirSync + 逐文件读 + JSON.parse），
     实测 4436 个文件 / 355ms 主线程同步阻塞，1 核容器上会被放大成请求超时。 */
}

/* ---------- 上游状态：熔断 + 华风每日配额 ---------- */
const STATE_FILE = path.join(CACHE_DIR, 'state.json');
let stateCache = null;
/* 读 state 时用 mtime 判断文件有没有被别的进程改过：
 * 以前纯内存缓存，运维脚本/另一个 node 进程（比如手动跑一次巡检）改了 state.json，
 * 主进程完全看不见，下次写回还会把别人的改动覆盖掉。 */
let stateMtime = 0;
function stateRead() {
  try {
    const mt = fs.statSync(STATE_FILE).mtimeMs;
    if (stateCache && mt === stateMtime) return stateCache;
    const j = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (!j || typeof j !== 'object') throw 0;
    j.src = j.src || {};
    j.quota = j.quota || { date: '', n: 0 };
    stateCache = j;
    stateMtime = mt;
  } catch (e) {
    if (!stateCache) stateCache = { src: {}, quota: { date: '', n: 0 } };
  }
  return stateCache;
}
function stateWrite(j) {
  stateCache = j;
  try {
    /* 原子写：先落 .tmp 再 rename。直接覆盖时如果进程在这中间被杀（OOM、docker restart），
       留下的半截 JSON 会被 stateRead 判为坏文件，当天的配额计数与熔断状态一起清零——
       华风本来就在超配额，这一丢就可能又多打几十次。 */
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(j));
    fs.renameSync(tmp, STATE_FILE);
    stateMtime = fs.statSync(STATE_FILE).mtimeMs;
  } catch (e) {}
}
const now = () => Math.floor(Date.now() / 1000);

/* 熔断：连续失败 3 次后开启，时长按失败次数指数退避（90s→180s→360s→600s 封顶）。
 * 另一个关键点是「半开探测」——原来的实现里熔断期内一次请求都不发，上游其实早就好了，
 * 站点却还要干等 10 分钟全黑（用户侧就是一直转圈 / ALL_FAIL）。
 * 现在熔断期每 60 秒放行一次真实请求做探测，一旦成功立刻清零恢复。 */
const BREAKER_BASE = 90, BREAKER_MAX = 600, PROBE_EVERY = 60;

/* ---------- 天气源总开关 ----------
 * 后台「数据源开关」写 data/src-switch.json，用来在某家到期/欠费/彻底不能用时
 * 直接把它从链路里摘掉，而不是等它一路 401/403 被熔断器慢慢摘。
 * 只存「关掉的」源（键 = 源名，值 = 关闭时间戳），文件里没有就是开着：
 * 默认全开、新增源不用回来改这个文件，也不会因为文件缺失/写坏把整站关黑。
 * srcOk() 第一道判断就是它，所有走 srcOk 的源函数都像「熔断中」一样被跳过，
 * 一次请求都不会发出去。 */
const SRC_FILE = path.join(CACHE_DIR, 'src-switch.json');
let swCache = null, swMtime = 0;
function srcOffMap() {
  try {
    const mt = fs.statSync(SRC_FILE).mtimeMs;
    if (swCache && mt === swMtime) return swCache;
    const j = JSON.parse(fs.readFileSync(SRC_FILE, 'utf8'));
    const off = (j && j.off && typeof j.off === 'object') ? j.off : {};
    /* 过滤掉值为 null/undefined 的脏键，避免 "源名": null 被当成关闭 */
    const clean = {};
    for (const k of Object.keys(off)) if (off[k] != null) clean[k] = off[k];
    swCache = clean;
    swMtime = mt;
  } catch (e) {
    if (!swCache) swCache = {};
  }
  return swCache;
}
function srcEnabled(name) {
  return srcOffMap()[name] == null;
}
function srcOffAt(name) {
  const v = srcOffMap()[name];
  return v == null ? 0 : int(v);
}
function setSrcSwitch(name, on) {
  const cur = Object.assign({}, srcOffMap());
  if (on) delete cur[name]; else cur[name] = now();
  try {
    const tmp = SRC_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ off: cur, updated: now() }, null, 2));
    fs.renameSync(tmp, SRC_FILE);
  } catch (e) { return { ok: false, msg: '写入失败：' + (e && e.message) }; }
  swCache = cur;
  try { swMtime = fs.statSync(SRC_FILE).mtimeMs; } catch (e) { swMtime = 0; }
  return { ok: true, off: !on };
}

/* 当日额度已经打完的源直接判不可用。以前没有这道闸，和风 402 之后每个访客
   还会再打一遍上游，既拿不到数据又拖慢响应，还要多花 200~400ms 等超时重试。 */
const QUOTA_GATED = { qweather: 1, huafeng: 1 };
function outOfQuota(name) {
  if (!QUOTA_GATED[name]) return false;
  /* 华风：平台响应头 rem 是唯一权威剩余，闸门只认它；本地自计数只在头部缺失时兜底。
     旧版拿 usage.json 的本地次数跟 500 比，本地把重试/并发各算一次，比平台实际计费多近一倍，
     平台还剩两百多次就被本地闸门误关一整天。 */
  if (name === 'huafeng') {
    const q = stateRead().quota || {};
    if (q.rem != null) return Number(q.rem) <= 0;
    return int(q.n) >= CFG.huafeng.quota_day;
  }
  try {
    const left = require('./usage').leftToday(name);
    return left !== null && left <= 0;
  } catch (e) { return false; }
}

function srcOk(name) {
  /* 后台关掉的源：直接判不可用，调用方会像遇到熔断一样退到下一个源，
     上游一次请求都不会发（这是「源到期即刻摘掉」的唯一入口，别在别处重复拦） */
  if (!srcEnabled(name)) return false;
  if (outOfQuota(name)) return false;
  const s = stateRead();
  if (!s.src[name]) s.src[name] = { fail: 0, until: 0, probe: 0 };
  const o = s.src[name];
  const t = now();
  if (!o.until || o.until < t) return true;
  if (t - (o.probe || 0) >= PROBE_EVERY) { o.probe = t; stateWrite(s); return true; }
  return false;
}
/* soft=true 表示「网络层没连上」（status=0），只计 0.34 分：
 * 出网抖动、DNS 抽风、连接池瞬时打满都会走到这里，以前一律记 1 分，
 * 三次抖动就熔断 90 秒，三个源一起抖就是整站 ALL_FAIL。
 * 阈值同时从 3 提到 6，真故障照样 30 秒内熔断，偶发抖动不会被放大。 */
function srcResult(name, ok, soft) {
  const s = stateRead();
  if (!s.src[name]) s.src[name] = { fail: 0, until: 0, probe: 0 };
  const o = s.src[name];
  if (ok) { o.fail = 0; o.until = 0; o.probe = 0; }
  else {
    o.fail = Math.round(((Number(o.fail) || 0) + (soft ? 0.34 : 1)) * 100) / 100;
    if (o.fail >= 6) {
      const ms = Math.min(BREAKER_MAX, BREAKER_BASE * Math.pow(2, o.fail - 6));
      o.until = now() + ms;
    }
  }
  stateWrite(s);
}
/* 给 admin/健康检查用：一眼看到各家现在是被熔断还是在正常出数 */
function srcState() {
  const s = stateRead();
  const t = now();
  const out = {};
  for (const k of Object.keys(s.src || {})) {
    const o = s.src[k] || {};
    out[k] = { fail: o.fail || 0, cooling: (o.until || 0) > t, left: Math.max(0, (o.until || 0) - t) };
  }
  return out;
}
/* 额度熔断的自愈窗口：判定「当日用尽」后，30 分钟放行一次真实探测。
 * 真实用尽时探测只会再拿一次 429（成本 1 次请求），
 * 误判时却能立刻恢复，不会再出现「一次 429 锁死一整天」。 */
const QUOTA_TTL = 1800;

function quotaOk() {
  const s = stateRead();
  if (s.quota.date !== ymd()) return true;
  /* 平台给了权威剩余：直接认 rem，不再用本地自计数猜 */
  if (s.quota.rem != null) return Number(s.quota.rem) > 0;
  /* 头部缺失时退回本地计数；明确 403 用尽才上锁，30 分钟后放行探测一次 */
  if (int(s.quota.n) < CFG.huafeng.quota_day) return true;
  const t = int(s.quota.exh || 0);
  /* 没有证据时间戳说明本地计数是老脏数据：只放行，不清零自计数，避免把当天额度凭空拉长 */
  if (!t) return true;
  return (now() - t) > QUOTA_TTL;
}
function quotaInc() {
  const s = stateRead();
  if (s.quota.date !== ymd()) s.quota = { date: ymd(), n: 1 };
  else s.quota.n = int(s.quota.n) + 1;
  stateWrite(s);
}
/* 只有拿到平台明确的「额度用尽」证据才允许调用。
 * why 记下判据来源，后台能直接看出是被谁锁的。 */
function quotaExhaust(why) {
  const s = stateRead();
  s.quota = { date: ymd(), n: CFG.huafeng.quota_day, exh: now(), why: String(why || '') };
  stateWrite(s);
}

/* 用响应头 x-ratelimit-remaining-day 校准本地计数：
 * 这是唯一可信的额度来源，本地不再靠「自己数了多少次」猜。 */
function quotaSync(remDay) {
  const rd = int(remDay);
  if (!(rd >= 0)) return;
  const s = stateRead();
  const used = Math.max(0, HF_DAILY - rd);
  if (s.quota.date !== ymd()) s.quota = { date: ymd(), n: used, rem: rd };
  else {
    s.quota.n = Math.max(int(s.quota.n), used);
    s.quota.rem = rd;
    if (rd > 0) delete s.quota.exh;
  }
  stateWrite(s);
}

/* ---------- 响应头健康度 ----------
 * quotaSync 的正确性完全押在平台返回 x-ratelimit-remaining-day 上。
 * 万一哪天他们改了网关或升了框架把这一头去掉，额度就会悄悄退回「本地估算」，
 * 功能不会崩，但精度退化且没人看得见。所以每次响应都记一笔「有没有这个头」，
 * 由 hf-probe 定时体检，连续缺失就发邮件，别等出事才发现。 */
function headerMark(has) {
  const s = stateRead();
  if (!s.hfHeader) s.hfHeader = { seen: 0, miss: 0, lastSeen: 0, lastMiss: 0, sample: '' };
  const h = s.hfHeader;
  if (has) { h.seen = int(h.seen) + 1; h.lastSeen = now(); }
  else { h.miss = int(h.miss) + 1; h.lastMiss = now(); }
  stateWrite(s);
}
function headerState() {
  const s = stateRead();
  return s.hfHeader || { seen: 0, miss: 0, lastSeen: 0, lastMiss: 0, sample: '' };
}

/* 跨模块共享的串行锁：华风全站只允许一条请求在飞，
 * search.js 的直连、providers.js 的队列都用这把锁，否则并发突刺必撞 5 QPS */
const _locks = {};
function serialize(name, fn) {
  const prev = _locks[name] || Promise.resolve();
  const p = prev.then(fn, fn);
  _locks[name] = p.then(() => {}, () => {});
  return p;
}

/* ---------- HTTP ---------- */
/* 出口总闸：后台关掉的源，连「解析站号 / 定位 key」这类附属请求也一律不发。
   只拦业务层的 srcOk 是不够的——nmcNow 是先按名字解析站点（要打好几次列表接口）、
   再检查额度的，光在业务层拦，解析那几次照样跑出去。
   所以闸门放在 HTTP 出口，按域名归类认源，关了就是零请求。 */
function srcBlocked(url) {
  const name = U.srcOf(url);
  return !!name && !srcEnabled(name);
}

async function httpJson(url, timeoutMs = 2000, headers = null) {
  if (srcBlocked(url)) return null;
  U.bump(url);                       /* 用量记账就埋在这一层：所有上游请求都从这里出去 */
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), Math.max(300, timeoutMs));
  try {
    const r = await fetch(url, {
      signal: ctl.signal,
      headers: Object.assign({ 'accept-encoding': 'gzip, deflate, br', 'user-agent': 'Mozilla/5.0' }, headers || {}),
      redirect: 'follow',
    });
    if (!r.ok) return null;
    const txt = await r.text();
    try { return JSON.parse(txt); } catch (e) { return null; }
  } catch (e) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

/* 带 HTTP 状态码的 JSON 抓取：上游限流（429）与真不可用（5xx/超时）必须能区分，
   否则一次 QPS 突刺会被误当成「当日额度耗尽」，整天把源摘掉。 */
async function httpJsonRaw(url, timeoutMs = 2000, headers = null) {
  /* 关掉的源连状态码都没有：调用方拿到 status=0 会当「没连上」处理，正好退到下一个源 */
  if (srcBlocked(url)) return { status: 0, body: null, err: 'src-off' };
  U.bump(url);
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), Math.max(300, timeoutMs));
  try {
    const r = await fetch(url, {
      signal: ctl.signal,
      headers: Object.assign({ 'accept-encoding': 'gzip, deflate, br', 'user-agent': 'Mozilla/5.0' }, headers || {}),
      redirect: 'follow',
    });
    const txt = await r.text().catch(() => '');
    let body = null;
    try { body = JSON.parse(txt); } catch (e) { body = txt ? txt.slice(0, 300) : null; }
    /* 华风/和风都会在响应头里报真实额度和限流窗口，抓下来才能不靠猜。
       x-ratelimit-remaining-day：今天还剩多少次；retry-after：秒级窗口还剩几秒 */
    const hd = r.headers;
    /* 头名做候选匹配：平台换网关时最常见的不是取消限流，
       而是把 x-ratelimit-remaining-day 改成 ratelimit-remaining-day 这种小改名。
       多认几个变体，改名也不至于立刻瞎掉。 */
    const pickH = (names) => {
      for (const n of names) { const v = hd.get(n); if (v != null) return v; }
      return null;
    };
    const h = {
      remDay: pickH(['x-ratelimit-remaining-day', 'ratelimit-remaining-day',
        'x-rate-limit-remaining-day', 'x-ratelimit-day-remaining']),
      limDay: pickH(['x-ratelimit-limit-day', 'ratelimit-limit-day', 'x-rate-limit-limit-day']),
      retryAfter: hd.get('retry-after'),
    };
    return { status: r.status, body, h };
  } catch (e) {
    return { status: 0, body: null, err: String((e && e.message) || e) };
  } finally {
    clearTimeout(t);
  }
}

/* 上游限流/异常留痕，后台直接展示，方便判断是「限频」还是「额度」 */
function noteLimit(name, info) {
  const s = stateRead();
  if (!s.limits) s.limits = {};
  s.limits[name] = Object.assign({ t: Math.floor(Date.now() / 1000) }, info || {});
  stateWrite(s);
}

/* 抓纯文本（中国天气网的 sk_2d 返回 `var dataSK={...}`，不是合法 JSON） */
async function httpText(url, timeoutMs = 4000, headers = null) {
  if (srcBlocked(url)) return null;
  U.bump(url);
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), Math.max(300, timeoutMs));
  try {
    const r = await fetch(url, {
      signal: ctl.signal,
      headers: Object.assign({ 'user-agent': 'Mozilla/5.0' }, headers || {}),
      redirect: 'follow',
    });
    if (!r.ok) return null;
    return await r.text();
  } catch (e) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

/* ---------- 图标：两家码表 → 内部枚举 ---------- */
function iconQw(code) {
  const c = int(code);
  if (c === 100) return 'sun';
  if (c === 150) return 'moon';
  if (c === 104 || c === 154) return 'cloud';
  if (c >= 101 && c <= 103) return 'suncloud';
  if (c >= 151 && c <= 153) return 'mooncloud';
  if (c >= 302 && c <= 304) return 'thunder';
  if (c >= 300 && c < 400) return 'rain';
  if (c >= 400 && c < 500) return 'snow';
  if (c >= 500 && c < 600) return 'fog';
  return 'cloud';
}
function iconHf(icon) {
  const i = int(icon);
  if ([1, 2, 30, 31].includes(i)) return 'sun';
  if (i === 33) return 'moon';
  if ([3, 4, 5].includes(i)) return 'suncloud';
  if (i === 34) return 'mooncloud';
  if ([6, 7, 8, 32].includes(i)) return 'cloud';
  if ([35, 36, 38].includes(i)) return 'mooncloud';
  if ([11, 37].includes(i)) return 'fog';
  if ([15, 16, 17, 41, 42].includes(i)) return 'thunder';
  if ([12, 13, 14, 18, 26, 29, 39, 40].includes(i)) return 'rain';
  if ([19, 20, 21, 22, 23, 24, 25, 43, 44].includes(i)) return 'snow';
  return 'cloud';
}
/* Magnus 露点 */
function dew(t, rh) {
  if (!(rh > 0)) return null;
  const g = Math.log(rh / 100) + (17.62 * t) / (243.12 + t);
  return rd((243.12 * g) / (17.62 - g), 1);
}

module.exports = {
  buildVer,
  CFG, CACHE_DIR, GATE_DIR,
  dir, md5, rd, num, int,
  cst, ymd, hm, hourOf, pad2,
  cacheRead, cacheWrite,
  stateRead, stateWrite, srcOk, srcResult, srcState, outOfQuota,
  srcEnabled, srcOffAt, setSrcSwitch,
  quotaOk, quotaInc, quotaExhaust, quotaSync, serialize, headerMark, headerState,
  httpJson, httpJsonRaw, httpText, noteLimit, iconQw, iconHf, dew,
  getStats: () => ({ hit: HITS, miss: MISS }),
};