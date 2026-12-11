'use strict';
/* 今日访客计数（按 IP 去重，一天一清）
   - 存 data/visit.json：{ date, total, seen: { ipHash: 序号 } }
   - 同一个 IP 当天再来，返回它第一次来时的序号，于是「你是第 N 位」不会变来变去
   - 爬虫/监控 UA 直接不计，免得数字虚高
   - 写盘合并：新访客来了先进内存，3 秒后落一次盘，扛得住刷新的手速
*/
const fs = require('fs');
const path = require('path');
const C = require('./core');

let db = null;
let timer = null;

function file() {
  return path.join(C.CFG.dataDir, 'visit.json');
}

function fresh() {
  return { date: C.ymd(), total: 0, seen: {} };
}

function load() {
  if (db) return db;
  try {
    const o = JSON.parse(fs.readFileSync(file(), 'utf8'));
    if (o && o.date === C.ymd() && typeof o.total === 'number' && o.seen) {
      db = o;
      return db;
    }
  } catch (e) { /* 文件不存在或坏了，重新开一天 */ }
  db = fresh();
  return db;
}

function save() {
  if (timer) { clearTimeout(timer); timer = null; }
  try {
    const tmp = file() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(load()));
    fs.renameSync(tmp, file());
  } catch (e) { /* 落盘失败不影响访问 */ }
}

function later() {
  if (timer) return;
  timer = setTimeout(save, 3000);
  if (timer.unref) timer.unref();
}

/* 明显不是人的 UA：搜索引擎爬虫、监控探针、命令行工具 */
const BOT = /bot\b|spider|crawl|slurp|curl|wget|python-|java\/|go-http|headless|phantom|monitor|uptime|pingdom|preview/i;

function hit(ip, ua) {
  if (BOT.test(String(ua || ''))) return null;
  const d = load();
  if (d.date !== C.ymd()) {          /* 跨天：整张表重来 */
    db = fresh();
    save();
  }
  const k = C.md5(String(ip || 'anon'));
  const known = db.seen[k];
  if (known) return { today: db.total, you: known, back: true };
  db.total += 1;
  db.seen[k] = db.total;
  if (db.total % 10 === 0) save(); else later();
  return { today: db.total, you: db.total, back: false };
}

function stat() {
  const d = load();
  return { date: d.date, total: d.total };
}

module.exports = { hit, stat, save };