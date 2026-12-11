<script setup>
import { ref, computed, watch } from 'vue'

const props = defineProps({
  precip: { type: Object, default: null },
  loading: { type: Boolean, default: false },
  scenic: { type: Boolean, default: false },
  elev: { type: Number, default: 0 }
})

const CH = 96, PADT = 12, PADB = 16
const active = ref('rain')
const userPicked = ref(false)
const hover = ref(-1)
const popHover = ref(-1)
let hideTimer = null

const W = 320

/* ---------- 数据 ---------- */
const H = computed(() => (props.precip && props.precip.hours) || [])
const SUM = computed(() => (props.precip && props.precip.sum) || {})
const MIN = computed(() => (props.precip && props.precip.min) || null)
const OUT = computed(() => (props.precip && props.precip.outlook) || null)

/* 冬季 / 高海拔 / 景区：降雪这一栏要一直在，别等真下雪才出现 */
const mon = new Date().getMonth() + 1
const winter = mon <= 3 || mon >= 11
const showSnow = computed(() => !!(SUM.value.hasSnow || (props.elev || 0) >= 800 || winter || props.scenic))

const tabs = computed(() => {
  const t = [{ k: 'rain', label: '降水' }]
  if (showSnow.value) t.push({ k: 'snow', label: '降雪' })
  t.push({ k: 'pres', label: '气压' }, { k: 'cloud', label: '云量' },
         { k: 'hum', label: '湿度' }, { k: 'wind', label: '风力' })
  return t
})
watch(showSnow, v => { if (!v && active.value === 'snow') active.value = 'rain' })

/* 山川景区且预报里真会下雪：默认就把降雪那条线摆出来，省得再点一次 */
watch([() => props.precip, () => props.scenic], () => {
  if (userPicked.value) return
  if (props.scenic && SUM.value.hasSnow) active.value = 'snow'
}, { immediate: true })

function hourPts(key, n = 24) {
  return H.value.slice(0, n).map(h => ({ ts: h.ts, v: h[key], l: h.t, d: h.d, hv: h }))
}

/* 降水：前 2 小时用分钟级（5 分钟一颗），之后接逐小时，一条线画到底 */
const rainPts = computed(() => {
  const out = []
  const m = MIN.value
  const items = (m && m.items) || []
  const lastMin = items.length ? items[items.length - 1].ts : 0
  items.forEach(it => {
    if (!it.ts) return
    out.push({ ts: it.ts, v: it.v, l: it.t, d: '', mm: it.mm, min: 1, kind: (m && m.kind) || 'rain' })
  })
  H.value.slice(0, 24).forEach(h => {
    if (h.ts <= lastMin + 120) return
    out.push({ ts: h.ts, v: h.mm, l: h.t, d: h.d, mm: h.mm, acc: h.acc, hv: h })
  })
  return out
})

/* 未来 24 小时降水概率：和风逐小时 pop，0~100 */
const popBars = computed(() => H.value.slice(0, 24).map(h => ({
  t: h.t, d: h.d, v: Math.max(0, Math.min(100, h.pop || 0)), rain: h.mm
})))
const popMax = computed(() => (popBars.value.length ? Math.max(...popBars.value.map(b => b.v)) : 0))
const popTicks = computed(() => {
  const a = popBars.value
  if (!a.length) return []
  return [0, 6, 12, 18, a.length - 1].filter((i, k, arr) => i < a.length && arr.indexOf(i) === k)
})

