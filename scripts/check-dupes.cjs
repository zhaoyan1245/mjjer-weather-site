#!/usr/bin/env node
'use strict';
/* 查重复定义 / 命名越界。
 *
 * 为什么需要：并行改代码时最容易出的不是语法错，而是「同一个东西被写了两遍」——
 * 后定义的那个悄悄覆盖前面，前一份里的新逻辑全部失效。node --check 抓不到，
 * 运行时也不报错，只有行为变了才知道。core.js 的 quotaSync 就这么丢过 rem 字段；
 * 图标动画也撞过：.wx-anim .wx-cloud 在新旧两处各写一遍，新的一套静默失效。
 *
 * 五类检查：
 *   [error] 同文件里函数重复定义
 *   [error] module.exports 同一个键写两遍
 *   [warn ] 同一选择器在两个不同 css 文件里都定义、且属性撞车（多半是拆分前就散着的分组）
 *   [error] 景区专属前缀（trip- / terrain- / scn-）出现在非景区样式文件里
 *   [warn ] 同一选择器在同一个文件里定义多次且属性撞车——历史遗留，先记账不阻断
 *           （@media 里的同名规则不算，那是正常的响应式覆盖）
 *
 * 用法：node scripts/check-dupes.cjs [目录...]        缺省扫 server/ 和 src/
 *       node scripts/check-dupes.cjs --strict         把 warn 也当失败
 * 退出码 1 表示有 error（或 --strict 下有 warn），可直接用在 pre-commit 里。
 */

const fs = require('fs');
const path = require('path');

const argv = process.argv.slice(2);
const STRICT = argv.includes('--strict');
const roots = argv.filter((a) => !a.startsWith('--'));
if (!roots.length) roots.push('server', 'src');

function walk(dir, out) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of ents) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(js|vue|css)$/.test(e.name)) out.push(p);
  }
}

const files = [];
for (const r of roots) {
  if (!fs.existsSync(r)) continue;
  const st = fs.statSync(r);
  if (st.isDirectory()) walk(r, files); else files.push(r);
}

let errors = 0;
let warns = 0;
const warnLines = [];

/* ============ CSS ============ */

/* 景区真正独占的前缀。注意不能用 .sc-：StarCard 观星卡用的是 .sc-score/.sc-tip，
   那套 sc = star，和景区的 .sc-head/.sc-wi 撞了同一个前缀。 */
const SCENIC_ONLY = /^\.(trip|terrain|scn)[-_]/;

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
}

/* 剥掉 @media/@supports/@keyframes/@font-face 整块，只留顶层规则 */
function topRules(css) {
  let src = stripComments(css);
  for (const at of ['@media', '@supports', '@keyframes', '@-webkit-keyframes', '@font-face', '@-moz-document', '@container']) {
    let i;
    while ((i = src.indexOf(at)) !== -1) {
      const open = src.indexOf('{', i);
      if (open === -1) break;
      let d = 0, j = open;
      for (; j < src.length; j++) {
        if (src[j] === '{') d++;
        else if (src[j] === '}') { d--; if (!d) break; }
      }
      src = src.slice(0, i) + ' '.repeat(j - i + 1) + src.slice(j + 1);
    }
  }
  const out = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(src))) {
    const sel = m[1].trim().replace(/\s+/g, ' ');
    if (!sel || sel[0] === '@') continue;
    const line = src.slice(0, m.index).split('\n').length;
    const props = new Set();
    for (const d of m[2].matchAll(/([-\w]+)\s*:/g)) props.add(d[1].toLowerCase());
    if (props.size) out.push({ sel, line, props });
  }
  return out;
}

const bySel = new Map();   /* sel -> [{file,line,props}] */

