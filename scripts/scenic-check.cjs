#!/usr/bin/env node
'use strict';
/* 景区资料取证 CLI —— 只出证据与候选，不改库。

   单条：
     node scripts/scenic-check.cjs 雁荡山风景名胜区
   批量（按等级扫库，输出可疑清单）：
     node scripts/scenic-check.cjs --scan=5A --limit=40 --offset=0

   环境：
     TIANDITU_TK   天地图 key（不传则跳过 POI 一列）。容器里 /app/.env 没有的话用 --tk=
     WX_DATA       数据目录，默认 /data（scenic.db 所在）
   说明：百科 API 在服务端可直连；天地图 search 必须带 Referer 才能过 tk 校验。 */

const fs = require('fs');
const path = require('path');
const SRC = require('../server/scenic-src');

const argv = process.argv.slice(2);
const opt = {};
const names = [];
for (const a of argv) {
  const m = a.match(/^--([\w-]+)(?:=(.*))?$/);
  if (m) opt[m[1]] = m[2] === undefined ? true : m[2];
  else names.push(a);
}
const DATA = opt.data || process.env.WX_DATA || '/data';
const TK = opt.tk || process.env.TIANDITU_TK || '';

function loadDb() {
  try {
    const { DatabaseSync } = require('node:sqlite');
    const p = opt.db || path.join(DATA, 'scenic.db');
    if (!fs.existsSync(p)) return null;
    return new DatabaseSync(p, { readOnly: true });
  } catch (e) { return null; }
}

function fmt(e) {
  const L = [];
  L.push('■ ' + e.db.name + '   库值 ' + (e.db.el || '?') + 'm  @' + e.db.lon + ',' + e.db.lat);
  const bk = e.evidence.baike || {};
  if (bk.err) L.push('  百科 : 失败 ' + bk.err);
  else L.push('  百科 : ' + (bk.elev != null ? bk.elev + 'm（字段「' + bk.elevField + '」）' : '无海拔字段') + (bk.peak ? ' 主峰「' + bk.peak + '」' : '') + (bk.addr ? '  ' + bk.addr : ''));
  const tb = e.evidence.tdBest;
  if (e.evidence.td && e.evidence.td.err) L.push('  天地图: ' + e.evidence.td.err);
  else if (tb) L.push('  天地图: 「' + tb.name + '」' + tb.lon + ',' + tb.lat + '  距库坐标 ' + tb.dist.toFixed(0) + 'km');
  const g = e.evidence.dem;
  if (g && g.max > 0) L.push('  DEM  : 峰值 ' + g.max + 'm @' + g.at.lat.toFixed(3) + ',' + g.at.lon.toFixed(3) + '（' + g.spanKm + 'km 见方，中心 ' + g.center + 'm）');
  else if (g && g.err) L.push('  DEM  : ' + g.err);
  if (e.suggest) L.push('  建议 : ' + e.suggest.el + 'm（' + e.suggest.src + '）' + (e.suggest.agree ? ' ✓互洽' : e.suggest.single ? ' （单证，待核官网）' : ' ⚠冲突，需核官网'));
  if (e.flags.length) L.push('  疑点 : ' + e.flags.join('；'));
  return L.join('\n');
}

(async () => {
  if (opt.scan) {
    const db = loadDb();
    if (!db) { console.error('找不到 scenic.db：' + (opt.db || path.join(DATA, 'scenic.db'))); process.exit(2); }
    const level = opt.scan === true ? '5A' : String(opt.scan);
    const lim = Math.max(1, Math.min(500, Number(opt.limit) || 20));
    const off = Math.max(0, Number(opt.offset) || 0);
    const rows = db.prepare('SELECT name,level,province,lon,lat,elev FROM scenic WHERE level=? AND lon IS NOT NULL LIMIT ? OFFSET ?').all(level, lim, off);
    const out = [];
    for (const r of rows) {
      const e = await SRC.evidence(r, { tk: TK, span: Number(opt.span) || 0.05, noDem: !!opt.nodem });
      out.push({ name: r.name, province: r.province, dbEl: Number(r.elev) || 0, flags: e.flags, suggest: e.suggest, baike: e.evidence.baike && e.evidence.baike.elev, dem: e.evidence.dem && e.evidence.dem.max });
      console.log(fmt(e) + '\n');
      await new Promise((s) => setTimeout(s, 300));
    }
    const file = path.join(DATA, 'scenic-src-audit.json');
    const prev = (() => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (x) { return {}; } })();
    const keep = (prev[level] && prev[level].rows) || [];
    const merged = keep.concat(out).filter((x, i, a) => a.findIndex((y) => y.name === x.name) === i);
    prev[level] = { t: Date.now(), rows: merged };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(prev));
    console.log('--- 可疑 ' + out.filter((x) => x.flags.length).length + '/' + out.length + ' 条，明细写入 ' + file);
    return;
  }

  if (!names.length) {
    console.error('用法：node scripts/scenic-check.cjs <景区名…>  或  --scan=5A --limit=40');
    process.exit(1);
  }
  for (const n of names) {
    let row = { name: n, elev: 0, lon: NaN, lat: NaN };
    const db = loadDb();
    if (db) {
      try {
        const r = db.prepare('SELECT name,lon,lat,elev FROM scenic WHERE name LIKE ?').get('%' + n + '%');
        if (r) row = r;
      } catch (e) { /* 忽略 */ }
    }
    const e = await SRC.evidence(row, { tk: TK, span: Number(opt.span) || 0.05 });
    console.log(fmt(e) + '\n');
  }
})();
