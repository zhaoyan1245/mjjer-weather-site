'use strict';
/* 地名联想：本地景区库 → 和风城市/POI → 华风景点 Key → Open-Meteo / OSM 兜底 */

const C = require('./core');
const P = require('./providers');
const S = require('./scenic');
const SD = require('./scenicdb');
const { CFG, md5, rd, num } = C;

async function search(kw) {
  kw = String(kw || '').trim();
  if (!kw) return { code: '200', list: [] };

  const ck = 'search:' + md5(kw);
  const hit = C.cacheRead(ck);
  if (hit) return hit.data;

  const list = [];
  const seen = {};

  /* 0) 本地景区库 */
  if (Array.from(kw).length >= 2) {
    for (const [sn, info] of Object.entries(S.scenicTable())) {
      if (sn.includes(kw) || kw.includes(sn)) {
        /* 景区项用各景点中心做坐标，标 scenicName 让后端知道基准海拔；
           整体景区预报走华风点位原值，不再拿单个峰顶的换算值顶上 */
        const n = info.spots.length || 1;
        const lat = info.spots.reduce((s, x) => s + x.lat, 0) / n;
        const lon = info.spots.reduce((s, x) => s + x.lon, 0) / n;
        list.push({
          kind: 'scenic', id: 'sc-' + sn, name: sn, adm1: info.adm,
          adm2: /景区|风景区$/.test(sn) ? '' : '景区',
          lon: Math.round(lon * 1e4) / 1e4, lat: Math.round(lat * 1e4) / 1e4,
          hf: info.hf, elev: info.elev, scenicName: sn, local: 1, level: '5A',
        });
        seen[sn] = true;
      }
      for (const sp of info.spots) {
        if (sp.name.includes(kw) && !seen[sp.name]) {
          list.push({
            kind: 'spot', id: 'sp-' + sp.name, name: sp.name, adm1: info.adm, adm2: sn,
            lon: sp.lon, lat: sp.lat, hf: info.hf, elev: sp.elev,
            scenic: sn, scenicName: sn, note: sp.note, local: 1,
          });
          seen[sp.name] = true;
        }
      }
    }
  }

  /* 0b) 全国 A 级景区库（SQLite）：给出 A 级标识，没收录山峰的只做区县级预报 */
  if (Array.from(kw).length >= 2) {
    for (const row of SD.find(kw, 6)) {
      if (seen[row.name]) continue;
      /* 坐标不可信的条目不给出去：带出去的那串经纬度会被拼进景区页 URL，
         等于让用户点进一个「北京景区放日本天气」的页面。宁可搜不到。 */
      if (!row.coordOk) continue;
      list.push({
        kind: 'scenic', id: 'db-' + row.name, name: row.name,
        adm1: [row.province, row.city].filter(Boolean).join(' '),
        adm2: row.county || '',
        lon: row.lon, lat: row.lat,
        hf: row.hf_key || '',
        elev: row.elev || 0,
        level: row.level || '',
        scenicName: row.name,
        fromDb: 1,
      });
      seen[row.name] = true;
    }
  }

  /* 1) 和风城市/区县 */
  const isCn = /[\u4e00-\u9fa5]/.test(kw);
  const qlang = isCn ? 'zh' : 'en';
  const r = await C.httpJson(`https://${CFG.qweather.geo}/v2/city/lookup?location=${encodeURIComponent(kw)}&key=${CFG.qweather.key}&number=8&lang=${qlang}`, 1500);
  if (r && r.location) {
    for (const it of r.location) {
      list.push({
        kind: 'city', id: it.id, name: it.name,
        adm1: it.adm1 || '', adm2: it.adm2 || '',
        lon: it.lon, lat: it.lat, hf: '',
      });
      seen[it.name] = true;
    }
  }

  /* 2) 和风景点 POI */
  const pr = await C.httpJson(`https://${CFG.qweather.geo}/v2/poi/lookup?location=${encodeURIComponent(kw)}&type=scenic&number=6&key=${CFG.qweather.key}`, 1500);
  if (pr && pr.poi) {
    for (const it of pr.poi) {
      if (seen[it.name]) continue;
      list.push({
        kind: 'scenic', id: it.id, name: it.name,
        adm1: it.adm1 || '', adm2: it.adm2 || '',
        lon: it.lon, lat: it.lat, hf: '',
      });
      seen[it.name] = true;
    }
  }

  /* 3) 华风景点 translate：拿景点自己的 LocationKey */
  if (C.quotaOk()) {
    const url = `https://${CFG.huafeng.host}/locations/v1/cities/translate?q=${encodeURIComponent(kw)}&language=zh-cn&alias=always&apikey=${CFG.huafeng.key}`;
    /* 走 core 的全局串行锁，和 providers 共用同一条队，避免两处各排各的把总并发顶上 5 QPS。
       限流（429）只留痕，绝不标记额度耗尽；真实额度由响应头 quotaSync 校准。 */
    const hres = await C.serialize('huafeng', async () => {
      const r = await C.httpJsonRaw(url, 1800);
      if (r && r.h && r.h.remDay != null) C.quotaSync(r.h.remDay);
      return r;
    });
    C.quotaInc();
    if (hres && hres.status === 429) {
      C.noteLimit('huafeng', { status: 429, msg: 'rate limit（搜索 translate）', retryAfter: (hres.h && hres.h.retryAfter) || '' });
    }
    let hr = hres && hres.status === 200 ? hres.body : null;
    if (Array.isArray(hr)) {
      for (const it of hr) {
        const name = it.LocalizedName || '';
        if (!name || !it.GeoPosition || !it.GeoPosition.Latitude) continue;
        if (/街道|镇$|乡$|村$|社区|县$|区$|市$/u.test(name)) continue;
        if (!/景区|风景|公园|园林|古镇|古城|温泉|度假区|乐园|遗址|博物馆|寺|庙|塔|湖|山|峰|顶|岛|湾|瀑布|洞|峡谷|湿地/u.test(name)) continue;
        const lon = rd(num(it.GeoPosition.Longitude), 2);
        const lat = rd(num(it.GeoPosition.Latitude), 2);
        const adm1 = (it.AdministrativeArea && it.AdministrativeArea.LocalizedName) || '';
        if (seen[name]) {
          /* 同名：只给已有景点补 Key，城市身份不动 */
          const row = list.find((x) => x.name === name && x.kind === 'scenic');
          if (row) row.hf = String(it.Key);
          continue;
        }
        list.push({ kind: 'scenic', id: '', name, adm1, adm2: '', lon, lat, hf: String(it.Key), scenicName: name });
        seen[name] = true;
      }
    }
  }

  /* 3b) Open-Meteo 地理编码（全球，中文可查） */
  if (list.length < 4) {
    const or = await C.httpJson(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(kw)}&count=6&language=${isCn ? 'zh' : 'en'}&format=json`, 1800);
    if (or && or.results) {
      for (const it of or.results) {
        const nm = it.name || '';
        if (!nm || seen[nm]) continue;
        list.push({
          kind: 'city', id: 'om' + (it.id || ''), name: nm,
          adm1: it.country || '', adm2: it.admin1 || '',
          lon: rd(num(it.longitude), 2), lat: rd(num(it.latitude), 2), hf: '', intl: 1,
        });
        seen[nm] = true;
      }
    }
  }

  /* 3c) OSM Nominatim：中文名国外城市兜底 */
  if (list.length === 0) {
    const nr = await C.httpJson('https://nominatim.openstreetmap.org/search?format=json&limit=6&accept-language=zh&q=' + encodeURIComponent(kw), 2500,
      { 'User-Agent': 'weather-page/1.0 (personal use)' });
    if (Array.isArray(nr)) {
      for (const it of nr) {
        if (!it.lat || !it.lon) continue;
        const seg = String(it.display_name || '').split(',').map((x) => x.trim()).filter(Boolean);
        const nm = (it.name && it.name !== '') ? it.name : (seg[0] || kw);
        if (seen[nm]) continue;
        list.push({
          kind: 'city', id: 'osm' + (it.place_id || ''), name: nm,
          adm1: seg.length ? seg[seg.length - 1] : '', adm2: seg[1] || '',
          lon: rd(num(it.lon), 2), lat: rd(num(it.lat), 2), hf: '', intl: 1,
        });
        seen[nm] = true;
      }
    }
  }

  /* 去重（同名同行政区） */
  const seenKey = {};
  const uniq = list.filter((row) => {
    const k = `${row.kind}|${row.name}|${row.adm1}`;
    if (seenKey[k]) return false;
    seenKey[k] = true;
    return true;
  });

  /* 跨源同实体合并：本地条目（精修表/库）与和风 POI 的同一实体变体相距很近时只留本地那条。
     实测「搜阳明山」会同时给出库里的「阳明山（4A）」与和风 POI 的「阳明山国家森林公园」，
     两条指向同一个双牌县景区，用户看着像两个地方。只对去掉景区类后缀后名字相同的项生效，
     并要求 15km 内，避免「天山」和「天山大峡谷」这种跨百里同名前缀被误合。 */
  const ENT_SFX = /国家级自然保护区|省级自然保护区|国家级风景名胜区|国家风景名胜区|省级风景名胜区|国家森林公园|森林公园|风景名胜区|风景区|旅游景区|旅游区|国家公园|自然保护区|景区/gu;
  const entBody = (s) => String(s || '').replace(ENT_SFX, '').trim();
  const kmOf = (a, b) => {
    const la1 = num(a.lat) * Math.PI / 180, la2 = num(b.lat) * Math.PI / 180;
    const dla = la2 - la1, dlo = (num(b.lon) - num(a.lon)) * Math.PI / 180;
    const h = Math.sin(dla / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dlo / 2) ** 2;
    return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
  };
  /* 三条来源会重复报同一实体：精修表（local）、A 级库（fromDb）、和风 POI（都无）。
     按 local > fromDb > 外部排序，同体同地只留权重最高那条。
     实测：搜梵净山会出现精修「梵净山」+ 库「梵净山旅游区」+ 和风「梵净山国家级自然保护区」三条。 */
  const srcW = (r) => (r.local ? 0 : r.fromDb ? 1 : 2);
  const merged = uniq.filter((row) => {
    if (!(row.kind === 'scenic' || row.kind === 'spot')) return true;
    const bn = entBody(row.name);
    if (!bn) return true;
    const w = srcW(row);
    return !uniq.some((o) => o !== row && srcW(o) < w && entBody(o.name) === bn && kmOf(o, row) < 15);
  });

  /* 有景点时把城市收窄到 4 条 */
  let finalList = merged;
  if (merged.some((r) => r.kind === 'scenic')) {
    let cityN = 0;
    finalList = merged.filter((row) => {
      if (row.kind !== 'city') return true;
      if (cityN >= 4) return false;
      cityN++;
      return true;
    });
  }

  /* 本地景区 → 景点 → 城市 */
  const rank = (r) => ((r.local || r.fromDb) ? 0 : (r.kind === 'scenic' || r.kind === 'spot') ? 1 : 2);
  finalList.sort((a, b) => rank(a) - rank(b));

  const out = { code: '200', list: finalList };
  if (finalList.length) C.cacheWrite(ck, out, 600);
  return out;
}

module.exports = { search };