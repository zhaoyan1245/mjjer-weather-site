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
  /* stops 同时决定「色带上下限」和「图例刻度」，不要再在 rgbaOf 里写第二套区间 */
  rain: { name: '降雨', unit: 'mm/h', op: 0.9, stops: [0.1, 0.5, 1, 2, 4, 8, 12] },
  /* 帧里是 Open-Meteo 的 snowfall，单位 cm/h（不是日累计），标错单位会让人按天算 */ 
  snow: { name: '降雪', unit: 'cm/h', op: 0.9, stops: [0.2, 1, 2, 4, 8, 15] },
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

const COLORS_OF = { temp: TEMP_COLORS, rain: RAIN_COLORS, snow: SNOW_COLORS, cloud: CLOUD_COLORS }
const ALPHA_OF = { temp: 255, rain: 240, snow: 240, cloud: 210 }

/* 色带区间直接取 stops 的首尾：图例写什么，颜色就映射到什么，
   以前 rgbaOf 里另写 (0.05,8) / (0.1,12)，图例写 0~12、颜色 8 以上全同色 */
function rgbaOf(key, v) {
  if (v == null) return [0, 0, 0, 0]
  const st = LAYERS[key].stops
  const lo = st[0]
  const hi = st[st.length - 1]
  /* 雨雪是「累积量」，低于图例下限就是没有，给透明；气温不能这样处理，
     零下 30 度以下仍是真实气温，交给 ramp 压在最低色 */
  if (key === 'rain' || key === 'snow') {
    if (v < lo) return [0, 0, 0, 0]
    /* 低值淡入：格点是 2.5° 的方块，双线性插值在「有值格点挨着空值」的地方
       会切出一条硬边，看上去像贴了几块蓝胶带。0.1~0.6 mm/h 这段按比例压透明，
       边界就化开了，图例色带本身不变 */
    const fa = key === 'rain' ? 0.6 : 0.5
    const k = Math.min(1, v / fa)
    return ramp(COLORS_OF[key], v, lo, hi, Math.round(ALPHA_OF[key] * k))
  }
  return ramp(COLORS_OF[key], v, lo, hi, ALPHA_OF[key])
}

const stops = computed(() => LAYERS[layer.value].stops)
const legendCss = computed(() => {
  const cs = layer.value === 'temp' ? TEMP_COLORS : layer.value === 'rain' ? RAIN_COLORS
    : layer.value === 'snow' ? SNOW_COLORS : CLOUD_COLORS
  return 'linear-gradient(90deg,' + cs.map((c) => `rgb(${c[0]},${c[1]},${c[2]})`).join(',') + ')'
})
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
  /* TTL 由接口下发（nation.js 的 TTL），文案跟着真实缓存周期走，别再硬编码 */
  const ttlH = d.ttl ? Math.round((d.ttl / 3600) * 10) / 10 : 0
  const tag = stale.value ? ' · 缓存，后台更新中' : (ttlH ? ` · 约 ${ttlH} 小时更新` : '')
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
    /* 气温层只要当前场（frames=0）；降雨/降雪/云量要时间轴，且只取这一层的 12 帧
       （服务端 ?anim= 会把其余场剥掉，响应体 28KB 而不是 200KB） */
    const want = isAnim() ? layer.value : ''
    const qs = want ? '&anim=' + want : '&frames=0'
    const r = await fetch('/api?nation=1' + qs + (force ? '&force=1&_=' + Date.now() : ''), { cache: 'no-store', signal: ctl.signal })
    const d = await r.json()
    if (d && d.code === '200') {
      data.value = d
      dataAnim = isAnim() ? layer.value : ''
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
/* 画布上第 i 列画在像素中心 (i+0.5)/cols，而格点在 lon0 + i*step；
   要让两者重合，贴图范围只能是「格心向四周外扩半格」的盒子。
   以前 boundsOf 用 lon0..lon0+step*(cols-1)，等于把首列当最左沿，
   整层向内缩半格：中心准、越靠边偏得越多（最东最西差 1.2°≈109km），
   而且和点击取值 atPoint() 用的格点坐标系对不上。 */
function boxOf(g) {
  const d = (g.step || 2.5) / 2
  return {
    west: g.lon0 - d,
    east: g.lon0 + (g.cols - 1) * g.step + d,
    south: g.latMin - d,
    north: g.lat0 + d,
  }
}

function clipToBorder(ctx, W, H, g) {
  const rings = BORDER && BORDER.rings
  if (!rings || !rings.length) return
  const b = boxOf(g)
  const spanLon = b.east - b.west || 1
  /* 纵向必须和热力用同一套「墨卡托线性」：图片是线性铺在投影平面上的，
     这里若按纬度线性算，越往高纬裁得越靠北（42°N 差了 1.2°，整条国界线被抬起来） */
  const yN = mercY(b.north)
  const yS = mercY(b.south)
  const spanY = yN - yS || 1          /* 注意取 yN-yS：墨卡托 y 随纬度增大，这个差是正数 */
  try {
    ctx.save()
    ctx.globalCompositeOperation = 'destination-in'
    ctx.beginPath()
    for (const ring of rings) {
      for (let i = 0; i < ring.length; i++) {
        const x = ((ring[i][0] - b.west) / spanLon) * W
        const y = ((yN - mercY(ring[i][1])) / spanY) * H
        /* y: 纬度越靠北越接近 0，与逐像素采样的行序一致 */
        if (i === 0) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      }
      ctx.closePath()
    }
    ctx.fillStyle = '#fff'
    ctx.fill()
    ctx.restore()
  } catch (e) {
    /* 裁剪没跑成不该悄无声息地变成「看起来就是这样」，留一条痕 */
    console.warn('[nation-map] 国界裁剪失败，本次退回不裁剪', e)
  }
}
/* 墨卡托 y：Leaflet 的 imageOverlay 把图片线性铺在「投影平面」上，
   而我们的行是按纬度等距排的 —— 两者在高纬会差出 2 度。
   所以不再用 canvas 放大做插值，改成逐像素反算经纬度再双线性采样格点：
   这样画出来的位置是地理正确的，也正好和点击取值共用同一套采样。 */
const mercY = (lat) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))
const invMerc = (y) => ((2 * Math.atan(Math.exp(y)) - Math.PI / 2) * 180) / Math.PI

