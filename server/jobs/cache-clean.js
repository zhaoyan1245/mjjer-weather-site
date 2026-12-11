'use strict';
/* 清缓存：过期 3 天以上的接口缓存、写失败的 .tmp 残留，一律删掉
   以前只在写缓存时按 1/200 概率顺手清，访问少的站可能几天不触发，现在固定每 20 分钟扫一遍 */
const fs = require('fs');
const path = require('path');
const C = require('../core');

const KEEP_SECONDS = 3 * 24 * 3600;

function run() {
  const dir = C.CACHE_DIR;
  let removed = 0;
  let bytes = 0;
  let scanned = 0;
  const now = Math.floor(Date.now() / 1000);
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { return 'ERR ' + e.message; }

  for (const f of names) {
    const fp = path.join(dir, f);
    if (f.endsWith('.tmp')) {
      try { const s = fs.statSync(fp); if (now - Math.floor(s.mtimeMs / 1000) > 3600) { bytes += s.size; fs.unlinkSync(fp); removed++; } } catch (e) {}
      continue;
    }
    /* 只认缓存文件：键名是 md5，文件名必然是 32 位十六进制。
       以前按「是不是 .json」判断，结果把 data/ 下的业务文件（scenic-patch.json、
       scenic-audit.json）当缓存清掉了 —— 人工校正表被删，等于白修。 */
    if (!/^[0-9a-f]{32}\.json$/.test(f)) continue;
    scanned++;
    let exp = null;
    let size = 0;
    try {
      const st = fs.statSync(fp);
      size = st.size;
      /* 太老的文件连解析都省了 */
      if (now - Math.floor(st.mtimeMs / 1000) > KEEP_SECONDS + 86400) {
        fs.unlinkSync(fp); removed++; bytes += size; continue;
      }
      const o = JSON.parse(fs.readFileSync(fp, 'utf8'));
      exp = typeof o.exp === 'number' ? o.exp : null;
      if (exp === null && typeof o.t === 'number') exp = Math.floor(o.t / 1000) + 86400;
    } catch (e) {
      /* 解析不了的坏文件，只要够老就删 */
      try { fs.unlinkSync(fp); removed++; bytes += size; } catch (e2) {}
      continue;
    }
    if (exp !== null && exp < now - KEEP_SECONDS) {
      try { fs.unlinkSync(fp); removed++; bytes += size; } catch (e) {}
    }
  }
  return `scanned=${scanned} removed=${removed} freed=${(bytes / 1024 / 1024).toFixed(2)}MB`;
}

module.exports = { run };

if (require.main === module) {
  const r = run();
  require('./log').line('cache-clean', r);
}