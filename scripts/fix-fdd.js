'use strict';
/* 冻结指数（FDD）口径核对：只读、只出对比表，不写库
 *
 * 为什么要有这个脚本：项目里 FDD 有三套算法在跑——
 *   lakebook.js:122    Σ(-t_min)，t_min<0 的天累加      ← 系统性偏大
 *   lake-src.js:399    同上                              ← 同上
 *   lake-src.js:343    max(0,-tMean) * 15                ← 又是另一套
 * 用 t_min 累加等于把「每天最低温」当成「全天平均」，寒夜会被重复计入，
 * 实测放大约 2 倍，封冻日因此提前两周左右。
 *
 * 这个脚本把三种口径摆在一起，由人判断改哪个，不自动改。
 *
 * 跑法：docker exec weather-node node /app/scripts/fix-fdd.js [--json]
 */

const path = require('path');

const DATA = process.env.WX_DATA || '/data';
const THRESH = { likely: 120, edge: 60 };
const iceOf = (f) => (f >= THRESH.likely ? 'likely' : f >= THRESH.edge ? 'edge' : 'open');

function main() {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(DATA, 'lake.db'), { readOnly: true });
  const lakes = db.prepare('SELECT id,name FROM lake ORDER BY id').all();
  const q = db.prepare('SELECT date,t_mean,t_min FROM daily WHERE lake_id=? ORDER BY date');

  const rows = [];
  for (const l of lakes) {
    const days = q.all(l.id) || [];
    if (!days.length) continue;
    let fddMin = 0, fddMean = 0, nMin = 0, nMean = 0;
    let dMin = null, dMean = null;
    for (const d of days) {
      const mn = Number(d.t_min), me = Number(d.t_mean);
      if (isFinite(mn) && mn < 0) { fddMin += -mn; nMin++; }
      if (isFinite(me) && me < 0) { fddMean += -me; nMean++; }
      if (dMin == null && fddMin >= THRESH.likely) dMin = d.date;
      if (dMean == null && fddMean >= THRESH.likely) dMean = d.date;
    }
    const fm = Math.round(fddMean), fn = Math.round(fddMin);
    rows.push({
      id: l.id, name: l.name, days: days.length,
      fddByMin: fn, fddByMean: fm,
      ratio: fm > 0 ? +(fn / fm).toFixed(2) : null,
      iceMin: iceOf(fn), iceMean: iceOf(fm),
      freezeMin: dMin, freezeMean: dMean,
      /* 提前多少天：正数表示按 min 算比按 mean 算早封冻多少天 */
      earlyDays: (dMin && dMean) ? Math.round((new Date(dMean) - new Date(dMin)) / 86400000) : null,
    });
  }
  db.close();

  const bad = rows.filter((r) => r.earlyDays != null && Math.abs(r.earlyDays) >= 3);
  const out = {
    ok: 1, lakes: rows.length,
    earlyOver3d: bad.length,
    avgRatio: rows.filter((r) => r.ratio).length
      ? +(rows.reduce((s, r) => s + (r.ratio || 0), 0) / rows.filter((r) => r.ratio).length).toFixed(2) : null,
    rows: rows.sort((a, b) => Math.abs(b.earlyDays || 0) - Math.abs(a.earlyDays || 0)),
  };

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(out, null, 1));
    return;
  }
  console.log(`共 ${out.lakes} 个湖有日序列；按 t_min 累加平均放 ${out.avgRatio} 倍；封冻日相差 ≥3 天的 ${out.earlyOver3d} 个\n`);
  console.log('湖名'.padEnd(16) + 'fdd_min'.padStart(9) + 'fdd_mean'.padStart(10) + '倍数'.padStart(7)
    + '  按min封冻   按mean封冻   提前');
  for (const r of out.rows.slice(0, 20)) {
    console.log(
      String(r.name).slice(0, 14).padEnd(16)
      + String(r.fddByMin).padStart(9) + String(r.fddByMean).padStart(10)
      + String(r.ratio == null ? '-' : r.ratio + 'x').padStart(7)
      + '  ' + String(r.freezeMin || '-').padStart(11)
      + '  ' + String(r.freezeMean || '-').padStart(11)
      + '  ' + String(r.earlyDays == null ? '-' : r.earlyDays + '天').padStart(7),
    );
  }
}

main();