function sampleAt(vals, g, lon, lat) {
  const fi = (lon - g.lon0) / g.step
  const fj = (g.lat0 - lat) / g.step
  if (fi < -1 || fj < -1 || fi > g.cols || fj > g.rows) return null
  const i0 = Math.floor(fi)
  const j0 = Math.floor(fj)
  const tx = fi - i0
  const ty = fj - j0
  let sum = 0
  let wt = 0
  for (let dj = 0; dj <= 1; dj++) {
    for (let di = 0; di <= 1; di++) {
      const i = i0 + di
      const j = j0 + dj
      if (i < 0 || j < 0 || i >= g.cols || j >= g.rows) continue
      const v = vals[j * g.cols + i]
      if (v == null || !isFinite(v)) continue
      const w = (di ? tx : 1 - tx) * (dj ? ty : 1 - ty)
      if (w <= 0) continue
      sum += v * w
      wt += w
    }
  }
  return wt > 0 ? sum / wt : null
}

function fillToCanvas(key, g) {
  /* 降雪看「今日累计」，当前时刻那一格几乎永远是 0 */
  const vals = (key === 'snow' && g.snowDay ? g.snowDay : g[key]) || []
  const b = boxOf(g)
  const W = g.cols * 28
  const H = g.rows * 28
  const cv = document.createElement('canvas')
  cv.width = W
  cv.height = H
  const ctx = cv.getContext('2d')
  const img = ctx.createImageData(W, H)

  /* 行/列坐标先算好：逐像素调 Math.log 太贵，700×420 会明显拖住主线程 */
  const yN = mercY(b.north)
  const yS = mercY(b.south)
  const lats = new Float64Array(H)
  for (let py = 0; py < H; py++) lats[py] = invMerc(yN + ((py + 0.5) / H) * (yS - yN))
  const lons = new Float64Array(W)
  for (let px = 0; px < W; px++) lons[px] = b.west + ((px + 0.5) / W) * (b.east - b.west)

  for (let py = 0; py < H; py++) {
    const rowBase = py * W * 4
    for (let px = 0; px < W; px++) {
      const c = rgbaOf(key, sampleAt(vals, g, lons[px], lats[py]))
      const o = rowBase + px * 4
      img.data[o] = c[0]
      img.data[o + 1] = c[1]
      img.data[o + 2] = c[2]
      img.data[o + 3] = c[3]
    }
  }
  ctx.putImageData(img, 0, 0)
  clipToBorder(ctx, W, H, g)
  return cv.toDataURL('image/png')
}

function boundsOf(g) {
  const b = boxOf(g)
  return [[b.south, b.west], [b.north, b.east]]
}

