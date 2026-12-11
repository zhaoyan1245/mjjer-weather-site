'use strict';
/* 4A 坐标补齐：无 API key，走 OpenStreetMap Nominatim，限速 1.05s/条
   每轮最多 32 条（实测约 56 秒），由调度器每分钟触发一次，不会和下一轮叠加。
   源数据 /data/scenic/grid4a.json；进度 /data/scenic/geo4a.json（可断点续跑）。
   命中判定：返回地址必须包含省名，避免「南湖」拿到嘉兴这种跨市错配。 */
const fs = require('fs');
const path = require('path');
const C = require('../core');
const log = require('./log');

const DIR = process.env.WX_SCENIC_DIR || path.join(C.CFG.dataDir, 'scenic');
const GRID = path.join(DIR, 'grid4a.json');
const PROG = path.join(DIR, 'geo4a.json');
const BATCH = 32;
const GAP = 1050;

function readJson(p, dft) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return dft; }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/* 省名归一：「内蒙古自治区」→「内蒙古」，比对时两边都去掉后缀 */
function core(p) {
  return String(p || '').replace(/(省|市|自治区|特别行政区|维吾尔|壮族|回族|自治州)/g, '');
}

async function query(name, province) {
  const q = encodeURIComponent(`${name} ${province} 中国`);
  const url = `https://nominatim.openstreetmap.org/search?q=${q}&format=json&limit=1&accept-language=zh&addressdetails=1`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 12000);
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': 'weather-site/1.0', 'Accept-Language': 'zh' },
      signal: ctl.signal,
    });
    if (!r.ok) return null;
    const arr = await r.json();
    if (!Array.isArray(arr) || !arr.length) return null;
    const o = arr[0];
    const addr = String(o.display_name || '');
    const hit = addr.indexOf(core(province).slice(0, 2)) >= 0;
    return { lon: Number(o.lon), lat: Number(o.lat), addr, hit };
  } catch (e) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function run() {
  if (!fs.existsSync(GRID)) return 'SKIP 无 grid4a.json';
  const grid = readJson(GRID, []);
  if (!Array.isArray(grid) || !grid.length) return 'SKIP grid4a 为空';

  const prog = readJson(PROG, {});
  const todo = [];
  for (const g of grid) {
    const k = `${g.province}|${g.name}`;
    if (!prog[k]) todo.push({ k, name: g.name, province: g.province });
    if (todo.length >= BATCH) break;
  }

  if (!todo.length) return null; /* 全部跑完，静默空转，不再刷日志 */

  let hit = 0;
  let done = 0;
  for (const it of todo) {
    const r = await query(it.name, it.province);
    done++;
    if (r) {
      prog[it.k] = r;
      if (r.hit) hit++;
    } else {
      prog[it.k] = { lon: null, lat: null, addr: '', hit: false };
    }
    if (done < todo.length) await sleep(GAP);
  }

  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(PROG, JSON.stringify(prog));
  } catch (e) {
    log.line('scenic-geo', 'ERR 写进度 ' + e.message);
  }

  const total = grid.length;
  const cur = Object.keys(prog).length;
  const hits = Object.keys(prog).filter((k) => prog[k] && prog[k].hit).length;
  const left = total - cur;
  if (left <= 0) log.line('scenic-geo', `ALL DONE ${cur}/${total} hit=${hits}`);
  return `+${done} hit+${hit} progress=${cur}/${total} (${Math.round((cur / total) * 100)}%) hit_all=${hits}`;
}

module.exports = { run };

if (require.main === module) {
  run().then((r) => log.line('scenic-geo', String(r)));
}