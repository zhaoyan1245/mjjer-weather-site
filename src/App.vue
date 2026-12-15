<script setup>
import { ref, computed, onMounted, onUnmounted, watch } from 'vue'
import SkyLayer from './components/SkyLayer.vue'
import HeaderBar from './components/HeaderBar.vue'
import TabDock from './components/TabDock.vue'
import BackBtn from './components/BackBtn.vue'
import { detectDockMode } from './lib/dockmode.js'
import CurrentPanel from './components/CurrentPanel.vue'
import AdviceCard from './components/AdviceCard.vue'
import HourlyCurve from './components/HourlyCurve.vue'
import PrecipPanel from './components/PrecipPanel.vue'
import DailyGrid from './components/DailyGrid.vue'
import MapPanel from './components/MapPanel.vue'
import FooterNote from './components/FooterNote.vue'
import ScenicPanel from './components/ScenicPanel.vue'
import ShareCard from './components/ShareCard.vue'
import AboutPanel from './components/AboutPanel.vue'
import LedgerPanel from './components/LedgerPanel.vue'
import NowcastBar from './components/NowcastBar.vue'
import TripWindow from './components/TripWindow.vue'
import NationMap from './components/NationMap.vue'
import AnomalyNote from './components/AnomalyNote.vue'
import StarCard from './components/StarCard.vue'
import { ensureCfg, siteIcp, siteUrl } from './lib/mbkey.js'
import MailPanel from './components/MailPanel.vue'
import ComparePanel from './components/ComparePanel.vue'
import FavMenu from './components/FavMenu.vue'
import AlertBar from './components/AlertBar.vue'
import WarningBar from './components/WarningBar.vue'
import WxTip from './components/WxTip.vue'
import BrowserTip from './components/BrowserTip.vue'
import PwaTip from './components/PwaTip.vue'
import { getWeather, getAdvice, getFused, getChart, searchCity, searchPinyin, getLandscape, getScenicAi, getIpGeo, getNowcast,
         getPrecip, getExtra, getWarn, getLabels, boot, getHist, getVisit,
         getRecent, removeRecentRemote, clearRecentRemote } from './lib/api.js'
import { SCENE_OF, NIGHT_ICONS, applyThemeColor } from './lib/theme.js'
import { hhmm, isNightHour } from './lib/date.js'
import { hideBoot } from './lib/boot.js'
import { readFav, writeFav, toFav, dropLegacy, FAV_LIMIT } from './lib/fav.js'
import { readRecent, pushRecent, dropRecent, clearRecent, syncLocal } from './lib/recent.js'

const FALLBACK = '116.40,39.90'   // GPS 与 IP 都定位不到时的兜底：北京

const now = ref(null)
const city = ref('定位中…')
const cityLevel = ref('')   /* 景区等级：5A / 4A …，非景区为空 */
const loading = ref(true)
/* 有面板打开时不要被首屏骨架挡住：直接刷新 /api?v=ledger 这类链接时，定位还没回来，
   骨架优先级比面板高就会一直显示「正在获取天气」 */
const panelOpen = computed(() => aboutOpen.value || ledgerOpen.value || cmpOpen.value || mailOpen.value || nationOpen.value)
const fuseLoading = ref(true)
const err = ref('')
const updated = ref('--:--')
const scene = ref('')
const isNight = ref(isNightHour())
/* 浏览器工具条/状态栏跟着天色走：白天亮蓝、夜里深蓝，场景一变就换。
   必须写在 isNight 之后，否则 immediate 会撞上 TDZ（线上白屏过两次，别挪上去）。 */
watch([isNight, scene], ([n, s]) => applyThemeColor(n, s), { immediate: true })
const srcLabel = ref('')
const degraded = ref(false)
const scenicFallback = ref(false)
const stale = ref(false)
const offlineAt = ref('')   /* 非空 = 正在用本地缓存顶着，值是那份数据的观测时刻 */
const srcPreferred = ref('')
const srcFallback = ref(false)
const srcWarnOff = ref(false)
/* UAPI 兜底：只有实况，没有逐日与云量气压，得在界面上说清楚 */
const partialSrc = ref('')

/* 首选源没拿到数据、退回备用源时，在顶部明说用的是谁 */
const srcWarn = computed(() => {
  if (partialSrc.value === 'uapi') return '和风 / 华风今日额度已用完，当前为 UAPI 备用源（中国气象局公共数据）：有实况与逐日预报，气压 / 云量 / 能见度暂缺'
  if (partialSrc.value === 'openmeteo') return '和风 / 华风今日额度已用完，当前实况与预报来自 Open-Meteo 模式（ECMWF / GFS / CMA），天气现象描述比和风粗一档，气压为海平面气压'
  if (partialSrc.value === 'owm') return '和风 / 华风 / Open-Meteo 均无响应，当前为 OpenWeatherMap 海外格点兜底：现象描述较粗，气压为海平面气压'
  if (partialSrc.value === 'nmc') return '和风 / 华风 / Open-Meteo / OWM 均无响应，当前为中央气象台城市级兜底：实况与 7 天预报来自官网公开接口，气压 / 云量等字段可能缺测'
  if (!srcFallback.value) return ''
  const preferHf = srcPreferred.value === 'huafeng'
  const fromName = preferHf ? '华风爱科' : '和风天气'
  const toName = srcLabel.value || (preferHf ? '和风天气' : '华风爱科')
  /* 彩云在景区排在和风之前，它给的是带地形订正的点位值，不走「按海拔推算」那套 */
  if (toName.indexOf('彩云') >= 0) {
    return preferHf
      ? fromName + '无响应，已切到' + toName + '（景区点位值，带地形订正）'
      : fromName + '无响应，已切到' + toName + '（备用源）'
  }
  if (preferHf) return fromName + '无响应，已切到' + toName + '（备用源）· 山顶先按海拔推算，有景区站实测则直接用'
  return fromName + '无响应，已切到' + toName + '（备用源）'
})

/* 关注地点：只存坐标，天气各自走 wx:v2 缓存（10 分钟内 F5 不发请求） */
dropLegacy()
const favs = ref(readFav())
const recents = ref(readRecent())
const curKey = ref('')

const advice = ref('')
const hours = ref([])
const fuseSummary = ref('')
const fuseConfidence = ref(null)
const fuseAdjusted = ref(0)

/* 降水 / 降雪 / 气压 / 云量 / 湿度 / 风力：一次请求全给（和风 72h + 分钟级） */
const precip = ref(null)
const precipLoading = ref(true)

/* 气象预警（和风 → 12379）：有就置顶 */
const warns = ref([])

/* 空气质量 / 紫外线 / 生活指数 */
const extra = ref(null)
const anomaly = ref(null)
let extraSeq = 0

const gridRanges = [7, 14, 30]
const gridRange = ref(7)
const gridDays = ref([])

const locReady = ref(false)
const landscape = ref(null)
const lsLoading = ref(false)
let lsSeq = 0
const isScenic = ref(false)
/* 后端 landscape 返回的 mode.key：lake / mountain / hill / plain。
   页脚据此决定要不要挂出湖泊专用数据源，城市页不受影响。 */
const isLakeScenic = computed(() => {
  const d = landscape.value
  return !!(d && d.mode && d.mode.key === 'lake')
})
const mapProvider = ref('Mapbox')
const curPos = ref(null)
const trail = ref([])          // 层级面包屑：'搜索结果' / 地点名
const canBack = ref(false)

const paneFlash = ref(false)      // 数据落地时给内容一个轻微上浮，代替整块重挂
const nearby = ref([])            // 定位点 8km 内的景区，后端主接口随裸坐标请求附带
const nearOff = ref([])           // 本次会话里被手动关掉提示的景区名
const nearTip = computed(() => {
  if (isScenic.value || !nearby.value.length) return null
  const list = nearby.value.filter(n => nearOff.value.indexOf(n.name) < 0)
  if (!list.length) return null
  return Object.assign({}, list[0], { more: list.length - 1 })
})
const aboutOpen = ref(false)
const ledgerOpen = ref(false)
const nationOpen = ref(false)
const mailOpen = ref(false)
const curLoc = ref(null)      // 当前地点对象，邮件订阅要用
const nowcast = ref(null)
const cmpOpen = ref(false)
/* 关掉面板回到天气时，雷达图、逐小时曲线、地图容器都要重挂一遍，
   给它一个上浮淡入，别让画面硬生生跳回来 */
/* panelOpen 依赖下面这几个 ref，必须等它们都初始化后才能 watch */
watch(panelOpen, (v, old) => {
  if (v || !old) return
  paneFlash.value = false
  requestAnimationFrame(() => {
    paneFlash.value = true
    setTimeout(() => { paneFlash.value = false }, 360)
  })
})

const searchOpen = ref(false)
const keyword = ref('')
const results = ref([])
const searching = ref(false)

let lastLoc = null
let inflight = null                       // 当前这一轮请求的 AbortController
const spotCache = new Map()               // 景点景观数据缓存（10 分钟），来回切不重复请求
/* 刚点的海拔档位 key：只在等数据这段时间点灯用，数据回来就交给后端 elev 说了算。
   之前高亮完全跟着后端返回的 elev 走，一次切档要重拉天气+景观（实测 4~6 秒），
   这几秒里档位条一动不动，看起来就是「高亮没反应」 */
const tierKey = ref('')
const tierPending = ref(false)          // 切档请求在飞：给被点的格子打待定态
/* 口径闸门：后端把「这个温度属于哪个海拔」写在 now.elevAdj。
   它和当前档位差超过 40 m，说明手里这份还是别的档位的结果（缓存漏维、竞态、链路漏传），
   这时宁可在页面上标出来并屏蔽温度，也不能把山顶的 6℃ 当成山脚的读数。 */
