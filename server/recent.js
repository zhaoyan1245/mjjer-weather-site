'use strict';
/* 最近访问：按匿名访客 cookie（wxvid）识别，服务端留存，跨浏览器/设备同步。
   - data/recent.json：{ vids: { [vid]: { list: [...], t: 时间戳 } } }
   - 每个访客最多 10 条，访问即置顶去重；90 天未触碰的访客清理，避免文件膨胀
   - 写盘合并：内存先行，3 秒后落一次盘，扛得住刷新的手速 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const C = require('./core');

const LIMIT = 10;
const TTL = 90 * 24 * 3600 * 1000;
/* 明显不是人的 UA：爬虫、监控探针、命令行工具，不计入历史 */
const BOT = /bot\b|spider|crawl|slurp|curl|wget|python-|java\/|go-http|headless|phantom|monitor|uptime|pingdom|preview/i;

let db = null;
let timer = null;

function file() { return path.join(C.CFG.dataDir, 'recent.json'); }

function fresh() { return { vids: {} }; }

function load() {
  if (db) return db;
  try {
    const o = JSON.parse(fs.readFileSync(file(), 'utf8'));
    if (o && o.vids && typeof o.vids === 'object') { db = o; return db; }
  } catch (e) { /* 文件不存在或坏了，重开 */ }
  db = fresh();
  return db;
}

function save() {
  if (timer) { clearTimeout(timer); timer = null; }
  try {
    const tmp = file() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(load()));
    fs.renameSync(tmp, file());
  } catch (e) { /* 落盘失败不影响访问 */ }
}

function later() {
  if (timer) return;
  timer = setTimeout(save, 3000);
  if (timer.unref) timer.unref();
}

function prune() {
  const d = load(), now = Date.now();
  let dirty = false;
  for (const k of Object.keys(d.vids)) {
    if (!d.vids[k] || !d.vids[k].t || now - d.vids[k].t > TTL) { delete d.vids[k]; dirty = true; }
  }
  if (dirty) later();
}

/* 读（没有就新发一个）匿名访客标识；fresh=true 时调用方要下发 Set-Cookie */
function identify(req) {
  const raw = req.headers.cookie || '';
  let vid = '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === 'wxvid') { try { vid = decodeURIComponent(v.join('=')); } catch (e) { vid = '' } break; }
  }
  if (!/^[a-f0-9]{32}$/.test(vid)) {
    return { vid: crypto.randomBytes(16).toString('hex'), fresh: true };
  }
  return { vid, fresh: false };
}

function cookieHeader(vid, req) {
  const secure = (req.headers['x-forwarded-proto'] || '').includes('https');
  return `wxvid=${vid}; Path=/; Max-Age=31536000; SameSite=Lax${secure ? '; Secure' : ''}`;
}

/* "NaN,31.30" 这种点取不到天气，进了历史就会一直被点回坏链接，所以两头都挡：
   写入时拒绝，读出存量时也过滤（老数据自然消失） */
function locOk(s) {
  const p = String(s || '').split(',');
  if (p.length !== 2) return false;
  const lon = Number(p[0]), lat = Number(p[1]);
  if (!isFinite(lon) || !isFinite(lat)) return false;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return false;
  if (lon === 0 && lat === 0) return false;
  return true;
}

function cleanLoc(loc) {
  if (!loc || !loc.loc || !loc.name) return null;
  if (!locOk(loc.loc)) return null;
  const name = String(loc.name).slice(0, 40);
  return {
    n: name, l: String(loc.loc),
    a: C.num(loc.lat), o: C.num(loc.lon),
    s: loc.scenic ? 1 : 0, e: C.num(loc.elev) || 0,
    h: String(loc.hf || ''), v: String(loc.level || ''),
    t: Date.now(),
  };
}

function outList(entry) {
  if (!entry || !Array.isArray(entry.list)) return [];
  return entry.list.filter(x => x && locOk(x.l)).map(x => ({
    name: x.n, loc: x.l, lat: x.a, lon: x.o,
    scenic: !!x.s, elev: x.e || 0, hf: x.h || '', level: x.v || '', ts: x.t || 0,
  }));
}

function record(vid, loc, ua) {
  if (BOT.test(String(ua || ''))) return null;
  const s = cleanLoc(loc);
  if (!s) return null;
  const d = load();
  const arr = (d.vids[vid] && d.vids[vid].list) || [];
  const rest = arr.filter(x => x.l !== s.l);
  rest.unshift(s);
  d.vids[vid] = { list: rest.slice(0, LIMIT), t: Date.now() };
  prune();
  later();
  return outList(d.vids[vid]);
}

function list(vid) { return outList(load().vids[vid]); }

function remove(vid, loc) {
  const d = load();
  if (d.vids[vid]) {
    d.vids[vid].list = (d.vids[vid].list || []).filter(x => x.l !== String(loc));
    d.vids[vid].t = Date.now();
    later();
  }
  return list(vid);
}

function clear(vid) {
  const d = load();
  delete d.vids[vid];
  later();
  return [];
}

module.exports = { identify, cookieHeader, record, list, remove, clear, locOk };
