'use strict';
/* Earthdata token 到期自检 + 续期通知
 *
 * 干活的是 scripts/earthdata_renew.py（容器内 python3，零第三方依赖），这里只做三件事：
 *   1. 调脚本，把它的结果前缀（OK / SKIP / ERR）翻译成日志；
 *   2. 续期成功发一封「已续期」通知——这是 60 天才来一次的低频信息，值得知道；
 *   3. 续期失败发告警，但 24 小时内最多一封，免得一个坏密码每天早上刷两次收件箱。
 *
 * 为什么通知不能省：token 过期是「静默失败」的典型——每天日志里多一行失败，
 * 没人会去看，直到 60 天后 AppEEARS 那头突然 401，才发现早就断了。
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const C = require('../core');
const M = require('../mail');
const U = require('../usage');
const log = require('./log');

const SCRIPT = '/app/scripts/earthdata_renew.py';
const TIMEOUT = 60000;
const STATE = () => path.join(C.CACHE_DIR, 'earthdata-alert.json');
const ERR_GAP = 24 * 3600 * 1000;     /* 失败告警的最小间隔 */
const SITE = String(process.env.SITE_URL || process.env.SITE_BASE || 'https://weather.mjjer.com').replace(/\/$/, '');
const HOST = 'Earthdata token';

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE(), 'utf8')) || {}; } catch (e) { return {}; }
}
function writeState(o) {
  try { fs.writeFileSync(STATE(), JSON.stringify(o)); } catch (e) { /* 状态文件写不了不影响主流程 */ }
}

function runScript() {
  return new Promise((resolve) => {
    execFile('python3', [SCRIPT], { timeout: TIMEOUT }, (err, stdout, stderr) => {
      const raw = String(stdout || '').trim();
      const line = raw.split('\n')[0] || '';
      const bar = line.indexOf('|');
      const tag = bar > 0 ? line.slice(0, bar) : '';
      const msg = bar > 0 ? line.slice(bar + 1).trim() : (line || String(stderr || '').trim().slice(-160));
      if (tag === 'OK' || tag === 'ERR' || tag === 'SKIP') return resolve({ tag, msg });
      /* 脚本崩了（语法错误/被杀）：也算失败，别静默 */
      resolve({ tag: 'ERR', msg: msg || (err ? 'ERR ' + err.message : '脚本没有输出') });
    });
  });
}

async function notify(kind, msg) {
  const c = U.cfg();
  const to = c && c.email;
  if (!to || !M.CFG || !M.CFG.key) return false;
  const st = readState();
  const now = Date.now();

  if (kind === 'err') {
    if (st.errAt && now - st.errAt < ERR_GAP) return false;     /* 节流 */
    st.errAt = now;
    st.errCount = (st.errCount || 0) + 1;
  } else {
    st.okAt = now;
    st.errCount = 0;
    st.errAt = 0;
  }
  writeState(st);

  const ok = kind === 'ok';
  const title = ok ? '已自动续期' : '续期失败';
  const body = ok
    ? `<p style="margin:0 0 12px">Earthdata token 已在容器内自动续期，服务全程没有中断，也不需要重建容器。</p>
       <p style="margin:0 0 6px">${M.esc(msg)}</p>
       <p style="margin:12px 0 0;font-size:12px;color:#7d8899">来源：weather-node 容器内 <code>scripts/earthdata_renew.py</code>，每天 05:40 自检一次。</p>`
    : `<p style="margin:0 0 12px">Earthdata token 续期失败，如果一直这样，token 到期后 AppEEARS 的卫星校准会断。</p>
       <p style="margin:0 0 10px;padding:10px 12px;background:#fff4f2;border-left:3px solid #e06a4e;border-radius:4px;font-size:13px">${M.esc(msg)}</p>
       <p style="margin:0 0 6px">常见原因就两个：</p>
       <ul style="margin:0 0 12px;padding-left:20px;font-size:13px;color:#44536b">
         <li>你在 NASA 那边改过密码 —— 改 <code>.env</code> 里的 <code>EARTHDATA_PASS</code>，再 <code>docker compose up -d --force-recreate</code></li>
         <li>账号下两个 token 名额被占满 —— 去 EDL 网页端删一张旧的，下次自检会自己建新的</li>
       </ul>
       <p style="margin:0 0 0;font-size:12px;color:#7d8899">连续第 ${st.errCount} 次失败；同一类失败 24 小时内只提醒一次。</p>`;

  try {
    const r = await M.mailgun({
      to,
      subject: '【' + HOST + '】' + title,
      text: msg,
      html: M.shell(HOST + '：' + title, body + (ok ? '' : M.btn('https://urs.earthdata.nasa.gov/profile', '打开 EDL 管理 token'))),
    });
    return !!(r && r.ok);
  } catch (e) {
    return false;
  }
}

async function run() {
  const r = await runScript();

  if (r.tag === 'OK') {
    const sent = await notify('ok', r.msg);
    return r.msg + (sent ? '；已发续期通知' : '；通知未发出（邮箱或 Mailgun 未配）');
  }
  if (r.tag === 'ERR') {
    const sent = await notify('err', r.msg);
    return 'ERR ' + r.msg + (sent ? '；已发告警' : '；告警已节流或未配置');
  }
  return r.msg;   /* SKIP：什么都没发生，不发信 */
}

module.exports = { run };

if (require.main === module) {
  run().then((r) => { console.log(r); log.line('earthdata-renew', r); })
    .catch((e) => { console.error(e.message); log.line('earthdata-renew', 'ERR ' + e.message); });
}
