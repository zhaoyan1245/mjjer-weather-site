'use strict';
/* 山脚高程（DEM 10 分位）查询
 *
 * 为什么单独一个模块：三档海拔里，「山顶」有景区代表海拔、「山腰」能由子景点中位数算，
 * 只有「山脚」在库里几乎空白（2570 条里 foot_elev>0 的只有 1 条）。
 * 而 elev-scan 每天在容器里跑 DEM 扫描，每扫一条就顺手存了 ±9km 网格的
 * 最高点(mx)、10 分位(foot)、最低点(mn)——这份数据本来就躺在 /data 里，
 * 只是过去只用来判「量级偏低」，没接到界面上。
 *
 * 这里只做读取：按名字索引，带 mtime 缓存，扫描任务边跑边能生效，不用重启。
 * 只读、不写库，符合「扫描不写库、应用才写库」的规矩。
 */

const fs = require('fs');
const path = require('path');
const C = require('./core');

let cache = null;
let stamp = 0;

function load() {
  const f = path.join(C.CFG.dataDir, 'elev-scan.json');
  let m = 0;
  try { m = fs.statSync(f).mtimeMs; } catch (e) { return cache || new Map(); }
  if (cache && m === stamp) return cache;
  stamp = m;
  cache = new Map();
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    for (const x of Object.values(j.done || {})) {
      if (!x || !x.name || x.dem == null || x.failed) continue;
      const foot = x.foot == null ? null : Number(x.foot);
      cache.set(x.name, {
        dem: Number(x.dem),
        foot,
        mn: x.mn == null ? null : Number(x.mn),
        /* 峰谷高差：小于 150m 的一律不当山，界面上也不会出档位条 */
        drop: foot == null ? null : Math.round(Number(x.dem) - foot),
        src: x.src || 'om',
      });
    }
  } catch (e) { /* 文件半写时读到坏 JSON：保留旧缓存，下次再说 */ }
  return cache;
}

/* 精确名优先，miss 再双向包含（「黄山风景区（汤口）」这类写法）。
   包含匹配要求重叠部分不少于 3 个字，避免「泰山」吃掉「西泰山」这种不同景区 */
function footOf(name) {
  if (!name) return null;
  const m = load();
  if (!m.size) return null;
  if (m.has(name)) return m.get(name);
  let best = null;
  let bl = 0;
  for (const [k, v] of m) {
    if (!k) continue;
    const short = k.length <= name.length ? k : name;
    if (short.length < 3) continue;
    if ((k.includes(name) || name.includes(k)) && k.length > bl) { best = v; bl = k.length; }
  }
  return best;
}

module.exports = { footOf, _load: load };
