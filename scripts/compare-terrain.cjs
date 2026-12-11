'use strict';
/* 地形模型上线前的对照脚本
 *
 * 干两件事：
 * 1) 同一批景区、同一天的数据，分别用「旧公式（海拔 800 二分支）」和「新地形模型」打分，
 *    看差在哪里、差多少——判断新模型是不是只在平原景区上生效，山川景区有没有被误伤。
 * 2) 抽几个点用 wttr.in（World Weather Online 的聚合）对比气温，看本站的海拔换算是不是偏了。
 *
 * 跑法：node scripts/compare-terrain.cjs            # 内置 10 个样本
 *      node scripts/compare-terrain.cjs --net        # 额外拉 wttr.in 做气温对比
 */

const path = require('path');

const ROOT = path.join(__dirname, '..', 'server');
const T = require(path.join(ROOT, 'terrain.js'));

/* 样本刻意跨三种地形：山川（黄山、四姑娘山、长白山）、丘陵（灵山、蟒山一类）、
   平原（城市公园、湿地），另加一个「只有坐标没有海拔」的坏样本看兜底 */
const SAMPLES = [
  { name: '黄山', lat: 30.13, lon: 118.16, elev: 1860, baseElev: 400 },
  { name: '四姑娘山', lat: 31.10, lon: 102.90, elev: 3603, baseElev: 3200 },
  { name: '长白山', lat: 42.00, lon: 128.06, elev: 2189, baseElev: 800 },
  { name: '灵山', lat: 28.58, lon: 117.79, elev: 1496, baseElev: 200 },
  { name: '峨眉山', lat: 29.52, lon: 103.33, elev: 3099, baseElev: 500 },
  { name: '北京蟒山国家森林公园', lat: 40.25, lon: 116.27, elev: 640, baseElev: 90 },
  { name: '北京香山', lat: 39.99, lon: 116.19, elev: 557, baseElev: 100 },
  { name: '北京鹫峰国家森林公园', lat: 40.06, lon: 116.10, elev: 0, baseElev: 0 },
  { name: '奥林匹克森林公园', lat: 40.01, lon: 116.39, elev: 45, baseElev: 40 },
  { name: '杭州西溪湿地', lat: 30.27, lon: 120.06, elev: 5, baseElev: 5 },
  { name: '上海海湾国家森林公园', lat: 30.83, lon: 121.55, elev: 6, baseElev: 6 },
  { name: '合肥滨湖国家森林公园', lat: 31.72, lon: 117.30, elev: 22, baseElev: 20 },
];

/* 旧公式（上线前的 trip.js）——只为对照，不参与线上计算 */
function oldScore(d, elev, cw) {
  const c = d.comp;
  const ts = c.ts, ws = c.ws, rain = c.rain;
  const cs = c.cs == null ? 0 : c.cs;
  const sun = c.sun == null ? 0 : c.sun;
  if (elev >= 800) return Math.round(0.34 * rain + cw.cs * cs + cw.sun * sun + 0.14 * ws + 0.10 * ts);
  return Math.round(0.46 * rain + 0.24 * sun + 0.18 * ws + 0.12 * ts);
}

const CLIMATE_W = {
  '湿润': { cs: 0.24 }, '半湿润': { cs: 0.20 }, '偏干': { cs: 0.08 }, '高寒': { cs: 0.14 },
};
/* 旧公式里晴天权重是随云海权重反向补的，两者恒等于 0.24 + 0.18 */
for (const k of Object.keys(CLIMATE_W)) CLIMATE_W[k].sun = 0.18 + (0.24 - CLIMATE_W[k].cs);

async function main() {
  const TRIP = require(path.join(ROOT, 'trip.js'));
  const withNet = process.argv.includes('--net');

  console.log('样本                     地形     海拔  高差   climate   旧分  新分   差   12/15 旧→新');
  console.log('─'.repeat(96));
  const rows = [];
  for (const s of SAMPLES) {
    const q = { name: s.name, lat: s.lat, lon: s.lon, elev: s.elev > 0 ? s.elev : '' };
    let out;
    try { out = await TRIP.compute(q); } catch (e) { out = null; }
    if (!out || out.code !== '200') { console.log(s.name.padEnd(24), '取数失败', out && out.code); continue; }
    const key = out.scenic.terrain;
    const cw = CLIMATE_W[out.scenic.climate] || CLIMATE_W['半湿润'];
    const d15 = out.days.find((d) => d.date === '2026-12-15') || out.days[3];
    const o = oldScore(d15, s.elev, cw);
    const n = d15.score;
    const diff = n - o;
    rows.push({ name: s.name, key, elev: s.elev, relief: out.scenic.relief, o, n, diff, date: d15.date });
    console.log(
      s.name.padEnd(24),
      key.padEnd(8),
      String(s.elev).padStart(5),
      String(out.scenic.relief).padStart(5),
      (' ' + out.scenic.climate).padEnd(9),
      String(o).padStart(4),
      String(n).padStart(4),
      (diff >= 0 ? '+' : '') + String(diff).padStart(3),
      '  ' + d15.date + ' ' + o + '→' + n,
      d15.comp && d15.comp.fog != null ? ' 雾' + d15.comp.fog : ''
    );
  }

  const by = (k) => rows.filter((r) => r.key === k);
  console.log('\n按分型汇总：');
  for (const k of ['mountain', 'hill', 'plain']) {
    const g = by(k);
    if (!g.length) continue;
    const avg = (g.reduce((a, r) => a + r.diff, 0) / g.length).toFixed(1);
    const max = Math.max(...g.map((r) => Math.abs(r.diff)));
    console.log(`  ${k.padEnd(9)} n=${g.length}  平均差 ${avg}  最大偏差 ${max}`);
  }

  if (!withNet) {
    console.log('\n（加 --net 拉 wttr.in 对比气温）');
    return;
  }

  console.log('\n气温对照（wttr.in / World Weather Online，取最近 3 天最高/最低）');
  console.log('样本                     日期        本站 hi/lo     wttr hi/lo      差(hi)');
  console.log('─'.repeat(96));
  for (const s of SAMPLES.slice(0, 6)) {
    const u = `https://wttr.in/${s.lat},${s.lon}?format=j1`;
    let j = null;
    try {
      const res = await fetch(u, { headers: { 'User-Agent': 'curl/8' } });
      j = await res.json();
    } catch (e) { j = null; }
    if (!j || !j.weather) { console.log(s.name.padEnd(24), 'wttr 取数失败'); continue; }
    const TRIP2 = require(path.join(ROOT, 'trip.js'));
    const out = await TRIP2.compute({ name: s.name, lat: s.lat, lon: s.lon, elev: s.elev > 0 ? s.elev : '' });
    if (!out || out.code !== '200') continue;
    for (const w of j.weather.slice(0, 3)) {
      const d = out.days.find((x) => x.date === w.date);
      if (!d) continue;
      const wh = Number(w.maxtempC), wl = Number(w.mintempC);
      const dh = d.hi - wh, dl = d.lo - wl;
      console.log(
        s.name.padEnd(24), w.date.padEnd(11),
        `${String(d.hi).padStart(5)}/${String(d.lo).padStart(5)}`,
        `   ${String(wh).padStart(4)}/${String(wl).padStart(4)}`,
        `  ${(dh >= 0 ? '+' : '') + dh.toFixed(1)} / ${(dl >= 0 ? '+' : '') + dl.toFixed(1)}`
      );
    }
  }
}

main().catch((e) => { console.error(e); process.exit(1); });