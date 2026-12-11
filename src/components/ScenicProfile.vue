<template>
  <div class="prof">
    <div class="prof-hd">
      <span class="prof-t">山上山下温度</span>
      <span class="prof-s">{{ prof.anchored ? '山脚 → 山顶 · 按实测锚点插值' : '山脚 → 山顶 · 每 100 m 降 ' + prof.lapse + '℃' }}</span>
      <span v-if="frozen" class="prof-fz">全线冰点以下</span>
    </div>

    <svg class="prof-svg" :viewBox="`0 0 ${W} ${H}`" preserveAspectRatio="xMidYMid meet">
      <defs>
        <linearGradient :id="gid" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="rgba(143,211,255,.42)" />
          <stop offset="70%" stop-color="rgba(143,211,255,.10)" />
          <stop offset="100%" stop-color="rgba(143,211,255,0)" />
        </linearGradient>
        <linearGradient :id="gidRidge" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stop-color="#7fc7f2" />
          <stop offset="100%" stop-color="#d8f1ff" />
        </linearGradient>
      </defs>

      <!-- 0℃ 线（按海拔定位） -->
      <g v-if="zeroY !== null">
        <line :x1="PAD" :x2="W - PAD" :y1="zeroY" :y2="zeroY" class="prof-zero" />
        <text :x="W - PAD" :y="zeroY - 5" class="prof-zero-t" text-anchor="end">0℃ · {{ prof.zero }} m</text>
      </g>

      <!-- 山体：填充 + 山脊 -->
      <path :d="areaPath" :fill="`url(#${gid})`" />
      <path :d="linePath" :stroke="`url(#${gidRidge})`" class="prof-line" />

      <!-- 采样点 -->
      <g v-for="p in points" :key="p.name + p.elev" class="prof-pt" @click="$emit('pick', p)">
        <line :x1="p.x" :x2="p.x" :y1="p.y" :y2="p.labelY + (p.below ? -13 : 9)" class="prof-stem" />
        <circle :cx="p.x" :cy="p.y" :r="p.active ? 5 : 3.4" :class="['dot', { on: p.active }]" />
        <text :x="p.x" :y="p.labelY" :text-anchor="p.anchor" :class="['lbl', { on: p.active }]">{{ p.name }}</text>
        <text :x="p.x" :y="p.tempY" :text-anchor="p.anchor" :class="['val', { on: p.active }]">{{ p.temp }}°</text>
      </g>
    </svg>

    <div class="prof-ft">
      <span>{{ first.name }} {{ first.elev }}m {{ first.temp }}°</span>
      <span class="prof-gap">{{ drop }} m 落差 · {{ diff }}℃</span>
      <span>{{ last.name }} {{ last.elev }}m {{ last.temp }}°</span>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue'

const props = defineProps({
  prof: { type: Object, required: true },
  curElev: { type: Number, default: 0 }
})
defineEmits(['pick'])

const W = 680
const H = 216
const PAD = 42
const TOP = 46
const BOT = 30

const gid = 'pg' + Math.random().toString(36).slice(2, 8)
const gidRidge = 'pr' + Math.random().toString(36).slice(2, 8)

const list = computed(() => props.prof.points || [])
const first = computed(() => list.value[0] || { name: '--', elev: 0, temp: '--' })
const last = computed(() => list.value[list.value.length - 1] || first.value)

const diff = computed(() => {
  const a = Number(first.value.temp)
  const b = Number(last.value.temp)
  if (!isFinite(a) || !isFinite(b)) return '--'
  return (Math.round((b - a) * 10) / 10).toFixed(1)
})

const drop = computed(() => Math.round(Number(last.value.elev) - Number(first.value.elev)))

const frozen = computed(() => (props.prof.points || []).every((p) => Number(p.temp) < 0))

