'use strict';
/* 景区海拔「量级偏低」筛查（跑在天气容器内，结果落 /data）
 *
 * 背景：库里有一批「名字是山、海拔却报出山脚值」的景区。天堂寨 69m（主峰 1729m）、
 * 洛阳白云山 325m（玉皇顶 2216m）这种，山顶温度会整体偏高 8~12℃。
 *
 * 为什么用 DEM 只判量级、不定值：实测密集扫描（81 点 / 22km）系统偏低 70~300m，
 * 茅山真值 372m 只扫到 228m，清源山反而扫高到 550m（捡了隔壁山头）。
 * 所以这里只回答一个问题——「这个景区周边到底有没有远高于当前值的高地」，
 * 有就进待核清单，具体值由人工按公开资料核定（写进 elev-manual.json）。
 *
 * 为什么要分段：457 条 × 3.2s ≈ 24 分钟，塞进一次任务会顶到超时。
 * 每次 run 只处理一批（默认 110 条），状态落 /data/elev-scan.json，下次从断点继续。
 */

const fs = require('fs');
const path = require('path');
const C = require('../core');
const U = require('../usage');

const FILE = () => path.join(C.CFG.dataDir, 'elev-scan.json');
/* 间隔按数据源定：Open-Meteo 要 1.6s，OpenTopoData 公开实例限 1 次/秒（1100ms 够）；
   OM_OFF=1 时直接跳过主源，省掉一次 429 往返（实测每条能省 0.9s） */
const GAP_MS = Number(process.env.ELEV_GAP_MS) || 1600;
const OM_OFF = process.env.ELEV_OM_OFF === '1';
const SPAN = 0.08;            /* ±0.08° 约 9km，再大就会把隔壁山脉扫进来 */
const STEP = 0.02;            /* 约 2.2km 一格，9×9=81 点，一次请求打完 */
const MOUNT = /(山|峰|岭|岳|顶|寨|崖|岩|峡)/;

function readState() {
  try { return JSON.parse(fs.readFileSync(FILE(), 'utf8')) || { t: 0, done: {} }; }
  catch (e) { return { t: 0, done: {} }; }
}
function writeState(s) {
  try { fs.writeFileSync(FILE(), JSON.stringify(s)); } catch (e) { /* 落盘失败不该拖垮任务 */ }
}

/* 候选：全部有代表海拔和坐标的景区，不再只挑「名字像山且偏低」的那批。
 *
 * 为什么扩：三档海拔上线后，山脚值只能靠这份扫描给出（库里 foot_elev>0 只有 1 条），
 * 而「没有子景点的 A 级景区」恰恰是最需要三档的一批——它们连一个可以当山腰的
 * 景点高程都没有，只能靠 DEM 网格给山脚、再用折中值当山腰。
 * 排序按海拔从高到低：先把 771 座 elev>=250 的真山扫出来，剩下的平地景区慢慢补。
 * 名字像山的排在同海拔前面，保证原来「量级偏低」那批（天堂寨 69m 之类）最先被翻到。 */
function candidates() {
  let db = null;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(path.join(C.CFG.dataDir, 'scenic.db'), { readOnly: true });
    const rows = db.prepare('SELECT id,name,level,province,elev,lat,lon FROM scenic WHERE elev>0 AND lat IS NOT NULL AND lon IS NOT NULL').all() || [];
    return rows
      .filter((r) => isFinite(Number(r.lat)) && isFinite(Number(r.lon)) && Number(r.lat) && Number(r.lon))
      .sort((a, b) => (Number(b.elev) || 0) - (Number(a.elev) || 0)
        || (MOUNT.test(b.name || '') ? 1 : 0) - (MOUNT.test(a.name || '') ? 1 : 0));
  } catch (e) {
    return [];
  } finally {
    try { if (db) db.close(); } catch (e) {}
  }
}

/* 81 个格点先算好，两个数据源共用同一套取样，结果才能对比 */
function gridPoints(lat, lon) {
  const pts = [];
  for (let dy = -4; dy <= 4; dy++) {
    for (let dx = -4; dx <= 4; dx++) {
      pts.push([+(lat + dy * STEP).toFixed(4), +(lon + dx * STEP).toFixed(4)]);
    }
  }
  return pts;
}

