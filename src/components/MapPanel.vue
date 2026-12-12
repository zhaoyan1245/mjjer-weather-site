<script setup>
/* 天气地图：底图（高德 / Mapbox 可切）+ 四个图层（雷达 / 气温 / 降水 / 风速）。
   雷达走 RainViewer 逐帧回波，能播放、能拖时间轴；
   气温 / 降水 / 风速 用站内已有的全国格点（2.5° 网格，Open-Meteo 抓取、后端缓存 4 小时），
   前端做双线性插值画成色斑，不再额外依赖任何瓦片服务。 */
import { ref, reactive, computed, onMounted, onBeforeUnmount, nextTick, watch } from 'vue'
import 'leaflet/dist/leaflet.css'
import { mbToken, tdTk, ensureCfg } from '../lib/mbkey.js'
import { tdHit, tdUsable, tdTrip } from '../lib/tdhit.js'
import BORDER from '../assets/china-border.json'

const emit = defineEmits(['provider'])

const props = defineProps({
  lat: { type: [Number, String], default: null },
  lon: { type: [Number, String], default: null },
  city: { type: String, default: '' }
})

/* Mapbox 公钥由后端下发（见 lib/mbkey.js），未配置时只用高德底图 */
const mbUrl = (tk) => 'https://api.mapbox.com/styles/v1/mapbox/dark-v11/tiles/256/{z}/{x}/{y}@2x?access_token=' + tk

/* 天地图 WMTS 瓦片：球面墨卡托（_w 后缀）+ w 矩阵集，子域 t0~t7 */
const tdTile = (layer) => 'https://t{s}.tianditu.gov.cn/' + layer + '_w/wmts?SERVICE=WMTS&REQUEST=GetTile'
  + '&VERSION=1.0.0&LAYER=' + layer + '&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles'
  + '&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk=' + tdTk.value

/* 底图：gcj=true 表示国测局坐标（需要 WGS→GCJ 纠偏）；天地图和 Mapbox 是 WGS84，与站内格点同系。
   tiles() 返回这张底图要叠的瓦片层 —— 天地图是「矢量底图 + 中文注记」两层，少一层就没有地名；
   has() 决定这个底图当前能不能用（key 没下发就隐藏，而不是给个白块） */
const PROVIDERS = {
  tianditu: {
    name: '天地图',
    tiles: () => [
      { url: tdTile('vec'), cls: 'basemap td-vec', z: 1 },
      { url: tdTile('cva'), cls: 'basemap td-cva', z: 2 }
    ],
    subdomains: '01234567', maxZoom: 18, gcj: false, has: () => !!tdTk.value
  },
  amap: {
    name: '高德',
    tiles: () => [{
      url: 'https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}',
      cls: 'basemap', z: 1
    }],
    subdomains: '1234', maxZoom: 13, gcj: true, has: () => usable('amap')
  },
  mapbox: {
    name: 'Mapbox',
    tiles: () => [{ url: mbUrl(mbToken.value), cls: 'basemap', z: 1 }],  // 运行时按下发 token 拼接
    subdomains: '', maxZoom: 13, gcj: false, tileSize: 512, zoomOffset: -1, has: () => !!mbToken.value
  }
}

/* 境内走天地图：官方线路、免费、WGS84 不用纠偏；境外天地图只有很粗的全球境界，还是交给 Mapbox。
   配额逼近上限或当天已判用尽（tdBlocked）就退回高德，别为了一张底图把额度打到 429 */
const isCn = (lat, lon) => lat >= 3 && lat <= 54 && lon >= 73 && lon <= 136

/* 底图优先级：天地图 → 高德 → Mapbox，一档塌了往下走一格。
   高德是无 key 的裸瓦片直连，地址哪天被收掉就是满屏空白，所以它下面还要垫一层 Mapbox；
   但 Mapbox 走境外线路、国内时快时慢，只当最后的兜底，不倒过来当主力。
   amapOff 只锁本次会话：地址真挂了一整天也好不了，刷新重试一次没成本 */
const BASE_ORDER = ['tianditu', 'amap', 'mapbox']
const amapOff = ref(false)

function usable(k) {
  if (k === 'tianditu') return !!tdTk.value && tdUsable.value
  if (k === 'amap') return !amapOff.value
  if (k === 'mapbox') return !!mbToken.value
  return false
}

/* 当前这档往下的第一个可用底图；走到底返回空串（原地不动，别来回切着重载瓦片） */
function nextFallback() {
  const i = BASE_ORDER.indexOf(provider.value)
  for (let k = i + 1; k < BASE_ORDER.length; k++) if (usable(BASE_ORDER[k])) return BASE_ORDER[k]
  return ''
}

