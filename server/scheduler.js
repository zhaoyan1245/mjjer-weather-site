'use strict';
/* 容器内定时任务调度器
   不依赖 crond / cron 包：Node 自带 setTimeout 对齐到整分钟，任务失败不影响主服务。
   每条任务的输出写 /data/jobs.log，同一个任务不会并发跑两份；状态落盘 /data/jobs-state.json。

   任务表：
     cache-clean   每 20 分钟   清过期接口缓存与 .tmp 残留
     health        每小时 10 分 景区库 / 磁盘 / 内存体检
     scenic-sync   每半小时     库文件变了就清搜索缓存
     scenic-geo    每分钟       4A 坐标补齐（OSM 限速 1 req/s，每轮 55 条）
     scenic-import 每半小时     4A 命中数据入库 + 补海拔（无新增跳过）
     backup        每天 03:30   备份景区库、订阅密文、限流状态、账本，留 7 份
     nation-grid   每 4 小时     全国天气格点预热（TTL 15300s，到期前 15 分钟续上）
     radar-warm    每 10 分钟    雷达瓦片帧切换预热（新 hash 一到就灌热点坐标 + 全国基线）
     morning-brief 每天 07:00   给已确认订阅发「今天怎么样」早安简报（单独 CAP 40 封/天）
     hf-probe      每 25 分钟   华风爱科巡检：只在熔断/有失败时探测，可用即自动切回（额度友好）
     cn-probe      每 30 分钟   中国天气网景区站巡检：站号失效/退化成城区站时后台标黄，避免静默降级
     scenic-audit  每天 04:10   景区库体检：坐标越界、海拔可疑，有新增就发邮件（只报不修）
     scenic-peaks  每周日 03:40 全量按 DEM 重算山顶海拔，产出 peaks-all.json 候选（不写库）
     cn-scan       每周日 04:10 全量扫描全国站号（约 2400 个），气压反算海拔找可用高山站，限速 3.8 req/s
*/
const fs = require('fs');
const path = require('path');
const C = require('./core');
const log = require('./jobs/log');

const STATE_FILE = path.join(C.CACHE_DIR, 'jobs-state.json');

