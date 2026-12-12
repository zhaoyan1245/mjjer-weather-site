'use strict';
/* 天气邮件提醒：Mailgun 发送 + 订阅存储 + 定时巡检。零第三方依赖。 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const C = require('./core');
const W = require('./weather');
const P = require('./providers');
const SC = require('./scenic');
const T = require('./terrain');

const CFG = {
  key: process.env.MAILGUN_KEY || '',      // Mailgun Sending API Key
  domain: process.env.MAILGUN_DOMAIN || '',
  from: process.env.MAIL_FROM || '天气站 <weather@example.com>',
  base: process.env.SITE_BASE || '',
  cooldownH: 6,          // 同一订阅两封间隔（小时）
  dayCapPerSub: 3,       // 同一订阅每日上限
  dayCapGlobal: 80,      // 全站每日发信上限（Mailgun 免费额度保护）
  checkGap: 25 * 60e3,   // 单个订阅两次检查最小间隔
  batch: 4,              // 每轮巡检的订阅数
  tick: 10 * 60e3,       // 巡检周期
  maxPerEmail: 3,        // 一个邮箱最多订阅几个地点
  maxSubs: 300,          // 全站订阅上限
  dupDays: Math.max(1, parseInt(process.env.MAIL_DUP_DAYS || '30', 10) || 30),
  histKeepD: 365,        // 台账保留天数（退订记录留一年，方便回答「我订过吗」）
};

const FILE = path.join(C.CACHE_DIR, 'subs.json');
const SECRET = path.join(C.CACHE_DIR, 'subs.secret');

/* ---------- 存储 ---------- */
function load() {
  try {
    const o = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (!o || !Array.isArray(o.subs)) throw new Error('bad');
    if (!o.day) o.day = { key: '', n: 0 };
    if (typeof o.idx !== 'number') o.idx = 0;
    if (!Array.isArray(o.hist)) o.hist = [];
    return o;
  } catch (e) {
    return { subs: [], hist: [], day: { key: '', n: 0 }, idx: 0 };
  }
}

function save(o) {
  const tmp = FILE + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(o));
    fs.renameSync(tmp, FILE);
  } catch (e) {
    console.error('[mail] save failed', e && e.message);
  }
}

function secret() {
  try { return fs.readFileSync(SECRET, 'utf8').trim(); } catch (e) {}
  const s = crypto.randomBytes(32).toString('hex');
  try { fs.writeFileSync(SECRET, s, { mode: 0o600 }); } catch (e) {}
  return s;
}

const hmac = (s) => crypto.createHmac('sha256', secret()).update(String(s)).digest('hex').slice(0, 32);
const newId = () => crypto.randomBytes(9).toString('base64url').replace(/[-_]/g, '').slice(0, 10);
const tok = (id) => id + '.' + hmac(id);
const untok = (t) => {
  const i = String(t || '').lastIndexOf('.');
  if (i <= 0) return '';
  const id = t.slice(0, i);
  return hmac(id) === t.slice(i + 1) ? id : '';
};

/* ---------- 订阅台账 ----------
   subs 里只放「现在正在收信」的记录，退订就整条拿掉；可用户会问「我是不是订过」，
   而且同一个地点反复订阅往往只是忘了自己订过。所以另存一份 hist：
   以「邮箱 + 地点」为键，记首次、最近一次、累计次数和当前状态，退订只改状态不删行。
   跟 subs 放在同一个文件里，一次保存就落盘，不会出现两份数据对不上。 */
function histOf(db, email, loc) {
  return (db.hist || []).find((h) => h.email === email && h.loc === loc) || null;
}

/* 记一笔订阅历史；bump=false 用于确认/退订，这两种动作不算新订阅，不该把次数加上去 */
function histUpd(db, rec) {
  const now = Date.now();
  let h = histOf(db, rec.email, rec.loc);
  if (h) {
    h.last = now;
    if (rec.bump !== false) h.n = (h.n || 1) + 1;
    if (rec.state) h.state = rec.state;
    if (rec.name) h.name = rec.name;
  } else {
    h = {
      email: rec.email, loc: rec.loc, name: rec.name || '',
      state: rec.state || 'pending', first: now, last: now, n: 1,
    };
    db.hist.push(h);
  }
  return h;
}

/* 台账瘦身：过期且早已不在队列里的行清掉，避免文件一年年长大 */
function histTrim(db) {
  const keep = Date.now() - CFG.histKeepD * 864e5;
  const live = new Set(db.subs.map((s) => s.email + '|' + s.loc));
  db.hist = db.hist.filter((h) => h.last >= keep || live.has(h.email + '|' + h.loc));
}

