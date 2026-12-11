/* 历史对比脚本：旧 PHP 入口已下线，这里有值也只是留给本地排查用，
   所以域名不写死，默认指向本机，不把旧站地址写进仓库 */
const PHP = process.env.LEGACY_PHP_API || 'http://127.0.0.1/api.php';
const NODE = 'http://127.0.0.1:18092/api.php';

const CASES = [
  ['weather', 'location=118.16,30.13'],
  ['weather-scenic', 'location=118.163,30.135&lat=30.135&lon=118.163&name=光明顶&hf=2598781&scenic=1'],
  ['warn', 'warn=1&location=118.16,30.13'],
  ['warn-scenic', 'warn=1&location=118.163,30.135&lat=30.135&lon=118.163&name=光明顶&hf=2598781&scenic=1'],
  ['extra', 'extra=1&location=118.16,30.13'],
  ['precip', 'precip=1&location=118.163,30.135&lat=30.135&lon=118.163&name=光明顶&elev=1860'],
  ['landscape', 'landscape=1&location=118.163,30.135&lat=30.135&lon=118.163&name=光明顶&elev=1860'],
  ['sun', 'sun=1&lat=30.135&lon=118.163&elev=1860&date=2026-12-09'],
  ['search', 'search=黄山'],
  ['search2', 'search=庐山'],
  ['curve', 'curve=1&location=118.16,30.13'],
  ['chart', 'chart=1&range=7&location=118.16,30.13'],
  ['hourly', 'hourly=1&location=118.16,30.13'],
];

const SKIP_KEYS = new Set(['ms', 'tokens', 'cached', 'updatedAt', 'ts']);

function flat(o, p = '', out = {}) {
  if (o === null || typeof o !== 'object') { out[p] = o; return out; }
  if (Array.isArray(o)) {
    o.forEach((v, i) => flat(v, `${p}[${i}]`, out));
    if (!o.length) out[p] = '[]';
    return out;
  }
  for (const k of Object.keys(o)) flat(o[k], p ? `${p}.${k}` : k, out);
  return out;
}

async function get(base, qs) {
  const r = await fetch(base + '?' + qs, { headers: { 'user-agent': 'cmp/1.0' } });
  const t = await r.text();
  try { return JSON.parse(t); } catch (e) { return { __raw: t.slice(0, 200), __status: r.status }; }
}

function cmp(a, b) {
  const fa = flat(a), fb = flat(b);
  const keys = new Set([...Object.keys(fa), ...Object.keys(fb)]);
  const diffs = [];
  for (const k of keys) {
    if (SKIP_KEYS.has(k) || k.startsWith('ms.')) continue;
    const va = fa[k], vb = fb[k];
    if (va === undefined) { diffs.push(`${k}: 仅 Node 有 = ${JSON.stringify(vb)}`); continue; }
    if (vb === undefined) { diffs.push(`${k}: 仅 PHP 有 = ${JSON.stringify(va)}`); continue; }
    if (JSON.stringify(va) !== JSON.stringify(vb)) diffs.push(`${k}: php=${JSON.stringify(va)} node=${JSON.stringify(vb)}`);
  }
  return diffs;
}

(async () => {
  for (const [name, qs] of CASES) {
    const t0 = Date.now();
    const [a, b] = await Promise.all([get(PHP, qs), get(NODE, qs)]);
    const d = cmp(a, b);
    console.log(`\n=== ${name} (${qs}) ${Date.now() - t0}ms  差异 ${d.length}`);
    d.slice(0, 14).forEach((x) => console.log('  · ' + x));
    if (d.length > 14) console.log(`  ... 共 ${d.length} 处`);
  }
})();