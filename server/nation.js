'use strict';
/* 全国天气格点：给「全国」页做热力底图
   数据源 Open-Meteo 批量接口（零额度），2.5° 网格覆盖 73~133E / 18~53N，
   一次抓气温、降水、云量三个字段。
   15 行 × 25 列 = 375 点（2.5° 一格，纬度 53→18、经度 73→133）—— Open-Meteo 免费档
   按「每个 location 算一次调用」计费，上限 600 次/分钟、10000 次/天，所以串行发出；
   缓存 4 小时 15 分（TTL 15300s），配合 scheduler 每 4 小时预热一次，
   日常用户几乎都命中缓存；12 次/天 × 375 点 ≈ 4500 次调用，远低于 10000/天 上限。 */
const fs = require('fs');
const path = require('path');
const C = require('./core');

const LAT0 = 18;
const LAT1 = 53;
const LON0 = 73;
const LON1 = 133;
const STEP = 2.5;
const ROWS = Math.round((LAT1 - LAT0) / STEP) + 1;      /* 15 */
const COLS = Math.round((LON1 - LON0) / STEP) + 1;      /* 25 */

const BATCH = 100;      /* 100 个 location/请求，接口上限 */
const RETRY = 3;
const TTL = 15300;      /* 4 小时 15 分。格点 15×25=375 个坐标，Open-Meteo 按坐标计额度，
                           免费档 1 万次/天，2 小时一轮就吃掉 4500+，压到 4 小时约 2250/天 */

/* 这份缓存不吃 core 的构建指纹：指纹把 server 下所有 .js 的 mtime 都算进去，
   后端一改代码全国格点就整份作废，用户就得重新等一次抓取。
   格点数据结构是固定的（数组），用自带 schema 版本号即可。 */
const SCHEMA = 7;   /* 7：帧里加 snowfall/cloud_cover，全国图降雪、云量也要能播时间轴；
                           6：加 windDir（10 米风向）；
                           5：加 hourly 预报帧（气温/降水/风速各 12 小时），天气地图要能播放 */
const HOURS = 12;   /* 动画帧数：now + 未来 11 小时。多点一小时只多数组长度，不多计额度 */
const CACHE_FILE = path.join(C.CACHE_DIR, 'nation-grid.json');
const MIN_GAP = 600000;      /* 普通请求触发抓取的最小间隔 10 分钟 */
const FORCE_GAP = 300000;    /* 手动「刷新」的最小间隔 5 分钟 */
let lastTry = 0;
let dailyBlockUntil = 0;     /* 撞到每日额度后，到这个时间点前不再打接口 */

function readCache() {
  try {
    const o = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (!o || o.v !== SCHEMA || !o.data) return null;
    return { data: o.data, fresh: (o.exp || 0) > Math.floor(Date.now() / 1000) };
  } catch (e) { return null; }
}
function writeCache(data, ttl) {
  const tmp = CACHE_FILE + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify({ v: SCHEMA, exp: Math.floor(Date.now() / 1000) + ttl, data }));
    fs.renameSync(tmp, CACHE_FILE);
  } catch (e) { try { fs.unlinkSync(tmp); } catch (e2) {} }
}
function nextUtcMidnight() {
  const d = new Date();
  d.setUTCHours(24, 0, 0, 0);
  return d.getTime();
}

function points() {
  const out = [];
  for (let r = 0; r < ROWS; r++) {
    const lat = LAT1 - r * STEP;   /* 第 0 行在北端，方便前端按图逐行铺 */
    for (let c = 0; c < COLS; c++) {
      const lon = LON0 + c * STEP;
      out.push([lat, lon]);
    }
  }
  return out;
}

