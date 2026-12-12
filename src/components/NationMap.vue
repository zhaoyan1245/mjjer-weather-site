<script setup>
/* 全国天气：独立的 Leaflet 实例与文件资源，跟首页那张降水地图互不干扰。
   底图高德暗色，叠一层 Open-Meteo 格点热力（2.5°），四个图层共用一份数据：
   气温 / 降雨 / 降雪 / 云量。点地图反查所在县，右下角可定位到自己。 */
import { ref, onMounted, onBeforeUnmount, computed, watch, nextTick } from 'vue'
import 'leaflet/dist/leaflet.css'
import '../assets/nation-map.css'
import { mbToken, tdTk, ensureCfg } from '../lib/mbkey.js'
import { tdHit, tdUsable, tdTrip } from '../lib/tdhit.js'
import BORDER from '../assets/china-border.json'

const props = defineProps({ home: { type: Object, default: null } })
const emit = defineEmits(['close', 'pick'])

const LAYERS = {
  temp: { name: '气温', unit: '℃', op: 0.86, stops: [-30, -20, -10, 0, 10, 20, 30, 40] },
  rain: { name: '降雨', unit: 'mm/h', op: 0.9, stops: [0, 0.2, 1, 3, 6, 12] },
  snow: { name: '降雪', unit: 'cm/天', op: 0.9, stops: [0, 1, 2, 4, 8, 15] },
  cloud: { name: '云量', unit: '%', op: 0.62, stops: [0, 25, 50, 75, 100] },
}

const layer = ref('temp')
const data = ref(null)
const loading = ref(false)
const locating = ref(false)
const fail = ref('')
const toast = ref('')
const probe = ref(null)
const mapEl = ref(null)

let map = null
let overlay = null
let cityLayer = null
let meMarker = null
let L = null
let toastTimer = null
let reqSeq = 0

/* ---------- 配色 ---------- */
const TEMP_COLORS = [
  [59, 29, 110], [59, 79, 184], [61, 143, 209], [99, 198, 216],
  [127, 214, 168], [182, 220, 117], [242, 224, 122], [245, 185, 95],
  [238, 138, 74], [224, 92, 60], [198, 47, 47], [143, 26, 26],
]
const RAIN_COLORS = [
  [122, 196, 255], [66, 138, 252], [74, 88, 232], [146, 68, 220], [214, 60, 162],
]
const SNOW_COLORS = [
  [226, 243, 255], [168, 216, 255], [126, 174, 246], [146, 128, 236], [196, 156, 244],
]
const CLOUD_COLORS = [
  [40, 52, 70], [90, 104, 124], [150, 162, 178], [205, 214, 226], [240, 245, 252],
]

/* 省会与重点城市：给热力一个地理参照 */
const CITIES = [
  ['北京', 39.90, 116.41, 'left'], ['天津', 39.13, 117.20, 'right'], ['石家庄', 38.04, 114.51, 'bottom'],
  ['太原', 37.87, 112.55, 'left'], ['呼和浩特', 40.84, 111.75, 'top'], ['沈阳', 41.80, 123.43, 'right'],
  ['长春', 43.82, 125.32, 'right'], ['哈尔滨', 45.80, 126.53, 'right'], ['上海', 31.23, 121.47, 'right'],
  ['南京', 32.06, 118.80, 'top'], ['杭州', 30.27, 120.15, 'bottom'], ['合肥', 31.82, 117.23, 'left'],
  ['福州', 26.08, 119.30, 'right'], ['南昌', 28.68, 115.86, 'right'], ['济南', 36.65, 117.12, 'right'],
  ['郑州', 34.75, 113.63, 'left'], ['武汉', 30.59, 114.31, 'right'], ['长沙', 28.23, 112.94, 'bottom'],
  ['广州', 23.13, 113.26, 'left'], ['南宁', 22.82, 108.37, 'left'], ['海口', 20.04, 110.32, 'right'],
  ['重庆', 29.56, 106.55, 'bottom'], ['成都', 30.57, 104.07, 'left'], ['贵阳', 26.65, 106.63, 'left'],
  ['昆明', 25.04, 102.71, 'bottom'], ['拉萨', 29.65, 91.14, 'left'], ['西安', 34.34, 108.94, 'left'],
  ['兰州', 36.06, 103.83, 'left'], ['西宁', 36.62, 101.78, 'left'], ['银川', 38.49, 106.23, 'top'],
  ['乌鲁木齐', 43.83, 87.62, 'right'], ['香港', 22.32, 114.17, 'right'], ['台北', 25.03, 121.57, 'right'],
  ['大连', 38.91, 121.61, 'right'], ['厦门', 24.48, 118.09, 'bottom'], ['三亚', 18.25, 109.51, 'right'],
  ['喀什', 39.47, 75.99, 'right'],
]