const elevGateMsg = computed(() => {
  const n = now.value
  const want = Number((lastLoc && lastLoc.elev) || 0)
  if (!n || !(want > 0)) return ''
  const adj = Number(n.elevAdj)
  if (!isFinite(adj) || adj <= 0) return ''
  if (Math.abs(adj - want) <= 40) return ''
  return '海拔口径未对齐：当前显示的是 ' + Math.round(adj) + ' m 的结果，正在按 ' + Math.round(want) + ' m 重算'
})
const elevStale = computed(() => !!elevGateMsg.value)
const locMode = ref('')                   // '' | 'gps' | 'ip'
const locTrying = ref(false)
const locTip = ref('正在定位并获取天气…')
const placeLat = ref(null)
const placeLon = ref(null)   // { loc, lat, lon, hf?, name?, scenic? }
/* 当前地点是否在香港境内（含九龙、新界、离岛）。
   香港天文台只发本港天气，内地任何城市和山都不能把它算进数据来源，
   所以页脚那行「数据来源」按这个开关决定要不要列出它。 */
const isHK = computed(() => {
  const la = placeLat.value, lo = placeLon.value
  return la != null && lo != null && la > 22.1 && la < 22.6 && lo > 113.8 && lo < 114.5
})
let debounceTimer = null
let searchSeq = 0
let adviceSeq = 0, fuseSeq = 0, gridSeq = 0, precipSeq = 0
let timer = null
let ncTimer = null

/* ---------- 路由：每次进页面/开搜索/选地点都换一条随机 URL，浏览器返回键即可回上一层 ---------- */
function newToken() {
  const a = 'abcdefghijkmnpqrstuvwxyz23456789'
  let t = ''
  for (let i = 0; i < 9; i++) t += a[Math.floor(Math.random() * a.length)]
  return t
}

function stateQS(st) {
  const q = new URLSearchParams()
  q.set('u', st.u)
  /* 玻璃档位的调试参数要跟着地址栏走：这个函数会整体重写 query，
     不带上的话 ?glass=hi 在启动后就被抹掉，档位也就换不了 */
  const glass = new URLSearchParams(location.search).get('glass')
  if (glass) q.set('glass', glass)
  if (st.view === 'about') q.set('v', 'about')
  if (st.view === 'ledger') q.set('v', 'ledger')
  if (st.view === 'cmp') q.set('v', 'cmp')
  if (st.view === 'nation') q.set('v', 'nation')
  if (st.depth) q.set('d', String(st.depth))
  if (st.kw) q.set('kw', st.kw)
  if (st.loc && locStrOk(st.loc.loc)) {
    q.set('loc', st.loc.loc)
    if (st.loc.name) q.set('name', st.loc.name)
    if (st.loc.hf) q.set('hf', st.loc.hf)
    /* 子景点页要把父景区名写进地址：三个「金顶」只靠 scenic=1 分不清是谁家的，
       刷新或分享出去就会退回「谁名字长算谁」的老毛病 */
    if (st.loc.scenic) q.set('scenic', st.loc.scenicName || '1')
    if (st.loc.elev) q.set('elev', String(st.loc.elev))
    if (st.loc.level) q.set('lv', st.loc.level)
  }
  return '?' + q.toString()
}

function pushRoute(st) {
  const full = Object.assign({ u: newToken() }, st)
  try { history.pushState(full, '', stateQS(full)) } catch (e) { /* 忽略 */ }
  trail.value = full.trail || []
  canBack.value = (full.depth || 0) > 0
}

/* 坐标 → 位置描述对象 */
/* 经纬度是否可用于取天气：必须是有限数、在合法范围内、且不能是 (0,0) 那种空点。
   以前这里直接 Number(x).toFixed(2)，一旦上游给的是 undefined，
   就生成 "NaN,31.30" 这种地址栏快照，刷新、分享、最近记录全都带着走。 */
function okPoint(lon, lat) {
  const lo = Number(lon), la = Number(lat)
  if (!isFinite(lo) || !isFinite(la)) return false
  if (Math.abs(la) > 90 || Math.abs(lo) > 180) return false
  if (la === 0 && lo === 0) return false
  return true
}
function locStrOk(s) {
  const p = String(s || '').split(',')
  return p.length === 2 && okPoint(p[0], p[1])
}

function locOf(lon, lat) {
  if (!okPoint(lon, lat)) return null
  const lo = Number(lon).toFixed(2), la = Number(lat).toFixed(2)
  return { loc: lo + ',' + la, lat: la, lon: lo, hf: '', name: '', scenic: false }
}

/* ---------- 数据 ---------- */
async function loadWarn(location, sig) {
  warns.value = []
  try {
    const j = await getWarn(location, sig)
    warns.value = (j && Array.isArray(j.list)) ? j.list : []
  } catch (e) { /* 预警拿不到不影响主流程 */ }
}

async function load(location, opts) {
  loading.value = true
  err.value = ''
  /* 上一次还没回来的请求直接中止：切山头时连点几下不会排队打架 */
  if (inflight) { try { inflight.abort() } catch (e) { /* 忽略 */ } }
  const ac = new AbortController()
  inflight = ac
  const sig = ac.signal
  try {
    const data = await getWeather(location, sig)
    if (String(data.code) !== '200') {
      err.value = '天气获取失败：' + (data.msg || data.code)
      return
    }
    now.value = data.now
    city.value = (location && location.name) ? location.name : (data.city || '当前位置')
    /* 等级跟着地点走：从景区退回城市时，5A 徽章必须一起消失。
       景区接口回来的等级只在加载完成后补齐（见 loadLandscape），这里先按地点自带值重置 */
    cityLevel.value = (location && location.level) ? String(location.level) : ''
    /* 定位来的地点本身没有名字，后端会反查出「芜湖 · 无为」这类城市名，
       必须回填到 location 上，否则收藏 / 邮件 / 分享卡片里全是「未命名」 */
    lastLoc = (location && !location.name && city.value && city.value !== '当前位置')
      ? Object.assign({}, location, { name: city.value })
      : location
    curLoc.value = lastLoc
    /* 访问轨迹：服务端已记账并回传最新历史，优先用服务端这份；拉不到再落本地镜像 */
    if (lastLoc && lastLoc.loc) {
      if (Array.isArray(data.recent) && data.recent.length) {
        recents.value = data.recent; syncLocal(data.recent)
      } else {
        pushRecent(lastLoc); recents.value = readRecent()
      }
    }
    curKey.value = (location && location.loc) || ''
    curPos.value = { lat: location.lat, lon: location.lon }
    locReady.value = true
    placeLat.value = location && location.lat !== '' ? Number(location.lat) : null
    placeLon.value = location && location.lon !== '' ? Number(location.lon) : null
    if (opts && opts.history) { /* 由调用方自行 pushRoute */ }
    updated.value = hhmm(data.now.obsTime)
    scene.value = SCENE_OF[data.now.icon] || 'cloudy'
    // 图标自带昼夜信息：moon* 判夜、sun* 判昼，中性图标不改
    if (NIGHT_ICONS.includes(data.now.icon)) isNight.value = true
    else if (String(data.now.icon).indexOf('sun') === 0) isNight.value = false

    loadWarn(location, sig)
    srcLabel.value = data.source === 'huafeng' ? '华风爱科'
      : data.source === 'uapi' ? 'UApiPro'
      : data.source === 'openmeteo' ? 'Open-Meteo'
      : data.source === 'owm' ? 'OpenWeatherMap'
      : data.source === 'nmc' ? '中央气象台'
      : data.source === 'hko' ? '香港天文台'
      : data.source === 'caiyun' ? '彩云天气'
      : '和风天气'
    degraded.value = !!data.degraded
    srcPreferred.value = data.preferred || (data.source === 'huafeng' ? 'huafeng' : 'qweather')
    srcFallback.value = !!data.fallback
    partialSrc.value = data.partial || ''
    if (!data.fallback && !data.partial) srcWarnOff.value = false
    scenicFallback.value = !!data.scenicFallback
    stale.value = !!(data.stale || data.localStale)
    /* 断网 / 上游全挂时 api.js 会拿 localStorage 里的旧数据顶上，并打 localStale。
       这里必须显式告诉用户「这是几点的数据」，否则旧数据看起来和实时一样，比空白更危险 */
    offlineAt.value = data.localStale ? hhmm(data.now && data.now.obsTime) : ''

    /* 内容轻微上浮一下，表示“这一屏是新的” */
    paneFlash.value = false
    requestAnimationFrame(() => {
      paneFlash.value = true
      setTimeout(() => { paneFlash.value = false }, 360)
    })

    /* 换了地点（不是同景区内换档）就不再保留上一次的待定档位 */
    if (!(opts && opts.sameScenic)) tierKey.value = ''
    isScenic.value = !!(location && location.scenic)
    /* 定位点附近有景区时后端会带 nearby；进了景区页就不再提示，避免自己指自己 */
    nearby.value = (!isScenic.value && Array.isArray(data.nearby)) ? data.nearby : []
    if (isScenic.value) { loadLandscape(location) } else { landscape.value = null; lsSeq++ }

    /* 同一个景区里换山峰：出行建议不变，跳过；但逐日预报按海拔订正过，
       换了海拔就必须重拉，否则 1600 m 的峡谷会一直显示 1860 m 山顶的气温 */
    if (!(opts && opts.sameScenic)) loadAdvice(sig)
    const nowElev = String((location && location.elev) || 0)
    if (!(opts && opts.sameScenic) || nowElev !== gridElev) {
      gridElev = nowElev
      loadGrid(gridRange.value, 1, sig)
    }
    loadFused(sig)
    loadPrecip(sig)
    loadExtra(sig)
    loadNowcast(sig)
    loadAnomaly(sig)
  } catch (e) {
    if (e && e.name === 'AbortError') return          // 主动取消，不算错误
    err.value = '网络请求失败，请检查网络后重试'
  } finally {
    if (inflight === ac) { loading.value = false; locTrying.value = false; hideBoot() }
  }
}

