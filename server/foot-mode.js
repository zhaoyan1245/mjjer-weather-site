'use strict';
/* 山脚档（以及所有低于山顶站的目标海拔）该信谁 —— 逐山配置
 *
 * 背景：8 个带中国天气网站号的景区，山顶档是实测（cn），山脚档没有实测，
 * 只能推算。推算有两条完全不同的物理路径：
 *
 *   station —— 拿山顶站温度顺着递减率往下推。空气充分混合时这是对的，
 *              但会忽略谷底夜间辐射冷却形成的冷池，夜里常偏暖 3~6℃。
 *   grid    —— 直接取山脚那个格点的模式值。冷池、逆温、山谷雾都能吃到，
 *              但 9km 网格对孤峰和窄谷的地形分辨不够，白天常偏冷。
 *
 * 哪个对，取决于这座山的地形，不是全站一个系数能解决的：
 *   黄山汤口：四面环山、谷底窄，晴夜冷池极强 → grid
 *   泰山红门：南麓开阔、风易灌入，近于混合层 → station
 *   峨眉山报国寺：山前平原边缘，冷池弱、白天加热强 → auto（看当天逆温强度）
 *
 * 所以这里做成一张可改的表，不写死在代码里。改法：后台
 *   ?admin=footmode           看当前表
 *   ?admin=footmode&name=黄山风景区&mode=grid&why=汤口谷底冷池  （POST）
 *
 * 默认 auto：用「山顶站实测 − 模式推算的山顶温度」判断逆温强度，
 * 差值 ≥ INV_T 说明高空明显比模式暖（谷底被冷池隔开），选 grid；否则选 station。
 */

const fs = require('fs');
const path = require('path');

const FILE = () => path.join(process.env.WX_DATA || '/data', 'foot-mode.json');

/* 逆温判据：山顶站比模式暖 2℃ 以上，才认为谷底与自由大气脱耦 */
const INV_T = 2.0;
const MODES = ['auto', 'grid', 'station'];

/* 出厂值。没写的山一律 auto，这里只列已经有实测证据的几座 */
const DEFAULTS = {
  黄山风景区: { mode: 'grid', why: '汤口四面环山谷底，晴夜冷池强' },
  庐山风景区: { mode: 'grid', why: '威家在山脚河谷，九江盆地冬季冷池' },
  峨眉山: { mode: 'auto', why: '报国寺处山前平原边缘，冷池弱，看当天逆温' },
  泰山: { mode: 'station', why: '红门在南麓开阔面，风易灌入，近混合层' },
};

let CACHE = null, CACHE_T = 0;

function load() {
  const now = Date.now();
  if (CACHE && now - CACHE_T < 30000) return CACHE;
  let o = null;
  try { o = JSON.parse(fs.readFileSync(FILE(), 'utf8')); } catch (e) { o = null; }
  /* 文件不存在就用出厂值；文件存在就以文件为准（缺的山回落到 auto） */
  CACHE = Object.assign({}, DEFAULTS, (o && o.items) || {});
  CACHE_T = now;
  return CACHE;
}

function save(items) {
  const p = FILE();
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, updated: new Date().toISOString(), items }, null, 1));
  fs.renameSync(tmp, p);
  CACHE = null;
  CACHE_T = 0;
}

function modeOf(name) {
  const t = load();
  const hit = t[name];
  if (hit && MODES.indexOf(hit.mode) >= 0) return hit;
  /* 名字带后缀的（黄山 / 泰山景区 / 泰山风景区）按前缀兜底，避免搜入口不同就换策略 */
  const key = Object.keys(t).find((k) => name && (name === k || name.indexOf(k) === 0 || k.indexOf(name) === 0));
  if (key && MODES.indexOf(t[key].mode) >= 0) return t[key];
  return { mode: 'auto', why: '未单独配置' };
}

/* 判定用哪条路。参数都是海拔与温度，便于直接单测：
 *   stTemp/stElev  山顶站实测
 *   cur/base       网格值与其基准海拔
 * 返回 { mode, why, inv }，inv 为逆温强度（正数=山顶比模式暖） */
function decide(name, stTemp, stElev, cur, base, elevDelta) {
  const cfg = modeOf(name);
  const up = cur + elevDelta(stElev, base);      /* 模式给出的山顶温度 */
  const inv = stTemp - up;
  let mode = cfg.mode;
  let why = cfg.why || '';
  if (mode === 'auto') {
    mode = inv >= INV_T ? 'grid' : 'station';
    why = inv >= INV_T
      ? `逆温 ${inv.toFixed(1)}℃，谷底判为脱耦，用格点`
      : `逆温 ${inv.toFixed(1)}℃，气层混合，由山顶站下推`;
  }
  return { mode, why, inv: +inv.toFixed(1), cfgMode: cfg.mode };
}

module.exports = { modeOf, decide, load, save, MODES, INV_T, DEFAULTS, FILE };