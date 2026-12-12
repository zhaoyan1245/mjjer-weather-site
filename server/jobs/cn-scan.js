'use strict';
/* 景区站全量扫描（把「人工翻站号」这件事变成可重复的任务）
 *
 * 背景：景区模式的「山头实测」依赖中国天气网 d1.weather.com.cn/sk_2d/{站号}，
 * 但这家没有景区层级的接口，站号只能自己去站号表里翻。2026-12-09 手工扫过一遍：
 * 用 data/city3jdata 的省/市/区县三级列表拿到全国约 2400 个区县站号，
 * 逐个取实况、用气压反算海拔，筛出 828 个 600m 以上的站，
 * 再按「站名 + 所属省市」跟景区表对撞，22 家景区里只有 6 家能配上真站。
 *
 * 这个任务就是把那套流程固化下来：每周跑一次，发现新增的高山站或站号变动时，
 * 在后台列出「建议接入」的候选，人工点一下确认即可（写入 state.scenicCnOverride，
 * 不改代码、可随时回滚）。
 *
 * 限速是硬要求：d1 是 CDN，没有公开配额，但扫得太凶一样会被拦
 * （表现为整片返回空 / 403），一旦被拦，景区页当天的山顶实测就全废了。
 *   - 全局令牌间隔 GAP=260ms，约 3.8 请求/秒，单轮约 12 分钟；
 *   - 并发 4，但每个请求都要先领号，真实速率由 GAP 决定，不会被并发放大；
 *   - 单轮上限 MAX_REQ，防止站号表结构变化时无限翻页；
 *   - 失败率超过 FAIL_ABORT 立刻中止并冷却 6 小时，避免「被封了还在猛冲」。
 */

const fs = require('fs');
const path = require('path');
const C = require('../core');
const log = require('./log');

const OUT = path.join(C.CACHE_DIR, 'cn-scan.json');
const GAP = 260;            /* 每请求最小间隔 ms（≈3.8 req/s） */
const CONC = 4;             /* 并发 worker 数，实际速率仍由 GAP 决定 */
const MAX_REQ = 6000;       /* 单轮请求硬上限 */
const FAIL_ABORT = 0.30;    /* 失败率超过这个值中止本轮 */
const COOL_SEC = 6 * 3600;  /* 中止后冷却时间 */
const HIGH_MIN = 300;       /* 只保留反算海拔高于此值的站；与巡检的「山下城区站」判据对齐，
                              * 山腰站（九华街 567m）必须留在候选里，否则永远配不上 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const HDR = { 'User-Agent': UA, 'Referer': 'http://www.weather.com.cn/' };

let nextSlot = 0;
let reqCount = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* 令牌间隔调度：先同步领号再 await，保证并发下总速率仍然是 1/GAP */
async function pace() {
  const now = Date.now();
  const slot = Math.max(now, nextSlot);
  nextSlot = slot + GAP;
  if (slot > now) await sleep(slot - now);
  reqCount += 1;
  if (reqCount > MAX_REQ) throw new Error('单轮请求数超过上限 ' + MAX_REQ);
}