const view = computed(() => {
  const k = active.value
  const src = (props.precip && props.precip.src) || {}
  if (k === 'rain') {
    const snowMin = MIN.value && MIN.value.kind === 'snow'
    return {
      unit: snowMin ? 'cm/h' : 'mm/h',
      color: snowMin ? '#e2efff' : '#8ecbff',
      area: snowMin ? 'rgba(216,236,255,.30)' : 'rgba(110,181,255,.30)',
      zero: true, pts: rainPts.value,
      src: src.min || '和风 · 5 分钟',
      title: snowMin ? '降水 · 现在与未来 24 小时（相态：雪）' : '降雨 · 现在与未来 24 小时'
    }
  }
  if (k === 'snow') {
    return {
      unit: 'cm/h', color: '#dbe9ff', area: 'rgba(200,222,255,.26)', zero: true,
      pts: H.value.map(h => ({ ts: h.ts, v: h.snow, l: h.t, d: h.d, hv: h })),
      src: src.snow || '和风 · 相态折算',
      title: '降雪 · 未来 72 小时'
    }
  }
  if (k === 'pres') {
    return { unit: 'hPa', color: '#b6c9ff', area: 'rgba(150,175,255,.24)', zero: false,
      pts: hourPts('pres'), src: src.hour || '和风天气', title: '气压 · 未来 24 小时' }
  }
  if (k === 'cloud') {
    /* 云量常年贴顶，填充会糊成一整块板子，这里只画线 */
    return { unit: '%', color: '#cfd9e6', area: 'rgba(200,214,232,.0)', zero: true, fill: false,
      pts: hourPts('cloud'), src: src.hour || '和风天气', title: '云量 · 未来 24 小时' }
  }
  if (k === 'hum') {
    return { unit: '%', color: '#9fe3d0', area: 'rgba(120,215,190,.26)', zero: true,
      pts: hourPts('hum'), src: src.hour || '和风天气', title: '湿度 · 未来 24 小时' }
  }
  return { unit: 'km/h', color: '#ffd98e', area: 'rgba(255,205,120,.24)', zero: true,
    pts: hourPts('wind'), src: src.hour || '和风天气', title: '风力 · 未来 24 小时' }
})

const pts = computed(() => view.value.pts)
const n = computed(() => pts.value.length)

/* ---------- 坐标：按真实时间摆点，分钟级和逐小时混在一条线上也不失真 ---------- */
const tspan = computed(() => {
  const a = pts.value
  if (!a.length) return [0, 1]
  const t0 = a[0].ts || 0, t1 = a[a.length - 1].ts || t0 + 3600
  return [t0, t1 > t0 ? t1 : t0 + 3600]
})
function ratioOf(i) {
  const [t0, t1] = tspan.value
  return Math.max(0, Math.min(1, ((pts.value[i].ts || 0) - t0) / (t1 - t0)))
}
function pxOf(i) { return +(ratioOf(i) * 100).toFixed(2) }
function xPx(i) { return ratioOf(i) * W }

const domain = computed(() => {
  const vals = pts.value.map(p => p.v).filter(v => v !== null && v !== undefined && !isNaN(v))
  if (!vals.length) return { lo: 0, hi: 1 }
  let mx = Math.max(...vals), mn = Math.min(...vals)
  /* 百分比类要素天天贴着 90~100，量程拉开一点才看得出起伏 */
  const pct = view.value.unit === '%'
  if (pct && mx - mn < 12) return { lo: Math.max(0, mx - 42), hi: Math.min(112, mx + 8) }
  if (view.value.zero) mn = 0
  if (mx === mn) { mx = mn + (mn > 50 ? 4 : 1) }
  const pad = (mx - mn) * 0.18
  return { lo: view.value.zero ? 0 : Math.max(0, mn - pad), hi: mx + pad }
})

const maxVal = computed(() => (pts.value.length ? Math.max(...pts.value.map(p => p.v)) : 0))
const calm = computed(() => view.value.zero && n.value > 0 && maxVal.value === 0)

function pyOf(v) {
  if (v === null || v === undefined) return CH - PADB
  if (calm.value) return 58
  const d = domain.value
  const r = (v - d.lo) / ((d.hi - d.lo) || 1)
  return +(PADT + (1 - r) * (CH - PADT - PADB)).toFixed(1)
}

