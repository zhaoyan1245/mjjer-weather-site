'use strict';
/* 景区资料证据源：百度百科卡片 / 天地图 POI / DEM 网格峰值
   —— 只收集证据、只给裁决建议，绝不自动改库。

   为什么只出证据：2026-12 实测里，纯自动匹配的误报率高得离谱——
     天地图全国搜「黄龙景区」匹到 668km 外的同名点；
     「孙中山故里」在山脚 15m，周边 20km 的 DEM 峰值 303m 是远处的山；
     「本溪水洞」洞口 188m，山顶 734m 与景区无关。
   自动写库等于把「明显错」换成「看着像对、其实错」，比现状更难发现。

   证据权重（裁决时按这个顺序，冲突要写进 note，不许悄悄取一个）：
     1. 景区官网 / 地方政府公开资料   2. 天地图 POI 坐标 + DEM 峰值互相印证
     3. 百度百科卡片                 4. 维基百科（多有外文源，口径偏旧）

   百科的坑（实测）：Card API 只对部分词条返回海拔字段（5A 抽样约 8%），
   且口径常与官方冲突：雁荡山百科 1057m、乐清市政府与景区官网 1108m；
   峨眉山词条 3099m 指的是万佛顶，金顶是 3079m。所以百科只能当旁证。 */