async function get(url) {
  await pace();
  const r = await fetch(url, { headers: HDR, signal: AbortSignal.timeout(9000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return await r.text();
}

async function jget(p) {
  try {
    const t = await get('https://www.weather.com.cn/data/city3jdata/' + p);
    return JSON.parse(String(t).trim());
  } catch (e) {
    return {};
  }
}

function oneline(t) {
  const m = /\{.*\}/.exec(String(t || ''));
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch (e) { return null; }
}

/* 气压 → 海拔（国际标准大气近似），与 scenic-temp.js 同一个公式 */
function presToElev(p) {
  const v = Number(p);
  if (!isFinite(v) || v <= 0 || v > 1100) return null;
  return Math.round(44330 * (1 - Math.pow(v / 1013.25, 0.1903)));
}

async function pool(items, worker, conc) {
  let i = 0;
  let failed = 0;
  const out = new Array(items.length);
  const runners = Array.from({ length: Math.min(conc, items.length) }, async () => {
    while (true) {
      const k = i++;
      if (k >= items.length) break;
      try {
        out[k] = await worker(items[k], k);
      } catch (e) {
        failed += 1;
        out[k] = null;
        if (failed / (k + 1) > FAIL_ABORT) throw e;   /* 失败率过高，直接中止 */
      }
    }
  });
  await Promise.all(runners);
  return { out, failed };
}

/* 站名跟景区名对不上的少数几个：衡山的站叫「南岳」，不是「衡山」 */
const ALIAS = { '衡山': ['南岳'] };

/* 景区名 → 用于对撞站名的关键字（去掉行政区后缀） */
function keyOf(name) {
  return String(name || '')
    .replace(/旅游景区|风景区|旅游区|景区|国家公园/g, '')
    .replace(/雪山|山峰|山$/g, (m) => (m === '山' ? '山' : m))
    .replace(/^(.{2,4}).*$/, '$1');
}

/* 对每个景区找候选站：站名或城市名包含关键字，且省份对得上 */
function matchScenic(table, high) {
  const out = [];
  for (const [name, info] of Object.entries(table)) {
    const adm = String(info.adm || '');
    const prov = adm.split(/\s+/)[0] || '';
    const k = keyOf(name);
    if (!k || k.length < 2) continue;
    const keys = [k].concat(ALIAS[name] || []);
    const cands = high.filter((r) => {
      const hay = (r.name || '') + '|' + (r.city || '') + '|' + (r.cn || '');
      if (!keys.some((x) => hay.includes(x))) return false;
      if (prov && r.prov && r.prov !== prov) return false;
      return true;
    }).sort((a, b) => Math.abs(a.elev - info.elev) - Math.abs(b.elev - info.elev));
    if (!cands.length) continue;
    const best = cands[0];
    out.push({
      scenic: name,
      target: info.elev,
      configured: info.cn || '',
      cn: best.code,
      siteName: best.cn || best.name,
      siteElev: best.elev,
      diff: best.elev - info.elev,
      /* 与 scenic-temp 同一套判据，先给个结论，最终由巡检复核 */
      verdict: Math.abs(best.elev - info.elev) <= 250 ? 'peak'
        : (best.elev > 300 && best.elev >= info.elev - 900 && best.elev <= info.elev + 500 ? 'base' : 'useless'),
      alts: cands.slice(1, 3).map((r) => ({ cn: r.code, name: r.cn || r.name, elev: r.elev })),
    });
  }
  return out;
}

async function run(force) {
  /* 中国天气网被后台关掉后整轮扫描直接停：这轮要打两千多次，白打没有意义 */
  if (!C.srcEnabled('cnweather')) return { ok: 1, skipped: 'off', msg: '中国天气网已在后台关闭，跳过扫描' };
  const st = C.stateRead();
  const prev = st.cnScan || {};
  if (!force && prev.abortUntil && prev.abortUntil > Math.floor(Date.now() / 1000)) {
    return { ok: 1, skipped: 1, msg: '上一轮失败率过高，冷却中，暂不扫描' };
  }
  if (prev.running && prev.running > Math.floor(Date.now() / 1000) - 1800) {
    return { ok: 1, skipped: 1, msg: '上一轮还没跑完' };
  }
  prev.running = Math.floor(Date.now() / 1000);
  st.cnScan = Object.assign({}, prev, { running: prev.running });
  C.stateWrite(st);

  const t0 = Date.now();
  reqCount = 0;
  let aborted = '';

  /* 1) 站号表：省 → 市 → 区县 */
  let codes = [];
  try {
    const provinces = await jget('china.html');
    for (const pcode of Object.keys(provinces)) {
      const cities = await jget('provshi/' + pcode + '.html');
      for (const ccode of Object.keys(cities)) {
        const rows = await jget('station/' + pcode + ccode + '.html');
        for (const scode of Object.keys(rows)) {
          codes.push({
            code: pcode + ccode + scode,
            prov: provinces[pcode],
            city: cities[ccode],
            name: rows[scode],
          });
        }
      }
    }
  } catch (e) {
    aborted = '站号表拉取中断：' + String((e && e.message) || e).slice(0, 60);
  }

  /* 2) 逐站取实况，气压反算海拔 */
  let high = [];
  let failed = 0;
  if (codes.length && !aborted) {
    try {
      const res = await pool(codes, async (it) => {
        const t = await get('http://d1.weather.com.cn/sk_2d/' + it.code + '.html');
        const d = oneline(t);
        if (!d) return null;
        const el = presToElev(d.qy);
        return {
          code: it.code, prov: it.prov, city: it.city, name: it.name,
          cn: d.cityname || it.name, qy: d.qy, temp: d.temp, elev: el,
        };
      }, CONC);
      failed = res.failed;
      high = res.out.filter((r) => r && r.elev && r.elev >= HIGH_MIN)
        .sort((a, b) => b.elev - a.elev);
    } catch (e) {
      aborted = '实况拉取出现大面积失败，已中止：' + String((e && e.message) || e).slice(0, 60);
    }
  }

  const S = require('../scenic');
  const table = S.scenicTable();
  const matched = high.length ? matchScenic(table, high) : [];

  const out = {
    t: Math.floor(Date.now() / 1000),
    ms: Date.now() - t0,
    codes: codes.length,
    requests: reqCount,
    failed,
    high: high.length,
    aborted,
    matched,
  };
  try { fs.writeFileSync(OUT, JSON.stringify({ t: out.t, high }, null, 0)); } catch (e) { /* 落盘失败不影响主流程 */ }

  const s2 = C.stateRead();
  s2.cnScan = Object.assign({}, out, {
    running: 0,
    abortUntil: aborted ? Math.floor(Date.now() / 1000) + COOL_SEC : 0,
    top: high.slice(0, 30).map((r) => ({ cn: r.cn, code: r.code, elev: r.elev, prov: r.prov })),
  });
  C.stateWrite(s2);

  const msg = aborted
    ? aborted
    : `扫到 ${codes.length} 个站号，${high.length} 个高山站（≥${HIGH_MIN}m），` +
      `可对撞景区 ${matched.filter((x) => x.verdict !== 'useless').length} 个` +
      (failed ? `，${failed} 个站无返回` : '');
  try { log.line('cn-scan', msg); } catch (e) { }
  return { ok: aborted ? 0 : 1, msg, out: { codes: codes.length, high: high.length, matched: matched.length, ms: out.ms } };
}

module.exports = { run, keyOf };