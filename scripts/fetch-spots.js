'use strict';
/* 从 OSM(Nominatim) 抓景区子景点坐标 + 海拔，产出 server/scenic-spots.json
 *
 * 为什么需要：三级景点（子景点）之前是手写死在 scenic.js 的 TABLE 里，只有 7 家。
 * 华风的 12 个接口里没有"景点层级"能力（只有城市/经纬度定位），所以子景点只能自己攒。
 * 这里有两条路，Nomination 优先，兜底用 opentopodata 取 SRTM 海拔。
 *
 * 用法（在 VPS 或本机，需要外网）：
 *   node scripts/fetch-spots.js seeds.json out.json
 * 限速：Nominatim 1 req/s（官方要求），别调快。
 */
const fs = require('fs');

const UA = 'weather-site/1.0';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function jget(url) {
  const r = await fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'zh' } });
  if (!r.ok) return null;
  try { return await r.json(); } catch (e) { return null; }
}

async function geocode(q, box) {
  /* 必须用 viewbox 把范围钉死在景区附近，否则「金顶」「天柱峰」这种通用名会被匹到几百公里外 */
  let u = 'https://nominatim.openstreetmap.org/search?format=json&limit=5&extratags=1&q=' + encodeURIComponent(q);
  if (box) u += `&viewbox=${box[0]},${box[1]},${box[2]},${box[3]}&bounded=1`;
  const j = await jget(u);
  if (!Array.isArray(j) || !j.length) return null;
  /* 优先山峰/景点类，其次任意 */
  const pick = j.find((x) => x.class === 'natural' || x.class === 'tourism') || j[0];
  const ele = pick.extratags && pick.extratags.ele ? parseFloat(pick.extratags.ele) : NaN;
  return { name: pick.name || q, lat: +pick.lat, lon: +pick.lon, ele: isFinite(ele) ? ele : null, type: pick.type };
}

async function srtm(lat, lon) {
  const u = `https://api.opentopodata.org/v1/srtm90m?locations=${lat.toFixed(4)},${lon.toFixed(4)}`;
  const j = await jget(u);
  const r = j && j.results && j.results[0];
  return r && isFinite(r.elevation) ? Math.round(r.elevation) : null;
}

(async () => {
  const seedFile = process.argv[2] || 'seeds.json';
  const outFile = process.argv[3] || 'server/scenic-spots.json';
  const seeds = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
  const out = {};
  for (const sc of seeds) {
    const spots = [];
    for (const sp of sc.spots) {
      const box = sc.lat && sc.lon ? [+(sc.lon - 0.28).toFixed(4), +(sc.lat + 0.28).toFixed(4), +(sc.lon + 0.28).toFixed(4), +(sc.lat - 0.28).toFixed(4)] : null;
      /* 一个名字搜不到就依次试别名：OSM 里景点常用寺/宫/峰等正式名 */
      const tries = [sp.q || sp.name].concat(sp.alts || []);
      let g = null;
      for (const q of tries) {
        g = await geocode(q, box);
        await sleep(1100);
        if (g) break;
      }
      let elev = g && g.ele;
      if (g && !elev) { elev = await srtm(g.lat, g.lon); await sleep(1100); }
      const rec = {
        name: sp.name,
        lat: g ? +g.lat.toFixed(4) : null,
        lon: g ? +g.lon.toFixed(4) : null,
        elev: elev || sp.elev || null,
        note: sp.note || '',
        hit: !!g,
      };
      spots.push(rec);
      console.error(`${sc.name}/${sp.name} -> ${rec.lat},${rec.lon} ${rec.elev}m ${g ? g.type : 'MISS'}`);
    }
    out[sc.name] = {
      adm: sc.adm, elev: sc.elev, cn: sc.cn || '', hf: sc.hf || '',
      foot: sc.foot || null,
      spots: spots.filter((x) => x.lat && x.lon),
    };
  }
  fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
  console.error('written', outFile, Object.keys(out).length);
})();
