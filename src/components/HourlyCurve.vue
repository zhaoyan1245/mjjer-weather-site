<script setup>
import { ref, computed } from 'vue'
import AdviceCard from './AdviceCard.vue'

const props = defineProps({
  hours: { type: Array, default: () => [] },
  loading: { type: Boolean, default: false },
  summary: { type: String, default: '' },
  confidence: { type: Number, default: null },
  adjusted: { type: Number, default: 0 }
})

const CH = 104, PADT = 12, PADB = 22
const active = ref(-1)
let touchTimer = null

const n = computed(() => props.hours.length)

/* 接口异常时不要把 JSON 结构画到页面上 */
const saneSummary = computed(() => {
  const t = (props.summary || '').trim()
  if (!t) return ''
  if (t.charAt(0) === '{' || t.charAt(0) === '[' || t.indexOf('"adjust"') >= 0 || t.indexOf('"summary"') >= 0) return ''
  if (/跳变|校准|调整|修正|基准|三源|融合|模型|置信|权重|偏差|数据源/.test(t)) return ''
  if ((t.match(/\d{1,2}\s*[时点]/g) || []).length >= 3) return ''
  return t
})

const domain = computed(() => {
  const vals = props.hours.map(h => h.t).filter(v => v !== null && v !== undefined)
  if (!vals.length) return { lo: 0, hi: 1 }
  const mx = Math.max(...vals), mn = Math.min(...vals)
  const mid = (mx + mn) / 2
  const half = Math.max((mx - mn) / 2 + 1.2, 3.5)
  return { lo: mid - half, hi: mid + half }
})

function pyOf(v) {
  if (v === null || v === undefined) return -99
  const d = domain.value
  const r = (v - d.lo) / ((d.hi - d.lo) || 1)
  return +(PADT + (1 - r) * (CH - PADT - PADB)).toFixed(1)
}

function pxOf(i) {
  const len = n.value
  return len <= 1 ? 0 : +((i / (len - 1)) * 100).toFixed(2)
}

function curvePath() {
  const a = props.hours, len = a.length
  if (!len) return ''
  const pts = []
  a.forEach((h, i) => {
    if (h.t === null || h.t === undefined) return
    pts.push([i / (len - 1) * 320, pyOf(h.t)])
  })
  if (!pts.length) return ''
  let d = 'M' + pts[0][0].toFixed(1) + ' ' + pts[0][1]
  for (let k = 1; k < pts.length; k++) {
    const xc = (pts[k - 1][0] + pts[k][0]) / 2
    const yc = (pts[k - 1][1] + pts[k][1]) / 2
    d += ' Q' + pts[k - 1][0].toFixed(1) + ' ' + pts[k - 1][1] + ' ' + xc.toFixed(1) + ' ' + yc.toFixed(1)
  }
  const last = pts[pts.length - 1]
  return d + ' L' + last[0].toFixed(1) + ' ' + last[1]
}

function areaPath() {
  const line = curvePath()
  return line ? line + ' L320 ' + CH + ' L0 ' + CH + ' Z' : ''
}

function hTicks() {
  const len = n.value
  if (!len) return []
  const step = Math.max(1, Math.round(len / 6))
  const out = []
  for (let i = 0; i < len; i += step) out.push(i)
  if (out[out.length - 1] !== len - 1) out.push(len - 1)
  return out
}

/* 浮层始终夹在图表矩形内，避免压到标题或坐标轴 */
const TIP_H = 46
const tipTop = computed(() => {
  if (active.value < 0) return 0
  const y = pyOf(props.hours[active.value].t) - TIP_H - 10
  return Math.round(Math.max(0, Math.min(CH - TIP_H, y)))
})
const tipLeft = () => Math.min(88, Math.max(12, pxOf(active.value)))
const fmtT = v => (v === null || v === undefined ? '—' : (Math.round(v * 10) / 10) + '°')

