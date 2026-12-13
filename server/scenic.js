'use strict';
/* 景区模式：景区库 / 太阳时刻 / 景观概率 / 观景结论 */

const C = require('./core');
const { ckOf } = require('./ck');
const EF = require('./elev-foot');
const SD = require('./scenicdb');
const P = require('./providers');
const W = require('./weather');
const ST = require('./scenic-temp');
const FS = require('./foot-station');
const T = require('./terrain');
const LK = require('./lake');
const LS = require('./lake-src');
const WT = require('./water');
const { CFG, rd, num, int, md5, ymd } = C;

/* 与 weather.js 保持一致的订正参数（剖面与实况换算必须用同一套）。
   ELEV_CLAMP 从 scenic-temp 取，避免这里和 weather.js 各写一份、某一处漏了没人发现。 */
const LAPSE = 0.0065;
const ELEV_CLAMP = ST.ELEV_CLAMP;

const BASE_TABLE = {
  /* 上饶灵山：赣东北的花岗岩峰林，和黄山、三清山同类，但知名度低、人少。
     主峰天梯峰 1496.4m，坐标取 peakwiki 的 28.5786 / 117.7914；
     没有华风与和风的景区编码，实况走 Open-Meteo 兜底。 */
  '灵山': {
    adm: '江西 上饶市', elev: 1496, hf: '', cn: '', foot: null, spots: [
      { name: '天梯峰', lat: 28.5786, lon: 117.7914, elev: 1496, note: '灵山最高峰，冬季雾凇与云海' },
    ],
  },
  '黄山风景区': {
    adm: '安徽 黄山市', elev: 1860, hf: '2598781', cn: '101221008', foot: { name: '汤口', elev: 400 }, spots: [
      { name: '光明顶', lat: 30.135, lon: 118.163, elev: 1860, note: '黄山第二高峰，看日出首选' },
      { name: '莲花峰', lat: 30.130, lon: 118.164, elev: 1864, note: '黄山最高峰，冬季常封闭' },
      { name: '始信峰', lat: 30.146, lon: 118.178, elev: 1683, note: '看松看云海，坡度缓' },
      { name: '西海大峡谷', lat: 30.140, lon: 118.150, elev: 1600, note: '谷底云雾重，注意湿滑' },
      { name: '玉屏楼', lat: 30.126, lon: 118.160, elev: 1600, note: '迎客松所在，索道直达' },
      { name: '狮子峰', lat: 30.145, lon: 118.168, elev: 1690, note: '清凉台看日出' },
    ],
  },
  '庐山风景区': {
    adm: '江西 九江市', elev: 1167, hf: '3591935', cn: '101240203', foot: { name: '山脚·威家', elev: 300 }, spots: [
      { name: '含鄱口', lat: 29.558, lon: 115.985, elev: 1211, note: '看日出与鄱阳湖云海' },
      { name: '五老峰', lat: 29.556, lon: 116.000, elev: 1436, note: '视野最开阔，风大' },
      { name: '三叠泉', lat: 29.553, lon: 116.010, elev: 800, note: '谷底湿滑，冬季结冰' },
      { name: '牯岭镇', lat: 29.567, lon: 115.977, elev: 1167, note: '住宿集中区，参考体感' },
    ],
  },
  '峨眉山': {
    adm: '四川 乐山市', elev: 3079, hf: '', cn: '101271409', foot: { name: '报国寺', elev: 550 }, spots: [
      { name: '金顶', lat: 29.520, lon: 103.333, elev: 3079, note: '日出、云海、佛光' },
      { name: '万年寺', lat: 29.573, lon: 103.382, elev: 1020, note: '半山，温度高 8℃ 左右' },
      { name: '清音阁', lat: 29.560, lon: 103.390, elev: 710, note: '山脚溪谷' },
    ],
  },
  '泰山': {
    adm: '山东 泰安市', elev: 1545, hf: '', cn: '', foot: { name: '红门', elev: 250 }, spots: [
      { name: '玉皇顶', lat: 36.256, lon: 117.101, elev: 1545, note: '看日出经典位置' },
      { name: '南天门', lat: 36.252, lon: 117.104, elev: 1460, note: '十八盘顶端' },
      { name: '中天门', lat: 36.240, lon: 117.110, elev: 847, note: '半山换乘点' },
    ],
  },
  '华山': {
    adm: '陕西 渭南市', elev: 2096, hf: '', cn: '', foot: { name: '玉泉院', elev: 400 }, spots: [
      { name: '东峰', lat: 34.484, lon: 110.087, elev: 2096, note: '朝阳峰，看日出' },
      { name: '南峰', lat: 34.481, lon: 110.083, elev: 2155, note: '华山之巅' },
      { name: '西峰', lat: 34.480, lon: 110.078, elev: 2087, note: '夕阳最佳' },
    ],
  },
  '玉龙雪山': {
    adm: '云南 丽江市', elev: 4506, hf: '', cn: '', spots: [
      { name: '冰川公园', lat: 27.100, lon: 100.180, elev: 4506, note: '索道终点，高反注意' },
      { name: '甘海子', lat: 27.110, lon: 100.220, elev: 3100, note: '山脚草甸' },
    ],
  },
  '天门山': {
    adm: '湖南 张家界市', elev: 1518, hf: '', cn: '', foot: { name: '索道下站', elev: 200 }, spots: [
      { name: '天门洞', lat: 29.050, lon: 110.475, elev: 1300, note: '999 级天梯' },
      { name: '鬼谷栈道', lat: 29.052, lon: 110.478, elev: 1400, note: '玻璃栈道' },
    ],
  },
};

/* 额外景区（子景点）放在 server/scenic-spots.json，方便扩展：
 * scripts/fetch-spots.js 从 OSM(Nominatim) 抓景点坐标 + SRTM 海拔写进 JSON，这里合并进内置表。
 * 华风 12 个接口里只有「城市/经纬度定位」，没有景点层级，所以子景点只能自己攒。 */
let EXTRA_TABLE = {};
try { EXTRA_TABLE = require('./scenic-spots.json'); } catch (e) { EXTRA_TABLE = {}; }
const TABLE = Object.assign({}, BASE_TABLE, EXTRA_TABLE);
const scenicTable = () => TABLE;

/* 景区名 → 中国天气网城市代码（内置映射优先，未收录的交给在线搜索兜底） */
/* 山脚入口统一成数组：一座山可能有好几个低海拔入口（三清山金沙/外双溪/港首），
   只给一个「山脚」会把另外两个入口的人挡在外面。
   老数据只有 foot 单值，这里转成一条，调用方不用分两套逻辑。 */
function feetOf(info) {
  if (!info) return null;
  if (Array.isArray(info.feet) && info.feet.length) {
    const ok = info.feet.filter((f) => f && Number(f.elev) > 0);
    if (ok.length) return ok;
  }
  if (info.foot && Number(info.foot.elev) > 0) return [info.foot];
  return null;
}

/* 景区 → 山脚（最低的那个入口），供取「山脚站」与旧接口兼容 */
function scenicFoot(name) {
  const ctx = scenicCtx(name);
  if (!ctx) return null;
  const f = ctx.feet && ctx.feet.length
    ? ctx.feet.reduce((a, b) => (Number(a.elev) <= Number(b.elev) ? a : b))
    : (ctx.foot || null);
  return f ? { name: f.name, elev: Number(f.elev) } : null;
}

