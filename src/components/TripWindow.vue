<template>
  <div v-if="show" class="tw">
    <div class="tw-hd">
      <span class="tw-t">未来 10 天</span>
      <span v-if="climateTag && terrain === 'mountain'" class="tw-clim"
            :title="'气候带：' + climateTag + '，云海权重按此调整'">{{ climateTag }}</span>
      <span v-if="terrain !== 'mountain'" class="tw-clim tw-terr" :title="'地形分型：' + terrainLabel">{{ terrainLabel }}</span>
      <span class="tw-s">{{ subText }}</span>
    </div>

    <div v-if="loading && !data" class="tw-sk">
      <i v-for="n in 3" :key="n"></i>
    </div>

    <template v-else-if="data && data.days">
      <div class="tw-picks">
        <button v-for="d in pickDays" :key="d.date" type="button"
                class="tw-pick" :class="['lv' + lvOf(d.score), { on: cur === d.date }]"
                @click="cur = cur === d.date ? '' : d.date">
          <span class="tw-w">{{ d.md }} {{ d.week }}</span>
          <b class="tw-sc">{{ d.score }}<i>分</i></b>
          <span class="tw-lv">{{ d.level }}</span>
        </button>
      </div>

      <p v-if="best" class="tw-why">{{ best.reason }}</p>

      <!-- 12—3 月：这十天里哪场降水会落成雪 -->
      <p v-if="isWinterMode && hasSnow" class="tw-snow" :class="{ none: snowDay && snowDay.none }">
        <span class="tw-snow-ic" aria-hidden="true">❄</span>
        <span>{{ snowText }}</span>
      </p>

      <!-- 其余月份：换成哪天最晴、云海条件怎么样 -->
      <p v-if="!hasSnow || !isWinterMode" class="tw-sun" :class="{ none: sunnyDay && sunnyDay.none }">
        <span class="tw-sun-ic" aria-hidden="true">☀</span>
        <span>{{ sunnyText }}</span>
      </p>

      <div class="tw-strip">
        <div v-for="d in data.days" :key="d.date" class="tw-cell"
             :class="['lv' + lvOf(d.score), { on: cur === d.date }]"
             :title="d.md + ' ' + d.week + ' · ' + d.score + ' 分 · ' + d.level"
             @click="cur = cur === d.date ? '' : d.date">
          <span class="tw-cw">{{ d.week.replace('周', '') }}</span>
          <i class="tw-bar" :style="{ height: Math.max(6, d.score * 0.34) + 'px' }"></i>
          <span class="tw-ct">{{ d.hi != null ? Math.round(d.hi) + '°' : '--' }}<i
            v-if="d.snow >= 40 || d.snowCm >= 0.5" class="tw-sf" aria-label="有降雪可能">❄</i></span>
        </div>
      </div>

      <div v-if="curDay" class="tw-detail">
        <div class="tw-dd">
          <b>{{ curDay.md }} {{ curDay.week }}</b>
          <span class="tw-dl">{{ curDay.score }} 分 · {{ curDay.level }}</span>
        </div>
        <ul class="tw-kv">
          <li><span>{{ words.temp }}</span><b>{{ curDay.lo }} ~ {{ curDay.hi }}℃</b></li>
          <li><span>体感（含风）</span><b>{{ curDay.feels }}℃</b></li>
          <li><span>降水概率</span><b>{{ curDay.pop }}% / {{ curDay.prec }}mm</b></li>
          <li v-if="curDay.snow != null"><span>降雪概率</span><b>{{ curDay.snow }}%<i
            v-if="curDay.snowCm" class="tw-cm"> / 约 {{ curDay.snowCm }}cm</i></b></li>
          <li v-if="curDay.rime != null"><span>雾凇条件</span><b>{{ curDay.rime }}%</b></li>
          <li v-if="curDay.fog != null"><span>起雾概率</span><b>{{ curDay.fog }}%</b></li>
          <li><span>最大风速</span><b>{{ curDay.wind }} km/h</b></li>
          <li><span>晴天概率</span><b>{{ curDay.sunny != null ? pctLow(curDay.sunny) : '—' }}</b></li>
          <li v-if="curDay.cloudsea != null"><span>云海条件</span><b>{{ curDay.cloudsea }}%</b></li>
          <li v-if="curDay.sun != null"><span>日出可见</span><b>{{ curDay.sun }}%</b></li>
        </ul>
        <p class="tw-reason">{{ curDay.reason }}</p>
        <p class="tw-gear">建议带：{{ gearOf(curDay) }}</p>
        <p v-if="curDay.spread != null && curDay.spread >= 2" class="tw-warn">
          两家模式对当天最高温差 {{ curDay.spread }}℃，这一天的不确定性偏大，临行前一天再看一眼。
        </p>
      </div>

      <p class="tw-note">{{ data.note }}</p>
    </template>

    <p v-else-if="err" class="tw-err">{{ err }}</p>
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted } from 'vue'