/* Catmull-Rom 转三次贝塞尔：曲线必须穿过每个数据点，否则珠子会浮在线的上方 */
function linePath() {
  const a = pts.value, len = a.length
  if (!len) return ''
  const P = a.map((p, i) => [xPx(i), pyOf(p.v)])
  if (len === 1) return 'M' + P[0][0].toFixed(1) + ' ' + P[0][1]
  let d = 'M' + P[0][0].toFixed(1) + ' ' + P[0][1]
  for (let i = 0; i < len - 1; i++) {
    const p0 = P[i - 1] || P[i], p1 = P[i], p2 = P[i + 1], p3 = P[i + 2] || P[i + 1]
    const y1 = Math.max(PADT - 4, Math.min(CH - PADB, p1[1] + (p2[1] - p0[1]) / 6))
    const y2 = Math.max(PADT - 4, Math.min(CH - PADB, p2[1] - (p3[1] - p1[1]) / 6))
    d += ' C' + (p1[0] + (p2[0] - p0[0]) / 6).toFixed(1) + ' ' + y1.toFixed(1) +
         ' ' + (p2[0] - (p3[0] - p1[0]) / 6).toFixed(1) + ' ' + y2.toFixed(1) +
         ' ' + p2[0].toFixed(1) + ' ' + p2[1].toFixed(1)
  }
  return d
}
function areaPath() {
  if (calm.value || view.value.fill === false) return ''
  const l = linePath()
  return l ? l + ' L' + W + ' ' + CH + ' L0 ' + CH + ' Z' : ''
}

const peakIdx = computed(() => {
  let bi = -1, bv = -Infinity
  pts.value.forEach((p, i) => { if (p.v > bv) { bv = p.v; bi = i } })
  return bv > 0 ? bi : -1
})
const dotList = computed(() => {
  const len = n.value
  if (!len || calm.value) return []
  const out = []
  if (len <= 30) {
    pts.value.forEach((p, i) => { if (p.v > 0 || i === 0 || i === len - 1) out.push(i) })
  } else {
    pts.value.forEach((p, i) => { if (p.v >= 0.3) out.push(i) })
    if (peakIdx.value >= 0 && out.indexOf(peakIdx.value) < 0) out.push(peakIdx.value)
    if (out.length > 14) out.length = 14
  }
  return out.sort((a, b) => a - b)
})

const axis = computed(() => {
  const a = pts.value
  if (!a.length) return []
  const [t0, t1] = tspan.value
  const out = []
  for (let k = 0; k < 5; k++) {
    const tt = t0 + (t1 - t0) * k / 4
    let bi = 0, bd = Infinity
    a.forEach((p, i) => { const d = Math.abs((p.ts || 0) - tt); if (d < bd) { bd = d; bi = i } })
    if (out.some(o => o.i === bi)) continue
    out.push({ i: bi, x: pxOf(bi), t: a[bi].l, d: a[bi].d || '' })
  }
  return out
})
const allSameDay = computed(() => {
  const ds = pts.value.map(p => p.d).filter(Boolean)
  return !ds.length || new Set(ds).size === 1
})

/* ---------- 读数 ---------- */
const fmt = (v, u) => {
  const x = Math.round((v || 0) * 10) / 10
  const s = u === '%' ? Math.round(v || 0) : x
  return u === '%' ? s + '%' : s + ' ' + u
}
const nowVal = computed(() => (n.value ? pts.value[0].v : null))
const maxAt = computed(() => {
  if (!n.value) return ''
  const i = peakIdx.value >= 0 ? peakIdx.value : 0
  return pts.value[i].l
})

const stats = computed(() => {
  const k = active.value
  const u = view.value.unit
  if (k === 'rain') {
    const s = SUM.value
    return [
      { k: '现在', v: fmt(nowVal.value || 0, u) },
      { k: '24 小时累计', v: (s.p24 || 0) + ' mm', hot: (s.p24 || 0) > 0 },
      { k: '最猛 ' + ((s.maxPAt || '').slice(5) || '—'), v: (s.maxP || 0) + ' mm/h' }
    ]
  }
  if (k === 'snow') {
    const s = SUM.value
    return [
      { k: '72 小时逐时累计', v: (s.snow72 || 0) + ' cm', hot: (s.snow72 || 0) > 0 },
      { k: '单小时最大', v: (s.maxS || 0) + ' cm' },
      { k: '首场 ' + ((s.firstSnow || '').slice(5) || '—'), v: (s.firstDay || '—') }
    ]
  }
  if (k === 'pres') {
    const d = domain.value
    const delta = n.value ? (pts.value[n.value - 1].v - pts.value[0].v) : 0
    return [
      { k: '现在', v: fmt(nowVal.value, u) },
      { k: '24 小时变压', v: (delta > 0 ? '+' : '') + (Math.round(delta * 10) / 10) + ' hPa', hot: delta <= -3 },
      { k: '区间', v: Math.round(d.lo) + ' ~ ' + Math.round(d.hi) }
    ]
  }
  if (k === 'cloud') {
    const vals = pts.value.map(p => p.v)
    const lo = vals.length ? Math.min(...vals) : 0
    return [
      { k: '现在', v: fmt(nowVal.value, u) },
      { k: '24 小时最低', v: lo + '%', hot: lo < 30 },
      { k: '平均', v: Math.round(vals.reduce((a, b) => a + b, 0) / (vals.length || 1)) + '%' }
    ]
  }
  return [
    { k: '现在', v: fmt(nowVal.value, u) },
    { k: '峰值 ' + maxAt.value, v: fmt(maxVal.value, u) },
    { k: '24 小时区间', v: fmt(Math.min(...pts.value.map(p => p.v)), u) + ' ~ ' + fmt(maxVal.value, u) }
  ]
})