function pickProvider(lat, lon) {
  const chain = isCn(lat, lon) ? ['tianditu', 'amap', 'mapbox'] : ['mapbox', 'tianditu', 'amap']
  return chain.find(usable) || chain[0]
}

/* 四个图层：雷达走帧序列，其余走格点色斑 */
const LAYERS = [
  { k: 'radar', n: '雷达', kind: 'radar', legend: '弱→强', bar: 'linear-gradient(90deg,#5fd0ff,#3ddc84,#ffd93d,#ff8a3d,#ff4d4d)' },
  { k: 'temp', n: '气温', kind: 'grid', field: 'temp', unit: '℃', legend: '-30 → 40℃', bar: 'linear-gradient(90deg,#3a3ca0,#3c6ec8,#46b4d7,#5ac378,#ebd750,#ee8c3c,#d24646)' },
  { k: 'precip', n: '降水', kind: 'grid', field: 'precip', unit: 'mm', legend: '0 → 15mm', bar: 'linear-gradient(90deg,#96d7ff,#64aaf0,#4678e1,#6e50d2,#9643be)' },
  { k: 'wind', n: '风速', kind: 'grid', field: 'wind', unit: 'm/s', legend: '0 → 25m/s', bar: 'linear-gradient(90deg,#78c8ff,#50c8b4,#8ccd5a,#e6d24b,#eb8c3c,#d24646)' }
]

/* 色标：值 → RGB，中间线性插值 */
const RAMPS = {
  temp: [[-30, [58, 60, 160]], [-15, [60, 110, 200]], [0, [70, 180, 215]], [10, [90, 195, 120]], [20, [235, 215, 80]], [30, [238, 140, 60]], [40, [210, 70, 70]]],
  wind: [[0, [120, 200, 255]], [3, [80, 200, 180]], [8, [140, 205, 90]], [13, [230, 210, 75]], [18, [235, 140, 60]], [25, [210, 70, 70]]],
  precip: [[0, [150, 215, 255]], [0.5, [100, 170, 240]], [2, [70, 120, 225]], [6, [110, 80, 210]], [15, [150, 60, 190]]]
}

const open = ref(false)
/* 最多同时开两层：第一层当主层，第二层半透明叠上去。
   雷达 + 任一格点是最常用的组合（看回波落区，再叠地形温度或风场）。 */
const active = ref(['radar'])
const layer = computed(() => active.value[0])
const hasRadar = computed(() => active.value.includes('radar'))
const twoLayer = computed(() => active.value.length > 1)
const playing = ref(false)
const loading = ref(false)
const frames = ref([])      // { path, time, fc }
const frameIdx = ref(0)
const spanMin = ref(0)      // 覆盖时长（分钟）
const gridAt = ref(0)       // 格点数据时间戳
const failMsg = ref('')
const provider = ref('amap')
const wheelOk = ref(true)       // 当前设备是否具备精确指针（鼠标/触控板）
const wheelPref = ref(null)     // 用户选择：null=跟随设备，true/false=手动
const wheelOn = ref(true)

let map = null, base = null, radar = null, L = null
let fading = []             // 正在淡出的旧帧图层，播完就清，避免图层越堆越多
let playTimer = null
const el = ref(null)
let grid = null                          // 后端格点：{rows,cols,temp,precip,wind...}
const overlays = {}                      // field -> L.imageOverlay（懒渲染，切回来直接复用）
const layerMax = {}                      // field -> 该场最大值，用来判断「这一层是不是全空」
const layerRange = reactive({})          // field -> {min,max}，图例上标实况范围
let curOverlay = null

const curLayer = computed(() => LAYERS.find((l) => l.k === layer.value) || LAYERS[0])

/* 滚轮缩放开关：手动选择记住到 localStorage，避免每次进来重设 */
function loadWheelPref() {
  try {
    const v = localStorage.getItem('wx_wheel')
    if (v === '1') { wheelPref.value = true; wheelOn.value = true }
    else if (v === '0') { wheelPref.value = false; wheelOn.value = false }
  } catch (e) { /* 隐私模式下忽略 */ }
}
loadWheelPref()

/* 地图还没展开也得把页脚那行的底图名算准：一进页面就该是「地图：天地图」，
   而不是默认写死 Mapbox、等用户展开地图才纠正 */
onMounted(async () => {
  await ensureCfg()
  if (open.value) return
  const la = Number(props.lat), lo = Number(props.lon)
  const p = (isFinite(la) && isFinite(lo)) ? pickProvider(la, lo) : (usable('tianditu') ? 'tianditu' : 'amap')
  provider.value = p
  emit('provider', PROVIDERS[p].name)
})

function applyWheel() {
  if (!map) return
  if (wheelOn.value) map.scrollWheelZoom.enable()
  else map.scrollWheelZoom.disable()
}