function paint() {
  if (!map || !L || !data.value) return
  const g = data.value
  /* 降雨/降雪/云量：有时间轴就播时间轴，没有帧数据（老缓存）才退回静态一张 */
  if (isAnim() && animStart(g)) {
    if (overlay) { map.removeLayer(overlay); overlay = null }
    return
  }
  animStop()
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


/* ---------- 时间轴动画层 ----------
   MSN 那张降水图「会动」，靠的不是往地上撒雨滴，而是把逐时（雷达/预报）场
   一帧帧播出来：雨区自己移动、加强、减弱。我们手里是 2.5° 的模型场，也只有
   这条路线是诚实的——12 帧逐时场交叉淡入淡出，粒子那套假雨丝全部撤掉。
   换帧只做一次 putImageData（560×414 约 23 万像素），淡入淡出交给 CSS 过渡，
   主线程每 1.2 秒才动一下，比逐帧 rAF 画粒子省得多。 */
const ANIM_KINDS = { rain: 'precip', snow: 'snow', cloud: 'cloud' }
const ANIM_STEP = 1200      /* 每帧停留，12 帧一圈约 14 秒 */
const ANIM_OP = { rain: 0.95, snow: 0.95, cloud: 0.62 }
let anim = null
let dataAnim = ''           /* 当前 data 里的帧是给哪一层的；'' = 没有帧 */
let animReduced = false
try { animReduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) } catch (e) { animReduced = false }

const isAnim = () => !!ANIM_KINDS[layer.value]

/* 逐时帧里各层对应的场：降雨用 precip（mm/h，雨雪合计），降雪用 snowfall，云量用 cloud_cover */
function animFrames(g) {
  const key = ANIM_KINDS[layer.value]
  const fr = (g && g.frames) || []
  const out = []
  for (const f of fr) { const v = f && f[key]; if (v) out.push(v) }
  return out
}

/* 国界掩膜（和静态热力同一套盒子和同一套墨卡托映射，否则边缘对不上） */
function animMask(g, W, H) {
  const c = document.createElement('canvas')
  c.width = W
  c.height = H
  const x = c.getContext('2d')
  x.fillStyle = '#fff'
  x.fillRect(0, 0, W, H)
  clipToBorder(x, W, H, g)
  return c
}

/* 经纬度查找表按尺寸缓存：换帧时只走 sampleAt，不再每次重算 log/tan */
let animTbl = null
function animTables(g, W, H) {
  if (animTbl && animTbl.W === W && animTbl.H === H && animTbl.g === g) return animTbl
  const b = boxOf(g)
  const yN = mercY(b.north)
  const yS = mercY(b.south)
  const lats = new Float64Array(H)
  const lons = new Float64Array(W)
  for (let py = 0; py < H; py++) lats[py] = invMerc(yN + ((py + 0.5) / H) * (yS - yN))
  for (let px = 0; px < W; px++) lons[px] = b.west + ((px + 0.5) / W) * (b.east - b.west)
  animTbl = { W, H, g, lats, lons }
  return animTbl
}

function animDraw(cv, vals, W, H, tbl, mask) {
  const ctx = cv.getContext('2d')
  const img = ctx.createImageData(W, H)
  const d = img.data
  const lats = tbl.lats
  const lons = tbl.lons
  const g = tbl.g
  for (let py = 0; py < H; py++) {
    const lat = lats[py]
    const rowBase = py * W * 4
    for (let px = 0; px < W; px++) {
      const c = rgbaOf(layer.value, sampleAt(vals, g, lons[px], lat))
      const o = rowBase + px * 4
      d[o] = c[0]
      d[o + 1] = c[1]
      d[o + 2] = c[2]
      d[o + 3] = c[3]
    }
  }
  ctx.putImageData(img, 0, 0)
  ctx.save()
  ctx.globalCompositeOperation = 'destination-in'
  ctx.drawImage(mask, 0, 0)
  ctx.restore()
}

/* 画布本身按容器像素摆：整片热力在墨卡托平面里是矩形，换算两个角就够 */
function animPlace() {
  if (!anim || !map) return
  const b = boxOf(anim.g)
  /* 用 layer 坐标、挂进 overlayPane：pane 是 Leaflet 自己的一套叠加层，
     z-index 400 在底图之上、城标之下；换成 map 容器的 containerPoint 会被
     .leaflet-map-pane(z-index 400) 整层盖住，画了也看不见 */
  const p1 = map.latLngToLayerPoint([b.north, b.west])
  const p2 = map.latLngToLayerPoint([b.south, b.east])
  const w = Math.max(1, Math.round(p2.x - p1.x))
  const h = Math.max(1, Math.round(p2.y - p1.y))
  for (const cv of anim.cvs) {
    cv.style.left = Math.round(p1.x) + 'px'
    cv.style.top = Math.round(p1.y) + 'px'
    cv.style.width = w + 'px'
    cv.style.height = h + 'px'
  }
}

