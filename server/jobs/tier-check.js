'use strict';
/* 三档海拔回归任务的壳：逻辑在 scripts/check-tiers.js（同一个脚本，人和调度都能跑）
 *
 * 为什么单独一层：脚本要能在容器里手工跑（docker exec node /app/scripts/check-tiers.js），
 * 也要能被调度器按天跑、把结果写进后台「定时任务」表。两边复用同一份断言，不各写一套。
 */

const fs = require('fs');
const path = require('path');
const C = require('../core');
const TC = require('../../scripts/check-tiers');

const FILE = () => path.join(C.CFG.dataDir, 'tier-check.json');

async function run() {
  let r;
  try {
    r = await TC.run();
  } catch (e) {
    r = { ok: 0, msg: '三档回归异常：' + (e && e.message), fails: [String(e && e.message)], rows: [] };
  }
  /* 明细落盘：后台 ?admin=tiers 直接读这一份，不重复打接口 */
  try {
    fs.writeFileSync(FILE(), JSON.stringify(Object.assign({
      at: new Date().toISOString(),
    }, r)));
  } catch (e) { /* 落盘失败不影响返回 */ }
  return r;
}

module.exports = { run, FILE };