function toggleWheel() {
  wheelOn.value = !wheelOn.value
  wheelPref.value = wheelOn.value
  try { localStorage.setItem('wx_wheel', wheelOn.value ? '1' : '0') } catch (e) { /* 忽略 */ }
  applyWheel()
}

function inChina(lat, lon) {
  return lon > 73 && lon < 136 && lat > 3 && lat < 54
}

/* WGS84 → GCJ-02：高德瓦片是国测局坐标，不转会有几百米偏移 */
function wgs2gcj(lat, lon) {
  const a = 6378245.0, ee = 0.00669342162296594323
  if (!inChina(lat, lon)) return [lat, lon]
  const tLat = (x, y) => {
    let r = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x))
    r += (20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2 / 3
    r += (20 * Math.sin(y * Math.PI) + 40 * Math.sin(y / 3 * Math.PI)) * 2 / 3
    r += (160 * Math.sin(y / 12 * Math.PI) + 320 * Math.sin(y * Math.PI / 30) * Math.PI) / 3
    return r
  }
  const tLon = (x, y) => {
    let r = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x))
    r += (20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2 / 3
    r += (20 * Math.sin(x * Math.PI) + 40 * Math.sin(x / 3 * Math.PI)) * 2 / 3
    r += (150 * Math.sin(x / 12 * Math.PI) + 300 * Math.sin(x / 30 * Math.PI)) / 3
    return r
  }
  let dLat = tLat(lon - 105, lat - 35), dLon = tLon(lon - 105, lat - 35)
  const radLat = lat / 180 * Math.PI
  let magic = Math.sin(radLat); magic = 1 - ee * magic * magic
  const sqrtMagic = Math.sqrt(magic)
  dLat = (dLat * 180) / ((a * (1 - ee)) / (magic * sqrtMagic) * Math.PI)
  dLon = (dLon * 180) / (a / sqrtMagic * Math.cos(radLat) * Math.PI)
  return [lat + dLat, lon + dLon]
}

function toView(lat, lon) {
  return PROVIDERS[provider.value].gcj ? wgs2gcj(lat, lon) : [lat, lon]
}

/* 底图拉不动时的逐级退让：天地图 → 高德 → Mapbox。
   每一档都是「连着 6 片失败」才降，成功一片就清零，偶发丢片不会误伤；
   降到最后一档还拉不动就停在原地，别来回切着把瓦片重载个没完 */
let lastFallback = 0
let amapFails = 0

function jumpBase() {
  if (Date.now() - lastFallback < 10000) return
  const next = nextFallback()
  if (!next) return
  lastFallback = Date.now()
  switchProvider(next, true)
}

/* Mapbox 走境外线路，丢几片是常态，所以这一档的判定要比前两档宽松：
   连 12 片拉不动才认（天地图和高德是 6 片），两次切换至少隔 30 秒，
   中途成功一片就清零。前两档是"没得用才降"，这一档是"别因为手抖就放弃" */
let mbFails = 0
function onTileErr() {
  mbFails++
  if (mbFails < 12) return
  if (Date.now() - lastFallback < 30000) return
  mbFails = 0
  const back = usable('tianditu') ? 'tianditu' : (usable('amap') ? 'amap' : '')
  if (!back) return
  lastFallback = Date.now()
  switchProvider(back, true)
}

/* 天地图的失败单独计：成功一片就清零，所以偶发丢片不会触发；
   连着 6 片失败基本就是配额打到 429 或线路出了问题，直接往下退 */
let tdFails = 0
function onTdErr() {
  tdFails++
  if (tdFails < 6) return
  tdFails = 0
  tdTrip()                  // 本页不再试天地图，切换按钮里也会把它摘掉
  jumpBase()
}

/* 高德那套裸瓦片没有 key、没有 SLA，被收掉就是 403 或空白图。
   连 6 片拉不动就当它这天废了，本页改走 Mapbox，切换按钮里也不再出现 */
function onAmapErr() {
  amapFails++
  if (amapFails < 6) return
  amapFails = 0
  amapOff.value = true
  jumpBase()
}