for (const f of files.filter((x) => x.endsWith('.css'))) {
  const sels = topRules(fs.readFileSync(f, 'utf8'));
  const local = new Map();
  for (const r of sels) {
    if (!bySel.has(r.sel)) bySel.set(r.sel, []);
    bySel.get(r.sel).push({ file: f, line: r.line, props: r.props });
    if (!local.has(r.sel)) local.set(r.sel, []);
    local.get(r.sel).push(r);
  }

  /* 同文件重复：历史债务，warn */
  for (const [sel, list] of local) {
    if (list.length < 2) continue;
    const hits = new Set();
    for (let i = 0; i < list.length; i++)
      for (let j = i + 1; j < list.length; j++)
        for (const d of list[i].props) if (list[j].props.has(d)) hits.add(d);
    if (hits.size) {
      warnLines.push(`${f}: 选择器 "${sel}" 写了 ${list.length} 次（行 ${list.map((x) => x.line).join(', ')}），重叠属性 ${[...hits].slice(0, 4).join('/')}${hits.size > 4 ? ` 等${hits.size}个` : ''}`);
      warns++;
    }
  }

  /* 景区专属前缀跑到别的文件里 */
  if (!/scenic\.css$/.test(f)) {
    for (const r of sels) {
      const parts = r.sel.split(',').map((x) => x.trim()).filter(Boolean);
      if (parts.length && parts.length === parts.filter((x) => SCENIC_ONLY.test(x)).length) {
        console.log(`${f}:${r.line} [error] 景区专属选择器 "${r.sel}" 出现在非景区样式里`);
        errors++;
      }
    }
  }
}

/* 跨文件冲突：同一个选择器在多个文件里定义且属性撞车 */
for (const [sel, list] of bySel) {
  const filesOf = [...new Set(list.map((x) => x.file))];
  if (filesOf.length < 2) continue;
  const hits = new Set();
  for (let i = 0; i < list.length; i++)
    for (let j = i + 1; j < list.length; j++) {
      if (list[i].file === list[j].file) continue;
      for (const d of list[i].props) if (list[j].props.has(d)) hits.add(d);
    }
  if (hits.size) {
    warnLines.push(`跨文件：选择器 "${sel}" 在 ${filesOf.join(' / ')} 都有，重叠属性 ${[...hits].slice(0, 4).join('/')}（后者覆盖前者，确认是有意的分组）`);
    warns++;
  }
}

/* ============ JS / Vue ============ */

for (const f of files.filter((x) => !x.endsWith('.css'))) {
  const src = fs.readFileSync(f, 'utf8');
  const lines = src.split('\n');

  /* 函数声明 / 具名函数表达式 / 箭头函数常量赋值，三种写法都算。
     只认「行首顶格」的定义：缩进的都是函数内部的局部变量，同名不冲突。 */
  const pats = [
    /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/,
    /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?function\s*\(/,
    /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>/,
  ];

  const seen = new Map();
  lines.forEach((l, i) => {
    for (const p of pats) {
      const m = l.match(p);
      if (!m) continue;
      const name = m[1];
      if (!seen.has(name)) seen.set(name, []);
      seen.get(name).push(i + 1);
      break;
    }
  });

  for (const [name, at] of seen) {
    if (at.length > 1) {
      console.log(`${f}: [error] 函数 ${name} 定义了 ${at.length} 次（行 ${at.join(', ')}），后者会覆盖前者`);
      errors++;
    }
  }

  const exp = src.match(/module\.exports\s*=\s*\{([\s\S]*?)\}\s*;?\s*$/m);
  if (exp) {
    const keys = new Map();
    for (const raw of exp[1].split(',')) {
      const k = raw.trim().split(/\s*[:=]\s*/)[0].trim();
      if (!k || k.includes('\n')) continue;
      keys.set(k, (keys.get(k) || 0) + 1);
    }
    for (const [k, n] of keys) {
      if (n > 1) { console.log(`${f}: [error] module.exports 里 ${k} 写了 ${n} 次`); errors++; }
    }
  }
}

if (warns) {
  console.log(`\n[warn] ${warns} 处同文件重复定义（历史遗留，不阻断；--strict 下算失败）：`);
  for (const l of warnLines) console.log('  ' + l);
}

if (errors || (STRICT && warns)) {
  console.log(`\n共 ${errors} 处 error、${warns} 处 warn`);
  process.exit(1);
}
console.log(`检查 ${files.length} 个文件：0 处 error、${warns} 处 warn`);