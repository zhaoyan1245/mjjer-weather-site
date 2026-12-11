'use strict';
/* 每日备份：景区库、订阅密文、限流状态、账本——都是重建代价高的东西
   同一天重复跑会覆盖当天那份；只保留最近 7 份 */
const fs = require('fs');
const path = require('path');
const C = require('../core');

const DIR = path.join(C.CACHE_DIR, 'backup');
const KEEP = 7;

const TARGETS = [
  ['scenic.db', 'scenic'],
  ['subs.secret', 'subs'],
  ['ledger.json', 'ledger'],
  ['gate', 'gate'],
  ['usage.json', 'usage'],          /* API 用量记账：丢了看板就归零，一起备 */
  ['api-quota.json', 'apiquota'],   /* 配额、告警邮箱、本月已发标记 */
  ['visit.json', 'visit'],          /* 今日访客数 */
];

function ymd() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 10).replace(/-/g, '');
}

function copyRec(src, dst) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const f of fs.readdirSync(src)) copyRec(path.join(src, f), path.join(dst, f));
    return;
  }
  fs.copyFileSync(src, dst);
}

function run() {
  fs.mkdirSync(DIR, { recursive: true });
  const tag = ymd();
  let done = 0;
  let bytes = 0;

  for (const [name, alias] of TARGETS) {
    const src = path.join(C.CACHE_DIR, name);
    if (!fs.existsSync(src)) continue;
    const ext = fs.statSync(src).isDirectory() ? '' : '.sqlite';
    const dst = path.join(DIR, `${alias}-${tag}${ext}`);
    try {
      copyRec(src, dst);
      done++;
      if (fs.existsSync(dst) && fs.statSync(dst).isFile()) bytes += fs.statSync(dst).size;
    } catch (e) {
      return `ERR ${name}: ${e.message}`;
    }
  }

  /* 只留最近 7 个日期 */
  let tags = [];
  try {
    tags = Array.from(new Set(fs.readdirSync(DIR).map((f) => (f.match(/-(\d{8})/) || [])[1]).filter(Boolean))).sort();
  } catch (e) {}
  while (tags.length > KEEP) {
    const old = tags.shift();
    for (const f of fs.readdirSync(DIR)) {
      if (f.indexOf('-' + old) > 0) {
        try { fs.rmSync(path.join(DIR, f), { recursive: true, force: true }); } catch (e) {}
      }
    }
  }

  return `files=${done} size=${(bytes / 1024).toFixed(0)}KB keep=${Math.min(tags.length, KEEP)}`;
}

module.exports = { run };

if (require.main === module) {
  require('./log').line('backup', run());
}