async function loadAdvice(sig) {
  if (!lastLoc) return
  const seq = ++adviceSeq
  try {
    const j = await getAdvice(lastLoc, sig)
    if (seq !== adviceSeq) return
    advice.value = j && String(j.code) === '200' ? j.text : ''
  } catch (e) { if (seq === adviceSeq) advice.value = '' }
}

/* 临近降水：独立请求，失败就隐藏这一条，绝不影响主天气 */
async function loadNowcast(sig) {
  if (!lastLoc) return
  try {
    const j = await getNowcast(lastLoc, sig)
    nowcast.value = j && String(j.code) === '200' ? j : null
  } catch (e) { nowcast.value = null }
}

async function loadFused(sig) {
  if (!lastLoc) return
  const seq = ++fuseSeq
  fuseLoading.value = true
  try {
    const j = await getFused(lastLoc, sig, now.value && now.value.temp != null ? now.value.temp : null)
    if (seq !== fuseSeq) return
    hours.value = j && j.hours ? j.hours : []
    fuseSummary.value = (j && j.summary) || ''
    fuseConfidence.value = (j && j.confidence !== undefined && j.confidence !== null) ? j.confidence : null
    fuseAdjusted.value = (j && j.adjusted) || 0
  } catch (e) {
    if (seq === fuseSeq) { hours.value = []; fuseSummary.value = '' }
  } finally {
    if (seq === fuseSeq) fuseLoading.value = false
  }
}

async function loadPrecip(sig) {
  if (!lastLoc) return
  const seq = ++precipSeq
  precipLoading.value = true
  const loc = lastLoc
  try {
    const j = await getPrecip(loc, sig)
    if (seq !== precipSeq) return
    precip.value = j && String(j.code) === '200' ? j : null
  } catch (e) {
    if (e && e.name === 'AbortError') return
    if (seq === precipSeq) precip.value = null
  } finally {
    if (seq === precipSeq) precipLoading.value = false
  }
}

/* 历史距平：后端要打两次 archive（当下 30 天 + 十年基线），慢，绝不进首屏关键路径 */
let anomSeq = 0
async function loadAnomaly(sig) {
  if (!curLoc.value || curLoc.value.lat == null) return
  const seq = ++anomSeq
  const lat = curLoc.value.lat, lon = curLoc.value.lon
  try {
    const j = await getHist(lat, lon, sig)
    if (seq !== anomSeq) return
    anomaly.value = (j && String(j.code) === '200') ? j : null
  } catch (e) {
    if (seq === anomSeq) anomaly.value = null
  }
}

async function loadExtra(sig) {
  if (!lastLoc) return
  const seq = ++extraSeq
  const loc = lastLoc
  try {
    const j = await getExtra(loc, sig)
    if (seq !== extraSeq) return
    extra.value = j && String(j.code) === '200' ? j : null
  } catch (e) {
    if (e && e.name === 'AbortError') return
    if (seq === extraSeq) extra.value = null
  }
}

async function loadLandscape(location) {
  const seq = ++lsSeq
  const key = (location.name || '') + '@' + (location.elev || 0)
  const hit = spotCache.get(key)
  if (hit && Date.now() - hit.t < 600000) {
    landscape.value = hit.v                      // 来回切山头直接出，无闪白
    tierPending.value = false
    if (!cityLevel.value && hit.v && hit.v.scenic && hit.v.scenic.level) cityLevel.value = hit.v.scenic.level
    lsLoading.value = false
    quietAi(location, hit.v)
    return
  }
  lsLoading.value = true
  try {
    const j = await getLandscape(location, inflight ? inflight.signal : undefined)
    if (seq !== lsSeq) return
    if (seq !== lsSeq) return
    landscape.value = j && String(j.code) === '200' ? j : null
    if (landscape.value) {
      /* 直接打开分享链接时 URL 里没有等级，用接口回来的补上 */
      const lv = landscape.value.scenic && landscape.value.scenic.level
      if (lv && !cityLevel.value) cityLevel.value = lv
      spotCache.set(key, { v: landscape.value, t: Date.now() })
      quietAi(location, landscape.value)
    }
  } catch (e) {
    if (e && e.name === 'AbortError') return
    if (seq === lsSeq) landscape.value = null
  } finally {
    if (seq === lsSeq) { lsLoading.value = false; tierPending.value = false }
  }
}

/* 观景结论单独回来：模型推理 1~2 秒，不能挡住日出与概率面板 */
const aiCache = new Map()
async function quietAi(location, data) {
  const key = (location.name || '') + '@' + (location.elev || 0)
  if (aiCache.has(key)) { if (data && !data.ai) data.ai = aiCache.get(key); return }
  if (data && data.ai) { aiCache.set(key, data.ai); return }
  try {
    const j = await getScenicAi(location)
    if (j && String(j.code) === '200' && j.text) {
      aiCache.set(key, j.text)
      if (landscape.value && lastLoc && (lastLoc.name || '') === (location.name || '')) {
        landscape.value.ai = j.text
      }
    }
  } catch (e) { /* 拿不到就不显示 */ }
}

/* 子景点切换：坐标与海拔都换成观景点自己的 */
let scenicRoot = null
function pickSpot(sp) {
  if (!sp) return
  const sc0 = landscape.value && landscape.value.scenic
  const parentScenic = sc0 ? (sc0.scenic || sc0.name || '') : ''
  /* 记住“景区整体”那一层，景点页才能一键退回去 */
  if (lastLoc && lastLoc.scenic && (!lastLoc.scenicName || lastLoc.scenicName === lastLoc.name)) {
    scenicRoot = Object.assign({}, lastLoc)
  }
  /* 坐标缺项时不能 toFixed——会得到 "NaN"，写进 URL 就再也点不回去了 */
  const pt = locOf(sp.lon, sp.lat)
  if (!pt) return
  const lon = pt.lon, lat = pt.lat
  /* 华风点位原本就能覆盖整个景区，切景点时沿用，才能走“点位实测 + 海拔差”的订正 */
  const hfKey = (lastLoc && lastLoc.hf) ||
                (landscape.value && landscape.value.scenic && landscape.value.scenic.hf) || ''
  const loc = { loc: lon + ',' + lat, lat: lat, lon: lon, hf: hfKey, name: sp.name, scenic: true,
                scenicName: parentScenic, elev: sp.elev,
                /* 山峰之间切换时等级要跟着继承，否则 5A 会在一级级下钻里丢掉 */
                level: (lastLoc && lastLoc.level) || cityLevel.value || '' }
  /* 乐观 UI：先高亮被点的那座山，数据到了再替换，避免“点了没反应” */
  if (landscape.value && landscape.value.scenic) {
    landscape.value = Object.assign({}, landscape.value,
      { scenic: Object.assign({}, landscape.value.scenic, { spot: sp.name }) })
  }
  if (window.scrollY > 240) { try { window.scrollTo({ top: 0, behavior: 'auto' }) } catch (e) { /* 忽略 */ } }
  const parent = parentScenic
  const baseTrail = trail.value.filter(t => t !== sp.name)
  pushRoute({
    view: 'place',
    depth: (trail.value.length || 0) + 1,
    trail: (parent && baseTrail.indexOf(parent) < 0 ? baseTrail.concat(parent) : baseTrail).concat(sp.name),
    loc: loc
  })
  load(loc, { sameScenic: true })
}

/* 只把当前这条历史的 elev 换掉，不动 depth/trail，也不新增历史条目 */
function syncRouteElev(elev) {
  try {
    const st = history.state
    if (!st || !st.loc) return
    const next = Object.assign({}, st, { loc: Object.assign({}, st.loc, { elev: Number(elev) }) })
    history.replaceState(next, '', stateQS(next))
  } catch (e) { /* 忽略 */ }
}

/* 海拔档位切换：坐标、名字都不变，只把 elev 换成所选档位再取一次数。
   不能复用它 pickSpot——景点切换会改面包屑、把名字写进 URL；
   这里保持「同一个景区、只是看哪个高度」，所以不推路由。 */
function pickTier(key, elev) {
  const sc = landscape.value && landscape.value.scenic
  if (!sc || !(Number(elev) > 0)) return
  tierKey.value = String(key || '')
  const pt = locOf(sc.lon, sc.lat)
  if (!pt) return
  tierPending.value = true
  /* 兜底：请求半路失败（getWeather 先挂）时 loadLandscape 不会跑，
     待定态就会一直扫光。12 秒后无条件收掉，宁可少个过渡也不能卡在那 */
  clearTimeout(pickTier._t)
  pickTier._t = setTimeout(() => { tierPending.value = false }, 12000)
  /* 档位写回当前 URL（replace 不新增历史）：不写的话刷新/分享会退回进景区时那一档，
     实测点完山脚、URL 里还是 elev=1860 */
  syncRouteElev(Number(elev))
  const lon = pt.lon, lat = pt.lat
  const name = sc.scenic || sc.name || ''
  const loc = {
    loc: lon + ',' + lat, lat: lat, lon: lon, hf: sc.hf || '',
    name: name, scenic: true, scenicName: name,
    elev: Number(elev),
    level: cityLevel.value || sc.level || ''
  }
  load(loc, { sameScenic: true })
}