function scenicCn(name) {
  const ctx = scenicCtx(name);
  if (ctx && ctx.cn) return ctx.cn;
  return '';
}



/* 地形类别：先看名字里的地貌词，再看海拔兜底。
   用于前端给标题配一个合适的图标，不参与任何计算 */
function kindOf(name, elev) {
  const n = String(name || '');
  if (/冰川|雪山|雪峰/.test(n)) return 'peak';
  if (/峰|顶|巅|尖|岭|岳/.test(n)) return 'peak';
  if (/坳|垭|口$|关$/.test(n)) return 'ridge';
  if (/峡谷|大峡谷|谷$|涧|溪/.test(n)) return 'valley';
  /* 水体图标与天气模型共用同一套判定（water.js），
     不在这里另写一份正则，否则「老虎滩被画成水波」这种事会再出现一次 */
  if (WT.isWater(n)) return 'water';
  if (/泉|瀑/.test(n)) return 'water';
  if (/洞|岩|窟|崖/.test(n)) return 'cave';
  const e = Number(elev) || 0;
  if (/镇|村|街|城|寺|庙|宫|楼|阁|台|园|馆|站/.test(n)) return e >= 2500 ? 'ridge' : 'site';
  if (e >= 1200) return 'peak';
  if (e >= 300) return 'ridge';
  return 'plain';
}

/* ---------- 景点取数性质标记 ----------
 * 前端要在每个山峰按钮上标出「这个数字是怎么来的」，否则实测和推算看起来一模一样。
 * 判据与 scenic-temp.js 的采信条件保持同一套，避免两边说法打架：
 *   peak —— 站点海拔就在这个峰的高度带（±250m），可以当作该峰的直接实测；
 *   base —— 站点在山上但明显低于峰顶（山腰站，如九华街 567m），需按海拔推上去；
 *   est  —— 没有可用站点，纯按海拔推算。
 */
const CN_FALLBACK_ELEV = {
  '101221008': 1799, '101240203': 1099, '101271409': 3001, '101221704': 567,
  '101120803': 10, '101251101': 102
};
const PEAK_BAND = 250;

function cnElevOf(cn) {
  if (!cn) return null;
  try {
    const s = C.stateRead();
    for (const it of ((s.cnProbe && s.cnProbe.items) || [])) {
      if (String(it.cn) === String(cn) && it.stElev != null && isFinite(it.stElev)) return Number(it.stElev);
    }
  } catch (e) { /* state 读不到就用兜底表 */ }
  const f = CN_FALLBACK_ELEV[String(cn)];
  return f != null ? f : null;
}

/* 后台「扫描→采纳」写入的站号覆盖层：不改代码、可随时清空回滚 */
function cnOverride(name) {
  try {
    const s = C.stateRead();
    const o = (s.scenicCnOverride || {})[name];
    if (o) return String(o);
  } catch (e) { /* state 读不到就走表里的值 */ }
  return '';
}

function decorateSpots(info, cnIn) {
  const cn = cnIn != null ? cnIn : ((info && info.cn) || '');
  const ce = cnElevOf(cn);
  return ((info && info.spots) || []).map((sp) => {
    let src = 'est';
    const e = Number(sp.elev) || 0;
    if (cn && ce != null) {
      if (Math.abs(e - ce) <= PEAK_BAND) src = 'peak';
      /* 站比目标高也算可用：山谷景点（如三叠泉 800m）就是要从山上的站往下推 */
      else if (ce > 300 && ce <= e + 500 && ce >= e - 900) src = 'base';
    }
    return Object.assign({}, sp, { src, cnProto: cn, cnElev: ce });
  });
}

