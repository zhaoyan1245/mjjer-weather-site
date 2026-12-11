/* 分享卡片：9:16 竖版 PNG，纯 Canvas 绘制。
   独立模块，不依赖 Vue、不引用任何图片资源、不改动现有页面结构。
   入口只有一个：renderShareCard(payload) → Promise<Blob>。 */

import { makeQr } from './qr.js'

const W = 1080
const H = 1920

const FONT = "'PingFang SC','Hiragino Sans GB','Microsoft YaHei','Noto Sans CJK SC','Source Han Sans SC',sans-serif"

const INK = '#ffffff'
const SUB = 'rgba(255,255,255,.62)'
const FAINT = 'rgba(255,255,255,.36)'

function pick(v, fb = '--') {
  if (v === null || v === undefined || v === '') return fb
  return v
}

function visText(v) {
  const n = Number(v)
  if (!isFinite(n) || n < 0) return ''
  return '能见度 ' + (n < 1 ? n.toFixed(1) : String(Math.round(n))) + ' km'
}

function num(v, digits = 0) {
  const n = Number(v)
  if (!isFinite(n)) return null
  return digits ? n.toFixed(digits) : String(Math.round(n))
}

/* 超长文本按可用宽度缩字号，避免画布被撑破 */
function fitText(ctx, text, max, size, weight = 600) {
  let s = size
  do {
    ctx.font = `${weight} ${s}px ${FONT}`
    if (ctx.measureText(text).width <= max || s <= 22) break
    s -= 2
  } while (s > 22)
  return s
}

function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, h / 2, w / 2)
  ctx.beginPath()
  ctx.moveTo(x + rr, y)
  ctx.lineTo(x + w - rr, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr)
  ctx.lineTo(x + w, y + h - rr)
  ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h)
  ctx.lineTo(x + rr, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - rr)
  ctx.lineTo(x, y + rr)
  ctx.quadraticCurveTo(x, y, x + rr, y)
  ctx.closePath()
}

/* 背景：深蓝夜色 + 顶部光晕 + 两层山峦剪影 */
function paintBackdrop(ctx, night) {
  const g = ctx.createLinearGradient(0, 0, W * 0.4, H)
  if (night) {
    g.addColorStop(0, '#0a1a2c')
    g.addColorStop(0.42, '#12293f')
    g.addColorStop(0.78, '#1a3b56')
    g.addColorStop(1, '#0d2136')
  } else {
    g.addColorStop(0, '#1d4a78')
    g.addColorStop(0.38, '#2a6390')
    g.addColorStop(0.72, '#3d7fa4')
    g.addColorStop(1, '#275a7d')
  }
  ctx.fillStyle = g
  ctx.fillRect(0, 0, W, H)

  const halo = ctx.createRadialGradient(W * 0.72, 300, 40, W * 0.72, 300, 900)
  halo.addColorStop(0, night ? 'rgba(150,190,235,.28)' : 'rgba(255,235,190,.30)')
  halo.addColorStop(0.5, 'rgba(255,255,255,.06)')
  halo.addColorStop(1, 'rgba(255,255,255,0)')
  ctx.fillStyle = halo
  ctx.fillRect(0, 0, W, H)
}

function drawRidge(ctx, pts, color) {
  /* 直线折线：山头要的是尖，不是圆拱 */
  ctx.beginPath()
  ctx.moveTo(pts[0][0], pts[0][1])
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1])
  ctx.lineTo(pts[pts.length - 1][0], H)
  ctx.lineTo(pts[0][0], H)
  ctx.closePath()
  ctx.fillStyle = color
  ctx.fill()
}

function paintMountains(ctx, night) {
  /* 山脊最高处控制在 1480 以下，给上面的数据卡留出干净边界 */
  const far = [
    [-20, 1578], [120, 1552], [240, 1590], [360, 1518], [480, 1582],
    [600, 1546], [720, 1594], [840, 1528], [960, 1584], [1080, 1556], [1100, 1560]
  ]
  const near = [
    [-20, 1738], [150, 1698], [300, 1756], [450, 1670], [600, 1758],
    [750, 1688], [900, 1762], [1050, 1704], [1100, 1720]
  ]
  drawRidge(ctx, far, night ? 'rgba(12,30,48,.50)' : 'rgba(16,48,76,.38)')
  drawRidge(ctx, near, night ? 'rgba(6,16,28,.88)' : 'rgba(9,32,54,.78)')
}