function lerp(a, b, t) {
  return [Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t), Math.round(a[2] + (b[2] - a[2]) * t)]
}

function ramp(colors, v, lo, hi, alpha) {
  const t = Math.max(0, Math.min(1, (v - lo) / (hi - lo || 1)))
  const x = t * (colors.length - 1)
  const i = Math.min(colors.length - 2, Math.floor(x))
  const c = lerp(colors[i], colors[i + 1], x - i)
  return [c[0], c[1], c[2], alpha]
}

function rgbaOf(key, v) {
  if (v == null) return [0, 0, 0, 0]
  if (key === 'temp') return ramp(TEMP_COLORS, v, -30, 40, 255)
  if (key === 'rain') {
    if (v <= 0.02) return [0, 0, 0, 0]
    return ramp(RAIN_COLORS, v, 0.05, 8, 240)
  }
  if (key === 'snow') {
    if (v <= 0.05) return [0, 0, 0, 0]
    return ramp(SNOW_COLORS, v, 0.1, 12, 240)
  }
  return ramp(CLOUD_COLORS, v, 0, 100, 210)
}

const stops = computed(() => LAYERS[layer.value].stops)
const legendCss = computed(() => {
  const cs = layer.value === 'temp' ? TEMP_COLORS : layer.value === 'rain' ? RAIN_COLORS
    : layer.value === 'snow' ? SNOW_COLORS : CLOUD_COLORS
  return 'linear-gradient(90deg,' + cs.map((c) => `rgb(${c[0]},${c[1]},${c[2]})`).join(',') + ')'
})
const legendMin = computed(() => stops.value[0])
const legendMax = computed(() => stops.value[stops.value.length - 1])
const unit = computed(() => LAYERS[layer.value].unit)
/* 服务端返的是过期缓存时置真（stale-while-revalidate），meta 里标出来 */
const stale = ref(false)
let staleTimer = 0

const metaText = computed(() => {
  const d = data.value
  if (!d) return ''
  const t = new Date(d.t)
  const hh = String(t.getHours()).padStart(2, '0')
  const mm = String(t.getMinutes()).padStart(2, '0')
  const tag = stale.value ? ' · 缓存数据，正在后台更新' : ' · 2 小时更新'
  return `${d.rows}×${d.cols} 格点 · ${d.step}° 分辨率 · ${hh}:${mm} 抓取${tag}`
})

function say(msg) {
  toast.value = msg
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { toast.value = '' }, 5000)
}

/* ---------- 取数 ----------
   服务端已经做了 stale-while-revalidate：过期缓存会先返回来，后台自己续。
   前端只负责三件事：给请求加超时、把 stale 标出来、过一会儿静默再取一次。 */
async function load(force, silent) {
  if (!silent) { loading.value = true; fail.value = '' }
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 12000)   /* 12 秒还没回就先给个说法，别干等 */
  try {
    const r = await fetch('/api?nation=1' + (force ? '&force=1&_=' + Date.now() : ''), { cache: 'no-store', signal: ctl.signal })
    const d = await r.json()
    if (d && d.code === '200') {
      data.value = d
      stale.value = !!d.stale
      paint()
      if (d.stale && !staleTimer) {
        staleTimer = setTimeout(() => { staleTimer = 0; load(false, true) }, 15000)
      }
    } else if (!silent) {
      fail.value = d.msg || '格点数据暂时取不到'
    }
  } catch (e) {
    if (!silent) {
      fail.value = (e && e.name === 'AbortError')
        ? '格点接口响应超时了，稍后点「刷新」再试'
        : '网络不太顺，格点没加载出来'
    }
  } finally {
    clearTimeout(timer)
    if (!silent) loading.value = false
  }
}