/* ---------- 发信 ---------- */
function mailgun({ to, subject, text, html }) {
  return new Promise((resolve) => {
    const b = '----wx' + crypto.randomBytes(8).toString('hex');
    const f = { from: CFG.from, to, subject, text };
    if (html) f.html = html;
    let body = '';
    for (const k of Object.keys(f)) {
      body += `--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${f[k]}\r\n`;
    }
    body += `--${b}--\r\n`;
    const buf = Buffer.from(body, 'utf8');
    const req = https.request({
      hostname: 'api.mailgun.net',
      path: `/v3/${CFG.domain}/messages`,
      method: 'POST',
      timeout: 9000,
      headers: {
        Authorization: 'Basic ' + Buffer.from('api:' + CFG.key).toString('base64'),
        'Content-Type': 'multipart/form-data; boundary=' + b,
        'Content-Length': buf.length,
      },
    }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ ok: res.statusCode === 200, status: res.statusCode, msg: d.slice(0, 200) }));
    });
    req.on('error', (e) => resolve({ ok: false, msg: String(e.message || e) }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, msg: 'timeout' }); });
    req.write(buf);
    req.end();
  });
}

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function shell(title, inner) {
  return `<!doctype html><html><body style="margin:0;padding:0;background:#eef3f9;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif">
<div style="max-width:560px;margin:0 auto;padding:28px 18px">
<div style="background:linear-gradient(135deg,#2f6fd0,#1b4470);border-radius:16px 16px 0 0;padding:20px 24px;color:#fff">
<div style="font-size:13px;opacity:.8;letter-spacing:.14em">MJJer-AI 天气站</div>
<div style="font-size:19px;font-weight:600;margin-top:6px">${esc(title)}</div>
</div>
<div style="background:#fff;border-radius:0 0 16px 16px;padding:22px 24px;color:#1f2a37;font-size:14px;line-height:1.75">
${inner}
</div>
<div style="text-align:center;color:#8a97a8;font-size:12px;margin-top:16px;line-height:1.7">
本邮件由 <a href="${CFG.base}" style="color:#4b7fc7;text-decoration:none">${(CFG.base || '').replace(/^https?:\/\//, '').replace(/\/+$/, '') || '本站'}</a> 自动发送<br>
你是因为在该站订阅了天气提醒而收到它
</div>
</div></body></html>`;
}

function btn(href, label) {
  return `<div style="margin:22px 0 6px"><a href="${href}" style="display:inline-block;background:#2f6fd0;color:#fff;text-decoration:none;padding:11px 26px;border-radius:10px;font-size:14px">${esc(label)}</a></div>`;
}

/* ---------- 订阅 ---------- */
function ready() {
  return !!(CFG.key && CFG.domain && CFG.base);
}

