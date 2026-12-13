'use strict';
/* 雷达帧切换预热
   每 10 分钟对齐 RainViewer 的换帧节奏：新 hash 一到，就把「上次被看过的坐标」
   和「全国 z4/z5 基线」提前灌进 /data/radar，让下一次开图直接命中本地，
   而不是让每个新帧的第一个人去等德国那条 1.19s 的国际链路。
   成本约 40~220 片/轮（≈0.5~3MB），缓存上限 400MB、6 小时过期，稳态 100MB 上下。 */
const RD = require('../radar');
const log = require('./log');

async function run() {
  const r = await RD.prewarm();
  if (r.skip) return `skip ${r.skip}` + (r.hash ? ' ' + r.hash.slice(0, 8) : '') + (r.mb ? ` (${r.mb}MB)` : '');
  return `${r.hash.slice(0, 8)} 片数 ${r.tiles} 取回 ${r.got} 已存 ${r.hit} 超限 ${r.big} 失败 ${r.err} 缓存 ${r.mb}MB`;
}

module.exports = { run };

if (require.main === module) {
  RD.prewarm({ force: true }).then((r) => log.line('radar-warm', JSON.stringify(r)))
    .catch((e) => log.line('radar-warm', 'ERR ' + (e && e.message)));
}
