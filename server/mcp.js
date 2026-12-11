'use strict';
/* 华风天气 MCP（weatherwork-consumer-mcp）的容器内托管

   ── 为什么不再单开容器 ──
   官方 MCP 是 stdio 单进程协议，一份进程只能服务一个客户端，所以原来另起了一个
   python 容器 + 一层 HTTP 代理。但它本质只是 weathercn openAPI 的 19 个端点封装，
   和 providers.js 用的是同一套 apikey、同一份 500 次/天配额，却常驻 56MB 内存。
   现在改成随主镜像一起装（/opt/mcp-venv），由这里按需 spawn：空闲 10 分钟自退，
   平时零常驻；进程挂了下次调用再拉起，连续失败进熔断，不拿额度去喂重试。

   ── 缓存 ──
   MCP 与 REST 共用 500 次/天，命中缓存不消耗额度。缓存落盘到 /data/mcp-cache.json，
   容器重启后依然有效，这就是"第三方接口不稳时必须有本地兜底"的落地。

   ── 边界 ──
   子进程只监听 127.0.0.1，不出容器网络；外部要调只能走 /api?admin=mcpcall 的口令闸门。
*/
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const PY = process.env.MCP_PY || '/opt/mcp-venv/bin/python';
const PROXY = process.env.MCP_PROXY || '/app/mcp/proxy.py';
const PORT = Number(process.env.MCP_PORT || 8090);
const BASE = 'http://127.0.0.1:' + PORT;
const IDLE_MS = Number(process.env.MCP_IDLE_MS || 10 * 60 * 1000);
const READY_MS = Number(process.env.MCP_READY_MS || 15000);
const CALL_MS = Number(process.env.MCP_CALL_MS || 45000);
const CACHE_MAX = Number(process.env.MCP_CACHE_MAX || 1200);
const DATA = process.env.WX_DATA || '/data';
const CACHE_FILE = path.join(DATA, 'mcp-cache.json');

let child = null;
let starting = null;        // 并发调用只允许启动一次
let idleTimer = null;
let failStreak = 0;
let blockedUntil = 0;
let calls = 0;
let hits = 0;
let lastCall = 0;
let lastErr = '';
let tailOut = [];           // 子进程最近输出，出问题时有得看

/* 缓存：工具名 + 参数 作 key */
const cache = new Map();
let dirty = false;

function ttlOf(name) {
  const n = String(name || '');
  if (n === 'resolve_location') return 24 * 3600e3;
  if (/typhoon|astronomy|tidal|festival/.test(n)) return 3600e3;
  if (/forecast/.test(n)) return 30 * 60e3;
  if (/alert/.test(n)) return 3 * 60e3;
  if (/current|today|minute|air_quality/.test(n)) return 5 * 60e3;
  return 10 * 60e3;
}

function cacheLoad() {
  try {
    const j = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    const now = Date.now();
    for (const [k, v] of Object.entries(j || {})) {
      if (!v || !v.t || now - v.t > ttlOf(k.split('|')[0])) continue;
      cache.set(k, v);
    }
  } catch (e) { /* 没有缓存文件是正常情况 */ }
}

function cacheSave(force) {
  if (!dirty && !force) return;
  dirty = false;
  try {
    const o = {};
    for (const [k, v] of cache) o[k] = v;
    fs.writeFileSync(CACHE_FILE, JSON.stringify(o));
  } catch (e) { lastErr = 'cache write: ' + (e && e.message || e); }
}

function cachePut(k, v) {
  cache.set(k, { t: Date.now(), v });
  dirty = true;
  if (cache.size > CACHE_MAX) {
    /* 超了就从最旧的开始丢，避免无限长 */
    const arr = Array.from(cache.entries()).sort((a, b) => a[1].t - b[1].t);
    for (let i = 0; i < arr.length - CACHE_MAX; i++) cache.delete(arr[i][0]);
  }
}

function log(m) {
  const line = new Date().toISOString().slice(11, 19) + ' ' + m;
  tailOut.push(line);
  if (tailOut.length > 20) tailOut = tailOut.slice(-20);
  console.log('[mcp] ' + m);
}

function touch() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => stop('idle'), IDLE_MS);
  if (idleTimer.unref) idleTimer.unref();
}

