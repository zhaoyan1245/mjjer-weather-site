'use strict';
/* 全国行政区划库（省/市/县三级中心点，SQLite：$WX_DATA/geo.db）
   - 由 jobs/geo-import.js 从阿里 DataV 区划数据采集写入，坐标系 GCJ-02（与高德底图一致）
   - 用途：全国图点任意位置 → 反查所在县级行政区，给「看这里天气」提供县名与准确坐标
   - 查询：内存里做一次最近点筛选（3000 行量级，忽略开销），返回时把 GCJ-02 转成 WGS-84 给天气接口 */

const fs = require('fs');
const path = require('path');
const C = require('./core');
const B = require('./bounds');

let rows = null;      /* [{adcode,name,level,province,city,county,lon,lat}]；null=还没加载 */
let loaded = false;   /* 成功读完才置 true：空数组也是有效结果，不能和「没读到」混在一起 */
let lastFail = 0;     /* 上次失败时间戳，失败后退避 30 秒再重试，避免每个请求都开 sqlite */
const FAIL_RETRY = 30000;

/* ---------- GCJ-02 → WGS-84（越过 500 米偏移，跟气象源对齐） ---------- */
const PI = Math.PI;
const AA = 6378245.0;
const EE = 0.00669342162296594323;

function outOfChina(lat, lon) {
  return lon < 72.004 || lon > 137.8347 || lat < 0.8293 || lat > 55.8271;
}
function tLat(x, y) {
  let r = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  r += (20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2 / 3;
  r += (20 * Math.sin(y * PI) + 40 * Math.sin(y / 3 * PI)) * 2 / 3;
  r += (160 * Math.sin(y / 12 * PI) + 320 * Math.sin(y * PI / 30)) * 2 / 3;
  return r;
}
function tLon(x, y) {
  let r = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  r += (20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2 / 3;
  r += (20 * Math.sin(x * PI) + 40 * Math.sin(x / 3 * PI)) * 2 / 3;
  r += (150 * Math.sin(x / 12 * PI) + 300 * Math.sin(x / 30 * PI)) * 2 / 3;
  return r;
}
function gcjToWgs(lat, lon) {
  if (outOfChina(lat, lon)) return { lat, lon };
  let dLat = tLat(lon - 105, lat - 35);
  let dLon = tLon(lon - 105, lat - 35);
  const radLat = lat / 180 * PI;
  let magic = Math.sin(radLat);
  magic = 1 - EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180) / ((AA * (1 - EE)) / (magic * sqrtMagic) * PI);
  dLon = (dLon * 180) / (AA / sqrtMagic * Math.cos(radLat) * PI);
  return { lat: +(lat - dLat).toFixed(4), lon: +(lon - dLon).toFixed(4) };
}

function load() {
  if (loaded) return rows;
  if (Date.now() - lastFail < FAIL_RETRY) return rows || [];
  try {
    const { DatabaseSync } = require('node:sqlite');
    const p = path.join(C.CFG.dataDir, 'geo.db');
    if (!fs.existsSync(p)) { lastFail = Date.now(); return rows || []; }
    const db = new DatabaseSync(p, { readOnly: true });
    /* 三级全拿：nearest 只认县级（省市中心点会把结果拉偏），
       但 IP 定位那边要用市/县级中心点来校正 IP 库的粗略坐标，所以一起加载 */
    rows = db.prepare("SELECT adcode,name,level,province,city,county,lon,lat FROM area WHERE lon IS NOT NULL").all() || [];
    db.close();
    loaded = true;
  } catch (e) {
    if (!rows) rows = [];
    lastFail = Date.now();
  }
  return rows;
}

function dist2(aLat, aLon, bLat, bLon) {
  const dLat = (aLat - bLat) * 111.0;
  const dLon = (aLon - bLon) * 111.0 * Math.cos((aLat + bLat) / 2 * PI / 180);
  return Math.sqrt(dLat * dLat + dLon * dLon);
}

/* 按 GCJ-02 坐标定位县级行政区。
 * 顺序：先做真实边界判定（点在哪个县的多边形里），命中就直接返回；
 * 命中不到（港澳台、境外、化简后留下的窄缝）再退回「最近中心点」兜底。
 * 以前的纯中心点法会把北京北宫（丰台王佐）判成门头沟区，因为门头沟中心点更近。 */
function nearest(lat, lon, maxKm) {
  const hit = B.locate(lat, lon);
  if (hit) {
    const r = byAdcode(hit.adcode);
    if (r) {
      return Object.assign({}, r, {
        distKm: Math.round(dist2(lat, lon, r.lat, r.lon) * 10) / 10,
        by: 'polygon',
      });
    }
  }
  const all = load();
  if (!all.length) return null;
  let best = null;
  let bestD = 1e9;
  for (let i = 0; i < all.length; i++) {
    const r = all[i];
    if (r.level !== 'district') continue;
    const d = dist2(lat, lon, r.lat, r.lon);
    if (d < bestD) { bestD = d; best = r; }
  }
  if (!best) return null;
  if (maxKm && bestD > maxKm) return null;
  const w = gcjToWgs(best.lat, best.lon);
  return {
    adcode: best.adcode,
    name: best.name,
    level: best.level,
    province: best.province || '',
    city: best.city || '',
    county: best.county || best.name,
    gcj: { lat: best.lat, lon: best.lon },
    wgs: w,
    distKm: Math.round(bestD * 10) / 10,
    by: 'center',
  };
}

/* 名称去后缀，方便「南京市」对「南京」、「恩施州」对「恩施」 */
function bare(s) {
  return String(s || '').trim().replace(/(特别行政区|自治州|地区|盟|市|县|区)$/, '');
}

/* 按行政区代码精确取一个（IP 库给的 city_code 就是 adcode） */
function byAdcode(code) {
  const c = String(code || '').trim();
  if (!/^\d{6}$/.test(c)) return null;
  const all = load();
  let hit = all.find((r) => r.adcode === c);
  if (!hit) {
    /* 只给了市级代码：落到它的第一个县级（市辖区优先） */
    const same = all.filter((r) => String(r.adcode).slice(0, 4) === c.slice(0, 4));
    hit = same.find((r) => r.level === 'district' && /市辖区/.test(r.name)) || same.find((r) => r.level === 'district') || same[0];
  }
  if (!hit) return null;
  const w = gcjToWgs(hit.lat, hit.lon);
  return {
    adcode: hit.adcode, name: hit.name, level: hit.level,
    province: hit.province || '', city: hit.city || '', county: hit.county || hit.name,
    gcj: { lat: hit.lat, lon: hit.lon }, wgs: w,
  };
}

/* 按城市名（可带省）找中心点：IP 库只肯说「南京」的时候，用它把坐标钉到市/县中心
 * 给了省却一个都对不上时直接放弃——宁可保留 IP 库原坐标，也不能校到隔壁省的同名市（朝阳、平原这类）
 */
function byCity(city, province) {
  const want = bare(city);
  if (!want || want.length < 2) return null;
  const wantP = bare(province);
  const all = load();
  const near = (r) => !wantP || bare(r.province).indexOf(wantP) >= 0 || wantP.indexOf(bare(r.province)) >= 0;

  const hitCity = all.find((r) => r.level === 'city' && bare(r.name) === want && near(r));
  if (hitCity) return byAdcode(hitCity.adcode);

  /* 县级市/市辖区：名字对得上，且属于同一个省 */
  const hitDist = all.find((r) => r.level === 'district' && bare(r.name) === want && near(r))
               || all.find((r) => r.level === 'district' && bare(r.city) === want && near(r));
  if (hitDist) return byAdcode(hitDist.adcode);

  if (wantP) return null;

  const hitAny = all.find((r) => r.level === 'city' && bare(r.name) === want)
              || all.find((r) => r.level === 'district' && bare(r.name) === want);
  return hitAny ? byAdcode(hitAny.adcode) : null;
}

function count() {
  return load().length;
}

module.exports = { nearest, byAdcode, byCity, count, gcjToWgs, load, dist2 };