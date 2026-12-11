<script setup>
import { ref, computed, watch, onMounted } from 'vue'
import { getWeather } from '../lib/api.js'

const props = defineProps({
  items: { type: Array, default: () => [] },
  cur: { type: String, default: '' },
})
const emit = defineEmits(['close', 'pick'])

const data = ref({})          // loc -> { t, now, d }
const TTL = 10 * 60 * 1000

const list = computed(() => props.items.slice(0, 6))

async function loadAll() {
  await Promise.all(list.value.map(async (it) => {
    const k = it.loc
    const hit = data.value[k]
    if (hit && Date.now() - hit.t < TTL) return
    try {
      const j = await getWeather(it)
      if (j && j.now) {
        const nxt = j.daily && j.daily.length > 1 ? j.daily[1] : null
        data.value[k] = { t: Date.now(), now: j.now, d: (j.daily || [])[0] || null, d1: nxt }
      }
    } catch (e) { /* 单个地点失败不影响其他 */ }
  }))
}

onMounted(loadAll)
watch(() => list.value.map(i => i.loc).join(','), loadAll)

function now(it) { const o = data.value[it.loc]; return o && o.now }
function day(it) { const o = data.value[it.loc]; return o && o.d }

function temp(it) {
  const n = now(it)
  if (!n || n.temp === undefined || n.temp === null) return '--'
  return Math.round(n.temp)
}

/* 山上和山下的对比要有地理意义：给每个景区配一个最近的市内地点，
   超过 350km 就不配对——那是两个城市，不是“上下山”。 */
function km(a, b) {
  const R = 6371, rad = Math.PI / 180
  const dLat = (b.lat - a.lat) * rad
  const dLon = (b.lon - a.lon) * rad
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)))
}

const pairs = computed(() => {
  const out = {}
  const towns = list.value.filter(x => !x.scenic && x.lat && x.lon)
  for (const s of list.value.filter(x => x.scenic && x.lat && x.lon)) {
    let best = null, bd = 1e9
    for (const t of towns) {
      const d = km({ lat: +s.lat, lon: +s.lon }, { lat: +t.lat, lon: +t.lon })
      if (d < bd) { bd = d; best = t }
    }
    if (best && bd <= 350) out[s.loc] = best
  }
  return out
})

function diff(it) {
  const mate = pairs.value[it.loc]
  if (!mate) return null
  const a = now(it), b = now(mate)
  if (!a || !b) return null
  const v = a.temp - b.temp
  if (!isFinite(v)) return null
  return { v: Math.round(v * 10) / 10, mate }
}
function diffText(it) {
  const d = diff(it)
  if (!d) return ''
  if (Math.abs(d.v) < 0.5) return `与${d.mate.name}持平`
  return d.v < 0
    ? `比${d.mate.name}低 ${Math.abs(d.v)}℃`
    : `比${d.mate.name}高 ${d.v}℃`
}
function range(it) {
  const d = day(it)
  if (!d) return ''
  return `${Math.round(d.tempMin)}~${Math.round(d.tempMax)}°`
}
function wind(it) {
  const n = now(it)
  if (!n) return ''
  if (n.windScale) return `${n.windDir || ''}${n.windScale}级`
  if (n.windSpeed) return `${n.windDir || ''} ${Math.round(n.windSpeed)}km/h`
  return ''
}
function elev(it) {
  const e = Number(it.elev)
  return isFinite(e) && e > 0 ? `海拔 ${Math.round(e)}m` : ''
}
function subLine(it) {
  const parts = []
  const e = elev(it)
  if (e) parts.push(e)
  const n = now(it)
  if (n && n.humidity) parts.push(`湿度 ${n.humidity}%`)
  return parts.join(' · ')
}

/* 结论只建立在“真的配上了对”的景区上 */
const tip = computed(() => {
  for (const s of list.value.filter(x => x.scenic)) {
    const d = diff(s)
    if (!d) continue
    const v = d.v
    if (v <= -6) return `山上比${d.mate.name}低 ${Math.abs(v)}℃，山顶风大体感更冷，按冬季装备走。`
    if (v <= -3) return `山上比${d.mate.name}低 ${Math.abs(v)}℃，多带一件抓绒。`
    if (v < 0.5) return `山上和${d.mate.name}温差不大，穿同一套就够。`
    return `山上比${d.mate.name}还高 ${v}℃，注意山上紫外线更强。`
  }
  return ''
})

const hasMtn = computed(() => list.value.some(x => x.scenic))
</script>

<template>
  <section class="about cmp">
    <h2>地点对比</h2>
    <p class="cmp-lead">
      山上那一栏的温度是按海拔重算过的，这里看的是它和山下<strong>真的差多少</strong>。
    </p>

    <div class="cmp-when">
      <div class="cmp-when-h">什么时候值得翻这一页</div>
      <ul>
        <li><b>出门前定装备</b> —— 山上比城里低几度，一套还是两套，一眼看清。</li>
        <li><b>上山前一小时</b> —— 差 5℃ 以上就别赌了，山顶风大、体感再低三五度。</li>
        <li><b>判断值不值得跑一趟</b> —— 山下下雨、山上可能在飘雪，看两栏的现象和温差。</li>
      </ul>
    </div>

    <p v-if="list.length < 2" class="cmp-empty">
      还差一个地点。回首页把要去的景区和所在城市各收一个（搜索结果里点收藏，或首页的「收藏当前」），
      再回到这里就能并排看了。
    </p>

    <div v-else class="cmp-list">
      <div v-for="it in list" :key="it.loc" class="cmp-card"
           :class="{ mtn: it.scenic, now: it.loc === cur }">
        <div class="cmp-top">
          <div class="cmp-id">
            <div class="cmp-name">
              {{ it.name || it.loc }}
              <i v-if="it.scenic" class="cmp-tag">山</i>
            </div>
            <div class="cmp-sub">{{ subLine(it) || '读取中…' }}</div>
          </div>
          <div class="cmp-tp">
            <div class="cmp-t">{{ temp(it) }}<em>°</em></div>
            <div class="cmp-txt">{{ (now(it) && now(it).text) || '—' }}</div>
          </div>
        </div>

        <div class="cmp-meta">
          <span v-if="range(it)">今日 {{ range(it) }}</span>
          <span v-if="wind(it)">{{ wind(it) }}</span>
          <span v-if="diffText(it)" class="cmp-diff" :class="{ cold: diff(it) && diff(it).v < 0 }">{{ diffText(it) }}</span>
        </div>
      </div>
    </div>

    <p v-if="tip" class="cmp-tip">{{ tip }}</p>

    <p class="cmp-note">
      只有同一片山区里的市内地点和景区才配对算温差（350 公里内），隔太远的两地只并排、不下结论。
      山上数字来自 Open-Meteo 按目标海拔的重算，本质是估算，出发前一小时再看一次更准。
    </p>

    <button class="about-back" @click="emit('close')">返回天气</button>
  </section>
</template>