function backToScenic() {
  const sc = landscape.value && landscape.value.scenic
  if (!sc) return
  tierKey.value = ''
  const name = sc.scenic || sc.name || ''
  let root = scenicRoot
  if (!root) {
    const pt = locOf(sc.lon, sc.lat)
    if (!pt) return
    const lon = pt.lon, lat = pt.lat
    root = { loc: lon + ',' + lat, lat: lat, lon: lon, hf: sc.hf || '', name: name,
             scenic: true, scenicName: name, elev: sc.baseElev || sc.elev || 0 }
  }
  /* 面包屑截断回景区那一层，别留下 "西海大峡谷 › 黄山风景区" 这种倒挂 */
  const idx = trail.value.lastIndexOf(name)
  const tr = idx >= 0 ? trail.value.slice(0, idx + 1)
    : trail.value.filter(t => t !== name).concat(name)
  pushRoute({ view: 'place', depth: (trail.value.length || 0) + 1, trail: tr, loc: root })
  if (window.scrollY > 240) { try { window.scrollTo({ top: 0, behavior: 'auto' }) } catch (e) { /* 忽略 */ } }
  load(root, { sameScenic: true })
}

const shareRef = ref(null)
/* 分享卡片：只在这里拼装一份纯数据，渲染逻辑全在 lib/sharecard.js 里，页面结构不受影响 */
function openShare() {
  if (!now.value) return
  const land = landscape.value || null
  const sc = land && land.scenic
  const subParts = []
  if (sc) {
    /* 整体页的景区名与标题重复，就不放进副标了；只有具体景点才补 */
    if (sc.spot) subParts.push(sc.spot)
    if (sc.elev) subParts.push(sc.elev + ' m')
    if (isScenic.value) subParts.push(sc.spot ? (sc.scenic || '景观模式') : '景观模式')
  } else if (lastLoc && lastLoc.elev > 0) {
    subParts.push(lastLoc.elev + ' m')
  }
  /* 四格内容按场景选：景区看日出与观景分，普通城市看体感与能见度，避免出现两个 "--" 空格 */
  const stats = []
  if (land && land.sun && land.sun.rise) {
    stats.push({ label: '日出', value: land.sun.rise, note: '日落 ' + (land.sun.set || '--') })
  } else {
    stats.push({ label: '体感', value: (now.value.feelsLike != null ? now.value.feelsLike + '°' : '--'), note: '实时体感' })
  }
  if (land && land.score !== undefined && land.score !== null) {
    stats.push({ label: '观景评分', value: String(land.score), note: land.level || '' })
  } else {
    stats.push({ label: '能见度', value: (now.value.vis != null ? Number(now.value.vis).toFixed(Number(now.value.vis) < 1 ? 1 : 0) + ' km' : '--'), note: '水平能见度' })
  }
  stats.push({ label: '湿度', value: (now.value.humidity != null ? now.value.humidity + '%' : '--'), note: '相对湿度' })
  stats.push({
    label: '风力',
    value: ((now.value.windDir || '') + ' ' + (now.value.windScale || '')).trim() + '级',
    note: ''
  })

  if (shareRef.value) {
    /* 卡片二维码里放的是"打开同款天气"的短链，只带地点，避免 URL 过长导致码太密 */
    /* 站点地址：部署者配了 SITE_URL 就用它，没配就用当前域名——
       源码里不留死域名，别人 fork 出去也不会有本站的链接 */
    const base = (siteUrl.value || (typeof location !== 'undefined' ? location.origin : '')).replace(/\/+$/, '')
    let link = base + '/'
    if (lastLoc && lastLoc.loc) {
      /* 二维码容量有限：只带 token 与坐标，景点名由服务端反查，码点阵不会过密 */
      const q = new URLSearchParams()
      q.set('u', newToken())
      q.set('loc', String(lastLoc.loc))
      link += '?' + q.toString()
    }
    shareRef.value.open({
      link: link,
      stats: stats,
      place: city.value || (lastLoc && lastLoc.name) || '当前位置',
      sub: subParts.join(' · '),
      now: Object.assign({}, now.value),
      sun: (land && land.sun) ? { rise: land.sun.rise, set: land.sun.set } : {},
      land: land ? { score: land.score, level: land.level } : {},
      updated: updated.value,
      night: isNight.value
    })
  }
}

let gridElev = null   // 当前逐日数据是按哪个海拔拉的
async function loadGrid(range, retry = 1, sig) {
  if (range) gridRange.value = range
  if (!lastLoc) return
  const seq = ++gridSeq
  try {
    const j = await getChart(lastLoc, gridRange.value, sig)
    if (seq !== gridSeq) return
    gridDays.value = j && j.days ? j.days : []
    // 上游偶发返回空数组时补一次，避免整块格子空着
    if (!gridDays.value.length && retry > 0) {
      setTimeout(() => { if (seq === gridSeq) loadGrid(null, retry - 1) }, 800)
    }
  } catch (e) { if (seq === gridSeq) gridDays.value = [] }
}

/* ---------- 定位：GPS → IP 兜底 → 芜湖兜底，三级降级 ---------- */
function gpsPos(timeout, high) {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) { reject(new Error('no-geo')); return }
    let done = false
    const t = setTimeout(() => { if (!done) { done = true; reject(new Error('timeout')) } }, timeout)
    navigator.geolocation.getCurrentPosition(
      p => { if (done) return; done = true; clearTimeout(t); resolve(p) },
      e => { if (done) return; done = true; clearTimeout(t); reject(e) },
      // 首次求快：省电模式 + 复用 10 分钟内缓存；精修再开高精度
      { enableHighAccuracy: !!high, timeout, maximumAge: high ? 30000 : 600000 }
    )
  })
}

/* 两点间距离（米），用于判断精修结果是否值得重载 */
function metersOf(a, b) {
  const R = 6371000, rad = Math.PI / 180
  const dLat = (b.lat - a.lat) * rad
  const dLon = (b.lon - a.lon) * rad
  const s = Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(s))
}

/* 首屏已用粗定位开出来了，后台再要一次高精度：
   拿到更准的点且位移超过 1.5 公里、用户还停在定位首页时才静默换掉，否则什么都不做 */
function refineGps(home) {
  if (!navigator.geolocation) return
  let watchId = null, settled = false
  const stop = () => { if (watchId !== null) { navigator.geolocation.clearWatch(watchId); watchId = null } }
  const timer = setTimeout(() => { if (!settled) { settled = true; stop() } }, 15000)
  try {
    watchId = navigator.geolocation.watchPosition(
      (p) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        stop()
        const lat = p.coords.latitude, lon = p.coords.longitude
        if (!isFinite(lat) || !isFinite(lon)) return
        const moved = metersOf({ lat: home.lat, lon: home.lon }, { lat, lon })
        if (moved < 1500) return
        // 用户已经切走（进了搜索页或别的城市）就别抢他的画面
        if (lastLoc !== homeLoc || canBack.value) return
        const next = locOf(lon, lat)
        if (!next) return
        homeLoc = next
        locTip.value = '定位已精修，正在刷新…'
        load(next)
      },
      () => { settled = true; clearTimeout(timer); stop() },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 }
    )
  } catch (e) { clearTimeout(timer); stop() }
}

/* IP 定位：只问自家后端，绝不把浏览器直连到境外 IP 库——ip-api/ipwho/ipapi.co 这些域名
   在国内经常打不开（还会把访客 IP 白送出去），真连上也是慢几秒的转圈。
   第一次拿不到就隔 700ms 再问一次自家接口（换缓存键，避免读到同一个空结果）。 */
async function ipPos(hd) {
  for (let i = 0; i < 2; i++) {
    try {
      const ctl = new AbortController()
      const tid = setTimeout(() => ctl.abort(), i === 0 ? 4500 : 5000)
      const j = await getIpGeo(ctl.signal, hd, i > 0)
      clearTimeout(tid)
      const lat = Number(j && j.lat), lon = Number(j && j.lon)
      if (isFinite(lat) && isFinite(lon) && lat !== 0 && lon !== 0) {
        /* 后端会用区划库把坐标钉到市/县中心，name 就是那里的地名 */
        return { lat, lon, name: j.name || j.city || '', adcode: j.adcode || '', fixed: !!j.fixed }
      }
    } catch (e) { /* 第二轮再试；两轮都失败就交给北京兜底 */ }
    if (i === 0) await new Promise((r) => setTimeout(r, 700))
  }
  return null
}