function add(email, pl, opt = {}) {
  if (!ready()) return { ok: 0, msg: '本站未配置发信服务，暂时无法订阅' };
  const db = load();
  const now = Date.now();
  const e = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(e) || e.length > 120) return { ok: 0, msg: '邮箱格式不正确' };
  if (db.subs.filter((s) => s.email === e).length >= CFG.maxPerEmail) {
    return { ok: 0, msg: `同一个邮箱最多订阅 ${CFG.maxPerEmail} 个地点` };
  }
  if (db.subs.length >= CFG.maxSubs) return { ok: 0, msg: '订阅已满，稍后再试' };

  const same = db.subs.find((s) => s.email === e && s.loc === pl.loc);
  if (same) {
    if (same.status === 'active') return { ok: 1, again: 1, msg: '这个地点已经在提醒列表里了', id: same.id };
    return { ok: 1, again: 1, pending: 1, msg: '确认邮件已经发过了，去邮箱（含垃圾箱）点一下链接就生效', id: same.id, resend: true };
  }

  /* 队列里没有，但台账里可能有过：过去 dupDays 天内订过同一地点就不再入队，
     只把「你订过」这件事告诉用户。force=1 是用户在前端点了「仍然订阅」，
     说明他确实想再订一次，这里放行。 */
  const h = histOf(db, e, pl.loc);
  if (!opt.force && h && h.last && now - h.last < CFG.dupDays * 864e5) {
    const gapH = Math.max(0, Math.floor((now - h.last) / 3600e3));
    const when = gapH < 1 ? '刚才' : gapH < 24 ? `${gapH} 小时前` : `${Math.round(gapH / 24)} 天前`;
    const city = pl.name || '这个地点';
    const gone = h.state === 'unsub';
    return {
      ok: 1, again: 1, dup: 1, days: Math.max(1, Math.round(gapH / 24)), force: true,
      msg: gone
        ? `「${city}」这个地点你${when}订阅过，后来退订了。还想收的话，点下面的「仍然订阅」。`
        : `「${city}」这个地点你${when}订阅过，确认邮件也发过了。先翻一下邮箱（含垃圾箱）里的确认链接，或者点「仍然订阅」重新发一封。`,
    };
  }

  const s = {
    id: newId(), email: e, loc: pl.loc, lat: pl.lat, lon: pl.lon,
    name: pl.name || '', scenic: pl.scenic ? '1' : '0', hf: pl.hf || '',
    scenicName: pl.scenicName || '',
    created: now, status: 'pending',
    alert: opt.alert === false ? 0 : 1,
    warn: opt.warn === false ? 0 : 1,
    hike: (opt.hike && pl.scenic) ? 1 : 0,
    elev: Number(pl.elev) > 0 ? Number(pl.elev) : 0,
    /* 基准海拔只存显式给的山脚值；山顶表海拔是目标值，回填当基准会让高差订正归零 */
    baseElev: Number(pl.baseElev) > 0 ? Number(pl.baseElev) : 0,
    tableElev: Number(pl.tableElev) > 0 ? Number(pl.tableElev) : 0,
    cn: pl.cn || '',
    foot: pl.foot || null,
    lastSent: 0, lastSig: '', lastCheck: 0, dayKey: '', dayN: 0,
  };
  db.subs.push(s);
  histUpd(db, { email: e, loc: pl.loc, name: pl.name || '', state: 'pending' });
  histTrim(db);
  save(db);
  return { ok: 1, id: s.id, token: tok(s.id) };
}

function findByToken(t, mode) {
  const id = untok(t);
  if (!id) return null;
  const db = load();
  return db.subs.find((x) => x.id === id) || null;
}

function confirm(t) {
  const id = untok(t);
  if (!id) return { ok: 0, msg: '链接无效或已过期' };
  const db = load();
  const s = db.subs.find((x) => x.id === id);
  if (!s) return { ok: 0, msg: '订阅不存在，可能已退订' };
  if (s.status === 'active') return { ok: 1, again: 1, s };
  s.status = 'active';
  s.confirmed = Date.now();
  histUpd(db, { email: s.email, loc: s.loc, name: s.name, state: 'active', bump: false });
  save(db);
  return { ok: 1, s };
}

function remove(t) {
  const id = untok(t);
  if (!id) return { ok: 0, msg: '链接无效' };
  const db = load();
  const i = db.subs.findIndex((x) => x.id === id);
  if (i < 0) return { ok: 0, msg: '订阅不存在，可能已退订' };
  const s = db.subs[i];
  db.subs.splice(i, 1);
  histUpd(db, { email: s.email, loc: s.loc, name: s.name, state: 'unsub', bump: false });
  histTrim(db);
  save(db);
  return { ok: 1, s };
}

/* ---------- 判断是否需要提醒 ---------- */
async function evaluate(s) {
  const pl = { loc: s.loc, lat: s.lat, lon: s.lon, ck: s.loc, hf: s.hf || '', name: s.name, scenic: s.scenic === '1' };
  if (Number(s.elev) > 0) pl.elev = Number(s.elev);
  if (Number(s.baseElev) > 0) pl.baseElev = Number(s.baseElev);
  if (Number(s.tableElev) > 0) pl.tableElev = Number(s.tableElev);
  if (s.cn) pl.cn = s.cn;
  if (s.foot) pl.foot = s.foot;
  if (s.scenicName) pl.scenicName = s.scenicName;

  /* 景区专属：不是「提醒天气」，而是算出一个真正值得上山的窗口 */
  if (s.hike) {
    const hp = await hikePlan(s, pl);
    if (hp) {
      return {
        bd: null, pl, warns: [], hike: hp,
        reasons: [hp.reason], sig: hp.sig,
        now: { temp: hp.temp, text: hp.text || '', windDir: '', windScale: '', humidity: '', vis: '' },
        days: [],
      };
    }
  }

  const bd = await W.bundle(pl);
  if (!bd || !bd.now) return null;

  const now = bd.now;
  const days = bd.daily || [];
  let warns = [];
  if (s.warn) {
    const w = await W.warning(pl);
    warns = ((w && w.list) || []).filter((x) => (x.rank || 0) >= 3);
  }

  const reasons = [];
  if (warns.length) reasons.push(warns.map((x) => x.title || (x.type + x.level)).join('、'));
  if (s.alert) {
    const flags = W.alerts(now, days);
    if (flags.length) reasons.push(flags.join('、'));
    if (days[0] && (days[0].icon === 'snow' || days[0].icon === 'rain')) {
      reasons.push('今天' + (days[0].icon === 'snow' ? '有雪' : '有雨'));
    }
    if (days[1] && days[0] && (days[1].tempMax - days[0].tempMax) <= -6) reasons.push('明天骤降 6℃ 以上');
    if (now.windScale != null && parseInt(now.windScale, 10) >= 6) reasons.push('风力 6 级以上');
    if (now.vis != null && now.vis < 1) reasons.push('能见度不足 1km');
  }
  if (!reasons.length) return null;

  const sig = crypto.createHash('md5').update(reasons.join('|')).digest('hex').slice(0, 16);
  return { bd, pl, warns, reasons, sig, now, days };
}

