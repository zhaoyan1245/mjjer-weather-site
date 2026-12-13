<script setup>
/* 天气地图：底图（高德 / Mapbox 可切）+ 四个图层（雷达 / 气温 / 降水 / 风速）。
   雷达走 RainViewer 逐帧回波，能播放、能拖时间轴；
   气温 / 降水 / 风速 用站内已有的全国格点（2.5° 网格，Open-Meteo 抓取、后端缓存 4 小时），
   前端做双线性插值画成色斑，不再额外依赖任何瓦片服务。 */
import { ref, shallowRef, reactive, computed, onMounted, onBeforeUnmount, nextTick, watch } from 'vue'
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
  { k: 'snow', n: '降雪', kind: 'grid', field: 'snow', unit: 'cm/h', legend: '0 → 15cm/h', bar: '' },
  { k: 'cloud', n: '云量', kind: 'grid', field: 'cloud', unit: '%', legend: '0 → 100%', bar: '' },
  { k: 'wind', n: '风速', kind: 'grid', field: 'wind', unit: 'm/s', legend: '0 → 25m/s', bar: 'linear-gradient(90deg,#78c8ff,#50c8b4,#8ccd5a,#e6d24b,#eb8c3c,#d24646)' }
]

/* 色标：值 → RGB，中间线性插值 */
const RAMPS = {
  temp: [[-30, [58, 60, 160]], [-15, [60, 110, 200]], [0, [70, 180, 215]], [10, [90, 195, 120]], [20, [235, 215, 80]], [30, [238, 140, 60]], [40, [210, 70, 70]]],
  wind: [[0, [120, 200, 255]], [3, [80, 200, 180]], [8, [140, 205, 90]], [13, [230, 210, 75]], [18, [235, 140, 60]], [25, [210, 70, 70]]],
  precip: [[0, [150, 215, 255]], [0.5, [100, 170, 240]], [2, [70, 120, 225]], [6, [110, 80, 210]], [15, [150, 60, 190]]],
  /* 降雪/云量跟全国图同一套色带，两张地图看同一个天气系统时颜色不会打架 */
  snow: [[0, [226, 243, 255]], [1, [168, 216, 255]], [2, [126, 174, 246]], [4, [146, 128, 236]], [8, [196, 156, 244]], [15, [236, 222, 255]]],
  cloud: [[0, [40, 52, 70]], [25, [90, 104, 124]], [50, [150, 162, 178]], [75, [205, 214, 226]], [100, [240, 245, 252]]]
}