/* 爬山窗口：白天、无降水、雪量接近零、风不猛 —— 只在景区/山地给 */
const windows = computed(() => {
  if (!props.scenic && (props.elev || 0) < 800) return []
  const out = []
  let cur = null
  H.value.slice(0, 72).forEach(h => {
    const hr = Number((h.t || '00:00').slice(0, 2))
    const ok = h.snow <= 0.1 && h.mm < 0.15 && h.wind < 38 && hr >= 8 && hr <= 16
    if (ok) {
      if (!cur) cur = { d: h.d, from: h.t, to: h.t }
      else cur.to = h.t
    } else if (cur) { out.push(cur); cur = null }
  })
  if (cur) out.push(cur)
  return out.slice(0, 3)
})

const note = computed(() => {
  const k = active.value
  const s = SUM.value
  const dh = (props.precip && props.precip.dh) || 0
  const el = props.elev || 0
  if (k === 'rain') {
    const first = H.value.slice(0, 24).find(h => h.mm > 0)
    const m2 = MIN.value ? (MIN.value.sum2h || 0) : 0
    if (calm.value) return '未来 24 小时天气干净，湿度 ' + (H.value[0] ? H.value[0].hum : '—') + '%。'
    if (m2 < 0.05 && first) return '未来两小时没有降水，第一波在 ' + first.d + ' ' + first.t + ' 前后，约 ' + first.mm + ' mm/h。'
    return (MIN.value && MIN.value.summary) || '有降水过程，出门记得带伞。'
  }
  if (k === 'snow') {
    const base = '降雪量 = 小时降水量 × 相态系数（气温 ≤0.5℃ 按 0.9、雨雪交界 0.5，折算约 11:1）。'
    const adj = el > 0 && dh
      ? '山顶 ' + el + 'm 比模式网格高 ' + dh + 'm，气温已按 0.6℃/100m 订正 ' + (Math.round(dh * 0.6 / 10) / 10) + '℃。'
      : '数据为模式格点值，山顶实际常更冷、雪更厚。'
    return base + adj + '逐时与逐日是两个产品，量级会略有出入，看趋势即可。'
  }
  if (k === 'pres') {
    const delta = n.value ? pts.value[n.value - 1].v - pts.value[0].v : 0
    if (delta <= -4) return '气压 24 小时跌了 ' + Math.abs(Math.round(delta)) + ' hPa，是转坏天气的典型信号，山区更容易起雾起风。'
    if (delta >= 4) return '气压稳步回升，天气在转好。'
    return '气压平稳，短期内天气形势变化不大。'
  }
  if (k === 'cloud') {
    const lo = Math.min(...pts.value.map(p => p.v))
    if (props.scenic) {
      return lo < 30
        ? '有云量低于 30% 的时段，云海概率下降但能见度好，适合看远山。'
        : '云量偏高，云海和日出的成功率取决于云顶高度，出发前再看一眼景区实况。'
    }
    return '云量越高越阴沉；低于 30% 通常能看到通透的天空。'
  }
  return '来自和风天气逐小时预报' + (el ? '（海拔 ' + el + 'm 已作气温订正）' : '') + '。'
})