/* ---------- 上山窗口：明早这段路值不值得走 ----------
   规则不是「温度低于某值就提醒」，而是把逐小时的降水概率、气温拼成一个窗口，
   窗口够长、够干、够暖才发信，避免天天骚扰。 */
/* 明早的景观概率：云海与日出。逐小时富字段走和风 24h（带云量/湿度/风速），
   算出来只当加分项，不单独构成打扰——真正叫人的理由仍是「这座山明天值得走」 */
async function landProb(pl) {
  try {
    const rich = await P.qwHourlyRich(pl.loc);
    if (!rich || !rich.length) return null;
    const day = rich[0].date || C.ymd();
    const so = SC.sun(pl.lat, pl.lon, day, Number(pl.elev) || 0);
    if (!so) return null;
    /* 分型要和景区页同一口径：湖泊景区这里不该给 cloudsea，
       否则「页面说没有云海、邮件说云海不错」会自相矛盾 */
    const tk = T.describe({ scenic: pl.name, elev: Number(pl.elev) || 0 }).key;
    const land = SC.landscape(rich, so, Number(pl.elev) || 0, null, T.modelOf(tk));
    if (!land || !land.items) return null;
    const g = (k) => { const it = land.items.find((x) => x.key === k); return it ? Number(it.p) || 0 : 0 };
    return { cloudsea: g('cloudsea'), sunrise: g('sunrise'), sunScore: land.score, rise: so.rise };
  } catch (e) { return null; }
}

async function hikePlan(s, pl) {
  if (s.status !== 'active') return null;
  let hr = null;
  try { hr = await W.hourly(pl); } catch (e) { return null; }
  const list = (hr && hr.list) || [];
  if (list.length < 6) return null;

  /* 跨过午夜之后的那段清晨才是「明早」 */
  const midnight = list.findIndex((h) => h.hour <= 3);
  const morning = (midnight >= 0 ? list.slice(midnight) : []).filter((h) => h.hour >= 5 && h.hour <= 11 && h.temp !== null);
  if (morning.length < 2) return null;

  const good = morning.filter((h) => h.pop <= 35 && h.temp >= -12);
  if (good.length < 2) return null;

  const tMin = Math.min(...good.map((h) => h.temp));
  const tMax = Math.max(...good.map((h) => h.temp));
  const avgPop = Math.round(good.reduce((a, h) => a + h.pop, 0) / good.length);
  let score = Math.round(100 - avgPop * 1.1 - Math.max(0, -tMin - 5) * 2.5);

  /* 景观加分：云海要好过 55%、日出要好过 65% 才开始计分，最高加 16 分，
     避免为了一个 50% 出头的概率把人叫上山 */
  const lp = await landProb(pl);
  let bonus = 0;
  if (lp) {
    if (lp.cloudsea >= 55) bonus += (lp.cloudsea - 55) * 0.6;
    if (lp.sunrise >= 65) bonus += (lp.sunrise - 65) * 0.5;
    bonus = Math.min(16, Math.round(bonus));
  }
  score = Math.min(100, score + bonus);

  const looks = !!lp && (lp.cloudsea >= 62 || lp.sunrise >= 70);
  if (score < 62 && !looks) return null;

  const from = String(good[0].time || '');
  const to = String(good[good.length - 1].time || '');
  const sig = crypto.createHash('md5')
    .update('hike|' + C.ymd() + '|' + from + '|' + to + '|' + Math.round(score / 10)
      + '|' + (lp ? Math.round(lp.cloudsea / 10) + '_' + Math.round(lp.sunrise / 10) : '-'))
    .digest('hex').slice(0, 16);

  const bits = [`降水 ${avgPop}%`];
  if (tMin <= 0) bits.push('山顶 ' + tMin + '℃ 有结冰');
  if (lp && lp.cloudsea >= 55) bits.push(`云海 ${lp.cloudsea}%`);
  if (lp && lp.sunrise >= 65) bits.push(`日出可见 ${lp.sunrise}%`);
  return {
    from, to, score, avgPop, tMin, tMax,
    temp: tMax, text: '明早窗口',
    land: lp,
    reason: `明早 ${from}–${to} 适合上山：${bits.join('，')}`,
    sig,
  };
}

