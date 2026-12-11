'use strict';
/* Earthdata 凭证的唯一出口
 *
 * 为什么 token 不直接读 process.env 就完事：
 *   token 会过期，续期脚本在容器里跑完写的是文件；而 process.env 在容器创建那一刻就固定了，
 *   `docker restart` 不会重读 env_file，只有 `up --force-recreate` 才行——总不能为了换个 token
 *   把服务重建一次。所以读取顺序是「文件优先、env 兜底」：续期后新 token 立刻生效，零停机。
 *
 * 用户名/密码只有续期时用到，只存在 .env 里，代码里一个字都不写。
 * 这个仓库将来要推到 GitHub，所以任何凭证都不得落到被跟踪的文件里。
 */

const fs = require('fs');
const path = require('path');
const C = require('./core');

const TOKEN_FILE = () => path.join(C.CACHE_DIR, 'earthdata-token.txt');
const ISS = 'https://urs.earthdata.nasa.gov';

/* 当前可用的 token：文件里的是最新的（续期后写），没有就退回环境变量（首次部署的种子） */
function token() {
  try {
    const t = fs.readFileSync(TOKEN_FILE(), 'utf8').trim();
    if (t) return t;
  } catch (e) { /* 文件不存在是常态 */ }
  return String(process.env.EARTHDATA_TOKEN || '').trim();
}

/* 解析 JWT 的 exp，不验签——这里只是看自己的 token 什么时候到期，不需要安全校验 */
function expOf(t) {
  const parts = String(t || '').split('.');
  if (parts.length !== 3) return null;
  try {
    const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return typeof p.exp === 'number' ? p.exp : null;
  } catch (e) { return null; }
}

function daysLeft(t) {
  const exp = expOf(t === undefined ? token() : t);
  if (!exp) return null;
  return Math.round((exp * 1000 - Date.now()) / 86400000);
}

function creds() {
  const u = String(process.env.EARTHDATA_USER || '').trim();
  const p = String(process.env.EARTHDATA_PASS || '');
  return u && p ? { user: u, pass: p } : null;
}

const basic = (c) => 'Basic ' + Buffer.from(`${c.user}:${c.pass}`).toString('base64');

async function api(method, pathname, c, body, timeout = 20000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(ISS + pathname, {
      method,
      signal: ctl.signal,
      headers: Object.assign({ Authorization: basic(c), Accept: 'application/json' },
        body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      body: body || undefined,
    });
    const txt = await r.text();
    let j = null;
    try { j = JSON.parse(txt); } catch (e) { j = null; }
    return { ok: r.ok, status: r.status, json: j, text: txt };
  } catch (e) {
    return { ok: false, status: 0, json: null, text: 'ERR ' + e.message };
  } finally { clearTimeout(t); }
}

/* 列出该用户名下已有的 token（EDL 每人最多 10 个，不清理迟早会满） */
async function listTokens(c) {
  const r = await api('GET', '/api/users/tokens', c);
  return Array.isArray(r.json) ? r.json : [];
}

/* 用基本认证换一个新 token */
async function createToken(c) {
  const r = await api('POST', '/api/users/token', c, 'token_name=mjjer-weather-auto');
  if (!r.ok) return { ok: false, msg: `HTTP ${r.status} ${String(r.text).slice(0, 160)}` };
  const j = r.json || {};
  if (!j.access_token) return { ok: false, msg: '返回里没有 access_token' };
  return { ok: true, token: String(j.access_token), expiresIn: j.expires_in || null };
}

async function deleteToken(c, t) {
  if (!t) return false;
  const r = await api('DELETE', '/api/users/token/' + encodeURIComponent(t), c);
  return r.ok;
}

function save(t) {
  fs.writeFileSync(TOKEN_FILE(), String(t).trim(), { mode: 0o600 });
}

module.exports = { token, expOf, daysLeft, creds, createToken, listTokens, deleteToken, save, ISS };