/* 纵向按海拔铺开：越高越靠上，视觉上就是一座山的脊线 */
const scale = computed(() => {
  const ps = list.value
  let minE = Math.min(...ps.map((p) => Number(p.elev)))
  let maxE = Math.max(...ps.map((p) => Number(p.elev)))
  if (maxE - minE < 200) { minE -= 100; maxE += 100 }
  const span = Math.max(1, maxE - minE)
  return { minE: minE - span * 0.1, maxE: maxE + span * 0.06 }
})

function yOfElev(e) {
  const s = scale.value
  const t = (Number(e) - s.minE) / (s.maxE - s.minE)
  return TOP + (1 - t) * (H - TOP - BOT)
}

const points = computed(() => {
  const ps = list.value
  const n = ps.length
  return ps.map((p, i) => {
    const x = n <= 1 ? W / 2 : PAD + (i / (n - 1)) * (W - PAD * 2)
    const y = yOfElev(p.elev)
    /* 靠近顶部时标签改到点下方，避免出画 */
    const below = y < TOP + 44
    let anchor = 'middle'
    if (x < PAD + 16) anchor = 'start'
    else if (x > W - PAD - 16) anchor = 'end'
    return Object.assign({}, p, {
      x,
      y,
      below,
      anchor,
      labelY: below ? y + 22 : y - 22,
      tempY: below ? y + 36 : y - 8,
      active: props.curElev > 0 && Math.abs(Number(p.elev) - props.curElev) < 15
    })
  })
})

const linePath = computed(() => points.value.map((p, i) => (i ? 'L' : 'M') + p.x.toFixed(1) + ' ' + p.y.toFixed(1)).join(' '))

const areaPath = computed(() => {
  const ps = points.value
  if (!ps.length) return ''
  const bottom = H - BOT + 6
  return linePath.value + ` L${ps[ps.length - 1].x.toFixed(1)} ${bottom} L${ps[0].x.toFixed(1)} ${bottom} Z`
})

const zeroY = computed(() => {
  const z = Number(props.prof.zero)
  if (!z) return null
  const s = scale.value
  if (z < s.minE || z > s.maxE) return null
  return yOfElev(z)
})
</script>

<style scoped>
.prof {
  margin: 10px 0 2px;
  padding: 12px 12px 6px;
  border-radius: 16px;
  background: rgba(255, 255, 255, .06);
  border: 1px solid rgba(255, 255, 255, .1);
}
.prof-hd {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 0 4px 2px;
}
.prof-t { font-size: 13px; font-weight: 600; color: rgba(255, 255, 255, .9); }
.prof-s { font-size: 11px; color: rgba(255, 255, 255, .45); }
.prof-fz {
  margin-left: auto;
  font-size: 10.5px;
  padding: 1px 7px;
  border-radius: 999px;
  color: #9ad6ff;
  background: rgba(154, 214, 255, .12);
}
.prof-svg { display: block; width: 100%; height: auto; }
.prof-line {
  fill: none;
  stroke-width: 2.2;
  stroke-linejoin: round;
  stroke-linecap: round;
}
.prof-stem { stroke: rgba(255, 255, 255, .22); stroke-width: 1; }
.prof-zero {
  stroke: rgba(255, 255, 255, .3);
  stroke-width: 1;
  stroke-dasharray: 4 4;
}
.prof-zero-t { font-size: 9.5px; fill: rgba(255, 255, 255, .42); }
.prof-pt { cursor: pointer; }
.dot { fill: #0f2740; stroke: #9ad6ff; stroke-width: 2; transition: r .15s; }
.dot.on { fill: #ffd166; stroke: #ffd166; }
.prof-pt:hover .dot { stroke: #fff; }
.lbl { font-size: 10.5px; fill: rgba(255, 255, 255, .7); }
.lbl.on { fill: #ffd166; }
.val { font-size: 10.5px; fill: rgba(255, 255, 255, .95); font-weight: 600; }
.val.on { fill: #ffd166; }
.prof-ft {
  display: flex;
  justify-content: space-between;
  gap: 6px;
  padding: 0 4px 4px;
  font-size: 11px;
  color: rgba(255, 255, 255, .5);
}
.prof-gap { color: rgba(255, 255, 255, .38); }
</style>