/* ---------- 画热力 ---------- */
/* 按国界裁一刀：只有国土范围内保留颜色，境外和海上不再露出一块方形的热力 */
function clipToBorder(ctx, W, H, g) {
  const rings = BORDER && BORDER.rings
  if (!rings || !rings.length) return
  const spanLon = g.step * (g.cols - 1)
  const spanLat = g.step * (g.rows - 1)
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
  } catch (e) { /* 遮罩失败就退回不裁剪 */ }
}
function fillToCanvas(key, g) {
  /* 降雪看「今日累计」，当前时刻那一格几乎永远是 0 */
  const vals = (key === 'snow' && g.snowDay ? g.snowDay : g[key]) || []
  const cv = document.createElement('canvas')
  cv.width = g.cols
  cv.height = g.rows
  const ctx = cv.getContext('2d')
  const img = ctx.createImageData(g.cols, g.rows)
  for (let i = 0; i < g.cols * g.rows; i++) {
    const c = rgbaOf(key, vals[i])
    /* 最外一圈淡出，避免热力层出现生硬的正方形边界 */
    const r = Math.floor(i / g.cols)
    const col = i % g.cols
    const edge = Math.min(r, col, g.rows - 1 - r, g.cols - 1 - col)
    const fade = edge === 0 ? 0.3 : 1
    img.data[i * 4] = c[0]
    img.data[i * 4 + 1] = c[1]
    img.data[i * 4 + 2] = c[2]
    img.data[i * 4 + 3] = Math.round(c[3] * fade)
  }
  ctx.putImageData(img, 0, 0)

  /* 放大时开平滑，等价于双线性插值，避免一格一格的马赛克 */
  const big = document.createElement('canvas')
  big.width = g.cols * 28
  big.height = g.rows * 28
  const bctx = big.getContext('2d')
  bctx.imageSmoothingEnabled = true
  bctx.imageSmoothingQuality = 'high'
  bctx.drawImage(cv, 0, 0, big.width, big.height)
  clipToBorder(bctx, big.width, big.height, g)
  return big.toDataURL('image/png')
}

function boundsOf(g) {
  return [[g.latMin, g.lon0], [g.lat0, g.lon0 + g.step * (g.cols - 1)]]
}

function paint() {
  if (!map || !L || !data.value) return
  const g = data.value
  const url = fillToCanvas(layer.value, g)
  if (overlay) { map.removeLayer(overlay); overlay = null }
  const baseOp = LAYERS[layer.value].op
  overlay = L.imageOverlay(url, boundsOf(g), {
    opacity: map.getZoom() >= 6 ? baseOp * 0.62 : baseOp,
    interactive: false,
    className: 'nation-heat',
    zIndex: 300,
  }).addTo(map)
}

/* ---------- 地图 ---------- */
/* 天地图 WMTS（球面墨卡托）：国内底图优先用它，官方线路免费、WGS84 与格点同系 */
const tdTile = (layer) => 'https://t{s}.tianditu.gov.cn/' + layer + '_w/wmts?SERVICE=WMTS&REQUEST=GetTile'
  + '&VERSION=1.0.0&LAYER=' + layer + '&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles'
  + '&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk=' + tdTk.value

/* 底图三档：天地图 → 高德 → Mapbox。
   高德那套是无 key 的裸瓦片直连，地址哪天被收掉就是满屏空白，所以它下面还得垫一层 Mapbox；
   Mapbox 走境外线路、国内时快时慢，只当最后的兜底，不反过来当主力。
   全国图是整页组件，切错了就是满屏灰，所以换底图必须原地换，不能重建地图 */
let baseLayers = []
let baseFails = 0
let curBase = ''
let amapOff = false

const MB_TILE = (tk) => 'https://api.mapbox.com/styles/v1/mapbox/dark-v11/tiles/256/{z}/{x}/{y}@2x?access_token=' + tk

function clearBase() {
  baseLayers.forEach((l) => map.removeLayer(l))
  baseLayers = []
}