const props = defineProps({
  loc: { type: Object, default: null },
})

const data = ref(null)
const loading = ref(false)
const err = ref('')
const cur = ref('')
let seq = 0

const show = computed(() => !!(props.loc && props.loc.scenic))

async function load() {
  const l = props.loc
  if (!l || !l.scenic) return
  const name = l.scenicName || l.name || ''
  const q = new URLSearchParams({ trip: '1' })
  if (name) q.set('name', name)
  if (l.lat != null && l.lon != null) { q.set('lat', l.lat); q.set('lon', l.lon) }
  if (l.elev) q.set('elev', l.elev)
  const me = ++seq
  loading.value = true
  err.value = ''
  try {
    const r = await fetch('/api?' + q.toString())
    const j = await r.json()
    if (me !== seq) return
    if (j && String(j.code) === '200') {
      data.value = j
      cur.value = j.best || ''
    } else {
      data.value = null
      err.value = (j && j.msg) || '窗口数据暂时取不到'
    }
  } catch (e) {
    if (me === seq) { data.value = null; err.value = '网络不太顺，窗口没算出来' }
  } finally {
    if (me === seq) loading.value = false
  }
}

onMounted(load)
/* 换景区 / 换山峰：重新算一遍。同一个景区内切山峰用同一份日级数据，不必重复请求 */
let lastKey = ''
watch(() => props.loc, (l) => {
  const k = l ? (l.scenicName || l.name || '') + '@' + (l.elev || 0) : ''
  if (!l || !l.scenic) return
  if (k === lastKey) return
  lastKey = k
  load()
}, { deep: true })

const pickDays = computed(() => {
  const d = data.value
  if (!d || !d.days) return []
  const m = {}
  for (const x of d.days) m[x.date] = x
  return (d.picks || []).map((k) => m[k]).filter(Boolean)
})

/* 冬季窗口（12 月—次年 3 月）：看雪景、雾凇的人多在这几个月 */
const isWinterMode = computed(() => {
  const d = data.value
  return !!(d && d.days && d.days.some((x) => x.winter))
})

/* 这一类是否算降雪（平原景区不算，那天条改成晴天条） */
const hasSnow = computed(() => {
  const d = data.value
  return !!(d && d.days && d.days.some((x) => x.snow != null))
})

const climateTag = computed(() => (data.value && data.value.scenic && data.value.scenic.climate) || '')

/* 地形分型由后端给：mountain / hill / plain。平原景区不该说「上山」 */
const terrain = computed(() => (data.value && data.value.scenic && data.value.scenic.terrain) || 'mountain')
const terrainLabel = computed(() => (data.value && data.value.scenic && data.value.scenic.terrainLabel) || '')
const words = computed(() => (data.value && data.value.scenic && data.value.scenic.words) || {
  day: '哪天上山最值', temp: '山顶气温', hint: '综合打分',
})

const subText = computed(() => {
  const head = words.value.day
  if (isWinterMode.value) return head + ' —— ' + (words.value.hint || '综合打分')
  return head + ' —— ' + (words.value.hint || '综合打分')
})

/* 十天里最像样的一场雪：概率为主、降雪量加权，避免「概率高但只飘两片」夺冠 */
const snowDay = computed(() => {
  const d = data.value
  if (!d || !d.days) return null
  let best = null
  for (const x of d.days) {
    if (!x.winter || x.snow == null) continue
    const w = (x.snow || 0) + (x.snowCm || 0) * 12
    if (!best || w > best.w) best = { d: x, w }
  }
  if (!best) return null
  const s2 = best.d
  if ((s2.snow || 0) < 40 && !((s2.snowCm || 0) >= 0.5)) return { none: true }
  return s2
})

const snowText = computed(() => {
  const s2 = snowDay.value
  if (!s2) return ''
  if (s2.none) return '这十天里没有明显的降雪过程，想看雪可能得再等一轮'
  const bits = [`${s2.md} ${s2.week} 降雪概率 ${s2.snow}%`]
  if (s2.snowCm) bits.push(`预计 ${s2.snowCm}cm`)
  if (s2.rime != null && s2.rime >= 40) bits.push(`雾凇条件 ${s2.rime}%`)
  bits.push(terrain.value === 'mountain' ? '山顶有望挂雪' : (terrain.value === 'hill' ? '高处有望积雪' : '地面有望积雪'))
  return bits.join('，')
})

/* 非冬季那条：这十天里最晴的一天。云海顺手带出来，因为它也是「想看景」的核心诉求 */
const sunnyDay = computed(() => {
  const d = data.value
  if (!d || !d.days) return null
  let bestOne = null
  for (const x of d.days) {
    if (x.sunny == null) continue
    if (!bestOne || x.sunny > bestOne.sunny) bestOne = x
  }
  if (!bestOne) return null
  if (bestOne.sunny < 60) return { none: true }
  return bestOne
})