async function batchFetch(pts, tryNo) {
  const lat = pts.map((p) => p[0].toFixed(2)).join(',');
  const lon = pts.map((p) => p[1].toFixed(2)).join(',');
  /* 直连 fetch，不经 core 出口闸：Open-Meteo 被关掉时格点预热直接停 */
  if (!C.srcEnabled('openmeteo')) return null;
  const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + lat +
    '&longitude=' + lon +
    '&current=temperature_2m,precipitation,rain,snowfall,cloud_cover,wind_speed_10m,wind_direction_10m' +
    '&hourly=temperature_2m,precipitation,wind_speed_10m,snowfall,cloud_cover&forecast_hours=' + HOURS +
    '&daily=snowfall_sum&timezone=UTC&forecast_days=1';
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 25000);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) {
      if (r.status === 429) {
        /* 分清两种 429：分钟级限流等一等还能过；每日额度用完等到 UTC 零点也没用，
           继续重试只会白白刷日志，直接熔断到明天 */
        let txt = '';
        try { txt = await r.text(); } catch (e) {}
        if (/Daily API request limit/i.test(txt)) {
          dailyBlockUntil = nextUtcMidnight();
          return null;
        }
        if (tryNo < RETRY) {
          await new Promise((res) => setTimeout(res, 25000));
          return batchFetch(pts, tryNo + 1);
        }
        return null;
      }
      if (tryNo < RETRY) {
        await new Promise((res) => setTimeout(res, 1200 * (tryNo + 1)));
        return batchFetch(pts, tryNo + 1);
      }
      return null;
    }
    const j = await r.json();
    return Array.isArray(j) ? j : [j];
  } catch (e) {
    if (tryNo < RETRY) {
      await new Promise((res) => setTimeout(res, 1200 * (tryNo + 1)));
      return batchFetch(pts, tryNo + 1);
    }
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function build(force) {
  if (!force) {
    const hit = readCache();
    if (hit && hit.data && hit.data.ok >= hit.data.total * 0.98) return hit.data;
  }
  if (Date.now() < dailyBlockUntil) return null;   /* 今日额度已尽，等恢复 */
  const gap = force ? FORCE_GAP : MIN_GAP;
  if (lastTry && Date.now() - lastTry < gap) return null;   /* 防抖：不给接口做无意义的重复打击 */
  lastTry = Date.now();

  const all = points();
  const chunks = [];
  for (let i = 0; i < all.length; i += BATCH) chunks.push(all.slice(i, i + BATCH));

  const temp = new Array(all.length).fill(null);
  const precip = new Array(all.length).fill(null);
  const rain = new Array(all.length).fill(null);
  const snow = new Array(all.length).fill(null);
  const snowDay = new Array(all.length).fill(null);   /* 今日累计降雪，比当前时刻更有参考价值 */
  const cloud = new Array(all.length).fill(null);
  const wind = new Array(all.length).fill(null);   /* 10 米风速 m/s，天气地图的风速图层用 */
  /* 风向（度，气象定义：风从哪个方向吹来）。同一次请求多要一个变量不加额度，
     全国图的云层飘动、雨丝倾斜都靠它 */
  const windDir = new Array(all.length).fill(null);

  /* 预报帧：每帧一个与格点同长的数组，动画就是换帧换色斑。
     只用 hourly（同一次请求里带回来），不额外增加任何调用次数 */
  const frames = [];
  for (let h = 0; h < HOURS; h++) {
    frames.push({
      temp: new Array(all.length).fill(null),
      precip: new Array(all.length).fill(null),
      wind: new Array(all.length).fill(null),
      snow: new Array(all.length).fill(null),
      cloud: new Array(all.length).fill(null),
    });
  }
  let hours = null;

  /* 串行发出：免费档按 location 计调用，并发只会更快撞 429 */
  for (let my = 0; my < chunks.length; my++) {
    const arr = await batchFetch(chunks[my], 0);
    if (!arr) continue;
    for (let k = 0; k < arr.length; k++) {
      const cur = arr[k] && arr[k].current;
      if (!cur) continue;
      const at = my * BATCH + k;
      if (at >= all.length) break;
      if (cur.temperature_2m != null) temp[at] = Math.round(cur.temperature_2m * 10) / 10;
      if (cur.precipitation != null) precip[at] = Math.round(cur.precipitation * 10) / 10;
      if (cur.rain != null) rain[at] = Math.round(cur.rain * 10) / 10;
      if (cur.snowfall != null) snow[at] = Math.round(cur.snowfall * 10) / 10;
      const ds = arr[k].daily && arr[k].daily.snowfall_sum;
      if (ds && ds[0] != null) snowDay[at] = Math.round(ds[0] * 10) / 10;
      if (cur.cloud_cover != null) cloud[at] = Math.round(cur.cloud_cover);
      if (cur.wind_speed_10m != null) wind[at] = Math.round(cur.wind_speed_10m * 10) / 10;
      if (cur.wind_direction_10m != null) windDir[at] = Math.round(cur.wind_direction_10m);

      const hy = arr[k].hourly;
      if (hy) {
        if (!hours && Array.isArray(hy.time)) hours = hy.time;
        for (let h = 0; h < HOURS; h++) {
          const f = frames[h];
          if (!f) break;
          const tv = hy.temperature_2m && hy.temperature_2m[h];
          const pv = hy.precipitation && hy.precipitation[h];
          const wv = hy.wind_speed_10m && hy.wind_speed_10m[h];
          const sv = hy.snowfall && hy.snowfall[h];
          const cv2 = hy.cloud_cover && hy.cloud_cover[h];
          if (tv != null) f.temp[at] = Math.round(tv * 10) / 10;
          if (pv != null) f.precip[at] = Math.round(pv * 10) / 10;
          if (wv != null) f.wind[at] = Math.round(wv * 10) / 10;
          if (sv != null) f.snow[at] = Math.round(sv * 10) / 10;
          if (cv2 != null) f.cloud[at] = Math.round(cv2);
        }
      }
    }
    if (my < chunks.length - 1) await new Promise((res) => setTimeout(res, 120));
  }

  const okCount = temp.filter((v) => v != null).length;
  if (!okCount) return null;

  const out = {
    rows: ROWS,
    cols: COLS,
    lat0: LAT1,
    lon0: LON0,
    step: STEP,
    latMin: LAT0,
    temp,
    precip,
    rain,
    snow,
    snowDay,
    cloud,
    wind,
    windDir,
    ok: okCount,
    total: all.length,
    t: Date.now(),
    /* 动画帧：hours 是 UTC 时刻（秒），frames[h] 与上面同名的场结构一致 */
    hours: hours || null,
    frames: frames.some((f) => f.temp.some((v) => v != null)) ? frames : null,
  };
  /* 补齐了缓存 2 小时；缺一部分只缓存 3 分钟，让下一次刷新尽快补齐 */
  const full = okCount >= all.length * 0.98;
  if (okCount > all.length * 0.4) writeCache(out, okCount >= all.length * 0.98 ? TTL : 180);
  return out;
}

/* 取数策略：先给能用的，再后台续命
   1) 新鲜缓存 → 直接返回
   2) 过期缓存 → 立刻返回旧数据(stale:true)，同时后台抓新的（不阻塞用户）
   3) 一点缓存都没有 → 才同步抓，且带超时上限，超时就返回 null 让前端给重试按钮
   第三方接口（Open-Meteo）会限流、会抽风，任何情况下都不该让用户盯着转圈。 */
let refreshing = null;
function refreshInBackground() {
  if (refreshing) return refreshing;
  refreshing = build(true).catch(() => null).finally(() => { refreshing = null; });
  return refreshing;
}

function full(g) { return g && g.ok >= (g.total || 1) * 0.98; }

async function get(waitMs) {
  const fresh = readCache();
  if (fresh && fresh.fresh && fresh.data && full(fresh.data)) {
    return Object.assign({}, fresh.data, { stale: false });
  }
  const old = fresh || readCache();
  if (old && old.data && old.data.ok) {
    refreshInBackground();
    return Object.assign({}, old.data, {
      stale: true,
      ageSec: Math.max(0, Math.round((Date.now() - (old.data.t || Date.now())) / 1000)),
    });
  }
  if (Date.now() < dailyBlockUntil) return null;   /* 无缓存又没额度，直接让前端给提示 */
  const limit = waitMs || 15000;
  const d = await Promise.race([
    build(true),
    new Promise((res) => setTimeout(() => res('TIMEOUT'), limit)),
  ]);
  if (d === 'TIMEOUT' || !d) return null;
  return Object.assign({}, d, { stale: false });
}

/* 预热：定时任务调用，强制重抓一遍并刷新缓存，让用户请求永远命中热缓存
   返回一行日志文本，scheduler 会写进 /data/jobs.log 并在后台页面展示 */
async function warm() {
  const t0 = Date.now();
  const d = await build(true);
  const ms = Date.now() - t0;
  if (!d) return 'FAIL 格点全部抓取失败（可能被 429 限流）';
  const pct = Math.round((d.ok / d.total) * 100);
  return `OK ${d.ok}/${d.total}(${pct}%) ${(ms / 1000).toFixed(1)}s`;
}

/* 缓存还有多少秒到期 / 今日是否被额度熔断，给后台与接口提示用 */
function cacheTtl() {
  const hit = readCache();
  if (!hit) return -1;
  return Math.round(((hit.data && hit.data.t ? hit.data.t + TTL * 1000 : 0) - Date.now()) / 1000);
}
function quotaBlocked() {
  return Date.now() < dailyBlockUntil ? Math.round((dailyBlockUntil - Date.now()) / 1000) : 0;
}

module.exports = { build, get, warm, refreshInBackground, cacheTtl, quotaBlocked, ROWS, COLS, TTL };