/* 不传 mode 就按当前的存活情况挑一档：天地图还能记额度就首选，其次高德，最后 Mapbox */
function mountBase(mode) {
  if (!L || !map) return
  clearBase()
  baseFails = 0
  let pick = mode
  if (!pick) {
    if (tdUsable.value) pick = 'tianditu'
    else if (!amapOff) pick = 'amap'
    else if (mbToken.value) pick = 'mapbox'
    else pick = 'tianditu'
  }

  if (pick === 'tianditu') {
    /* 两层：矢量底图 + 中文注记。注记必须单独一层，暗色滤镜才不会把地名一起反掉 */
    const vec = L.tileLayer(tdTile('vec'), {
      subdomains: '01234567', maxZoom: 18, zIndex: 1, className: 'nation-td-vec',
      attribution: '底图 © 天地图 · 格点 © Open-Meteo',
    })
    const cva = L.tileLayer(tdTile('cva'), {
      subdomains: '01234567', maxZoom: 18, zIndex: 2, className: 'nation-td-cva',
    })
    vec.on('tileload', (e) => { baseFails = 0; tdHit(e && e.tile ? e.tile.src : '') })
    vec.on('tileerror', onBaseErr)
    cva.on('tileload', (e) => { baseFails = 0; tdHit(e && e.tile ? e.tile.src : '') })
    cva.on('tileerror', onBaseErr)
    vec.addTo(map)
    cva.addTo(map)
    baseLayers = [vec, cva]
  } else if (pick === 'amap') {
    const am = L.tileLayer('https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}', {
      subdomains: '1234', maxZoom: 9,
      attribution: '底图 © 高德 · 格点 © Open-Meteo',
    })
    am.on('tileload', () => { baseFails = 0 })
    am.on('tileerror', onBaseErr)
    baseLayers = [am.addTo(map)]
  } else {
    /* Mapbox 的 dark-v11 本来就是暗色，不能再吃 .leaflet-tile 那条反色，否则整屏发白 */
    const mb = L.tileLayer(MB_TILE(mbToken.value), {
      maxZoom: 9, tileSize: 512, zoomOffset: -1, className: 'nation-mb',
      attribution: '底图 © Mapbox © OpenStreetMap · 格点 © Open-Meteo',
    })
    mb.on('tileload', () => { baseFails = 0 })
    mb.on('tileerror', onBaseErr)
    baseLayers = [mb.addTo(map)]
  }
  curBase = pick
}

/* 连着 6 片拉不动就往下退一档；成功一片就清零，偶发丢片不误伤。
   退到 Mapbox 还不行就停在原地，不再来回切 */
function onBaseErr() {
  baseFails++
  if (baseFails < 6) return
  baseFails = 0
  if (curBase === 'tianditu') tdTrip()
  else if (curBase === 'amap') amapOff = true
  else return
  mountBase()
}

async function initMap() {
  const mod = await import('leaflet')
  L = mod.default || mod
  await nextTick()
  if (!mapEl.value) return
  await ensureCfg()

  map = L.map(mapEl.value, {
    zoomControl: true,
    scrollWheelZoom: true,     /* 桌面端滚轮缩放 */
    wheelDebounceTime: 40,
    wheelPxPerZoomLevel: 90,
    doubleClickZoom: true,
    attributionControl: true,
    minZoom: 4,                /* 最小就是全国视野，再缩会把热力块拉成马赛克 */
    maxZoom: 6,
    maxBounds: [[2, 60], [58, 148]],
    maxBoundsViscosity: 0.9,
  }).setView([35.2, 104], 4)

  mountBase()

  cityLayer = L.layerGroup().addTo(map)
  CITIES.forEach(([name, lat, lon, dir]) => {
    L.circleMarker([lat, lon], {
      radius: 2.6, color: '#ffffff', weight: 1, opacity: 0.85, fillColor: '#0b1a2b',
      fillOpacity: 0.9, interactive: false,
    }).addTo(cityLayer)
    L.circleMarker([lat, lon], {
      radius: 2.6, color: 'rgba(255,255,255,.9)', weight: 0, fillOpacity: 0, interactive: true,
    }).bindTooltip(name, {
      permanent: true, direction: dir || 'right', offset: [2, 0],
      className: 'nation-city-label', opacity: 1,
    }).addTo(cityLayer)
  })
  syncLabels()
  map.on('zoomend', () => { syncLabels(); softenHeat() })
  map.on('click', onMapClick)

  /* 右下角定位按钮 */
  const LocateCtl = L.Control.extend({
    options: { position: 'bottomright' },
    onAdd() {
      const b = L.DomUtil.create('button', 'nation-locate')
      b.type = 'button'
      b.title = '定位到我的位置'
      b.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="3.4"/><path d="M12 2.6v3.2M12 18.2v3.2M2.6 12h3.2M18.2 12h3.2"/><circle cx="12" cy="12" r="7.4" stroke-opacity=".55"/></svg>'
      L.DomEvent.on(b, 'click', (e) => { L.DomEvent.stop(e); doLocate() })
      return b
    },
  })
  new LocateCtl().addTo(map)
}