/* hd=true：用户手点定位，IP 兜底时允许花积分换区县级精度；自动定位不开 */
async function locate(hd) {
  loading.value = true
  err.value = ''
  locTrying.value = true

  /* 第一级：GPS。Chrome 的 timeout 只在授权后才计时，用户把授权弹窗晾着就会一直挂着，
     所以这里用自己的硬超时兜住，到点就走 IP，不等用户点“允许”。 */
  locTip.value = '正在请求定位权限…'
  /* 已明确拒绝就别白等，直接走 IP；prompt 状态才等满 8 秒 */
  try {
    const perm = navigator.permissions ? await navigator.permissions.query({ name: 'geolocation' }) : null
    if (perm && perm.state === 'denied') throw new Error('denied')
  } catch (e) { /* 老浏览器没有 permissions API，照常尝试 */ }
  try {
    const p = await gpsPos(6000)
    /* 有的浏览器/系统在“定位已授权但拿不到真实坐标”时会回一个缺项或 null 的 coords，
       直接 toFixed 就会变成 NaN 写进地址栏，所以这一步必须自己验一遍 */
    const hp = locOf(p.coords.longitude, p.coords.latitude)
    if (!hp) throw new Error('bad-coords')
    locMode.value = 'gps'
    homeLoc = hp
    locTip.value = '正在获取天气…'
    load(homeLoc)
    refineGps({ lat: Number(p.coords.latitude), lon: Number(p.coords.longitude) })
    return
  } catch (e) { /* 拒绝授权 / 超时 / 无 GPS / 坐标缺项，继续降级 */ }

  /* 第二级：IP 定位。先走自己服务器（国内可达），再试浏览器直连 */
  locTip.value = '定位未响应，改用网络定位…'
  try {
    const ip = await ipPos(hd)
    const hp = ip ? locOf(ip.lon, ip.lat) : null
    if (hp) {
      locMode.value = 'ip'
      homeLoc = hp
      /* 网络定位只到城市一级，明说清楚，别让人以为定位到了自己楼下 */
      locTip.value = ip.name ? ('网络定位到' + ip.name + '，想要更准可点定位按钮') : '正在获取天气…'
      load(homeLoc)
      return
    }
  } catch (e) { /* 继续降级 */ }

  /* 第三级：北京兜底，先把页面开出来，用户随时可以点定位重来 */
  locMode.value = 'fallback'
  homeLoc = locOf(FALLBACK.split(',')[0], FALLBACK.split(',')[1])
  locTip.value = '定位失败，先显示北京天气…'
  load(homeLoc)
}

function useFallback() {
  locMode.value = 'fallback'
  homeLoc = locOf(FALLBACK.split(',')[0], FALLBACK.split(',')[1])
  locTip.value = '正在获取天气…'
  load(homeLoc)
}

/* ---------- 搜索 ---------- */
function openNation() {
  if (nationOpen.value) { closeNation(); return }
  nationOpen.value = true
  aboutOpen.value = false
  ledgerOpen.value = false
  cmpOpen.value = false
  mailOpen.value = false
  searchOpen.value = false
  pushRoute({ view: 'nation', depth: (trail.value.length || 0) + 1, trail: trail.value.concat('全国天气') })
}

function closeNation() {
  if (!nationOpen.value) return
  nationOpen.value = false
  if (canBack.value) { history.back(); return }
  trail.value = trail.value.slice(0, -1)
  canBack.value = trail.value.length > 0
}

/* 全国图里点了一个位置：关面板，直接把这一格当定位加载 */
function pickNation(p) {
  if (!p) return
  const loc = locOf(p.lon, p.lat)
  if (!loc) return
  nationOpen.value = false
  lastLoc = loc
  cityLevel.value = ''
  /* 面包屑最后一层换成具体县名：全国图点哪，标题就落到哪个县 */
  const base = trail.value.slice()
  if (base.length && base[base.length - 1] === '全国天气') base.pop()
  const parts = String(p.place || '').split(' · ').filter(Boolean)
  const label = parts.length >= 2 ? parts.slice(-2).join(' ') : (parts[0] || '选中的位置')
  const st = {
    u: newToken(), view: 'place',
    depth: base.length + 1,
    trail: base.concat(label),
    loc: loc,
  }
  pushRoute(st)
  history.replaceState(st, '', stateQS(st))
  load(loc)
}

function openAbout() {
  if (aboutOpen.value) { closeAbout(); return }
  aboutOpen.value = true
  ledgerOpen.value = false
  searchOpen.value = false
  pushRoute({ view: 'about', depth: (trail.value.length || 0) + 1, trail: trail.value.concat('关于') })
}

function openLedger() {
  if (ledgerOpen.value) { closeLedger(); return }
  ledgerOpen.value = true
  aboutOpen.value = false
  nationOpen.value = false
  cmpOpen.value = false
  mailOpen.value = false
  searchOpen.value = false
  pushRoute({ view: 'ledger', depth: (trail.value.length || 0) + 1, trail: trail.value.concat('准确率看板') })
}

function closeLedger() {
  if (!ledgerOpen.value) return
  ledgerOpen.value = false
  if (canBack.value) { history.back(); return }
  trail.value = trail.value.slice(0, -1)
  canBack.value = trail.value.length > 0
}

function openCmp() {
  if (cmpOpen.value) { cmpOpen.value = false; goBack(); return }
  aboutOpen.value = false
  ledgerOpen.value = false
  nationOpen.value = false
  mailOpen.value = false
  searchOpen.value = false
  cmpOpen.value = true
  pushRoute({ view: 'cmp', depth: (trail.value.length || 0) + 1, trail: trail.value.concat('地点对比') })
}

function closeCmp() {
  if (!cmpOpen.value) return
  cmpOpen.value = false
  goBack()
}

function openMail() {
  aboutOpen.value = false
  ledgerOpen.value = false
  nationOpen.value = false
  searchOpen.value = false
  cmpOpen.value = false
  mailOpen.value = true
}

function closeMail() {
  mailOpen.value = false
}

function closeAbout() {
  if (!aboutOpen.value) return
  aboutOpen.value = false
  if (canBack.value) { history.back(); return }
  trail.value = trail.value.slice(0, -1)
  canBack.value = trail.value.length > 0
}

/* 一键回定位首页：状态直接替换，不留在历史栈里叠层级 */
function goHomeFromAnywhere() {
  aboutOpen.value = false
  ledgerOpen.value = false
  const homeSt = { view: 'home', u: newToken(), depth: 0, trail: ['当前位置'] }
  try { history.replaceState(homeSt, '', stateQS(homeSt)) } catch (e) { /* 忽略 */ }
  goHome()
}

function toggleSearch() {
  if (!searchOpen.value) {
    searchOpen.value = true
    pushRoute({ view: 'search', depth: (trail.value.length || 0) + 1, trail: trail.value.concat('搜索'), kw: keyword.value || '' })
  } else {
    closeSearch()
  }
}

function closeSearch() {
  if (!searchOpen.value) return
  searchOpen.value = false
  keyword.value = ''
  results.value = []
  if (canBack.value) { history.back(); return }
  trail.value = trail.value.slice(0, -1)
  canBack.value = trail.value.length > 0
}

function clearKw() { keyword.value = ''; results.value = [] }

function onInput() {
  clearTimeout(debounceTimer)
  const q = keyword.value.trim()
  if (!q) { results.value = []; searching.value = false; return }
  searching.value = true
  debounceTimer = setTimeout(async () => {
    const seq = ++searchSeq
    try {
      /* 纯字母先查拼音索引：全拼 huangshan、简拼 hs 都能直接出景区。
         带汉字的照旧走 searchCity（和风 + 景区库），两条路互不影响。 */
      const data = /^[a-z]{2,24}$/i.test(q) ? await searchPinyin(q) : await searchCity(q)
      if (seq !== searchSeq) return
      results.value = data.list || []
    } catch (e) {
      if (seq === searchSeq) results.value = []
    } finally {
      if (seq === searchSeq) searching.value = false
    }
  }, 260)
}

function pick(r) {
  keyword.value = ''
  results.value = []
  searchOpen.value = false
  const pt = locOf(r.lon, r.lat)
  if (!pt) { locTip.value = '这个地点暂时没有可用坐标，换个名字再搜一下'; return }
  city.value = r.name
  const lon = pt.lon
  const lat = pt.lat
  const loc = {
    loc: lon + ',' + lat,
    lat: lat,
    lon: lon,
    hf: r.hf || '',
    name: r.name,
    scenic: r.kind === 'scenic' || r.kind === 'spot',
    scenicName: r.scenicName || (r.kind === 'scenic' ? r.name : ''),
    elev: r.elev || 0,
    level: r.level || '',
  }
  cityLevel.value = loc.level
  lastLoc = loc
  /* 搜索结果选点：用 place 顶替历史栈里的「搜索」条目。
     否则栈会是 定位页 → 搜索 → 地点，返回要按两次、面包屑还多挂一层「搜索」。 */
  const cleanTrail = trail.value.filter(t => t !== '搜索')
  const pst = {
    u: newToken(), view: 'place',
    depth: (cleanTrail.length || 1) + 1,
    trail: cleanTrail.concat(r.name),
    loc: loc,
  }
  try { history.replaceState(pst, '', stateQS(pst)) } catch (e) { /* 忽略 */ }
  trail.value = pst.trail
  canBack.value = true
  load({
    loc: lon + ',' + lat,
    lat: lat,
    lon: lon,
    hf: r.hf || '',
    name: r.name,
    scenic: r.kind === 'scenic' || r.kind === 'spot',
    scenicName: r.scenicName || (r.kind === 'scenic' ? r.name : ''),
    elev: r.elev || 0,
  })
}

/* ---------- 最近访问记录 ---------- */
function pickRecent(r) {
  pick({
    name: r.name, lon: r.lon, lat: r.lat, hf: r.hf,
    kind: r.scenic ? 'scenic' : 'city',
    scenicName: r.scenic ? r.name : '',
    elev: r.elev || 0, level: r.level || '',
  })
}
async function removeRecent(loc) {
  try {
    const list = await removeRecentRemote(loc)
    recents.value = list; syncLocal(list)
  } catch (e) {
    dropRecent(loc); recents.value = readRecent()
  }
}
async function clearRecentList() {
  try {
    const list = await clearRecentRemote()
    recents.value = list; syncLocal(list)
  } catch (e) {
    clearRecent(); recents.value = []
  }
}