/* 名字 → 景区上下文（也接受子景点名） */
function scenicCtx(name, opt) {
  name = String(name || '').trim();
  if (!name) return null;
  /* opt: { lat, lon, elev, hint }——子景点重名时用来裁决归属（见下面「子景点」段） */
  const o = opt || {};
  /* 名字匹配必须「最长优先」：原来按对象顺序第一个命中就返回，
     「九华山风景区」会先撞上「华山」，整页数据都变成华山的。
     只要两边有包含关系就算候选，最后取名字最长的那一个。 */
  /* 匹配优先级：精确 → 前缀（「九华山」→「九华山风景区」）→ 输入包含键名（「九华山风景区」→「华山」不算，
     要取最长的「九华山风景区」）→ 最后才是键名包含输入（兜底取最短，避免被长名吃掉）。 */
  let hit = TABLE[name] ? name : '';
  if (!hit) {
    for (const k of Object.keys(TABLE)) {
      if (k.startsWith(name) && k.length > hit.length) hit = k;
    }
  }
  if (!hit) {
    let inc = '';
    for (const k of Object.keys(TABLE)) {
      if (name.includes(k) && k.length > inc.length) inc = k;
    }
    /* 这里的兜底是「输入里包含某个精修景区名」，方向很危险：
         华山景区 → 包含 华山   ✓ 应该命中精修（精修海拔 2096m，比库里的山门 348m 准）
         西泰山   → 包含 泰山   ✗ 河南汝阳的独立 4A，套上山东泰山的海拔和站点就全错了
       区分标准是「多出来的字在哪一头」：精修名是前缀（华山+景区）说明是同一座山的
       不同写法，继续命中精修；精修名出现在中间或末尾（西+泰山）说明是另一个地方，
       此时只要全国 A 级库里有完全同名的条目，就以库里的独立坐标为准。 */
    if (inc && !name.startsWith(inc)) {
      const row = (() => { try { return SD.get(name); } catch (e) { return null; } })();
      if (row && row.coordOk && isFinite(row.lat) && isFinite(row.lon) && row.lat && row.lon) {
        return {
          scenic: row.name,
          adm: [row.province, row.city, row.county].filter(Boolean).join(' '),
          hf: row.hf_key || '', spot: '',
          lat: row.lat, lon: row.lon,
          elev: row.elev || 0, baseElev: row.elev || 0, summit: row.elev || 0, spots: [], cn: '',
          /* 库里补了 foot_elev 之后要被真正用上，否则扫出来的山脚数据只是躺着 */
          foot: (Number(row.foot_elev) > 0 ? { name: row.foot_name || '山脚', elev: Number(row.foot_elev) } : null),
          feet: feetOf({ feet: row.foot_elev > 0 ? [{ name: row.foot_name || '山脚', elev: Number(row.foot_elev), src: row.foot_src || '' }] : null }),
          /* 这条山脚是人工核定的（山门/索道下站）还是 DEM 推算的：
             推算值误差 ±100~300m，界面必须如实标「估」，不能冒充山门实测 */
          footEst: Number(row.foot_elev) > 0 ? String(row.foot_src || '') !== 'manual' : false,
        };
      }
      /* 库里也没有同名条目（少华山、东岳泰山 这类）：不能硬套精修景区的海拔。
         少华山是陕西华州的另一座山，借了华山的 2096m 就会把 4A 显示成 5A、
         温度也按华山算。宁可本次不认景区，交给坐标走通用推算。 */
      inc = '';
    }
    hit = inc;
  }
  if (!hit) {
    let suf = '';
    for (const k of Object.keys(TABLE)) {
      if (k.includes(name) && (!suf || k.length < suf.length)) suf = k;
    }
    hit = suf;
  }
  if (hit) {
    const info = TABLE[hit];
    /* 景区级：不给具体景点，坐标取各景点中心，海拔用景区代表海拔。
       景区页要展示的是华风的整体景区预报，而不是某个峰顶的换算值 */
    const n = info.spots.length || 1;
    const lat = info.spots.reduce((s, x) => s + x.lat, 0) / n;
    const lon = info.spots.reduce((s, x) => s + x.lon, 0) / n;
    return {
      scenic: hit, adm: info.adm, hf: info.hf, spot: '',
      lat: rd(lat, 4), lon: rd(lon, 4), elev: info.elev, baseElev: info.elev, summit: info.elev, spots: decorateSpots(info, cnOverride(hit) || info.cn || ''), cn: cnOverride(hit) || info.cn || '',
      foot: info.foot || null,
      feet: feetOf(info),
    };
  }
  /* ---------- 子景点名 ----------
   * 这里原来是「最长优先」：`sp.name.length` 大的赢。于是
   *   峨眉山「金顶」点进去 → 被梵净山「红云金顶」抢走（名字更长反而赢），
   *   长白山「天池」→ 被同景区的「小天池」抢走。
   * 重名生态也比想象复杂：TABLE 里有 3 个「金顶」（峨眉山 / 武当山 / 武功山）、2 个「南天门」。
   * 光比长度不可能对，改成打分，按可信度依次是：
   *   父景区命中（前端请求带 scenic=父景区名） > 坐标距离 > 精确同名 > 名字长度差 > 海拔接近。 */
  const cands = [];
  for (const [scenic, info] of Object.entries(TABLE)) {
    for (const sp of info.spots) {
      const exact = sp.name === name;
      const loose = !exact && (sp.name.includes(name) || name.includes(sp.name));
      if (!exact && !loose) continue;
      cands.push({ scenic, info, sp, exact, d: Math.abs(sp.name.length - name.length) });
    }
  }
  let best = null;
  if (cands.length) {
    const hint = String(o.hint || '');
    const km = (c) => {
      const la = Number(o.lat); const lo = Number(o.lon);
      const sla = Number(c.sp.lat); const slo = Number(c.sp.lon);
      if (!isFinite(la) || !isFinite(lo) || !isFinite(sla) || !isFinite(slo) || !la || !lo) return null;
      const dy = (la - sla) * 111;
      const dx = (lo - slo) * 111 * Math.cos(la * Math.PI / 180);
      return Math.sqrt(dx * dx + dy * dy);
    };
    for (const c of cands) {
      let sc = c.exact ? 0 : 5 + c.d;
      if (hint && (c.scenic === hint || c.scenic.indexOf(hint) >= 0 || hint.indexOf(c.scenic) >= 0)) sc -= 50;
      const k = km(c);
      if (k != null) sc += k / 50;                 /* 50 km 记 1 分 */
      if (Number(o.elev) > 0 && Number(c.sp.elev) > 0) {
        sc += Math.abs(Number(c.sp.elev) - Number(o.elev)) / 500;
      }
      if (!best || sc < best._s) best = Object.assign({ _s: sc }, c);
    }
  }
  if (best) {
    const { scenic, info, sp } = best;
    return {
      scenic, adm: info.adm, hf: info.hf, spot: sp.name,
      /* 站在子景点（西海大峡谷 1600m）时，ctx.elev 是「这个点有多高」，
         景区代表海拔必须单独带一份：直接拿 ctx.elev 当山顶，
         三档会变成 1600/1000/400，真正的 1860 反倒成了「自定义」 */
      lat: sp.lat, lon: sp.lon, elev: sp.elev, baseElev: info.elev, summit: info.elev, spots: decorateSpots(info, cnOverride(scenic) || info.cn || ''), cn: cnOverride(scenic) || info.cn || '',
      foot: info.foot || null,
      feet: feetOf(info),
    };
  }
  /* 最后一层：全国 A 级景区库（2570 条，1973 条带代表海拔）。
     和风 POI 搜出来的「XX国家森林公园」「XX风景区」大多不在手写表里，
     点进去只有经纬度和 0 m，温度按谷地网格值直接当成山顶——低山差 2℃，
     千米山差 6℃ 以上。库里查得到就用库里的海拔与山脚点位顶上。 */
  const row = SD.get(name) || SD.find(name, 3).find((r) => r.name === name || r.name.includes(name) || name.includes(r.name));
  /* 坐标护栏：库里的经纬度要落在它自己声称的省份框里。
     全国库是外部抓来的，实测 60 条飘到境外（北宫国家森林公园落在日本本州），
     拿这种坐标取天气就是「北京景区报日本气温」。修不回来宁可不出图，也不报假数据。 */
  if (row && row.coordOk === 0) {
    console.warn('[scenic] 坐标越界，拒绝出图:', row.name, row.province, row.lon, row.lat);
    return null;
  }
  if (row) {
    const el = num(row.elev) > 0 ? num(row.elev) : 0;
    const ft = num(row.foot_elev) > 0 ? num(row.foot_elev) : el;
    return {
      scenic: row.name,
      adm: [row.province, row.city].filter(Boolean).join(' '),
      hf: row.hf_key || '', spot: '',
      lat: num(row.lat), lon: num(row.lon),
      elev: el, baseElev: ft, summit: el, spots: [], cn: '',
      foot: row.foot_name ? { name: row.foot_name, elev: ft } : null,
      feet: feetOf({ feet: row.foot_name ? [{ name: row.foot_name, elev: ft, src: row.foot_src || '' }] : null }),
      footEst: Number(row.foot_elev) > 0 ? String(row.foot_src || '') !== 'manual' : false,
    };
  }
  return null;
}