/* 放大到省级视角后，格点已经铺满整屏，把热力压淡一点，让地名和边界看得清 */
function softenHeat() {
  if (!overlay || !map) return
  const z = map.getZoom()
  const base = LAYERS[layer.value].op
  overlay.setOpacity(z >= 6 ? base * 0.62 : base)
}

/* 城市名只在放大后显示，缩小时不糊成一片 */
function syncLabels() {
  if (!map || !cityLayer) return
  /* 全国视角用自带的省会标签；放大后底图自带地名，反而不该重复 */
  const on = map.getZoom() < 5
  cityLayer.eachLayer((ly) => {
    const tp = ly.getTooltip && ly.getTooltip()
    if (!tp) return
    if (on) ly.openTooltip()
    else ly.closeTooltip()
  })
}

/* 点地图：先取格点数值，再反查所在的县 */
async function atPoint(rawLat, rawLng) {
  const lat = Number(rawLat)
  const lng = Number(rawLng)
  if (!isFinite(lat) || !isFinite(lng)) return
  const seq = ++reqSeq
  const g = data.value
  const p = {
    lat, lng, place: '', sub: '正在认这是哪儿…',
    wgs: null,
    temp: null, rain: null, snow: null, cloud: null,
  }
  if (g) {
    const r = Math.round((g.lat0 - lat) / g.step)
    const c = Math.round((lng - g.lon0) / g.step)
    if (r >= 0 && r < g.rows && c >= 0 && c < g.cols) {
      const at = r * g.cols + c
      p.temp = g.temp[at]
      p.rain = g.rain ? g.rain[at] : g.precip[at]
      p.snow = g.snowDay ? g.snowDay[at] : (g.snow ? g.snow[at] : null)
      p.cloud = g.cloud[at]
    }
  }
  probe.value = p
  try {
    const r = await fetch(`/api?geo=${lat.toFixed(4)},${lng.toFixed(4)}`)
    const d = await r.json()
    if (seq !== reqSeq) return   /* 期间又点了别处，旧结果丢掉 */
    /* 整体换新对象，直接改原对象不会触发视图刷新 */
    if (d && d.code === '200') {
      probe.value = Object.assign({}, p, { wgs: d.wgs, place: placeOf(d), sub: '' })
    } else {
      probe.value = Object.assign({}, p, { sub: '这片区域没有对应的县（海上或境外）' })
    }
  } catch (e) {
    if (seq !== reqSeq) return
    probe.value = Object.assign({}, p, { sub: '行政区暂时查不到' })
  }
}

function shortProv(p) {
  return String(p || '').replace(/维吾尔自治区|回族自治区|壮族自治区|特别行政区|自治区|省|市$/, '')
}

function placeOf(d) {
  const prov = shortProv(d.province)
  const city = d.city || ''
  const county = d.county || d.name || ''
  const parts = []
  if (prov) parts.push(prov)
  if (city && city !== d.province) parts.push(city)
  if (county) parts.push(county)
  return parts.join(' · ')
}

function onMapClick(e) {
  atPoint(e.latlng.lat, e.latlng.lng)
}

function goProbe() {
  const p = probe.value
  if (!p) return
  const c = p.wgs || { lat: p.lat, lon: p.lng }
  emit('pick', { lat: Number(c.lat), lon: Number(c.lon), name: p.place })
}

/* 把地图挪到某点并出一张探测卡 */
function jumpTo(lat, lng, label) {
  if (!map || !L) return
  if (meMarker) { map.removeLayer(meMarker); meMarker = null }
  meMarker = L.circleMarker([lat, lng], {
    radius: 6, color: '#ffffff', weight: 2.5, fillColor: '#2f8fff', fillOpacity: 1,
  }).addTo(map)
  if (map.getZoom() < 6) map.setView([lat, lng], 6)
  else map.panTo([lat, lng])
  atPoint(lat, lng)
  if (label) meMarker.bindTooltip(label, { direction: 'top', offset: [0, -6], className: 'nation-city-label' })
}

