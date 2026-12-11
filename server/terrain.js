'use strict';
/* 地形分型：决定一个景区该用哪套指标打分
 *
 * 起因：同一个打分公式套在所有景区上，「北京鹫峰国家森林公园」这种 460 m 的低山
 * 和黄山 1860 m 用的是同一张权重表，结果平原公园也被按「哪天上山最值」来排，
 * 云海恒 0、雾凇恒 0，还顶着「山顶气温」的标签——指标本身不适用，不是数据不准。
 *
 * 分类只用两个可量测的量：
 *   elev   代表海拔（景区或主峰）
 *   relief 相对高差 = 代表海拔 - 山脚/谷地海拔
 *
 * mountain  高差 ≥ 600 m，或海拔 ≥ 1200 m
 *           垂直气候带成立：云在脚下、山顶结凇、雨雪分界随高度走
 * hill      高差 200~600 m，或海拔 300~1200 m
 *           有视野、有风口，但够不到云底，云海不成立；雾凇偶发
 * plain     其余（城市公园、湿地、湖滨、古镇、海拔 < 300 且高差 < 200）
 *           看的不是山，是「这天出门舒不舒服」：降水、日照、风、温度、雾
 *
 * 三套模型共用同一批日级指标，只有权重、启用项和措辞不同，
 * 所以分数仍然横向可比，只是每类只拿自己有解释力的那几项算。
 */

const MOUNTAIN = {
  key: 'mountain',
  label: '山川',
  /* 上山看的是「能不能看到东西」+「安不安全」，景观项权重最大 */
  words: {
    day: '哪天上山最值',
    temp: '山顶气温',
    score: '上山指数',
    hint: '综合打分，冬季加看降雪与雾凇',
  },
  feats: { cloudsea: true, rime: true, sunrise: true, snow: true, fog: false, sunny: true },
  /* cs/sun 走气候带表，其余固定 */
  w: { rain: 0.34, cs: 'climate', sun: 'climate', ws: 0.14, ts: 0.10 },
  lapse: true,
  /* 这些词只在这类里出现 */
  advice: ['羽绒服', '抓绒', '防滑鞋', '冰爪', '头灯'],
};

const HILL = {
  key: 'hill',
  label: '丘陵',
  words: {
    day: '哪天去最合适',
    temp: '山顶气温',
    score: '出行指数',
    hint: '综合打分，看视野、风和降雨',
  },
  /* 没有云海层，省下的权重分给晴天与降水 */
  feats: { cloudsea: false, rime: true, sunrise: true, snow: true, fog: false, sunny: true },
  w: { rain: 0.46, sun: 0.28, ws: 0.16, ts: 0.10 },
  /* 丘陵看的是白天有没有太阳，不是清晨能不能看见日出 */
  sunKey: 'sunny',
  lapse: true,
  advice: ['外套', '防滑鞋'],
};

/* 湖泊：主体是一整片水面，风向和雾气的作用被放大了
 *
 * 和山地的根本差别：没有「山顶」这回事，湖面就是唯一的高度；
 * 和普通平原的差别：平原看的是「出门舒不舒服」，
 * 湖泊看的是「水面能不能成镜、会不会起雾、船出不出得去」。
 *
 * 云海永远不成立（云在海子上空铺开不是云海层），雾凇也不成立（没有树）。
 * lapse 仍为 true：湖面海拔是确定的，青海湖 3306 m 的湖面就该按 3306 m 订正，
 * 只是订正到「湖面」而不是「山顶」。
 */
const LAKE = {
  key: 'lake',
  label: '湖泊',
  words: {
    day: '哪天去湖边最好',
    temp: '湖面气温',
    score: '湖景指数',
    hint: '综合打分，看风浪、湖雾、倒影与日照',
  },
  feats: { cloudsea: false, rime: false, sunrise: true, snow: true, fog: true, sunny: true, mirror: true },
  /* 风权重从平原的 0.14 提到 0.20：湖面无遮挡，3 级风就把倒影吹碎，
     5 级风游船就得停；镜面单独占 0.16，这是湖泊唯一独有的指标 */
  w: { rain: 0.26, sun: 0.24, ws: 0.20, ts: 0.14, mirror: 0.16 },
  lapse: true,
  advice: ['防风外套', '帽绳', '防晒'],
};

const PLAIN = {
  key: 'plain',
  label: '平原',
  words: {
    day: '哪天去最舒服',
    temp: '气温',
    score: '舒适指数',
    hint: '综合打分，看降雨、日照、风和雾',
  },
  /* 平原没有「山顶」这回事：不订正海拔、不算云海、不算雾凇，改看雾。
     雪仍然保留——下不下雪跟海拔没关系，只是平原的「看雪」不是上山看雪 */
  feats: { cloudsea: false, rime: false, sunrise: false, snow: true, fog: true, sunny: true },
  w: { rain: 0.44, sun: 0.30, ws: 0.14, ts: 0.12 },
  sunKey: 'sunny',
  lapse: false,
  advice: ['薄外套'],
};

const ALL = { lake: LAKE, mountain: MOUNTAIN, hill: HILL, plain: PLAIN };

const W = require('./water');

/* 分类。水体优先于海拔——青海湖 3306 m 是湖，不是山。
   但室内馆、温泉、海岛这类主体不是露天景观的，连海拔都不该参与分型，
   先强制回平原（城市景点），再谈海拔。 */
function classify(ctx) {
  if (W.forcedPlainCtx(ctx)) return 'plain';
  if (W.isWaterCtx(ctx)) return 'lake';
  const elev = Number(ctx && ctx.elev) || 0;
  let base = Number(ctx && ctx.baseElev) || 0;
  const fe = ctx && ctx.foot && Number(ctx.foot.elev);
  if (fe > 0 && fe < elev) base = fe;
  const relief = elev > 0 && base > 0 && base < elev ? elev - base : 0;

  if (relief >= 600 || elev >= 1200) return 'mountain';
  if (relief >= 200 || elev >= 300) return 'hill';
  return 'plain';
}

function modelOf(key) {
  return ALL[key] || PLAIN;
}

/* 一个景区从「坐标 + 海拔」变成分型结果，顺手给出人话 */
function describe(ctx) {
  const key = classify(ctx);
  const m = modelOf(key);
  const elev = Number(ctx && ctx.elev) || 0;
  /* 山脚海拔优先取景区自带的 foot（如黄山汤口 400 m）。
     不少景区表里 baseElev 直接等于 elev，那种「高差 0」是假的，
     拿它判分会把所有山都判成平原，所以这里再兜一层 foot。 */
  let base = Number(ctx && ctx.baseElev) || 0;
  const fe = ctx && ctx.foot && Number(ctx.foot.elev);
  if (fe > 0 && fe < elev) base = fe;
  const relief = elev > 0 && base > 0 && base < elev ? elev - base : 0;
  return { key, label: m.label, elev, base, relief };
}

module.exports = { classify, modelOf, describe, MODELS: ALL };