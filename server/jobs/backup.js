'use strict';
/* 每日备份：景区库、订阅密文、限流状态、账本——都是重建代价高的东西
   同一天重复跑会覆盖当天那份；只保留最近 7 份 */
const fs = require('fs');
const path = require('path');
const C = require('../core');

const DIR = path.join(C.CACHE_DIR, 'backup');
/* 宿主机那一份：/data 在 Docker 命名卷里，`docker compose down -v`、卷损坏、整机重装
   都会把它连同备份一起带走。所以再往宿主机的绑定目录镜像一份，两边各自保留 7 天。
   目录不存在（新机器还没挂）就跳过，不影响容器内那份。 */
const HOST_DIR = process.env.BACKUP_HOST_DIR || '/backup';
const KEEP = 7;

const TARGETS = [
  ['scenic.db', 'scenic'],
  ['lake.db', 'lake'],              /* 湖泊账本：209 个湖的逐日水温是递推出来的，丢了无法重算 */
  ['lake.db-wal', 'lakewal'],       /* WAL 模式：checkpoint 万一被读事务挡住，这层兜住最近一天 */
  ['subs.secret', 'subs'],
  ['subs.json', 'subsdata'],        /* 订阅列表本体：只备密钥不备数据，恢复后密钥在、人没了 */
  ['recent.json', 'recent'],        /* 最近访问历史 */
  ['foot-mode.json', 'footmode'],    /* 逐山山脚策略表（人工调过） */
  ['peak-log.json', 'peaklog'],      /* 山顶站逐日实况极值：账本山头对账的基准，丢了无法重算 */
  ['scenic-patch.json', 'patch'],    /* 人工坐标/海拔校正表 */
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

/* lake.db 是 WAL 模式：只复制主库会丢掉还在 -wal 里的写入。
   备份前先 TRUNCATE 落进主库；即使被读事务挡住（不抛错、只返回 busy），
   下面也会把 -wal / -shm 一起复制，不会丢数据。 */
function lakeCheckpoint() {
  try {
    const p = path.join(C.CACHE_DIR, 'lake.db');
    if (!fs.existsSync(p)) return;
    const { DatabaseSync } = require('node:sqlite');
    const d = new DatabaseSync(p);
    try { d.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } finally { d.close(); }
  } catch (e) { /* node:sqlite 不可用或库损坏：交给 -wal 兜底 */ }
}

function snapshot(dir, tag) {
  fs.mkdirSync(dir, { recursive: true });
  let done = 0;
  let bytes = 0;
  for (const [name, alias] of TARGETS) {
    const src = path.join(C.CACHE_DIR, name);
    if (!fs.existsSync(src)) continue;
    /* 保留真实后缀：以前所有文件一律存成 .sqlite，恢复时 JSON 和 SQLite 混在一起分不清 */
    const ext = fs.statSync(src).isDirectory() ? ''
      : /\.db$/.test(name) ? '.db'
        : /\.db-wal$/.test(name) ? '.db-wal'
          : /\.json$/.test(name) ? '.json'
            : '.sqlite';
    const dst = path.join(dir, `${alias}-${tag}${ext}`);
    try {
      copyRec(src, dst);
      done++;
      if (fs.existsSync(dst) && fs.statSync(dst).isFile()) bytes += fs.statSync(dst).size;
    } catch (e) {
      return { err: `ERR ${name}: ${e.message}`, done, bytes, tags: 0 };
    }
  }

  /* 只留最近 7 个日期 */
  let tags = [];
  try {
    tags = Array.from(new Set(fs.readdirSync(dir).map((f) => (f.match(/-(\d{8})/) || [])[1]).filter(Boolean))).sort();
  } catch (e) {}
  while (tags.length > KEEP) {
    const old = tags.shift();
    for (const f of fs.readdirSync(dir)) {
      if (f.indexOf('-' + old) > 0) {
        try { fs.rmSync(path.join(dir, f), { recursive: true, force: true }); } catch (e) {}
      }
    }
  }
  return { err: '', done, bytes, tags: tags.length };
}

function hostWritable() {
  try {
    fs.mkdirSync(HOST_DIR, { recursive: true });
    fs.accessSync(HOST_DIR, fs.constants.W_OK);
    return true;
  } catch (e) { return false; }
}

function run() {
  lakeCheckpoint();
  const tag = ymd();

  const main = snapshot(DIR, tag);
  if (main.err) return main.err;

  /* 宿主机那份：失败只记一笔，不影响容器内这份的结果 */
  let hostNote = 'skip';
  if (HOST_DIR !== DIR && hostWritable()) {
    const alt = snapshot(HOST_DIR, tag);
    hostNote = alt.err ? 'fail' : 'ok';
  }

  return `files=${main.done} size=${(main.bytes / 1024).toFixed(0)}KB keep=${Math.min(main.tags, KEEP)} host=${hostNote}`;
}

module.exports = { run };

if (require.main === module) {
  require('./log').line('backup', run());
}