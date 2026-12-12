'use strict';
/* 早安简报：每天 07:00 给所有已确认订阅发一封「今天怎么样」的一句话天气。
   为什么值得做：基础设施（订阅表 + Mailgun + 调度器 + 天气缓存）全都已经有了，
   加这一条就是最省力的留存钩子——用户早上睁眼先看天气，正好是打开率最高的时段。

   额度和礼貌：
   - Mailgun 免费档有限，简报单独设 CAP（默认 40 封/天），和「预警提醒」的额度分开算；
   - 超出上限就按 idx 轮转，第二天接着发没发到的，不重发、不发重复；
   - 当天已发的记录落盘 /data/brief-state.json，容器重启也不会补发一遍。 */

const fs = require('fs');
const path = require('path');
const C = require('../core');
const W = require('../weather');
const M = require('../mail');

const CAP = parseInt(process.env.BRIEF_CAP || '40', 10);
const FILE = path.join(C.CACHE_DIR, 'brief-state.json');

function readSt() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch (e) { return {}; }
}
function writeSt(o) {
  try { fs.writeFileSync(FILE, JSON.stringify(o)); } catch (e) { /* 忽略 */ }
}

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const mid = (d) => (d && d.tempMax != null && d.tempMin != null) ? (Number(d.tempMax) + Number(d.tempMin)) / 2 : null;

/* 今天的天气 icon 直接翻成一句人话，比堆代码好读 */
function hintOf(d0) {
  if (!d0) return '';
  const ic = String(d0.icon || '');
  if (ic.indexOf('snow') === 0) return '有雪，路面可能湿滑';
  if (ic.indexOf('thunder') === 0) return '雷雨，注意避雨';
  if (ic.indexOf('rain') === 0) return '有雨，记得带伞';
  if (ic.indexOf('fog') === 0) return '有雾，能见度差';
  if (ic === 'overcast') return '阴天为主';
  if (ic.indexOf('sun') === 0 || ic === 'clear') return '晴天紫外线强，注意防晒';
  return '';
}