const sunnyText = computed(() => {
  const s1 = sunnyDay.value
  if (!s1) return ''
  if (s1.none) return '这十天云量整体偏多，没有像样的晴天窗口，想看远景得碰运气'
  const bits = [`${s1.md} ${s1.week} 晴天概率 ${pctLow(s1.sunny)}`]
  if (s1.cloudsea != null && s1.cloudsea >= 55) bits.push(`云海条件 ${s1.cloudsea}%`)
  if (s1.sun != null && s1.sun >= 70) bits.push('日出概率也高')
  return bits.join('，')
})

const best = computed(() => {
  const d = data.value
  if (!d || !d.best) return null
  return (d.days || []).find((x) => x.date === d.best) || null
})

const curDay = computed(() => {
  const d = data.value
  if (!d || !cur.value) return null
  return (d.days || []).find((x) => x.date === cur.value) || null
})

/* 晴天概率的下限是 5%，直接写「5%」看着像坏了，标成「≤5%」更诚实 */
function pctLow(v) {
  return Number(v) <= 5 ? '≤5%' : v + '%'
}

function lvOf(s) {
  if (s >= 70) return 1
  if (s >= 58) return 2
  if (s >= 45) return 3
  return 4
}

/* 装备建议只用温度/风/降水三条规则，不调模型，省额度也更快 */
/* 装备按地形分：平原推冰爪和头灯是瞎讲究，山上不推雨伞是保命 */
function gearOf(d) {
  const g = []
  const hill = terrain.value !== 'plain'
  if (d.lo <= -5) g.push('羽绒服、抓绒')
  else if (d.lo <= 2) g.push('厚外套、保暖内层')
  else if (d.lo <= 8) g.push(hill ? '冲锋衣加绒' : '夹克加一层')
  else g.push('薄外套')
  if (d.wind >= 25) g.push('防风帽、手套')
  if (d.prec >= 1 || d.pop >= 50) g.push(hill ? '雨衣（山上别用伞）' : '伞或雨衣')
  if (d.lo <= -2) g.push(hill ? '防滑鞋、冰爪看情况' : '防滑鞋')
  if (d.sun != null && d.sun >= 70) g.push('头灯看日出')
  return g.join(' · ')
}
</script>

<style scoped>
.tw {
  margin: 14px 0 2px;
  padding: 14px 15px 12px;
  border-radius: 18px;
  background: rgba(255, 255, 255, .055);
  border: 1px solid rgba(255, 255, 255, .1);
}
.tw-hd { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; margin-bottom: 11px; }
.tw-t { font-size: 14px; font-weight: 650; color: rgba(255, 255, 255, .92); }
.tw-s { font-size: 11px; color: rgba(255, 255, 255, .42); }
.tw-clim {
  font-size: 10px;
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid rgba(154, 214, 255, .28);
  color: #9ad6ff;
  background: rgba(154, 214, 255, .1);
  white-space: nowrap;
}

.tw-sk { display: flex; gap: 8px; }
.tw-sk i { flex: 1; height: 56px; border-radius: 12px; background: rgba(255, 255, 255, .07);
  animation: twp 1.1s ease-in-out infinite; }
.tw-sk i:nth-child(2) { animation-delay: .15s; }
.tw-sk i:nth-child(3) { animation-delay: .3s; }
@keyframes twp { 0%, 100% { opacity: .45 } 50% { opacity: .9 } }