/* ---------- 「你在 XX 附近」提示条 ---------- */
/* 不走 pick()：那个是给搜索结果用的，靠 replaceState 顶掉「搜索」条目。
   从定位首页点进来必须压一层新历史，否则「返回」没地方可回 */
function enterNearby(n) {
  if (!n) return
  haptic(6)
  const pt = locOf(n.lon, n.lat)
  if (!pt) return
  const lon = pt.lon, lat = pt.lat
  const loc = {
    loc: lon + ',' + lat, lat, lon, hf: '',
    name: n.name, scenic: true, scenicName: n.name,
    elev: n.elev || 0, level: n.level || '',
  }
  searchOpen.value = false
  lastLoc = loc
  city.value = loc.name
  cityLevel.value = loc.level
  pushRoute({ view: 'place', depth: 1, trail: ['当前位置', n.name], loc })
  load(loc)
}
function nearSkip(name) {
  if (!name) return
  if (nearOff.value.indexOf(name) < 0) nearOff.value = nearOff.value.concat(name)
}
function distTxt(km) {
  const d = Number(km)
  if (!isFinite(d)) return ''
  return d < 1 ? '就在定位点' : '约 ' + d + ' km'
}

/* ---------- 关注地点 ---------- */
function pickFav(it, opts) {
  /* 老收藏里可能存过 NaN 坐标：stateQS 虽不会再把它写进地址栏，
     但直接 load 仍会打一串 BAD_LOCATION 请求，这里挡在最前面 */
  if (!locStrOk(it && it.loc)) { locTip.value = '这个收藏的坐标已失效，请重新搜索后收藏'; return }
  const loc = { loc: it.loc, lat: it.lat, lon: it.lon, hf: it.hf || '', name: it.name,
                scenic: !!it.scenic, scenicName: it.scenicName || '', elev: it.elev || 0,
                level: it.level || '' }
  const st = { view: 'place', depth: 1, trail: ['当前位置', loc.name], loc: loc }
  lastLoc = loc
  city.value = loc.name
  searchOpen.value = false
  haptic(6)
  if (opts && opts.replace) {
    /* 左右滑动换城市：不进历史栈，否则滑几次面包屑就堆成一条链 */
    const full = Object.assign({ u: newToken() }, st)
    try { history.replaceState(full, '', stateQS(full)) } catch (e) { /* 忽略 */ }
    trail.value = full.trail
    canBack.value = true
  } else {
    pushRoute({ view: 'place', depth: (trail.value.length || 0) + 1, trail: trail.value.concat(loc.name), loc: loc })
  }
  load(loc)
}

/* 「芜湖 · 无为」压成「芜湖·无为」；景点名带上景区，才看得出是第几层 */
function squashName(n) {
  return String(n || '').replace(/\s*[·•]\s*/g, '·').replace(/\s+/g, '').trim()
}
function favNameOf(loc) {
  if (!loc) return ''
  let n = squashName(loc.name)
  const sc = squashName(String(loc.scenicName || '').replace(/风景区|景区/g, ''))
  /* 三级景点（光明顶）单独存会和「黄山风景区」看起来平级，补上前缀 */
  if (loc.scenic && sc && n && n !== sc && !n.startsWith(sc)) n = sc + '·' + n
  return n
}

async function addFav() {
  if (!lastLoc) return
  let nm = favNameOf(lastLoc)
  if (!nm || nm === '未命名') {
    const cf = squashName(city.value)
    if (cf && cf !== '定位中…' && cf !== '当前位置') nm = cf
  }
  /* 还是没有名字（纯坐标进来、后端也没反查出城市）就先问一次，别直接存「未命名」 */
  if (!nm || nm === '未命名') {
    const map = await getLabels([lastLoc.loc])
    if (map && map[lastLoc.loc]) nm = squashName(map[lastLoc.loc])
  }
  if (!nm || nm === '未命名') nm = '坐标 ' + String(lastLoc.loc || '').replace(',', ', ')
  const f = toFav(Object.assign({}, lastLoc, { name: nm }))
  if (!f) return
  /* 同一地点可能因为坐标精度不同存成两份，名字相同就当成同一个 */
  const list = favs.value.filter(x => x.loc !== f.loc && x.name !== f.name)
  if (list.length >= FAV_LIMIT) list.pop()
  list.unshift(f)
  favs.value = list
  writeFav(list)
}

/* 老数据里存过「未命名」：开机补一次名字，补到就写回 Cookie */
function dedupeFav() {
  const seen = {}
  let changed = false
  const list = []
  for (const f of favs.value) {
    const k = (f.name || '') + '|' + String(f.loc || '').replace(/[0-9]+/g, (m) => String(Number(m).toFixed(2)))
    if (seen[f.name]) { changed = true; continue }
    seen[f.name] = 1
    list.push(f)
  }
  if (changed) { favs.value = list; writeFav(list) }
}

async function fixFavNames() {
  /* 没名字的补；只有一段的（如「芜湖」）也补，尽量细化到区县 */
  const bad = favs.value.filter(f => !f.name || f.name === '未命名' ||
    (!f.scenic && String(f.name).indexOf('·') < 0))
  if (!bad.length) return
  const map = await getLabels(bad.map(f => f.loc))
  if (!map || !Object.keys(map).length) return
  let hit = 0
  const list = favs.value.map(f => {
    const nm = squashName(map[f.loc])
    if (!nm) return f
    const old = String(f.name || '')
    const oldOk = old && old !== '未命名'
    /* 已有名字且更细（带层级）就不动，避免把用户看到的名字改来改去 */
    if (oldOk && (old.indexOf('·') >= 0 || old.length >= nm.length)) return f
    if (oldOk && nm.indexOf('·') < 0) return f
    if (nm === old) return f
    hit++
    return Object.assign({}, f, { name: nm })
  })
  if (hit) { favs.value = list; writeFav(list) }
}

function removeFav(key) {
  const list = favs.value.filter(x => x.loc !== key)
  favs.value = list
  writeFav(list)
}

/* ---------- App 化交互：下拉刷新 / 左右滑动换地点 / 触觉 ---------- */
const ptr = ref(0)
const ptrBusy = ref(false)
const slideCls = ref('')
/* 折叠屏展开 / 小平板：左右双栏（左看当下、右看细节） */
const dual = ref(false)
function calcDual() {
  const w = window.innerWidth
  const touch = (navigator.maxTouchPoints || 0) > 0 ||
    (window.matchMedia && window.matchMedia('(pointer:coarse)').matches)
  dual.value = w >= 800 && w <= 1200 && touch
}
/* 下拉时整块跟着手指走一点点，指示器才落进“拉出来的缝”里，而不是盖住标题 */
const pullStyle = computed(() => ({
  transform: ptr.value > 0 ? 'translateY(' + Math.min(46, ptr.value * 0.62) + 'px)' : '',
  transition: ptr.value > 0 ? 'none' : 'transform .34s cubic-bezier(.22,1,.36,1)',
}))
let ptrStart = 0
let ptrPulling = false
let swX = 0, swY = 0, swT = 0, swOn = false
let lastX = 0, lastY = 0

function haptic(ms = 6) {
  try { if (navigator.vibrate) navigator.vibrate(ms) } catch (e) { /* 忽略 */ }
}

/* 只清数据缓存（wx:v2:*），关注地点、验证通行证都不动 */
function clearDataCache() {
  try {
    const dead = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k && k.indexOf('wx:v2:') === 0) dead.push(k)
    }
    dead.forEach(k => localStorage.removeItem(k))
  } catch (e) { /* 忽略 */ }
}

async function refreshAll() {
  if (ptrBusy.value) return
  ptrBusy.value = true
  haptic(14)
  clearDataCache()
  ptr.value = 58
  try {
    if (lastLoc) await load(lastLoc)
    else await locate()
  } catch (e) { /* 忽略 */ }
  setTimeout(() => { ptrBusy.value = false; ptr.value = 0 }, 300)
}

function onPtrStart(e) {
  if (window.scrollY > 2 || ptrBusy.value || e.touches.length !== 1) return
  const t = e.touches[0]
  ptrStart = t.clientY
  swX = t.clientX; swY = t.clientY; swT = Date.now()
  lastX = t.clientX; lastY = t.clientY
  swOn = !swSkip(e.target)
  ptrPulling = true
}
function onPtrMove(e) {
  if (!ptrPulling) return
  lastX = e.touches[0].clientX
  lastY = e.touches[0].clientY
  const dy = e.touches[0].clientY - ptrStart
  if (dy <= 0) { ptr.value = 0; return }
  ptr.value = Math.min(92, Math.pow(dy, 0.86) * 2.2)
  if (ptr.value > 8 && e.cancelable) e.preventDefault()
}
function onPtrEnd(e) {
  if (!ptrPulling) return
  ptrPulling = false
  if (ptr.value >= 58) { refreshAll(); return }
  ptr.value = 0
  /* 顺带处理左右滑动换地点 */
  /* 有些环境 touchend 不带坐标，用最后一次 move 的位置兜底 */
  const t = (e && e.changedTouches && e.changedTouches[0]) || { clientX: lastX, clientY: lastY }
  const dx = t.clientX - swX
  const dy = t.clientY - swY
  if (!swOn) return
  if (Math.abs(dx) < 56 || Math.abs(dx) < Math.abs(dy) * 1.6) return
  stepFav(dx < 0 ? 1 : -1)
}

/* 这些区域有自己的横向手势，别抢 */
function swSkip(el) {
  if (!el || !el.closest) return false
  return !!el.closest('.fav-row,.pc-tabs,.pc-box,.pc-pop,.mscrub,.map,.leaflet-container,.search,.dgrid,.hg-box,input')
}