/* ---------- 太阳时刻：NOAA 简化式，逐分钟找阈值穿越 ---------- */
function sun(lat, lon, day, elev = 0) {
  lat = num(lat); lon = num(lon); elev = Math.max(0, num(elev));
  const t0 = Date.parse(day + 'T00:00:00Z');
  if (!isFinite(t0)) return null;
  const base = Math.floor(t0 / 1000) - 8 * 3600;
  const dip = (1.76 * Math.sqrt(elev)) / 60;
  const riseA = -0.833 - dip;
  const rad = Math.PI / 180;

  const alt = (m) => {
    const ts = base + m * 60;
    const d = new Date(ts * 1000);
    const start = Date.UTC(d.getUTCFullYear(), 0, 1);
    const N = Math.floor((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - start) / 86400000) + 1;
    const hUTC = d.getUTCHours() + d.getUTCMinutes() / 60;
    const g = ((2 * Math.PI) / 365) * (N - 1 + (hUTC - 12) / 24);
    const eq = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g)
      - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
    const decl = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g)
      + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
    const tst = hUTC * 60 + eq + 4 * lon;
    const ha = ((tst / 4 - 180) * Math.PI) / 180;
    const cosz = Math.sin(lat * rad) * Math.sin(decl) + Math.cos(lat * rad) * Math.cos(decl) * Math.cos(ha);
    return Math.asin(Math.max(-1, Math.min(1, cosz))) / rad;
  };

  const ths = { e: riseA, g: 6.0, b: -4.0, c: -6.0 };
  const ev = {};
  let prev = alt(0), maxA = -90, maxM = 0;
  for (let m = 1; m <= 1439; m++) {
    const a = alt(m);
    if (a > maxA) { maxA = a; maxM = m; }
    for (const k of Object.keys(ths)) {
      const th = ths[k];
      if (prev < th && a >= th && ev['u' + k] === undefined) ev['u' + k] = base + m * 60;
      if (prev > th && a <= th) ev['d' + k] = base + m * 60;
    }
    prev = a;
  }
  const f = (k) => (ev[k] === undefined ? '' : C.hm(ev[k] * 1000));
  const dayLen = (ev.ue !== undefined && ev.de !== undefined) ? Math.max(0, ev.de - ev.ue) : 0;

  return {
    rise: f('ue'), set: f('de'), dawn: f('uc'), dusk: f('dc'),
    gRise: [f('ue'), f('ug')],
    gSet: [f('dg'), f('de')],
    bRise: [f('uc'), f('ub')],
    bSet: [f('db'), f('dc')],
    noon: maxA > -90 ? C.hm((base + maxM * 60) * 1000) : '',
    maxAlt: rd(maxA, 1),
    dayLen,
    dayLenText: `${Math.floor(dayLen / 3600)} 小时 ${Math.floor((dayLen % 3600) / 60)} 分`,
    dip: rd(dip, 2),
  };
}

/* ---------- 景观概率 ---------- */
function landscapeLevel(v) {
  if (v >= 80) return '极佳';
  if (v >= 65) return '不错';
  if (v >= 50) return '一般';
  if (v >= 35) return '较差';
  return '不宜';
}

function landscape(hrs, sunObj, elev, nowT, model) {
  if (!hrs || !hrs.length) return [];
  elev = num(elev);

  /* 湖泊走自己的一套：不算云海，改算镜面、湖雾、晚霞。
     分派放最前面，下面的山地/平原公式一行都不用改。 */
  if (model && model.key === 'lake') return LK.landscape(hrs, sunObj, elev);

  const at = (hhmm) => {
    let best = hrs[0], bd = 99;
    const p = String(hhmm || '').split(':');
    if (p.length < 2) return best;
    const target = int(p[0]) * 60 + int(p[1]);
    for (const h of hrs) {
      const d = Math.abs(h.hour * 60 - target);
      if (d < bd) { bd = d; best = h; }
    }
    return best;
  };

  /* 1) 日出可见 */
  const hr = at(sunObj.rise);
  let sunView = 100 - hr.cloud * 0.85 - hr.pop * 0.35 - (hr.hum >= 95 ? 15 : 0);
  if (/雾|霾/u.test(hr.text)) sunView -= 25;
  sunView = Math.max(5, Math.min(96, rd(sunView)));

  /* 2) 云海 */
  let cloudSea = 0;
  if (elev >= 800) {
    let wet = 0, calm = 0, rain6 = 0, c = 0;
    for (const h of hrs.slice(0, 12)) {
      wet += h.hum >= 88 ? 1 : h.hum >= 80 ? 0.5 : 0;
      calm += h.wind >= 1 && h.wind <= 4 ? 1 : 0;
      rain6 += h.prec;
      c++;
    }
    const wetR = c ? wet / c : 0, calmR = c ? calm / c : 0;
    cloudSea = 10 + wetR * 45 + (rain6 > 0.2 ? 18 : 0) + calmR * 15;
    if (hr.cloud > 92) cloudSea -= 20;
    cloudSea = Math.max(5, Math.min(88, rd(cloudSea)));
  }

  /* 3) 雨雪分界 */
  let snow = 0, rain = 0, rime = 0, snowT = null;
  for (const h of hrs) {
    if (h.pop <= 0) continue;
    const share = h.temp <= 0 ? 1 : h.temp >= 2 ? 0 : (2 - h.temp) / 2;
    const s = h.pop * share, r = h.pop * (1 - share);
    if (s > snow) { snow = s; snowT = h; }
    if (r > rain) rain = r;
    if (h.temp <= -1 && h.hum >= 88) rime = Math.max(rime, h.pop * 0.9);
  }

  /* 4) 星空 */
  let clear = 0, cnt = 0;
  for (const h of hrs) {
    if (h.hour >= 19 || h.hour <= 6) { clear += 100 - h.cloud; cnt++; }
  }
  const star = cnt ? rd(clear / cnt) : 0;

  const list = [];
  list.push({ key: 'sunrise', label: '日出可见', p: sunView, note: `${hr.text}，云量 ${rd(hr.cloud)}%` });
  if (elev >= 800) {
    list.push({ key: 'cloudsea', label: '云海', p: cloudSea, note: elev >= 1500 ? '高海拔 + 低层湿气' : '山地云海条件一般' });
  }
  list.push({ key: 'snow', label: '降雪', p: rd(snow), note: snowT ? `约 ${snowT.time}，${rd(snowT.temp)}℃` : '未来 24 小时无明显降水' });
  list.push({ key: 'rain', label: '降雨', p: rd(rain), note: '按 24 小时逐时降水概率折算' });
  list.push({ key: 'rime', label: '雾凇', p: rd(rime), note: rime > 0 ? '低温 + 高湿，树上易结凇' : '温度湿度不够' });
  list.push({ key: 'star', label: '星空', p: star, note: `夜间平均云量 ${rd(100 - star)}%` });

  const idx = 0.34 * sunView + (elev >= 800 ? 0.28 * cloudSea : 0) + 0.12 * snow + 0.12 * star + 0.14 * (100 - rain);
  const w = 0.34 + (elev >= 800 ? 0.28 : 0) + 0.12 + 0.12 + 0.14;
  const score = Math.max(0, Math.min(100, rd(idx / w)));
  return { items: list, score, level: landscapeLevel(score) };
}

/* ---------- 观景结论 ---------- */
/* 山地/丘陵/平原的提示词。湖泊不用这一套——那边有自己的 aiSpec（lake.js），
   因为这里写死了「登山观景顾问」「值得上山」，套到湖上会说出「山上别用伞」。 */
