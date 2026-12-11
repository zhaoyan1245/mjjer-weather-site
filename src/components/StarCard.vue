<script setup>
import { ref, watch, computed, onUnmounted } from 'vue'
import { getHydro } from '../lib/api.js'

/* 今晚观星指数：云量（Open-Meteo 逐小时）+ 月光干扰（本地算月相）+ 海拔加成。
   纯算法，不调 AI、不额外花额度；数据拿不到就整块不显示，绝不留一个空壳。 */

const props = defineProps({
  loc: { type: Object, default: null },
  now: { type: Object, default: null }   // 实况兜底：hydro 拿不到时用当前云量粗估
})

const hours = ref(null)
const failed = ref(false)
let seq = 0

const SYN = 29.530588853
const BASE = Date.UTC(2000, 0, 6, 18, 14)   // 2000-01-06 18:14 UTC 新月

const p2 = (n) => String(n).padStart(2, '0')

/* 今晚的观测窗口：20:00 → 次日 04:00；凌晨 0–4 点还在这个窗口里，从当前整点算起 */
function windowHours(now = new Date()) {
  const h = now.getHours()
  const start = new Date(now)
  start.setMinutes(0, 0, 0)
  if (h >= 4 && h < 20) start.setHours(20)          // 白天/傍晚：等今晚 20:00
  const end = new Date(start)
  if (start.getHours() >= 20) end.setDate(end.getDate() + 1)
  end.setHours(4)
  const out = []
  for (let t = start.getTime(); t <= end.getTime(); t += 3600000) {
    const d = new Date(t)
    out.push({ d: p2(d.getMonth() + 1) + '-' + p2(d.getDate()), t: p2(d.getHours()) + ':00' })
  }
  return out
}

function moonIllum(ts) {
  const days = (ts - BASE) / 86400000
  const ph = (((days % SYN) + SYN) % SYN) / SYN
  const illum = Math.round((1 - Math.cos(2 * Math.PI * ph)) / 2 * 100)
  const name = ph < 0.03 || ph > 0.97 ? '新月'
    : ph < 0.22 ? '蛾眉月'
    : ph < 0.28 ? '上弦月'
    : ph < 0.47 ? '盈凸月'
    : ph < 0.53 ? '满月'
    : ph < 0.72 ? '亏凸月'
    : ph < 0.78 ? '下弦月' : '残月'
  return { illum, name, ph }
}

async function load() {
  if (!props.loc || props.loc.lat == null) return
  const my = ++seq
  try {
    const j = await getHydro(props.loc)
    if (my !== seq) return
    hours.value = (j && j.code === '200' && Array.isArray(j.hours)) ? j.hours : null
    failed.value = !hours.value
  } catch (e) {
    if (my === seq) { hours.value = null; failed.value = true }
  }
}

watch(() => props.loc && (props.loc.lat + ',' + props.loc.lon), (v, o) => { if (v) load() }, { immediate: true })
/* 实况云量后到：期间若 hydro 没成功，靠 now 的变化把卡补出来 */
watch(() => (props.now && props.now.cloud) != null, (v) => { if (v && !hours.value) { /* 触发重算 */ } })
onUnmounted(() => { seq++ })

const calc = computed(() => {
  const win = windowHours()
  const map = {}
  const list = hours.value || []
  for (const h of list) map[h.d + ' ' + h.t] = h

  const picked = []
  for (const w of win) {
    const h = map[w.d + ' ' + w.t]
    if (h && h.cloud != null) picked.push(h)
  }

  /* hydro 挂了（Open-Meteo 日额度耗尽那天就是）就用实况云量粗估，并在下面标明「按实况估算」，
     宁可给个有注脚的数，也不要让整张卡凭空消失 */
  let rough = false
  if (picked.length < 3) {
    const c = props.now && props.now.cloud
    if (c === null || c === undefined) return null
    picked.push({ cloud: Number(c), p: 0 })
    rough = true
  }

  const avgCloud = picked.reduce((a, b) => a + b.cloud, 0) / picked.length
  const rainP = picked.reduce((a, b) => a + (b.p || 0), 0)
  const moon = moonIllum(Date.now())

  const cloudScore = Math.max(0, 100 - avgCloud)
  const moonScore = 100 - moon.illum * 0.55
  const elev = Number(props.loc && props.loc.elev) || 0
  const elevBonus = Math.min(8, elev / 220)

  let score = cloudScore * 0.7 + moonScore * 0.3 + elevBonus
  if (rainP > 0.5) score -= 15
  score = Math.max(0, Math.min(100, Math.round(score)))

  const grade = score >= 85 ? ['极佳', 'st-1', '云少天清，抬头就是银河']
    : score >= 70 ? ['不错', 'st-2', '值得出门，带件厚外套']
    : score >= 50 ? ['一般', 'st-3', '云有点多，碰运气']
    : ['不推荐', 'st-4', '云层厚，看不见星星']

  return {
    score, grade, cloud: Math.round(avgCloud), moon,
    hours: picked.length, rough,
    rain: Math.round(rainP * 10) / 10,
  }
})
</script>

<template>
  <div v-if="calc" class="starcard" :class="calc.grade[1]">
    <div class="sc-top">
      <span class="sc-k">今晚观星</span>
      <span class="sc-grade">{{ calc.grade[0] }}</span>
    </div>
    <div class="sc-body">
      <div class="sc-score">{{ calc.score }}<em>分</em></div>
      <div class="sc-bars">
        <div class="sc-row">
          <span class="sc-lb">云量</span>
          <i class="sc-track"><b :style="{ width: Math.min(100, calc.cloud) + '%' }"></b></i>
          <span class="sc-v">{{ calc.cloud }}%</span>
        </div>
        <div class="sc-row">
          <span class="sc-lb">月光</span>
          <i class="sc-track"><b class="moon" :style="{ width: calc.moon.illum + '%' }"></b></i>
          <span class="sc-v">{{ calc.moon.name }}</span>
        </div>
      </div>
    </div>
    <p class="sc-tip">{{ calc.grade[2] }}<span v-if="calc.rough" class="sc-rough">（按当前实况云量估算）</span></p>
  </div>
</template>