.tw-picks { display: flex; gap: 8px; }
.tw-pick {
  flex: 1; min-width: 0; padding: 9px 8px 8px; border-radius: 13px; cursor: pointer; font: inherit;
  display: flex; flex-direction: column; align-items: flex-start; gap: 3px;
  border: 1px solid rgba(255, 255, 255, .13); background: rgba(255, 255, 255, .05);
  color: rgba(255, 255, 255, .86); transition: background .18s, border-color .18s;
}
.tw-pick.on { border-color: rgba(255, 209, 102, .6); background: rgba(255, 209, 102, .12); }
.tw-w { font-size: 11.5px; color: rgba(255, 255, 255, .58); white-space: nowrap; }
.tw-sc { font-size: 20px; font-weight: 700; letter-spacing: -.02em; line-height: 1.05; }
.tw-sc i { font-size: 10px; font-weight: 500; font-style: normal; margin-left: 2px; color: rgba(255, 255, 255, .45); }
.tw-lv { font-size: 10.5px; padding: 1px 7px; border-radius: 999px; background: rgba(255, 255, 255, .1); }
.tw-pick.lv1 .tw-sc { color: #6ee7a8; }
.tw-pick.lv2 .tw-sc { color: #a8d8ff; }
.tw-pick.lv3 .tw-sc { color: #ffd166; }
.tw-pick.lv4 .tw-sc { color: #ff9b8a; }

.tw-why { font-size: 12.5px; line-height: 1.75; color: rgba(255, 255, 255, .6); margin: 10px 0 10px; }

.tw-strip { display: flex; gap: 4px; align-items: flex-end; padding: 6px 0 2px; }
.tw-cell { flex: 1; display: flex; flex-direction: column; align-items: center; gap: 3px; cursor: pointer;
  padding: 3px 0 2px; border-radius: 9px; transition: background .18s; }
.tw-cell.on { background: rgba(255, 255, 255, .09); }
.tw-cw { font-size: 9.5px; color: rgba(255, 255, 255, .38); }
.tw-bar { display: block; width: 100%; max-width: 14px; border-radius: 4px; background: rgba(255, 255, 255, .18); }
.tw-cell.lv1 .tw-bar { background: linear-gradient(to top, rgba(110, 231, 168, .5), #6ee7a8); }
.tw-cell.lv2 .tw-bar { background: linear-gradient(to top, rgba(168, 216, 255, .45), #a8d8ff); }
.tw-cell.lv3 .tw-bar { background: linear-gradient(to top, rgba(255, 209, 102, .4), #ffd166); }
.tw-cell.lv4 .tw-bar { background: linear-gradient(to top, rgba(255, 155, 138, .35), #ff9b8a); }
.tw-ct { font-size: 9.5px; color: rgba(255, 255, 255, .5); }

.tw-detail { margin-top: 11px; padding-top: 11px; border-top: 1px solid rgba(255, 255, 255, .08); }
.tw-dd { display: flex; align-items: baseline; gap: 8px; margin-bottom: 8px; }
.tw-dd b { font-size: 13px; color: rgba(255, 255, 255, .9); }
.tw-dl { font-size: 11.5px; color: rgba(255, 255, 255, .48); }
.tw-kv { list-style: none; margin: 0 0 8px; padding: 0; display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px 10px; }
.tw-kv li { display: flex; flex-direction: column; gap: 2px; font-size: 12px; }
.tw-kv span { color: rgba(255, 255, 255, .42); font-size: 10.5px; }
.tw-kv b { color: rgba(255, 255, 255, .88); font-weight: 600; }
.tw-reason { font-size: 12px; line-height: 1.7; color: rgba(255, 255, 255, .6); margin: 0 0 6px; }
.tw-gear { font-size: 12px; line-height: 1.7; color: #9ad6ff; margin: 0 0 6px; }
.tw-warn { font-size: 11.5px; line-height: 1.7; color: #ffd166; margin: 0 0 6px; }
.tw-snow {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  margin: 0 0 10px;
  padding: 8px 10px;
  border-radius: 11px;
  border: 1px solid rgba(154, 214, 255, .26);
  background: rgba(154, 214, 255, .09);
  font-size: 12px;
  line-height: 1.6;
  color: #cfe9ff;
}
.tw-snow.none {
  border-color: rgba(255, 255, 255, .1);
  background: rgba(255, 255, 255, .04);
  color: rgba(255, 255, 255, .52);
}
.tw-snow-ic { flex: 0 0 auto; font-size: 12px; line-height: 1.5; color: #9ad6ff; }
.tw-snow.none .tw-snow-ic { color: rgba(255, 255, 255, .3); }
.tw-sf { font-style: normal; font-size: 8px; margin-left: 1px; color: #9ad6ff; vertical-align: super; }

/* 非冬季的晴天提示：和雪那条同构，换成暖色 */
.tw-sun {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  margin: 0 0 10px;
  padding: 8px 10px;
  border-radius: 11px;
  border: 1px solid rgba(255, 209, 102, .26);
  background: rgba(255, 209, 102, .09);
  font-size: 12px;
  line-height: 1.6;
  color: #ffe6ab;
}
.tw-sun.none {
  border-color: rgba(255, 255, 255, .1);
  background: rgba(255, 255, 255, .04);
  color: rgba(255, 255, 255, .52);
}
.tw-sun-ic { flex: 0 0 auto; font-size: 12px; line-height: 1.5; color: #ffd166; }
.tw-sun.none .tw-sun-ic { color: rgba(255, 255, 255, .3); }
.tw-cm { font-style: normal; font-weight: 400; color: rgba(255, 255, 255, .5); }

.tw-note { font-size: 11px; line-height: 1.7; color: rgba(255, 255, 255, .34); margin: 9px 0 0; }
.tw-err { font-size: 12px; color: #ffb4a2; margin: 4px 0 0; }

@media (max-width: 520px) {
  .tw-kv { grid-template-columns: repeat(2, 1fr); }
  .tw-s { display: none; }
}
</style>