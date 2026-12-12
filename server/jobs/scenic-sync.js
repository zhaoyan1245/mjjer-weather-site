'use strict';
/* 每小时对齐一次搜索缓存：景区库改过之后，旧的搜索结果不该继续返回
   服务端本来靠构建指纹校验，这里额外做一次主动清扫，避免库被外部脚本改动时指纹还没轮到刷新 */
const fs = require('fs');
const path = require('path');
const C = require('../core');
const SD = require('../scenicdb');

function run() {
  const db = SD.open();
  if (!db) return 'SKIP 景区库不可读';
  let ver = '';
  try {
    const st = fs.statSync(path.join(C.CACHE_DIR, 'scenic.db'));
    ver = st.size + ':' + Math.floor(st.mtimeMs);
  } catch (e) {
    return 'SKIP 无 scenic.db';
  }

  const MARK = path.join(C.CACHE_DIR, 'scenicdb.mark');
  let prev = '';
  try { prev = fs.readFileSync(MARK, 'utf8').trim(); } catch (e) {}

  if (prev === ver) return 'OK 库未变化';

  /* 库变了：清掉全部搜索缓存，下一次搜索重新走库 */
  let removed = 0;
  try {
    for (const f of fs.readdirSync(C.CACHE_DIR)) {
      /* 只碰 32 位 md5 命名的缓存文件：data/ 里还有 bounds.json(10MB)、各类状态库
         和备份目录，逐个 JSON.parse 会让 1 核容器主线程卡住 1 秒以上（实测 4460 文件 / 1155ms） */
      if (!/^[0-9a-f]{32}\.json$/.test(f)) continue;
      const fp = path.join(C.CACHE_DIR, f);
      try {
        const o = JSON.parse(fs.readFileSync(fp, 'utf8'));
        if (o && typeof o.data === 'object' && o.data && Array.isArray(o.data.list)) {
          fs.unlinkSync(fp);
          removed++;
        }
      } catch (e) {}
    }
  } catch (e) {}

  try { fs.writeFileSync(MARK, ver); } catch (e) {}
  return `CHANGED ${prev || '-'} -> ${ver} search_cache_removed=${removed}`;
}

module.exports = { run };

if (require.main === module) {
  require('./log').line('scenic-sync', run());
}