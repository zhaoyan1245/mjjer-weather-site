'use strict';
/* RainViewer 瓦片反代。
 *
 * 为什么要代理：tilecache.rainviewer.com / api.rainviewer.com 是同一台 Hetzner
 * （德国）单点，没有国内 CDN。国内电信直连要先穿国际出口再握手，实测 TLS 一次
 * 400ms~2.2s，晚高峰丢包更严重，前端看到的就是「瓦片一块块慢慢补齐、偶尔缺口」。
 * 香港 VPS 到这台源站只要 ~480ms，且长连接可复用；用户到香港这一跳短得多。
 *
 * 缓存是有意为之：RainViewer 官方文档明确建议「cache responses on your side」，
 * 瓦片 URL 里的 path 是带时间戳的不可变路径，缓存天然安全。
 */

const https = require('https');
const fs = require('fs');
const path = require('path');
const C = require('./core');

const UP_TILE = 'https://tilecache.rainviewer.com';
const UP_FRAMES = 'https://api.rainviewer.com/public/weather-maps.json';
const DIR = path.join(C.CACHE_DIR, 'radar');
const MAX_BYTES = 400 * 1024 * 1024;   // 缓存上限，超了按 mtime 淘汰
const MAX_AGE = 6 * 3600 * 1000;       // 6 小时后不再保留（帧本身 10 分钟就过期）

try { fs.mkdirSync(DIR, { recursive: true }); } catch (e) { /* 建不出来就退化成纯转发 */ }

/* 复用 TLS：到源站握手一次 400ms+，每片都重建连接等于把延迟翻倍 */
const agent = new https.Agent({ keepAlive: true, maxSockets: 24, keepAliveMsecs: 30000 });

function upGet(url, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { agent, headers: { 'User-Agent': 'mjjer-weather/2.0 (+https://weather.mjjer.cn)' } }, (r) => {
      if (r.statusCode !== 200) {
        r.resume();
        const e = new Error('upstream ' + r.statusCode);
        e.status = r.statusCode;
        return reject(e);
      }
      const chunks = [];
      r.on('data', (d) => chunks.push(d));
      r.on('end', () => resolve({ buf: Buffer.concat(chunks), type: r.headers['content-type'] }));
      r.on('error', reject);
    });
    req.setTimeout(timeout, () => req.destroy(new Error('upstream timeout')));
    req.on('error', reject);
  });
}

/* 路径白名单：只允许 /v2/radar/<hash>/... 这种形状，别让它变成任意 URL 的跳板 */
const TILE_RE = /^\/v2\/radar\/([0-9a-z]{6,24})\/(256|512)\/(\d{1,2})\/(\d{1,3})\/(\d{1,3})\/(\d{1,2})\/(\d_\d)\.png$/;

let prunedAt = 0;
function prune() {
  const now = Date.now();
  if (now - prunedAt < 10 * 60 * 1000) return;
  prunedAt = now;
  let files = [];
  try {
    for (const d of fs.readdirSync(DIR)) {
      const dp = path.join(DIR, d);
      let st;
      try { st = fs.statSync(dp); } catch (e) { continue; }
      if (st.isDirectory()) {
        let subs = [];
        try { subs = fs.readdirSync(dp); } catch (e) { subs = []; }
        for (const f of subs) {
          const fp = path.join(dp, f);
          try { const s2 = fs.statSync(fp); files.push({ fp, mtime: s2.mtimeMs, size: s2.size }); } catch (e) { /* 忽略 */ }
        }
      }
    }
  } catch (e) { return; }

  let total = 0;
  for (const f of files) total += f.size;
  const dead = files.filter((f) => now - f.mtime > MAX_AGE);
  let freed = 0;
  for (const f of dead) { try { fs.unlinkSync(f.fp); freed += f.size; } catch (e) { /* 忽略 */ } }
  total -= freed;
  if (total <= MAX_BYTES) return;
  /* 还大就按最久没用过的先删 */
  files.sort((a, b) => a.mtime - b.mtime);
  for (const f of files) {
    if (total <= MAX_BYTES) break;
    try { fs.unlinkSync(f.fp); total -= f.size; } catch (e) { /* 忽略 */ }
  }
}