const TD_BOUND_CN = '73.0,3.0,135.1,53.6';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function stripTags(s) {
  return String(s || '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim();
}

function cleanName(name) {
  let n = String(name || '').trim();
  for (const suf of ['风景名胜区', '旅游景区', '旅游区', '风景区', '景区', '旅游度假区', '度假区']) {
    if (n.endsWith(suf)) { n = n.slice(0, -suf.length); break; }
  }
  return n;
}

/* ── 面积型景区取点口径（2026-12 补）─────────────────────────────
   湖、草原、峡谷、湿地、保护区、岛、瀑布这类景区尺度可达几十公里，「景区在哪」
   本来就没有唯一点。原库多取了湖心/峡谷腹地，页面就会显示游客走不到的地方：
     稻城亚丁库坐标落在稻城县城（偏 55km）、庐山西海落在湖东岸 38km 外的坡上、
     镜泊湖取在湖区东北角 79km 外。
   口径定为「入口优先」：游客中心 / 售票处 / 大门 / 集散中心 > 管委会/管理局 > 景区本体。
   点状景区（山、古镇、园林）不变，仍按名命中 + 距离，避免动到已经正确的 17 条。 */
const AREA_KINDS = [
  [/湖|水库|西海|海湾|滨海/, 'lake'],
  [/草原|牧场|马场/, 'grassland'],
  [/峡谷|裂谷|沟谷|大沟/, 'valley'],
  [/湿地|保护区|国家公园|森林公园|林场/, 'forest'],
  [/岛|半岛|群岛/, 'island'],
  [/瀑布/, 'waterfall'],
  [/溶洞|岩洞|洞群/, 'cave'],
];
function areaOf(name) {
  const n = String(name || '');
  for (const [re, kind] of AREA_KINDS) if (re.test(n)) return kind;
  return null;
}
const ENTRY_RE = /游客中心|游人中心|游客服务|售票处|售票|检票|入口|大门|门票|集散中心|联运中心|旅游服务中心|游客集散|换乘中心/;
const ADMIN_RE = /管委会|管理局|管理处|管理委员会|景区管理/;
const NOISE_RE = /停车场|停车区|酒店|宾馆|民宿|农家|饭店|餐厅|超市|商店|厕所|卫生间/;
/* 放开「国家级」「国家」前缀：镜泊湖的本体 POI 叫「镜泊湖国家级风景名胜区」，
   原正则只认「风景名胜区」，导致 79km 的偏距被判成「无本体」直接放过 */
const BODY_SUFFIX_RE = /^(国家级|国家|省级)?(旅游景区|风景名胜区|景区|旅游区|风景区|森林公园|地质公园|名胜区|自然保护区|旅游度假区|湿地公园)$/;

/* 选点三段式（2026-12 重构：判断「库坐标对不对」和「取哪里」是两件事，不能混）：
   1) body 候选 = 名字就是景区本体（「X」精确 或 「X+景区/风景区/旅游区…」后缀），排除停车场/酒店等附属设施；
      库坐标偏距只用「最近的本体候选」衡量——之前拿「最佳打分候选」去比，会把库里偏 55km 的
      稻城亚丁匹到县城里的「稻城亚丁藏艺老银匠」（0.5km，看着完美，其实全错）。
   2) 若无本体候选，如实报「天地图未收录」，不硬给建议。
   3) 入口候选（游客中心/售票处/大门/集散中心）只在「离本体候选 30km 内」才算数，
      且仅在 area 模式（湖/峡谷/草原这类）下用作取点；无本体时入口必须离库坐标 30km 内，
      否则全国同名「青海湖」会赢（云南那个离库 1324km）。 */
function pickSpot(pois, db, mode) {
  const full = cleanName(db.name);
  const hasDbPos = isFinite(db.lon) && isFinite(db.lat);
  /* 本体判定：名字 == 景区核心名，或「核心名+本体后缀」，也接受 ≤6 字的行政区前缀
     （天地图常见「甘孜州稻城亚丁景区」「江口县梵净山…」）。前缀超过 6 字通常已经是
     另一个机构或子公司（「江口梵净山旅游投资开发有限公司」），不算本体。 */
  const isBody = (p) => {
    if (NOISE_RE.test(p.name)) return false;
    if (p.name === full) return true;
    const at = p.name.indexOf(full);
    if (at < 0 || at > 6) return false;
    return BODY_SUFFIX_RE.test(p.name.slice(at + full.length));
  };
  const isEntry = (p) => !NOISE_RE.test(p.name) && ENTRY_RE.test(p.name) && p.name.includes(full);
  const list = (pois || []).map((p) => ({ ...p, dist: hasDbPos ? haversineKm(db, p) : 0 }));
  const bodies = list.filter(isBody).sort((a, b) => a.dist - b.dist);
  const nearestBody = bodies[0] || null;
  let entry = null;
  const entAll = list.filter(isEntry).sort((a, b) => a.dist - b.dist);
  if (nearestBody) {
    const near = entAll.filter((p) => haversineKm(nearestBody, p) < 30);
    entry = near[0] || null;
  } else {
    entry = entAll.filter((p) => p.dist < 30)[0] || null;
  }
  const best = (mode === 'entry' && entry) ? entry : (nearestBody || entry || null);
  return { best, nearestBody, entry, bodyCount: bodies.length };
}
const pickPoi = (pois, db, mode) => pickSpot(pois, db, mode).best;

async function jget(url, opt) {
  const r = await fetch(url, {
    headers: {
      'User-Agent': UA,
      'Accept': 'application/json, text/plain, */*',
      'Referer': 'https://weather.mjjer.cn/',
      ...((opt && opt.headers) || {}),
    },
    signal: AbortSignal.timeout((opt && opt.timeout) || 15000),
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

/* 百度百科卡片：结构化字段里找海拔与主峰 */
async function baikeCard(name) {
  const key = encodeURIComponent(cleanName(name));
  const u = 'https://baike.baidu.com/api/openapi/BaikeLemmaCardApi?scope=103&format=json&appid=379020&bk_key=' + key + '&bk_length=1200';
  let d;
  try { d = await jget(u); } catch (e) { return { err: String((e && e.message) || e) }; }
  const out = { key: d.key || '', desc: stripTags(d.desc || ''), elev: null, elevField: '', peak: '', addr: '', fields: {} };
  for (const c of d.card || []) {
    const nm = String(c.name || '');
    const val = stripTags((c.value || []).join(' '));
    if (!val) continue;
    out.fields[nm] = val.slice(0, 120);
    if (out.elev == null && /海拔|高程/.test(nm)) {
      const m = val.match(/(\d{2,4}(?:\.\d+)?)\s*(?:m|米)/i);
      if (m) { out.elev = Number(m[1]); out.elevField = nm; }
    }
    if (!out.peak && /主峰|最高峰/.test(nm)) {
      const m = val.match(/[\u4e00-\u9fa5]{2,8}(?:峰|尖|顶|山)/);
      out.peak = m ? m[0] : val.slice(0, 12);
    }
    if (!out.addr && /地理位置|地址/.test(nm)) out.addr = val.slice(0, 60);
  }
  return out;
}

function haversineKm(a, b) {
  const R = 6371;
  const dLat = (b.lat - a.lat) * Math.PI / 180;
  const dLon = (b.lon - a.lon) * Math.PI / 180;
  const la = (a.lat + b.lat) / 2 * Math.PI / 180;
  const x = dLon * Math.cos(la);
  return Math.hypot(dLat, x) * R;
}

/* 天地图 POI：服务端可调（带 Referer 才能过 tk 校验，裸 curl 会 403） */
async function tdPoi(kw, tk, bound, opt) {
  if (!tk) return { err: '缺少天地图 tk' };
  const q = opt || {};
  const post = JSON.stringify({ keyWord: kw, level: q.level || 12, mapBound: bound || TD_BOUND_CN, queryType: 1, start: 0, count: q.count || 12 });
  const u = 'https://api.tianditu.gov.cn/v2/search?postStr=' + encodeURIComponent(post) + '&type=query&tk=' + tk;
  let d;
  try { d = await jget(u); } catch (e) { return { err: String((e && e.message) || e) }; }
  const pois = (d.pois || []).map((o) => {
    const [lon, lat] = String(o.lonlat || '').split(',').map(Number);
    return { name: o.name, addr: o.address || '', lon, lat, ok: isFinite(lon) && isFinite(lat) };
  }).filter((o) => o.ok);
  return { pois };
}

/* DEM 网格峰值：Open-Meteo（Copernicus 90m，一次最多 100 点） */
async function demGrid(lat, lon, span) {
  const s = span || 0.05;
  const pts = [];
  for (const dy of [-1, -0.5, 0, 0.5, 1]) for (const dx of [-1, -0.5, 0, 0.5, 1]) {
    pts.push([lat + dy * s, lon + dx * s]);
  }
  const la = pts.map((p) => p[0].toFixed(5)).join(',');
  const lo = pts.map((p) => p[1].toFixed(5)).join(',');
  const u = 'https://api.open-meteo.com/v1/elevation?latitude=' + la + '&longitude=' + lo;
  let d;
  try { d = await jget(u); } catch (e) { return { err: String((e && e.message) || e) }; }
  const els = (d.elevation || []).filter((x) => typeof x === 'number');
  if (!els.length) return { err: 'DEM 空' };
  let max = -1e9, mi = 0;
  els.forEach((x, i) => { if (x > max) { max = x; mi = i; } });
  return { max, at: { lat: pts[mi][0], lon: pts[mi][1] }, center: els[12], spanKm: Math.round(s * 2 * 111) };
}

/* 综合证据：db 行 + 百科 + 天地图 + DEM，给出 flags 与建议值（不改库） */
async function evidence(row, opts) {
  const o = opts || {};
  const db = { name: row.name, el: Number(row.elev) || 0, lon: Number(row.lon), lat: Number(row.lat) };
  /* 面积型判定要早于 POI 检索（检索范围和打分口径都依赖它） */
  const kind = areaOf(db.name);
  const mode = o.mode || (kind ? 'entry' : 'body');
  const out = { db, flags: [], evidence: {}, suggest: null };
  /* POI 搜索框必须限制在库坐标附近 ±2°，否则全国同名点会赢：
     「奥林匹克公园」被匹到 263km 外的另一个城市。 */
  const bound = (isFinite(db.lat) && isFinite(db.lon))
    ? [db.lon - 2, db.lat - 2, db.lon + 2, db.lat + 2].map((x) => x.toFixed(2)).join(',')
    : undefined;
  const [bk, td0] = await Promise.all([
    baikeCard(db.name),
    tdPoi(cleanName(db.name), o.tk, bound, { level: 12, count: kind ? 20 : 12 }),
  ]);
  out.evidence.baike = bk;
  /* 单关键词常匹不到本体（天地图 mapBound 实测不生效，全国按相关度返回：
     搜「青海湖」前 6 条全是云南大理同名村；搜「梵净山」直接空）。
     拿到候选后先看有没有本体，没有就补「+景区/+风景区/+旅游区」再搜，最多 3 次。 */
  let td = td0;
  const seen = new Set((td.pois || []).map((p) => p.name + '@' + p.lon + ',' + p.lat));
  if (!o.noRetry && (!td.pois || !pickSpot(td.pois, db, mode).nearestBody)) {
    for (const suf of ['景区', '风景区', '旅游区']) {
      const r = await tdPoi(cleanName(db.name) + suf, o.tk, bound, { level: 12, count: kind ? 20 : 12 });
      for (const p of (r.pois || [])) {
        const k = p.name + '@' + p.lon + ',' + p.lat;
        if (seen.has(k)) continue;
        seen.add(k);
        if (!td.pois) td.pois = [];
        td.pois.push(p);
      }
      if (pickSpot(td.pois || [], db, mode).nearestBody) break;
    }
  }
  out.evidence.td = td;

  /* 选点：面积型走「入口优先」，点状走「名命中 + 距离」（见 pickSpot 里的口径说明） */
  out.pickMode = mode;
  if (kind) out.areaKind = kind;
  const pick = pickSpot(td.pois || [], db, mode);
  const best = pick.best;
  out.evidence.tdBest = best || null;
  out.evidence.tdBody = pick.nearestBody || null;
  if (pick.nearestBody) {
    /* 偏距用「景区本体」衡量：库里偏到县城的稻城亚丁曾匹到县城商户（0.5km）而不报警。
       点状阈值 10km（库坐标常取大门，大景区门口到主峰十几公里也正常）；
       面积型放宽到 30km，因为入口离几何中心几十公里本身合理 */
    const thr = mode === 'entry' ? 30 : 10;
    /* 跨省同名保护：300km 外还叫同一个名的，极可能是别的省的「同名点」（青海湖在大理、
       金山在镇江），此时不能说「库坐标错」，只能如实报「没找到含省界的证据」 */
    if (pick.nearestBody.dist > 300) {
      out.flags.push('天地图只匹到 ' + pick.nearestBody.dist.toFixed(0) + 'km 外的同名点「' + pick.nearestBody.name + '」，疑似异地同名，不作坐标错误结论');
      out.evidence.tdBody = null;
      out.evidence.tdBest = null;
    } else if (pick.nearestBody.dist > thr) {
      out.flags.push((mode === 'entry' ? '（面积型）' : '') + '坐标与天地图本体 ' + pick.nearestBody.name + ' 差 ' + pick.nearestBody.dist.toFixed(0) + 'km');
    }
    if (mode === 'entry' && pick.entry && pick.entry !== pick.nearestBody) {
      out.tag = '取点用入口 ' + pick.entry.name + '（' + pick.entry.dist.toFixed(0) + 'km）';
    }
  } else {
    out.flags.push('天地图未收录该景区本体（只匹到同名商户或附属设施），坐标无从校验');
  }

  /* 锚点用「名字可信」的 POI，而不是「距离近」的：库坐标本身可能就是错的
     （雁荡山库里偏了 40km），这时该以 POI 为准再采 DEM。 */
  const anchor = best && best.sc >= (mode === 'entry' ? 45 : 70) ? best : (isFinite(db.lat) ? db : null);
  if (anchor && !o.noDem) {
    const g = await demGrid(anchor.lat, anchor.lon, o.span);
    out.evidence.dem = g;
    if (g && g.max > 0) {
      /* 只对「名字带山体」的景区报偏低：平原古镇、湖泊报 4~30m 是正常的 */
      if (db.el && g.max - db.el > 250 && /山|峰|顶|岳|岭|尖|嶂/.test(db.name)) out.flags.push('库值比 DEM 峰低 ' + Math.round(g.max - db.el) + 'm');
      if (db.el && db.el - g.max > 300) out.flags.push('库值比 DEM 峰高 ' + Math.round(db.el - g.max) + 'm');
    }
  }

  /* 建议值：只在证据互洽时给，冲突就明说 */
  const cands = [];
  if (bk && bk.elev != null) cands.push({ el: bk.elev, src: 'baike:' + bk.elevField });
  const g = out.evidence.dem;
  if (g && g.max > 0) cands.push({ el: Math.round(g.max), src: 'dem-peak' });
  if (cands.length === 2 && Math.abs(cands[0].el - cands[1].el) <= 250) {
    out.suggest = { el: cands[0].el, src: cands[0].src + ' ≈ ' + cands[1].src, agree: true };
  } else if (cands.length === 1) {
    out.suggest = { el: cands[0].el, src: cands[0].src, agree: false, single: true };
    /* 单证不报疑点，只在建议里标 single，避免平路景区全被刷成可疑 */
  } else if (cands.length >= 2) {
    out.suggest = { el: cands[0].el, src: cands[0].src, agree: false, conflict: cands };
    out.flags.push('百科与 DEM 差值 ' + Math.round(Math.abs(cands[0].el - cands[1].el)) + 'm，需人工核官网');
  }
  return out;
}

module.exports = { baikeCard, tdPoi, demGrid, evidence, cleanName, haversineKm, areaOf, pickPoi };
