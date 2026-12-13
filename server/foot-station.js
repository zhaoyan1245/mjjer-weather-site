'use strict';
/* 山脚实测站 —— 山脚档的第一优先数据源
 *
 * 为什么要有这个：山脚档以前只有两条路，都不算实测。
 *   station —— 拿山顶站顺递减率往下推，忽略谷底冷池，夜里常偏暖 3~6℃；
 *   grid    —— 取 9km 网格的山脚格点，冷池吃得到但地形分辨不够，白天常偏冷。
 * 两条都是「推算」。而山脚旁边往往就有一个城市/乡镇气象站，它测的正是山脚。
 *
 * 用法（scenic-temp.js 路线 0.4）：
 *   山脚站温度 + 「实时梯度」× 高差
 *   实时梯度不查气候表，直接用「山顶站实测 − 山脚站实测」除以两站高差现算，
 *   阴天、逆温、冷池这些当天的真实状态都包含在里面。
 *
 * 实例（2026-12-11 00:05）：
 *   屯溪 6.6℃@140m、光明顶 1.9℃@1760m → 梯度 0.29℃/100m
 *   推到汤口 400m = 6.6 − 260 × 0.0029 = 5.85℃
 *   同一天的 LAPSE 表给 0.48℃/100m，会算成 5.35℃，偏低半度；
 *   「山顶站顺推」给 1.9 + 1360×0.0048 = 8.4℃，高了 2.5℃。
 *
 * 站号与站址海拔都写在这里，可用 /data/foot-stations.json 覆盖（改完重启容器）。
 * 站址海拔用真实地面高程，不用气压反算值：屯溪气压反算只有 35m，实际约 140m，
 * 差这 100m 会让梯度分母失真。
 */

const fs = require('fs');
const path = require('path');

const FILE = () => path.join(process.env.WX_DATA || '/data', 'foot-stations.json');

/* 出厂表。只放已经验证过站号能取到实况、且站址就在山脚谷地的。
   2026-12-12 逐个用气压反算复核过站址海拔：
     屯溪 44m / 泰安 -56m / 九江 -15m / 华阴 / 峨眉山市 358m / 衡山县城 69m
   反算值系统性偏低 30~90m（气压取的是本站气压但含仪器偏差），只用于判断「是不是山脚」，
   不拿它当真实海拔——elev 一律写站址的实际地面高程。 */
const DEFAULTS = {
  黄山风景区: { cn: '101221003', name: '屯溪', elev: 140, why: '黄山市区谷地，汤口以北约 20km' },
  泰山: { cn: '101120801', name: '泰安', elev: 130, why: '泰安城区，红门以南' },
  庐山风景区: { cn: '101240201', name: '九江', elev: 30, why: '九江盆地，威家以北' },
  华山: { cn: '101110511', name: '华阴', elev: 350, why: '华阴城区，玉泉院以北' },
  峨眉山: { cn: '101271414', name: '峨眉山市', elev: 450, why: '峨眉山城区，报国寺以南' },
  /* 衡山：山顶南岳站（1192m 反算，实测可用），山脚借衡山县城站（69m 反算，南岳镇以东约 12km）。
     这一对是 2026-12-12 复核后唯一还能新增的双站组合。 */
  衡山: { cn: '101250402', name: '衡山县城', elev: 100, why: '南岳镇以东约 12km，山脚河谷' },
};

/* 明确没有可用山脚站的山（写在这里是为了下次不要再翻一遍）：
   九华山 —— 最近的站是青阳县城（101221703，海拔约 50m），距九华街 30km 且隔着山，
             算出来的梯度不代表九华山谷；而九华街 600m 本身没有站。
   五台山 —— 101101010 反算 2132m 是台怀一带的山腰站，北台 3061m 无站；
             台怀到北台的高差 900m 已超出山脚档适用范围，硬配会误导梯度。
   神农架 —— 101201201 是松柏镇 834m 城区站，离神农顶 3106m 约 40km，毫无代表性。
   恒山   —— 101051106 返回 1000hPa 海平面气压，无法反算站址，判定不可用。
   泰山/华山/玉龙雪山/天门山/灵山 —— cn 为空，没有山顶站，只能走模型与彩云。 */

/* 站号别名：库里叫「华山景区」、表里叫「华山」，两边都要能命中 */
const ALIAS = {
  华山景区: '华山',
  峨眉山景区: '峨眉山',
  黄山: '黄山风景区',
  庐山: '庐山风景区',
};

function loadAll() {
  let extra = {};
  try { extra = JSON.parse(fs.readFileSync(FILE(), 'utf8')) || {}; } catch (e) { extra = {}; }
  return Object.assign({}, DEFAULTS, extra);
}

/* 名字 → 配置。精确 → 别名 → 前后缀。
 *
 * 这里原来用的是「双向任意包含」，于是「九华山风景区」命中了「华山」（'九华山风景区'.indexOf('华山')===1），
 * 九华山的山脚档一直拿陕西华阴站的 3.2℃ 往下推，报出 4.9℃——海拔差 1300 m 的两档只差 0.3℃。
 * 中文山名里带「九华」「南华」「北华」这种修饰字太常见，任意包含不能用，只认首尾。 */
function get(name) {
  const q = String(name || '').trim();
  if (!q) return null;
  const all = loadAll();
  if (all[q]) return Object.assign({ key: q }, all[q]);
  if (ALIAS[q] && all[ALIAS[q]]) return Object.assign({ key: ALIAS[q] }, all[ALIAS[q]]);
  let best = '', bestLen = 0;
  for (const k of Object.keys(all)) {
    const hit = k.startsWith(q) || k.endsWith(q) || q.startsWith(k) || q.endsWith(k);
    if (hit && k.length > bestLen) { best = k; bestLen = k.length; }
  }
  return best ? Object.assign({ key: best }, all[best]) : null;
}

function list() {
  return Object.keys(loadAll()).map((k) => Object.assign({ key: k }, loadAll()[k]));
}

module.exports = { get, list, DEFAULTS };