function cloudShape(ctx, s) {
  ctx.beginPath()
  ctx.arc(-s * 0.34, s * 0.06, s * 0.30, Math.PI * 0.5, Math.PI * 1.5)
  ctx.arc(-s * 0.02, -s * 0.20, s * 0.38, Math.PI * 1.0, Math.PI * 1.85)
  ctx.arc(s * 0.34, s * 0.02, s * 0.28, Math.PI * 1.3, Math.PI * 2.15)
  ctx.closePath()
}

function drawWeatherGlyph(ctx, text, x, y, r) {
  const t = String(text || '')
  const rainy = /雨|雷|阵雨/.test(t)
  const snowy = /雪|冻/.test(t)
  const clear = /晴/.test(t) && !/云/.test(t)

  ctx.save()
  ctx.translate(x, y)

  if (clear) {
    ctx.strokeStyle = 'rgba(255,255,255,.92)'
    ctx.lineWidth = 9
    ctx.lineCap = 'round'
    ctx.beginPath()
    ctx.arc(0, 0, r * 0.42, 0, Math.PI * 2)
    ctx.stroke()
    for (let i = 0; i < 8; i++) {
      const a = (Math.PI / 4) * i
      ctx.beginPath()
      ctx.moveTo(Math.cos(a) * r * 0.62, Math.sin(a) * r * 0.62)
      ctx.lineTo(Math.cos(a) * r * 0.86, Math.sin(a) * r * 0.86)
      ctx.stroke()
    }
  } else {
    const s = r * 0.92
    ctx.fillStyle = 'rgba(255,255,255,.94)'
    cloudShape(ctx, s)
    ctx.fill()

    if (rainy || snowy) {
      ctx.strokeStyle = 'rgba(255,255,255,.86)'
      ctx.fillStyle = 'rgba(255,255,255,.86)'
      ctx.lineWidth = 6
      ctx.lineCap = 'round'
      for (let i = -1; i <= 1; i++) {
        const px = i * s * 0.32
        if (snowy) {
          ctx.beginPath()
          ctx.arc(px, s * 0.62, 5.5, 0, Math.PI * 2)
          ctx.fill()
        } else {
          ctx.beginPath()
          ctx.moveTo(px, s * 0.48)
          ctx.lineTo(px - 5, s * 0.80)
          ctx.stroke()
        }
      }
    }
  }
  ctx.restore()
}

function paintStat(ctx, x, y, w, h, label, value, note) {
  ctx.fillStyle = 'rgba(255,255,255,.10)'
  roundRect(ctx, x, y, w, h, 26)
  ctx.fill()
  ctx.strokeStyle = 'rgba(255,255,255,.13)'
  ctx.lineWidth = 2
  ctx.stroke()

  ctx.fillStyle = SUB
  ctx.font = `500 28px ${FONT}`
  ctx.textAlign = 'left'
  ctx.fillText(label, x + 34, y + 52)

  ctx.fillStyle = INK
  ctx.font = `700 52px ${FONT}`
  ctx.fillText(value, x + 34, y + 114)

  if (note) {
    ctx.fillStyle = FAINT
    ctx.font = `400 24px ${FONT}`
    ctx.fillText(note, x + 34, y + 143)
  }
}

/**
 * 绘制分享卡片。
 * @param {Object} p
 * @param {string} p.place     地点名
 * @param {string} [p.sub]     副标（海拔/观景分等）
 * @param {Object} p.now       实况：temp/text/feelsLike/humidity/windDir/windScale/vis
 * @param {Object} [p.sun]     日出日落：rise/set
 * @param {Object} [p.land]    景观：score/level、云海概率等
 * @param {string} [p.updated] 更新时间
 * @param {boolean} [p.night]  夜间配色
 * @returns {Promise<HTMLCanvasElement>}
 */