const empty = computed(() => !props.loading && !n.value)
/* 远景只列“有雪的日子”，所以远近要按日期算，不能按数组下标 */
const baseDay = (() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d })()
function dayAhead(ds) {
  const p = String(ds || '').split('-')
  if (p.length !== 2) return 0
  let t = new Date(baseDay.getFullYear(), Number(p[0]) - 1, Number(p[1]))
  if (t.getTime() < baseDay.getTime() - 180 * 86400000) t = new Date(baseDay.getFullYear() + 1, Number(p[0]) - 1, Number(p[1]))
  return Math.round((t.getTime() - baseDay.getTime()) / 86400000)
}
const obars = computed(() => {
  const o = OUT.value
  if (!o || !o.days || !o.days.length) return []
  const mx = Math.max.apply(null, o.days.map(d => d.cm).concat([1]))
  return o.days.map(d => {
    const ahead = dayAhead(d.date)
    return { ...d, ahead, far: ahead >= 7, h: Math.max(8, Math.round(d.cm / mx * 100)) }
  })
})
/* 7 天内是数值，8 天以后只当趋势看 */
const near7 = computed(() => {
  const o = OUT.value
  if (!o || !o.days) return 0
  return Math.round(o.days.filter(d => dayAhead(d.date) < 7).reduce((a, b) => a + b.cm, 0) * 10) / 10
})

/* ---------- 交互 ---------- */
function idxFromEvent(e) {
  const box = e.currentTarget.getBoundingClientRect()
  const cx = e.touches && e.touches.length ? e.touches[0].clientX : e.clientX
  const r = Math.max(0, Math.min(1, (cx - box.left) / box.width))
  const [t0, t1] = tspan.value
  const tt = t0 + r * (t1 - t0)
  let bi = 0, bd = Infinity
  pts.value.forEach((p, i) => { const d = Math.abs((p.ts || 0) - tt); if (d < bd) { bd = d; bi = i } })
  return bi
}
function onMove(e) { if (n.value) hover.value = idxFromEvent(e) }
function onLeave() { hover.value = -1 }
function onTouch(e) { if (!n.value) return; hover.value = idxFromEvent(e); if (hideTimer) { clearTimeout(hideTimer); hideTimer = null } }
function onTouchEnd() {
  if (hideTimer) clearTimeout(hideTimer)
  hideTimer = setTimeout(() => { hover.value = -1 }, 2600)
}

const tip = computed(() => {
  if (hover.value < 0 || !n.value) return null
  const p = pts.value[hover.value]
  const sub = []
  if (active.value === 'rain' || active.value === 'snow') {
    if (p.hv) {
      sub.push('气温 ' + p.hv.temp + '℃')
      if (p.hv.pop) sub.push('概率 ' + p.hv.pop + '%')
      if (p.acc) sub.push('累计 ' + p.acc + ' mm')
    } else if (p.mm !== undefined) {
      sub.push('5 分钟雨量 ' + p.mm + ' mm')
    }
  }
  return {
    label: (p.d ? p.d + ' ' : '') + p.l,
    val: fmt(p.v, view.value.unit),
    sub: sub.join(' · '),
    topPct: +(Math.max(0, Math.min(CH - 42, pyOf(p.v) - 44)) / CH * 100).toFixed(2),
    left: Math.max(10, Math.min(90, pxOf(hover.value)))
  }
})
</script>