/* 定位：浏览器定位优先，失败给个明确提示 */
function doLocate() {
  if (!map || locating.value) return
  if (!navigator.geolocation) { say('这个浏览器没有定位能力'); return }
  locating.value = true
  say('正在定位…')
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      locating.value = false
      jumpTo(pos.coords.latitude, pos.coords.longitude, '我的位置')
    },
    (err) => {
      locating.value = false
      /* 浏览器不给权限就退回站点自己的网络定位，保证按钮总有点反应 */
      const h = props.home
      if (h && isFinite(h.lat) && isFinite(h.lon)) {
        jumpTo(h.lat, h.lon, h.name || '网络定位')
        say('没有精确定位权限，先用网络定位')
      } else {
        say(err && err.code === 1 ? '没有定位权限，可在浏览器地址栏左侧允许' : '定位超时，换个网络再试')
      }
    },
    { enableHighAccuracy: true, timeout: 9000, maximumAge: 60000 }
  )
}

onMounted(async () => {
  await initMap()
  await load(false)
})

onBeforeUnmount(() => {
  if (map) { map.off(); map.remove(); map = null }
  overlay = null
  cityLayer = null
  meMarker = null
  if (toastTimer) clearTimeout(toastTimer)
  if (staleTimer) clearTimeout(staleTimer)
})

watch(layer, () => { paint() })
</script>

<template>
  <section class="nation-page">
    <div class="nation-head">
      <h2>全国天气</h2>
      <div class="nation-tabs">
        <button v-for="(v, k) in LAYERS" :key="k" class="nation-tab" :class="{ on: layer === k }"
                @click="layer = k">{{ v.name }}</button>
      </div>
    </div>

    <div class="nation-meta">
      <b>{{ metaText }}</b>
      <button class="nation-reload" @click="load(true)">刷新</button>
    </div>

    <div class="nation-wrap">
      <div ref="mapEl" class="nation-map"></div>

      <div v-if="loading && !data" class="nation-loading">
        <i class="nation-spin"></i><span>正在拉全国格点…</span>
      </div>
      <div v-else-if="fail && !data" class="nation-empty">
        <span>{{ fail }}</span>
        <button class="nation-reload" @click="load(true)">重试</button>
      </div>

      <div v-if="data" class="nation-legend">
        <span>{{ LAYERS[layer].name }}（{{ unit }}）</span>
        <div class="lg-bar" :style="{ background: legendCss }"></div>
        <div class="lg-ax"><span>{{ legendMin }}</span><span>{{ legendMax }}</span></div>
      </div>

      <div v-if="probe" class="nation-probe">
        <button class="np-x" @click="probe = null">×</button>
        <div class="np-place">{{ probe.place || '未知位置' }}</div>
        <div class="np-sub" v-if="probe.sub">{{ probe.sub }}</div>
        <div class="np-v">{{ probe.temp != null ? probe.temp : '—' }}<i>℃</i></div>
        <div class="np-rows">
          <span>降雨 <b>{{ probe.rain != null ? probe.rain : '—' }}</b> mm/h</span>
          <span>降雪 <b>{{ probe.snow != null ? probe.snow : '—' }}</b> cm/今日</span>
          <span>云量 <b>{{ probe.cloud != null ? probe.cloud : '—' }}</b>%</span>
        </div>
        <button class="np-go" @click="goProbe">看这里天气</button>
      </div>

      <div v-if="toast" class="nation-toast">
        <span>{{ toast }}</span>
        <button class="nt-x" type="button" @click="toast = ''">×</button>
      </div>
    </div>

    <p class="nation-tip">
      格点是 Open-Meteo 的模式场，2.5° 一格（约 280 公里），用来看大范围冷暖与雨雪，不能替代具体城市预报；
      滚轮或双指缩放，点任意位置显示所在县和该点数值，再点「看这里天气」跳到当地。
    </p>

    <button class="about-back" @click="$emit('close')">返回天气</button>
  </section>
</template>