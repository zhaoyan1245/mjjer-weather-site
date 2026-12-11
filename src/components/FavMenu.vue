<script setup>
/* 关注地点：从原来右栏的那张卡片改成顶部一个按钮 + 悬浮菜单。
   为什么改：右栏卡片要占一整屏高度的一半，而大多数人一次只看一个地方，
   真正高频的动作是「在几个收藏之间来回切」，这个动作应该离顶部近、离眼睛近。

   按钮带角标显示收藏数；点开是一个下拉面板，每行一个地点（当前温度 + 天气），
   点行即切换，右侧 × 移除；底部放「收藏当前」和「对比」。
   面板不占页面布局，点空白处或按 Esc 收起。 */
import { ref, watch, onMounted, onUnmounted } from 'vue'
import { getWeather } from '../lib/api.js'

const props = defineProps({
  items: { type: Array, default: () => [] },
  cur: { type: String, default: '' },
})
const emit = defineEmits(['pick', 'remove', 'add', 'compare'])

const open = ref(false)
const box = ref(null)
const pos = ref({})
const data = ref({})          // loc -> { t, now, d }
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
    } catch (e) { /* 单个地点失败不影响其他行 */ }
  }))
}

onMounted(loadAll)
watch(() => props.items.map((i) => i.loc).join(','), loadAll)

/* 只在需要时才拉数据：菜单从没打开过就不发请求，省额度 */
watch(open, (v) => { if (v) { place(); loadAll() } })

/* 面板固定定位在按钮下方，并按视口夹住左右边界：
   窄屏（405 这类）时按钮靠左，若仍然 right:0 贴按钮，面板会顶出左边缘。 */
function place() {
  const btn = box.value && box.value.querySelector('.fm-btn')
  if (!btn) return
  const r = btn.getBoundingClientRect()
  const host = box.value.getBoundingClientRect()
  const vw = window.innerWidth
  // 窄屏直接铺满容器宽度，像一个小抽屉；宽屏固定 282 贴在按钮右下。
  const w = vw < 560 ? vw - 24 : 282
  // 先算出「相对视口」的理想左边界，再折算回相对 .fm 的偏移。
  // 用 absolute 而不是 fixed：页面外层有 backdrop-filter，会给 fixed 造出新的包含块，
  // 导致面板被外层容器裁掉右边。
  const vLeft = Math.min(Math.max(12, r.right - w), vw - 12 - w)
  pos.value = {
    top: '',
    left: Math.round(vLeft - host.left) + 'px',
    width: Math.round(w) + 'px',
  }
}
function onScroll() { if (open.value) open.value = false }
function onResize() { if (open.value) place() }

function onDoc(e) {
  if (!open.value) return
  if (box.value && !box.value.contains(e.target)) open.value = false
}
function onKey(e) {
  if (e.key === 'Escape') open.value = false
}
onMounted(() => {
  document.addEventListener('click', onDoc, true)
  document.addEventListener('keydown', onKey)
  window.addEventListener('scroll', onScroll, true)
  window.addEventListener('resize', onResize)
})
onUnmounted(() => {
  document.removeEventListener('click', onDoc, true)
  document.removeEventListener('keydown', onKey)
  window.removeEventListener('scroll', onScroll, true)
  window.removeEventListener('resize', onResize)
})

function pick(it) {
  emit('pick', it)
  open.value = false
}
function add() {
  emit('add')
  open.value = false
}
function cmp() {
  emit('compare')
  open.value = false
}

