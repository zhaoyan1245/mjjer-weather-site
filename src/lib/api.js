/* 统一的接口层：所有请求都走同一个聚合接口，参数用 query 区分 */
const ENDPOINT = import.meta.env.VITE_API_BASE || '/api'

/* 位置可以是字符串（"lon,lat" 或城市名），也可以是景点描述对象 */
function locQS(loc) {
  if (!loc) return ''
  if (typeof loc === 'string') return 'location=' + encodeURIComponent(loc)
  let q = 'location=' + encodeURIComponent(loc.loc || '')
  if (loc.lat !== undefined && loc.lat !== null && loc.lat !== '') q += '&lat=' + loc.lat
  if (loc.lon !== undefined && loc.lon !== null && loc.lon !== '') q += '&lon=' + loc.lon
  if (loc.hf) q += '&hf=' + encodeURIComponent(loc.hf)
  if (loc.name) q += '&name=' + encodeURIComponent(loc.name)
  if (loc.scenic) q += '&scenic=' + encodeURIComponent(loc.scenicName || '1')
  if (loc.elev) q += '&elev=' + loc.elev
  return q
}

/* ---------- 本地缓存：刷新不必再打一次接口 ----------
 *  同一份 query 在 TTL 内直接用 localStorage 里的结果；
 *  过期了才回源，回源失败还能拿旧的顶上（最多 24 小时）。
 *  这样 F5 一次最多只发一个 gate 心跳，天气接口全免。
 * ------------------------------------------------------ */
const LS_PREFIX = 'wx:v2:'
const KEEP_MS = 24 * 3600 * 1000
/* 服务端构建指纹：写进每个缓存条目，对不上就当场作废（换代码/换数据都会变） */
const VER_KEY = LS_PREFIX + '__ver'
let curVer = null
try { curVer = localStorage.getItem(VER_KEY) } catch (e) { curVer = null }

function lsPurge() {
  try {
    const dead = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k && k.indexOf(LS_PREFIX) === 0 && k !== VER_KEY) dead.push(k)
    }
    dead.forEach(k => localStorage.removeItem(k))
  } catch (e) { /* 忽略 */ }
}

/* 跟服务端对齐版本：不一致 → 清空本地缓存并返回 true（调用方决定是否重载） */
function syncVer(ver) {
  if (!ver) return false
  let changed = false
  if (curVer && curVer !== ver) { lsPurge(); changed = true }
  curVer = ver
  try { localStorage.setItem(VER_KEY, ver) } catch (e) { /* 忽略 */ }
  return changed
}

function lsRead(k) {
  try {
    const raw = localStorage.getItem(LS_PREFIX + k)
    if (!raw) return null
    const o = JSON.parse(raw)
    if (!o || typeof o.t !== 'number') return null
    if (curVer && o.ver !== curVer) return null   // 版本对不上（含老条目没写 ver）一律不用
    return o
  } catch (e) { return null }
}

function lsWrite(k, v) {
  try {
    localStorage.setItem(LS_PREFIX + k, JSON.stringify({ t: Date.now(), ver: curVer || '', v }))
  } catch (e) { /* 隐私模式 / 超额，忽略 */ }
}

/* 顺手清掉超过 24 小时的旧键，别把 localStorage 撑爆 */
function lsSweep() {
  try {
    const now = Date.now()
    const dead = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key || key.indexOf(LS_PREFIX) !== 0 || key === VER_KEY) continue
      const o = lsRead(key.slice(LS_PREFIX.length))
      if (!o || now - o.t > KEEP_MS) dead.push(key)
    }
    dead.forEach(k => localStorage.removeItem(k))
  } catch (e) { /* 忽略 */ }
}
let swept = false

async function getJSON(qs, signal, ttl = 5 * 60 * 1000) {
  if (!swept) { swept = true; setTimeout(lsSweep, 3000) }

  const cacheKey = qs
  const hit = lsRead(cacheKey)
  /* 还新鲜：直接用，一个请求都不发 */
  if (hit && Date.now() - hit.t < ttl) return hit.v

  let res
  try {
    res = await fetch(ENDPOINT + qs, { signal, cache: 'no-store' })
  } catch (e) {
    if (e && e.name === 'AbortError') throw e
    if (hit) return hit.v                    // 断网：拿旧的顶着
    throw e
  }

  /* 429 = 被限流，交给验证层处理，通过后原样重试一次 */
  if (res.status === 429 && window.WXGate) {
    const ok = await window.WXGate.challenge()
    if (!ok) throw new Error('需要人机验证')
    res = await fetch(ENDPOINT + qs, { signal, cache: 'no-store' })
  }

  if (!res.ok) {
    if (hit) return hit.v                    // 5xx：也别给用户看空白
    throw new Error('HTTP ' + res.status)
  }

  try { syncVer(res.headers.get('X-WX-Build')) } catch (e) { /* 忽略 */ }
  const data = await res.json()
  /* 服务端说「所有源都不可用」时也属于失败：此时宁可用本地过期缓存顶着，
     也不要拿一份全空的天气糊到界面上（用户看到的就是一直转圈 / 空白卡片） */
  const okCode = data && (String(data.code) === '200' || data.hours)
  if (!okCode && hit && hit.v) return Object.assign({}, hit.v, { localStale: true })
  /* code 不是 200 的错误响应不落缓存，避免把失败固化下来 */
  if (data && String(data.code) === '200') lsWrite(cacheKey, data)
  else if (data && data.hours) lsWrite(cacheKey, data)
  return data
}