function buildBase() {
  const p = PROVIDERS[provider.value]
  const opts = { subdomains: p.subdomains, maxZoom: p.maxZoom }
  if (p.tileSize) { opts.tileSize = p.tileSize; opts.zoomOffset = p.zoomOffset }
  /* layerGroup 兜住多层：天地图是底图 + 注记两层，切换时整组摘掉 */
  base = L.layerGroup()
  const td = provider.value === 'tianditu'
  for (const t of p.tiles()) {
    const tl = L.tileLayer(t.url, { ...opts, className: t.cls, zIndex: t.z })
    if (td) {
      /* 每片成功都记一笔用量（含注记层，两层的请求都要算进配额）；同一片当天只记一次 */
      tl.on('tileload', (e) => { tdFails = 0; tdHit(e && e.tile ? e.tile.src : '') })
      tl.on('tileerror', onTdErr)
    } else if (provider.value === 'amap') {
      /* 高德裸瓦片也会整片整片地挂，成功一片就清零，连着挂才认 */
      tl.on('tileload', () => { amapFails = 0 })
      tl.on('tileerror', onAmapErr)
    } else {
      /* Mapbox：成功一片就清零，连着丢才往下退 */
      tl.on('tileload', () => { mbFails = 0 })
      tl.on('tileerror', onTileErr)
    }
    tl.addTo(base)
  }
  base.addTo(map)
  /* 页脚那行「地图：xxx」就靠这个跟着走，降级换了底图文案必须同步，不然写的还是天地图 */
  emit('provider', p.name)
}

/* 能用的底图（key 没下发、当天配额已满、或者这一档已经判死的不进列表），
   决定切换按钮要不要出现、按什么顺序轮。顺序就是降级链：天地图 → 高德 → Mapbox */
const baseChoices = computed(() => BASE_ORDER.filter(usable))
function cycleBase() {
  const list = baseChoices.value
  if (list.length < 2) return
  const i = list.indexOf(provider.value)
  switchProvider(list[(i + 1) % list.length])
}

async function ensureMap() {
  if (map) return
  loading.value = true
  try {
    const mod = await import('leaflet')
    L = mod.default || mod
    const la = Number(props.lat), lo = Number(props.lon)
    if (!isFinite(la) || !isFinite(lo)) throw new Error('no coords')
    // 国内地点默认天地图；境外才用 Mapbox（见 pickProvider）
    await ensureCfg()
    provider.value = pickProvider(la, lo)
    const [vla, vlo] = toView(la, lo)
    map = L.map(el.value, { zoomControl: false, attributionControl: false, scrollWheelZoom: false,
      wheelPxPerZoomLevel: 150, wheelDebounceTime: 40,
      /* 只让地图在中国及其周边晃，拖不到非洲去；和格点层裁到国界是配套的 */
      maxBounds: [[13, 68], [57, 142]], maxBoundsViscosity: 0.85 })
      .setView([vla, vlo], 6)   /* 6 级约 600km 视野：2.5° 格点能露出几格梯度，再放大就只剩一片颜色 */

    /* 最小缩放 = 刚好装下中国的级别，再小就会露出境外雷达回波和空白底图 */
    try {
      map.setMinZoom(map.getBoundsZoom(L.latLngBounds([[18, 73], [53, 135]])))
    } catch (e) { /* 容器还没布局时算不出来，忽略即可 */ }

    /* 缩放按钮放右下角、压在时间轴上方（位置由 CSS 里的 leaflet-bottom 偏移控制） */
    L.control.zoom({ position: 'bottomright', zoomInTitle: '放大', zoomOutTitle: '缩小' }).addTo(map)

    /* 滚轮缩放：触屏笔记本的 ontouchstart 也为 true，所以要看指针精度而不是触摸能力 */
    const fine = (window.matchMedia && window.matchMedia('(any-pointer:fine)').matches)
              || (navigator.maxTouchPoints === 0)
    wheelOk.value = fine
    if (wheelPref.value === null) wheelOn.value = fine    // 默认：能用就开
    applyWheel()
    el.value.addEventListener('mouseleave', () => { if (map) map.scrollWheelZoom.disable() })
    el.value.addEventListener('mouseenter', () => { if (map && wheelOn.value) map.scrollWheelZoom.enable() })
    // 触屏双指缩放
    map.touchZoom.enable()
    buildBase()
    L.circleMarker([vla, vlo], { radius: 5, color: '#fff', weight: 2, fillColor: '#ffd166', fillOpacity: 1 }).addTo(map)
    await loadRadar()
    await syncLayers()
  } catch (e) {
    failMsg.value = '地图加载失败，请稍后重试'
  } finally {
    loading.value = false
  }
}

function switchProvider(next, silent) {
  if (!map || provider.value === next) return
  if (!PROVIDERS[next]) return
  /* 按降级链的统一口径判断：天地图还要看今日配额，高德看这一档是否已判死，Mapbox 看有没有 token */
  if (!usable(next)) return
  if (base) { map.removeLayer(base); base = null }
  provider.value = next
  buildBase()
  if (!silent) { /* 用户手动切换，保留视野只换瓦片 */ }
}

const RADAR_URL = 'https://tilecache.rainviewer.com{path}/256/{z}/{x}/{y}/2/1_1.png'

function mkRadarLayer(path) {
  return L.tileLayer(RADAR_URL, {
    opacity: 0, maxZoom: 13, maxNativeZoom: 6, zIndex: 5,
    path: path, className: 'rz-fade'
  })
}