/* 图例的色条和范围文字都从 RAMPS 生成，避免「色标一套、图例另一套」 */
function cHex(c) { return '#' + c.map((x) => x.toString(16).padStart(2, '0')).join('') }
function barFor(field) {
  const r = RAMPS[field]
  if (!r) return ''
  const v0 = r[0][0], v1 = r[r.length - 1][0]
  const stops = r.map(([v, c]) => cHex(c) + ' ' + (((v - v0) / (v1 - v0)) * 100).toFixed(1) + '%')
  return 'linear-gradient(90deg,' + stops.join(',') + ')'
}
function legendFor(field, unit) {
  const r = RAMPS[field]
  if (!r) return ''
  return r[0][0] + ' → ' + r[r.length - 1][0] + (unit || '')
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
/* 用 shallowRef：帧里的数值数组会被逐像素读上百万次，ref 的深层 Proxy 会让每次读取都过一遍拦截器，
   实测能把一帧渲染拖到 200ms。shallowRef 不做深层转换，数组保持原生 */
const gridFrames = shallowRef([])  // 格点预报帧：[{ t, temp[], precip[], wind[] }]
const gridIdx = ref(0)      // 当前帧
const failMsg = ref('')
/* 定位按钮：只动地图视野，不改整页天气（换地点是顶栏那个「重新定位」的事），
   被拒或超时就把视野收回当前地点，保证按下去总有反应 */
const locating = ref(false)
const locTip = ref('')
let locTipTimer = null
function say(t, ms) {
  locTip.value = t
  clearTimeout(locTipTimer)
  if (t) locTipTimer = setTimeout(() => { locTip.value = '' }, ms || 2800)
}
const provider = ref('amap')
const wheelOk = ref(true)       // 当前设备是否具备精确指针（鼠标/触控板）
const wheelPref = ref(null)     // 用户选择：null=跟随设备，true/false=手动
const wheelOn = ref(true)

let map = null, base = null, radar = null, L = null, locateBtn = null, meMark = null
let playTimer = null
const el = ref(null)
let grid = null                          // 后端格点：{rows,cols,temp,precip,wind...}
/* field -> { a, b, on }：每场两叠常驻图层，换帧时新帧先进隐藏层再交叉淡入，
   DOM 不增删，过渡才有稳定的起点，不会出现「一黑一亮」 */
const overlays = {}
const layerMax = {}                      // field -> 该场最大值，用来判断「这一层是不是全空」
const layerRange = reactive({})          // field -> {min,max}，图例上标实况范围
let curOverlay = null

const curLayer = computed(() => LAYERS.find((l) => l.k === layer.value) || LAYERS[0])
const isGridLayer = computed(() => curLayer.value.kind === 'grid')
const curBar = computed(() => (isGridLayer.value ? barFor(curLayer.value.field) : curLayer.value.bar))
const curLegend = computed(() => (isGridLayer.value ? legendFor(curLayer.value.field, curLayer.value.unit) : curLayer.value.legend))
/* 播放：雷达有帧就播；格点层有 2 帧以上就播（主层决定播谁，叠加层跟着主层走） */
const canPlay = computed(() => (isGridLayer.value ? gridFrames.value.length > 1 : frames.value.length > 1))
const canScrub = computed(() => (isGridLayer.value ? gridFrames.value.length > 1 : frames.value.length > 1))
const animIdx = computed(() => (isGridLayer.value ? gridIdx.value : frameIdx.value))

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
    const zoomCtl = L.control.zoom({ position: 'bottomright', zoomInTitle: '放大', zoomOutTitle: '缩小' }).addTo(map)

    /* 定位按钮同角，插到缩放按钮前面：同一个角里控件按 DOM 顺序从上往下排，
       这样它正好占「＋/－」上面那一格；切到带进度条的雷达层时两者会一起上抬 */
    const LocateCtl = L.Control.extend({
      options: { position: 'bottomright' },
      onAdd() {
        const b = L.DomUtil.create('button', 'maploc')
        b.type = 'button'
        b.title = '定位到我的位置'
        b.setAttribute('aria-label', '定位到我的位置')
        b.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">'
          + '<circle cx="12" cy="12" r="3.4"/><path d="M12 2.6v3.2M12 18.2v3.2M2.6 12h3.2M18.2 12h3.2"/>'
          + '<circle cx="12" cy="12" r="7.4" stroke-opacity=".55"/></svg>'
        locateBtn = b
        L.DomEvent.on(b, 'click', (e) => { L.DomEvent.stop(e); doLocate() })
        return b
      }
    })
    const locCtl = new LocateCtl().addTo(map)
    try {
      const zc = zoomCtl.getContainer(), lc = locCtl.getContainer()
      if (zc && lc && zc.parentNode === lc.parentNode) zc.parentNode.insertBefore(lc, zc)
    } catch (e) { /* 排不进去就按默认顺序，不影响功能 */ }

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
    map.on('zoomstart', () => { gen++ })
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

/* 瓦片优先走自家反代 /rt（香港 VPS 缓存 + 长连接）。
   直连源站是德国 Hetzner 单点，国内电信要穿国际出口，握手 0.4~2.2s，缺口率高；
   反代探不通时再退回直连，保证不再出现「整块雷达都不出来」 */
let radarHost = '/rt'
const radarUrl = (path) => radarHost + path + '/256/{z}/{x}/{y}/2/1_1.png'
const RV_DIRECT = 'https://tilecache.rainviewer.com'

function mkRadarLayer(path) {
  return L.tileLayer(radarUrl(path), {
    opacity: 0, maxZoom: 13, maxNativeZoom: 6, zIndex: 5, className: 'rz-fade'
  })
}

/* 两个固定图层轮着当前台（前一版是每帧新建一层）。
   换帧只改 URL 和透明度，DOM 不再 churn —— 容器一直在文档里，
   CSS 过渡才有稳定的起始态；否则新插入的元素常常「过渡停在 0」，看起来就是画面一黑一亮 */
let bufA = null, bufB = null, front = null, back = null
let swapping = false
let gen = 0                     // 缩放代次：map 每次 zoomstart 自增，作废进行中的换帧
let stalls = 0          // 连着几次等不到瓦片，3 次就认倒霉并停下

function ensureBufs(path) {
  if (bufA) return
  bufA = mkRadarLayer(path)
  bufB = mkRadarLayer(path)
  bufA.__path = path
  bufB.__path = path
  bufA.addTo(map)
  bufB.addTo(map)
  front = bufA
  back = bufB
  radar = bufA
}

function setBuf(ly, path) {
  if (!ly || ly.__path === path) return
  ly.__path = path
  ly.setUrl(radarUrl(path))
}

/* 这一层的瓦片是不是都到位了：逐个看 <img> 的 complete / naturalWidth。
   不用 layer.isLoading()，因为 addTo 之后它有一拍是假阴性 */
/* 自己用 rAF 插值做淡入淡出。
   之前靠 CSS transition 时，插值会被别处的 setOpacity 打断、或在新元素上停在 0，
   画面就一会儿黑一会儿亮。现在两个容器常驻，插值由我们逐帧写，行为完全可预期 */
let fadeT = 0
function stopFade() {
  if (fadeT) { cancelAnimationFrame(fadeT); fadeT = 0 }
}
function paintOp(ly, v) {
  if (!ly) return
  ly.options.opacity = v
  const c = ly.getContainer && ly.getContainer()
  if (c) c.style.opacity = String(v)
}
function fadeTo(show, hide, target, dur) {
  stopFade()
  const t0 = performance.now()
  const a0 = (show && show.options.opacity) || 0
  const b0 = (hide && hide.options.opacity) || 0
  const step = (now) => {
    const k = Math.min(1, (now - t0) / dur)
    if (show) paintOp(show, +(a0 + (target - a0) * k).toFixed(3))
    if (hide) paintOp(hide, +(b0 * (1 - k)).toFixed(3))
    fadeT = k < 1 ? requestAnimationFrame(step) : 0
  }
  fadeT = requestAnimationFrame(step)
}

function tilesReady(ly) {
  const c = ly && ly.getContainer && ly.getContainer()
  if (!c) return false
  const imgs = c.querySelectorAll('img.leaflet-tile')
  if (!imgs.length) return false
  /* 只让「还在下载」的瓦片挡路：complete=false 才是真的没回来。
     已经回来但没像素的（404 / 空图，低缩放下常见）直接放过，
     否则一张永远 404 的瓦片就能把整帧锁死，表现就是「点了播放但不动」 */
  for (let k = 0; k < imgs.length; k++) if (!imgs[k].complete) return false
  return true
}

/* 把「下一帧」塞进后台那层（透明度 0），瓦片先下好，轮到它时只需拨一下透明度 */
function preloadFrame(i) {
  if (!map || !frames.value.length || !back) return
  const f = frames.value[i % frames.value.length]
  if (!f) return
  setBuf(back, f.path)
}

/* 旧的预载接口：现在预载就是后台那层本身，不用再单独建/删图层 */
function dropPre() { /* 后台层与前台层同生共死，留着不额外占资源 */ }

function dropLayer(ly) {
  if (!ly) return
  try { if (map && map.hasLayer(ly)) map.removeLayer(ly) } catch (e) { /* 忽略 */ }
}

/* 交叉淡入：新帧在下、旧帧在上各淡一半，回波像云一样「化」过去。
   两条硬规矩：
   1) 瓦片没到就不换，旧帧一直挂在上面 —— 宁可慢半拍，也不要「点了播放却什么都不动」；
   2) 连着几次都等不到就明说并停下，别让人对着静止的图猜 */
function applyFrame(i, animate) {
  if (!map || !frames.value.length) return
  const f = frames.value[i]
  if (!f) return
  ensureBufs(f.path)

  /* 雷达被关掉时（理论上不会在播）保持 0，别把已隐藏的层又提起来 */
  const on = active.value.includes('radar')
  const rOp = on ? (active.value.length === 1 ? 0.68 : 0.4) : 0

  /* 静态定位（首帧、拖时间轴）：直接换前台，不做过渡 */
  if (!animate) {
    const b = back
    setBuf(b, f.path)
    stopFade()
    paintOp(front, 0)
    paintOp(b, rOp)
    const t = front; front = b; back = t
    radar = front
    frameIdx.value = i
    swapping = false
    stalls = 0
    if (playing.value) preloadFrame(i + 1)
    return
  }

  if (swapping) return            // 上一帧还在等瓦片，这一拍跳过
  swapping = true
  const prevI = frameIdx.value
  const g = gen                     // 记录当前缩放代次，中途缩放过就作废这一拍
  const b = back
  setBuf(b, f.path)

  let done = false
  const t0 = Date.now()
  /* 用独立定时器轮询，不用递归 —— 递归里任何一次异常都会把链子打断，
     swapping 永远挂着 true，之后每一拍都早退，表现就是「点了播放但一动不动」 */
  const finish = (ok) => {
    if (done) return
    done = true
    clearInterval(wd)
    swapping = false

    if (!ok) {
      /* 这一拍不换：旧帧继续留在屏幕上，后台层保持这个 URL，下一拍照样重试 */
      frameIdx.value = prevI
      stalls++
      if (stalls >= 3) {
        stalls = 0
        playing.value = false
        clearInterval(playTimer)
        failMsg.value = '雷达瓦片加载不动，已暂停播放，网络好些再点一次'
      }
      return
    }

    stalls = 0
    fadeTo(b, front, rOp, 320)
    const t = front; front = b; back = t
    radar = front
    frameIdx.value = i
    if (playing.value) preloadFrame(i + 1)
  }

  const wd = setInterval(() => {
    if (done) { clearInterval(wd); return }
    if (g !== gen) {               // 缩放把瓦片全换了一批，这次等待没有意义
      stalls = 0
      finish(false)
      return
    }
    let ok = false
    try { ok = tilesReady(b) } catch (e) { ok = false }
    if (ok) { finish(true); return }
    /* 4 秒都等不到才放弃这一拍：慢网上一帧 8 片大约 1~3 秒，门槛太低会把正常的慢网当成故障 */
    if (Date.now() - t0 > 4000) finish(false)
  }, 120)
}

async function loadRadar() {
  try {
    let j = null
    try {
      const r1 = await fetch('/rt/frames.json', { cache: 'default' })
      if (r1.ok) j = await r1.json()
    } catch (e) { j = null }
    if (!j) {
      /* 反代不通就直连；同时把瓦片也拨回直连，免得帧拿到了图却一晚上都下不来 */
      radarHost = RV_DIRECT
      const r2 = await fetch('https://api.rainviewer.com/public/weather-maps.json', { cache: 'no-store' })
      if (!r2.ok) throw new Error('rainviewer')
      j = await r2.json()
    }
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
      /* 有 hourly 帧就拿来播；老缓存没有 frames，自动退回单帧（按钮不出现） */
      const hs = Array.isArray(j.hours) ? j.hours : null
      gridFrames.value = Array.isArray(j.frames) && hs
        ? j.frames.map((f, i) => ({
            t: (Date.parse(hs[i] + ':00Z') || 0),
            temp: f.temp, precip: f.precip, wind: f.wind,
            snow: f.snow || null, cloud: f.cloud || null,
          })).filter((f) => f.t)
        : []
      gridIdx.value = 0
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
  if (field === 'snow') {
    /* 同全国图：2.5° 方块双线性插值会在「有值挨着空值」处切出硬边，低值按比例淡出 */
    if (v < 0.2) return 0
    const t = Math.min(1, v / 0.5)
    return 0.12 + 0.46 * t
  }
  if (field === 'cloud') {
    /* 晴空就让它透出底图，别整张蒙一层灰；满云量也只到 0.36，还能看见省界 */
    if (v < 5) return 0
    return 0.10 + 0.26 * Math.min(1, v / 100)
  }
  if (field === 'wind') return 0.26 + 0.24 * Math.min(1, Math.max(0, v / 15))
  return 0.62
}

/* 按国界裁一刀：只留国土范围内的颜色，境外和海上不再露出一块方形热力。
   网格坐标 → 画布像素是线性映射，和 Leaflet 贴图时用的 bounds 同一套，所以裁完严丝合缝 */
function clipToBorder(ctx, W, H, g) {
  const rings = BORDER && BORDER.rings
  if (!rings || !rings.length) return false
  const h = g.step / 2
  const spanLon = g.step * g.cols
  const spanLat = g.step * g.rows
  if (!spanLon || !spanLat) return false
  try {
    ctx.save()
    ctx.globalCompositeOperation = 'destination-in'
    ctx.beginPath()
    for (const ring of rings) {
      for (let i = 0; i < ring.length; i++) {
        const x = ((ring[i][0] - (g.lon0 - h)) / spanLon) * W
        const y = (((g.lat0 + h) - ring[i][1]) / spanLat) * H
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

/* 只画视口窗口时的国界裁剪：把国界坐标按窗口比例缩放 */
function clipToBorderWin(ctx, W, H, g, win) {
  if (!win) return clipToBorder(ctx, W, H, g)
  const rings = BORDER && BORDER.rings
  if (!rings || !rings.length) return false
  const h = g.step / 2
  const spanLon = g.step * g.cols
  const spanLat = g.step * g.rows
  if (!spanLon || !spanLat) return false
  const du = win.u1 - win.u0, dv = win.v1 - win.v0
  if (du <= 0 || dv <= 0) return false
  try {
    ctx.save()
    ctx.globalCompositeOperation = 'destination-in'
    ctx.beginPath()
    for (const ring of rings) {
      for (let i = 0; i < ring.length; i++) {
        const x = (((ring[i][0] - (g.lon0 - h)) / spanLon) - win.u0) / du * W
        const y = ((((g.lat0 + h) - ring[i][1]) / spanLat) - win.v0) / dv * H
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

/* ---------------- 格点绘制：直接画进常驻 canvas，不再走 PNG dataURL ----------------
   以前每帧 canvas.toDataURL() → <img src=data:...>：编码、base64、解码、GC 全压主线程，
   实测播放时 3.5 秒里有 3.2 秒是长任务（主线程 90% 被占），这就是「卡」的根。
   现在每个格点层就是一个常驻 <canvas>，插值结果直接 putImageData，浏览器只做合成。 */
const F32 = new Map()        // `${field}:${帧}` → Float32Array（NaN 表示缺测）
function frameArr(field, idx) {
  const g = grid
  if (!g) return null
  if (gridFrames.value.length) {
    const f = gridFrames.value[Math.min(idx, gridFrames.value.length - 1)]
    return f ? f[field] : null
  }
  return g[field]
}
function f32For(field, idx) {
  const key = field + ':' + idx
  let a = F32.get(key)
  if (a) return a
  const src = frameArr(field, idx)
  if (!Array.isArray(src)) return null
  a = new Float32Array(src.length)
  for (let i = 0; i < src.length; i++) {
    const v = src[i]
    a[i] = (typeof v === 'number' && isFinite(v)) ? v : NaN
  }
  if (F32.size > 120) F32.clear()
  F32.set(key, a)
  return a
}

/* 色标查表：值量化到 0.1，避免每个像素都跑一遍分段线性插值 */
const LUT = {}
function lutFor(field) {
  if (LUT[field]) return LUT[field]
  const min = field === 'temp' ? -45 : 0
  const max = field === 'temp' ? 50 : field === 'precip' ? 25
    : field === 'cloud' ? 100 : field === 'snow' ? 20 : 40
  const step = 0.1
  const n = Math.round((max - min) / step) + 1
  const R = new Uint8Array(n), G = new Uint8Array(n), B = new Uint8Array(n), A = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    const v = min + i * step
    const c = rampColor(field, v)
    R[i] = c[0]; G[i] = c[1]; B[i] = c[2]
    A[i] = Math.round(alphaOf(field, v) * 255)
  }
  LUT[field] = { min, step, n, R, G, B, A }
  return LUT[field]
}

/* 把「已按时间混合好的场」画进画布：C 是 rows×cols 的 Float32Array */
let blendBuf = null
function blendField(field, i0, i1, w) {
  const g = grid
  const A = f32For(field, i0)
  if (!A) return null
  if (!gridFrames.value.length || w <= 0.001) return A
  const B = f32For(field, i1)
  if (!B) return A
  const n = A.length
  if (!blendBuf || blendBuf.length !== n) blendBuf = new Float32Array(n)
  const C = blendBuf
  for (let i = 0; i < n; i++) {
    const a = A[i], b = B[i]
    if (a === a && b === b) C[i] = a + (b - a) * w
    else C[i] = (a === a) ? a : b
  }
  return C
}

/* 真正画一帧：C 为插值混合后的场（雨丝撤掉后不再需要原始 A/B 与相位） */
function drawGrid(ctx, field, g, W, H, C, withStat, win) {
  const rows = g.rows, cols = g.cols
  let img = ctx.__img
  if (!img || img.width !== W || img.height !== H) {
    img = ctx.createImageData(W, H)
    ctx.__img = img
  }
  const d = img.data
  const lut = lutFor(field)
  const mn = lut.min, st = lut.step, ln = lut.n
  const LR = lut.R, LG = lut.G, LB = lut.B, LA = lut.A
  /* win 是「画布只覆盖视口的哪一块」（0~1 的比例）。不传就是整幅 */
  const u0 = win ? win.u0 : 0, du = win ? (win.u1 - win.u0) : 1
  const v0 = win ? win.v0 : 0, dv = win ? (win.v1 - win.v0) : 1
  /* u∈[0,1] 映射到「外扩后的整幅」，格心落在 (i+0.5)/cols 处 */
  const sx = cols * du / (W - 1), sy = rows * dv / (H - 1)
  const bx = u0 * cols - 0.5, by = v0 * rows - 0.5
  let di = 0
  for (let y = 0; y < H; y++) {
    let gy = by + y * sy
    if (gy < 0) gy = 0; else if (gy > rows - 1) gy = rows - 1
    const r0 = gy | 0
    const r1 = r0 + 1 < rows ? r0 + 1 : rows - 1
    const fy = gy - r0
    const o0 = r0 * cols, o1 = r1 * cols
    const wy0 = 1 - fy, wy1 = fy
    for (let x = 0; x < W; x++, di += 4) {
      let gx = bx + x * sx
      if (gx < 0) gx = 0; else if (gx > cols - 1) gx = cols - 1
      const c0 = gx | 0
      const c1 = c0 + 1 < cols ? c0 + 1 : cols - 1
      const fx = gx - c0
      const wx0 = 1 - fx, wx1 = fx
      const v00 = C[o0 + c0], v10 = C[o0 + c1], v01 = C[o1 + c0], v11 = C[o1 + c1]
      let sum = 0, wn = 0, k
      if (v00 === v00) { k = wx0 * wy0; sum += v00 * k; wn += k }
      if (v10 === v10) { k = wx1 * wy0; sum += v10 * k; wn += k }
      if (v01 === v01) { k = wx0 * wy1; sum += v01 * k; wn += k }
      if (v11 === v11) { k = wx1 * wy1; sum += v11 * k; wn += k }
      if (wn < 0.001) { d[di + 3] = 0; continue }
      const v = sum / wn
      let li = ((v - mn) / st) | 0
      if (li < 0) li = 0; else if (li >= ln) li = ln - 1
      d[di] = LR[li]; d[di + 1] = LG[li]; d[di + 2] = LB[li]; d[di + 3] = LA[li]
    }
  }
  ctx.putImageData(img, 0, 0)
  clipToBorderWin(ctx, W, H, g, win)
  if (!withStat) return null
  const mask = borderMask(g)
  let mnV = 1e9, mxV = -1e9, cnt = 0
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue
    const v = C[i]
    if (!(v === v)) continue
    if (v < mnV) mnV = v
    if (v > mxV) mxV = v
    cnt++
  }
  return cnt ? { min: mnV, max: mxV, n: cnt } : null
}

/* 格点的经纬度范围：lat0 是最北一行，latMin 是最南 */
/* 格点是 2.5° 网格的「格心」：第 0 列不是地图左边界，而是第一个格子的中心。
   所以整幅色斑的范围要比「首末格心」各外扩半格，否则最外一圈格子只有半边、
   城市点和色斑会整体错位半格（北京/上海那种偏心就是这么来的） */
function halfStep() { return grid ? grid.step / 2 : 0 }
function gridBounds() {
  const g = grid
  const h = g.step / 2
  const n = g.lat0 + h, s = g.latMin - h
  const w = g.lon0 - h, e = g.lon0 + (g.cols - 1) * g.step + h
  /* 高德是 GCJ，图层要和小圆点一起偏，否则色斑整体错位 */
  if (PROVIDERS[provider.value].gcj) {
    const [a, b] = wgs2gcj(n, w)
    const [c, dd] = wgs2gcj(s, e)
    return [[c, b], [a, dd]]
  }
  return [[s, w], [n, e]]
}

/* ---------------- 格点图层：一个常驻 canvas ----------------
   Leaflet 的 imageOverlay 只吃 URL，换图必须重新编码；要连续动画就只能自己挂 canvas。
   尺寸按当前缩放算，位图分辨率封顶 640 宽，再缩放由浏览器合成（GPU） */
/* 这个组件里 L 是异步 import 进来的，顶层直接写 L.Layer.extend 会在 setup 阶段炸，
   所以类在第一次真正要建层时才生成 */
let GridCls = null
function gridClass() {
  if (GridCls) return GridCls
  GridCls = L.Layer.extend({
  initialize: function (field) {
    L.setOptions(this, { opacity: 0, zIndex: 5 })
    this._field = field
    this._spec = null
    const cv = document.createElement('canvas')
    cv.style.position = 'absolute'
    cv.style.pointerEvents = 'none'
    cv.style.opacity = '0'
    this._cv = cv
  },
  onAdd: function (map) {
    this._map = map
    map.getPanes().overlayPane.appendChild(this._cv)
    map.on('move', this._onMove, this)
    map.on('zoomend viewreset resize moveend', this._place, this)
    this._place()
    return this
  },
  _onMove: function () { this._place(false) },
  onRemove: function (map) {
    map.off('move', this._onMove, this)
    map.off('zoomend viewreset resize moveend', this._place, this)
    if (this._cv.parentNode) this._cv.parentNode.removeChild(this._cv)
    this._map = null
    return this
  },
  /* 画布只覆盖「格点范围 ∩ 视口」，不再铺满整幅 2700×2000 的容器：
     铺满时浏览器每帧要对几百万像素做大图缩放合成，VM 上软栅格化直接掉一半帧 */
  _place: function (redraw) {
    const m = this._map
    if (!m || !grid) return
    const b = gridBounds()
    const p0 = m.latLngToLayerPoint(b[0])
    const p1 = m.latLngToLayerPoint(b[1])
    const gx0 = Math.min(p0.x, p1.x), gx1 = Math.max(p0.x, p1.x)
    const gy0 = Math.min(p0.y, p1.y), gy1 = Math.max(p0.y, p1.y)
    if (gx1 - gx0 < 2 || gy1 - gy0 < 2) return
    /* getPixelBounds 是「CRS 绝对像素」，latLngToLayerPoint 是「相对 pixelOrigin」，
       两者差一个原点，必须先换算再加，否则交集永远为空 */
    const pb = m.getPixelBounds()
    const org = m.getPixelOrigin()
    const vx0 = pb.min.x - org.x, vy0 = pb.min.y - org.y
    const vx1 = pb.max.x - org.x, vy1 = pb.max.y - org.y
    const M = 96
    const l = Math.max(gx0, vx0 - M), t = Math.max(gy0, vy0 - M)
    const r = Math.min(gx1, vx1 + M), bt = Math.min(gy1, vy1 + M)
    if (r - l < 2 || bt - t < 2) { this._cv.style.display = 'none'; return }
    this._cv.style.display = ''
    L.DomUtil.setPosition(this._cv, L.point(l, t))
    const w = Math.round(r - l), h = Math.round(bt - t)
    /* 关键：_place 拿到的是墨卡托「层像素」，而格点索引是按经纬度线性铺的。
       直接把像素比例当经纬度比例用，南北方向会整体错位（画面越往北越明显），
       所以这里把画布四角换算回经纬度，再算窗口比例 */
    const gs = Math.min(b[0][0], b[1][0]), gn = Math.max(b[0][0], b[1][0])
    const gw = Math.min(b[0][1], b[1][1]), ge = Math.max(b[0][1], b[1][1])
    const tl = m.layerPointToLatLng(L.point(l, t))
    const br = m.layerPointToLatLng(L.point(r, bt))
    const dLat = gn - gs || 1, dLon = ge - gw || 1
    this._win = {
      u0: (tl.lng - gw) / dLon, u1: (br.lng - gw) / dLon,
      v0: (gn - tl.lat) / dLat, v1: (gn - br.lat) / dLat,
    }
    this._cv.style.width = w + 'px'
    this._cv.style.height = h + 'px'
    const MAX_PIX = 420000
    const sc = Math.min(1, Math.sqrt(MAX_PIX / (w * h)))
    const bw = Math.max(160, Math.round(w * sc))
    const bh = Math.max(80, Math.round(h * sc))
    if (this._cv.width !== bw || this._cv.height !== bh) {
      this._cv.width = bw
      this._cv.height = bh
    }
    if (redraw !== false) this._draw()
  },
  setOpacity: function (v) { this.options.opacity = v; this._cv.style.opacity = String(v); return this },
  getOpacity: function () { return this.options.opacity || 0 },
  setZIndex: function (z) { this._cv.style.zIndex = String(z); return this },
  /* spec: { i0, i1, w, phase, stat } */
  setSpec: function (spec) { this._spec = spec; this._draw(); return this },
  _draw: function () {
    const m = this._map
    if (!m || !grid || !this._spec) return
    const W = this._cv.width, H = this._cv.height
    if (!W || !H) return
    const sp = this._spec
    const C = blendField(this._field, sp.i0, sp.i1, sp.w || 0)
    if (!C) return
    const ctx = this._cv.getContext('2d')
    const range = drawGrid(ctx, this._field, grid, W, H, C, sp.stat, this._win)
    if (range) {
      layerMax[this._field] = range.max
      layerRange[this._field] = range
    }
  }
  })
  return GridCls
}


/* ---------------- WebGL 格点层 ----------------
   一个全屏四边形 + 一张 rows×cols 的数据纹理（16 位精度打包进 R/G 两个通道）
   + 一张 256×1 色标纹理 + 一张国界蒙版纹理。
   每帧只做三件事：上传约 1.5KB 的数据、改几个 uniform、一次 draw call。
   双线性插值、缺测点加权、上色全在片元着色器里，CPU 不再逐像素跑循环。
   相对 2D canvas 路线：低端机省掉每帧四十万像素的 JS 循环和整层位图上传，
   对手机会更省电、更凉，而不是更重。拿不到 WebGL 时自动退回 CPU 路线。 */
let GLProbe = null
function glOK() {
  if (GLProbe !== null) return GLProbe
  try {
    const c = document.createElement('canvas')
    c.width = 4; c.height = 4
    const opt = { alpha: true, antialias: false, depth: false, stencil: false }
    const g = c.getContext('webgl', opt) || c.getContext('experimental-webgl', opt)
    if (!g) { GLProbe = false; return GLProbe }
    /* 软件渲染器（SwiftShader / llvmpipe）比 CPU 直画还慢，遇到就直接走 2D 路线 */
    let rend = ''
    try {
      const dbg = g.getExtension('WEBGL_debug_renderer_info')
      rend = String(dbg ? g.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : g.getParameter(g.RENDERER) || '')
    } catch (e) { rend = '' }
    GLProbe = !/swiftshader|llvmpipe|software|basic render/i.test(rend)
  } catch (e) { GLProbe = false }
  return GLProbe
}

const VS_QUAD = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`

/* uv.y 这里要翻一下：WebGL 的 (0,0) 在左下，画布像素 (0,0) 在左上 */
const FS_FIELD = `
precision mediump float;
varying vec2 vUv;
uniform sampler2D uTex;
uniform sampler2D uLut;
uniform sampler2D uMask;
uniform vec2 uGrid;
uniform vec4 uWin;

float dec(vec4 t) { return (t.r * 65280.0 + t.g * 255.0) / 65535.0; }

void main() {
  vec2 uv = vec2(uWin.x + vUv.x * uWin.z, uWin.y + (1.0 - vUv.y) * uWin.w);
  vec2 g = clamp(uv * uGrid - 0.5, vec2(0.0), uGrid - 1.0);
  vec2 fl = floor(g);
  vec2 c0 = clamp(fl, vec2(0.0), uGrid - 1.0);
  vec2 c1 = min(c0 + 1.0, uGrid - 1.0);
  vec2 f = g - fl;
  vec2 s = 1.0 / uGrid;
  vec4 t00 = texture2D(uTex, (vec2(c0.x, c0.y) + 0.5) * s);
  vec4 t10 = texture2D(uTex, (vec2(c1.x, c0.y) + 0.5) * s);
  vec4 t01 = texture2D(uTex, (vec2(c0.x, c1.y) + 0.5) * s);
  vec4 t11 = texture2D(uTex, (vec2(c1.x, c1.y) + 0.5) * s);
  float w00 = (1.0 - f.x) * (1.0 - f.y) * step(0.5, t00.a);
  float w10 = f.x * (1.0 - f.y) * step(0.5, t10.a);
  float w01 = (1.0 - f.x) * f.y * step(0.5, t01.a);
  float w11 = f.x * f.y * step(0.5, t11.a);
  float wn = w00 + w10 + w01 + w11;
  if (wn < 0.001) { gl_FragColor = vec4(0.0); return; }
  float v = (dec(t00) * w00 + dec(t10) * w10 + dec(t01) * w01 + dec(t11) * w11) / wn;
  vec4 col = texture2D(uLut, vec2(clamp(v, 0.0, 1.0) * (255.0 / 256.0) + 0.5 / 256.0, 0.5));
  float m = texture2D(uMask, vec2(vUv.x, 1.0 - vUv.y)).a;
  float a = col.a * m;
  gl_FragColor = vec4(col.rgb * a, a);
}`

let GridGLCls = null
function gridGLClass() {
  if (GridGLCls) return GridGLCls
  const mkShader = (gl, type, src) => {
    const sh = gl.createShader(type)
    gl.shaderSource(sh, src)
    gl.compileShader(sh)
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh) || 'shader')
    return sh
  }
  const mkProg = (gl, vs, fs) => {
    const p = gl.createProgram()
    gl.attachShader(p, mkShader(gl, gl.VERTEX_SHADER, vs))
    gl.attachShader(p, mkShader(gl, gl.FRAGMENT_SHADER, fs))
    gl.linkProgram(p)
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) || 'link')
    return p
  }

  GridGLCls = L.Layer.extend({
  initialize: function (field) {
    L.setOptions(this, { opacity: 0, zIndex: 5 })
    this._field = field
    this._spec = null
    this._mode = 'gl'
    this._gl = null
    const cv = document.createElement('canvas')
    cv.style.position = 'absolute'
    cv.style.pointerEvents = 'none'
    cv.style.opacity = '0'
    this._cv = cv
  },
  onAdd: function (map) {
    this._map = map
    map.getPanes().overlayPane.appendChild(this._cv)
    map.on('move', this._onMove, this)
    map.on('zoomend viewreset resize moveend', this._place, this)
    this._open()
    this._place()
    return this
  },
  _onMove: function () { this._place(false) },
  onRemove: function (map) {
    map.off('move', this._onMove, this)
    map.off('zoomend viewreset resize moveend', this._place, this)
    this._drop()
    if (this._cv.parentNode) this._cv.parentNode.removeChild(this._cv)
    this._map = null
    return this
  },
  _drop: function () {
    const gl = this._gl
    if (!gl) return
    try {
      if (this._texData) gl.deleteTexture(this._texData)
      if (this._texLut) gl.deleteTexture(this._texLut)
      if (this._texMask) gl.deleteTexture(this._texMask)
      if (this._quad) gl.deleteBuffer(this._quad)
      if (this._tp) gl.deleteProgram(this._tp)
    } catch (e) { /* 忽略 */ }
    this._gl = null
  },
  _open: function () {
    const cv = this._cv
    const opt = {
      alpha: true, antialias: false, depth: false, stencil: false,
      premultipliedAlpha: true, preserveDrawingBuffer: true, powerPreference: 'low-power',
    }
    let gl = null
    try { gl = cv.getContext('webgl', opt) || cv.getContext('experimental-webgl', opt) } catch (e) { gl = null }
    if (!gl) { this._use2D(); return }
    let ok = true
    try {
      this._tp = mkProg(gl, VS_QUAD, FS_FIELD)
    } catch (e) { ok = false }
    if (!ok) { this._use2D(); return }
    gl.useProgram(this._tp)
    this._u = {
      tex: gl.getUniformLocation(this._tp, 'uTex'),
      lut: gl.getUniformLocation(this._tp, 'uLut'),
      mask: gl.getUniformLocation(this._tp, 'uMask'),
      grid: gl.getUniformLocation(this._tp, 'uGrid'),
      win: gl.getUniformLocation(this._tp, 'uWin'),
    }
    const aPos = gl.getAttribLocation(this._tp, 'aPos')
    this._quad = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, this._quad)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
    gl.enableVertexAttribArray(aPos)
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0)
    this._quadAP = aPos

    const tex = (unit, filter) => {
      const t = gl.createTexture()
      gl.activeTexture(gl.TEXTURE0 + unit)
      gl.bindTexture(gl.TEXTURE_2D, t)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      return t
    }
    /* 数据纹理必须 NEAREST：16 位值拆在两通道里，线性过滤会在进位处出错 */
    this._texData = tex(0, gl.NEAREST)
    this._texLut = tex(1, gl.LINEAR)
    this._texMask = tex(2, gl.LINEAR)
    gl.disable(gl.DEPTH_TEST)
    gl.clearColor(0, 0, 0, 0)
    this._gl = gl
    cv.addEventListener('webglcontextlost', (ev) => {
      ev.preventDefault()
      this._gl = null
      /* 上下文丢了就退回 CPU 路线：宁可慢一点，也不能白一块 */
      setTimeout(() => { try { this._use2D() } catch (e) { /* 忽略 */ } }, 300)
    }, false)
  },
  /* WebGL 不可用 / 上下文丢失时的兜底：把画布换成 2D，沿用原来的 CPU 绘制 */
  _use2D: function () {
    if (this._mode === '2d') return
    this._mode = '2d'
    this._drop()
    /* 一个 canvas 只能有一种上下文：已经拿过 webgl 的 canvas 再 getContext('2d') 只会返回 null，
       所以这里直接换一块干净的 2D 画布，位置和透明度照抄过来 */
    const old = this._cv
    const cv = document.createElement('canvas')
    cv.style.position = old.style.position || 'absolute'
    cv.style.pointerEvents = 'none'
    cv.style.opacity = old.style.opacity || '0'
    cv.style.width = old.style.width
    cv.style.height = old.style.height
    if (old.parentNode) old.parentNode.replaceChild(cv, old)
    this._cv = cv
    this._maskKey = null
    if (this._map) this._place()
  },
  _place: function (redraw) {
    const m = this._map
    if (!m || !grid) return
    const b = gridBounds()
    const p0 = m.latLngToLayerPoint(b[0])
    const p1 = m.latLngToLayerPoint(b[1])
    const gx0 = Math.min(p0.x, p1.x), gx1 = Math.max(p0.x, p1.x)
    const gy0 = Math.min(p0.y, p1.y), gy1 = Math.max(p0.y, p1.y)
    if (gx1 - gx0 < 2 || gy1 - gy0 < 2) return
    const pb = m.getPixelBounds()
    const org = m.getPixelOrigin()
    const M = 96
    const l = Math.max(gx0, pb.min.x - org.x - M), t = Math.max(gy0, pb.min.y - org.y - M)
    const r = Math.min(gx1, pb.max.x - org.x + M), bt = Math.min(gy1, pb.max.y - org.y + M)
    if (r - l < 2 || bt - t < 2) { this._cv.style.display = 'none'; return }
    this._cv.style.display = ''
    L.DomUtil.setPosition(this._cv, L.point(l, t))
    const w = Math.round(r - l), h = Math.round(bt - t)
    /* 同 2D 路线：像素比例 ≠ 经纬度比例，画布四角换回经纬度再算窗口 */
    const gs = Math.min(b[0][0], b[1][0]), gn = Math.max(b[0][0], b[1][0])
    const gw = Math.min(b[0][1], b[1][1]), ge = Math.max(b[0][1], b[1][1])
    const tl = m.layerPointToLatLng(L.point(l, t))
    const br = m.layerPointToLatLng(L.point(r, bt))
    const dLat = gn - gs || 1, dLon = ge - gw || 1
    this._win = {
      u0: (tl.lng - gw) / dLon, u1: (br.lng - gw) / dLon,
      v0: (gn - tl.lat) / dLat, v1: (gn - br.lat) / dLat,
    }
    this._cv.style.width = w + 'px'
    this._cv.style.height = h + 'px'
    let bw, bh
    if (this._mode === 'gl') {
      /* 内部分辨率封顶 720×430：手机上再高的屏也没必要，GPU 放大几乎免费，
         而填充率是低端机唯一真正在意的指标 */
      const sc = Math.min(1, 720 / w, 430 / h)
      bw = Math.max(160, Math.round(w * sc))
      bh = Math.max(90, Math.round(h * sc))
    } else {
      const MAX_PIX = 420000
      const sc = Math.min(1, Math.sqrt(MAX_PIX / (w * h)))
      bw = Math.max(160, Math.round(w * sc))
      bh = Math.max(80, Math.round(h * sc))
    }
    const changed = this._cv.width !== bw || this._cv.height !== bh
    if (changed) { this._cv.width = bw; this._cv.height = bh; this._maskKey = null }
    this._bw = bw; this._bh = bh
    if (this._gl) this._gl.viewport(0, 0, bw, bh)
    if (redraw !== false) this._draw()
  },
  setOpacity: function (v) { this.options.opacity = v; this._cv.style.opacity = String(v); return this },
  getOpacity: function () { return this.options.opacity || 0 },
  setZIndex: function (z) { this._cv.style.zIndex = String(z); return this },
  setSpec: function (spec) { this._spec = spec; this._draw(); return this },
  _draw: function () {
    if (this._mode === '2d' || !this._gl) return this._draw2D()
    const gl = this._gl
    const sp = this._spec
    if (!sp || !grid) return
    const g = grid
    const W = this._bw, H = this._bh
    if (!W || !H) return
    const C = blendField(this._field, sp.i0, sp.i1, sp.w || 0)
    if (!C) return
    const lut = lutFor(this._field)
    const span = lut.step * (lut.n - 1)

    /* 1) 数据纹理：没有值就 A=0，着色器按权重跳过 */
    if (!this._dbuf || this._dbuf.length !== g.rows * g.cols * 4) this._dbuf = new Uint8Array(g.rows * g.cols * 4)
    const buf = this._dbuf
    for (let i = 0, o = 0; i < C.length; i++, o += 4) {
      const v = C[i]
      if (v === v) {
        let tt = (v - lut.min) / span
        tt = tt < 0 ? 0 : (tt > 1 ? 1 : tt)
        const u = (tt * 65535) | 0
        buf[o] = u >> 8; buf[o + 1] = u & 255; buf[o + 2] = 0; buf[o + 3] = 255
      } else { buf[o] = 0; buf[o + 1] = 0; buf[o + 2] = 0; buf[o + 3] = 0 }
    }
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this._texData)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, g.cols, g.rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, buf)

    /* 2) 色标纹理：只在换图层时重传 */
    if (this._lutField !== this._field) {
      const rgb = new Uint8Array(256 * 4)
      for (let i = 0; i < 256; i++) {
        const v = lut.min + (i / 255) * span
        const c = rampColor(this._field, v)
        rgb[i * 4] = c[0]; rgb[i * 4 + 1] = c[1]; rgb[i * 4 + 2] = c[2]
        rgb[i * 4 + 3] = Math.round(alphaOf(this._field, v) * 255)
      }
      gl.activeTexture(gl.TEXTURE1)
      gl.bindTexture(gl.TEXTURE_2D, this._texLut)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgb)
      this._lutField = this._field
    }

    /* 3) 国界蒙版：只有缩放/视口变化时才重画重传 */
    this._mask(W, H)

    gl.useProgram(this._tp)
    gl.bindBuffer(gl.ARRAY_BUFFER, this._quad)
    gl.enableVertexAttribArray(this._quadAP)
    gl.vertexAttribPointer(this._quadAP, 2, gl.FLOAT, false, 0, 0)
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this._texData)
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this._texLut)
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, this._texMask)
    gl.uniform1i(this._u.tex, 0)
    gl.uniform1i(this._u.lut, 1)
    gl.uniform1i(this._u.mask, 2)
    gl.uniform2f(this._u.grid, g.cols, g.rows)
    const win = this._win || { u0: 0, v0: 0, u1: 1, v1: 1 }
    gl.uniform4f(this._u.win, win.u0, win.v0, win.u1 - win.u0, win.v1 - win.v0)
    gl.disable(gl.BLEND)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

    /* 雨丝已经撤掉：2.5° 场撒粒子看着像碎钻，改由逐时场逐帧推进表达（和全国图同一套） */

    if (!sp.stat) return
    const mask = borderMask(g)
    let mnV = 1e9, mxV = -1e9, cnt = 0
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue
      const v = C[i]
      if (!(v === v)) continue
      if (v < mnV) mnV = v
      if (v > mxV) mxV = v
      cnt++
    }
    if (cnt) {
      layerMax[this._field] = mxV
      layerRange[this._field] = { min: mnV, max: mxV, n: cnt }
    }
  },
  _mask: function (W, H) {
    const gl = this._gl
    const g = grid
    if (!gl || !g) return
    const win = this._win || { u0: 0, v0: 0, u1: 1, v1: 1 }
    const key = W + 'x' + H + '|' + win.u0.toFixed(4) + ',' + win.v0.toFixed(4) + ',' + win.u1.toFixed(4) + ',' + win.v1.toFixed(4)
    if (this._maskKey === key) return
    const cv = this._mcv || (this._mcv = document.createElement('canvas'))
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H }
    const c = cv.getContext('2d')
    c.clearRect(0, 0, W, H)
    const rings = (BORDER && BORDER.rings) || []
    const h = g.step / 2
    const spanLon = g.step * g.cols, spanLat = g.step * g.rows
    const du = win.u1 - win.u0, dv = win.v1 - win.v0
    if (rings.length && spanLon && spanLat && du > 0 && dv > 0) {
      c.beginPath()
      for (const ring of rings) {
        for (let i = 0; i < ring.length; i++) {
          const x = (((ring[i][0] - (g.lon0 - h)) / spanLon) - win.u0) / du * W
          const y = ((((g.lat0 + h) - ring[i][1]) / spanLat) - win.v0) / dv * H
          if (i === 0) c.moveTo(x, y); else c.lineTo(x, y)
        }
        c.closePath()
      }
      c.fillStyle = '#fff'
      c.fill()
    }
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_2D, this._texMask)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, cv)
    this._maskKey = key
  },
  _draw2D: function () {
    const m = this._map
    if (!m || !grid || !this._spec) return
    const W = this._cv.width, H = this._cv.height
    if (!W || !H) return
    const sp = this._spec
    const C = blendField(this._field, sp.i0, sp.i1, sp.w || 0)
    if (!C) return
    const ctx = this._cv.getContext('2d')
    const range = drawGrid(ctx, this._field, grid, W, H, C, sp.stat, this._win)
    if (range) {
      layerMax[this._field] = range.max
      layerRange[this._field] = range
    }
  },
  })
  return GridGLCls
}

function mkGridLayer(field) {
  if (glOK()) {
    try { return new (gridGLClass())(field) } catch (e) { GLProbe = false }
  }
  return new (gridClass())(field)
}

/* 交叉淡入：show 从当前值升到 target，hide 同步降到 0（rAF 自绘，不用 CSS 过渡） */
let fadeG = 0
function stopFadeG() { if (fadeG) { cancelAnimationFrame(fadeG); fadeG = 0 } }
function fadePair(show, hide, target, dur, done) {
  stopFadeG()
  const t0 = performance.now()
  const a0 = show ? show.getOpacity() : 0
  const b0 = hide ? hide.getOpacity() : 0
  const step = (now) => {
    const k = Math.min(1, (now - t0) / dur)
    const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2
    if (show) show.setOpacity(+(a0 + (target - a0) * e).toFixed(3))
    if (hide) hide.setOpacity(+(b0 * (1 - e)).toFixed(3))
    if (k < 1) fadeG = requestAnimationFrame(step)
    else { fadeG = 0; if (done) done() }
  }
  fadeG = requestAnimationFrame(step)
}

const overlayPending = {}
async function ensureOverlay(field) {
  if (overlays[field]) return overlays[field]
  if (overlayPending[field]) return overlayPending[field]
  overlayPending[field] = (async () => {
    const ok = await loadGrid()
    if (!ok) return null
    const a = mkGridLayer(field)
    const b = mkGridLayer(field)
    a.addTo(map)
    b.addTo(map)
    const init = { i0: gridIdx.value, i1: gridIdx.value, w: 0, phase: 0, stat: true }
    a.setSpec(init)
    b.setSpec(init)
    overlays[field] = { a, b, on: 'a' }
    return overlays[field]
  })()
  try { return await overlayPending[field] } finally { delete overlayPending[field] }
}

/* ---------------- 播放：帧间插值引擎 ----------------
   phase 是浮点「小时」，每 1.5 秒走 1 小时；每 75ms 把 floor/ceil 两帧混合后画一次。
   现在一次绘制 ≈ putImageData + 一次像素循环，没有编码解码，主线程占用远低于以前 */
const HOUR_MS = 1500
const FRAME_MS = 70
let animRaf = 0, animLast = 0, animPhase = 0, animRR = 0
/* 收起地图时动画被打断，展开后要不要接着播：只有本来在播（不是用户手按暂停）才接 */
let resumeOnOpen = false

function renderAnim(phase) {
  const n = gridFrames.value.length
  if (n < 2) return
  const base = Math.floor(phase) % n
  const w = phase - Math.floor(phase)
  const i0 = base, i1 = (base + 1) % n
  /* 双层叠加时轮流画：一次只重算一层，单拍耗时减半，两层各自 ~7fps 也看不出停顿 */
  const list = ['temp', 'precip', 'snow', 'cloud', 'wind'].filter((k) => overlays[k] && active.value.includes(k))
  if (list.length) {
    const pick = list.length === 1 ? list[0] : list[(animRR++) % list.length]
    overlays[pick][overlays[pick].on].setSpec({ i0, i1, w, phase, stat: false })
  }
  /* 标签只在整点变化时才动，避免每 75ms 触发一次响应式渲染 */
  const ni = Math.round(phase) % n
  if (gridIdx.value !== ni) gridIdx.value = ni
}

function stopAnim() {
  if (animRaf) cancelAnimationFrame(animRaf)
  animRaf = 0
  animLast = 0
}

/* 切到格点层自动开播，和全国图那颗「时间轴自己走」的观感对齐；
   雷达层不动它（回波有自己的帧表） */
function autoPlayGrid() {
  if (playing.value) return
  if (!isGridLayer.value || gridFrames.value.length < 2) return
  if (animRaf) return
  playing.value = true
  startAnim()
}

/* 首帧回得晚（弱网/后台补数据）也要能自己播起来，不然点了图层一直停在第 0 帧 */
watch(() => gridFrames.value.length, (n) => { if (n > 1) autoPlayGrid() })

function startAnim() {
  stopAnim()
  animPhase = gridIdx.value
  let interval = FRAME_MS
  const tick = (ts) => {
    if (!playing.value || !isGridLayer.value || gridFrames.value.length < 2) { stopAnim(); return }
    /* 页面切到后台就停手：手机上最费电的就是「看不见还在画」 */
    if (typeof document !== 'undefined' && document.hidden) { animLast = 0; animRaf = requestAnimationFrame(tick); return }
    if (!animLast) animLast = ts
    const dt = Math.min(240, ts - animLast)
    /* 拖动/缩放地图时先让路：这时候用户在看地图，动画晚一两拍没感觉，
       但抢合成线程会直接导致「拖不动」 */
    const busy = map && (map._animatingZoom || (map.dragging && map.dragging.moving && map.dragging.moving()))
    if (dt >= interval && !busy) {
      animLast = ts
      const n = gridFrames.value.length
      animPhase = (animPhase + dt / HOUR_MS) % n
      const t0 = performance.now()
      renderAnim(animPhase)
      /* 自适应节流：单拍重了就自动放慢，别把帧率和交互一起拖死（VM/软栅格比真机慢一倍多） */
      const cost = performance.now() - t0
      interval = Math.min(220, Math.max(FRAME_MS, cost * 4.5))
    }
    animRaf = requestAnimationFrame(tick)
  }
  animRaf = requestAnimationFrame(tick)
}

/* 把 active 里的图层同步到地图上：雷达管透明度，格点管挂载与叠放次序。
   两个格点同时开时各出一半不透明度，混色靠屏幕叠加的自然混合，不硬拼 */
async function syncLayers() {
  if (!map) return
  const ks = active.value
  const solo = ks.length === 1

  if (radar) {
    stopFade()
    if (ks.includes('radar')) {
      radar.setOpacity(solo ? 0.68 : 0.4)
      if (!map.hasLayer(radar)) radar.addTo(map)
    } else {
      radar.setOpacity(0)
    }
  }

  let missing = false
  for (const k of ['temp', 'precip', 'snow', 'cloud', 'wind']) {
    const idx = ks.indexOf(k)
    const cached = overlays[k]
    if (idx < 0) {
      if (cached) {
        const { a, b } = cached
        stopFadeG()
        a.setOpacity(0); b.setOpacity(0)
        setTimeout(() => {
          try {
            if (!map || active.value.includes(k)) return
            if (map.hasLayer(a)) map.removeLayer(a)
            if (map.hasLayer(b)) map.removeLayer(b)
          } catch (e) { /* 忽略 */ }
        }, 560)
      }
      continue
    }
    const pair = await ensureOverlay(k)
    if (!pair) { missing = true; continue }
    if (!map.hasLayer(pair.a)) pair.a.addTo(map)
    if (!map.hasLayer(pair.b)) pair.b.addTo(map)
    /* 单层给满，双层各 0.62；zIndex 让主层压在上面 */
    const want = solo ? 1 : 0.62
    const z = idx === 0 ? 7 : 6
    try { pair.a.setZIndex(z); pair.b.setZIndex(z) } catch (e) { /* 老浏览器忽略 */ }
    const show = pair[pair.on], hide = pair[pair.on === 'a' ? 'b' : 'a']
    hide.setOpacity(0)
    requestAnimationFrame(() => fadePair(show, null, want, 260))
  }

  if (missing) failMsg.value = '格点数据暂时取不到（后台正在向 Open-Meteo 补数据），雷达层不受影响'
  else if (ks.includes('snow') && (layerMax.snow == null || layerMax.snow < 0.2)) {
    failMsg.value = '未来 12 小时全国格点基本没有降雪，换「云量」或雷达层能看到云与回波'
  } else if (ks.includes('cloud') && (layerMax.cloud == null || layerMax.cloud < 5)) {
    failMsg.value = '这一时段格点云量接近 0，整片晴空'
  } else if (ks.includes('precip') && (layerMax.precip == null || layerMax.precip < 0.2)) {
    failMsg.value = '当前全国格点几乎没有成片降水，雷达层能看到零星回波'
  } else failMsg.value = ''
}

/* 点图层按钮：已开就关掉（至少留一层），没开就叠上去（超过两层顶掉最旧的） */
async function toggleLayer(k) {
  let a = active.value.slice()
  const i = a.indexOf(k)
  if (i >= 0) {
    if (a.length === 1) return
    a.splice(i, 1)
  } else {
    const radarOnly = a.length === 1 && a[0] === 'radar'
    if (a.length >= 2) a.shift()
    /* 新点的这层当主层：时间轴跟着它走，否则点「云量」却还在播雷达，看着像没反应 */
    a.unshift(k)
    /* 默认停在雷达那层时，点格点层就把雷达让开：回波糊在气温/云量上看着很脏，
       想叠加再点一次雷达就行。用户自己叠的两层不拆 */
    if (k !== 'radar' && radarOnly) a = [k]
  }
  active.value = a
  playing.value = false
  clearInterval(playTimer)
  stopAnim()
  swapping = false
  dropPre()
  await syncLayers()
  autoPlayGrid()
}

/* 兼容旧调用点 */
async function selectLayer(k) { return toggleLayer(k) }

function setFrame(i, animate = true) {
  if (!frames.value.length) return
  const f = frames.value[i]
  if (!f) return
  /* 同一帧通常跳过；但上一拍因为瓦片没到被放弃时（这帧正挂在后台层上）要允许重试 */
  if (i === frameIdx.value && radar && !(back && back.__path === f.path)) return
  applyFrame(i, animate)
}

/* 换格点帧：只把开着的格点层换成新图，图层本身不重挂，拖动缩放状态都不丢 */
function setGridIdx(i) {
  const n = gridFrames.value.length
  if (!n) return
  gridIdx.value = Math.max(0, Math.min(n - 1, i))
  const want = active.value.length === 1 ? 1 : 0.62
  for (const k of ['temp', 'precip', 'snow', 'cloud', 'wind']) {
    const pair = overlays[k]
    if (!pair || !active.value.includes(k)) continue
    const oldLy = pair[pair.on], nw = pair[pair.on === 'a' ? 'b' : 'a']
    const z = active.value.indexOf(k) === 0 ? 7 : 6
    /* 新帧先在隐藏层里画好（透明度 0），再和旧帧交叉淡入；淡完把 on 翻过去 */
    nw.setSpec({ i0: gridIdx.value, i1: gridIdx.value, w: 0, phase: 0, stat: true })
    nw.setOpacity(0)
    try { nw.setZIndex(z); oldLy.setZIndex(z) } catch (e) { /* 忽略 */ }
    if (!map.hasLayer(nw)) nw.addTo(map)
    fadePair(nw, oldLy, want, 420)
    pair.on = pair.on === 'a' ? 'b' : 'a'
  }
}

function onScrub(e) {
  const v = Number(e.target.value)
  if (isGridLayer.value) {
    playing.value = false
    clearInterval(playTimer)
    stopAnim()
    setGridIdx(v)
    return
  }
  playing.value = false
  clearInterval(playTimer)
  swapping = false
  stalls = 0
  dropPre()
  setFrame(Number(e.target.value))
}

function togglePlay() {
  /* 主层是格点（气温/降水/风速）就播格点预报帧，是雷达就播回波帧 */
  if (isGridLayer.value) {
    if (gridFrames.value.length < 2) { say('格点预报帧还没备好，稍等再点'); return }
    playing.value = !playing.value
    if (playing.value) {
      startAnim()
    } else {
      stopAnim()
      setGridIdx(gridIdx.value)   // 停下来换回 720px 高清单帧
    }
    return
  }
  playing.value = !playing.value
  clearInterval(playTimer)
  swapping = false
  stalls = 0
  if (playing.value) {
    preloadFrame(frameIdx.value + 1)   // 先把下一帧的瓦片塞进后台层，第一拍就不卡
    playTimer = setInterval(() => setFrame((frameIdx.value + 1) % frames.value.length), 620)
  }
}

function expand() {
  open.value = !open.value
  if (open.value) {
    nextTick(async () => {
      await ensureMap()
      if (map) setTimeout(() => map.invalidateSize(), 120)
    })
    if (resumeOnOpen) {
      resumeOnOpen = false
      setTimeout(autoPlayGrid, 400)
    }
  } else {
    resumeOnOpen = playing.value
    playing.value = false
    clearInterval(playTimer)
    stopAnim()
    swapping = false
    dropPre()
  }
}

watch(() => [props.lat, props.lon], () => {
  if (!open.value || !map) return
  const la = Number(props.lat), lo = Number(props.lon)
  if (!isFinite(la) || !isFinite(lo)) return
  /* 换峰不再自动切底图：保持用户选择，避免每次切山都重拉整套瓦片 */
  const [vla, vlo] = toView(la, lo)
  map.setView([vla, vlo], map.getZoom(), { animate: false })
  /* 换了地点就别留上一次定位的点，否则蓝点和黄点会同时挂在图上 */
  if (meMark) { map.removeLayer(meMark); meMark = null }
})

function focusMe(lat, lon) {
  if (!map || !L) return
  const [vla, vlo] = toView(lat, lon)   /* 高德底图要纠偏，天地图 / Mapbox 原样 */
  if (meMark) { map.removeLayer(meMark); meMark = null }
  meMark = L.circleMarker([vla, vlo], {
    radius: 6, color: '#fff', weight: 2.5, fillColor: '#2f8fff', fillOpacity: 1
  }).addTo(map)
  /* 至少放到 8 级（看清区县与回波走向），已经更近就保持，不为一次定位把头拉回去 */
  const z = Math.min(Math.max(map.getZoom(), 8), map.getMaxZoom() || 18)
  map.setView([vla, vlo], z, { animate: true })
}

function doLocate() {
  if (!map || locating.value) return
  const la = Number(props.lat), lo = Number(props.lon)
  const backToPlace = () => {
    if (!isFinite(la) || !isFinite(lo)) return false
    focusMe(la, lo)
    return true
  }
  if (!navigator.geolocation || !window.isSecureContext) {
    if (backToPlace()) say('这个浏览器拿不到精确定位，已回到当前地点')
    else say('这个浏览器没有定位能力')
    return
  }
  locating.value = true
  say('正在定位…', 9000)
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      locating.value = false
      const lat = pos.coords.latitude, lon = pos.coords.longitude
      /* 底图只画到国内范围，境外定位点会被 maxBounds 顶在边上，不如明说 */
      if (!isCn(lat, lon)) {
        backToPlace()
        say('当前定位在中国区域之外，地图只到国内范围')
        return
      }
      focusMe(lat, lon)
      const acc = pos.coords.accuracy
      say(acc && acc > 2000 ? '已定位（精度约 ' + Math.round(acc / 1000) + ' 公里）' : '已定位到当前位置', 3600)
    },
    (err) => {
      locating.value = false
      const ok = backToPlace()
      if (err && err.code === 1) say(ok ? '没有定位权限，已回到当前地点' : '没有定位权限，可在地址栏左侧允许')
      else say(ok ? '定位超时，已回到当前地点' : '定位失败，换个网络再试')
    },
    { enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 }
  )
}

watch(locating, (v) => { if (locateBtn) locateBtn.classList.toggle('busy', v) })

onBeforeUnmount(() => {
  clearInterval(playTimer)
  clearTimeout(locTipTimer)
  stopFade()
  stopFadeG()
  for (const k of Object.keys(overlays)) delete overlays[k]
  bufA = null; bufB = null; front = null; back = null; radar = null
  if (map) { map.remove(); map = null }
})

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

    <div v-show="open" class="mapwrap" :class="[provider, { 'has-scrub': canScrub }]">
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
        <button v-if="canPlay" class="mbtn" :class="{ on: playing }" @click="togglePlay">{{ playing ? '暂停' : '播放' }}</button>
        <button class="mbtn" :class="{ on: wheelOn }" :title="wheelOk ? '滚轮缩放' : '当前设备触控为主，可手动开启'"
                @click="toggleWheel"><span class="wl-pc">滚轮{{ wheelOn ? '开' : '关' }}</span><span class="wl-touch">双指缩放</span></button>
        <span class="mt">
          <template v-if="layer === 'radar' && frames.length">{{ timeLabel(frames[frameIdx].time) }} 回波<i v-if="frames[frameIdx].fc" class="fc">预报</i><template v-if="twoLayer"> + {{ activeName(1) }}</template></template>
          <template v-else-if="layer === 'radar'">{{ loading ? '加载中…' : '—' }}</template>
          <template v-else-if="isGridLayer && gridFrames.length">{{ curLayer.n }} 预报 {{ timeLabel(gridFrames[gridIdx].t / 1000) }}<template v-if="twoLayer"> + {{ activeName(1) }}</template></template>
          <template v-else-if="isGridLayer && gridAt">{{ curLayer.n }} · 格点 {{ timeLabel(gridAt / 1000) }}<template v-if="twoLayer"> + {{ activeName(1) }}</template></template>
          <template v-else-if="isGridLayer">加载中…</template>
          <template v-else>{{ curLayer.n }}<template v-if="gridAt"> · 格点 {{ timeLabel(gridAt / 1000) }}</template><template v-if="twoLayer"> + {{ activeName(1) }}</template></template>
        </span>
      </div>

      <div class="mlegend">
        <span>{{ curLegend }}<template v-if="curRange"> · 境内实况 {{ fmtR(curRange.min) }}~{{ fmtR(curRange.max) }}{{ curLayer.unit }}</template></span>
        <span class="mbar2" :style="{ background: curBar }"></span>
      </div>

      <div v-if="canScrub" class="mscrub">
        <input type="range" class="mslider" :min="0"
               :max="(isGridLayer ? gridFrames.length : frames.length) - 1" :value="animIdx"
               :style="{ '--p': (animIdx / ((isGridLayer ? gridFrames.length : frames.length) - 1) * 100) + '%' }"
               @input="onScrub" :aria-label="isGridLayer ? curLayer.n + '预报时间轴' : '雷达时间轴'">
        <div class="msrow">
          <span v-if="isGridLayer">{{ timeLabel(gridFrames[0].t / 1000) }}</span>
          <span v-else>{{ timeLabel(frames[0].time) }}</span>
          <span v-if="isGridLayer">{{ timeLabel(gridFrames[gridFrames.length - 1].t / 1000) }}</span>
          <span v-else>{{ timeLabel(frames[frames.length - 1].time) }}</span>
        </div>
      </div>
    </div>

    <p v-show="open" class="mnote" :class="{ live: locTip }">
      <span v-if="locTip" class="mloc">{{ locTip }}</span>
      <span v-else-if="failMsg" class="merr">{{ failMsg }}</span>
      <template v-else-if="layer === 'radar'">底图 {{ PROVIDERS[provider].name }} · 雷达 RainViewer · 近 {{ spanMin }} 分钟，10 分钟一帧<template v-if="twoLayer"> · 叠加 {{ activeName(1) }}</template></template>
      <template v-else>底图 {{ PROVIDERS[provider].name }} · {{ curLayer.n }} 全国格点（2.5°，已裁至国界，Open-Meteo 同化）<template v-if="gridFrames.length > 1"> · 可播放 {{ gridFrames.length }} 小时预报</template><template v-if="twoLayer"> · 叠加 {{ activeName(1) }}</template></template>
    </p>
  </section>
</template>