function terrainSpec(ctx, sunObj, land, now) {
  const p = {};
  for (const it of land.items) p[it.key] = it.p;

  const sys = '你是登山观景顾问，说话像带队多年的向导。用两句话回答：'
    + '第一句直接给结论——综合观景分 65 以上说“值得上山”，50~64 说“可以碰碰运气”，50 以下说“不太建议上顶”；'
    + '第二句挑一个最突出的景观（概率最高的那一项）说它的情况，再补一句安全提醒（路滑、风大、保暖、带伞之类）。'
    + '不超过 80 个汉字，口语，不用术语（禁止：概率模型、置信度、数据源、融合、校准、指数）。'
    + '数字只能引用给你的数值。降水只能说“降水概率/下雨概率”，不要说“能看到降雨”。'
    + '概率高于 55% 的项目不要用“难见/看不到/无缘”描述；低于 30% 的项目不要正面推荐。'
    + '只输出两句话，不要 JSON，不要分点。';
  const usr = `综合观景分 ${land.score}（${land.level}）。${ctx.scenic} · ${ctx.spot}（海拔 ${ctx.elev} 米）当前 ${now.temp}℃，`
    + `${now.text}。今天日出 ${sunObj.rise}、日落 ${sunObj.set}，傍晚金色时刻 ${sunObj.gSet[0]}–${sunObj.gSet[1]}。`
    + `日出可见 ${p.sunrise}%` + (p.cloudsea !== undefined ? `，云海 ${p.cloudsea}%` : '')
    + `，降雪 ${p.snow}%，降雨 ${p.rain}%，雾凇 ${p.rime}%，星空 ${p.star}%。`;

  return {
    sys,
    usr,
    forbid: null,
    fallback() {
      const verdict = land.score >= 65 ? '值得上山看看' : land.score >= 50 ? '可以碰碰运气' : '不太建议上顶';
      const parts = [];
      if (p.cloudsea !== undefined && p.cloudsea >= p.sunrise) parts.push(`云海约 ${p.cloudsea}%`);
      else parts.push(`日出可见约 ${p.sunrise}%`);
      parts.push(`降水概率 ${p.rain}%`);
      return `综合 ${land.score} 分，${verdict}。日出 ${sunObj.rise}、日落 ${sunObj.set}，${parts.join('、')}。`
        + (now.temp <= 3 ? '山顶温度低，注意保暖防风。' : '山上风大、台阶湿滑，注意脚下。');
    },
  };
}

async function scenicAi(ctx, sunObj, land, now, cacheKey, model, extra) {
  const isLake = !!(model && model.key === 'lake');
  const ck = 'scenicai:' + md5(cacheKey + '|' + (model ? model.key : 'plain'));
  const hit = C.cacheRead(ck);
  if (hit) return String(hit.data);

  const p = {};
  for (const it of land.items) p[it.key] = it.p;

  const spec = isLake ? LK.aiSpec(ctx, sunObj, land, now, extra) : terrainSpec(ctx, sunObj, land, now);
  const { sys, usr } = spec;

  let text = '';
  const res = await P.arkChat(sys, usr, 320, 0.4, false);
  if (res) {
    let t = String(res.text).replace(/\s+/gu, '').trim();
    t = t.replace(/^```[\s\S]*?```$/u, '');
    let ok = t !== '' && Array.from(t).length <= 160 && !t.includes('{')
      && !/跳变|校准|基准|三源|融合|模型|置信|权重|指数|数据源|概率模型/u.test(t);
    /* 湖泊：一旦冒出山地词就判废，交给兜底。这句检查就是防「山上别用伞」的 */
    if (ok && spec.forbid && spec.forbid.test(t)) ok = false;
    if (ok && /看不到|难看到|不易看到|无缘/u.test(t)) {
      const names = { cloudsea: '云海', sunrise: '日出', star: '星空', snow: '降雪|雪', rime: '雾凇' };
      for (const k of Object.keys(p)) {
        if (p[k] < 55) continue;
        if (!new RegExp(names[k] || '雾凇', 'u').test(t)) continue;
        if (/(日出|云海|星空|降雪|雪|雾凇)[^，。；]{0,10}(看不到|看不着|难看到|难见|无缘|没有)/u.test(t)
          || /(看不到|看不着|难看到|难见|无缘|没有)[^，。；]{0,10}(日出|云海|星空|降雪|雪|雾凇)/u.test(t)) { ok = false; break; }
      }
    }
    if (ok && land.score < 50 && /值得|推荐上|很适合/u.test(t) && !/不值得|不太建议|不建议/u.test(t)) ok = false;
    if (ok && land.score >= 65 && /不建议|不值得|别上山|不宜/u.test(t)) ok = false;
    if (ok) text = t;
  }

  if (!text) text = spec.fallback();
  C.cacheWrite(ck, text, 1800);
  return text;
}

/* ---------- 垂直剖面：山脚 → 山顶同一条线上的气温 ----------
   剖面两端优先取气象站实测：山顶站沿用路线 0 的 cn 模式，山脚站取 foot-station
   表配置的附近谷地/城区站（黄山→屯溪 等 5 座出厂表）。两端都是实测时，梯度按
   当天两站差值现算，逆温、冷池都在里面；缺一端才退回旧的直线/分层直减率兜底。 */
async function buildProfAnchor(ctx, bd) {
  const now = (bd && bd.now) || {};
  const fz = now.elevFuse || {};
  const top = (fz.mode === 'cn' && isFinite(num(fz.stTemp)) && num(fz.stElev) > 0)
    ? { temp: rd(num(fz.stTemp), 1), elev: num(fz.stElev) }
    : null;

  let foot = null;
  const fcfg = FS.get(ctx.scenic || ctx.spot || '');
  if (fcfg && fcfg.cn) {
    const fs2 = await P.cnSk(fcfg.cn).catch(() => null);
    const fe = num(fcfg.elev) > 0 ? num(fcfg.elev) : (fs2 ? num(fs2.elev) : NaN);
    if (fs2 && isFinite(num(fs2.temp)) && isFinite(fe) && fe > -100) {
      foot = { temp: rd(num(fs2.temp), 1), elev: fe, station: fcfg.name || fs2.city || '' };
    }
  }

  let grad = null, gradSrc = '';
  if (top && foot && (top.elev - foot.elev) >= 300) {
    const raw = (foot.temp - top.temp) / (top.elev - foot.elev);
    if (raw > -0.004 && raw < 0.0095) { grad = raw; gradSrc = 'pair'; }
  }
  if (grad == null) { grad = LAPSE; gradSrc = 'lapse'; }
  return { top, foot, grad, gradSrc };
}

