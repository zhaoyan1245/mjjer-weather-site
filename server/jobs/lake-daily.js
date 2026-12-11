'use strict';
/* 湖温账本日更：每天把「昨天」的日气温写进账本，并把水温递推一格
 *
 * 取源：Open-Meteo forecast 的 past_days=16。
 *   为什么不用它的 /archive：archive 是 ERA5 纯再分析，青藏高原冬季系统性偏冷
 *   （青海湖实测日气温能低到 -26℃，而 WWO 报 -11.7℃），拿它当递推输入会把湖温一路带偏。
 *   forecast 的 past_days 是 IFS/ERA5 融合的 best_match，且是实测回填，离真值更近。
 *
 * 为什么一次要拉 16 天却又只写「今天以前」：
 *   - 拉 16 天是为了断档自愈。任务失败两天，第三天一跑就把空缺补齐，不用手工补数据。
 *   - 只写到昨天，是因为今天的日最高/最低温还是半截数，写进去等于给模型喂假料。
 *
 * 批量：OM 支持多坐标逗号分隔，一次请求能返回上百个点的逐日值。
 *   209 个湖分 3 批、3 次请求跑完，比逐湖请求省 200 次配额——考虑到这台机器的出口 IP
 *   在 OM 上本来就被降额（整日 429），省配额不是优化，是能不能跑下去的问题。
 */

const C = require('../core');
const DB = require('../lakedb');
const BOOK = require('../lakebook');
const log = require('./log');

const CHUNK = 80;
const PAST = 16;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchBatch(lakes) {
  const out = new Map();
  for (let i = 0; i < lakes.length; i += CHUNK) {
    const part = lakes.slice(i, i + CHUNK);
    const lat = part.map((l) => Number(l.lat).toFixed(4)).join(',');
    const lon = part.map((l) => Number(l.lon).toFixed(4)).join(',');
    const url = 'https://api.open-meteo.com/v1/forecast'
      + `?latitude=${lat}&longitude=${lon}`
      + '&daily=temperature_2m_max,temperature_2m_min'
      + `&past_days=${PAST}&forecast_days=1&timezone=Asia%2FShanghai`;
    const j = await C.httpJson(url, 30000);
    if (!j) {
      log.line('lake-daily', `批次 ${i / CHUNK + 1} 取数失败（可能 429）`);
      continue;
    }
    const arr = Array.isArray(j) ? j : [j];
    arr.forEach((r, k) => {
      if (r && r.daily && part[k]) out.set(part[k].id, r.daily);
    });
    await sleep(1500);
  }
  return out;
}

async function run() {
  const seeded = BOOK.seed();
  const lakes = DB.allLakes();
  if (!lakes.length) return `账本为空，seed=${JSON.stringify(seeded)}`;

  const data = await fetchBatch(lakes);
  const today = BOOK.ymd();
  let wrote = 0;
  let skipped = 0;
  let noSrc = 0;

  for (const lake of lakes) {
    const d = data.get(lake.id);
    if (!d || !Array.isArray(d.time)) { noSrc++; continue; }
    const last = DB.lastDaily(lake.id);
    const lastDate = last ? last.date : '';
    /* 递推基准取库里最新一条，不要用批次里的，否则重跑会从旧值往回退 */
    let cur = lake;
    for (let i = 0; i < d.time.length; i++) {
      const date = d.time[i];
      if (date >= today) break;          /* 今天不写 */
      if (date <= lastDate) { skipped++; continue; }
      const tmax = d.temperature_2m_max ? d.temperature_2m_max[i] : null;
      const tmin = d.temperature_2m_min ? d.temperature_2m_min[i] : null;
      if (tmax == null || tmin == null) continue;
      const tmean = (Number(tmax) + Number(tmin)) / 2;
      const r = BOOK.step(cur, date, tmean, tmin, tmax, 'om');
      cur = Object.assign({}, cur, { t_water: r.tWater });
      wrote++;
    }
  }

  const audit = BOOK.audit();
  const msg = `seed+${seeded.added}/共${seeded.total} 写入${wrote} 跳过${skipped} 无源${noSrc} 断档${audit.staleCount}`;
  return msg;
}

module.exports = { run };

if (require.main === module) {
  run().then((r) => { console.log(r); log.line('lake-daily', r); }).catch((e) => {
    console.error(e); log.line('lake-daily', 'ERR ' + e.message);
  });
}