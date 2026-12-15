'use strict';
/* HTTP 入口：路由 + 静态托管 + ETag/304 + 闸门。无第三方依赖。 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const C = require('./core');
const { ckOf } = require('./ck');
const P = require('./providers');
const W = require('./weather');
const S = require('./scenic');
const SD = require('./scenicdb');
const R = require('./precip');
const SE = require('./search');
const PYS = require('./pysearch');
const AD = require('./admin');
const SCH = require('./scheduler');
const G = require('./gate');
const M = require('./mail');
const L = require('./ledger');
const TR = require('./trip');
const NW = require('./nowcast');
const NA = require('./nation');
const HST = require('./history');
const GEO = require('./geo');
const V = require('./visit');
const RV = require('./recent');
/* 用量记账：天地图瓦片数由前端上报进来（/api?tilehit=1），后台看板直接读同一份 */
const U = require('./usage');
const RD = require('./radar');

const PORT = parseInt(process.env.PORT || '80', 10);
const STATIC = process.env.STATIC_DIR || path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.map': 'application/json',
};

function send(res, code, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  res.writeHead(code, Object.assign({ 'Content-Length': buf.length }, headers));
  res.end(buf);
}

/* 天地图个人开发者默认 1 万次/天/服务，留 5% 余量在前端提前退让；
   部署者额度不一样时改 .env 里的 TD_DAILY_LIMIT */
function tdLimit() {
  const n = parseInt(process.env.TD_DAILY_LIMIT || '', 10);
  return n > 0 ? n : 10000;
}

function json(res, obj, status = 200, extra = {}) {
  const body = JSON.stringify(obj);
  const etag = '"' + crypto.createHash('md5').update(body).digest('hex').slice(0, 16) + '"';
  const headers = Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    ETag: etag,
    /* 接口一律不让浏览器/中间层缓存，命中与否只由服务端决定 */
    'Cache-Control': 'no-store, must-revalidate',
    'X-WX-Build': C.buildVer(),
    'X-WX-Cache': C.getStats().hit > 0 ? 'hit' : 'miss',
  }, extra);
  const inm = res.req.headers['if-none-match'] || '';
  if (status === 200 && inm.includes(etag)) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': headers['Cache-Control'] });
    return res.end();
  }
  send(res, status, body, headers);
}

function readBody(req) {
  return new Promise((resolve) => {
    if (req.method !== 'POST') return resolve('');
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => resolve(data));
    req.on('error', () => resolve(''));
  });
}