function buildProfile(ctx, bd, baseElev, anchor) {
  const now = (bd && bd.now) || {};
  /* now.temp 已按海拔订正到「当前点位海拔」，剖面必须拿它当基准值，
     否则会把山脚实测当成山顶温度，整条线整体偏高一个落差 */
  let src = num(now.temp);
  if (!isFinite(src)) src = num(now.srcTemp);
  if (!isFinite(src)) return null;
  /* src（now.temp）已被 scenic-temp 订正到「用户选中的海拔档」，剖面基准必须跟着它走，
     否则 395 m 档的 14℃ 会被当成山顶基准，整条线凭空上移 8℃。
     elevAdj 是 scenic-temp 写下的实际订正海拔，最可信；再退 ctx.elev / 传入值。 */
  const base = num(now.elevAdj) > 0 ? num(now.elevAdj) : (baseElev > 0 ? baseElev : (num(ctx.elev) || 0));

  /* 分层直减率（冬季低海拔更缓、夜间冷池等）统一走 scenic-temp，
     剖面与主卡必须同一套算法，否则又会出现「主卡 -5.2°、剖面山顶 4°」互相打架 */
  const at1 = (e) => {
    const k = Math.max(-ELEV_CLAMP, Math.min(ELEV_CLAMP, ST.elevDelta(num(e), base)));
    return rd(src + k, 1);
  };

  const a = anchor || {};
  const topA = a.top, footA = a.foot, g = a.grad;
  const pair = !!(topA && footA && a.gradSrc === 'pair');

  /* 旧兜底：只有山顶站、拿不到山脚站实测时，仍按「站测 vs 城区网格」直线插值 */
  const cnM = now.elevFuse && now.elevFuse.mode === 'cn' ? now.elevFuse : null;
  const hiT = cnM ? num(now.temp) : NaN;
  const hiE = cnM ? (num(cnM.stElev) || 0) : 0;
  const loT = num(now.srcTemp);
  const oldTwo = !!(cnM && isFinite(hiT) && isFinite(loT) && hiE > 200 + 100);

  const at = (e) => {
    const v = num(e);
    /* 双站实测锚点：山顶站—山脚站之间按当天实测算出的梯度铺开 */
    if (pair) {
      if (v >= topA.elev) {
        const k = Math.max(-ELEV_CLAMP, Math.min(ELEV_CLAMP, ST.elevDelta(v, topA.elev)));
        return rd(topA.temp + k, 1);
      }
      if (v <= footA.elev) return rd(footA.temp - g * (v - footA.elev), 1);
      const w = (topA.elev - v) / (topA.elev - footA.elev);
      return rd(topA.temp + (footA.temp - topA.temp) * w, 1);
    }
    if (oldTwo) {
      if (v <= 200) return at1(v);
      if (v >= hiE) {
        const k = Math.max(-ELEV_CLAMP, Math.min(ELEV_CLAMP, ST.elevDelta(v, hiE)));
        return rd(hiT + k, 1);
      }
      const w = (v - 200) / (hiE - 200);
      return rd(loT + (hiT - loT) * w, 1);
    }
    return at1(e);
  };

  const pts = [];
  const seen = {};
  const add = (name, elev, kind, spot) => {
    const e = Math.round(num(elev));
    if (!(e > 0) || seen[e + '|' + name]) return;
    seen[e + '|' + name] = 1;
    pts.push({ name: String(name), elev: e, temp: at(e), kind: kind || kindOf(name, e), spot: !!spot });
  };
  /* 剖面起点用最低的山脚入口：三清山有金沙 395 / 外双溪 616 / 港首 397 三条，
     海拔轴上挤在 400 附近，画三个点只会重叠，所以取最低那条当基线；
     另外两个入口在海拔档按钮里各自可点，气温各有各的换算 */
  const feetList = (ctx.feet || []).filter((f) => Number(f.elev) > 0);
  const footBase = feetList.length
    ? feetList.reduce((x, y) => (Number(x.elev) <= Number(y.elev) ? x : y))
    : (ctx.foot || null);
  if (footBase && Number(footBase.elev) > 0) add(footBase.name, footBase.elev, 'foot', false);
  for (const sp of (ctx.spots || [])) add(sp.name, sp.elev, kindOf(sp.name, sp.elev), true);
  if (pts.length < 2) return null;
  pts.sort((a, b) => a.elev - b.elev);

  /* 0℃ 线所在海拔：只在剖面上下 600 m 内给出，避免出现离谱数字 */
  let zero = null;
  if (src > 0 && LAPSE > 0) {
    const z = base + src / LAPSE;
    if (z > pts[0].elev - 600 && z < pts[pts.length - 1].elev + 600) zero = Math.round(z);
  }

  return {
    baseElev: Math.round(base),
    baseTemp: rd(src, 1),
    lapse: 0.65,
    anchored: pair || oldTwo,
    anchorSrc: a.gradSrc || '',
    top: topA ? { temp: topA.temp, elev: topA.elev, station: cnM ? cnM.stCity || '' : '' } : null,
    foot: footA ? { temp: footA.temp, elev: footA.elev, station: footA.station } : null,
    zero,
    points: pts,
  };
}

/* ---------- 景区完整数据 ---------- */

/* 景区等级：本地点位表不在库里时按名字回查全国景区库 */
function levelOf(name) {
  if (!name) return '';
  try {
    const n = String(name).trim();
    const row = SD.get(n);
    if (row && row.level) return row.level;
    const cands = SD.find(n, 6) || [];
    /* 排序已经把「开头匹配 + 5A」顶到前面，这里只取第一条有等级的结果。
       不能改成「取所有候选里最高的等级」：搜「西泰山」时模糊结果里也有
       泰山景区 5A，取最高会把一个 4A 标成 5A。 */
    const hit = cands.find((r) => r.level) || cands[0];
    if (hit && hit.level) return hit.level;
    /* 「XX风景区 / XX景区」在库里往往没有同名行（只有「XX景区」或「XX」），
       去掉后缀再查一次，否则等级直接空着（泰山风景区 → 泰山景区 5A）。 */
    const bare = n.replace(/(旅游景区|风景区|景区|旅游区)$/, '');
    if (bare && bare !== n) {
      const g = SD.get(bare);
      if (g && g.level) return g.level;
      const h2 = (SD.find(bare, 6) || []).find((r) => r.level);
      if (h2 && h2.level) return h2.level;
    }
    return '';
  } catch (e) { return ''; }
}

