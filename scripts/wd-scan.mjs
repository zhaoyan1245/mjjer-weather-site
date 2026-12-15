// Wikidata 景区取证：按库坐标挑最可能的实体，输出「库值 vs Wikidata」对照
// 运行环境要求：能访问 query.wikidata.org（香港 VPS / weather-node 容器）
// 用法：node wd-scan.mjs --scan=/data/scenic.db --limit=400
import fs from 'node:fs';

const EP = 'https://query.wikidata.org/sparql';
const UA = 'mjjer-weather-scenic/1.0 (https://weather.mjjer.cn)';

function cleanName(n) {
  let s = String(n || '').trim();
  for (const suf of ['风景名胜区', '旅游景区', '旅游区', '风景区', '景区', '旅游度假区', '度假区']) {
    if (s.endsWith(suf)) { s = s.slice(0, -suf.length); break; }
  }
  return s;
}

async function sparql(q) {
  const r = await fetch(EP, {
    method: 'POST',
    headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/sparql-results+json' },
    body: 'query=' + encodeURIComponent(q),
    signal: AbortSignal.timeout(60000),
  });
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + (await r.text()).slice(0, 120));
  return r.json();
}

const Q = (names) => `
SELECT ?n ?item ?itemLabel ?elev ?coord ?peakLabel ?typeLabel WHERE {
  VALUES ?n { ${names.map((x) => '"' + x.replace(/["\\]/g, '') + '"@zh').join(' ')} }
  ?item rdfs:label ?n .
  OPTIONAL { ?item wdt:P2044 ?elev }
  OPTIONAL { ?item wdt:P625 ?coord }
  OPTIONAL { ?item wdt:P610 ?peak }
  OPTIONAL { ?item wdt:P31 ?type }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "zh,en". }
}`;

function parse(j) {
  const out = [];
  for (const x of (j.results && j.results.bindings) || []) {
    let coord = null;
    if (x.coord) {
      const m = x.coord.value.match(/Point\(([-\d.]+) ([-\d.]+)\)/);
      if (m) coord = [Number(m[1]), Number(m[2])];   // [lon, lat]
    }
    out.push({
      name: x.n && x.n.value,
      item: x.item && x.item.value.split('/').pop(),
      label: x.itemLabel && x.itemLabel.value,
      elev: x.elev ? Number(x.elev.value) : null,
      coord,
      peak: x.peakLabel && x.peakLabel.value,
      type: x.typeLabel && x.typeLabel.value,
    });
  }
  return out;
}

function distKm(lat1, lon1, lat2, lon2) {
  const R = 6371, d = Math.PI / 180;
  const x = (lon2 - lon1) * d * Math.cos(((lat1 + lat2) / 2) * d);
  const y = (lat2 - lat1) * d;
  return Math.hypot(x, y) * R;
}

async function main() {
  const argv = process.argv.slice(2);
  const scanArg = argv.find((a) => a.startsWith('--scan='));
  const lim = Number((argv.find((a) => a.startsWith('--limit=')) || '=30').split('=')[1]) || 30;

  if (!scanArg) {
    const names = argv.map(cleanName).filter(Boolean);
    console.log(JSON.stringify(parse(await sparql(Q(names))), null, 1));
    return;
  }

  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(scanArg.split('=')[1], { readOnly: true });
  const rows = db.prepare("SELECT name,province,level,elev,lon,lat FROM scenic WHERE level='5A' AND lon IS NOT NULL LIMIT ?").all(lim);
  const names = [...new Set(rows.map((r) => cleanName(r.name)))];

  const picked = [];   /* 每个景区一条：同名校验 + 50km 内取最近实体 */
  for (let i = 0; i < names.length; i += 40) {
    const chunk = names.slice(i, i + 40);
    let got = [];
    try { got = parse(await sparql(Q(chunk))); } catch (e) { console.log('批次失败', i, e.message); }
    for (const nm of chunk) {
      const cand = got.filter((g) => g.name === nm && g.coord);
      const row = rows.find((r) => cleanName(r.name) === nm);
      if (!cand.length) { picked.push({ name: nm, db: row, wiki: null, why: 'Wikidata 无带坐标实体' }); continue; }
      const scored = cand.map((c) => ({ ...c, d: distKm(row.lat, row.lon, c.coord[1], c.coord[0]) }))
        .sort((a, b) => a.d - b.d);
      const best = scored[0];
      /* 同一实体会有多条（不同类型），合并取最高海拔 */
      const same = cand.filter((c) => c.item === best.item && c.elev).map((c) => c.elev);
      picked.push({
        name: nm, province: row.province, dbElev: row.elev, dbLon: row.lon, dbLat: row.lat,
        wikiElev: same.length ? Math.max(...same) : null, wikiItem: best.item, wikiLabel: best.label,
        wikiCoord: best.coord, dist: Math.round(best.d), peak: best.peak, type: best.type,
      });
    }
    await new Promise((s) => setTimeout(s, 900));
  }

  const hit = picked.filter((p) => p.wikiElev);
  const out = { t: Date.now(), total: rows.length, wikiHit: hit.length, rows: picked };
  fs.writeFileSync('/data/wikidata-scan.json', JSON.stringify(out));

  console.log(`5A ${rows.length} 条，Wikidata 命中带海拔 ${hit.length} 条（${Math.round(hit.length / rows.length * 100)}%）`);
  const diff = hit.filter((p) => p.dbElev && Math.abs(p.wikiElev - p.dbElev) >= 150)
    .sort((a, b) => Math.abs(b.wikiElev - b.dbElev) - Math.abs(a.wikiElev - a.dbElev));
  console.log(`海拔差 ≥150m：${diff.length} 条`);
  for (const p of diff.slice(0, 25)) {
    console.log(`  ${p.name}|${p.province} 库${p.dbElev}→wiki${p.wikiElev} (${p.wikiElev - p.dbElev > 0 ? '+' : ''}${p.wikiElev - p.dbElev}) 距${p.dist}km 类型=${p.type}`);
  }
}

main().catch((e) => { console.error('ERR', e.message); process.exit(1); });