function buildMail(s, r) {
  if (r.hike) return buildHikeMail(s, r);
  const n = r.now;
  const city = s.name || r.bd.city || '当前地点';
  const title = r.warns.length
    ? `${r.warns[0].title || r.warns[0].type + r.warns[0].level}`
    : `${city}天气提醒`;
  const rows = [
    ['现在', `${n.temp}℃　${n.text || ''}　体感 ${n.feelsLike}℃`],
    ['风力', `${n.windDir || ''}${n.windScale || '-'} 级`],
    ['湿度', `${n.humidity}%`],
    ['能见度', `${n.vis} km`],
  ];
  if (r.days[0]) rows.push(['今日', `${r.days[0].text}　${r.days[0].tempMin}~${r.days[0].tempMax}℃`]);
  if (r.days[1]) rows.push(['明日', `${r.days[1].text}　${r.days[1].tempMin}~${r.days[1].tempMax}℃`]);

  const warnHtml = r.warns.length
    ? r.warns.map((w) => `<div style="background:#fff5f5;border-left:3px solid #e5484d;padding:10px 12px;border-radius:6px;margin-bottom:8px;font-size:13px;color:#8c1c1c">
<b>${esc(w.title || w.type)}</b><br><span style="opacity:.8">${esc(w.sender)}　${esc(w.pub)} 发布</span></div>`).join('')
    : '';

  const un = `${CFG.base}/api?unsub=${tok(s.id)}`;
  const html = shell(title,
    `<div style="font-size:15px;color:#4b7fc7;margin-bottom:14px">${esc(city)}${s.scenic === '1' ? '（景区）' : ''}</div>
${warnHtml}
<div style="background:#f6f8fb;border-radius:10px;padding:14px 16px;margin-bottom:14px">
${rows.map(([k, v]) => `<div style="display:flex;justify-content:space-between;padding:4px 0"><span style="color:#7c8a9c">${esc(k)}</span><span>${esc(v)}</span></div>`).join('')}
</div>
<div style="font-size:13.5px;color:#2b3a4d"><b>为什么提醒你：</b>${esc(r.reasons.join('、'))}</div>
${btn(CFG.base, '查看完整预报')}
<div style="margin-top:18px;font-size:12px;color:#93a1b3;border-top:1px solid #eef2f7;padding-top:12px">
不想再收到？<a href="${un}" style="color:#93a1b3">点此退订</a>
</div>`);

  const text = [
    `【${title}】`, `${city} ${n.temp}℃ ${n.text || ''}`,
    ...r.warns.map((w) => `预警：${w.title || w.type}（${w.sender} ${w.pub}）`),
    `提醒：${r.reasons.join('、')}`,
    `详情：${CFG.base}`, `退订：${un}`,
  ].join('\n');

  return { title, html, text };
}