function stepFav(dir) {
  const list = favs.value
  if (list.length < 2) return
  let i = list.findIndex(x => x.loc === curKey.value)
  if (i < 0) i = 0
  const n = (i + dir + list.length) % list.length
  slideCls.value = dir > 0 ? 'sl-in-l' : 'sl-in-r'
  haptic(8)
  pickFav(list[n], { replace: true })
  setTimeout(() => { slideCls.value = '' }, 360)
}

/* ---------- 返回 / 历史栈 ---------- */
function goBack() {
  if (!canBack.value) return
  const depth = (history.state && history.state.depth) || 0
  // 已经是最后一层：就地回定位首页，不再 history.back() 跳出本站
  if (depth <= 1 || history.length <= 1) {
    const homeSt = { view: 'home', u: newToken(), depth: 0, trail: ['当前位置'] }
    history.replaceState(homeSt, '', stateQS(homeSt))
    goHome()
    return
  }
  history.back()
}

function goHome() {
  searchOpen.value = false
  aboutOpen.value = false
  ledgerOpen.value = false
  nationOpen.value = false
  keyword.value = ''
  results.value = []
  cityLevel.value = ''
  trail.value = ['当前位置']
  canBack.value = false
  if (homeLoc) load(homeLoc)
  else locate()          // 没有定位缓存时重新定位，像 App 一样回到“我的位置”首页
}

function applyState(st) {
  /* 每次按状态切页面，先把浮层全收掉，避免返回键后老面板还挂在上面 */
  aboutOpen.value = false
  ledgerOpen.value = false
  cmpOpen.value = false
  mailOpen.value = false
  nationOpen.value = false
  try { window.scrollTo(0, 0) } catch (e) {}
  /* 面板是独立页面，不依赖定位：直接打开 /api?v=ledger 时要把开机遮罩收掉，
     否则会一直停在「正在获取天气」上 */
  if (st && ['about', 'ledger', 'cmp', 'nation', 'mail'].indexOf(st.view) >= 0) hideBoot()

  /* 最外层（无状态 / home）一律回到“当前定位首页” */
  if (!st || !st.view || st.view === 'home') { goHome(); return }

  trail.value = st.trail || ['当前位置']
  canBack.value = (st.depth || 0) > 0

  if (st.view === 'about') {
    aboutOpen.value = true
    cmpOpen.value = false
    searchOpen.value = false
    return
  }
  if (st.view === 'ledger') {
    ledgerOpen.value = true
    aboutOpen.value = false
    cmpOpen.value = false
    mailOpen.value = false
    nationOpen.value = false
    searchOpen.value = false
    return
  }
  if (st.view === 'nation') {
    nationOpen.value = true
    aboutOpen.value = false
    cmpOpen.value = false
    mailOpen.value = false
    searchOpen.value = false
    return
  }
  if (st.view === 'cmp') {
    cmpOpen.value = true
    aboutOpen.value = false
    mailOpen.value = false
    searchOpen.value = false
    return
  }
  if (st.view === 'search') {
    searchOpen.value = true
    keyword.value = st.kw || ''
    results.value = []
    if (keyword.value) onInput()
    return
  }
  if (st.view === 'place' && st.loc) {
    searchOpen.value = false
    keyword.value = ''
    results.value = []
    if (st.loc.name) city.value = st.loc.name
    cityLevel.value = st.loc.level || ''
    load(st.loc)
  }
}

function readURL() {
  const q = new URLSearchParams(location.search)
  const u = q.get('u') || newToken()
  const depth = Number(q.get('d') || 0)
  const kw = q.get('kw') || ''
  const locRaw = q.get('loc') || ''
  if (q.get('v') === 'about') {
    return { u: u, view: 'about', depth: depth || 1, kw: '', loc: null, trail: ['当前位置', '关于'] }
  }
  if (q.get('v') === 'ledger') {
    return { u: u, view: 'ledger', depth: depth || 1, kw: '', loc: null, trail: ['当前位置', '准确率看板'] }
  }
  if (q.get('v') === 'cmp') {
    return { u: u, view: 'cmp', depth: depth || 1, kw: '', loc: null, trail: ['当前位置', '地点对比'] }
  }
  if (!locRaw && !kw) return null
  let loc = null
  if (locRaw) {
    const parts = locRaw.split(',')
    /* 老链接里可能带着 NaN：这种点取不到天气，也不能让它继续固化在地址栏。
       直接当「没有 loc」处理，走一遍正常定位，地址栏会被 replaceState 换成干净链接。 */
    if (parts.length === 2 && okPoint(parts[0], parts[1])) {
      loc = {
        loc: Number(parts[0]).toFixed(2) + ',' + Number(parts[1]).toFixed(2),
        lon: Number(parts[0]).toFixed(2),
        lat: Number(parts[1]).toFixed(2),
        hf: q.get('hf') || '',
        name: q.get('name') || '',
        scenic: q.get('scenic') === '1',
        elev: Number(q.get('elev') || 0) || 0,
        level: q.get('lv') || '',
      }
    }
  }
  if (!loc && !kw) return null
  const view = loc ? 'place' : 'search'
  const name = loc && loc.name ? loc.name : ''
  return { u: u, view: view, depth: depth || 1, kw: kw, loc: loc, trail: name ? ['当前位置', name] : ['当前位置', '搜索'] }
}

let homeLoc = null

/* ---------- 导航形态：桌面顶部胶囊 / 手机底部药丸 / DUO 右侧竖排 ---------- */
const dockMode = ref(detectDockMode())
function syncDockMode() {
  const m = detectDockMode()
  if (m !== dockMode.value) dockMode.value = m
  document.documentElement.classList.toggle('dock-rail', m === 'rail')
  document.documentElement.classList.toggle('dock-top-on', m === 'top')
}

/* ---------- 静默刷新 ---------- */
const visit = ref(null)                 // 今日访客：{ today, you }

onMounted(async () => {
  syncDockMode()
  /* 访问计数：失败就算了，页脚少一行而已，绝不能拖慢首屏 */
  getVisit().then((j) => { if (j && j.today) visit.value = j }).catch(() => {})
  /* 最近访问：拉服务端历史（匿名 cookie 识别）；失败就沿用本地镜像，不挡首屏 */
  getRecent().then((list) => { if (Array.isArray(list)) { recents.value = list; syncLocal(list) } }).catch(() => {})
  window.addEventListener('resize', syncDockMode)
  window.addEventListener('orientationchange', syncDockMode)
  /* 版本握手：刚部署过就清掉本地缓存重新加载，不让旧数据苟着 */
  try {
    if (await boot()) { location.replace(location.pathname + location.search); return }
  } catch (e) { /* 握手失败不影响使用 */ }
  ensureCfg()      // 拿地图公钥 / 邮件是否可用，失败也不挡首屏
  /* 启动前先问一次闸门：被限流用户在这里就看到验证层，不用等接口全 429 */
  if (window.WXGate) {
    try { await window.WXGate.check() } catch (e) { /* 放行，交给接口层 */ }
  }
  const initial = readURL()
  window.addEventListener('popstate', e => applyState(e.state))
  if (initial) {
    // 刷新时按 URL 还原（随机 u 只用于区分历史条目，还原靠 loc/kw）
    history.replaceState(initial, '', stateQS(initial))
    trail.value = initial.trail
    canBack.value = true
    applyState(initial)
  } else {
    const homeSt = { view: 'home', u: newToken(), depth: 0, trail: ['当前位置'] }
    history.replaceState(homeSt, '', stateQS(homeSt))
    trail.value = homeSt.trail
    locate()
  }
  timer = setInterval(async () => {
    if (!lastLoc || !now.value) return
    try {
      const d = await getWeather(lastLoc)
      if (String(d.code) === '200') {
        now.value = d.now
        city.value = d.city || city.value
        updated.value = hhmm(d.now.obsTime) || updated.value
      }
    } catch (e) { /* 静默失败 */ }
  }, 10 * 60 * 1000)

  /* 临近降水走的节律比实况快：5 分钟一格，数据本身也是 5 分钟一格。
     切后台浏览器会节流，回前台先补一次，免得亮屏看到半小时前的雨 */
  ncTimer = setInterval(() => {
    if (document.visibilityState !== 'visible') return
    loadNowcast()
  }, 5 * 60 * 1000)
  document.addEventListener('visibilitychange', onVisible)

  /* 老 Cookie 里存过「未命名」的收藏，开机补一次名字，顺带合并同名重复项 */
  fixFavNames().then(dedupeFav)

  /* 下拉刷新 + 左右滑动：touchmove 必须非 passive 才能压住浏览器自己的下拉 */
  calcDual()
  /* 有的环境挂载那一刻还没量到真实视口（旋转、折叠态切换），补两次 */
  setTimeout(calcDual, 400)
  setTimeout(calcDual, 1200)
  window.addEventListener('resize', calcDual)
  window.addEventListener('orientationchange', calcDual)
  window.addEventListener('touchstart', onPtrStart, { passive: true })
  window.addEventListener('touchmove', onPtrMove, { passive: false })
  window.addEventListener('touchend', onPtrEnd, { passive: true })
  window.addEventListener('touchcancel', () => { ptrPulling = false; ptr.value = 0 }, { passive: true })
})

function onVisible() {
  if (document.visibilityState !== 'visible' || !lastLoc) return
  const at = (nowcast.value && nowcast.value.at) || 0
  if (Date.now() - at > 4 * 60 * 1000) loadNowcast()
}

