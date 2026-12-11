<script setup>
import { ref, watch, onMounted } from 'vue'
import { getWeather } from '../lib/api.js'

const props = defineProps({
  items: { type: Array, default: () => [] },
  cur: { type: String, default: '' },
})
const emit = defineEmits(['pick', 'remove', 'add', 'compare'])

const data = ref({})   // loc -> { t, now, d }
const TTL = 10 * 60 * 1000

async function loadAll() {
  const list = props.items.slice(0, 6)
  await Promise.all(list.map(async (it) => {
    const k = it.loc
    const hit = data.value[k]
    if (hit && Date.now() - hit.t < TTL) return
    try {
      const j = await getWeather(it)
      if (j && j.now) {
        data.value[k] = { t: Date.now(), now: j.now, d: (j.daily || [])[0] || null }
      }
    } catch (e) { /* 单个地点失败不影响其他卡 */ }
  }))
}

onMounted(loadAll)
watch(() => props.items.map(i => i.loc).join(','), loadAll)

function short(n) {
  const s = String(n || '')
  /* 卡片窄，但「黄山·光明顶」这种层级名要尽量留全，才看得出是第几级点位 */
  return s.length > 7 ? s.slice(0, 6) + '…' : s
}
function temp(it) {
  const o = data.value[it.loc]
  if (!o || !o.now) return '--'
  const t = o.now.temp
  return t === undefined || t === null ? '--' : Math.round(t)
}
function sub(it) {
  const o = data.value[it.loc]
  if (!o || !o.d) return '读取中'
  return `${o.d.text || ''} ${Math.round(o.d.tempMin)}~${Math.round(o.d.tempMax)}°`
}
function tone(it) {
  const o = data.value[it.loc]
  if (!o) return 'w'
  const s = (o.d && o.d.text) || ''
  const n = o.now || {}
  if (/雪/.test(s) || /雪/.test(n.text || '')) return 's'
  if (/雨|雷/.test(s) || /雨|雷/.test(n.text || '') || (n.precip || 0) > 0) return 'r'
  if ((o.now && o.now.cloud) >= 85) return 'c'
  return 'w'
}
</script>

<template>
  <section class="fav">
    <div class="fav-hd">
      <h3>关注地点</h3>
      <div class="fav-hd-r">
        <button v-if="items.length >= 2" class="fav-cmpbtn" @click="emit('compare')">
          <span class="ic ic-cmp"></span>对比
        </button>
        <button v-if="items.length < 6" class="fav-addbtn" @click="emit('add')">＋ 收藏当前</button>
        <span v-else class="fav-tip">已满 6 个</span>
      </div>
    </div>
    <p v-if="!items.length" class="fav-empty">
      还没有关注地点。把当前看的这个地方收进来，下次左滑右滑就能换。
    </p>
    <div v-else class="fav-row">
      <div v-for="it in items" :key="it.loc" class="fv" :class="{ on: it.loc === cur }"
           role="button" tabindex="0"
           @click="emit('pick', it)" @keydown.enter="emit('pick', it)">
        <div class="fv-n">
          <span>{{ short(it.name) }}</span>
          <i class="fv-x" role="button" aria-label="移除" @click.stop="emit('remove', it.loc)">×</i>
        </div>
        <div class="fv-t"><b>{{ temp(it) }}</b><em>°</em></div>
        <div class="fv-s"><i class="fv-dot" :class="tone(it)"></i>{{ sub(it) }}</div>
      </div>
    </div>
  </section>
</template>
