'use strict';
/* 拼音索引查询：把「用户敲的字母」翻回景区名，再交给 scenicdb 取完整记录。

为什么不把拼音列塞进 scenic 表：
   scenic.db 由 scenic-import 整表重建，加列活不过下一次导入；拼音又是派生数据，
   景区名一改就得重算。拆成独立 pinyin.db，删了重建随时可行，互不牵连。

为什么只存 name、其余回查 scenic.db：
   坐标、等级、hf_key、coordOk 都在 scenic 那边有唯一真相，这里复刻一份迟早不同步。
   命中通常只有几条，逐条 get() 开销可以忽略。
*/

const fs = require('fs');
const path = require('path');
const C = require('./core');
const SD = require('./scenicdb');
const S = require('./scenic');

let db = null;
let dbMtime = -1;

/* 这里不能用「打开一次就一直用」的缓存：
   build_pinyin.py 是 os.replace 原子替换文件，旧句柄仍然指向已被 unlink 的旧 inode，
   重建后能一直读到重建前的数据（条数不变、新景区搜不到），直到容器重启才恢复。
   所以每次进来先 stat 一下 mtime，变了就关掉重开。statSync 只有几十微秒，可以忽略。 */
function open() {
  try {
    const { DatabaseSync } = require('node:sqlite');
    const p = path.join(C.CFG.dataDir, 'pinyin.db');
    const st = fs.statSync(p);
    if (db && dbMtime === st.mtimeMs) return db;
    if (db) { try { db.close(); } catch (e) { /* 已经废了就算了 */ } }
    db = new DatabaseSync(p, { readOnly: true });
    dbMtime = st.mtimeMs;
  } catch (e) {
    db = null;
    dbMtime = -1;
  }
  return db;
}

/* 纯字母才算拼音查询：带汉字、带空格的一律交给原来的中文搜索 */
function isPinyin(kw) {
  return /^[a-z]{2,24}$/.test(String(kw || '').trim().toLowerCase());
}

/* 返回命中的景区名（已按「前缀 > 简拼 > 词中出现」排好） */
function match(kw, limit = 12) {
  const d = open();
  const k = String(kw || '').trim().toLowerCase();
  if (!d || !k) return [];
  try {
    /* 排序优先级：
         0 全拼以它开头      huangshan → 黄山风景区
         1 简拼以它开头      hs        → 黄山风景区（hsjq）
         2 全拼中间包含它    fengjing  → 黄山风景区
       同档按名字短、rank 高的靠前，别让「黄山风景区北大门游客中心」压住「黄山」。 */
    const rows = d.prepare(
      'SELECT name, py, pyi FROM pinyin ' +
      'WHERE py LIKE ?1 OR pyi LIKE ?2 OR py LIKE ?3 ' +
      'ORDER BY CASE WHEN py LIKE ?1 THEN 0 WHEN pyi LIKE ?2 THEN 1 ELSE 2 END, ' +
      'length(py) ASC, rank DESC LIMIT ?4'
    ).all(k + '%', k + '%', '%' + k + '%', limit) || [];
    return rows;
  } catch (e) {
    return [];
  }
}

function count() {
  const d = open();
  if (!d) return 0;
  try {
    return (d.prepare('SELECT COUNT(*) AS c FROM pinyin').get() || {}).c || 0;
  } catch (e) {
    return 0;
  }
}

/* 把命中名转成和 /api?search= 完全一致的结果项，前端 pick 逻辑不用改 */
/* 光靠 SQL 排不出人想要的顺序。
     「hs」既可能是黄山（hsjq）也可能是寒山寺（hss），SQL 只有「py 长度」这一根尺子，
     结果就是冷门短名把 5A 景区顶掉。所以这里在 JS 里再打一次分：
       全拼一致 -100 / 简拼一致 -80 / 全拼前缀 -40 / 简拼前缀 -30
       5A -12、4A -4（等级是唯一稳定的「热度」信号，rank 大量为 0）
       名字越长越降权，避免「黄山风景区北大门游客中心」压住「黄山风景区」 */
function score(row, k, py, pyi) {
  let s = 0;
  if (py === k) s -= 100;
  else if (pyi === k) s -= 80;
  else if (py.startsWith(k)) s -= 40;
  else if (pyi.startsWith(k)) s -= 30;
  if (row.level === '5A') s -= 12;
  else if (row.level === '4A') s -= 4;
  /* 有景点级预报说明是我们真正接进来的重点景区，比只有区县级预报的更该靠前 */
  if (row.hf_key) s -= 8;
  s += Math.min(py.length, 40) * 0.15;
  return s;
}

function search(kw, limit = 8) {
  const k = String(kw || '').trim().toLowerCase();
  const hits = match(k, limit * 3);
  const scored = [];
  for (const h of hits) {
    const row = SD.get(h.name);
    if (!row || !row.coordOk) continue;   /* 坐标不可信的不给出去，理由同 search.js */
    scored.push({ row, py: h.py, pyi: h.pyi, s: score(row, k, h.py, h.pyi) });
  }
  scored.sort((a, b) => a.s - b.s);
  const list = scored.slice(0, limit).map(({ row }) => ({
    kind: 'scenic', id: 'db-' + row.name, name: row.name,
    adm1: [row.province, row.city].filter(Boolean).join(' '),
    adm2: row.county || '',
    lon: row.lon, lat: row.lat,
    hf: row.hf_key || '',
    elev: refineElev(row.name, row),
    level: row.level || '',
    scenicName: row.name,
    fromDb: 1, fromPy: 1,
  }));
  return { code: '200', list };
}

/* 名录里的 elev 口径不统一：黄山填的是山顶 1860，峨眉山景区/华山景区填的却是山门
 * （414 / 348），因为它们录的是「景区」而不「山顶」。拼音入口只查 scenic.db，
 * 于是同一个地方换个输入法就差一截：emeishan → 414m（约 12℃），
 * 中文「峨眉山」→ 3079m（金顶，约 −4℃），差 16℃。
 * 精修表里那 23 座山给的是山顶海拔，拼音命中时对齐过去；
 * 名称去掉「景区/风景区」后缀再试一次，并用省份挡住同名不同山。 */
function refineElev(name, row) {
  const tbl = S.scenicTable();
  const prov = String(row.province || '').replace(/[省市]$/, '');
  const cands = [name, String(name).replace(/(旅游景区|风景区|景区|旅游区)$/, '')];
  for (const c of cands) {
    const info = tbl[c];
    if (!info || !(C.num(info.elev) > 0)) continue;
    const adm = String(info.adm || '');
    if (prov && adm && !adm.includes(prov)) continue;
    return C.num(info.elev);
  }
  return C.num(row.elev) || 0;
}

/* 给后台看的状态：条数、文件大小、最后重建时间 */
function stats() {
  const out = { count: count(), size: 0, mtime: 0, ok: false };
  try {
    const p = path.join(C.CFG.dataDir, 'pinyin.db');
    const st = fs.statSync(p);
    out.size = st.size;
    out.mtime = st.mtimeMs;
    out.ok = true;
  } catch (e) { /* 没有文件就是没建过 */ }
  return out;
}

module.exports = { isPinyin, match, search, count, stats };