function animOpacity() {
  if (!anim) return 0
  const z = map ? map.getZoom() : 4
  return anim.baseOp * (z >= 6 ? 0.62 : 1)
}

function animTime(k) {
  if (!anim || !anim.label) return
  const hs = (anim.g && anim.g.hours) || []
  const iso = hs[k]
  if (!iso) { anim.label.textContent = ''; return }
  /* hours 是 UTC 的 "2026-12-12T17:00"（无 Z），直接 new Date 会被当成本地时间，
     整条时间轴会偏 8 小时；补个 Z 再按本地显示 */
  const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : iso + 'Z')
  const hh = String(d.getHours()).padStart(2, '0')
  anim.label.textContent = `预报 ${d.getMonth() + 1}月${d.getDate()}日 ${hh}:00`
}

function animNext() {
  const a = anim
  if (!a || document.hidden) return
  const n = a.frames.length
  if (n < 2) return
  a.idx = (a.idx + 1) % n
  const back = 1 - a.front
  const cv = a.cvs[back]
  animDraw(cv, a.frames[a.idx], a.W, a.H, a.tbl, a.mask)
  animPlace()
  cv.style.opacity = String(animOpacity())
  a.cvs[a.front].style.opacity = '0'
  a.front = back
  animTime(a.idx)
}

function animStart(g) {
  const frames = animFrames(g)
  if (!frames.length) return false
  if (anim && anim.g === g && anim.kind === layer.value) { animPlace(); return true }
  animStop()
  const W = 560
  const H = 414
  const cont = map.getPane('overlayPane') || map.getContainer()
  const cvs = []
  for (let i = 0; i < 2; i++) {
    const c = document.createElement('canvas')
    c.className = 'nation-anim'
    c.width = W
    c.height = H
    c.style.opacity = '0'
    cont.appendChild(c)
    cvs.push(c)
  }
  const label = document.createElement('div')
  label.className = 'nation-anim-time'
  map.getContainer().appendChild(label)
  const mask = animMask(g, W, H)
  const tbl = animTables(g, W, H)
  anim = { cvs, label, W, H, mask, tbl, frames, g, idx: 0, front: 0, timer: 0, kind: layer.value, baseOp: ANIM_OP[layer.value] || 0.9 }
  animDraw(cvs[0], frames[0], W, H, tbl, mask)
  animPlace()
  cvs[0].style.opacity = String(animOpacity())
  animTime(0)
  if (!animReduced && frames.length > 1) anim.timer = setInterval(animNext, ANIM_STEP)
  return true
}

function animStop() {
  if (!anim) return
  if (anim.timer) clearInterval(anim.timer)
  for (const c of anim.cvs) if (c.parentNode) c.parentNode.removeChild(c)
  if (anim.label && anim.label.parentNode) anim.label.parentNode.removeChild(anim.label)
  anim = null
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

  /* 时间轴画布按容器像素摆放：平移/缩放都得跟着挪，否则会从省份上「漂走」 */
  map.on('move zoom zoomend resize viewreset', animPlace)
}

/* 放大到省级视角后，格点已经铺满整屏，把热力压淡一点，让地名和边界看得清 */
function softenHeat() {
  if (!map) return
  const z = map.getZoom()
  if (anim) { for (const c of anim.cvs) if (c.style.opacity !== '0') c.style.opacity = String(animOpacity()) ; return }
  if (!overlay) return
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
    /* 和渲染同源：都是对格点做双线性采样，画面上这块颜色是什么，弹出来就是什么。
       以前这里取最近格点，而画面是插值色，同一个位置能差出一格（约 1℃） */
    const round1 = (v) => (v == null ? null : Math.round(v * 10) / 10)
    p.temp = round1(sampleAt(g.temp, g, lng, lat))
    p.rain = round1(sampleAt(g.rain || g.precip, g, lng, lat))
    p.snow = round1(sampleAt(g.snowDay || g.snow, g, lng, lat))
    p.cloud = round1(sampleAt(g.cloud, g, lng, lat))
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
  animStop()
  if (map) { map.off(); map.remove(); map = null }
  overlay = null
  cityLayer = null
  meMarker = null
  if (toastTimer) clearTimeout(toastTimer)
  if (staleTimer) clearTimeout(staleTimer)
})

watch(layer, () => {
  const want = isAnim() ? layer.value : ''
  if (want !== dataAnim) load()
  else paint()
})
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
        <div class="lg-ax"><span v-for="s in stops" :key="s">{{ s }}</span></div>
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