/* 双缓冲交叉淡入：新帧在下、旧帧在上各淡一半，回波像云一样“化”过去，不是硬切 */
function applyFrame(i, animate) {
  if (!map || !frames.value.length) return
  const f = frames.value[i]
  if (!f) return
  const next = mkRadarLayer(f.path)
  /* 雷达既可以当主层，也可以叠在格点上看落区，两种情况都挂上去 */
  const rOp = active.value.length === 1 ? 0.68 : 0.4
  if (active.value.includes('radar')) next.addTo(map)

  const prev = radar
  radar = next
  frameIdx.value = i

  if (!animate) {
    next.setOpacity(rOp)
    if (prev) { map.removeLayer(prev) }
    return
  }

  /* 等新帧瓦片铺满再淡出旧帧，避免网络慢时出现“空白一闪” */
  let swapped = false
  const finish = () => {
    if (swapped) return
    swapped = true
    requestAnimationFrame(() => {
      next.setOpacity(rOp)
      if (fading.length > 3) {
        const old = fading.shift()
        try { if (map.hasLayer(old)) map.removeLayer(old) } catch (e) { /* 忽略 */ }
      }
      if (prev) {
        prev.setOpacity(0)
        fading.push(prev)
        setTimeout(() => {
          try { if (map && map.hasLayer(prev)) map.removeLayer(prev) } catch (e) { /* 忽略 */ }
          fading = fading.filter(x => x !== prev)
        }, 620)
      }
    })
  }
  next.once('load', finish)
  setTimeout(finish, 520)          // 瓦片迟迟不来也要往下走
}

async function loadRadar() {
  try {
    const res = await fetch('https://api.rainviewer.com/public/weather-maps.json', { cache: 'no-store' })
    if (!res.ok) throw new Error('rainviewer')
    const j = await res.json()
    const past = ((j.radar && j.radar.past) || []).slice(-13)       // 免费额度就是 2 小时、13 帧
    const cast = ((j.radar && j.radar.nowcast) || []).slice(0, 3)   // 有外推帧就一起用
    if (!past.length) throw new Error('no frame')
    frames.value = past.map(f => ({ path: f.path, time: f.time, fc: false }))
              .concat(cast.map(f => ({ path: f.path, time: f.time, fc: true })))
    if (frames.value.length > 1) {
      spanMin.value = Math.round((frames.value[frames.value.length - 1].time - frames.value[0].time) / 60)
    }
    /* 停留在最后一帧实测（外推帧只用于播放时看趋势） */
    const lastReal = frames.value.map(f => f.fc).lastIndexOf(false)
    applyFrame(lastReal >= 0 ? lastReal : frames.value.length - 1, false)
  } catch (e) {
    failMsg.value = '雷达数据暂不可用'
  }
}

/* ---------------- 格点色斑 ---------------- */
async function loadGrid() {
  if (grid) return grid
  try {
    const j = await fetch('/api?wxf=1', { credentials: 'same-origin' }).then(r => r.json())
    if (j && j.code === '200' && Array.isArray(j.temp)) {
      grid = j
      gridAt.value = j.t || 0
    }
  } catch (e) { grid = null }
  return grid
}

function rampColor(field, v) {
  const st = RAMPS[field]
  if (!st) return [255, 255, 255]
  if (v <= st[0][0]) return st[0][1]
  for (let i = 1; i < st.length; i++) {
    if (v <= st[i][0]) {
      const a = st[i - 1], b = st[i]
      const t = (v - a[0]) / (b[0] - a[0] || 1)
      return [0, 1, 2].map((k) => Math.round(a[1][k] + (b[1][k] - a[1][k]) * t))
    }
  }
  return st[st.length - 1][1]
}

/* 降水：没雨的地方完全不涂，别让整张图蒙一层蓝 */
function alphaOf(field, v) {
  if (field === 'precip') {
    /* 从 0 到 0.65mm 连续抬起来，边缘才不会出现一刀切的锯齿 */
    if (v < 0.05) return 0
    const t = Math.min(1, (v - 0.05) / 0.6)
    return 0.10 + 0.44 * t
  }
  /* 风小的地方压淡，别让整屏蒙一层绿；大风才浓 */
  if (field === 'wind') return 0.26 + 0.24 * Math.min(1, Math.max(0, v / 15))
  return 0.62
}

/* 按国界裁一刀：只留国土范围内的颜色，境外和海上不再露出一块方形热力。
   网格坐标 → 画布像素是线性映射，和 Leaflet 贴图时用的 bounds 同一套，所以裁完严丝合缝 */
