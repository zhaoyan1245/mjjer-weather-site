'use strict';
/* 县级边界归属判定（射线法 + 网格索引）
 *
 * 为什么需要：原来用「到区县中心点的直线距离」判断归属，站在北京北宫国家森林公园
 * （丰台区王佐镇）会报成「门头沟区」——因为门头沟中心点比丰台中心点近。中心点法在
 * 城市交界、狭长区县、区县中心偏居一侧的情况下必然出错，这不是精度问题，是方法错。
 *
 * 现在改成真实边界多边形：命中哪个县的多边形就属于谁，命中不到再退回中心点法。
 * 数据是阿里 DataV 的县级边界（GCJ-02），与调用方传入的坐标同为 GCJ-02，不需要转换。
 *
 * 性能：2840 个区县 / 61 万边界点。全量线性扫描一次约 10ms，太慢；
 * 所以按 0.5° 网格建倒排索引，单点查询只测落在同网格里的几个多边形（通常 <10 个）。
 */

const fs = require('fs');
const path = require('path');
const C = require('./core');

const CELL = 0.5;
let D = null;          // adcode -> { name, rings: [[ [x,y], ... ]] }
let INDEX = null;      // "cx,cy" -> [adcode, ...]
let ready = false;
let failed = false;

function key(cx, cy) { return cx + ',' + cy; }

function load() {
  if (ready || failed) return D;
  try {
    const p = path.join(C.CFG.dataDir, 'bounds.json');
    if (!fs.existsSync(p)) { failed = true; return null; }
    D = JSON.parse(fs.readFileSync(p, 'utf8'));
    INDEX = Object.create(null);
    for (const ac of Object.keys(D)) {
      const rings = D[ac].rings || [];
      /* 每个环按 bbox 铺进网格，不做精确裁剪——一个环跨几个格子就登记几次，
         查询时可能多测几个多边形，但绝不会漏 */
      const cells = Object.create(null);
      for (const ring of rings) {
        let minX = 180, maxX = -180, minY = 90, maxY = -90;
        for (const pt of ring) {
          if (pt[0] < minX) minX = pt[0];
          if (pt[0] > maxX) maxX = pt[0];
          if (pt[1] < minY) minY = pt[1];
          if (pt[1] > maxY) maxY = pt[1];
        }
        for (let cx = Math.floor(minX / CELL); cx <= Math.floor(maxX / CELL); cx++) {
          for (let cy = Math.floor(minY / CELL); cy <= Math.floor(maxY / CELL); cy++) {
            cells[key(cx, cy)] = 1;
          }
        }
      }
      for (const k of Object.keys(cells)) {
        if (!INDEX[k]) INDEX[k] = [];
        INDEX[k].push(ac);
      }
    }
    ready = true;
  } catch (e) {
    failed = true;
    D = null;
  }
  return D;
}

/* 射线法：从待测点向右发一条水平射线，数穿过了几条边。
   奇数次 = 在多边形内。顶点正好落在射线上的情况用 (y1>y)!=(y2>y) 的写法规避。 */
function inRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1];
    const xj = ring[j][0], yj = ring[j][1];
    if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) {
      inside = !inside;
    }
  }
  return inside;
}

/* 落在哪个区县。入参与边界数据同为 GCJ-02。
   返回 {adcode, name} 或 null（港澳台、境外、边界缝隙）。 */
function locate(lat, lon) {
  load();
  if (!D || !INDEX) return null;
  const cx = Math.floor(lon / CELL);
  const cy = Math.floor(lat / CELL);
  /* 点在格子边界上时要多看一圈，否则贴边的点会漏 */
  const cand = [];
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      const list = INDEX[key(cx + dx, cy + dy)];
      if (list) for (const ac of list) if (cand.indexOf(ac) < 0) cand.push(ac);
    }
  }
  for (const ac of cand) {
    for (const ring of (D[ac].rings || [])) {
      if (inRing(lon, lat, ring)) return { adcode: ac, name: D[ac].name };
    }
  }
  return null;
}

function size() {
  load();
  return D ? Object.keys(D).length : 0;
}

module.exports = { locate, size, load };