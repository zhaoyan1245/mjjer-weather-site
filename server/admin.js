'use strict';
/* 工具箱后台：/admin-tools 页面 + /api?admin=* 接口
   密码只在服务端比对，前端拿不到明文；登录后发 12 小时的 HMAC 令牌 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const SD = require('./scenicdb');
const SCH = require('./scheduler');
const C = require('./core');
const HP = require('./jobs/hf-probe');
const U = require('./usage');
const PYS = require('./pysearch');
const MJ = require('./mail');
const SA = require('./scenic-audit');

/* 密码只从环境变量来：仓库是公开的，写死等于把后台送人 */
const PASS = process.env.ADMIN_PASS || '';
const SECRET = process.env.ADMIN_SECRET || crypto.createHash('sha256').update('mjjer-admin::' + PASS).digest('hex');
const TTL_MS = 12 * 3600 * 1000;
const JOBS = {};
for (const j of SCH.JOBS) JOBS[j.name] = j.label;

function makeToken() {
  const exp = Date.now() + TTL_MS;
  const sig = crypto.createHmac('sha256', SECRET).update(String(exp)).digest('hex').slice(0, 32);
  return exp + '.' + sig;
}

function checkToken(t) {
  if (!t || typeof t !== 'string') return false;
  const i = t.indexOf('.');
  if (i < 0) return false;
  const exp = t.slice(0, i);
  const sig = t.slice(i + 1);
  if (!/^\d+$/.test(exp) || Number(exp) < Date.now()) return false;
  const want = crypto.createHmac('sha256', SECRET).update(exp).digest('hex').slice(0, 32);
  try {
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want));
  } catch (e) {
    return false;
  }
}

/* 口令为空时必须一律拒绝。
   以前 PASS='' 且提交空口令时，两个空 Buffer 长度相同、timingSafeEqual 返回 true，
   等于「忘了配 ADMIN_PASS」就变成「谁都能进后台」。 */
function passOk(p) {
  if (!PASS) return false;
  const a = Buffer.from(String(p || ''));
  const b = Buffer.from(PASS);
  if (a.length !== b.length) return false;
  try { return crypto.timingSafeEqual(a, b); } catch (e) { return false; }
}

/* 登录限流：按来源 IP 记失败次数，5 次锁 10 分钟。
   走 1Panel 反代后 remoteAddress 都是 127.0.0.1，等于全局限流——
   后台本来就一个用户，这个粒度够用，也不需要信任任何可伪造的 IP 头。 */
const LOGIN_FAIL = new Map();
const MAX_FAIL = 5;
const LOCK_MS = 10 * 60 * 1000;

function loginWait(ip) {
  const o = LOGIN_FAIL.get(ip);
  if (!o || !o.until || o.until <= Date.now()) return 0;
  return Math.ceil((o.until - Date.now()) / 1000);
}
function loginFail(ip) {
  const now = Date.now();
  const o = LOGIN_FAIL.get(ip) || { n: 0, until: 0 };
  if (o.until && o.until <= now) { o.n = 0; o.until = 0; }
  o.n++;
  if (o.n >= MAX_FAIL) { o.until = now + LOCK_MS; o.n = 0; }
  LOGIN_FAIL.set(ip, o);
  /* 别让它无限长：超过 2000 条时清掉过期的 */
  if (LOGIN_FAIL.size > 2000) {
    for (const [k, v] of LOGIN_FAIL) if (!v.until || v.until <= now) LOGIN_FAIL.delete(k);
  }
}
function loginPass(ip) { LOGIN_FAIL.delete(ip); }

function cookieOf(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return '';
}

function readJson(p, dft) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return dft; }
}

function stats() {
  let rows = [];
  const db = SD.open();
  if (db) {
    try {
      rows = db.prepare('SELECT level, COUNT(*) n, SUM(CASE WHEN elev=0 THEN 1 ELSE 0 END) noelev FROM scenic GROUP BY level').all() || [];
    } catch (e) { rows = []; }
  }
  const byLevel = {};
  let total = 0;
  let noelev = 0;
  for (const r of rows) {
    byLevel[r.level || '?'] = Number(r.n);
    total += Number(r.n);
    noelev += Number(r.noelev) || 0;
  }

  /* 4A 采集进度：grid4a 总数 vs 已处理 */
  let geo = null;
  try {
    const dir = process.env.WX_SCENIC_DIR || path.join(C.CFG.dataDir, 'scenic');
    const grid = JSON.parse(fs.readFileSync(path.join(dir, 'grid4a.json'), 'utf8'));
    const prog = readJson(path.join(dir, 'geo4a.json'), {});
    const cur = Object.keys(prog).length;
    const hits = Object.keys(prog).filter((k) => prog[k] && prog[k].hit).length;
    geo = { total: grid.length, done: cur, hit: hits, pct: grid.length ? Math.round((cur / grid.length) * 100) : 0 };
  } catch (e) { geo = null; }

  return { total, byLevel, provinces: 0, noelev, build: C.buildVer(), dbCount: SD.count(), geo, pinyin: PYS.stats() };
}