/* 上山窗口邮件的版式：先给结论，再给这个窗口里的条件 */
function buildHikeMail(s, r) {
  const h = r.hike;
  const city = s.name || '景区';
  const title = `明早值得上山 · ${city}`;
  const rows = [
    ['窗口', h.from + '–' + h.to],
    ['气温', h.tMin + ' ~ ' + h.tMax + '℃（' + (s.elev || '') + ' m 处）'],
    ['降水概率', h.avgPop + '%'],
  ];
  if (h.land) {
    if (h.land.rise) rows.push(['日出', h.land.rise + '，可见度 ' + h.land.sunrise + '%']);
    if (h.land.cloudsea) rows.push(['云海', h.land.cloudsea + '%']);
  }
  rows.push(['适宜度', h.score + ' / 100']);
  const un = `${CFG.base}/api?unsub=${tok(s.id)}`;
  const html = shell(title,
    `<div style="font-size:15px;color:#4b7fc7;margin-bottom:14px">${esc(city)} · 上山窗口</div>
<div style="background:#f2f8ff;border-radius:10px;padding:14px 16px;margin-bottom:14px">
${rows.map(([k, v]) => `<div style="display:flex;justify-content:space-between;padding:4px 0"><span style="color:#7c8a9c">${esc(k)}</span><span>${esc(v)}</span></div>`).join('')}
</div>
<div style="font-size:13.5px;color:#2b3a4d"><b>为什么叫你：</b>${esc(r.reason)}</div>
${btn(CFG.base, '看看山上现在什么样')}
<div style="margin-top:18px;font-size:12px;color:#93a1b3;border-top:1px solid #eef2f7;padding-top:12px">
只想在值得上山时才收到信？这就是。不想再收到？<a href="${un}" style="color:#93a1b3">点此退订</a>
</div>`);
  const text = [
    `【${title}】`, r.reason,
    `气温 ${h.tMin}~${h.tMax}℃　降水 ${h.avgPop}%　适宜度 ${h.score}`,
    `详情：${CFG.base}`, `退订：${un}`,
  ].join('\n');
  return { title, html, text };
}

/* ---------- 巡检 ---------- */
let running = false;
async function tick() {
  if (running) return;
  running = true;
  try {
    const db = load();
    const act = db.subs.filter((s) => s.status === 'active');
    if (!act.length) return;

    const today = C.ymd();
    if (db.day.key !== today) db.day = { key: today, n: 0 };
    if (db.day.n >= CFG.dayCapGlobal) return;

    let checked = 0;
    const total = act.length;
    for (let i = 0; i < total && checked < CFG.batch; i++) {
      const s = act[(db.idx + i) % total];
      if (Date.now() - (s.lastCheck || 0) < CFG.checkGap) continue;
      s.lastCheck = Date.now();
      checked++;

      if (s.dayKey !== today) { s.dayKey = today; s.dayN = 0; }
      if (s.dayN >= CFG.dayCapPerSub) continue;
      if (Date.now() - (s.lastSent || 0) < CFG.cooldownH * 3600e3) continue;

      let r = null;
      try { r = await evaluate(s); } catch (e) { console.error('[mail] eval', e && e.message); }
      if (!r || r.sig === s.lastSig) continue;

      const m = buildMail(s, r);
      const sent = await mailgun({ to: s.email, subject: `【天气提醒】${m.title}`, text: m.text, html: m.html });
      if (sent.ok) {
        s.lastSent = Date.now();
        s.lastSig = r.sig;
        s.dayN++;
        db.day.n++;
        console.log('[mail] sent', s.email, s.name, m.title);
      } else {
        console.error('[mail] fail', s.email, sent.status, sent.msg);
      }
    }
    db.idx = (db.idx + checked) % Math.max(1, total);
    save(db);
  } catch (e) {
    console.error('[mail] tick', e && e.stack || e);
  } finally {
    running = false;
  }
}

function start() {
  if (!ready()) {
    console.log('[mail] 未配置 MAILGUN_KEY / MAILGUN_DOMAIN / SITE_BASE，邮件提醒已关闭');
    return;
  }
  setTimeout(() => { tick(); }, 60e3);
  setInterval(() => { tick(); }, CFG.tick);
  console.log('[mail] scheduler started, tick=' + (CFG.tick / 60000) + 'min');
}

/* ---------- 确认 / 退订页面 ---------- */
function page(title, body) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>html,body{margin:0;height:100%;background:radial-gradient(120% 100% at 50% 0%,#1b4470,#0d1f33 60%,#08131f);
color:#eaf2ff;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;
display:flex;align-items:center;justify-content:center;padding:24px}
.card{background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.14);border-radius:18px;
padding:30px 26px;max-width:420px;width:100%;text-align:center;backdrop-filter:blur(10px)}
h1{font-size:19px;margin:0 0 12px}p{font-size:14px;line-height:1.8;opacity:.85;margin:0 0 20px}
a.go{display:inline-block;background:linear-gradient(135deg,#6fb6ff,#2f6fd0);color:#fff;text-decoration:none;
padding:11px 28px;border-radius:22px;font-size:14px}</style></head>
<body><div class="card"><h1>${esc(title)}</h1><p>${body}</p>
<a class="go" href="${CFG.base}">回到天气站</a></div></body></html>`;
}

module.exports = { add, confirm, remove, findByToken, start, tick, ready, CFG, tok, load, save, mailgun, page, shell, btn, esc };