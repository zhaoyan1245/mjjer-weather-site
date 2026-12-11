'use strict';
/* 由 elev-scan.json 生成「海拔候选」文件 /data/elev-candidates.json
 *
 * 规矩（跟 jobs/scenic-peaks.js 一致）：只产候选，不写库。
 * 写库只有一个入口 —— 后台 ?admin=elevapply，且必须留回滚档。
 *
 * 跑法：docker exec weather-node node /app/scripts/build-elev-candidates.js
 *
 * 为什么不在这里直接改库：
 * scenic.db 是搜索、坐标校验、景区页三处的唯一真相，而 DEM 本身有 70~300m 的
 * 系统偏差（本次实测 ±9km 框内 81 点，密扫偏低的案例见 elev-scan.js 抬头注释）。
 * 所以 demMax 只能当「这里确实有高山」的量级判据，不能当最终值。
 */

const fs = require('fs');
const path = require('path');

const DATA = process.env.WX_DATA || '/data';
const SCAN = path.join(DATA, 'elev-scan.json');
const OUT = path.join(DATA, 'elev-candidates.json');

/* 低于这个高差的不算「被当成山脚值」，进候选只会淹没人眼 */
/* 注意：不能写成 Number(env) || 150 —— 传 MIN_DELTA=0 会被 || 吃掉又变回 150，
   那样「生成全量候选用来和库里对数」这条验收永远跑不出来。 */
const envNum = (k, dflt) => {
  const v = process.env[k];
  if (v == null || v === '') return dflt;
  const n = Number(v);
  return isFinite(n) ? n : dflt;
};
/* --all：不做门槛过滤，只为核对口径（不进人工流程） */
const ALL = process.argv.includes('--all');
const MIN_DELTA = ALL ? 0 : envNum('MIN_DELTA', 150);
/* 山脚必须有明确落差，否则「山顶/山脚」两档去重后会重叠，前端本来就整条隐藏 */
const MIN_DROP = ALL ? 0 : envNum('MIN_DROP', 150);

function readJson(p, dflt) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return dflt; }
}

function main() {
  const st = readJson(SCAN, null);
  if (!st || !st.done) {
    console.error('没有 elev-scan.json，先跑扫描');
    process.exit(1);
  }

  /* 库里现有的 id/名字/坐标/当前值 —— 候选必须带 id，应用时按 id 精确落到行 */
  const rows = new Map();
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(DATA, 'scenic.db'), { readOnly: true });
    for (const r of db.prepare('SELECT id,name,level,province,lon,lat,elev,foot_elev,foot_name FROM scenic').all()) {
      rows.set(r.id, r);
    }
    db.close();
  } catch (e) {
    console.error('读 scenic.db 失败：' + e.message);
    process.exit(1);
  }

  /* 旧候选文件里的 status 要保留，否则人勾过的条目下次重建又变回 pending */
  const old = readJson(OUT, { items: [] });
  const oldStatus = new Map((old.items || []).map((x) => [x.id, x.status]));

  const items = [];
  for (const [idStr, s] of Object.entries(st.done)) {
    if (!s || s.dem == null) continue;
    const id = Number(idStr);
    const r = rows.get(id);
    if (!r) continue;                       /* 库里已删的条目不再产候选 */
    const elevNow = Number(s.elev) || 0;
    const delta = Math.round(s.dem - elevNow);
    if (delta < MIN_DELTA) continue;

    const drop = s.foot == null ? null : Math.round(s.dem - s.foot);
    const footSuggest = (drop != null && drop >= MIN_DROP) ? s.foot : null;

    /* 已经回填过且值一致的，直接标 applied，免得清单里一直挂着 */
    let status = oldStatus.get(id) || 'pending';
    if (Number(r.foot_elev) > 0 && footSuggest != null && Math.abs(Number(r.foot_elev) - footSuggest) <= 30) {
      status = 'applied';
    }

    items.push({
      id,
      name: r.name,
      province: r.province || '',
      level: r.level || '',
      lat: r.lat, lon: r.lon,
      elevNow,
      demMax: s.dem,
      demP10: s.foot == null ? null : s.foot,
      demMin: s.mn == null ? null : s.mn,
      peakSuggest: s.dem,
      footSuggest,
      delta,
      drop,
      status,
      note: s.mn == null
        ? 'P10 取山脚（旧记录无 min，需重扫补）'
        : (s.mn < s.foot - 400 ? 'P10 取山脚；min 明显更低，可能扫到隔壁峡谷，务必人核' : 'P10 取山脚，排除单个谷底'),
    });
  }

  items.sort((a, b) => (b.delta - a.delta));

  const out = {
    version: 1,
    generated: new Date().toISOString(),
    source: 'open-meteo /v1/elevation (Copernicus GLO-90, 81 点 ±9km)',
    scanned: Object.keys(st.done).length,
    total: items.length,
    items,
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1));

  const by = (f) => items.filter(f).length;
  console.log(JSON.stringify({
    ok: 1,
    file: OUT,
    scanned: out.scanned,
    candidates: items.length,
    withFoot: by((x) => x.footSuggest != null),
    pending: by((x) => x.status === 'pending'),
    applied: by((x) => x.status === 'applied'),
    rejected: by((x) => x.status === 'rejected'),
  }, null, 1));
}

main();