async function landscapeData(q) {
  let lat = q.lat !== '' && q.lat != null ? num(q.lat) : null;
  let lon = q.lon !== '' && q.lon != null ? num(q.lon) : null;
  const name = (q.name || '').trim();
  let elev = q.elev !== '' && q.elev != null ? num(q.elev) : null;

  if ((lat === null || lon === null) && q.location && /^-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(String(q.location).trim())) {
    const pp = String(q.location).trim().split(',');
    lon = num(pp[0]); lat = num(pp[1]);
  }
  /* 父景区：前端点某个子景点时会带 scenic=<父景区名>（locQS 里 scenicName），
     卦名景点（三个「金顶」）靠它才能定位；没带就靠坐标/海拔兜底 */
  const hint = String(q.parent || q.scenic_parent || '')
    || (q.scenic && q.scenic !== '1' && q.scenic !== 'true' ? String(q.scenic) : '');
  let ctx = scenicCtx(name, { lat, lon, elev, hint });
  if (!ctx && lat !== null && lon !== null) {
    ctx = { scenic: name || '景区', adm: '', hf: '', spot: name, lat, lon, elev: elev || 0, summit: elev || 0, spots: [] };
  }
  if (!ctx) return { code: 'BAD_LOCATION', msg: '缺少景区坐标' };

  /* 覆盖前先存真正的代表海拔（主峰）。三档上线后 ctx.elev 会被「当前点的档位」改掉，
     而下面 elevs.summit 又读 ctx.elev —— 点一次山脚，山顶就变成 400m，
     前端于是只剩「山脚 400m / 山腰 1600m」两个按钮。 */
  /* 代表海拔 = 景区主峰，不是「当前站的这个点」。子景点页里 ctx.elev 是景点自身高度，
     拿它当山顶会让 1860m 的黄山出现「山顶 1600m」，真正的 1860 被挤成自定义档 */
  const summitElev = int(ctx.summit || ctx.elev);
  if (elev !== null && elev > 0) ctx.elev = elev;
  if (lat !== null && lon !== null) { ctx.lat = lat; ctx.lon = lon; }
  if (name && ctx.spot !== name) {
    for (const sp of ctx.spots) if (sp.name === name) { ctx.spot = sp.name; break; }
  }

  const locStr = rd(ctx.lon, 2) + ',' + rd(ctx.lat, 2);
  const hfKey = ctx.hf || '';
  const ck = ckOf({ loc: locStr, elev: ctx.elev, scenic: true, hf: hfKey, hour: `${ymd()}-${C.pad2(C.hourOf())}` }, 'landscape2') + ':' + ctx.spot;
  const hit = C.cacheRead(ck);
  if (hit) {
    if (!q.ai) return hit.data;
    /* 要点 AI 结论时不能直接吐缓存：缓存里只存了评分和概率，没有一句话结论。
       这里补一次 scenicAi（它自己有独立缓存，不会重复打 LLM）。 */
    const d = hit.data;
    const mk = d.mode || 'plain';
    return Object.assign({}, d, {
      ai: await scenicAi(d.ctx, d.sun, d.land, d.now, ck, T.modelOf(mk), { water: d.water, boat: d.boat }),
    });
  }

  /* 带上景区海拔参数：landscape 里的实况、观景评分与剖面必须和首页同一个口径，
     否则会出现「大数字 -3°、剖面山顶 5°」互相打架 */
  const bd = await W.bundle({
    loc: locStr, lat: rd(ctx.lat, 2), lon: rd(ctx.lon, 2),
    /* 缓存键必须带海拔档：同坐标 1817 与 395 是两套订正结果，
       漏了这一维，点山脚档会直接复用山顶档的缓存，主卡永远是山顶温度 */
    ck: ckOf({ loc: locStr, elev: ctx.elev, scenic: true, hf: hfKey, hour: null }), hf: hfKey,
    scenic: true, elev: int(ctx.elev), cn: ctx.cn || '',
    /* 代表海拔要显式带过去：彩云只认坐标，切到山脚档得靠它做直减下推 */
    tableElev: int(ctx.summit || ctx.elev),
    /* 注意：ctx.baseElev 在这套数据里其实是「景区代表海拔」（山顶），把它当基准站海拔传下去
       会让 target==base → 订正量为 0，整条剖面用山脚实测当山顶温度（汤口 12℃、山顶 4℃ 就是这么来的）。
       这里传 0，交给 scenic-temp 按「点位海拔 → OM 网格 → 200m 经验值」自行推断基准。 */
    baseElev: 0,
  });
  /* 剖面锚点：山顶站 + 山脚站实测（见 buildProfAnchor）；拿不到才退回兜底 */
  const profAnchor = await buildProfAnchor(ctx, bd);
  const nowObj = bd.now || { temp: '--', text: '' };
  const sunObj = sun(ctx.lat, ctx.lon, ymd(), ctx.elev);
  /* 分型决定观景用哪套指标，也决定数据从哪来 */
  const terr = T.describe(ctx);
  const model = T.modelOf(terr.key);
  const isLake = model.key === 'lake';

  /* 湖泊不抢和风的配额：改走 Open-Meteo，那边有阵风、能见度、露点。
     和风逐时只有平均风级（windScale），判不了游船停航。
     OM 挂掉时仍退回和风——精度差一点，但页面不能空着。 */
  let rich = null;
  let water = null;
  if (isLake) {
    const L = await LS.hourly(ctx.lat, ctx.lon, ctx.elev);
    rich = L && L.hrs && L.hrs.length ? L.hrs : null;
    if (rich) {
      water = await LS.water(ctx.lat, ctx.lon, ctx.elev, ctx.scenic);
    } else {
      rich = await P.qwHourlyRich(locStr);
    }
  } else {
    rich = await P.qwHourlyRich(locStr);
  }

  /* 湖泊的湖面气温直接用数据源按「湖面海拔」重算的格点值。
     不能走山地那套「山脚站 → 山顶」的海拔递推：青海湖没有山下站，基准兜底 500m，
     递推会把 -9℃ 硬算成 -26℃（差 17℃ 纯属虚构），湖面温度不是这么来的。 */
  if (isLake && rich && rich.length && rich[0].temp != null && isFinite(Number(rich[0].temp))) {
    nowObj.temp = Number(rich[0].temp);
    nowObj.lakeGrid = true;
  }

  const land = rich && rich.length ? landscape(rich, sunObj, ctx.elev, nowObj, model) : { items: [], score: 0, level: '--' };
  const boat = isLake && rich && rich.length ? LK.boat(rich) : null;
  const extra = { water, boat };
  const text = (q.ai && sunObj && land.items.length) ? await scenicAi(ctx, sunObj, land, nowObj, ck, model, extra) : '';

  C.cacheWrite('scenicdata:' + ck, {
    ctx, sun: sunObj,
    land: { items: land.items, score: land.score, level: land.level },
    now: { temp: nowObj.temp, text: nowObj.text || '' },
    /* 分型与水体附加项一起进缓存：scenicAiOnly 是另一个请求，
       拿不到实时上下文，只能从这里取，否则慢接口会把湖泊当山地写结论 */
    mode: model.key, water, boat,
  }, 1800);

  const spotList = (ctx.spots || []).map((sp) => Object.assign({}, sp, { kind: kindOf(sp.name, sp.elev) }));
  const curKind = kindOf(ctx.spot || ctx.scenic, ctx.elev);

  /* 三档海拔，给前端做「山顶 / 山腰 / 山脚」切换用。
     默认口径（ctx.elev）一直是「景区代表海拔」，也就是主峰——泰山 1545m 是玉皇顶，
     峨眉山 3079m 是金顶。对登山者没问题，但游客问「泰山今天多少度」时，他要的是
     红门 250m 那个数，两者差 8℃ 以上。
     中间档用中位数不用平均值：四姑娘山的景点海拔是 [2926, 3603, 6250]，
     平均值 4260m 比代表海拔 3603m 还高，等于「山腰比山顶还冷」，物理上说不通；
     中位数 3603m 才是这三者里真正的中间态。华山同理（均值 2113 > 代表 2096）。
     山脚优先用人工核定的山门（黄山汤口 400m、泰山红门 250m），
     没有山门数据时退到「景区内最低景点」，并标记 footEst，UI 要如实标「估算」。 */
  const elevList = (ctx.spots || []).map((sp) => Number(sp.elev)).filter((x) => isFinite(x) && x > 0).sort((a, b) => a - b);
  const lowElev = elevList.length ? elevList[0] : summitElev;
  /* 山脚的三条来源，优先级从硬到软：
     ① 精修表人工核定的山门（黄山汤口 400、泰山红门 250）——最可信
     ② 库里 foot_elev（DEM 候选应用后回填）
     ③ elev-scan 扫出来的 DEM 10 分位（±9km 网格）——全库唯一能覆盖两千多个景区的来源，
        精度只够回答「这个景区山脚大概在几百米」，所以文案一律写「推算」，不许写成山门 */
  /* 山脚入口可以有多条（三清山金沙/外双溪/港首），全部下发，
     前端一个入口一个按钮；单入口的老数据走「兜底」那条路。 */
  const feet = (ctx.feet || []).map((f) => ({
    name: String(f.name || '山脚'),
    elev: int(f.elev),
    lat: f.lat != null ? Number(f.lat) : null,
    lon: f.lon != null ? Number(f.lon) : null,
    src: String(f.src || 'manual'),
    note: String(f.note || ''),
  })).filter((f) => f.elev > 0 && f.elev < summitElev);
  let footInfo = feet.length ? { name: feet[0].name, elev: feet[0].elev } : null;
  let footSrc = feet.length ? 'feet' : '';
  if (!footInfo && summitElev > 150) {
    const d = EF.footOf(ctx.scenic);
    /* DEM 可信的前提是「网格最高点确实是这座山」：扫描盒以景区坐标为中心 ±9km，
       坐标若落在山脚镇子上，最高点会比库里海拔低一大截，此时 10 分位只是旁边河谷的底。
       实测 488 条有 foot 的记录里 13 条踩这个坑——天堂寨（库 1729m，网格最高 457m，
       山脚算出 64m）、白云山（2216→1113→316）。偏离超过 300m 一律不用，
       宁可退回「景区内最低景点估算」：错误档位比没有档位更糟。 */
    if (d && d.foot != null && d.dem != null && (d.dem - d.foot) >= 150
      && (summitElev - d.dem) <= 300) {
      footInfo = { name: '山脚·推算', elev: int(d.foot) };
      footSrc = 'dem';
    }
  }
  /* 多入口时「山脚」基准取最低的那个：高差算得最保守，剖面也覆盖得到 */
  if (feet.length) {
    const lo = feet.reduce((a, b) => (a.elev <= b.elev ? a : b));
    footInfo = { name: lo.name, elev: lo.elev };
  }
  const footE0 = footInfo ? int(footInfo.elev) : int(lowElev);
  /* 山腰必须严格落在（山脚, 山顶）之间，否则前端按海拔去重就会少一格：
     四姑娘山景点 [2926,3603,6250] 的中位数 3603 正好等于代表海拔，
     纯平原景区三个值全一样——以前这两种情况都只剩两个按钮。
     仍有子景点时优先用中位数，出界才退回 (山顶+山脚)/2。 */
  let midElev = elevList.length ? elevList[Math.floor(elevList.length / 2)] : Math.round((summitElev + footE0) / 2);
  if (!(midElev > footE0 && midElev < summitElev)) midElev = Math.round((summitElev + footE0) / 2);
  /* 湖泊没有「山顶/山腰」之分（太湖 1m），前端本来就按 isLake 隐藏，
     但接口仍然吐三档同值，等于给调用方留了个误导。这里直接不下发。 */
  /* 高差不足 150m 的不出档位：平地景区三档只差十来米，摆出来是噪音，
     还会让人以为那片地是山 */
  const gapAll = summitElev - footE0;
  const elevs = (isLake || !(gapAll >= 150)) ? null : {
    summit: summitElev,
    median: int(midElev),
    low: int(lowElev),
    foot: footInfo,
    /* 全部入口：前端逐个出按钮，入口名就是按钮名（金沙 / 外双溪 / 港首） */
    feet,
    /* 山脚可用性：有山门用山门；没有就用最低景点或 DEM 推算，并如实声明 */
    footElev: footInfo ? int(footInfo.elev) : int(lowElev),
    footEst: !feet.length && footSrc !== 'gap',   // 只有人工核定/地形取样才算「实」
    /* gap=人工核定山门 / db=库 foot_elev / dem=DEM 网格推算 / est=景区内最低景点估算 */
    footSrc: footSrc || (footInfo ? 'db' : 'est'),
    gap: gapAll,
    /* 山腰是否折中值：没有子景点高程时只能取 (山顶+山脚)/2，界面要说明 */
    midEst: !elevList.length,
  };
  const out = {
    code: '200',
    scenic: {
      name: ctx.scenic, adm: ctx.adm, spot: ctx.spot, elev: int(ctx.elev),
      /* elev 是「当前档位」（高亮用），elevSummit 才是代表海拔，别混用 */
      elevSummit: summitElev,
      hf: ctx.hf || '', baseElev: int(ctx.baseElev || summitElev),
      level: levelOf(ctx.scenic),
      kind: curKind, spots: spotList, elevs,
      lat: rd(ctx.lat, 4), lon: rd(ctx.lon, 4),
    },
    sun: sunObj,
    outlook: land.items,
    score: land.score,
    level: land.level,
    mode: { key: model.key, label: model.label, words: model.words },
    boat,
    water,
    ai: text,
    now: { temp: nowObj.temp, text: nowObj.text || '' },
    /* 剖面基准必须钉在「代表海拔」上：bd.now.temp 是山顶/景区站的实况，
       不随海拔档切换而变（实测 elev=395 与 1819 拿到的都是同一个山顶值）。
       以前这里传 ctx.elev，档位一换，同一条 6.1℃ 就被贴到 395m 上，
       整条剖面下移 7.9℃，金沙显示 6.1℃、玉京峰 -1.8℃——纯粹是基准错位。 */
    profile: buildProfile(ctx, bd, summitElev, profAnchor),
    source: bd.source || '',
  };
  /* 湖泊页顺带把最新的湖温周报带出去：一份 1KB 的 JSON，读一次文件比前端多发一个请求省事。
     只在湖泊模式下附带——山地/平原页放一份「209 个湖的水温」纯属噪音。 */
  if (isLake) {
    try { out.insight = require('./jobs/lake-insight').latest(); } catch (e) { /* 周报缺失不影响主流程 */ }
  }
  C.cacheWrite(ck, out, 1800);
  return out;
}

