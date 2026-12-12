'use strict';
/* 主峰定位：在库里已知「主峰海拔」的前提下，用 DEM 大范围搜索找出主峰落在哪个格点。
   流程：粗网格(±HALF, 步长 STEP0) → 取「海拔最接近目标且本身是局部高点」的格点
        → 在该点跑扫描器同款 81 点网格(±0.08, 步长 0.02)算 dem/foot
   只打印建议，不写库。 */

const C = {
  天堂寨旅游景区: { t: 1729, lat: 31.7273, lon: 115.93425, half: 0.28 },
  白云山景区: { t: 2216, lat: 34.13156, lon: 112.08777, half: 0.55 },
  麻城龟峰山景区: { t: 1320, lat: 31.17791, lon: 115.02541, half: 0.25 },
  白石山景区: { t: 2096, lat: 39.35755, lon: 114.69257, half: 0.35 },
};

const sleep = (ms) => new Promise((s) => setTimeout(s, ms));

async function fromOM(pts) {
  const url = 'https://api.open-meteo.com/v1/elevation?latitude='
    + pts.map((p) => p[0]).join(',') + '&longitude=' + pts.map((p) => p[1]).join(',');
  try {
    const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
    if (r.status !== 200) return null;
    const j = await r.json();
    return Array.isArray(j.elevation) ? j.elevation : null;
  } catch (e) { return null; }
}
async function fromSRTM(pts) {
  const loc = pts.map((p) => p[0] + ',' + p[1]).join('|');
  const url = 'https://api.opentopodata.org/v1/srtm30m?locations=' + encodeURIComponent(loc);
  for (let k = 0; k < 3; k++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': 'wx-elevscan/1.0' } });
      if (r.status === 429) { await sleep(4000); continue; }
      if (r.status !== 200) { await sleep(2500); continue; }
      const j = await r.json();
      return (j.results || []).map((x) => x.elevation);
    } catch (e) { await sleep(2000); }
  }
  return null;
}
async function elevOf(pts) {
  let v = await fromOM(pts);
  if (!v) { await sleep(600); v = await fromSRTM(pts); }
  return v;
}

async function grid(lat, lon, half, step) {
  const n = Math.round(half / step);
  const cells = [];
  for (let dy = -n; dy <= n; dy++) for (let dx = -n; dx <= n; dx++) {
    cells.push([+(lat + dy * step).toFixed(4), +(lon + dx * step).toFixed(4)]);
  }
  const out = [];
  for (let i = 0; i < cells.length; i += 90) {
    const chunk = cells.slice(i, i + 90);
    const v = await elevOf(chunk);
    if (!v) { await sleep(2000); continue; }
    chunk.forEach((c, k) => { if (typeof v[k] === 'number') out.push([c[0], c[1], v[k]]); });
    await sleep(1100);
  }
  return out;
}

async function fine(lat, lon) {
  const pts = [];
  for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
    pts.push([+(lat + dy * 0.02).toFixed(4), +(lon + dx * 0.02).toFixed(4)]);
  }
  const v = await elevOf(pts);
  if (!v) return null;
  const nums = v.filter((x) => typeof x === 'number').sort((a, b) => a - b);
  return { mx: nums[nums.length - 1], foot: nums[Math.floor(nums.length * 0.1)], mn: nums[0], n: nums.length };
}

(async () => {
  for (const [name, c] of Object.entries(C)) {
    console.log('\n== ' + name + '  目标 ' + c.t + 'm  当前坐标 ' + c.lat + ',' + c.lon);
    const cells = await grid(c.lat, c.lon, c.half, 0.04);
    if (!cells.length) { console.log('   网格取数失败'); continue; }
    const sorted = cells.slice().sort((a, b) => b[2] - a[2]);
    console.log('   粗网格 ' + cells.length + ' 点，最高 5 个：');
    sorted.slice(0, 5).forEach((x) => console.log('     ' + x[2] + 'm @ ' + x[0] + ',' + x[1] + '  (Δ' + Math.round(x[2] - c.t) + ')'));
    /* 在最高的 12 个里挑最接近目标的 */
    let best = null, bd = 1e9;
    for (const x of sorted.slice(0, 12)) {
      const d = Math.abs(x[2] - c.t);
      if (d < bd) { bd = d; best = x; }
    }
    if (!best) { console.log('   没找到候选'); continue; }
    console.log('   选中 ' + best[2] + 'm @ ' + best[0] + ',' + best[1] + ' (Δ' + Math.round(best[2] - c.t) + ')');
    const f = await fine(best[0], best[1]);
    await sleep(1200);
    console.log('   81 点复核：' + (f ? `mx=${f.mx} foot=${f.foot} drop=${Math.round(f.mx - f.foot)}` : '失败'));
  }
})();