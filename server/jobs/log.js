'use strict';
/* 定时任务的统一日志：都写 /data/jobs.log，超过 2MB 自动截尾，避免把容器盘撑爆 */
const fs = require('fs');
const path = require('path');

const C = require('../core');
const FILE = path.join(C.CACHE_DIR, 'jobs.log');
const MAX = 2 * 1024 * 1024;

function stamp(ts = Date.now()) {
  const d = new Date(ts + 8 * 3600 * 1000);
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

function rotate() {
  try {
    const st = fs.statSync(FILE);
    if (st.size < MAX) return;
    const buf = fs.readFileSync(FILE);
    fs.writeFileSync(FILE, buf.slice(buf.length - 400 * 1024));
  } catch (e) { /* 文件不存在，忽略 */ }
}

function line(scope, msg) {
  const s = `[${stamp()}] ${scope} ${msg}`;
  try {
    rotate();
    fs.appendFileSync(FILE, s + '\n');
  } catch (e) { /* 忽略 */ }
  console.log(s);
  return s;
}

module.exports = { line, stamp, FILE };