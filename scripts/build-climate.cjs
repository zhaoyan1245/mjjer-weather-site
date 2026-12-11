'use strict';
/* 给每个景区打一个气候标签：湿润 / 半湿润 / 偏干 / 高寒。
   为什么不用行政区划分：同一个「西南」里峨眉（3079m，湿润盆地边缘）和四姑娘山（3603m，高寒）
   是完全两种天气，按省分组等于把它们塞进同一套参数。这里只用两个客观量：
   年降水日数（干湿）和最冷月均温（高寒）。

   数据源：Open-Meteo Archive（ERA5 再分析），取一年完整日值，一次性算完写进
   server/climate.json，运行时只读文件，不再产生任何上游调用。
   用法：node scripts/build-climate.js */
const fs = require('fs');
const path = require('path');

const S = require('../server/scenic.js');
const YEAR = 2015;   /* 取一个完整的、非闰年异常的年份；只用它判干湿与冷月，不需要最新 */

function rd1(v) { return Math.round(Number(v) * 10) / 10; }

function tagOf(elev, pdays, coldMonth) {
  /* 高寒优先：冬季最冷月均温 ≤ -8℃ 且海拔 2500m 以上，雪是常态、云海是配角 */
  /* 高寒看两条：海拔过 3500m 本身就够冷（玉龙 4506 的冷月只有 -7.6℃），
     或者低海拔但冬季极冷（长白山 2691 冷月 -21℃） */
  if (elev >= 3500 || coldMonth <= -8) return '高寒';
  if (pdays >= 115) return '湿润';
  if (pdays >= 75) return '半湿润';
  return '偏干';
}

async function one(name, info) {
  const spots = info.spots || [];
  const n = spots.length || 1;
  const lat = spots.reduce((s, x) => s + x.lat, 0) / n;
  const lon = spots.reduce((s, x) => s + x.lon, 0) / n;
  const u = `https://archive-api.open-meteo.com/v1/archive?latitude=${rd1(lat * 10) / 10}`
    + `&longitude=${rd1(lon * 10) / 10}&start_date=${YEAR}-01-01&end_date=${YEAR}-12-31`
    + '&daily=precipitation_sum,temperature_2m_mean&timezone=Asia%2FShanghai';
  const r = await fetch(u);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  const d = j && j.daily;
  const gridElev = Number(j && j.elevation);
  if (!d || !Array.isArray(d.time)) throw new Error('no daily');
  let pdays = 0;
  const monthSum = new Array(13).fill(0);
  const monthCnt = new Array(13).fill(0);
  d.time.forEach((t, i) => {
    const p = d.precipitation_sum[i];
    if (p != null && p >= 1) pdays++;
    const m = Number(String(t).split('-')[1]);
    const tm = d.temperature_2m_mean[i];
    if (tm != null && monthSum[m] != null) { monthSum[m] += tm; monthCnt[m]++; }
  });
  let coldMonth = 99;
  for (let m = 1; m <= 12; m++) {
    if (monthCnt[m] > 20) coldMonth = Math.min(coldMonth, monthSum[m] / monthCnt[m]);
  }
  let tag = tagOf(info.elev || 0, pdays, coldMonth);
  /* ERA5 是 30km 网格。当网格海拔比景区低 800m 以上，说明这个格子其实没盖住山体
     （典型是崂山这种紧贴海岸的孤峰，格子落进海面），干湿判定不可信，退回保守值。 */
  const off = isFinite(gridElev) ? (info.elev || 0) - gridElev : 0;
  const lowConf = off > 800;
  if (lowConf && tag === '偏干') tag = '半湿润';
  return { tag, pdays, coldMonth: rd1(coldMonth), elev: info.elev || 0,
    gridElev: isFinite(gridElev) ? Math.round(gridElev) : null, lowConf: lowConf || undefined };
}

(async () => {
  const tb = S.scenicTable();
  const out = {};
  const names = Object.keys(tb);
  for (const name of names) {
    try {
      const r = await one(name, tb[name]);
      out[name] = r;
      console.log(String(name).padEnd(12), r.tag, '降水日', r.pdays, '冷月', r.coldMonth + '℃', '海拔', r.elev);
    } catch (e) {
      console.log(String(name).padEnd(12), 'FAIL', e.message);
    }
    await new Promise((res) => setTimeout(res, 350));
  }
  const p = path.join(__dirname, '..', 'server', 'climate.json');
  fs.writeFileSync(p, JSON.stringify(out, null, 1));
  console.log('\n写入', p, Object.keys(out).length, '条');
})();