/* 同一批 81 个点里，最高的那格当峰值，最低的 10% 分位当「山脚候选」。
   不用 min：±9km 的框里最低点可能是 8 公里外的一条河谷，
   作者注释里已经踩过这个坑（茅山 372m 扫到 228m、清源山反被隔壁山头带高）。
   81 点的 10 分位就是排序后第 8 个，能滤掉单个异常谷底。 */
function stats(nums, src) {
  const sorted = nums.filter((v) => typeof v === 'number' && isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  return {
    mx: sorted[sorted.length - 1],
    foot: sorted[Math.floor(sorted.length * 0.1)],
    mn: sorted[0],
    n: sorted.length,
    src: src || 'om',
  };
}

/* 主源：Open-Meteo（Copernicus 90m）。免费额度按天给，用尽就整批 429，
   所以这里只试一次，失败立刻换源——之前重试 3 次要白等 24 秒，等于把整批拖死 */
async function fromOpenMeteo(pts) {
  const url = 'https://api.open-meteo.com/v1/elevation?latitude='
    + pts.map((p) => p[0]).join(',') + '&longitude=' + pts.map((p) => p[1]).join(',');
  /* Open-Meteo 免费档按「坐标数」计费，不按请求数：一次 81 点的批量请求在平台侧
     就是 81 次消耗。以前这里走裸 fetch、完全没记账，看板上看不见这一块。 */
  U.bump(url, pts.length);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
      if (r.status === 429) return null;          // 额度用尽，不值得重试
      if (r.status !== 200) { await new Promise((s) => setTimeout(s, 2000)); continue; }
      const j = await r.json();
      if (!j || !Array.isArray(j.elevation)) return null;
      return stats(j.elevation, 'om');
    } catch (e) {
      await new Promise((s) => setTimeout(s, 2000));
    }
  }
  return null;
}

/* 备源：OpenTopoData 的 SRTM 30m（分辨率比 Copernicus 90m 细，山脚更贴实际）。
   公开实例限 1 次/秒、单次最多 100 个点、1000 次/天，正好一次请求打完 81 点。
   实测 2026-12-11：黄山 392（真值汤口 400）、华山 363（玉泉院 400）、崀山 311（真值 310）、
   天门山 178（索道下站 200）都对得上；庐山 63（威家 300）偏到九江平原、
   峨眉山 845（报国寺 550）偏高——所以它只能当「候选」，不能当核定值。 */
async function fromSRTM(pts) {
  const loc = pts.map((p) => p[0] + ',' + p[1]).join('|');
  const url = 'https://api.opentopodata.org/v1/srtm30m?locations=' + encodeURIComponent(loc);
  U.bump(url, pts.length);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': 'wx-elevscan/1.0' } });
      if (r.status === 429) { await new Promise((s) => setTimeout(s, 5000)); continue; }
      if (r.status !== 200) { await new Promise((s) => setTimeout(s, 3000)); continue; }
      const j = await r.json();
      if (!j || !Array.isArray(j.results)) return null;
      return stats(j.results.map((x) => x.elevation), 'srtm');
    } catch (e) {
      await new Promise((s) => setTimeout(s, 3000));
    }
  }
  return null;
}

async function gridMax(lat, lon) {
  const pts = gridPoints(lat, lon);
  if (OM_OFF) return await fromSRTM(pts);
  return (await fromOpenMeteo(pts)) || (await fromSRTM(pts));
}

/* 逐点原始值（只有寻峰需要，统计值被 stats 聚掉了） */
async function rawPoints(pts) {
  const loc = pts.map((p) => p[0] + ',' + p[1]).join('|');
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch('https://api.opentopodata.org/v1/srtm30m?locations=' + encodeURIComponent(loc),
        { headers: { 'user-agent': 'wx-elevscan/1.0' } });
      if (r.status === 429) { await new Promise((s) => setTimeout(s, 6000)); continue; }
      if (r.status !== 200) { await new Promise((s) => setTimeout(s, 3000)); continue; }
      const j = await r.json();
      if (!j || !Array.isArray(j.results)) { await new Promise((s) => setTimeout(s, 2000)); continue; }
      return j.results.map((x, k) => ({ lat: pts[k][0], lon: pts[k][1], e: x.elevation }));
    } catch (e) { await new Promise((s) => setTimeout(s, 3000)); }
  }
  return null;
}