function clipToBorder(ctx, W, H, g) {
  const rings = BORDER && BORDER.rings
  if (!rings || !rings.length) return false
  const spanLon = g.step * (g.cols - 1)
  const spanLat = g.step * (g.rows - 1)
  if (!spanLon || !spanLat) return false
  try {
    ctx.save()
    ctx.globalCompositeOperation = 'destination-in'
    ctx.beginPath()
    for (const ring of rings) {
      for (let i = 0; i < ring.length; i++) {
        const x = ((ring[i][0] - g.lon0) / spanLon) * W
        const y = ((g.lat0 - ring[i][1]) / spanLat) * H
        if (i === 0) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      }
      ctx.closePath()
    }
    ctx.fillStyle = '#fff'
    ctx.fill()
    ctx.restore()
    return true
  } catch (e) { return false }
}

/* 射线法：这个格点是不是落在国界内。
   图例上的「实况」只统计境内格点——格点是矩形铺的，南边到菲律宾、东边到日本海，
   把境外极值算进来会出现「图例写着 31℃，地图上一片蓝」的错位 */
function inBorder(lon, lat) {
  const rings = BORDER && BORDER.rings
  if (!rings) return true
  for (const ring of rings) {
    let inside = false
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0], yi = ring[i][1]
      const xj = ring[j][0], yj = ring[j][1]
      if (((yi > lat) !== (yj > lat)) && (lon < (xj - xi) * (lat - yi) / (yj - yi) + xi)) inside = !inside
    }
    if (inside) return true
  }
  return false
}
let maskFor = null, maskArr = null
function borderMask(g) {
  if (maskFor === g) return maskArr
  const m = new Uint8Array(g.rows * g.cols)
  for (let r = 0; r < g.rows; r++) {
    for (let c = 0; c < g.cols; c++) {
      m[r * g.cols + c] = inBorder(g.lon0 + c * g.step, g.lat0 - r * g.step) ? 1 : 0
    }
  }
  maskFor = g; maskArr = m
  return m
}

/* 把 rows×cols 的网格双线性插值画成一张彩图，交给 imageOverlay 贴到经纬度范围上 */
function paint(field) {
  const g = grid
  if (!g) return null
  const src = g[field]
  if (!Array.isArray(src) || !src.length) return null
  const rows = g.rows, cols = g.cols
  /* 高宽比必须严格等于格点的行/列比：差 2% 会让色斑整体偏离真实纬度约 1° */
  const W = 720, H = Math.round(W * rows / cols)
  const cv = document.createElement('canvas')
  cv.width = W
  cv.height = H
  const ctx = cv.getContext('2d')
  const stat = { max: -1e9, min: 1e9, n: 0 }
  const img = ctx.createImageData(W, H)
  const d = img.data

  const at = (r, c) => {
    if (r < 0) r = 0; if (r > rows - 1) r = rows - 1
    if (c < 0) c = 0; if (c > cols - 1) c = cols - 1
    const v = src[r * cols + c]
    return typeof v === 'number' && isFinite(v) ? v : null
  }

  for (let y = 0; y < H; y++) {
    const gy = (y / (H - 1)) * (rows - 1)
    const r0 = Math.floor(gy), r1 = Math.min(rows - 1, r0 + 1), fy = gy - r0
    for (let x = 0; x < W; x++) {
      const gx = (x / (W - 1)) * (cols - 1)
      const c0 = Math.floor(gx), c1 = Math.min(cols - 1, c0 + 1), fx = gx - c0
      let sum = 0, wn = 0
      const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy
      const v00 = at(r0, c0), v10 = at(r0, c1), v01 = at(r1, c0), v11 = at(r1, c1)
      if (v00 != null) { sum += v00 * w00; wn += w00 }
      if (v10 != null) { sum += v10 * w10; wn += w10 }
      if (v01 != null) { sum += v01 * w01; wn += w01 }
      if (v11 != null) { sum += v11 * w11; wn += w11 }
      const i = (y * W + x) * 4
      if (wn <= 0.001) { d[i + 3] = 0; continue }
      const v = sum / wn
      const col = rampColor(field, v)
      if (v > stat.max) stat.max = v
      if (v < stat.min) stat.min = v
      stat.n++
      const a = alphaOf(field, v)
      d[i] = col[0]; d[i + 1] = col[1]; d[i + 2] = col[2]
      d[i + 3] = Math.round(a * 255)
    }
  }
  ctx.putImageData(img, 0, 0)
  clipToBorder(ctx, W, H, g)
  /* 实况范围只数境内格点，跟用户实际看到的色斑口径一致 */
  const mask = borderMask(g)
  let mn = 1e9, mx = -1e9, cnt = 0
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue
    const v = src[i]
    if (typeof v !== 'number' || !isFinite(v)) continue
    if (v < mn) mn = v
    if (v > mx) mx = v
    cnt++
  }
  layerMax[field] = cnt ? mx : stat.max
  if (cnt) layerRange[field] = { min: mn, max: mx, n: cnt }
  return cv.toDataURL('image/png')
}