function spawnProxy() {
  const env = Object.assign({}, process.env, {
    PORT: String(PORT),
    PYTHONUNBUFFERED: '1',
    /* 代理里 spawn 的是裸命令名，把 venv 的 bin 顶到 PATH 最前面 */
    PATH: path.dirname(PY) + ':' + (process.env.PATH || '/usr/local/bin:/usr/bin:/bin'),
  });
  const c = spawn(PY, [PROXY], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  c.stdout.on('data', (b) => String(b).trim().split('\n').filter(Boolean).forEach((l) => log('out ' + l.slice(0, 200))));
  c.stderr.on('data', (b) => String(b).trim().split('\n').filter(Boolean).forEach((l) => log('err ' + l.slice(0, 200))));
  c.on('exit', (code, sig) => {
    if (child === c) child = null;
    log('子进程退出 code=' + code + ' sig=' + sig);
    if (code !== 0 && code !== null) failStreak++;
  });
  c.on('error', (e) => {
    lastErr = 'spawn: ' + (e && e.message || e);
    log(lastErr);
  });
  return c;
}

async function waitReady() {
  const t0 = Date.now();
  while (Date.now() - t0 < READY_MS) {
    try {
      const r = await fetch(BASE + '/health', { signal: AbortSignal.timeout(1500) });
      const j = await r.json();
      if (j && j.ok) return j;
    } catch (e) { /* 还没起来 */ }
    await new Promise((s) => setTimeout(s, 250));
  }
  throw new Error('MCP 启动超时（' + READY_MS + 'ms）');
}

function stop(reason) {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  if (!child) return false;
  const c = child;
  child = null;
  log('停止子进程：' + reason);
  try { c.kill('SIGTERM'); } catch (e) { /* 已经没了 */ }
  const t = setTimeout(() => { try { if (c.exitCode === null) c.kill('SIGKILL'); } catch (e) {} }, 3000);
  if (t.unref) t.unref();
  return true;
}

/* 确保子进程在跑；并发调用互相等待同一次启动 */
function ensure() {
  const now = Date.now();
  if (now < blockedUntil) {
    return Promise.reject(new Error('MCP 熔断中，' + Math.ceil((blockedUntil - now) / 1000) + ' 秒后重试'));
  }
  if (child && child.exitCode === null) {
    touch();
    return Promise.resolve(child);
  }
  if (starting) return starting;
  starting = (async () => {
    try {
      if (!fs.existsSync(PY)) throw new Error('缺少 MCP 运行时：' + PY + '（镜像未重建？）');
      if (!fs.existsSync(PROXY)) throw new Error('缺少代理脚本：' + PROXY);
      child = spawnProxy();
      const h = await waitReady();
      failStreak = 0;
      log('就绪 pid=' + child.pid + ' tools=' + (h && h.tools) + ' key=' + (h && h.key));
      touch();
      return child;
    } catch (e) {
      lastErr = String(e && e.message || e);
      log('启动失败：' + lastErr);
      stop('start-fail');
      failStreak++;
      throw e;
    } finally {
      starting = null;
    }
  })();
  return starting;
}

async function call(name, args) {
  const tool = String(name || '').trim();
  if (!tool) throw new Error('缺少工具名');
  const key = tool + '|' + JSON.stringify(args || {});
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < ttlOf(tool)) {
    hits++;
    return { ok: true, tool, cached: true, age: Math.round((Date.now() - hit.t) / 1000), data: hit.v };
  }

  await ensure();
  const t0 = Date.now();
  let j = null;
  try {
    const r = await fetch(BASE + '/call', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: tool, arguments: args || {} }),
      signal: AbortSignal.timeout(CALL_MS),
    });
    j = await r.json();
  } catch (e) {
    lastErr = String(e && e.message || e);
    failStreak++;
    if (failStreak >= 3) {
      blockedUntil = Date.now() + 5 * 60e3;
      log('连续失败 ' + failStreak + ' 次，熔断 5 分钟');
    }
    throw e;
  }
  calls++;
  lastCall = Math.floor(Date.now() / 1000);
  touch();

  if (j && j.ok) {
    failStreak = 0;
    const v = j.data !== undefined ? j.data : j.text;
    cachePut(key, v);
    return { ok: true, tool, ms: Date.now() - t0, data: v };
  }
  failStreak++;
  lastErr = (j && (j.error && j.error.message || j.msg)) || 'MCP 返回失败';
  if (failStreak >= 3) {
    blockedUntil = Date.now() + 5 * 60e3;
    log('连续失败 ' + failStreak + ' 次，熔断 5 分钟');
  }
  return { ok: false, tool, ms: Date.now() - t0, error: j && (j.error || j.raw) || null, msg: lastErr };
}

/* 只读状态：不主动拉起进程，后台看一眼不会白白多占 50MB */
async function status() {
  const running = !!(child && child.exitCode === null);
  let live = null, err = '';
  if (running) {
    try {
      const r = await fetch(BASE + '/health', { signal: AbortSignal.timeout(1500) });
      live = await r.json();
    } catch (e) { err = String(e && e.message || e); }
  }
  return {
    managed: true,
    running,
    pid: running ? child.pid : 0,
    idleSec: IDLE_MS / 1000,
    live,
    err,
    lastErr,
    calls,
    hits,
    cacheSize: cache.size,
    failStreak,
    blocked: Date.now() < blockedUntil,
    blockedLeft: Date.now() < blockedUntil ? Math.ceil((blockedUntil - Date.now()) / 1000) : 0,
    lastCall,
    tail: tailOut.slice(-8),
  };
}

/* 工具清单（会拉起进程，走缓存） */
async function tools() {
  const c = cache.get('__tools__');
  if (c && Date.now() - c.t < 3600e3) return c.v;
  await ensure();
  const r = await fetch(BASE + '/tools', { signal: AbortSignal.timeout(8000) });
  const j = await r.json();
  if (j && j.tools) cachePut('__tools__', j.tools);
  return (j && j.tools) || [];
}

function start() {
  /* 兼容旧调用：初始化已在模块加载时完成 */
}

/* 模块加载即初始化：把落盘缓存读回内存，并起一个落盘定时器。
   这里不能用 setInterval 不 unref —— 那会把进程钉住不让退出。
   30 秒一次太长，容器被 SIGTERM 重建时可能来不及，改成 10 秒。 */
cacheLoad();
const _tick = setInterval(() => cacheSave(false), 10e3);
if (_tick.unref) _tick.unref();

/* 进程退出时别把 python 留成孤儿，也把缓存刷一次盘 */
['SIGINT', 'SIGTERM'].forEach((sig) => {
  process.on(sig, () => {
    stop(sig);
    cacheSave(true);
    /* 关键：不主动 exit 的话，自己注册的 SIGTERM 处理器会把信号"吃掉"，
       容器只能等 docker 超时 SIGKILL，缓存就白刷了 */
    setTimeout(() => process.exit(0), 200);
  });
});

/* 兜底：任何路径退出都尽量把缓存刷盘（dirty 才写，不产生额外 IO） */
process.on('exit', () => cacheSave(true));

module.exports = { start, stop, ensure, call, status, tools };