function tileFile(m, body) {
  const hash = m[1];
  const name = body.replace(/\//g, '_');
  return path.join(DIR, hash, name);
}

function sendTile(res, buf) {
  res.writeHead(200, {
    'Content-Type': 'image/png',
    'Content-Length': buf.length,
    /* 帧路径不可变，直接让浏览器缓存 2 天（与源站一致），二次播放不再走网络 */
    'Cache-Control': 'public, max-age=172800, immutable',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(buf);
}

/* /rt/v2/radar/<hash>/256/z/x/y/2/1_1.png */
function handleTile(req, res, pathname) {
  const body = pathname.replace(/^\/rt/, '');
  const m = TILE_RE.exec(body);
  if (!m) { res.writeHead(400); return res.end('bad tile path'); }

  const file = tileFile(m, body);
  touchHot(body);

  /* 命中本地缓存直接回，连源站都不碰 */
  return fs.readFile(file, (e, buf) => {
    if (!e && buf && buf.length) {
      try { fs.utimes(file, new Date(), new Date()); } catch (e2) { /* 忽略 */ }
      sendTile(res, buf);
      enqueueWarm(body);
      return;
    }
    upGet(UP_TILE + body).then(({ buf: b }) => {
      sendTile(res, b);
      enqueueWarm(body);
      if (b.length < 200 * 1024) {          // 异常大的不落盘，防止把盘塞满
        fs.mkdir(path.dirname(file), { recursive: true }, () => {
          fs.writeFile(file, b, () => { prune(); });
        });
      }
    }).catch((err) => {
      const code = err && err.status === 404 ? 404 : 502;
      res.writeHead(code, { 'Cache-Control': 'no-store' });
      res.end('');
    });
  });
}

/* 同位置跨帧预热。
 * 播放时同一块屏幕上的 8 个瓦片坐标，会在 13 个帧路径之间轮一遍，
 * 也就是同一个 z/x/y 要换 13 个 path。第一帧冷启动必须等源站，
 * 但那只说明「这块屏幕这个位置」我们已经在拉数据了 —— 顺手把其余 12 帧
 * 一起抓下来放进缓存，后面 12 帧就不用再等国际链路。
 * 代价是首帧多下约 12 片，但那是播放本来就要下的量，只是提前了。
 */
const warmQ = []
let warmBusy = 0
const warmSeen = new Map()      // "hash/z/x/y" -> ts，避免重复排队
const WARM_CONC = 6

function hashOf(body) {
  const m = /^\/v2\/radar\/([0-9a-z]{6,24})\//.exec(body)
  return m ? m[1] : ''
}

function enqueueWarm(body) {
  const hash = hashOf(body)
  const list = (framesCache.body && framesCache.list) || []
  if (!hash || list.length < 2) return;
  const rest = body.replace('v2/radar/' + hash, '');       // 用于给别的 hash 复用
  /* 从「当前帧的下一帧」开始排，正好对上播放顺序 —— 播放器要的那几帧先到 */
  const at = list.indexOf(hash)
  const order = at < 0 ? list.slice() : list.slice(at + 1).concat(list.slice(0, at))
  for (const p of order) {
    if (p === hash) continue
    const b = '/v2/radar/' + p + rest
    const k = b
    if (warmSeen.has(k)) continue
    warmSeen.set(k, Date.now())
    warmQ.push(b)
  }
  if (warmSeen.size > 6000) warmSeen.clear()
  /* 队列封顶：多标签同时开图时别把内存和出口带宽顶爆 */
  if (warmQ.length > 400) warmQ.length = 400
  pumpWarm()
}

function pumpWarm() {
  while (warmBusy < WARM_CONC && warmQ.length) {
    const body = warmQ.shift()
    const f = tileFile({ 1: hashOf(body) }, body)
    warmBusy++
    fs.readFile(f, (e, buf) => {
      if (!e && buf && buf.length) { warmBusy--; return pumpWarm() }
      upGet(UP_TILE + body, 8000).then(({ buf: b }) => {
        if (b.length < 200 * 1024) {
          fs.mkdir(path.dirname(f), { recursive: true }, () => fs.writeFile(f, b, () => {}))
        }
      }).catch(() => {}).then(() => { warmBusy--; pumpWarm() })
    })
  }
}

/* 帧索引：60 秒内存缓存，避免每个访客都去打一次德国 */
let framesCache = { at: 0, body: '', type: 'application/json', list: [] };

function loadFrames(force) {
  const now = Date.now();
  if (!force && framesCache.body && now - framesCache.at < 60 * 1000) return Promise.resolve(framesCache);
  return upGet(UP_FRAMES, 6000).then(({ buf }) => {
    const body = buf.toString('utf8');
    const j = JSON.parse(body);          // 坏 json 直接抛，交给调用方兜底
    const list = (((j.radar || {}).past) || []).slice(-13)
      .map((f) => String(f.path || '').split('/').pop()).filter(Boolean);
    framesCache = { at: now, body, type: 'application/json', list };
    return framesCache;
  });
}

function handleFrames(req, res) {
  const now = Date.now();
  if (framesCache.body && now - framesCache.at < 60 * 1000) {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=60',
    });
    return res.end(framesCache.body);
  }
  loadFrames(false).then(() => {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=60',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(framesCache.body);
  }).catch(() => {
    /* 源站挂了但有旧数据就先给旧的，比让前端直接报错强 */
    if (framesCache.body) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(framesCache.body);
    }
    res.writeHead(502, { 'Cache-Control': 'no-store' });
    res.end('{"error":"rainviewer unavailable"}');
  });
}