/* ---------- 只取观景结论（慢接口） ---------- */
async function scenicAiOnly(q) {
  const lat = q.lat !== '' && q.lat != null ? num(q.lat) : null;
  const lon = q.lon !== '' && q.lon != null ? num(q.lon) : null;
  const name = (q.name || '').trim();
  const elev = q.elev !== '' && q.elev != null ? num(q.elev) : 0;
  let ctx = scenicCtx(name);
  if (ctx) {
    if (elev > 0) ctx.elev = elev;
    if (lat !== null && lon !== null) { ctx.lat = lat; ctx.lon = lon; }
  }
  const locStr = ctx ? rd(ctx.lon, 2) + ',' + rd(ctx.lat, 2) : '';
  const ck = locStr ? `landscape:${locStr}:${ctx ? ctx.elev : 0}:${ymd()}-${C.pad2(C.hourOf())}:${ctx ? ctx.spot : name}` : '';
  const data = ck ? C.cacheRead('scenicdata:' + ck) : null;
  if (!data) return { code: 'NO_DATA', text: '' };
  const d = data.data;
  /* 分型从缓存里取：湖泊和山地两套 prompt，这里不传就会退回登山口径 */
  const mk = d && d.mode ? d.mode : 'plain';
  const text = await scenicAi(d.ctx, d.sun, d.land, d.now, ck, T.modelOf(mk), { water: d.water, boat: d.boat });
  return { code: '200', text };
}

module.exports = { scenicTable, scenicCtx, scenicCn, scenicFoot, sun, landscape, landscapeLevel, scenicAi, landscapeData, scenicAiOnly };