export async function drawShareCard(p) {
  const data = p || {}
  const now = data.now || {}
  const sun = data.sun || {}
  const land = data.land || {}

  if (typeof document !== 'undefined' && document.fonts && document.fonts.ready) {
    try {
      /* 字体就绪能保证字宽量得准，但个别环境会一直 pending，最多等 1.2 秒 */
      await Promise.race([
        document.fonts.ready,
        new Promise((r) => setTimeout(r, 1200))
      ])
    } catch (e) { /* 字体拿不到就用回退字体 */ }
  }

  const cv = document.createElement('canvas')
  /* 按设备像素比放大 backing store：CSS 坐标仍按 1080×1920 写，
     ctx.scale 后文字/线条在 Retina 屏不发虚；dpr 上限 2，避免导出图过大 */
  const dpr = Math.min((typeof window !== 'undefined' && window.devicePixelRatio) || 1, 2)
  cv.width = Math.round(W * dpr)
  cv.height = Math.round(H * dpr)
  const ctx = cv.getContext('2d')
  if (!ctx) throw new Error('canvas-unsupported')
  ctx.scale(dpr, dpr)

  paintBackdrop(ctx, !!data.night)
  paintMountains(ctx, !!data.night)

  const PAD = 88
  ctx.textAlign = 'left'
  ctx.textBaseline = 'alphabetic'

  /* 顶部标识 */
  ctx.fillStyle = 'rgba(255,255,255,.9)'
  ctx.beginPath()
  ctx.arc(PAD + 9, 126, 9, 0, Math.PI * 2)
  ctx.fill()
  ctx.font = `600 30px ${FONT}`
  ctx.fillText('MJJer-AI 天气预报', PAD + 30, 137)

  ctx.textAlign = 'right'
  ctx.fillStyle = SUB
  ctx.font = `400 26px ${FONT}`
  ctx.fillText(pick(data.updated, '') + (data.updated ? ' 更新' : ''), W - PAD, 136)

  /* 分隔线 */
  ctx.strokeStyle = 'rgba(255,255,255,.16)'
  ctx.lineWidth = 2
  ctx.beginPath()
  ctx.moveTo(PAD, 190)
  ctx.lineTo(W - PAD, 190)
  ctx.stroke()

  /* 地点名（居中） */
  ctx.textAlign = 'center'
  const place = String(pick(data.place, '当前位置'))
  const placeSize = fitText(ctx, place, W - PAD * 2, 88, 700)
  ctx.fillStyle = INK
  ctx.font = `700 ${placeSize}px ${FONT}`
  ctx.fillText(place, W / 2, 322)

  if (data.sub) {
    ctx.fillStyle = SUB
    ctx.font = `500 32px ${FONT}`
    ctx.fillText(String(data.sub), W / 2, 376)
  }

  /* 天气图标（居中） */
  drawWeatherGlyph(ctx, now.text, W / 2, 508, 100)

  /* 大温度（居中，度数符号靠上） */
  const t = num(now.temp, 1)
  const tempStr = t === null ? '--' : t
  ctx.font = `200 250px ${FONT}`
  const tempW = ctx.measureText(tempStr).width
  const degW = 96
  const startX = W / 2 - (tempW + degW * 0.55) / 2
  ctx.textAlign = 'left'
  ctx.fillStyle = INK
  ctx.fillText(tempStr, startX, 860)
  ctx.font = `300 ${degW}px ${FONT}`
  ctx.fillText('°', startX + tempW + 6, 776)

  /* 天气文字 + 体感（居中在温度下方） */
  ctx.textAlign = 'center'
  ctx.fillStyle = INK
  ctx.font = `600 44px ${FONT}`
  ctx.fillText(String(pick(now.text, '')), W / 2, 946)

  const feels = num(now.feelsLike, 1)
  if (feels !== null) {
    ctx.fillStyle = SUB
    ctx.font = `400 30px ${FONT}`
    ctx.fillText(`体感 ${feels}°`, W / 2, 998)
  }

  /* 四格数据：优先用调用方给的 stats，缺省时回落到实况四项 */
  const gw = (W - PAD * 2 - 24) / 2
  const gh = 156
  const stats = (Array.isArray(data.stats) && data.stats.length)
    ? data.stats.slice(0, 4)
    : [
        { label: '日出', value: pick(sun.rise), note: '日落 ' + pick(sun.set) },
        { label: '观景评分', value: land.score !== undefined ? String(land.score) : '--', note: pick(land.level, '') },
        { label: '湿度', value: num(now.humidity) !== null ? num(now.humidity) + '%' : '--', note: '相对湿度' },
        { label: '风力', value: (now.windDir ? String(now.windDir) + ' ' : '') + (now.windScale ? String(now.windScale) + '级' : '--'), note: visText(now.vis) }
      ]
  stats.forEach((s, i) => {
    const col = i % 2
    const row = Math.floor(i / 2)
    paintStat(ctx, PAD + col * (gw + 24), 1074 + row * (gh + 22), gw, gh,
      String(s.label || ''), String(s.value === undefined || s.value === null || s.value === '' ? '--' : s.value),
      s.note ? String(s.note) : '')
  })

  /* 底部：落在近山深色区域上；右侧留出二维码 */
  const qrBox = 232
  const qrX = W - PAD - qrBox
  const qrY = 1648

  /* 域名不写死：能从分享链接里解析出来就画，解析不到就不画那行，
     这样源码发布出去不会夹带任何部署者自己的站点信息 */
  let host = ''
  try { host = data.domain || (data.link ? new URL(data.link).host : '') } catch (e) { host = '' }
  ctx.textAlign = 'left'
  if (host) {
    ctx.fillStyle = 'rgba(255,255,255,.92)'
    ctx.font = `600 34px ${FONT}`
    ctx.fillText(host, PAD, 1742)
  }

  ctx.fillStyle = 'rgba(255,255,255,.58)'
  ctx.font = `400 24px ${FONT}`
  ctx.fillText('数据：和风天气 · 华风爱科', PAD, 1790)
  ctx.fillText('Open-Meteo · 本地绘制', PAD, 1830)

  ctx.fillStyle = 'rgba(255,255,255,.42)'
  ctx.font = `400 22px ${FONT}`
  ctx.fillText('扫码打开同款实况', PAD, 1874)

  if (data.link) drawQr(ctx, String(data.link), qrX, qrY, qrBox)

  return cv
}

