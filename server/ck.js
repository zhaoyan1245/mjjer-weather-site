'use strict';
/* ================= 统一缓存键 =================
 *
 * 为什么要有这个文件：
 * 12-13 那次「点山脚档主卡还是山顶温度」的根因之一，就是缓存键手拼时漏了一维——
 * scenic.js 里拼的是 `loc + '|' + hf`，没有海拔档，于是 1817 档的结果被 395 档
 * 直接复用。单独测任何一条链路都是对的，只有在「切档」这个动作下才暴露，
 * 靠人肉点按钮发现太晚。
 *
 * 规则：
 *   1. 任何进缓存的数据，键必须由 ckOf() 生成，禁止在业务代码里手拼字符串；
 *   2. 维度固定五项 loc / elev / scenic / hf / hour，调用点必须显式写全，
 *      少写一个直接抛错（宁可在测试里炸，也不要在线上静默污染）；
 *   3. hour 传 null 表示「这份数据不按小时切片」，由 TTL 自己控制过期；
 *   4. 输出格式与旧键保持字节一致（`loc|hf:e395s`），升级瞬间不会把全站缓存打掉。
 */

const { int } = require('./core');

const DIMS = ['loc', 'elev', 'scenic', 'hf', 'hour'];

function ckOf(p, prefix) {
  if (!p || typeof p !== 'object') throw new Error('ckOf: 参数必须是对象');
  const miss = DIMS.filter((k) => !(k in p));
  if (miss.length) {
    throw new Error('ckOf: 缺少维度 ' + miss.join('/') + `（必须显式写全 ${DIMS.join('/')}）`);
  }
  const elev = int(p.elev) || 0;
  let s = String(p.loc || '-');
  if (p.hf) s += '|' + p.hf;
  s += ':' + elev;
  /* c=城市口径，s=景区口径：同一坐标两种订正方式，绝不能共用一个键 */
  s += p.scenic ? 's' : 'c';
  if (p.base) s += 'b' + int(p.base);
  if (p.hour !== null && p.hour !== undefined && p.hour !== '') s += '@' + String(p.hour);
  return prefix ? prefix + ':' + s : s;
}

module.exports = { ckOf, DIMS };