function handle(req, res, pathname) {
  if (pathname === '/rt/frames.json') return handleFrames(req, res);
  return handleTile(req, res, pathname);
}


/* ---------------- 帧切换预热 ----------------
 * 现状：缓存只在「有人请求过」时才长出来。RainViewer 每 10 分钟换一次 path/hash，
 * 新 hash 对应 0 片瓦片，于是每个新帧的第一次开图都要去德国拿 1.19s 的东西，
 * 播放起来就是「一片片补、偶尔缺口」。跨帧预热（enqueueWarm）解决的是「同一屏
 * 幕的 13 帧」，解决不了「换帧之后没人开过图」。
 *
 * 这里补最后一环：每 10 分钟拿最新 hash，把「上次被点过的坐标」+「全国 z4/z5 基线」
 * 提前灌进缓存。坐标表落盘，重启不丢。
 * 成本：约 40~220 片/轮，单张 ~13KB，按 6 小时保留算稳态在 100MB 上下，上限 400MB 内。
 */
const HOT_FILE = path.join(C.CACHE_DIR, 'radar-hot.json');
const WARM_FILE = path.join(C.CACHE_DIR, 'radar-warm.json');
const HOT_MAX = 400;          // 坐标表最多留 400 个（多出来的丢最久没用的）
const WARM_CAP = 220;         // 单轮预热片数上限
const WARM_BUDGET = 340 * 1024 * 1024;   // 缓存超过这个就不预热了，别和真实流量抢盘
const WARM_POOL = 4;

const hot = new Map();        // rest -> 最后被点时间
(function loadHot() {
  try {
    const j = JSON.parse(fs.readFileSync(HOT_FILE, 'utf8'));
    for (const [k, v] of Object.entries(j.coords || {})) {
      if (typeof k === 'string' && k.startsWith('/')) hot.set(k, Number(v) || 0);
    }
  } catch (e) { /* 没有就算了 */ }
})();

let hotTouched = 0;
function touchHot(body) {
  /* 只记「去掉 hash 之后」的部分：换帧后同一块屏幕的坐标不变，正好能复用 */
  const rest = body.replace(/^\/v2\/radar\/[0-9a-z]{6,24}/, '');
  hot.set(rest, Date.now());
  hotTouched = Date.now();
  if (hot.size > HOT_MAX) {
    const arr = [...hot.entries()].sort((a, b) => a[1] - b[1]);
    for (let i = 0; i < arr.length - HOT_MAX; i++) hot.delete(arr[i][0]);
  }
}

function saveHot() {
  try {
    const coords = {};
    for (const [k, v] of hot) coords[k] = v;
    const tmp = HOT_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ at: Date.now(), coords }));
    fs.renameSync(tmp, HOT_FILE);
  } catch (e) { /* 写不了就算了 */ }
}

let lastWarmHash = '';
try { lastWarmHash = (JSON.parse(fs.readFileSync(WARM_FILE, 'utf8')) || {}).hash || ''; } catch (e) { /* 忽略 */ }

function dirBytes() {
  let n = 0;
  try {
    for (const d of fs.readdirSync(DIR)) {
      const dp = path.join(DIR, d);
      let names = [];
      try { names = fs.readdirSync(dp); } catch (e) { continue; }
      for (const f of names) {
        try { n += fs.statSync(path.join(dp, f)).size; } catch (e) { /* 忽略 */ }
      }
    }
  } catch (e) { /* 忽略 */ }
  return n;
}

