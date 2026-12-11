'use strict';
/* 全国天气格点预热
   为什么需要：/api?nation=1 冷启动时要串行抓 375 个格点（约 2-4 秒，撞 429 更久），
   第一个打开「全国」页的人就会看到「正在拉全国格点…」。
   每 4 小时（TTL 15300s 到期前 15 分钟）主动抓一遍，用户请求基本总是命中热缓存。
   Open-Meteo 免费额度按坐标计数（589 个/轮），轮转太密会直接把每日额度打光。
   额度：12 次/天 × 375 点 ≈ 4500 次/天，Open-Meteo 免费档上限 10000 次/天。 */
const N = require('../nation');

async function run() {
  return await N.warm();
}

module.exports = { run };

if (require.main === module) {
  run().then((l) => require('./log').line('nation-grid', l)).catch((e) => {
    require('./log').line('nation-grid', 'ERR ' + (e && e.message));
  });
}