/* ---------- 静态资源 ---------- */
function serveStatic(req, res, pathname) {
  /* decodeURIComponent 遇到畸形百分号编码会抛 URIError（GET /% 就够）。
     这是同步异常，在请求回调里没人接，会直接带走整个进程；配 restart:always
     就是一条 curl 反复打断服务。兜住，回 400。 */
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch (e) {
    return send(res, 400, 'bad request');
  }
  if (rel === '/' || rel === '') rel = '/index.html';
  const full = path.join(STATIC, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!full.startsWith(STATIC)) return send(res, 403, 'forbidden');

  fs.stat(full, (err, st) => {
    if (err || !st.isFile()) {
      /* SPA 兜底 */
      const idx = path.join(STATIC, 'index.html');
      return fs.readFile(idx, (e2, buf) => {
        if (e2) return send(res, 404, 'not found');
        send(res, 200, buf, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
      });
    }
    fs.readFile(full, (e2, buf) => {
      if (e2) return send(res, 404, 'not found');
      const ext = path.extname(full).toLowerCase();
      const isHashed = /\/assets\//.test(full) || /-[A-Za-z0-9_]{8}\./.test(full);
      const cache = isHashed ? 'public, max-age=31536000, immutable'
        : (ext === '.html' || full.endsWith('sw.js')) ? 'no-cache' : 'public, max-age=3600';
      send(res, 200, buf, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': cache });
    });
  });
}

/* ---------- 查询串 ---------- */
function qs(url) {
  const u = new URL(url, 'http://x');
  const o = {};
  for (const [k, v] of u.searchParams) o[k] = v;
  return { q: o, u };
}

const pick = (q, k) => (q[k] === undefined ? '' : String(q[k]));
const has = (q, k) => q[k] !== undefined;
const esc2 = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* 景区名 → 基准海拔。表里只有几个大牌景区，键名常带「风景区」后缀（「黄山风景区」），
   而前端传来的可能是「黄山」——双向包含匹配一次，别让名字差一个字就丢掉基准海拔 */
function scenicBaseElev(name) {
  const q = String(name || '').trim();
  if (!q) return 0;
  const tb = S.scenicTable();
  if (tb[q] && tb[q].elev) return tb[q].elev;
  let best = '', bestLen = 0;
  for (const k of Object.keys(tb)) {
    const e = tb[k] && tb[k].elev;
    if (!e || k === q) continue;
    if (k.indexOf(q) >= 0 || q.indexOf(k) >= 0) {
      if (k.length > bestLen) { best = k; bestLen = k.length; }
    }
  }
  return best ? tb[best].elev : 0;
}

async function handleApi(req, res, q, rawQS) {
  /* parseLoc 不认 elev/scenic，这里统一补上，否则 curve/fused/chart/hourly/advice
     这些分支拿不到海拔，景区温度订正会静默失效 */
  const parseLocE = async (...a) => {
    const pl = await P.parseLoc(...a);
    if (pl) {
      const e = parseInt(pick(q, 'elev') || '0', 10) || 0;
      if (e > 0) pl.elev = e;
      const sc = String(pick(q, 'scenic') || '');
      if (sc && sc !== '0') {
        pl.scenic = true;
        /* scenic 既可能是 "1"（只有标记），也可能是景区名：拿到名字就能查到基准海拔 */
        if (sc !== '1') {
          pl.scenicName = sc;
          /* 表里的 elev 是「景区代表海拔」（山顶），只能当目标海拔用，
             绝不能当基准站海拔——否则 1860m 的山顶被当成山脚，订正直接归零 */
          const b = scenicBaseElev(sc);
          if (b > 0) pl.tableElev = b;
          pl.cn = S.scenicCn(sc) || '';
        }
      }
      /* 山脚海拔：前端传过来的 elev 若贴着它，就走「山脚实测站」这条路。
         scenic 常常只是 "1"（只有标记，没有名字），这一段必须放在外层按 name 兜底，
         否则山脚档永远走不到实测站，只能退回山顶顺推——黄山实测会高 2~3℃。 */
      if (pl.scenic && !pl.foot) {
        const nm = pl.scenicName || pick(q, 'name') || pl.name || '';
        const ft = S.scenicFoot ? S.scenicFoot(nm) : null;
        if (ft && Number(ft.elev) > 0) pl.foot = { name: ft.name || '山脚', elev: Number(ft.elev) };
      }
    }
    return pl;
  };

  /* ---- 前端运行时配置（只下发公钥，不含任何服务端密钥） ---- */
  if (has(q, 'cfg')) {
    return json(res, {
      code: '200',
      mapbox: process.env.MAPBOX_TOKEN || '',
      /* 天地图 tk（浏览器端 key）：配了就国内底图默认走天地图，没配就退回高德 */
      tianditu: process.env.TIANDITU_TK || '',
      /* 天地图今日已用瓦片数：瓦片是浏览器直连的，服务端看不到，只能靠前端逐片上报。
         配额按「服务」算（vec / cva 各一份），这里合并计数并留 5% 余量提前退让 */
      tdUsed: U.todayOf('tianditu'),
      tdLimit: tdLimit(),
      /* 气温/降水/风速三个色彩图层走 OpenWeatherMap 瓦片，key 和 mapbox 一样不下发就自动隐藏 */
      owm: process.env.OWM_KEY || '',
      mail: M.ready ? M.ready() : false,
      /* 站点身份：留空则前端不显示备案行、分享链接用当前域名。
         源码公开时不带任何部署者专属信息，谁部署谁自己填 */
      icp: process.env.SITE_ICP || '',
      siteUrl: process.env.SITE_URL || '',
    }, 200, { 'Cache-Control': 'public, max-age=120' });
  }

  /* ---- 天地图瓦片用量上报（前端每攒一批报一次，返回今日累计供熔断用） ---- */
  if (has(q, 'tilehit')) {
    return new Promise((resolve) => {
      if (req.method !== 'POST') return resolve(json(res, { ok: 0, msg: '需要 POST' }, 405));
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 512) req.destroy(); });
      req.on('end', () => {
        let n = 0;
        try {
          const o = JSON.parse(body || '{}');
          n = Math.max(0, Math.min(2000, Math.round(Number(o.ok) || 0)));
        } catch (e) { /* 坏包就当 0：记账不能报错 */ }
        if (n) U.bump('https://t0.tianditu.gov.cn/vec_w/wmts', n);
        const used = U.todayOf('tianditu');
        const limit = tdLimit();
        resolve(json(res, {
          ok: 1, used, limit,
          left: Math.max(0, limit - used),
          /* 前端据此决定下一次还要不要用天地图 */
          full: used >= Math.floor(limit * 0.95),
        }));
      });
    });
  }

  /* ---- 地点名反查：收藏 / 列表里避免出现「未命名」 ---- */
  if (has(q, 'label')) {
    const raw = String(pick(q, 'pts') || pick(q, 'label') || '');
    const map = {};
    for (const one of raw.split('|').slice(0, 8)) {
      const k = one.trim();
      if (!/^-?[0-9.]+,-?[0-9.]+$/.test(k)) continue;
      const lk = 'label:' + k;
      const hit = C.cacheRead(lk);
      if (hit) { map[k] = hit.data; continue; }
      try {
        const c = await P.qwCity(k);
        if (c && c.city) { map[k] = c.city; C.cacheWrite(lk, c.city, 604800); }
      } catch (e) { /* 单个失败不影响其它 */ }
    }
    return json(res, { code: '200', map }, 200, { 'Cache-Control': 'public, max-age=3600' });
  }

  /* ---- 预报准确率账本：三家日高低温的滚动误差 ---- */
  if (has(q, 'ledger')) {
    return json(res, L.report(), 200, { 'Cache-Control': 'public, max-age=60' });
  }

  /* ---- 邮件确认 / 退订：走邮件里的链接，不参与人机闸门 ---- */
  if (has(q, 'confirm')) {
    const r = M.confirm(pick(q, 'confirm'));
    const html = M.page(r.ok ? (r.again ? '已经确认过了' : '订阅已生效') : '确认失败',
      r.ok ? `${r.s && r.s.name ? esc2(r.s.name) + ' 的' : ''}天气提醒已开启，出现突变或气象预警时会发到这个邮箱。` : esc2(r.msg));
    return send(res, 200, html, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  }

  if (has(q, 'unsub')) {
    const r = M.remove(pick(q, 'unsub'));
    const html = M.page(r.ok ? '已退订' : '退订失败',
      r.ok ? `${r.s && r.s.name ? esc2(r.s.name) + ' 的' : ''}天气提醒已停止，不会再收到邮件。` : esc2(r.msg));
    return send(res, 200, html, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  }

  /* ---- 全国天气格点：给「全国」页的热力底图，30 分钟缓存 ---- */
  if (has(q, 'nation')) {
    /* 过期缓存也先给出去，后台再续；只有连缓存都没有时才可能返回 503 */
    if (q.force) await NA.build(true);          /* 用户主动点「刷新」：允许强行抓一次（内部有 5 分钟防抖） */
    const g = await NA.get(15000);
    if (!g) {
      const qs = NA.quotaBlocked();
      const hrs = qs ? Math.max(1, Math.round(qs / 3600)) : 0;
      return json(res, {
        code: '503',
        quota: !!qs,
        msg: qs ? `今日格点额度已用完，约 ${hrs} 小时后自动恢复` : '格点数据暂时取不到，稍后点刷新重试',
        retry: 1,
      }, 503);
    }
    const out = Object.assign({ code: '200' }, g)
    /* 地图页只要当前场：帧数据（12 帧 × 375 点 × 3 场）占响应体 84%，按需再要 */
    if (String(q.frames || '') === '0') { delete out.frames; delete out.hours; }
    /* 全国图的时间轴动画一次只播一层：把 12 帧瘦成只要这一个场，
       响应体从 200KB 掉到 20KB 出头，别让地球另一头的气温场白占带宽 */
    const anim = String(q.anim || '')
    if (anim && out.frames) {
      const keep = anim === 'rain' ? 'precip' : anim === 'snow' ? 'snow' : anim === 'cloud' ? 'cloud' : ''
      if (keep) {
        out.frames = out.frames.map((f) => ({ [keep]: f[keep] || null }))
        out.anim = keep
      }
    }
    out.ttl = NA.TTL              /* 让前端文案跟着真实缓存周期（4h15m）走 */
    const cc = g.stale ? 'public, max-age=60' : 'public, max-age=600';
    return json(res, out, 200, { 'Cache-Control': cc });
  }

  /* ---- 逆查行政区：全国图上点一个点，反查所在县（输入 GCJ-02，返回 WGS-84 坐标） ---- */
  /* ---- 天气地图用的全国格点（气温 / 降水 / 风速三场） ---- */
  if (has(q, 'wxf')) {
    const g = await NA.get(12000);
    if (!g) return json(res, { code: '503', msg: '格点数据暂时取不到' }, 503);
    return json(res, {
      code: '200',
      rows: g.rows, cols: g.cols, step: g.step,
      lat0: g.lat0, latMin: g.latMin, lon0: g.lon0,
      temp: g.temp, precip: g.precip, wind: g.wind || null,
      /* 和 frames 里的 snowfall 同源（都是 cm/h）；原先用 snowDay（日累计）量纲对不上，
         云量用 || 会把真实的 0 变成 null，晴空判不出来 */
      snow: g.snow ?? null, cloud: g.cloud ?? null,
      /* 动画帧：hours 为 UTC 秒级时刻，frames[h]={temp,precip,wind}。老缓存没有这两项，前端自动退回单帧 */
      hours: g.hours || null, frames: g.frames || null,
      ok: g.ok, total: g.total, t: g.t, stale: !!g.stale,
    }, 200, { 'Cache-Control': 'public, max-age=600' });
  }

  if (has(q, 'geo')) {
    const v = String(q.geo || '').split(',');
    const lat = Number(v[0]);
    const lon = Number(v[1]);
    if (!isFinite(lat) || !isFinite(lon)) return json(res, { code: '400', msg: 'geo 需要 lat,lng' }, 400);
    const r = GEO.nearest(lat, lon, 260);
    if (!r) return json(res, { code: '404', msg: '这里找不到对应行政区' }, 404);
    /* 顺手看看附近有没有 A 级景区：用户站在景区门口时，区县级天气和现场的
       海拔差能到 5~10℃，只报「某某区」等于没说。候选项交给前端提示，不自动切换。 */
    let near = [];
    try { near = SD.nearby(lat, lon, 8, 3); } catch (e) { near = []; }
    return json(res, Object.assign({ code: '200' }, r, near.length ? { nearby: near } : {}), 200, { 'Cache-Control': 'public, max-age=86400' });
  }

  /* 版本握手：前端开机先问一句，指纹变了就清本地缓存，保证看到的是最新部署 */
  if (has(q, 'ping')) {
    return json(res, { code: '200', ver: C.buildVer(), t: Date.now() });
  }

  /* ---- 闸门 ---- */
  const ip = G.ipOf(req);
  const pass = G.hasPass(req);

  if (has(q, 'turnstile')) {
    const body = await readBody(req);
    let token = pick(q, 'token');
    if (!token && body) {
      try { token = new URLSearchParams(body).get('token') || ''; } catch (e) {}
    }
    if (await G.verifyTurnstile(token, ip)) {
      G.clearBlock(ip);
      res.setHeader('Set-Cookie', G.issuePass(req));
      return json(res, { ok: 1 });
    }
    return json(res, { ok: 0, msg: '验证未通过，请重试' }, 403);
  }

  if (has(q, 'gate')) {
    if (pass) return json(res, { ok: 1, pass: 1, ip });
    let until = G.blockedUntil(ip);
    let n;
    if (!until) {
      n = G.hit(ip, 'page', G.GATE.burst_win);
      if (n > G.GATE.page_limit) { G.block(ip); until = G.blockedUntil(ip); }
    }
    if (until) {
      return json(res, { ok: 0, challenge: 1, until, sitekey: G.GATE.site_key, ip });
    }
    return json(res, { ok: 1, left: n !== undefined ? Math.max(0, G.GATE.page_limit - n) : G.GATE.page_limit, ip });
  }

  if (!pass) {
    const nApi = G.hit(ip, 'api', G.GATE.burst_win);
    if (nApi > G.GATE.api_limit) G.block(ip);
  }
  if (!pass && G.blockedUntil(ip)) {
    return json(res, {
      code: 'challenge', challenge: 1, until: G.blockedUntil(ip),
      sitekey: G.GATE.site_key, msg: '访问过于频繁，请完成人机验证',
    }, 429);
  }

  /* ---- 邮件订阅 ---- */
  if (has(q, 'subscribe')) {
    const body = await readBody(req);
    const f = new URLSearchParams(body || '');
    const email = String(f.get('email') || pick(q, 'email') || '').trim();
    const pl = await parseLocE(
      pick(q, 'location') || String(f.get('location') || ''),
      pick(q, 'lat') || String(f.get('lat') || ''),
      pick(q, 'lon') || String(f.get('lon') || ''),
      pick(q, 'hf') || String(f.get('hf') || ''),
      pick(q, 'name') || String(f.get('name') || ''),
      pick(q, 'scenic') || String(f.get('scenic') || '')
    );
    if (!pl) return json(res, { code: '400', msg: '地点参数不合法' }, 400);

    /* body 里的 elev/scenic/name 也要落进 pl：parseLocE 只读 query，
       只看 query 时订阅链路拿不到海拔与景区名，高差订正等于没生效。 */
    const bodyScenic = String(f.get('scenic') || pick(q, 'scenic') || '');
    const bodyName = String(f.get('name') || pick(q, 'name') || '');
    const bodyElev = parseInt(f.get('elev') || '0', 10) || 0;
    if (bodyElev > 0) pl.elev = bodyElev;
    if (bodyScenic && bodyScenic !== '0') {
      pl.scenic = true;
      if (bodyScenic !== '1' && !pl.scenicName) {
        pl.scenicName = bodyScenic;
        const b = scenicBaseElev(bodyScenic);
        if (b > 0) pl.tableElev = b;
        pl.cn = S.scenicCn(bodyScenic) || '';
      }
    }
    if (pl.scenic && !pl.foot) {
      const nm = pl.scenicName || bodyName || pl.name || '';
      const ft = S.scenicFoot ? S.scenicFoot(nm) : null;
      if (ft && Number(ft.elev) > 0) pl.foot = { name: ft.name || '山脚', elev: Number(ft.elev) };
    }

    const opt = {
      alert: String(f.get('alert') || '1') !== '0',
      warn: String(f.get('warn') || '1') !== '0',
      hike: String(f.get('hike') || '1') !== '0',
      elev: parseInt(f.get('elev') || '0', 10) || 0,
      // 用户在「你已经订过这个地点」的提示上点了「仍然订阅」，跳过历史去重
      force: String(f.get('force') || pick(q, 'force') || '') === '1',
    };
    const r = M.add(email, pl, opt);
    if (!r.ok) return json(res, { code: '400', msg: r.msg }, 400);

    /* 订过就不入队，也不发确认信，只回一句提示让前端显示 */
    if (r.dup) {
      return json(res, { code: '200', dup: 1, days: r.days, again: 1, msg: r.msg });
    }

    if (!r.pending) {
      const link = M.CFG.base + '/api?confirm=' + r.token;
      const un = M.CFG.base + '/api?unsub=' + r.token;
      const city = pl.name || '这个地点';
      const html = M.page ? null : null;
      const mail = {
        to: email,
        subject: `【确认订阅】${city}天气提醒`,
        text: `你正在为「${city}」订阅 MJJer 天气提醒。\n\n请点开下面链接完成确认：\n${link}\n\n如果不是你操作的，忽略本邮件即可。\n退订：${un}`,
        html: `<div style="font-family:-apple-system,'PingFang SC',sans-serif;max-width:520px;margin:0 auto;padding:24px">
<div style="background:linear-gradient(135deg,#2f6fd0,#1b4470);color:#fff;border-radius:14px;padding:18px 22px">
<div style="font-size:12px;opacity:.8;letter-spacing:.12em">MJJer-AI 天气站</div>
<div style="font-size:18px;font-weight:600;margin-top:6px">确认订阅 ${city} 的天气提醒</div></div>
<div style="background:#fff;border:1px solid #e8eef6;border-top:0;border-radius:0 0 14px 14px;padding:20px 22px;font-size:14px;line-height:1.8;color:#243040">
<p style="margin:0 0 14px">点下面的按钮完成确认，之后当<b>天气突变</b>或<b>当地气象台发布预警</b>时，会给你发一封邮件。</p>
<div style="margin:20px 0"><a href="${link}" style="display:inline-block;background:#2f6fd0;color:#fff;text-decoration:none;padding:11px 26px;border-radius:10px">确认订阅</a></div>
<p style="font-size:12.5px;color:#8b98a9;margin:0">如果不是你操作的，忽略本邮件即可，不会有任何影响。</p>
</div></div>`,
      };
      const sent = await M.mailgun(mail);
      if (!sent.ok) return json(res, { code: 'FAIL', msg: '确认邮件发送失败，请稍后重试' }, 500);
    }
    return json(res, { code: '200', msg: r.msg || '确认邮件已发送，请查收（含垃圾箱）' });
  }

  /* ---- 批量预警 ---- */
  if (has(q, 'warns')) {
    const pts = pick(q, 'pts');
    const out = { code: '200', map: {} };
    for (const one of pts.split('|').slice(0, 8)) {
      const key = one.trim();
      if (!key || !/^-?[0-9.]+,-?[0-9.]+$/.test(key)) continue;
      const pl = await parseLocE(key, '', '', '', '', '0');
      if (!pl) continue;
      const w = await W.warning(pl);
      out.map[key] = w.list || [];
    }
    return json(res, out);
  }

  const locArgs = () => [pick(q, 'location'), pick(q, 'lat'), pick(q, 'lon'), pick(q, 'hf'), pick(q, 'name'), pick(q, 'scenic')];

  if (has(q, 'warn')) {
    const pl = await parseLocE(...locArgs());
    if (!pl) return json(res, { code: '400', msg: 'bad location' });
    return json(res, await W.warning(pl));
  }

  /* 历史距平：今年这一段 vs 常年同期（ERA5，缓存 30 天） */
  if (has(q, 'hist')) {
    return json(res, await HST.build(pick(q, 'lat'), pick(q, 'lon')));
  }

  if (has(q, 'extra')) {
    const pl = await parseLocE(...locArgs());
    if (!pl) return json(res, { code: '400', msg: 'bad location' });
    return json(res, await W.extra(pl));
  }

  /* ---- 临近降水播报：5 分钟粒度，只覆盖未来 2 小时 ---- */
  if (has(q, 'nowcast')) {
    const pl = await parseLocE(...locArgs());
    if (!pl) return json(res, { code: '400', msg: 'bad location' });
    const el = parseInt(pick(q, 'elev') || '0', 10) || 0;
    const out = await NW.run(pl, el);
    return json(res, out, out.code === '200' ? 200 : 503, { 'Cache-Control': 'public, max-age=120' });
  }

  if (has(q, 'precip')) {
    const a = locArgs();
    a[5] = '0';
    const pl = await parseLocE(...a);
    if (!pl) return json(res, { code: '400', msg: 'bad location' });
    return json(res, await R.precip(pl, parseInt(pick(q, 'elev') || '0', 10) || 0));
  }

  if (has(q, 'hydro')) {
    const a = locArgs();
    a[5] = '0';
    const pl = await parseLocE(...a);
    if (!pl) return json(res, { code: '400', msg: 'bad location' });
    return json(res, await R.hydro(pl.lat, pl.lon, parseInt(pick(q, 'elev') || '0', 10) || 0));
  }

  /* ---- 最近访问（服务端留存，匿名 cookie 识别，跨端同步） ---- */
  if (has(q, 'recent')) {
    const rv = RV.identify(req);
    const ck = rv.fresh ? { 'Set-Cookie': RV.cookieHeader(rv.vid, req) } : {};
    const act = pick(q, 'recent');
    if (act === 'clear') return json(res, { code: '200', recent: RV.clear(rv.vid) }, 200, ck);
    if (act === 'remove') return json(res, { code: '200', recent: RV.remove(rv.vid, pick(q, 'loc')) }, 200, ck);
    return json(res, { code: '200', recent: RV.list(rv.vid) }, 200, ck);
  }

  /* ---- 今日访客（按 IP 去重，一天一清） ---- */
  if (has(q, 'visit')) {
    const v = V.hit(ip, req.headers['user-agent']);
    if (!v) return json(res, { code: '200', today: 0, you: 0, off: 1 }, 200, { 'Cache-Control': 'no-store' });
    return json(res, Object.assign({ code: '200' }, v), 200, { 'Cache-Control': 'no-store' });
  }

  /* ---- IP 定位 ----
   * 三级精度：三家常备库投票 → 票不一致时用 UAPI 当裁判（1 积分，仅异常时）→ 最后用本地区划库把坐标钉到市/县中心。
   * 之所以要最后一步：ipinfo/ipwho 给的常是省会或运营商机房城市中心点（偏差几十到几百公里），
   * 而「南京」这个名字是准的，本地区划库能给出南京对应的准确坐标。
   */
  if (has(q, 'ipgeo')) {
    const pub = /^(?!10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip) && ip !== '::1' ? ip : '';
    const ck = 'ipgeo7:' + C.md5((pub || 'self') + (has(q, 'hd') ? ':hd' : ''));
    const hit = C.cacheRead(ck);
    if (hit) return json(res, hit.data);

    const norm = (x) => String(x || '').replace(/(市|地区|自治州|盟|县|区)$/, '').trim();
    const [r1, r2, r3] = await Promise.all([
      C.httpJson(`http://ip-api.com/json/${pub}?lang=zh-CN&fields=status,country,regionName,city,lat,lon,isp`, 1800),
      C.httpJson(`https://ipinfo.io/${pub}/json`, 2500),
      C.httpJson(`https://ipwho.is/${pub}?lang=zh-CN`, 2500),
    ]);

    const cands = [];
    if (r1 && r1.status === 'success' && r1.lat) {
      cands.push({ src: 'ip-api', city: r1.city || '', region: r1.regionName || '', country: r1.country || '', lat: C.rd(r1.lat, 2), lon: C.rd(r1.lon, 2), isp: r1.isp || '' });
    }
    if (r2 && r2.loc && String(r2.loc).includes(',')) {
      const pp = String(r2.loc).split(',');
      cands.push({ src: 'ipinfo', city: r2.city || '', region: r2.region || '', country: r2.country || '', lat: C.rd(pp[0], 2), lon: C.rd(pp[1], 2), isp: r2.org || '' });
    }
    if (r3 && r3.latitude) {
      cands.push({ src: 'ipwho', city: r3.city || '', region: r3.region || '', country: r3.country || '', lat: C.rd(r3.latitude, 2), lon: C.rd(r3.longitude, 2), isp: (r3.connection && r3.connection.isp) || '' });
    }

    /* 城市名归票 */
    const vote = () => {
      const tally = {};
      cands.forEach((c) => {
        const k = norm(c.city) || norm(c.region) || '-';
        (tally[k] = tally[k] || []).push(c);
      });
      const keys = Object.keys(tally).sort((a, b) => tally[b].length - tally[a].length);
      return { tally, top: keys[0], n: keys.length, best: tally[keys[0]] || [] };
    };
    let v = vote();

    /* 三家里没有两家说同一个地名 → 请 UAPI 当裁判（它只在国内 IP 上花钱，一天几毛钱量级） */
    if ((v.n > 1 || !v.best.length) && pub) {
      const u = await P.uapiIp(pub).catch(() => null);
      if (u && (u.city || u.province)) {
        cands.push({ src: 'uapi', city: u.city, region: u.province, country: '中国', lat: u.lat, lon: u.lon, isp: u.isp });
        v = vote();
      }
    }

    if (!cands.length) {
      console.log('[ipgeo] fail ip=' + ip + ' pub=' + pub + ' r1=' + JSON.stringify(r1 && r1.status) + ' r2=' + JSON.stringify(r2 && r2.city) + ' r3=' + JSON.stringify(r3 && r3.success));
      return json(res, { code: 'FAIL', msg: 'IP 定位不可用' });
    }

    /* 多家说法不一致、又没人拿到 2 票时，先看谁「名实相符」：
       城市名能在全国区划库里定到，且它给的坐标离那座城不超过 100km，就算自洽，信它。
       以前这条一律信 ip-api，结果 ip-api 把「无为」的坐标丢到泰国北部，
       名字和坐标分家，页面就报了外国的温度。都不自洽才退回老规则（信 ip-api）。 */
    let best = v.best;
    if (best.length === 1 && cands.length > 1 && v.n > 1) {
      const selfConsistent = (c) => {
        if (!c.city) return false;
        try {
          const g = GEO.byCity(c.city, '');
          if (!g || !g.wgs) return false;
          return GEO.dist2(g.wgs.lat, g.wgs.lon, c.lat, c.lon) <= 100;
        } catch (e) { return false; }
      };
      const good = cands.filter(selfConsistent);
      if (good.length) {
        /* 自洽的不止一家时，取说同一个地名的那组（相当于重新投票，票少的那组不要） */
        const grp = good.filter((c) => norm(c.city) === norm(good[0].city));
        best = grp.length ? grp : [good[0]];
      } else {
        best = [cands.find((c) => c.src === 'ip-api') || cands[0]];
      }
    }
    const city = best.find((c) => c.city) ? best.find((c) => c.city).city : '';
    const region = best[0].region || '';
    let lat = C.rd(best.reduce((a, c) => a + c.lat, 0) / best.length, 2);
    let lon = C.rd(best.reduce((a, c) => a + c.lon, 0) / best.length, 2);

    /* 用本地区划库把坐标钉到该市（能找到县就县）的中心，抵消 IP 库「省中心/机房点」的偏差 */
    let fix = null;
    try {
      if (city) fix = GEO.byCity(city, region);
      if (!fix && norm(region).length >= 2 && norm(region) !== norm(city)) fix = GEO.byCity(region, '');
    } catch (e) { /* 校正失败就用 IP 库原坐标 */ }
    /* 高精度模式（用户手点定位 / 刷新按钮）才花 2 积分问 UAPI 要区县：
       它给 city_code 就是 adcode（110105 = 朝阳区），直接查本地库最准。
       自动化首屏不开这一档——移动网络 IP 天天换，那样一个月的额度几天就烧完了。 */
    let fine = null;
    if (pub && has(q, 'hd')) {
      const uc = await P.uapiIp(pub, true).catch(() => null);
      if (uc && uc.cityCode) {
        const g = GEO.byAdcode(uc.cityCode);
        if (g) fine = g;
      }
    }
    if (fine) fix = fine;
    const hdHit = !!fine;

    /* IP 库的常见病：地名说「无为」，坐标却丢在香港机房（运营商跨境出口 + 库字段不同步）。
       这时 byCity(city, region) 因省份对不上返回 null，坐标原样带出去，
       页面标题写着「芜湖 · 无为」、温度却是香港的 22℃。名字能在全国区划库里定到、
       且与原坐标差出 100km 以上，就按名字把坐标钉回去。 */
    if (!fix && city && /[\u4e00-\u9fa5]{2}/u.test(city)) {
      try {
        const g2 = GEO.byCity(city, '');
        if (g2 && g2.wgs && isFinite(g2.wgs.lat) && isFinite(g2.wgs.lon)) {
          const d = GEO.dist2(g2.wgs.lat, g2.wgs.lon, lat, lon);
          if (d > 100) fix = g2;
        }
      } catch (e) { /* 兜底失败就维持原坐标 */ }
    }

    if (fix && fix.wgs && isFinite(fix.wgs.lat) && isFinite(fix.wgs.lon)) {
      lat = fix.wgs.lat;
      lon = fix.wgs.lon;
    }

    const out = {
      code: '200',
      lat, lon,
      city: (fix && fix.city) || city || '',
      name: (fix && fix.county) || city || '',
      region: (fix && fix.province) || region || '',
      country: best[0].country || '中国',
      source: best.map((c) => c.src).join('+'),
      agree: best.length,
      total: cands.length,
      ip: pub || 'self',
      isp: best[0].isp || '',
      adcode: (fix && fix.adcode) || '',
      fixed: !!fix,
      /* 只有 hd 档（UAPI 的 city_code）才敢自称区县级；免费档那些「东城」「朝阳」是 IP 库自己猜的，
         同城之内无所谓，但标签得诚实 */
      precision: hdHit ? 'district' : (fix ? 'city' : 'coarse'),
      accuracy: hdHit ? 'district' : (fix ? 'city' : 'city-wide'),
    };
    C.cacheWrite(ck, out, 21600);
    return json(res, out);
  }

  /* ---- 太阳时刻 ---- */
  if (has(q, 'sun')) {
    const lat = pick(q, 'lat') ? parseFloat(pick(q, 'lat')) : 30.135;
    const lon = pick(q, 'lon') ? parseFloat(pick(q, 'lon')) : 118.163;
    const elev = pick(q, 'elev') ? parseFloat(pick(q, 'elev')) : 0;
    const day = pick(q, 'date') ? pick(q, 'date').replace(/[^0-9-]/g, '') : C.ymd();
    const s = S.sun(lat, lon, day, elev);
    return json(res, { code: s ? '200' : 'FAIL', date: day, lat, lon, elev, sun: s });
  }

  /* ---- 景区 ---- */
  if (has(q, 'landscape')) {
    const out = await S.landscapeData({
      lat: pick(q, 'lat'), lon: pick(q, 'lon'), name: pick(q, 'name'),
      elev: pick(q, 'elev'), location: pick(q, 'location'), ai: has(q, 'ai'),
      /* 父景区名（前端点子景点时带过来）：三个「金顶」靠它分清是谁家的 */
      parent: pick(q, 'scenic'),
    });
    return json(res, out);
  }

  /* ---- 行程窗口：未来 10 天哪几天值得上山 ---- */
  if (has(q, 'trip')) {
    const out = await TR.compute({
      name: pick(q, 'name') || pick(q, 'trip'),
      lat: pick(q, 'lat'), lon: pick(q, 'lon'), elev: pick(q, 'elev'),
    });
    return json(res, out);
  }

  if (has(q, 'scenicai')) {
    return json(res, await S.scenicAiOnly({ lat: pick(q, 'lat'), lon: pick(q, 'lon'), name: pick(q, 'name'), elev: pick(q, 'elev') }));
  }

  /* 湖温周报：定时任务把结果写 /data/lake-insight.json，这里只读最新一份 */
  if (has(q, 'lakeinsight')) {
    return json(res, require('./jobs/lake-insight').latest() || { code: 'EMPTY' });
  }

  /* 账本点查：按名字或坐标看某个水体最近的逐日记录。
     主要给两类场景用：库外湖泊（滇池、洱海）在站内还没有景区页，只能从这里看到数据；
     以及排查「某湖水温为什么是这个数」时直接看原始递推过程。 */
  if (has(q, 'laketemp')) {
    const nm = pick(q, 'name');
    const lt = pick(q, 'lat');
    const ln = pick(q, 'lon');
    const DBk = require('./lakedb');
    const lake = nm ? DBk.lakeByName(nm) : (lt && ln ? DBk.lakeNear(parseFloat(lt), parseFloat(ln)) : null);
    if (!lake) return json(res, { code: 'NOT_FOUND', name: nm || (lt + ',' + ln) });
    return json(res, {
      code: '200',
      name: lake.name, lat: lake.lat, lon: lake.lon, elev: lake.elev,
      tWater: lake.t_water, at: lake.t_water_at,
      days: DBk.recentDaily(lake.id, 15),
    });
  }

  if (has(q, 'search')) {
    return json(res, await SE.search(pick(q, 'search')));
  }

  /* 拼音联想：只认纯字母，中文走上面的 search，两条路不交叉 */
  if (has(q, 'py')) {
    const kw = String(pick(q, 'py') || '').trim();
    if (!PYS.isPinyin(kw)) return json(res, { code: '200', list: [] });
    return json(res, PYS.search(kw, 8));
  }

  if (has(q, 'curve')) {
    const pl = await parseLocE(...locArgs());
    if (!pl) return json(res, { code: 'BAD_LOCATION' });
    const c = await W.curve(pl);
    return json(res, c || { code: 'FAIL' });
  }

  if (has(q, 'fused')) {
    const pl = await parseLocE(...locArgs());
    if (!pl) return json(res, { code: 'BAD_LOCATION' });
    const nT = pick(q, 'nowT') !== '' ? parseFloat(pick(q, 'nowT')) : null;
    const f = await W.fused(pl, nT);
    return json(res, f || { code: 'FAIL' });
  }

  if (has(q, 'compare')) {
    const pl = await parseLocE(...locArgs());
    if (!pl) return json(res, { code: 'BAD_LOCATION' });
    const c = await W.curve(pl);
    if (!c) return json(res, { code: 'FAIL' });
    const r = await W.compare(pl, c);
    if (!r) return json(res, { code: 'FAIL' });
    return json(res, { code: '200', text: r.text, stat: r.stat, tokens: r.tokens });
  }

  if (has(q, 'advice')) {
    const pl = await parseLocE(...locArgs());
    if (!pl) return json(res, { code: 'BAD_LOCATION', msg: '位置参数不合法' });
    const b = await W.bundle(pl);
    const a = await W.advice(pl, b, pl.name || '');
    if (!a) return json(res, { code: 'FAIL' });
    return json(res, { code: '200', text: a.text, alerts: a.alerts, tokens: a.tokens });
  }

  if (has(q, 'hourly')) {
    const pl = await parseLocE(...locArgs());
    if (!pl) return json(res, { code: 'BAD_LOCATION', msg: '位置参数不合法' });
    return json(res, await W.hourly(pl));
  }

  if (has(q, 'chart')) {
    const pl = await parseLocE(...locArgs());
    if (!pl) return json(res, { code: 'BAD_LOCATION', msg: '位置参数不合法' });
    return json(res, await W.chart(pl, parseInt(pick(q, 'range') || '7', 10) || 7));
  }

  /* ---- 默认：实况 + 三日 ---- */
  const location = pick(q, 'location').trim();
  let hfKey = pick(q, 'hf').trim();
  let lon, lat, loc;
  /* 前端旧版坐标缺项会拼出 "NaN,31.30"：不匹配下面那条正则，就会掉进和风的
     关键词查询里被当成地名模糊匹配（实测回来一个泰国「楠市」），
     于是页面标题是芜湖无为、气温却是外国的。
     只精确拦「逗号坐标里某一段是 NaN」，不能用 /nan/ 子串——
     否则 Nanjing/Nanning/Nantong 这类拼音地名会被一起误杀。 */
  const locSegs = location.split(',');
  const isNanSeg = (v) => /^nan$/i.test(String(v == null ? '' : v).trim());
  if (isNanSeg(location) || (locSegs.length === 2 && locSegs.some(isNanSeg))) {
    return json(res, { code: 'BAD_LOCATION', msg: '位置参数不合法' });
  }
  if (/^-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(location)) {
    const p = location.split(',');
    lon = C.rd(parseFloat(p[0]), 2);
    lat = C.rd(parseFloat(p[1]), 2);
    loc = lon + ',' + lat;
  } else {
    const g = await C.httpJson(`https://${C.CFG.qweather.geo}/v2/city/lookup?location=${encodeURIComponent(location)}&key=${C.CFG.qweather.key}&number=1`, 1200);
    if (!g || !g.location || !g.location[0] || !g.location[0].lon) {
      return json(res, { code: 'BAD_LOCATION', msg: '位置参数不合法' });
    }
    lon = C.rd(C.num(g.location[0].lon), 2);
    lat = C.rd(C.num(g.location[0].lat), 2);
    loc = lon + ',' + lat;
  }
  let elevQ = parseInt(pick(q, 'elev') || '0', 10) || 0;
  const scenicQ = pick(q, 'scenic');
  const isScenic = !!(scenicQ && scenicQ !== '0' && scenicQ !== 'false');
  /* 景区名 → 景区基准海拔。有了它，景区整体页直接用华风点位原值，
     具体景点只按海拔差做增量，不再整条曲线推倒重算 */
  let baseElev = 0, tableElev = 0;
  /* scenic 可能只是标记「1」而为空名（收藏项就是这种），此时用 name 回查景区表，
     否则拿不到代表海拔和景区站代码，主卡会退回纯推算，与景区页剖面打架 */
  const scenicKey = (scenicQ && scenicQ !== '1' && scenicQ !== 'true') ? scenicQ : (pick(q, 'name') || '');
  if (isScenic && scenicKey) tableElev = scenicBaseElev(scenicKey);
  /* 没传 elev 时用景区代表海拔兜底，保证一定有目标海拔 */
  if (isScenic && !(elevQ > 0) && tableElev > 0) elevQ = tableElev;
  const resv = await W.bundle({
    loc, lat, lon, hf: hfKey,
    /* 缓存键必须带「是不是景区」这一维：同一坐标（2 位小数 ≈1km）的城市请求与景区请求
       走的是两条口径（景区走彩云点位/山脚档，城市走华风网格），共用一个键会互相串值。
       baseElev 目前恒为 0（仍保留位，等它真有值时不至于丢维度） */
    /* 键统一走 ckOf：五维写全，少一维就抛错，不再手拼 */
    ck: ckOf({ loc, elev: elevQ, scenic: isScenic, hf: hfKey, hour: null, base: baseElev }),
    name: pick(q, 'name') || undefined,
    scenic: isScenic,
    scenicName: isScenic && scenicQ !== '1' ? scenicQ : '',
    baseElev,
    tableElev,
    cn: isScenic && scenicKey ? S.scenicCn(scenicKey) : '',
    /* 山脚海拔：elev 贴着它就走「山脚实测站」（屯溪这类站测的正是山脚） */
    foot: isScenic && scenicKey ? S.scenicFoot(scenicKey) : null,
    elev: elevQ,
  });
  /* 「你在 XX 附近」入口：只在裸坐标（定位来的）请求里算，收藏 / 分享 / 景区页一律不动。
     全表只有 2570 行且走粗框 SQL 预筛，单次 <1ms，不需要额外缓存 */
  let out = resv;
  if (!isScenic && !hfKey && !pick(q, 'name') && isFinite(lat) && isFinite(lon)) {
    try {
      const nr = SD.nearby(lat, lon, 8, 3);
      if (nr.length) out = Object.assign({}, resv, { nearby: nr });
    } catch (e) { /* 附近景区算不出来不影响主流程 */ }
  }
  /* 记录本次访问到服务端历史（匿名 cookie 识别；失败不影响天气出数） */
  try {
    const rv = RV.identify(req);
    const recent = RV.record(rv.vid, {
      loc, lat, lon, name: pick(q, 'name'),
      scenic: isScenic, elev: elevQ, hf: hfKey, level: '',
    }, req.headers['user-agent']);
    if (recent) out = Object.assign({}, out, { recent });
    if (rv.fresh) res.setHeader('Set-Cookie', RV.cookieHeader(rv.vid, req));
  } catch (e) { /* 历史记账失败静默 */ }
  return json(res, out);
}

const API_KEYS = ['ping', 'hist', 'nation', 'geo', 'location', 'search', 'py', 'landscape', 'sun', 'ipgeo', 'visit', 'scenicai', 'lakeinsight', 'laketemp', 'gate', 'turnstile',
  'hydro', 'precip', 'extra', 'warn', 'warns', 'curve', 'fused', 'compare', 'advice', 'hourly', 'chart',
  'subscribe', 'confirm', 'unsub', 'cfg', 'ledger', 'label', 'trip', 'nowcast', 'wxf', 'recent', 'tilehit'];

const server = http.createServer((req, res) => {
  res.req = req;
  let pathname;
  try { pathname = new URL(req.url, 'http://x').pathname; } catch (e) { pathname = '/'; }

  /* 工具箱拆成两页：登录页和后台页。
     关键不在这两个页面怎么拆，而在于「没登录就别下发后台那一整页 HTML」——
     以前登录卡和所有卡片逻辑在同一个文件里，谁都能 view-source 看完整个后台结构。 */
  if (pathname === '/admin-login' || pathname === '/admin-login/') {
    const tk0 = AD.cookieOf(req, 'wxadmin');
    if (AD.checkToken(tk0)) {
      res.writeHead(302, { Location: '/admin-tools', 'Cache-Control': 'no-store' });
      return res.end();
    }
    return fs.readFile(path.join(STATIC, 'admin-login.html'), (e, buf) => {
      if (e) return send(res, 404, 'not found');
      send(res, 200, buf, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    });
  }

  if (pathname === '/admin-tools' || pathname === '/admin-tools/') {
    const tk1 = AD.cookieOf(req, 'wxadmin');
    if (!AD.checkToken(tk1)) {
      res.writeHead(302, { Location: '/admin-login', 'Cache-Control': 'no-store' });
      return res.end();
    }
    return fs.readFile(path.join(STATIC, 'admin-tools.html'), (e, buf) => {
      if (e) return send(res, 404, 'not found');
      send(res, 200, buf, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    });
  }

  /* 雷达瓦片反代：国内直连 rainviewer 是德国单点，实测握手 0.4~2.2s，
     走香港这一跳 + 本地缓存能明显缩短首片时间，也省掉跨帧重复下载 */
  if (pathname.startsWith('/rt/')) {
    try { return RD.handle(req, res, pathname) } catch (e) {
      res.writeHead(500); return res.end('');
    }
  }

  /* 旧 PHP 入口已下线：明确告知迁移，绝不再返回任何业务数据 */
  if (/\.php$/i.test(pathname)) {
    return json(res, { code: 'GONE', msg: 'API 已迁移到 /api，旧的 .php 入口不再提供' }, 410);
  }

  if (pathname === '/api' || pathname === '/api/') {
    const { q } = qs(req.url);

    /* 工具箱接口：自带口令校验，走闸门之前，避免被限流挡住 */
    if (q['admin'] !== undefined) {
      const Q = new Map(Object.entries(q));
      return Promise.resolve(AD.handle(Q, req, res, json)).catch((e) =>
        json(res, { ok: 0, msg: String(e && e.message || e) }, 500));
    }
    const isApi = API_KEYS.some((k) => q[k] !== undefined);
    if (!isApi) {
      return json(res, { code: 'BAD_REQUEST', msg: '缺少 location 或 search 参数' }, 400);
    }
    handleApi(req, res, q, req.url).catch((e) => {
      console.error('[api]', e && e.stack || e);
      try { json(res, { code: 'SERVER_ERROR', msg: 'internal' }, 500); } catch (e2) {}
    });
    return;
  }

  serveStatic(req, res, pathname);
});

server.listen(PORT, () => {
  console.log(`weather-node listening on :${PORT}, static=${STATIC}, data=${C.CACHE_DIR}`);
  /* 预热县级边界索引：2840 个区县、61 万点，首次构建约 700ms。
     不预热的话，重启后第一个访问者要替这 700ms 买单。 */
  try {
    const t0 = Date.now();
    const n = require('./bounds').size();
    console.log(`[bounds] 县级边界已加载 ${n} 个，${Date.now() - t0}ms`);
  } catch (e) { console.error('[bounds] 加载失败', e && e.message); }
  M.start();
  try { L.start(); } catch (e) { console.error('[ledger] start', e && e.message); }
  try { SCH.start(); } catch (e) { console.error('[scheduler] start', e && e.message); }
});

process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e && e.stack || e));
/* 最后一道兜底：漏网的同步异常不该让服务退出。
   这个服务无状态，缓存与账本都落在文件上，单次请求的半截副作用只影响那一个请求，
   所以记日志后继续跑，比让 restart:always 反复重启更划算。 */
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e && e.stack || e));
module.exports = server;