/* 开机握手：拿到服务端指纹，指纹变了说明刚部署过，本地缓存全作废 */
export async function boot() {
  try {
    const res = await fetch(ENDPOINT + '?ping=1', { cache: 'no-store' })
    if (!res.ok) return false
    const d = await res.json()
    const changed = syncVer(d && d.ver)
    if (!curVer && d && d.ver) { curVer = d.ver; try { localStorage.setItem(VER_KEY, d.ver) } catch (e) {} }
    return changed
  } catch (e) { return false }
}

export const getWeather = (loc, signal) => getJSON('?' + locQS(loc), signal, 5 * 60000)

export const searchCity = (kw, signal) =>
  getJSON('?search=' + encodeURIComponent(kw), signal, 30 * 60000)

/* 拼音联想：纯字母时走本地 pinyin.db，不消耗和风配额，也不用等外网 */
export const searchPinyin = (kw, signal) =>
  getJSON('?py=' + encodeURIComponent(kw), signal, 30 * 60000)

export const getCurve = (loc, signal) =>
  getJSON('?curve=1&' + locQS(loc), signal)

export const getCompare = (loc, signal) =>
  getJSON('?compare=1&' + locQS(loc), signal)

/* AI 融合：三源逐小时（和风 / 华风 / Open-Meteo）→ 一条曲线，模型给校准与结论 */
export const getFused = (loc, signal, nowT) =>
  getJSON('?fused=1&' + locQS(loc) + (nowT != null ? '&nowT=' + nowT : ''), signal, 6 * 60000)

export const getAdvice = (loc, signal) =>
  getJSON('?advice=1&' + locQS(loc), signal, 30 * 60000)

export const getChart = (loc, range, signal) =>
  getJSON('?chart=1&range=' + range + '&' + locQS(loc), signal, 45 * 60000)

/* 降水：和风分钟级 5 分钟 + 和风 72 小时逐小时（气压/云量/湿度/风同源），降雪按海拔订正折算 */
/* 临近降水：5 分钟粒度，本地缓存压到 2 分钟，免得一个刷新把分钟级额度吃穿 */
export const getNowcast = (loc, signal) =>
  getJSON('?' + locQS(loc) + '&nowcast=1', signal, 2 * 60000)
export const getPrecip = (loc, signal) =>
  getJSON('?precip=1&' + locQS(loc), signal, 4 * 60000)

/* 逐小时水文：降水 / 降雪 / 湿度 / 风 / 气压 / 云量（Open-Meteo，海拔订正） */
export const getHydro = (loc, signal) =>
  getJSON('?hydro=1&' + locQS(loc), signal, 15 * 60000)

/* 实况指标：空气质量（CNEMC）+ 紫外线 + 生活指数 */
export const getExtra = (loc, signal) =>
  getJSON('?extra=1&' + locQS(loc), signal, 15 * 60000)

/* 历史距平：本月至今 vs 常年同期（后端 history.js：ERA5、30 年、0.1° 网格缓存 30 天） */
export const getHist = (lat, lon, signal) =>
  getJSON('?hist=1&lat=' + lat + '&lon=' + lon, signal, 24 * 3600000)

/* 景区模式：子景点、太阳时刻、景观概率、观景结论 */
export const getLandscape = (loc, signal) =>
  getJSON('?landscape=1&' + locQS(loc), signal, 8 * 60000)

/* 观景结论单独取：模型推理 1~2 秒，不能拖住首屏 */
export const getScenicAi = (loc, signal) =>
  getJSON('?scenicai=1&' + locQS(loc), signal, 8 * 60000)

/* 单点预警（当前查看地点，置顶横幅用） */
export const getWarn = (loc, signal) => getJSON('?' + locQS(loc) + '&warn=1', signal, 10 * 60000)

/* IP 定位兜底（服务端代理，浏览器定位被拒或超时后用） */
/* 今日访客：不要缓存，每次刷新都算真实一跳 */
export const getVisit = () => getJSON('?visit=1', null, 0)

/* 最近访问：服务端留存（匿名 cookie 识别）。不走 getJSON 缓存，避免旧列表顶掉新记录 */
async function recentCall(action, loc) {
  const qs = '?recent=' + encodeURIComponent(action) + (loc ? '&loc=' + encodeURIComponent(loc) : '')
  const res = await fetch(ENDPOINT + qs, { cache: 'no-store' })
  if (!res.ok) throw new Error('HTTP ' + res.status)
  const data = await res.json()
  return (data && data.recent) || []
}
export const getRecent = () => recentCall('list')
export const removeRecentRemote = (loc) => recentCall('remove', loc)
export const clearRecentRemote = () => recentCall('clear')

export const getIpGeo = (signal, hd, retry) =>
  getJSON('?ipgeo=1' + (hd ? '&hd=1' : '') + (retry ? '&r=1' : ''), signal, hd ? 0 : 6 * 3600000)

/* 坐标 → 「芜湖 · 无为」这样的区县名，用于收藏与列表补名 */
export const getLabels = (locs, signal) => {
  const list = (locs || []).filter(Boolean).slice(0, 8)
  if (!list.length) return Promise.resolve({})
  return getJSON('?label=1&pts=' + encodeURIComponent(list.join('|')), signal, 24 * 3600000)
    .then((d) => (d && d.map) || {})
    .catch(() => ({}))
}