/* 寻峰补救：景区坐标若落在县城/山脚镇上，±9km 的框里根本没有主峰，
   dem 会比库海拔低几百米，山脚算出来就是旁边河谷的底（天堂寨 1729→457、
   白云山 2216→1113、白石山 2096→1295、龟峰山 1320→487）。
   这时向外扩到 ±0.45° 找真正的最高点，再以该点为中心重算 9×9。
   扩圈只用于取高程剖面，景区坐标（天气锚点）一概不动。 */
async function rescueBox(lat, lon, elev) {
  const SPAN = 0.20, ST = 0.04;
  const n = Math.round(SPAN / ST);
  const pts = [];
  for (let y = -n; y <= n; y++) {
    for (let x = -n; x <= n; x++) pts.push([+(lat + y * ST).toFixed(4), +(lon + x * ST).toFixed(4)]);
  }
  let all = [];
  for (let i = 0; i < pts.length; i += 100) {
    const part = await rawPoints(pts.slice(i, i + 100));
    if (!part) return null;
    all = all.concat(part);
  }
  const usable = all.filter((p) => typeof p.e === 'number' && isFinite(p.e));
  if (!usable.length) return null;
  /* 必须「像这座山」才认：海拔贴库值 ±250m 以内。
     放宽到 ±50km 会把隔壁更高的山扫进来——实测龟峰 486m 被 30km 外的
     武夷山 2018m 顶掉、神农山 467m 被太行主脊 1391m 顶掉，
     一旦认错，山脚档就全错，宁可不出档位。 */
  const near = usable.filter((p) => Math.abs(p.e - elev) <= 250);
  if (!near.length) return null;
  near.sort((a, b) => Math.abs(a.e - elev) - Math.abs(b.e - elev) || b.e - a.e);
  const peak = near[0];
  const g = await gridMax(peak.lat, peak.lon);
  if (!g || g.mx == null || (elev - g.mx) > 300) return null;
  g.peak = [peak.lat, peak.lon];
  g.peakElev = peak.e;
  return g;
}

/* limit：本次处理多少条；返回进度和解出的可疑项
   一条 = 81 个高程坐标。Open-Meteo 免费档 1 万 locations/天，还要给全国格点
   （nation.js 589 点 × 6 轮 ≈ 3500）和业务兜底留余量，所以默认只推 2 条/轮：
   每小时 48 条 = 3888 坐标/天。库已基本扫完，这里只是给 scenic-import 补录的零星新增用。 */