/* 格点的经纬度范围：lat0 是最北一行，latMin 是最南 */
function gridBounds() {
  const g = grid
  const n = g.lat0, s = g.latMin
  const w = g.lon0, e = g.lon0 + (g.cols - 1) * g.step
  /* 高德是 GCJ，图层要和小圆点一起偏，否则色斑整体错位 */
  if (PROVIDERS[provider.value].gcj) {
    const [a, b] = wgs2gcj(n, w)
    const [c, dd] = wgs2gcj(s, e)
    return [[c, b], [a, dd]]
  }
  return [[s, w], [n, e]]
}

async function ensureOverlay(field) {
  if (overlays[field]) return overlays[field]
  const ok = await loadGrid()
  if (!ok) return null
  const url = paint(field)
  if (!url) return null
  const ov = L.imageOverlay(url, gridBounds(), { opacity: 0, zIndex: 5, className: 'wx-fade', interactive: false })
  overlays[field] = ov
  return ov
}

/* 把 active 里的图层同步到地图上：雷达管透明度，格点管挂载与叠放次序。
   两个格点同时开时各出一半不透明度，混色靠屏幕叠加的自然混合，不硬拼 */
async function syncLayers() {
  if (!map) return
  const ks = active.value
  const solo = ks.length === 1

  if (radar) {
    if (ks.includes('radar')) {
      radar.setOpacity(solo ? 0.68 : 0.4)
      if (!map.hasLayer(radar)) radar.addTo(map)
    } else {
      radar.setOpacity(0)
    }
  }

  let missing = false
  for (const k of ['temp', 'precip', 'wind']) {
    const idx = ks.indexOf(k)
    const cached = overlays[k]
    if (idx < 0) {
      if (cached && map.hasLayer(cached)) {
        const o = cached
        o.setOpacity(0)
        setTimeout(() => {
          try { if (map && map.hasLayer(o) && !active.value.includes(k)) map.removeLayer(o) } catch (e) { /* 忽略 */ }
        }, 560)
      }
      continue
    }
    const ov = await ensureOverlay(k)
    if (!ov) { missing = true; continue }
    if (!map.hasLayer(ov)) ov.addTo(map)
    /* 单层给满，双层各 0.62；zIndex 让主层压在上面 */
    const want = solo ? 1 : 0.62
    try { ov.setZIndex(idx === 0 ? 7 : 6) } catch (e) { /* 老浏览器忽略 */ }
    requestAnimationFrame(() => { try { ov.setOpacity(want) } catch (e) { /* 忽略 */ } })
  }

  if (missing) failMsg.value = '格点数据暂时取不到（后台正在向 Open-Meteo 补数据），雷达层不受影响'
  else if (ks.includes('precip') && (layerMax.precip == null || layerMax.precip < 0.2)) {
    failMsg.value = '当前全国格点几乎没有成片降水，雷达层能看到零星回波'
  } else failMsg.value = ''
}

/* 点图层按钮：已开就关掉（至少留一层），没开就叠上去（超过两层顶掉最旧的） */
async function toggleLayer(k) {
  const a = active.value.slice()
  const i = a.indexOf(k)
  if (i >= 0) {
    if (a.length === 1) return
    a.splice(i, 1)
  } else {
    if (a.length >= 2) a.shift()
    a.push(k)
  }
  active.value = a
  if (!a.includes('radar')) { playing.value = false; clearInterval(playTimer) }
  await syncLayers()
}

/* 兼容旧调用点 */
async function selectLayer(k) { return toggleLayer(k) }

function setFrame(i, animate = true) {
  if (!frames.value.length) return
  if (i === frameIdx.value && radar) return
  applyFrame(i, animate)
}

function onScrub(e) {
  playing.value = false
  clearInterval(playTimer)
  setFrame(Number(e.target.value))
}

function togglePlay() {
  playing.value = !playing.value
  clearInterval(playTimer)
  if (playing.value) playTimer = setInterval(() => setFrame((frameIdx.value + 1) % frames.value.length), 620)
}

function expand() {
  open.value = !open.value
  if (open.value) {
    nextTick(async () => {
      await ensureMap()
      if (map) setTimeout(() => map.invalidateSize(), 120)
    })
  } else {
    playing.value = false
    clearInterval(playTimer)
  }
}

watch(() => [props.lat, props.lon], () => {
  if (!open.value || !map) return
  const la = Number(props.lat), lo = Number(props.lon)
  if (!isFinite(la) || !isFinite(lo)) return
  /* 换峰不再自动切底图：保持用户选择，避免每次切山都重拉整套瓦片 */
  const [vla, vlo] = toView(la, lo)
  map.setView([vla, vlo], map.getZoom(), { animate: false })
})

