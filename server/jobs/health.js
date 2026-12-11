'use strict';
/* 每小时体检：景区库能不能读、数据量正不正常、磁盘还剩多少
   只写日志不告警（没接通知渠道），出问题时先在 jobs.log 里留下痕迹 */
const fs = require('fs');
const C = require('../core');
const SD = require('../scenicdb');

function dirSize(p) {
  let total = 0;
  try {
    for (const f of fs.readdirSync(p)) {
      const fp = path.join(p, f);
      try {
        const st = fs.statSync(fp);
        total += st.isDirectory() ? dirSize(fp) : st.size;
      } catch (e) {}
    }
  } catch (e) {}
  return total;
}

function run() {
  const parts = [];
  let bad = false;

  const n = SD.count();
  parts.push('scenic=' + n);
  if (!n) { bad = true; parts.push('DB_EMPTY'); }

  /* 等级分布，顺便观察 4A 补齐进度 */
  try {
    const db = SD.open();
    if (db) {
      const rows = db.prepare('SELECT level, COUNT(*) AS c FROM scenic GROUP BY level ORDER BY level DESC').all() || [];
      parts.push('lv=' + rows.map((r) => `${r.level || '-'}:${r.c}`).join(','));
      const noGeo = db.prepare('SELECT COUNT(*) AS c FROM scenic WHERE lon IS NULL OR lat IS NULL').get();
      if (noGeo && noGeo.c) { bad = true; parts.push('NO_GEO=' + noGeo.c); }
    }
  } catch (e) {
    bad = true;
    parts.push('DB_ERR=' + e.message);
  }

  /* 磁盘：低于 500MB 视为危险 */
  try {
    const st = fs.statfsSync ? fs.statfsSync(C.CACHE_DIR) : null;
    if (st) {
      const freeMB = Math.round((st.bsize * st.bavail) / 1024 / 1024);
      parts.push('free=' + freeMB + 'MB');
      if (freeMB < 500) { bad = true; parts.push('LOW_DISK'); }
    }
  } catch (e) {}

  parts.push('data=' + (dirSize(C.CACHE_DIR) / 1024 / 1024).toFixed(1) + 'MB');

  const mem = process.memoryUsage();
  parts.push('rss=' + Math.round(mem.rss / 1024 / 1024) + 'MB');

  return (bad ? 'WARN ' : 'OK ') + parts.join(' ');
}

module.exports = { run };

if (require.main === module) {
  require('./log').line('health', run());
}