const JOBS = [
  { name: 'cache-clean', label: '清理过期缓存', cron: '*/20 * * * *', mod: require('./jobs/cache-clean') },
  { name: 'health', label: '站点健康体检', cron: '10 * * * *', mod: require('./jobs/health') },
  { name: 'probe-daily', label: '景区温度体检（每天 06:50，按路径分层采样）', cron: '50 6 * * *', mod: require('./jobs/probe-daily') },
  { name: 'scenic-sync', label: '景区库变更后清搜索缓存', cron: '5,35 * * * *', mod: require('./jobs/scenic-sync') },
  { name: 'scenic-geo', label: '4A 坐标补齐（OSM，1 req/s）', cron: '* * * * *', mod: require('./jobs/scenic-geo') },
  { name: 'scenic-import', label: '4A 入库 + 补海拔（有新增才跑）', cron: '15,45 * * * *', mod: require('./jobs/scenic-import') },
  { name: 'backup', label: '每日备份（留 7 份）', cron: '30 3 * * *', mod: require('./jobs/backup') },
  { name: 'nation-grid', label: '全国格点预热（每 4 小时）', cron: '3 */4 * * *', mod: require('./jobs/nation-warm') },
  { name: 'morning-brief', label: '早安简报（每天 07:00）', cron: '0 7 * * *', mod: require('./jobs/morning-brief') },
  { name: 'hf-probe', label: '华风爱科可用性巡检（熔断时每 40 分钟）', cron: '7,47 * * * *', mod: require('./jobs/hf-probe') },
  { name: 'cn-probe', label: '中国天气网景区站巡检（每 30 分钟）', cron: '13,43 * * * *', mod: require('./jobs/cn-probe') },
  { name: 'cn-scan', label: '景区站全量扫描（每周日 04:10）', cron: '10 4 * * 0', mod: require('./jobs/cn-scan') },
  { name: 'api-guard', label: 'API 用量巡检（每小时，超阈值发邮件）', cron: '25 * * * *', mod: require('./jobs/api-guard') },
  { name: 'scenic-audit', label: '景区数据体检（每天 04:10，坐标越界/海拔可疑）', cron: '10 4 * * *', mod: require('./jobs/scenic-audit') },
  { name: 'scenic-peaks', label: '景区山顶海拔重算（每周日 03:40，只产候选不写库）', cron: '40 3 * * 0', mod: require('./jobs/scenic-peaks') },
  { name: 'lake-daily', label: '湖温账本日更（每天 06:10，一次补 16 天）', cron: '10 6 * * *', mod: require('./jobs/lake-daily') },
  { name: 'lake-insight', label: '湖温周报（每周一 07:30，豆包分析）', cron: '30 7 * * 1', mod: require('./jobs/lake-insight') },
  { name: 'earthdata-renew', label: 'Earthdata token 到期自检（每天 05:40，剩 21 天内自动续）', cron: '40 5 * * *', mod: require('./jobs/earthdata-renew') },
  /* 每小时一批、每批 2 条（81 坐标/条）：库已基本扫完，只是接 scenic-import 的零星新增。
     以前每 10 分钟 190 条 ≈ 1.5 万坐标/轮，是 Open-Meteo 额度被打空的主因。 */
  { name: 'elev-scan', label: '山名景区海拔量级筛查（每小时一批，结果落 /data）', cron: '7 * * * *', mod: require('./jobs/elev-scan') },
  /* 23 分跑，与 cn-probe(7/47)、elev-scan(7) 错开；一小时一采，一天 24 个样本够算日极值 */
  { name: 'peak-log', label: '山顶站实况采样（账本的山头真值）', cron: '23 * * * *', mod: require('./jobs/peak-log') },
  { name: 'radar-warm', label: '雷达帧切换预热（每 10 分钟，对齐 RainViewer 换帧）', cron: '2-59/10 * * * *', mod: require('./jobs/radar-warm') },
  { name: 'tier-check', label: '三档海拔回归（每天 07:20，点档后 summit 必须恒定）', cron: '20 7 * * *', mod: require('./jobs/tier-check') },
];

const byName = {};
for (const j of JOBS) byName[j.name] = j;

/* ---------- 状态 ---------- */
let STATE = {};
try { STATE = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {}; } catch (e) { STATE = {}; }

function saveState() {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(STATE)); } catch (e) { /* 忽略 */ }
}