onBeforeUnmount(() => { clearInterval(playTimer); if (map) { map.remove(); map = null } })

function activeName(i) {
  const k = active.value[i]
  const d = LAYERS.find((x) => x.k === k)
  return d ? d.n : ''
}
const curRange = computed(() => {
  const f = curLayer.value.field
  return f ? (layerRange[f] || null) : null
})
function fmtR(v) {
  if (v == null || !isFinite(v)) return '—'
  const a = Math.abs(v)
  return a >= 10 ? String(Math.round(v)) : v.toFixed(1)
}

function timeLabel(t) {
  const d = new Date(t * 1000)
  const p = n => String(n).padStart(2, '0')
  return p(d.getHours()) + ':' + p(d.getMinutes())
}
</script>

<template>
  <section class="mapbox">
    <div class="shead">
      <span class="stitle">天气地图</span>
      <div class="mright">
        <button v-if="open && baseChoices.length > 1" class="gtab" @click="cycleBase">
          底图 {{ PROVIDERS[provider].name }}
        </button>
        <button class="gtab" :class="{ on: open }" @click="expand">{{ open ? '收起' : '展开' }}</button>
      </div>
    </div>

    <div v-show="open" class="mapwrap" :class="[provider, { 'has-scrub': layer === 'radar' && frames.length }]">
      <div ref="el" class="mapcanvas"></div>

      <!-- 左上角图层切换：雷达 / 气温 / 降水 / 风速 -->
      <div class="lybar" role="tablist">
        <button v-for="l in LAYERS" :key="l.k" class="lybtn" :class="{ on: active.includes(l.k), sub: active.indexOf(l.k) > 0 }"
                role="tab" :aria-selected="active.includes(l.k)"
                :title="l.n + '图层（可多选，最多两层叠加）'" @click="toggleLayer(l.k)">
          <i class="lyi" :class="'lyi-' + l.k"></i><span>{{ l.n }}</span>
        </button>
      </div>

      <div class="mapctl">
        <button v-if="hasRadar" class="mbtn" :class="{ on: playing }" @click="togglePlay">{{ playing ? '暂停' : '播放' }}</button>
        <button class="mbtn" :class="{ on: wheelOn }" :title="wheelOk ? '滚轮缩放' : '当前设备触控为主，可手动开启'"
                @click="toggleWheel"><span class="wl-pc">滚轮{{ wheelOn ? '开' : '关' }}</span><span class="wl-touch">双指缩放</span></button>
        <span class="mt">
          <template v-if="layer === 'radar' && frames.length">{{ timeLabel(frames[frameIdx].time) }} 回波<i v-if="frames[frameIdx].fc" class="fc">预报</i><template v-if="twoLayer"> + {{ activeName(1) }}</template></template>
          <template v-else-if="layer === 'radar'">{{ loading ? '加载中…' : '—' }}</template>
          <template v-else>{{ curLayer.n }}<template v-if="gridAt"> · 格点 {{ timeLabel(gridAt / 1000) }}</template><template v-if="twoLayer"> + {{ activeName(1) }}</template></template>
        </span>
      </div>

      <div class="mlegend">
        <span>{{ curLayer.legend }}<template v-if="curRange"> · 境内实况 {{ fmtR(curRange.min) }}~{{ fmtR(curRange.max) }}{{ curLayer.unit }}</template></span>
        <span class="mbar2" :style="{ background: curLayer.bar }"></span>
      </div>

      <div v-if="hasRadar && frames.length" class="mscrub">
        <input type="range" class="mslider" :min="0" :max="frames.length - 1" :value="frameIdx"
               :style="{ '--p': (frames.length > 1 ? frameIdx / (frames.length - 1) * 100 : 100) + '%' }"
               @input="onScrub" aria-label="雷达时间轴">
        <div class="msrow">
          <span>{{ timeLabel(frames[0].time) }}</span>
          <span>{{ timeLabel(frames[frames.length - 1].time) }}</span>
        </div>
      </div>
    </div>

    <p v-show="open" class="mnote">
      <span v-if="failMsg" class="merr">{{ failMsg }}</span>
      <template v-else-if="layer === 'radar'">底图 {{ PROVIDERS[provider].name }} · 雷达 RainViewer · 近 {{ spanMin }} 分钟，10 分钟一帧<template v-if="twoLayer"> · 叠加 {{ activeName(1) }}</template></template>
      <template v-else>底图 {{ PROVIDERS[provider].name }} · {{ curLayer.n }} 全国格点（2.5°，已裁至国界，Open-Meteo 同化）<template v-if="twoLayer"> · 叠加 {{ activeName(1) }}</template></template>
    </p>
  </section>
</template>