onUnmounted(() => {
  clearInterval(timer)
  clearInterval(ncTimer)
  document.removeEventListener('visibilitychange', onVisible)
  window.removeEventListener('resize', syncDockMode)
  window.removeEventListener('orientationchange', syncDockMode)
  window.removeEventListener('touchstart', onPtrStart)
  window.removeEventListener('touchmove', onPtrMove)
  window.removeEventListener('touchend', onPtrEnd)
  window.removeEventListener('resize', calcDual)
  window.removeEventListener('orientationchange', calcDual)
})
</script>

<template>
  <div class="app" :class="[isNight ? 'night' : 'day', 'scene-' + scene, { busy: loading || lsLoading, dual: dual }]">
    <SkyLayer :scene="scene" :is-night="isNight" />

    <!-- 微信内置浏览器：只在微信里出现，给一条可关的「在浏览器打开」引导 -->
    <WxTip />
    <BrowserTip />

    <!-- iOS Safari：给一条「加到主屏幕」的引导，点开是原地弹出的三步教程 -->
    <PwaTip />

    <ShareCard ref="shareRef" />

    <div class="ptr" :class="{ on: ptr > 0 || ptrBusy, ready: ptr >= 58 && !ptrBusy }"
         :style="{ transform: 'translateX(-50%)' }" aria-hidden="true">
      <i class="ptr-i" :class="{ spin: ptrBusy }"></i>
      <span>{{ ptrBusy ? '正在刷新' : (ptr >= 58 ? '松开刷新' : '下拉刷新') }}</span>
    </div>

    <main class="card" :style="pullStyle">
      <div v-if="loading && !now && !panelOpen" class="state">
        <div class="state-tip"><i></i><span>{{ locTip }}</span></div>
        <div><button class="skip-btn" @click="useFallback">不等了，先看北京</button></div>
        <div class="sk" aria-hidden="true">
          <div class="sk-hero">
            <div class="sk-bar w30"></div>
            <div class="sk-bar tall w40"></div>
            <div class="sk-bar w70"></div>
            <div class="sk-bar w55"></div>
          </div>
          <div class="sk-grid">
            <div v-for="i in 6" :key="i" class="sk-cell"></div>
          </div>
        </div>
      </div>

      <div v-else-if="err && !now && !panelOpen" class="state">
        <p class="err">{{ err }}</p>
        <button @click="locate">重新尝试</button>
      </div>

      <template v-else>
        <HeaderBar :city="city" :level="cityLevel" :updated="updated" :loading="loading" :search-open="searchOpen"
                   :trail="trail" :can-back="canBack" :about-open="aboutOpen" :nation-open="nationOpen" :mail-open="mailOpen" :cmp-open="cmpOpen" :ledger-open="ledgerOpen" :loc-mode="locMode" :offline="!!offlineAt"
                   :src-label="srcLabel" :scenic-fallback="scenicFallback"
                   @back="goBack" @home="goHomeFromAnywhere" @about="openAbout" @nation="openNation" @mail="openMail" @compare="openCmp" @share="openShare"
                   :keyword="keyword" :results="results" :searching="searching" :recents="recents" :cur-loc="curKey"
                   @toggle-search="toggleSearch" @locate="locate(true)"
                   @update:keyword="keyword = $event" @search-input="onInput"
                   @pick="pick" @clear="clearKw"
                   @pick-recent="pickRecent" @remove-recent="removeRecent" @clear-recent="clearRecentList">
          <template #back>
            <BackBtn v-if="canBack && dockMode === 'top'" variant="inline" @back="goBack" />
          </template>
          <template #dock>
            <TabDock v-if="dockMode === 'top'" mode="top" :can-back="canBack" :cmp-open="cmpOpen" :mail-open="mailOpen"
                     :nation-open="nationOpen" :about-open="aboutOpen" :ledger-open="ledgerOpen"
                     @home="goHomeFromAnywhere" @back="goBack" @compare="openCmp"
                     @mail="openMail" @nation="openNation" @share="openShare" @about="openAbout"
                     @ledger="openLedger" />
          </template>
          <template #fav>
            <FavMenu :items="favs" :cur="curKey"
                     @pick="pickFav" @remove="removeFav" @add="addFav" @compare="openCmp" />
          </template>
        </HeaderBar>

        <NationMap v-if="nationOpen" :home="curLoc ? { lat: curLoc.lat, lon: curLoc.lon, name: curLoc.name } : null"
               @close="closeNation" @pick="pickNation" />
        <AboutPanel v-else-if="aboutOpen" @close="closeAbout" />
        <LedgerPanel v-else-if="ledgerOpen" @close="closeLedger" />
        <ComparePanel v-else-if="cmpOpen" :items="favs" :cur="curKey" @close="closeCmp" />
        <MailPanel v-else-if="mailOpen" @close="closeMail"
                   :city="city" :loc="curLoc && curLoc.loc" :lat="curLoc && curLoc.lat"
                   :lon="curLoc && curLoc.lon" :name="curLoc && curLoc.name"
                   :scenic="isScenic" :hf="curLoc && curLoc.hf"
                   :elev="(curLoc && curLoc.elev) || (landscape && landscape.baseElev) || 0" />
        <!-- 天气内容常驻：面板打开只隐藏、不卸载。
             这一层原来用 v-else，每次切面板都要把整棵子树拆掉再建回来，
             实测一次重建在桌面就有 50~66ms 主线程长任务，中端机上就是肉眼可见的卡。
             用 display:contents 的包裹层 + v-show，布局完全不变，切换只改 display。 -->
        <div class="cw" v-show="!panelOpen">
        <div v-if="nearTip" class="near-tip">
          <span class="nt-i" aria-hidden="true"></span>
          <span class="nt-t">你在 <b>{{ nearTip.name }}</b> 附近 · {{ distTxt(nearTip.distKm) }}<template v-if="nearTip.more">，附近还有 {{ nearTip.more }} 个景区</template></span>
          <button class="nt-go" @click="enterNearby(nearTip)">看景区</button>
          <button class="nt-x" aria-label="关闭" @click="nearSkip(nearTip.name)">×</button>
        </div>
        <div v-if="srcWarn && (!srcWarnOff || partialSrc)" class="src-warn">
          <i class="sw-i"></i>
          <span>{{ srcWarn }}</span>
          <button class="sw-x" aria-label="关闭提示" @click="srcWarnOff = true">×</button>
        </div>
        <!-- 内容随地点/数据版本整体淡入淡出，地图单独放在外面，避免 Leaflet 反复重建 -->
        <div class="pane" :class="[slideCls, { flash: paneFlash, dual: dual }]">
          <div v-if="offlineAt" class="src-warn off">
            <i class="sw-i"></i>
            <span>当前离线，显示的是 {{ offlineAt }} 缓存的数据；联网后会自动刷新。</span>
          </div>
          <div v-if="elevGateMsg" class="src-warn">
            <i class="sw-i"></i>
            <span>{{ elevGateMsg }}</span>
          </div>
          <NowcastBar :data="nowcast" :wet="!!(now && now.precip > 0)" />
          <WarningBar v-if="warns.length" :list="warns" />
          <div class="col col-full">
            <ScenicPanel v-if="isScenic" :data="landscape" :loading="lsLoading" :now="now" :tier-key="tierKey" :tier-pending="tierPending" :elev-stale="elevStale" @pick="pickSpot" @tier="pickTier" @all="backToScenic" />
            <TripWindow v-if="isScenic" :loc="curLoc" />
          </div>
          <div class="col col-l">
            <CurrentPanel v-if="now" :now="now" :extra="extra" :stale="elevStale" />
            <AnomalyNote :data="anomaly" />
            <StarCard :loc="curLoc" :now="now" />
            <AdviceCard v-if="advice" :text="advice" />
          </div>
          <div class="col col-r">
            <AlertBar v-if="!fuseLoading && hours.length" :hours="hours" />
          </div>
          <div class="col col-full">
            <PrecipPanel :precip="precip" :loading="precipLoading"
                         :scenic="isScenic" :elev="(lastLoc && lastLoc.elev) || 0" />
            <HourlyCurve :loading="fuseLoading" :hours="hours" :summary="fuseSummary"
                         :confidence="fuseConfidence" :adjusted="fuseAdjusted" />
          </div>
        </div>
        <MapPanel :lat="curPos && curPos.lat" :lon="curPos && curPos.lon" :city="city"
                  @provider="mapProvider = $event" />
        <div class="pane" :class="{ flash: paneFlash }">
          <DailyGrid :ranges="gridRanges" :range="gridRange" :days="gridDays" @select="loadGrid" />
        </div>

        </div><!-- /cw 天气内容常驻层 -->
        <FooterNote :err="err" :src-label="srcLabel" :degraded="degraded" :stale="stale" :scenic-fallback="scenicFallback" :lake="isLakeScenic" :map-provider="mapProvider" :visit="visit" :icp="siteIcp" :hk="isHK" />
      </template>
    </main>

    <!-- 手机/折叠屏：返回钮与导航条放进同一个 flex 容器
         底部形态横向排在左端，右侧竖排形态纵向排在导航条下方 -->
    <div class="nav-stack">
      <BackBtn v-if="canBack && dockMode !== 'top'" variant="float" @back="goBack" />
      <TabDock v-if="dockMode !== 'top'" :mode="dockMode" :can-back="canBack" :cmp-open="cmpOpen" :mail-open="mailOpen"
               :nation-open="nationOpen" :about-open="aboutOpen" :ledger-open="ledgerOpen"
               @home="goHomeFromAnywhere" @back="goBack" @compare="openCmp"
               @mail="openMail" @nation="openNation" @share="openShare" @about="openAbout"
               @ledger="openLedger" />
    </div>
  </div>
</template>