function idxFromEvent(e) {
  const box = e.currentTarget.getBoundingClientRect()
  const clientX = e.touches && e.touches.length ? e.touches[0].clientX : e.clientX
  const r = Math.max(0, Math.min(1, (clientX - box.left) / box.width))
  return Math.max(0, Math.min(n.value - 1, Math.round(r * (n.value - 1))))
}

function onMove(e) { if (n.value) active.value = idxFromEvent(e) }
function onLeave() { active.value = -1 }

function onTouch(e) {
  if (!n.value) return
  active.value = idxFromEvent(e)
  if (touchTimer) { clearTimeout(touchTimer); touchTimer = null }
}

function onTouchEnd() {
  if (touchTimer) clearTimeout(touchTimer)
  touchTimer = setTimeout(() => { active.value = -1 }, 2500)
}
</script>

<template>
  <section class="hbox">
    <div class="shead">
      <span class="stitle">未来 24 小时 · AI 融合</span>
      <span v-if="confidence !== null" class="sright">置信度 {{ confidence }}%</span>
    </div>

    <div v-if="hours.length" class="cwrap"
         @mousemove="onMove" @mouseleave="onLeave"
         @touchstart.passive="onTouch" @touchmove.passive="onTouch" @touchend="onTouchEnd">
      <svg class="hsvg" viewBox="0 0 320 104" preserveAspectRatio="none">
        <defs>
          <linearGradient id="hg" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="rgba(255,255,255,.28)" />
            <stop offset="100%" stop-color="rgba(255,255,255,0)" />
          </linearGradient>
        </defs>
        <path :d="areaPath()" fill="url(#hg)" />
        <path class="ln qw" :d="curvePath()" stroke="#ffffff" />
      </svg>

      <div v-if="active >= 0" class="guide" :style="{ left: pxOf(active) + '%' }"></div>

      <span v-for="(h, i) in hours" :key="i" class="hpt q"
            :class="{ on: active === i, adj: h.adj }"
            :style="{ left: pxOf(i) + '%', top: pyOf(h.t) + 'px' }"></span>

      <div v-if="active >= 0" class="tip show"
           :style="{ left: tipLeft() + '%', top: tipTop + 'px' }">
        <div class="tt">{{ hours[active].date }} {{ hours[active].time }} · {{ fmtT(hours[active].t) }}</div>
        <div class="tr sm">降水 {{ hours[active].pop }}%<span v-if="hours[active].adj">
            · AI 校准 {{ hours[active].adj > 0 ? '+' : '' }}{{ hours[active].adj }}°</span>
        </div>
      </div>
    </div>

    <div v-if="hours.length" class="haxis">
      <div v-for="i in hTicks()" :key="i" class="hcell">
        <b>{{ fmtT(hours[i].t) }}</b>
        <em>{{ hours[i].time }}</em>
      </div>
    </div>

    <div v-if="hours.length" class="legend">
      <span><i></i>AI 融合气温</span>
      <span v-if="adjusted > 0" style="margin-left:auto">已校准 {{ adjusted }} 小时</span>
      <span v-else style="margin-left:auto">三源一致，无需校准</span>
    </div>

    <AdviceCard v-if="saneSummary" variant="cmp" :text="saneSummary" />
    <div v-if="!hours.length && loading" class="cskel">
      <div class="cskel-shade"></div>
      <svg class="cskel-svg" viewBox="0 0 300 104" preserveAspectRatio="none" aria-hidden="true">
        <path class="cskel-line" d="M0,72 C30,66 54,52 78,54 C104,56 124,44 150,46
                 C176,48 196,38 220,40 C246,42 274,34 300,36" />
      </svg>
      <div class="cskel-dots">
        <span v-for="i in 9" :key="'c' + i" :style="{ animationDelay: (i * 0.12) + 's' }"></span>
      </div>
      <p class="cskel-txt">正在融合 和风 · 华风 · Open-Meteo<span class="cskel-dot"></span></p>
    </div>
    <p v-else-if="!hours.length" class="gnote">暂无逐小时数据</p>
  </section>
</template>

<style scoped>
.hpt.adj { box-shadow: 0 0 0 2px rgba(255, 207, 107, .85) }
</style>