/* 全国基线：z4 12 片 + z5 30 片，覆盖 lat 15~54 / lon 72~136，冷启动第一屏就在这里面 */
function baseRests() {
  const out = [];
  /* 想连 z6 一起灌（全国 120 片，约 1.6MB/轮）就把 RADAR_WARM_ZOOMS 设成 4,5,6 */
  const zs = String(process.env.RADAR_WARM_ZOOMS || '4,5')
    .split(',').map((x) => parseInt(x, 10)).filter((z) => z >= 3 && z <= 8).slice(0, 4);
  if (!zs.length) return out;
  for (const z of zs) {
    const n = Math.pow(2, z);
    const tx = (lon) => Math.floor((lon + 180) / 360 * n);
    const ty = (lat) => {
      const r = lat * Math.PI / 180;
      return Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n);
    };
    const x0 = tx(72), x1 = tx(136), y0 = ty(54), y1 = ty(15);
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) out.push(`/256/${z}/${x}/${y}/2/1_1.png`);
  }
  return out;
}

function warmOne(hash, rest) {
  const body = '/v2/radar/' + hash + rest;
  const f = path.join(DIR, hash, body.replace(/\//g, '_'));
  return fs.promises.stat(f).then(
    (st) => (st.size > 0 ? 'hit' : 'skip'),
    () => upGet(UP_TILE + body, 8000).then(({ buf }) => {
      if (buf.length >= 200 * 1024) return 'big';
      return fs.promises.mkdir(path.dirname(f), { recursive: true })
        .then(() => fs.promises.writeFile(f, buf))
        .then(() => 'got');
    }).catch(() => 'err'),
  );
}

/* 每 10 分钟一轮：hash 没变就什么都不做 */
async function prewarm(opts = {}) {
  await loadFrames(true).catch(() => null);
  const list = (framesCache.list || []);
  const hash = list[list.length - 1] || '';
  if (!hash) return { skip: 'no-frames' };
  if (!opts.force && hash === lastWarmHash) return { skip: 'same-hash', hash };

  const used = dirBytes();
  if (used > WARM_BUDGET) return { skip: 'cache-full', hash, mb: Math.round(used / 1048576) };

  /* 先排热点坐标（真实被看过的），再补基线；两处重复的只下一次 */
  const targets = [];
  const seen = new Set();
  const hotList = [...hot.entries()].sort((a, b) => b[1] - a[1]);
  for (const [rest] of hotList) {
    if (targets.length >= WARM_CAP) break;
    if (seen.has(rest)) continue;
    seen.add(rest); targets.push(rest);
  }
  for (const rest of baseRests()) {
    if (seen.has(rest)) continue;
    seen.add(rest); targets.push(rest);
  }

  const stat = { hit: 0, got: 0, err: 0, big: 0 };
  let idx = 0;
  const worker = async () => {
    while (idx < targets.length) {
      const rest = targets[idx++];
      const r = await warmOne(hash, rest);
      if (r === 'got') stat.got++; else if (r === 'hit') stat.hit++; else if (r === 'big') stat.big++; else stat.err++;
    }
  };
  await Promise.all(Array.from({ length: WARM_POOL }, worker));

  lastWarmHash = hash;
  try {
    fs.writeFileSync(WARM_FILE, JSON.stringify({ at: Date.now(), hash }));
  } catch (e) { /* 忽略 */ }
  saveHot();
  return { hash, tiles: targets.length, ...stat, mb: Math.round(dirBytes() / 1048576) };
}

/* 供健康检查/调试看缓存现状 */
function stats() {
  const list = framesCache.list || [];
  const hash = list[list.length - 1] || '';
  let files = 0, inLatest = 0;
  try {
    files = fs.readdirSync(DIR).reduce((n, d) => {
      try { return n + fs.readdirSync(path.join(DIR, d)).length; } catch (e) { return n; }
    }, 0);
  } catch (e) { /* 忽略 */ }
  if (hash) { try { inLatest = fs.readdirSync(path.join(DIR, hash)).length; } catch (e) { inLatest = 0; } }
  return { files, latest: hash, inLatest, mb: Math.round(dirBytes() / 1048576), hot: hot.size, warmed: lastWarmHash };
}

module.exports = { handle, prewarm, stats };