async function run(opts = {}) {
  const limit = Math.max(1, Math.min(20, Number(opts.limit) || 2));
  const all = candidates();
  if (!all.length) return { ok: 1, skipped: 1, msg: '没有候选景区' };

  const st = readState();

  /* 失败超过 6 小时的条目放回重试队列：上游是「当天额度耗尽」，第二天才恢复，
     而 failed 一旦写进 done 就永久跳过，等于把当天的倒霉当成永久结论。 */
  const STALE = 6 * 3600;
  const now = Math.floor(Date.now() / 1000);
  let revived = 0;
  for (const [id, x] of Object.entries(st.done || {})) {
    if (x && x.failed && (now - (x.t || 0)) > STALE) { delete st.done[id]; if (st.fail) delete st.fail[id]; revived++; }
  }
  if (revived) writeState(st);

  const todo = all.filter((r) => !st.done[r.id]);
  if (!todo.length) {
    const bad = Object.values(st.done).filter((x) => (x.diff || 0) > 250);
    return { ok: 1, msg: `已全部扫完 ${all.length} 条，可疑 ${bad.length} 条`, total: all.length, left: 0, bad: bad.length };
  }

  const batch = todo.slice(0, limit);
  let done = 0, streak = 0;
  for (const r of batch) {
    const cur = Number(r.elev) || 0;
    let g = await gridMax(Number(r.lat), Number(r.lon));
    /* 网格明显够不着库海拔 → 坐标大概落在县城，向外寻峰再来一遍 */
    let rescued = 0;
    if (g && g.mx != null && cur > 300 && (cur - g.mx) > 300) {
      const g2 = await rescueBox(Number(r.lat), Number(r.lon), cur);
      if (g2) { g = g2; rescued = 1; }
    }
    /* 取不到 DEM 时**不能写进 done**：原来不管成功失败都记一条，
       一次网络抖动就把这条永久标成「已完成」，永远不会重试。
       实测 516 条里 465 条 dem 为 null，等于九成的扫描是空转的。 */
    if (!g || g.mx == null) {
      /* 连续 6 条都失败，基本可以断定是上游把当天额度用尽了（实测 /v1/elevation
         直接回 429），这时候继续跑只是在烧重试次数，会把整批条目刷成 failed。
         直接收工，不记账，等下一个 10 分钟的批次再看。 */
      if (++streak >= 6) {
        writeState(st);
        return {
          ok: 1,
          msg: `上游限流，本轮提前收工（成功 ${done} 条，累计 ${Object.keys(st.done).length}/${all.length}）`,
          total: all.length, scanned: Object.keys(st.done).length, left: all.length - Object.keys(st.done).length,
          aborted: 1,
        };
      }
      st.fail = st.fail || {};
      const tries = (st.fail[r.id] || 0) + 1;
      st.fail[r.id] = tries;
      if (tries >= 5) {
        /* 连续 5 次都拿不到就认命，但要标 failed，后台能看出这是失败不是正常值 */
        st.done[r.id] = {
          name: r.name, province: r.province, level: r.level,
          elev: cur, dem: null, foot: null, diff: null, failed: 1, tries,
          t: Math.floor(Date.now() / 1000),
        };
        delete st.fail[r.id];
      }
      await new Promise((s2) => setTimeout(s2, GAP_MS));
      continue;
    }
    streak = 0;
    if (st.fail) delete st.fail[r.id];
    st.done[r.id] = {
      name: r.name, province: r.province, level: r.level,
      elev: cur, dem: g.mx, foot: g.foot, mn: g.mn, src: g.src || 'om',
      diff: Math.round(g.mx - cur),
      /* 是否走了「向外寻峰」：1 = 景区坐标不在山上，剖面取自别处的峰 */
      rescue: rescued || undefined,
      at: g.peak || undefined,
      /* 峰值与山脚候选的高差：>150m 才算真山，才值得做「山顶/山脚」双档 */
      drop: g.foot == null ? null : Math.round(g.mx - g.foot),
      t: Math.floor(Date.now() / 1000),
    };
    done++;
    if (done % 10 === 0) writeState(st);   /* 每 10 条落一次，中断最多丢 10 条 */
    await new Promise((s) => setTimeout(s, GAP_MS));
  }
  st.t = Math.floor(Date.now() / 1000);
  writeState(st);

  const left = all.length - Object.keys(st.done).length;
  const bad = Object.values(st.done).filter((x) => (x.diff || 0) > 250);
  return {
    ok: 1,
    msg: `本轮扫 ${done} 条，累计 ${Object.keys(st.done).length}/${all.length}，可疑 ${bad.length} 条${left > 0 ? '，剩 ' + left + ' 条' : '，已扫完'}`,
    total: all.length,
    scanned: Object.keys(st.done).length,
    left,
    bad: bad.length,
  };
}

/* 给后台看：按偏差排序的待核清单 */
function report(opts = {}) {
  const st = readState();
  const minDiff = Number(opts.minDiff) || 250;
  /* 标出哪些已经在人工核定表里，免得清单上一堆「看着像没处理」 */
  let manual = {};
  try { manual = JSON.parse(fs.readFileSync(path.join(C.CFG.dataDir, 'elev-manual.json'), 'utf8')) || {}; }
  catch (e) { manual = {}; }
  const list = Object.values(st.done)
    .filter((x) => (x.diff || 0) >= minDiff)
    .sort((a, b) => (b.diff || 0) - (a.diff || 0))
    .map((x) => {
      const mk = x.name + '|' + (x.province || '');
      return Object.assign({}, x, { done: !!(manual[mk] || manual[x.name]) });
    });
  const allDone = Object.values(st.done);
  return { t: st.t, scanned: allDone.length, total: candidates().length, minDiff, list,
    failed: allDone.filter((x) => x.failed).length,
    manualCount: Object.keys(manual).length };
}

module.exports = { run, report };