function temp(it) {
  const o = data.value[it.loc]
  if (!o || !o.now) return '--'
  const t = o.now.temp
  return t === undefined || t === null ? '--' : Math.round(t)
}
function sub(it) {
  const o = data.value[it.loc]
  if (!o || !o.d) return '—'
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
  <div class="fm" ref="box">
    <button class="fm-btn" type="button" :class="{ on: open }"
            :aria-expanded="open ? 'true' : 'false'" aria-haspopup="menu"
            :title="items.length ? `关注地点 ${items.length} 个` : '关注地点'"
            @click="open = !open">
      <span class="ic ic-star" aria-hidden="true"></span>
      <i v-if="items.length" class="fm-n">{{ items.length }}</i>
    </button>

    <div v-if="open" class="fm-pop" role="menu" :style="pos">
      <div class="fm-hd">
        <span>关注地点</span>
        <span class="fm-cnt">{{ items.length }}/6</span>
      </div>

      <p v-if="!items.length" class="fm-empty">还没有关注地点。看哪个地方顺眼，点下面「收藏当前」。</p>

      <div v-else class="fm-list">
        <div v-for="it in items" :key="it.loc" class="fm-row"
             :class="{ on: it.loc === cur }" role="menuitem" tabindex="0"
             @click="pick(it)" @keydown.enter="pick(it)">
          <span class="fm-dot" :class="tone(it)" aria-hidden="true"></span>
          <span class="fm-name">{{ it.name }}</span>
          <span class="fm-temp">{{ temp(it) }}°</span>
          <span class="fm-sub">{{ sub(it) }}</span>
          <i class="fm-x" role="button" aria-label="移除关注" @click.stop="emit('remove', it.loc)">×</i>
        </div>
      </div>

      <div class="fm-foot">
        <button v-if="items.length < 6" class="fm-a" type="button" @click="add">＋ 收藏当前</button>
        <span v-else class="fm-full">已满 6 个</span>
        <button v-if="items.length >= 2" class="fm-a ghost" type="button" @click="cmp">对比</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.fm { position: relative; display: inline-flex; }

.fm-btn {
  position: relative;
  width: 36px; height: 36px;
  display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid rgba(255, 255, 255, .14);
  border-radius: 11px;
  background: rgba(255, 255, 255, .06);
  color: rgba(255, 255, 255, .78);
  cursor: pointer;
}
.fm-btn.on { border-color: rgba(154, 214, 255, .5); background: rgba(154, 214, 255, .16); color: #cfe9ff; }
.fm-n {
  position: absolute;
  top: -5px; right: -5px;
  min-width: 15px; height: 15px;
  padding: 0 3px;
  border-radius: 999px;
  background: #ffd166;
  color: #2a1f00;
  font-size: 9.5px;
  font-style: normal;
  font-weight: 700;
  line-height: 15px;
  text-align: center;
}

.fm-pop {
  position: absolute;
  top: calc(100% + 8px);
  z-index: 900;
  width: 282px;
  max-width: calc(100vw - 24px);
  padding: 10px;
  border-radius: 14px;
  border: 1px solid rgba(255, 255, 255, .16);
  background: rgba(11, 30, 51, .97);
  -webkit-backdrop-filter: blur(12px) saturate(130%);
  backdrop-filter: blur(12px) saturate(130%);
  box-shadow: 0 16px 40px rgba(3, 12, 24, .5);
  animation: fm-in .16s ease both;
}
@keyframes fm-in {
  from { opacity: 0; transform: translateY(-6px); }
  to { opacity: 1; transform: none; }
}

.fm-hd {
  display: flex; align-items: baseline; justify-content: space-between;
  padding: 2px 4px 8px;
  font-size: 12px; font-weight: 600; color: rgba(255, 255, 255, .82);
}
.fm-cnt { font-size: 10.5px; font-weight: 400; color: rgba(255, 255, 255, .38); }

.fm-empty {
  margin: 0 4px 8px;
  font-size: 11.5px; line-height: 1.6; color: rgba(255, 255, 255, .5);
}

.fm-list { display: flex; flex-direction: column; gap: 3px; max-height: min(56vh, 380px); overflow: auto; }

.fm-row {
  display: grid;
  grid-template-columns: 8px 1fr auto auto 20px;
  align-items: center;
  gap: 7px;
  padding: 8px 7px;
  border-radius: 9px;
  cursor: pointer;
  transition: background .15s;
}
.fm-row:hover, .fm-row:active { background: rgba(255, 255, 255, .07); }
.fm-row.on { background: rgba(154, 214, 255, .13); }
.fm-dot { width: 7px; height: 7px; border-radius: 50%; background: rgba(255, 255, 255, .35); }
.fm-dot.r { background: #7fb8ff; }
.fm-dot.s { background: #cfe9ff; }
.fm-dot.c { background: rgba(255, 255, 255, .5); }
.fm-name {
  font-size: 12.5px; color: rgba(255, 255, 255, .9);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.fm-row.on .fm-name { color: #fff; font-weight: 600; }
.fm-temp { font-size: 13px; font-weight: 600; color: rgba(255, 255, 255, .92); font-variant-numeric: tabular-nums; }
.fm-sub { font-size: 10px; color: rgba(255, 255, 255, .42); white-space: nowrap; }
.fm-x {
  width: 20px; height: 20px;
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: 6px;
  font-size: 14px; font-style: normal; line-height: 1;
  color: rgba(255, 255, 255, .34);
}
.fm-x:hover { background: rgba(255, 255, 255, .12); color: #fff; }

.fm-foot {
  display: flex; align-items: center; gap: 8px;
  margin-top: 8px; padding-top: 8px;
  border-top: 1px solid rgba(255, 255, 255, .09);
}
.fm-a {
  flex: 1;
  min-height: 34px;
  padding: 0 10px;
  border: 1px solid rgba(154, 214, 255, .3);
  border-radius: 9px;
  background: rgba(154, 214, 255, .12);
  color: #cfe9ff;
  font-size: 12px; font-weight: 600;
  cursor: pointer;
}
.fm-a:active { background: rgba(154, 214, 255, .24); }
.fm-a.ghost { flex: 0 0 auto; background: transparent; border-color: rgba(255, 255, 255, .16); color: rgba(255, 255, 255, .7); }
.fm-full { flex: 1; font-size: 11px; color: rgba(255, 255, 255, .38); }

@media (prefers-reduced-motion: reduce) { .fm-pop { animation: none; } }
</style>