function stamp(ts = Date.now()) {
  const d = new Date(ts + 8 * 3600 * 1000);
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

/* ---------- 迷你 cron：支持通配、步长、逗号列表、区间 ---------- */
function parseField(expr, min, max) {
  const out = new Set();
  for (const part of String(expr).split(',')) {
    const seg = part.trim();
    if (!seg) continue;
    let step = 1;
    let body = seg;
    const slash = seg.indexOf('/');
    if (slash > 0) {
      step = Number(seg.slice(slash + 1)) || 1;
      body = seg.slice(0, slash);
    }
    let lo, hi;
    if (body === '*') { lo = min; hi = max; }
    else if (body.indexOf('-') > 0) {
      const [a, b] = body.split('-').map(Number);
      lo = a; hi = b;
    } else {
      lo = Number(body); hi = lo;
    }
    if (!isFinite(lo) || !isFinite(hi)) continue;
    for (let v = lo; v <= hi; v += step) if (v >= min && v <= max) out.add(v);
  }
  return out;
}

const CACHE = new Map();
function fields(cron) {
  if (CACHE.has(cron)) return CACHE.get(cron);
  const p = cron.trim().split(/\s+/);
  const f = {
    mi: parseField(p[0] || '*', 0, 59),
    h: parseField(p[1] || '*', 0, 23),
    dom: parseField(p[2] || '*', 1, 31),
    mon: parseField(p[3] || '*', 1, 12),
    dow: parseField(p[4] || '*', 0, 6),
  };
  CACHE.set(cron, f);
  return f;
}

function hit(cron, t) {
  const f = fields(cron);
  return f.mi.has(t.mi) && f.h.has(t.h) && f.dom.has(t.dom) && f.mon.has(t.mon) && f.dow.has(t.dow);
}

/* 东八区，容器时区可能是 UTC */
function nowParts(ts = Date.now()) {
  const d = new Date(ts + 8 * 3600 * 1000);
  return {
    mi: d.getUTCMinutes(), h: d.getUTCHours(), dom: d.getUTCDate(),
    mon: d.getUTCMonth() + 1, dow: d.getUTCDay(),
    key: d.toISOString().slice(0, 15),
  };
}

/* 下一次触发时间：从下一分钟起找，最多 8 天 */
function nextRun(cron, from = Date.now()) {
  const start = Math.floor(from / 60000) * 60000 + 60000;
  for (let i = 0; i < 8 * 1440; i++) {
    const ts = start + i * 60000;
    if (hit(cron, nowParts(ts))) return ts;
  }
  return null;
}

/* ---------- 执行 ---------- */
const running = {};

async function fire(job, manual) {
  if (!job) return { ok: false, msg: '未知任务' };
  if (running[job.name]) return { ok: false, msg: '上一轮还没跑完' };
  running[job.name] = 1;
  const t0 = Date.now();
  let msg = '';
  let ok = true;
  try {
    const r = await Promise.resolve(job.mod.run(manual ? { force: true } : undefined));
    if (r === null || r === undefined) { running[job.name] = 0; return { ok: true, msg: '空转' }; }
    /* 任务自己用 { ok: 0 } 明确表示失败（站号丢失、回归异常），不能只看有没有抛异常：
       以前 try/catch 跑通就记成功，后台把 cn-scan 中止、hf-probe 探测失败都显示成绿的。
       想表达「正常跳过」的任务用 { ok: 1, skipped: 1 }。 */
    if (r && typeof r === 'object' && (r.ok === 0 || r.ok === false)) ok = false;
    /* 任务返回对象时取 msg 字段，否则日志里会出现 [object Object] */
    msg = typeof r === 'object' && r !== null ? String(r.msg || JSON.stringify(r).slice(0, 200)) : String(r);
    log.line(job.name, (manual ? 'MANUAL ' : '') + msg + ` (${Date.now() - t0}ms)`);
  } catch (e) {
    ok = false;
    msg = 'ERR ' + (e && e.message ? e.message : String(e));
    log.line(job.name, msg);
  } finally {
    running[job.name] = 0;
  }
  STATE[job.name] = {
    last: stamp(), ts: Date.now(), ms: Date.now() - t0, ok, msg: msg.slice(0, 300),
  };
  saveState();
  return { ok, msg };
}

let lastKey = {};
let timer = null;

function tick() {
  const t = nowParts();
  for (const job of JOBS) {
    const id = job.name + '@' + t.key;
    if (lastKey[job.name] === id) continue;
    if (!hit(job.cron, t)) continue;
    lastKey[job.name] = id;
    fire(job, false);
  }
  const wait = 60000 - (Date.now() % 60000) + 1000;
  timer = setTimeout(tick, wait);
  if (timer.unref) timer.unref();
}

function start() {
  if (timer) return;
  log.line('scheduler', 'start jobs=' + JOBS.map((j) => j.name).join(','));
  /* 部署完 25 秒先跑一遍轻量任务，日志里立刻能看到结果 */
  setTimeout(() => {
    fire(byName.health);
    fire(byName['cache-clean']);
    fire(byName['scenic-sync']);
  }, 25000);
  tick();
}

function runNow(name) {
  const job = byName[name];
  if (!job) return { ok: false, msg: '未知任务' };
  if (running[name]) return { ok: false, msg: '正在运行中' };
  fire(job, true);
  return { ok: true, msg: '已触发，稍后刷新看结果' };
}

function status() {
  return JOBS.map((j) => {
    const st = STATE[j.name] || null;
    const nx = nextRun(j.cron);
    return {
      name: j.name,
      label: j.label,
      cron: j.cron,
      running: !!running[j.name],
      last: st && st.last,
      ms: st && st.ms,
      ok: st ? st.ok : null,
      msg: st && st.msg,
      next: nx ? stamp(nx) : '',
    };
  });
}

module.exports = { start, runNow, status, JOBS, byName };