<template>
  <section class="pc-box">
    <div class="shead">
      <span class="stitle">{{ view.title }}</span>
      <span class="sright">{{ view.src }}</span>
    </div>

    <div class="pc-tabs">
      <button v-for="t in tabs" :key="t.k" class="pc-tab" :class="{ on: active === t.k }"
              @click="active = t.k; userPicked = true">{{ t.label }}</button>
    </div>

    <div v-if="n" class="pc-wrap"
         @mousemove="onMove" @mouseleave="onLeave"
         @touchstart.passive="onTouch" @touchmove.passive="onTouch" @touchend="onTouchEnd">
      <svg class="pc-svg" viewBox="0 0 320 96" preserveAspectRatio="none">
        <defs>
          <linearGradient :id="'pcg-' + active" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" :stop-color="view.area" />
            <stop offset="100%" stop-color="rgba(255,255,255,0)" />
          </linearGradient>
        </defs>
        <path :d="areaPath()" :fill="'url(#pcg-' + active + ')'" />
        <path class="pc-ln" :class="{ calm: calm }" :d="linePath()"
              :stroke="view.color" :opacity="calm ? .55 : 1" />
      </svg>

      <div v-if="calm" class="pc-calm">{{ active === 'snow' ? '未来 72 小时无降雪' : '未来 24 小时无降水' }}</div>
      <div v-if="hover >= 0" class="pc-guide" :style="{ left: pxOf(hover) + '%' }"></div>
      <span v-for="i in dotList" :key="'d' + i" class="pc-dot"
            :class="{ pk: i === peakIdx, on: hover === i }"
            :style="{ left: pxOf(i) + '%', top: (pyOf(pts[i].v) / CH * 100).toFixed(2) + '%', background: view.color }"></span>

      <div v-if="tip" class="pc-tip" :style="{ left: tip.left + '%', top: tip.topPct + '%' }">
        <b>{{ tip.val }}</b><i>{{ tip.label }}</i><i v-if="tip.sub">{{ tip.sub }}</i>
      </div>
    </div>

    <div v-else-if="loading" class="pc-skel">
      <div class="pc-skel-bar"></div>
      <span>正在取降水与降雪…</span>
    </div>
    <p v-else class="pc-empty">降水数据暂不可用（上游配额或网络），其余要素仍然正常。</p>

    <div v-if="n" class="pc-ax">
      <div v-for="(a, i) in axis" :key="'a' + i" class="pc-cell" :style="{ left: a.x + '%' }">
        <b>{{ a.t }}</b>
        <em v-if="!allSameDay && a.d">{{ a.d }}</em>
      </div>
    </div>

    <div v-if="n" class="pc-stats">
      <div v-for="(s, i) in stats" :key="'s' + i" class="pc-stat">
        <span>{{ s.k }}</span>
        <b :class="{ hot: s.hot }">{{ s.v }}</b>
      </div>
    </div>

    <div v-if="active === 'rain' && popBars.length" class="pc-pop">
      <div class="pc-pop-hd">
        <span>未来 24 小时降水概率</span>
        <b v-if="popMax > 0">最高 {{ popMax }}%</b>
        <b v-else>全程无降水</b>
      </div>
      <div class="pc-pop-row" @mouseleave="popHover = -1">
        <i v-for="(b, i) in popBars" :key="'p' + i"
           :class="{ on: popHover === i, wet: b.rain > 0, mid: b.v >= 20 && b.v < 50, hi: b.v >= 50 }"
           :style="{ height: Math.max(3, b.v / 100 * 38).toFixed(0) + 'px' }"
           @mouseenter="popHover = i" @touchstart.passive="popHover = i"
           :title="b.d + ' ' + b.t + ' · 降水概率 ' + b.v + '%' + (b.rain > 0 ? ' · 雨量 ' + b.rain + 'mm' : '')"></i>
      </div>
      <div class="pc-pop-ax">
        <span v-for="i in popTicks" :key="'pt' + i" :style="{ left: (popBars.length > 1 ? i / (popBars.length - 1) * 100 : 0) + '%' }">{{ popBars[i].t }}</span>
      </div>
      <div v-if="popHover >= 0" class="pc-pop-tip">
        {{ popBars[popHover].d }} {{ popBars[popHover].t }} · {{ popBars[popHover].v }}<span v-if="popBars[popHover].rain > 0"> · {{ popBars[popHover].rain }}mm</span>
      </div>
    </div>

    <div v-if="active === 'snow' && windows.length" class="pc-win">
      <span class="pc-win-lb">上山窗口</span>
      <span v-for="(w, i) in windows" :key="'w' + i" class="pc-win-i">{{ w.d }} {{ w.from }}–{{ w.to }}</span>
    </div>

    <p v-if="n && note" class="pc-note">{{ note }}</p>

    <div v-if="active === 'snow' && obars.length" class="pc-out">
      <div class="pc-out-head">
        <span>本月雪况 · 逐日估算（一周后仅看趋势）</span>
        <b>近 7 天约 {{ near7 }} cm</b>
      </div>
      <div class="pc-out-row">
        <div v-for="d in obars" :key="d.date" class="pc-obar" :class="{ far: d.far }"
             :title="d.tmin + '~' + d.tmax + '℃ · 降水 ' + d.p + 'mm'">
          <i :style="{ height: d.h + '%' }"></i>
          <em>{{ d.cm }}</em>
          <span>{{ d.date }}</span>
        </div>
      </div>
    </div>
  </section>
</template>