function tail(name, lines = 120) {
  try {
    const p = path.join(C.CACHE_DIR, 'jobs.log');
    const buf = fs.readFileSync(p, 'utf8').split('\n');
    const out = buf.filter((l) => l.indexOf(' ' + name + ' ') > 20);
    return out.slice(-lines).join('\n');
  } catch (e) {
    return '';
  }
}

/* 湖泊账本与 Earthdata 状态：后台「湖泊与卫星」卡片的数据源。
   全部走本地文件和 SQLite，不打外部接口——后台面板不该因为 NASA 抽风就打不开。 */
function lakeboard() {
  const out = { book: null, earthdata: null, insight: null, log: '' };

  try {
    const DB = require('./lakedb');
    const st = DB.overallStats();
    const lakes = DB.allLakes();
    const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    let stale = 0;
    for (const l of lakes) {
      if (!l.t_water_at) { stale++; continue; }
      if ((Date.parse(today) - Date.parse(l.t_water_at)) / 86400000 > 3) stale++;
    }
    out.book = { lakes: st.lakes, rows: st.rows, from: st.from, to: st.to, stale, noWater: lakes.filter((l) => l.t_water == null).length };
    /* 独立体检：账本与景区库是两个文件，这里查的是「账本里的条目还站不站得住」 */
    try { out.check = require('./lakebook').deepAudit(); } catch (e) { out.check = { err: e.message }; }
  } catch (e) { out.book = { err: e.message }; }

  try {
    const ED = require('./earthdata');
    const tk = ED.token();
    const exp = ED.expOf(tk);
    const left = ED.daysLeft(tk);
    const user = String(process.env.EARTHDATA_USER || '');
    out.earthdata = {
      /* 账号打码：后台截图分享出去也不至于把用户名带出去 */
      user: user ? user.slice(0, 4) + '***' + user.slice(-2) : '',
      hasToken: !!tk,
      fromFile: !!tk && (() => { try { return fs.readFileSync(require('path').join(C.CACHE_DIR, 'earthdata-token.txt'), 'utf8').trim() === tk; } catch (e) { return false; } })(),
      daysLeft: left,
      expiresAt: exp ? new Date(exp * 1000 + 8 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ') : '',
      credsReady: !!(process.env.EARTHDATA_USER && process.env.EARTHDATA_PASS),
    };
  } catch (e) { out.earthdata = { err: e.message }; }
  /* 口令是否已配置放在顶层：它和 Earthdata 没关系，混在 earthdata 里容易漏看 */
  out.passSet = !!PASS;

  try {
    out.insight = require('./jobs/lake-insight').latest();
  } catch (e) { out.insight = null; }

  try {
    const lines = tail('earthdata-renew', 200).split('\n').filter(Boolean);
    out.log = lines.slice(-8).reverse().join('\n');
  } catch (e) { out.log = ''; }

  return out;
}

/* 手动触发：直接调调度器，不再 spawn 外部脚本（容器里也没有 crond） */
function runJob(name) {
  if (!JOBS[name]) return { ok: false, msg: '未知任务' };
  return SCH.runNow(name);
}

/* ---------- 路由入口 ---------- */
/* 数据源总览：谁在出数、谁在冷却、华风额度还剩多少、上一次巡检结论 */
function srcOverview() {
  const st = C.stateRead();
  const t = Math.floor(Date.now() / 1000);
  const srcs = C.srcState ? C.srcState() : {};
  const names = { qweather: '和风天气', huafeng: '华风爱科', openmeteo: 'Open-Meteo', owm: 'OWM', nmc: '中央气象台', hko: '香港天文台', uapi: 'UAPI（备选）', cnweather: '中国天气网', caiyun: '彩云天气' };
  const list = Object.keys(Object.assign({ qweather: 1, huafeng: 1, openmeteo: 1, owm: 1, nmc: 1, hko: 1, uapi: 1, cnweather: 1, caiyun: 1 }, srcs)).map((k) => {
    const o = srcs[k] || { fail: 0, cooling: false, left: 0 };
    const on = C.srcEnabled(k);
    return {
      name: k,
      label: names[k] || k,
      fail: o.fail || 0,
      cooling: !!o.cooling,
      left: o.left || 0,
      /* 后台开关：off=被人工摘掉，offAt=摘下时间（秒） */
      on,
      offAt: C.srcOffAt(k),
      state: on ? (o.cooling ? 'cooling' : (o.fail > 0 ? 'degraded' : 'ok')) : 'off',
    };
  });
  const used = (st.quota && st.quota.date === C.ymd()) ? (Number(st.quota.n) || 0) : 0;
  return {
    srcs: list,
    quota: {
      day: C.CFG.huafeng.quota_day, used, left: Math.max(0, C.CFG.huafeng.quota_day - used),
      partyRem: (st.quota && st.quota.rem != null) ? st.quota.rem : null,  /* 平台响应头报的真实剩余，优先信这个 */
      lockedWhy: (st.quota && st.quota.why) || '',
      lockedAt: (st.quota && st.quota.exh) || 0,
    },
    hfProbe: st.hfProbe || null,
    hfHeader: C.headerState(),
    cnProbe: st.cnProbe || null,
    cnScan: st.cnScan || null,
    cnOverride: st.scenicCnOverride || {},
    uapiReady: !!C.CFG.uapi.key,
    limits: st.limits || {},
    omProbe: st.omProbe || null,
    now: t,
  };
}

function handle(q, req, res, json) {
  const act = q.get('admin');

  if (act === 'login') {
    let pass = q.get('pass') || '';
    return new Promise((resolve) => {
      if (req.method !== 'POST') return resolve(json(res, { ok: 0, msg: '需要 POST' }, 405));
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
      req.on('end', () => {
        const ip = req.socket.remoteAddress || '';
        const wait = loginWait(ip);
        if (wait) return resolve(json(res, { ok: 0, msg: `尝试太频繁，${wait} 秒后再试` }, 429));
        try {
          const f = new URLSearchParams(body);
          pass = f.get('pass') || pass;
        } catch (e) { /* 忽略 */ }
        if (!passOk(pass)) {
          loginFail(ip);
          return resolve(json(res, { ok: 0, msg: '密码不对' }, 401));
        }
        loginPass(ip);
        const tk = makeToken();
        res.setHeader('Set-Cookie', 'wxadmin=' + tk + '; Path=/; Max-Age=43200; HttpOnly; SameSite=Lax');
        resolve(json(res, { ok: 1, token: tk }));
      });
    });
  }

  /* 登出要真的把 cookie 清掉：只清前端 sessionStorage 的话，
     下次直接访问 /admin-tools 服务端还会放行 */
  if (act === 'logout') {
    res.setHeader('Set-Cookie', 'wxadmin=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax');
    return json(res, { ok: 1, msg: '已退出' });
  }

  const tk = q.get('token') || cookieOf(req, 'wxadmin') || req.headers['x-admin-token'];
  if (!checkToken(tk)) return json(res, { ok: 0, msg: '未登录或已过期' }, 401);

  if (act === 'stats') return json(res, Object.assign({ ok: 1 }, stats()));

  /* 重建拼音索引：景区库变动后手动跑一次，脚本本身是原子写，跑的时候线上照常查 */
  if (act === 'pybuild') {
    const t0 = Date.now();
    return new Promise((resolve) => {
      execFile('python3', ['/app/scripts/build_pinyin.py'], { timeout: 180000 }, (e, out, errOut) => {
        const ms = Date.now() - t0;
        if (e) {
          const msg = (e.killed ? '超时' : '') || String(errOut || e.message || '').trim().slice(0, 160);
          return resolve(json(res, { ok: 0, msg: '重建失败：' + msg, ms }));
        }
        const line = String(out || '').trim().split('\n').filter(Boolean).pop() || '';
        resolve(json(res, { ok: 1, msg: line.replace(/^OK\|/, ''), ms, pinyin: PYS.stats() }));
      });
    });
  }
  if (act === 'jobs') {
    const out = SCH.status().map((j) => ({
      name: j.name,
      desc: j.label,
      cron: j.cron,
      next: j.next,
      msg: j.msg,
      state: j.last ? {
        status: j.running ? 'running' : (j.ok ? 'ok' : 'fail'),
        start: j.last, end: j.last, secs: j.ms != null ? (j.ms / 1000).toFixed(1) : null,
      } : (j.running ? { status: 'running' } : null),
    }));
    return json(res, { ok: 1, jobs: out });
  }
  if (act === 'run') {
    const r = runJob(q.get('job'));
    return json(res, r.ok ? { ok: 1, msg: r.msg } : { ok: 0, msg: r.msg }, r.ok ? 200 : 400);
  }
  if (act === 'log') {
    const n = q.get('job');
    if (!JOBS[n]) return json(res, { ok: 0, msg: '未知任务' }, 400);
    return json(res, { ok: 1, log: tail(n) });
  }

  /* ---------- 湖泊账本与 Earthdata ---------- */
  if (act === 'scenicdup') {
    let r = null;
    try { r = SA.dups(); } catch (e) { r = { err: e.message, total: 0, cross: 0, groups: [] }; }
    return json(res, Object.assign({ ok: 1 }, r));
  }

  if (act === 'lakeboard') {
    return json(res, Object.assign({ ok: 1 }, lakeboard()));
  }

  /* ---------- API 用量看板 ---------- */
  if (act === 'usage') {
    let rep2 = null;
    try { rep2 = U.report(); } catch (e) { rep2 = { list: [], month: U.ym(), day: U.ymd(), email: '', threshold: 85, enabled: true }; }
    rep2.mailReady = MJ.ready();
    return json(res, Object.assign({ ok: 1 }, rep2));
  }

  if (act === 'usageset') {
    return new Promise((resolve) => {
      if (req.method !== 'POST') return resolve(json(res, { ok: 0, msg: '需要 POST' }, 405));
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 8192) req.destroy(); });
      req.on('end', () => {
        let f;
        try { f = new URLSearchParams(body); } catch (e) { return resolve(json(res, { ok: 0, msg: '参数错误' }, 400)); }
        const c = U.cfg();
        if (f.has('email')) {
          const em = String(f.get('email') || '').trim();
          if (em && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) return resolve(json(res, { ok: 0, msg: '邮箱格式不对' }, 400));
          c.email = em;
        }
        if (f.has('threshold')) {
          const n = Number(f.get('threshold'));
          if (!isFinite(n) || n < 30 || n > 99) return resolve(json(res, { ok: 0, msg: '阈值要在 30~99 之间' }, 400));
          c.threshold = Math.round(n);
        }
        if (f.has('enabled')) c.enabled = String(f.get('enabled')) === '1';
        if (f.has('reset')) c.sent = {};          /* 清掉本月已发标记，下一轮会重发 */
        /* 单个源的月度配额：s_qweather=30000 这种 */
        for (const k of f.keys()) {
          const m = /^s_(\w+)$/.exec(k);
          if (!m) continue;
          const n = Number(f.get(k));
          if (!isFinite(n) || n < 0) continue;
          if (!c.sources) c.sources = {};
          c.sources[m[1]] = Object.assign({}, c.sources[m[1]] || {}, { monthly: Math.round(n) });
        }
        U.saveCfg(c);
        resolve(json(res, { ok: 1, msg: '已保存' }));
      });
    });
  }

  /* ---------- 景区数据体检 / 修复候选 ---------- */
  if (act === 'scenic') {
    let a = null;
    try { a = require('./scenic-audit').audit(); } catch (e) { return json(res, { ok: 0, msg: '体检失败: ' + e.message }, 500); }
    return json(res, {
      ok: 1,
      t: a.t,
      total: a.total,
      bad: a.bad || [],
      elevSuspect: a.elevSuspect || [],
      patched: a.patched || [],
      applied: a.applied || [],
      verified: a.verified || 0,
      manual: a.manual || 0,
      err: a.err || '',
    });
  }

  if (act === 'scenicpeaks') {
    /* 生成候选要打 SRTM（1 req/s），一次最多 40 条，前端给 loading */
    /* all=1 读离线跑出来的全量候选（scripts/peaks_all.py 产出），不现场打 SRTM */
    if (q.get('all')) {
      try {
        const p = path.join(process.env.WX_DATA || '/data', q.get('coords') ? 'coords-all.json' : 'peaks-all.json');
        const all = JSON.parse(fs.readFileSync(p, 'utf8'));
        const risk = q.get('risk') || '';
        const only = q.get('only') || '';
        /* 已经勾选应用过的条目要从候选里消失，否则点完保存再打开还在，会重复改一遍 */
        let done = new Set();
        try {
          const ap = JSON.parse(fs.readFileSync(path.join(process.env.WX_DATA || '/data', 'scenic-audit.json'), 'utf8'));
          done = new Set((ap.applied || []).map((x) => x.name));
        } catch (e) { /* 没有体检文件就当没应用过 */ }
        const list = all.filter((x) => (!risk || x.risk === risk)
          && (!only || String(x.name).includes(only))
          && !done.has(x.name) && !done.has(x.name + '|' + (x.prov || '')));
        let t = 0;
        try { t = fs.statSync(p).mtimeMs; } catch (e) { /* 忽略 */ }
        return json(res, { ok: 1, list, total: all.length, t, applied: done.size });
      } catch (e) {
        return json(res, { ok: 0, msg: '还没有全量候选，先在服务器跑 scripts/peaks_all.py' });
      }
    }
    const limit = Number(q.get('limit')) || 10;
    return SA.peaks({ limit, only: q.get('only') || '' })
      .then((list) => json(res, { ok: 1, list }))
      .catch((e) => json(res, { ok: 0, msg: String((e && e.message) || e) }, 500));
  }

  if (act === 'scenicapply') {
    return new Promise((resolve) => {
      if (req.method !== 'POST') return resolve(json(res, { ok: 0, msg: '需要 POST' }, 405));
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 262144) req.destroy(); });
      req.on('end', () => {
        let items = [];
        try { items = JSON.parse(body).items || []; } catch (e) { return resolve(json(res, { ok: 0, msg: '参数错误' }, 400)); }
        if (!Array.isArray(items) || !items.length) return resolve(json(res, { ok: 0, msg: '没有勾选任何条目' }, 400));
        let r;
        try { r = SA.apply(items); } catch (e) { return resolve(json(res, { ok: 0, msg: '写库失败: ' + e.message }, 500)); }
        resolve(json(res, { ok: r.ok ? 1 : 0, done: r.done || [], fail: r.fail || [], msg: r.msg || '' }, r.ok ? 200 : 500));
      });
    });
  }

  /* ---------- 数据源状态 / 巡检 / 熔断重置 ---------- */
  /* 海拔筛查：不加参数返回进度，加 ?list=1 返回待核清单 */
  if (act === 'elevscan') {
    const ES = require('./jobs/elev-scan');
    if (q.get('list')) return json(res, Object.assign({ ok: 1 }, ES.report({ minDiff: q.get('min') || 250 })));
    return json(res, { ok: 1, ...ES.report({ minDiff: 1e9 }) });
  }
  /* 人工核定一条景区的海拔：写库 + 记进 elev-manual.json（体检和周任务都以它为准） */
  if (act === 'elevfix') {
    return new Promise((resolve) => {
      if (req.method !== 'POST') return resolve(json(res, { ok: 0, msg: '需要 POST' }, 405));
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 65536) req.destroy(); });
      req.on('end', () => {
        let it = {};
        try { it = JSON.parse(body) || {}; } catch (e) { return resolve(json(res, { ok: 0, msg: '参数错误' }, 400)); }
        const elev = Number(it.elev);
        if (!it.name || !isFinite(elev) || elev < 0 || elev > 9000) return resolve(json(res, { ok: 0, msg: '景区名或海拔不合法' }, 400));
        const prov = String(it.province || '');
        const via = String(it.peak || '').slice(0, 40);
        const note = String(it.note || '').slice(0, 120);
        /* 坐标不用前端传：按名字+省份从库里取原坐标，坐标一律不动（它是 GPS 锚点） */
        let lat = Number(it.lat), lon = Number(it.lon);
        if (!isFinite(lat) || !isFinite(lon)) {
          try {
            const { DatabaseSync } = require('node:sqlite');
            const db = new DatabaseSync(path.join(process.env.WX_DATA || '/data', 'scenic.db'), { readOnly: true });
            const row = db.prepare('SELECT lat,lon FROM scenic WHERE name=? AND province=?').get(it.name, prov)
              || db.prepare('SELECT lat,lon FROM scenic WHERE name=?').get(it.name);
            db.close();
            if (row) { lat = row.lat; lon = row.lon; }
          } catch (e) { /* 查不到就让 apply 去报错 */ }
        }
        /* 走 scenic-audit 的 apply，复用它的 id → 名字+省份 定位和重名保护 */
        let r;
        try {
          r = SA.apply([{ name: it.name, province: prov, lat, lon, elev, note: '人工核定：' + (via ? via + ' ' : '') + elev + 'm' + (note ? '（' + note + '）' : '') }]);
        } catch (e) { return resolve(json(res, { ok: 0, msg: '写库失败: ' + e.message }, 500)); }
        if (!r.ok || (r.fail || []).length) return resolve(json(res, { ok: 0, msg: (r.fail || []).join('；') || r.msg || '写库失败', fail: r.fail }));
        /* 同步人工核定表 */
        try {
          const mp = path.join(process.env.WX_DATA || '/data', 'elev-manual.json');
          let m = {};
          try { m = JSON.parse(fs.readFileSync(mp, 'utf8')) || {}; } catch (e) { m = {}; }
          m[it.name + '|' + prov] = { elev, peak: via, note, t: Math.floor(Date.now() / 1000) };
          fs.writeFileSync(mp, JSON.stringify(m));
        } catch (e) { /* 表写不进去不影响库里的值 */ }
        resolve(json(res, { ok: 1, done: r.done }));
      });
    });
  }
  /* ---------- 山脚档策略：逐山配置（grid / station / auto） ---------- */
  if (act === 'footmode') {
    const FM = require('./foot-mode');
    if (req.method !== 'POST') {
      const t = FM.load();
      return json(res, { ok: 1, inv: FM.INV_T, modes: FM.MODES, items: t, file: FM.FILE() });
    }
    return new Promise((resolve) => {
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 65536) req.destroy(); });
      req.on('end', () => {
        let it = {};
        try { it = JSON.parse(body) || {}; } catch (e) { return resolve(json(res, { ok: 0, msg: '参数错误' }, 400)); }
        const name = String(it.name || '').trim().slice(0, 40);
        const mode = String(it.mode || '').trim();
        if (!name) return resolve(json(res, { ok: 0, msg: '缺少景区名' }, 400));
        if (FM.MODES.indexOf(mode) < 0) return resolve(json(res, { ok: 0, msg: 'mode 只能是 ' + FM.MODES.join(' / ') }, 400));
        const cur = FM.load();
        if (it.del) delete cur[name];
        else cur[name] = { mode, why: String(it.why || '').slice(0, 60) };
        try { FM.save(cur); } catch (e) { return resolve(json(res, { ok: 0, msg: '写入失败：' + e.message }, 500)); }
        resolve(json(res, { ok: 1, name, mode: it.del ? 'deleted' : mode, items: FM.load() }));
      });
    });
  }

  /* ---------- 海拔候选：只读 / 应用 / 回滚（前端零改动，浏览器直接开接口看 JSON） ---------- */
  /* ---------- 三档海拔回归：看最近一次 / 立即跑一次 ---------- */
  if (act === 'tiers') {
    const TC = require('./jobs/tier-check');
    if (q.get('run')) {
      return TC.run().then((r) => json(res, Object.assign({ ok: r.ok, ran: 1 }, r)))
        .catch((e) => json(res, { ok: 0, msg: '回归异常：' + (e && e.message) }, 500));
    }
    let last = null;
    try { last = JSON.parse(fs.readFileSync(TC.FILE(), 'utf8')); } catch (e) { last = null; }
    /* 调度器里的执行状态（什么时候跑的、耗时、摘要）一并带上，省得再去 jobs 表里翻 */
    let job = null;
    try { job = (require('./scheduler').status() || []).find((j) => j.name === 'tier-check') || null; } catch (e) { job = null; }
    return json(res, { ok: 1, job, last });
  }

  if (act === 'elevcand') {
    const D = process.env.WX_DATA || '/data';
    const fp = path.join(D, 'elev-candidates.json');
    let o = null;
    try { o = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch (e) {
      return json(res, { ok: 0, msg: '还没有候选文件，先在容器里跑 scripts/build-elev-candidates.js' });
    }
    const status = q.get('status') || '';
    const minDelta = Number(q.get('min')) || 0;
    const limit = Number(q.get('limit')) || 200;
    const all = (o.items || []).filter((x) => (!status || x.status === status) && (x.delta || 0) >= minDelta);
    const cnt = { pending: 0, applied: 0, rejected: 0 };
    for (const x of o.items || []) if (cnt[x.status] != null) cnt[x.status]++;
    return json(res, {
      ok: 1, generated: o.generated, source: o.source, scanned: o.scanned,
      total: (o.items || []).length, count: cnt,
      list: all.slice(0, limit),
    });
  }

  if (act === 'elevapply') {
    return new Promise((resolve) => {
      if (req.method !== 'POST') return resolve(json(res, { ok: 0, msg: '需要 POST' }, 405));
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 262144) req.destroy(); });
      req.on('end', () => {
        let opt = {};
        try { opt = JSON.parse(body) || {}; } catch (e) { return resolve(json(res, { ok: 0, msg: '参数错误' }, 400)); }
        const mode = opt.mode === 'peak' ? 'peak' : 'foot';
        const D = process.env.WX_DATA || '/data';
        const fp = path.join(D, 'elev-candidates.json');
        let o = null;
        try { o = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch (e) {
          return resolve(json(res, { ok: 0, msg: '没有候选文件' }, 400));
        }
        const want = Array.isArray(opt.ids) ? new Set(opt.ids.map(Number)) : null;
        const pick = (o.items || []).filter((x) => (want ? want.has(x.id) : true)
          && (x.status === 'pending' || x.status === 'approved' || x.status === 'failed'));
        if (!pick.length) return resolve(json(res, { ok: 0, msg: '没有待应用的条目（status 需为 pending/approved/failed）' }, 400));

        const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 13);
        const applyFile = path.join(D, `elev-apply-${ts}.json`);
        const dbFile = path.join(D, 'scenic.db');

        /* 1) 物理备份 + 2) 回滚档，两个都得在动库之前落地 */
        try {
          fs.copyFileSync(dbFile, dbFile + '.bak-' + ts);
        } catch (e) {
          return resolve(json(res, { ok: 0, msg: '库备份失败，已中止：' + e.message }, 500));
        }

        let db = null, done = [], fail = [];
        try {
          const { DatabaseSync } = require('node:sqlite');
          db = new DatabaseSync(dbFile);
          /* scenic.db 是 delete journal，不是 WAL：写事务会挡读，所以必须短事务逐条提交 */
          db.exec('PRAGMA busy_timeout=3000');
          const sel = db.prepare('SELECT id,name,elev,foot_elev,foot_name FROM scenic WHERE id=?');
          const upFoot = db.prepare('UPDATE scenic SET foot_elev=?, foot_name=?, foot_src=? WHERE id=?');
          const upPeak = db.prepare('UPDATE scenic SET elev=? WHERE id=?');
          const rollback = { at: new Date().toISOString(), mode, db: dbFile, bak: dbFile + '.bak-' + ts, items: [] };

          for (const x of pick) {
            const old = sel.get(x.id);
            if (!old) { fail.push(`${x.name}#${x.id} 库里已不存在`); continue; }
            try {
              if (mode === 'foot') {
                const v = Number(x.footSuggest);
                if (!isFinite(v) || v <= 0 || v >= 9000) { fail.push(`${x.name} 山脚值不合法`); continue; }
                /* foot_src 决定界面上标不标「估」：候选值来自 DEM，一律记 dem；
                   人工核定的走 elev-manual.json，不经过这里 */
                const src = x.footSrc === 'manual' ? 'manual' : 'dem';
                upFoot.run(v, x.footName || (x.note && x.note.indexOf('索道') >= 0 ? '索道下站' : '山脚'), src, x.id);
                rollback.items.push({ id: x.id, name: old.name, field: 'foot_elev', old: old.foot_elev, new: v });
                rollback.items.push({ id: x.id, name: old.name, field: 'foot_name', old: old.foot_name, new: '山脚' });
              } else {
                const v = Number(x.peakSuggest);
                if (!isFinite(v) || v <= 0 || v >= 9000) { fail.push(`${x.name} 主峰值不合法`); continue; }
                upPeak.run(v, x.id);
                rollback.items.push({ id: x.id, name: old.name, field: 'elev', old: old.elev, new: v });
              }
              /* 逐条各自成事务（node:sqlite 默认自动提交），失败不中断 */
              done.push(x.id);
            } catch (e) {
              fail.push(`${x.name}: ${e.message}`);
            }
          }
          try { fs.writeFileSync(applyFile, JSON.stringify(rollback, null, 1)); } catch (e) { /* 档写不进也要报 */ }
          db.close();
        } catch (e) {
          try { if (db) db.close(); } catch (e2) {}
          return resolve(json(res, { ok: 0, msg: '写库失败：' + e.message, done, fail }, 500));
        }

        /* 3) 清搜索缓存（scenic-sync 靠 size:mtime 判变化，这里是就地 UPDATE，指纹会变） */
        let sync = '';
        try { sync = require('./jobs/scenic-sync').run(); } catch (e) { sync = 'ERR ' + e.message; }

        /* 4) 回写候选状态 */
        const okSet = new Set(done);
        for (const x of o.items || []) if (okSet.has(x.id)) x.status = 'applied';
        try { fs.writeFileSync(fp, JSON.stringify(o, null, 1)); } catch (e) {}

        resolve(json(res, {
          ok: fail.length ? 0 : 1,
          applied: done.length, failed: fail.length, fail,
          applyFile, bak: dbFile + '.bak-' + ts, sync,
        }, fail.length ? 207 : 200));
      });
    });
  }

  if (act === 'elevrollback') {
    return new Promise((resolve) => {
      if (req.method !== 'POST') return resolve(json(res, { ok: 0, msg: '需要 POST' }, 405));
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 65536) req.destroy(); });
      req.on('end', () => {
        let opt = {};
        try { opt = JSON.parse(body) || {}; } catch (e) { return resolve(json(res, { ok: 0, msg: '参数错误' }, 400)); }
        const D = process.env.WX_DATA || '/data';
        /* 只允许回滚本目录下自己写的档，防路径穿越 */
        const name = path.basename(String(opt.file || ''));
        if (!/^elev-apply-[\w-]+\.json$/.test(name)) return resolve(json(res, { ok: 0, msg: '档名不合法' }, 400));
        let rb = null;
        try { rb = JSON.parse(fs.readFileSync(path.join(D, name), 'utf8')); } catch (e) {
          return resolve(json(res, { ok: 0, msg: '读不到回滚档' }, 400));
        }
        let db = null, done = 0, fail = [];
        try {
          const { DatabaseSync } = require('node:sqlite');
          db = new DatabaseSync(path.join(D, 'scenic.db'));
          db.exec('PRAGMA busy_timeout=3000');
          const up = new Map();
          for (const it of rb.items || []) {
            /* 字段名白名单，别让档文件变成任意 SQL 的后门 */
            if (!/^(elev|foot_elev|foot_name)$/.test(it.field)) { fail.push('字段不认：' + it.field); continue; }
            let st = up.get(it.field);
            if (!st) { st = db.prepare(`UPDATE scenic SET ${it.field}=? WHERE id=?`); up.set(it.field, st); }
            try {
              st.run(it.old == null ? null : it.old, it.id);
              done++;
            } catch (e) { fail.push(`${it.name || it.id}: ${e.message}`); }
          }
          db.close();
        } catch (e) {
          try { if (db) db.close(); } catch (e2) {}
          return resolve(json(res, { ok: 0, msg: '回滚失败：' + e.message, done, fail }, 500));
        }
        /* 候选状态要跟着回退：否则库里已经退回 0，候选还挂着 applied，
           下次 apply 会把「已回滚」的条目当成已处理，人再也看不到它 */
        try {
          const fp = path.join(D, 'elev-candidates.json');
          const o = JSON.parse(fs.readFileSync(fp, 'utf8'));
          const ids = new Set((rb.items || []).map((x) => x.id));
          let n = 0;
          for (const x of o.items || []) if (ids.has(x.id) && x.status === 'applied') { x.status = 'pending'; n++; }
          if (n) fs.writeFileSync(fp, JSON.stringify(o, null, 1));
        } catch (e) { /* 候选文件丢了不影响库回滚 */ }

        let sync = '';
        try { sync = require('./jobs/scenic-sync').run(); } catch (e) { sync = 'ERR ' + e.message; }
        resolve(json(res, { ok: 1, restored: done, fail, sync }));
      });
    });
  }

  if (act === 'src') return json(res, Object.assign({ ok: 1 }, srcOverview()));

  if (act === 'mcp') {
    /* 华风天气 MCP 已并入本容器：python 运行时在 /opt/mcp-venv，由 server/mcp.js 按需 spawn，
       空闲 10 分钟自退。这里只读状态，不主动拉起进程，避免后台看一眼就多占 50MB。
       它仍不参与主链路取数：MCP 与 REST 共用同一套 500 次/天配额 */
    return Promise.resolve(require('./mcp').status())
      .then((mcp) => json(res, { ok: 1, mcp }))
      .catch((e) => json(res, { ok: 1, mcp: null, err: String((e && e.message) || e) }));
  }

  if (act === 'mcptools') {
    return Promise.resolve(require('./mcp').tools())
      .then((tools) => json(res, { ok: 1, tools }))
      .catch((e) => json(res, { ok: 0, msg: String((e && e.message) || e) }, 503));
  }

  if (act === 'mcpcall') {
    /* 手动调一个 MCP 工具：/api?admin=mcpcall&tool=get_current_weather&args={"location":"芜湖"} */
    const tool = q.get('tool') || '';
    if (!tool) return json(res, { ok: 0, msg: '缺少 tool 参数' }, 400);
    let args = {};
    try { args = JSON.parse(q.get('args') || '{}') || {}; } catch (e) {
      return json(res, { ok: 0, msg: 'args 不是合法 JSON' }, 400);
    }
    return Promise.resolve(require('./mcp').call(tool, args))
      .then((r) => json(res, r))
      .catch((e) => json(res, { ok: 0, msg: String((e && e.message) || e) }, 503));
  }

  if (act === 'mcpstop') {
    const stopped = require('./mcp').stop('admin');
    return json(res, { ok: 1, stopped, msg: stopped ? '已停止 MCP 子进程' : 'MCP 子进程本来就没在跑' });
  }

  if (act === 'probe') {
    /* 手动探测也做节流：60 秒内重复点不再发请求，免费额度只有 500 次/天 */
    const st = C.stateRead();
    const last = st.hfProbe || null;
    const t = Math.floor(Date.now() / 1000);
    if (!q.get('force') && last && last.t && t - last.t < 60) {
      return json(res, { ok: 1, skipped: 'throttle', msg: '60 秒内刚探测过，稍后再试', probe: last });
    }
    return Promise.resolve(HP.probe(true)).then((r) => json(res, r));
  }

  /* 采纳扫描结果：写 state 覆盖层，不动代码，随时可以 cancel 回滚 */
  if (act === 'cnapply') {
    const scenic = q.get('scenic') || '';
    const cn = String(q.get('cn') || '').trim();
    if (!scenic) return json(res, { ok: 0, msg: '缺少景区名' }, 400);
    const st = C.stateRead();
    if (!st.scenicCnOverride) st.scenicCnOverride = {};
    if (!cn || cn === '0') delete st.scenicCnOverride[scenic];
    else st.scenicCnOverride[scenic] = cn;
    C.stateWrite(st);
    return json(res, {
      ok: 1,
      msg: cn ? `已采纳 ${scenic} → ${cn}（下一轮巡检自动复核）` : `已取消 ${scenic} 的站号覆盖`,
      map: st.scenicCnOverride,
    });
  }

  if (act === 'srcswitch') {
    /* 源总开关：on=1 启用 / on=0 摘掉。关掉后 srcOk() 直接返回 false，
       后端一次请求都不会再发这个源；重新打开时顺手清掉它的熔断残留。 */
    const name = String(q.get('src') || '').trim();
    if (!/^[a-z][a-z0-9_]{2,19}$/.test(name)) return json(res, { ok: 0, msg: '源名不合法' }, 400);
    const on = String(q.get('on') || '') === '1';
    const r = C.setSrcSwitch(name, on);
    if (!r.ok) return json(res, r, 500);
    if (on) {
      const st = C.stateRead();
      if (!st.src) st.src = {};
      st.src[name] = { fail: 0, until: 0, probe: 0 };
      C.stateWrite(st);
    }
    return json(res, {
      ok: 1,
      msg: (on ? '已启用 ' : '已关闭 ') + name + (on ? '（熔断状态已清零）' : '（页面缓存最长 15 分钟后全部走别的源）'),
    });
  }

  if (act === 'srcreset') {
    const name = q.get('src') || 'huafeng';
    const st = C.stateRead();
    if (!st.src) st.src = {};
    st.src[name] = { fail: 0, until: 0, probe: 0 };
    C.stateWrite(st);
    return json(res, { ok: 1, msg: '已重置 ' + name + ' 的熔断状态' });
  }

  return json(res, { ok: 0, msg: '未知操作' }, 400);
}

module.exports = { handle, JOBS, checkToken, cookieOf };