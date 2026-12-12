'use strict';
/* 访问闸门：滑动窗口限流 + Turnstile 验票 + 通行证 Cookie */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const C = require('./core');

const GATE = {
  site_key: '0x4AAAAAAGmcPJvhcNs8c6rT',
  secret: process.env.TURNSTILE_SECRET || '',   /* 只在 .env 里配，仓库不留明文 */
  page_limit: 9,
  api_limit: 220,
  burst_win: 60,
  block_sec: 300,
  pass_sec: 1800,
};

const SECRET_FILE = path.join(C.GATE_DIR, '.secret');
function passSecret() {
  try {
    const v = fs.readFileSync(SECRET_FILE, 'utf8').trim();
    if (v.length >= 32) return v;
  } catch (e) {}
  const v = crypto.randomBytes(24).toString('hex');
  try { fs.writeFileSync(SECRET_FILE, v, { mode: 0o600 }); } catch (e) {}
  return v;
}

/* 滑动窗口（内存；单进程足够） */
const HITS = new Map();   // key -> number[]
const BLOCKS = new Map(); // ip -> until(ms)
const nowS = () => Math.floor(Date.now() / 1000);

function hit(ip, bucket, winSec) {
  const key = ip + '|' + bucket;
  const now = nowS();
  const arr = (HITS.get(key) || []).filter((t) => t > now - winSec);
  arr.push(now);
  HITS.set(key, arr);
  if (HITS.size > 5000) {
    for (const [k, v] of HITS) if (!v.length || v[v.length - 1] < now - 600) HITS.delete(k);
  }
  return arr.length;
}

function blockedUntil(ip) {
  const u = BLOCKS.get(ip) || 0;
  return u > Date.now() ? Math.floor(u / 1000) : 0;
}
function block(ip) { BLOCKS.set(ip, Date.now() + GATE.block_sec * 1000); }
function clearBlock(ip) {
  BLOCKS.delete(ip);
  HITS.delete(ip + '|page');
  HITS.delete(ip + '|api');
}

function ipOf(req) {
  const h = req.headers;
  /* 身份只认 OpenResty 用 $remote_addr 覆盖写入的 X-Real-IP，再退 socket 对端。
     cf-connecting-ip 与 x-forwarded-for 都是客户端可自带、源站不清洗的头：
     本站 DNS 直连 VPS（未过 Cloudflare 代理），把它当身份等于换一个伪造 IP 就是新访客，
     限流与通行证全部作废。将来真上 CF，应在 OpenResty 里显式覆盖该头再放开。 */
  const raw = h['x-real-ip'] || (req.socket && req.socket.remoteAddress) || '';
  let s = String(raw).split(',')[0].trim() || '0.0.0.0';
  /* Node 在双栈 socket 上给的是 ::ffff:172.19.0.1 这种映射地址，不剥掉会被当成公网 IP */
  if (/^::ffff:/i.test(s)) s = s.slice(7);
  return s;
}

function sign(ip, exp) {
  return crypto.createHmac('sha256', passSecret()).update(ip + '|' + exp).digest('hex');
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  raw.split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i < 0) return;
    out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}

function hasPass(req) {
  const c = parseCookies(req)['wx_pass'];
  if (!c) return false;
  const dot = c.lastIndexOf('.');
  if (dot < 0) return false;
  const exp = c.slice(0, dot), sig = c.slice(dot + 1);
  if (!/^\d+$/.test(exp) || parseInt(exp, 10) < nowS()) return false;
  const want = sign(ipOf(req), exp);
  try { return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig)); } catch (e) { return false; }
}

function issuePass(req) {
  const ip = ipOf(req);
  const exp = nowS() + GATE.pass_sec;
  const val = exp + '.' + sign(ip, exp);
  const secure = (req.headers['x-forwarded-proto'] || '').includes('https');
  return `wx_pass=${val}; Path=/; Max-Age=${GATE.pass_sec}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

async function verifyTurnstile(token, ip) {
  if (typeof token !== 'string' || token.length < 10) return false;
  const body = new URLSearchParams({ secret: GATE.secret, response: token, remoteip: ip }).toString();
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      signal: ctl.signal,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const j = await r.json();
    return !!(j && j.success);
  } catch (e) {
    return false;
  } finally { clearTimeout(t); }
}

module.exports = { GATE, ipOf, hit, blockedUntil, block, clearBlock, hasPass, issuePass, verifyTurnstile, nowS };