/* 本地二维码：白底圆角 + 纯色模块，四周留够静区保证手机可扫 */
function drawQr(ctx, text, x, y, box) {
  let qr
  try { qr = makeQr(text) } catch (e) { return }
  const pad = 14
  const inner = box - pad * 2
  const unit = Math.max(2, Math.floor(inner / qr.size))
  const real = unit * qr.size
  const ox = x + Math.round((box - real) / 2)
  const oy = y + Math.round((box - real) / 2)

  ctx.save()
  ctx.fillStyle = 'rgba(255,255,255,.97)'
  roundRect(ctx, x, y, box, box, 20)
  ctx.fill()
  ctx.fillStyle = '#0a1622'
  const m = qr.modules
  for (let r = 0; r < qr.size; r++) {
    for (let c = 0; c < qr.size; c++) {
      if (!m[r * qr.size + c]) continue
      ctx.fillRect(ox + c * unit, oy + r * unit, unit, unit)
    }
  }
  ctx.restore()
}

export function canvasToBlob(cv) {
  return new Promise((resolve, reject) => {
    try {
      cv.toBlob(b => (b ? resolve(b) : reject(new Error('blob-failed'))), 'image/png')
    } catch (e) { reject(e) }
  })
}

export function shareFileName(p) {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
  const name = String((p && p.place) || 'weather').replace(/[\\/:*?"<>|\s]/g, '')
  return `${name}-天气-${stamp}.png`
}

/** 一步到位：payload → { blob, url, fileName, width, height } */
export async function renderShareCard(payload) {
  const cv = await drawShareCard(payload)
  const blob = await canvasToBlob(cv)
  return {
    blob,
    url: URL.createObjectURL(blob),
    fileName: shareFileName(payload),
    width: cv.width,
    height: cv.height
  }
}