async function build(s) {
  const pl = {
    loc: s.loc, lat: s.lat, lon: s.lon, ck: s.loc,
    hf: s.hf || '', name: s.name || '', scenic: s.scenic === '1',
  };
  if (Number(s.elev) > 0) {
    pl.elev = Number(s.elev);
    if (Number(s.baseElev) > 0) pl.baseElev = Number(s.baseElev);
  }
  if (Number(s.tableElev) > 0) pl.tableElev = Number(s.tableElev);
  if (s.cn) pl.cn = s.cn;
  if (s.foot) pl.foot = s.foot;
  if (s.scenicName) pl.scenicName = s.scenicName;

  const bd = await W.bundle(pl);
  if (!bd || String(bd.code) !== '200') return null;

  const d0 = (bd.daily && bd.daily[0]) || null;
  if (!d0 || d0.tempMax == null) return null;
  const d1 = (bd.daily && bd.daily[1]) || null;

  const city = s.name || bd.city || '当前地点';
  const diff = (d1 && mid(d0) != null && mid(d1) != null) ? Math.round((mid(d0) - mid(d1)) * 10) / 10 : null;

  /* 标题就是用户想看的那一句 */
  let tail = '';
  if (diff !== null && Math.abs(diff) >= 2) tail = `，比昨天${diff > 0 ? '暖' : '冷'} ${Math.abs(diff)}℃`;
  const subject = `【早安】${city} 今天 ${d0.tempMin}~${d0.tempMax}℃${tail}`;

  const alerts = W.alerts(bd.now, bd.daily || []) || [];
  const hint = hintOf(d0);

  const rows = [
    ['今天', `${d0.text || ''}　${d0.tempMin}~${d0.tempMax}℃`],
  ];
  if (d1) rows.push(['明天', `${d1.text || ''}　${d1.tempMin}~${d1.tempMax}℃`]);
  if (bd.now) {
    rows.push(['现在', `${bd.now.temp}℃　${bd.now.text || ''}　${bd.now.windDir || ''}${bd.now.windScale || '-'} 级`]);
  }
  if (tail) rows.push(['温差', diff > 0 ? `比昨天暖 ${Math.abs(diff)}℃` : `比昨天冷 ${Math.abs(diff)}℃`]);

  const un = `${M.CFG.base}/api?unsub=${M.tok(s.id)}`;
  const title = `${city} · 早安`;
  const notices = [hint].concat(alerts).filter(Boolean);

  const html = M.shell(title,
    `<div style="font-size:15px;color:#4b7fc7;margin-bottom:6px">${esc(city)}${s.scenic === '1' ? '（景区）' : ''}</div>
<div style="font-size:22px;font-weight:600;color:#1f2a37;margin-bottom:14px">${esc(String(d0.tempMin))}~${esc(String(d0.tempMax))}℃　${esc(d0.text || '')}</div>
<div style="background:#f6f8fb;border-radius:10px;padding:14px 16px;margin-bottom:14px">
${rows.map(([k, v]) => `<div style="display:flex;justify-content:space-between;padding:4px 0"><span style="color:#7c8a9c">${esc(k)}</span><span>${esc(v)}</span></div>`).join('')}
</div>
${notices.length ? `<div style="font-size:13.5px;color:#2b3a4d;margin-bottom:10px"><b>今天注意：</b>${esc(notices.join('、'))}</div>` : ''}
${M.btn(M.CFG.base, '查看逐小时预报')}
<div style="margin-top:18px;font-size:12px;color:#93a1b3;border-top:1px solid #eef2f7;padding-top:12px">
每天 07:00 一封，不想收？<a href="${un}" style="color:#93a1b3">点此退订</a>
</div>`);

  const text = [
    `${city} 早安`,
    `今天 ${d0.text || ''} ${d0.tempMin}~${d0.tempMax}℃`,
    d1 ? `明天 ${d1.text || ''} ${d1.tempMin}~${d1.tempMax}℃` : '',
    notices.length ? `注意：${notices.join('、')}` : '',
    `详情：${M.CFG.base}`,
    `退订：${un}`,
  ].filter(Boolean).join('\n');

  return { subject, html, text };
}

async function run() {
  if (!M.ready()) return 'skip: 未配置发信服务';
  const db = M.load();
  const act = db.subs.filter((s) => s.status === 'active');
  if (!act.length) return 'no active subs';

  const today = C.ymd();
  let st = readSt();
  if (st.day !== today) st = { day: today, n: 0, sent: {}, idx: st.idx || 0 };
  if (st.n >= CAP) return `cap ${st.n}/${CAP}`;

  const total = act.length;
  const start = Number(st.idx) || 0;
  let sent = 0;
  let tries = 0;

  for (let k = 0; k < total && st.n < CAP; k++) {
    const s = act[(start + k) % total];
    if (st.sent[s.id]) continue;
    tries++;

    let m = null;
    try { m = await build(s); } catch (e) {
      console.error('[brief] build', s.email, e && e.message);
    }
    if (!m) continue;

    const r = await M.mailgun({ to: s.email, subject: m.subject, text: m.text, html: m.html });
    if (r && r.ok) {
      st.n++; sent++; st.sent[s.id] = 1;
      console.log('[brief] sent', s.email, s.name);
    } else {
      console.error('[brief] fail', s.email, r && r.status, r && r.msg);
    }
    /* 发信节奏：别把 Mailgun 打成洪水 */
    await new Promise((ok) => setTimeout(ok, 700));
  }

  st.idx = (start + tries) % Math.max(1, total);
  writeSt(st);
  return `sent=${sent} today=${st.n}/${CAP} subs=${total}`;
}

module.exports = { run, build };

if (require.main === module) {
  run().then((l) => require('./log').line('morning-brief', l))
    .catch((e) => require('./log').line('morning-brief', 'ERR ' + (e && e.message)));
}