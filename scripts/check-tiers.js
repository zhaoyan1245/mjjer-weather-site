'use strict';
/* 三档海拔回归（山顶 / 山腰 / 山脚）
 *
 * 为什么要有这个：2026-12-11 出过一次线上事故——点「山脚」之后，山顶那一档
 * 也变成 400m，前端按海拔去重，三个按钮塌成两个，看起来像「档位没做出来」。
 * 根因是 scenic.js 里 ctx.elev 被当前档位覆盖，而 elevs.summit 又读 ctx.elev。
 * 当时只验了「三档数值对不对」，没验「点完一档再回查另一档」，所以漏了。
 *
 * 这里锁死四条，任何一条不满足就报红：
 *   1) 逐档请求，elevs.summit 必须恒定 == 代表海拔（主峰）
 *   2) 三个档位值必须互不相同（否则前端去重后少一格）
 *   3) 同一档连发两次，第二次（命中缓存）结构必须完全一致
 *   4) scenic.elev 跟随请求档位（高亮依据），elevSummit 不跟随
 *
 * 跑法：
 *   docker exec weather-node node /app/scripts/check-tiers.js          # 人看
 *   docker exec weather-node node /app/scripts/check-tiers.js --json   # 机器读
 * 后台：?admin=tiers 随时看 / ?admin=tiers&run=1 立即跑
 * 定时：cron 20 7 * * *（每天一次，结果显示在后台「定时任务」表里）
 */

const PORT = process.env.PORT || 80;
const BASE = `http://127.0.0.1:${PORT}/api`;

/* 覆盖三类地形：山顶站+山门都有（黄山）、只有山门（泰山/华山）、湖泊（不该有档位） */
const CASES = [
  { name: '黄山风景区', loc: '118.18,30.09', summit: 1860, foot: 400, tiers: 3 },
  { name: '泰山', loc: '117.10,36.25', summit: 1545, foot: 250, tiers: 3 },
  { name: '华山', loc: '110.09,34.48', summit: 2096, foot: 400, tiers: 3 },
  /* 站在子景点上：ctx.elev 是景点自身高度（西海大峡谷 1600m），
     山顶档仍须是景区代表海拔 1860，不能跟着景点走 */
  { name: '西海大峡谷', loc: '118.15,30.14', summit: 1860, foot: 400, tiers: 3 },
  { name: '太湖国家湿地公园', loc: '120.42,31.33', summit: null, foot: null, tiers: 0 },
];

async function qs(loc, name, elev) {
  const u = new URL(BASE);
  u.searchParams.set('landscape', '1');
  u.searchParams.set('location', loc);
  u.searchParams.set('name', name);
  u.searchParams.set('scenic', '1');
  if (elev != null) u.searchParams.set('elev', String(elev));
  const r = await fetch(u, { headers: { 'user-agent': 'wx-tiercheck/1.0' } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

async function run() {
  const fails = [];
  const rows = [];

  for (const c of CASES) {
    let first;
    try {
      first = await qs(c.loc, c.name, null);
    } catch (e) {
      fails.push(`${c.name}：请求失败 ${e.message}`);
      continue;
    }
    const sc0 = first.scenic || {};
    const e0 = sc0.elevs || null;

    /* 湖泊：允许没有 elevs，有了反而说明分型错了 */
    if (!c.tiers) {
      if (e0 && Number(e0.summit) > 0) fails.push(`${c.name}：湖泊不该有海拔档位`);
      rows.push({ name: c.name, kind: 'lake', ok: !(e0 && Number(e0.summit) > 0) });
      continue;
    }
    if (!e0) { fails.push(`${c.name}：没有下发 elevs`); continue; }

    const vals = [e0.summit, e0.median, e0.footElev].map(Number);
    const uniq = new Set(vals.filter((x) => isFinite(x) && x > 0));
    if (uniq.size !== c.tiers) {
      fails.push(`${c.name}：三档只有 ${uniq.size} 个不同值（${vals.join(' / ')}）`);
    }
    if (Number(e0.summit) !== c.summit) {
      fails.push(`${c.name}：代表海拔应为 ${c.summit}，实际 ${e0.summit}`);
    }

    /* 逐档请求：summit 必须恒定，scenic.elev 必须跟随 */
    for (const t of [e0.summit, e0.median, e0.footElev]) {
      let d;
      try { d = await qs(c.loc, c.name, t); } catch (e) { fails.push(`${c.name}@${t}：${e.message}`); continue; }
      const sc = d.scenic || {};
      const e = sc.elevs || {};
      if (Number(e.summit) !== Number(e0.summit)) {
        fails.push(`${c.name}：点 ${t}m 后 summit 变成 ${e.summit}（应恒为 ${e0.summit}）`);
      }
      if (Number(sc.elev) !== Number(t)) {
        fails.push(`${c.name}：点 ${t}m 后 scenic.elev=${sc.elev}，高亮会错位`);
      }
      if (sc.elevSummit != null && Number(sc.elevSummit) !== Number(e0.summit)) {
        fails.push(`${c.name}：elevSummit 应恒为 ${e0.summit}，实际 ${sc.elevSummit}`);
      }
    }

    /* 缓存路径：同一档连发两次，结构必须一致 */
    try {
      const a = await qs(c.loc, c.name, e0.footElev);
      const b = await qs(c.loc, c.name, e0.footElev);
      const ja = JSON.stringify((a.scenic || {}).elevs);
      const jb = JSON.stringify((b.scenic || {}).elevs);
      if (ja !== jb) fails.push(`${c.name}：第二次请求（缓存）三档结构变了`);
    } catch (e) {
      fails.push(`${c.name}：缓存复测失败 ${e.message}`);
    }

    rows.push({ name: c.name, kind: 'peak', summit: e0.summit, median: e0.median, foot: e0.footElev, ok: true });
  }

  const ok = fails.length ? 0 : 1;
  const msg = ok
    ? `三档回归通过：${CASES.filter((c) => c.tiers).length} 座山 × 4 条断言`
    : `三档回归失败 ${fails.length} 条：${fails.slice(0, 3).join('；')}`;
  return { ok, msg, fails, rows };
}

module.exports = { run, CASES };

if (require.main === module) {
  run().then((r) => {
    if (process.argv.includes('--json')) { console.log(JSON.stringify(r, null, 1)); return; }
    console.log(r.msg);
    for (const f of r.fails) console.log('  ✗ ' + f);
    for (const x of r.rows) {
      console.log('  ' + (x.ok ? '✓' : '✗') + ' ' + x.name
        + (x.kind === 'peak' ? `  summit ${x.summit} / median ${x.median} / foot ${x.foot}` : '  湖泊（无档位）'));
    }
  }).catch((e) => { console.error('ERR', e && e.message); process.exitCode = 1; });
}