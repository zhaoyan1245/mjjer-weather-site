<script setup>
/* 最近访问：顶栏右侧一个历史按钮 + 悬浮面板。
   和收藏菜单同一套弹层交互：点空白 / Esc / 滚动收起，窄屏铺满、宽屏贴按钮右下。
   这里只列历史轨迹，不额外拉天气（省接口额度）；点行即切换，右侧 × 移除，底部可一键清空。 */
import { ref, onMounted, onUnmounted, watch, nextTick } from 'vue'

const props = defineProps({
  items: { type: Array, default: () => [] },
  cur: { type: String, default: '' },
})
const emit = defineEmits(['pick', 'remove', 'clear'])

const open = ref(false)
const box = ref(null)
const pos = ref({})

function place() {
  const btn = box.value && box.value.querySelector('.rm-btn')
  if (!btn) return
  const r = btn.getBoundingClientRect()
  const host = box.value.getBoundingClientRect()
  const vw = window.innerWidth
  const w = vw < 560 ? Math.max(200, vw - 24) : 282
  const vLeft = Math.min(Math.max(12, r.right - w), Math.max(12, vw - 12 - w))
  pos.value = { left: Math.round(vLeft - host.left) + 'px', width: Math.round(w) + 'px' }
}
/* 打开时必须先摆位置：以前只有 resize 才调 place()，首帧 left 是空的，
   面板就按静态位置贴在按钮右边一路顶出屏幕（360px 宽的手机上右缘跑到 481px） */
async function openNow() {
  place()
  await nextTick()
  /* 兜底再校一次真实矩形：祖先带 transform/缩放时，getBoundingClientRect
     和绝对定位的坐标系不是同一套，算式再对也会偏 */
  const pop = box.value && box.value.querySelector('.rm-pop')
  if (!pop) return
  const r = pop.getBoundingClientRect()
  const vw = window.innerWidth
  let dx = 0
  if (r.right > vw - 12) dx = vw - 12 - r.right
  if (r.left + dx < 12) dx = 12 - r.left
  if (dx) pos.value = Object.assign({}, pos.value, { left: Math.round((parseFloat(pos.value.left) || 0) + dx) + 'px' })
}
watch(open, (v) => { if (v) openNow() })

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
function clear() {
  emit('clear')
  open.value = false
}
</script>

<template>
  <div class="rm" ref="box">
    <button class="rm-btn" type="button" :class="{ on: open }"
            :aria-expanded="open ? 'true' : 'false'" aria-haspopup="menu"
            :title="items.length ? `最近访问 ${items.length} 条` : '最近访问'"
            @click="open = !open">
      <span class="rm-ic" aria-hidden="true"></span>
      <i v-if="items.length" class="rm-n">{{ items.length }}</i>
    </button>

    <div v-if="open" class="rm-pop" role="menu" :style="pos">
      <div class="rm-hd">
        <span>最近访问</span>
        <span class="rm-cnt">{{ items.length }}/10</span>
      </div>

      <p v-if="!items.length" class="rm-empty">还没有历史记录。访问过的地点会自动出现在这里。</p>

      <div v-else class="rm-list">
        <div v-for="it in items" :key="it.loc" class="rm-row"
             :class="{ on: it.loc === cur }" role="menuitem" tabindex="0"
             @click="pick(it)" @keydown.enter="pick(it)">
          <span class="rm-name">{{ it.name }}<i v-if="it.scenic" class="badge">景区</i><i v-else-if="it.level" class="badge lv">{{ it.level }}</i></span>
          <i class="rm-x" role="button" aria-label="移除该记录" @click.stop="emit('remove', it.loc)">×</i>
        </div>
      </div>

      <div v-if="items.length" class="rm-foot">
        <button class="rm-a ghost" type="button" @click="clear">清空记录</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.rm { position: relative; display: inline-flex; }

.rm-btn {
  position: relative;
  width: 36px; height: 36px;
  display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid rgba(255, 255, 255, .14);
  border-radius: 11px;
  background: rgba(255, 255, 255, .06);
  color: rgba(255, 255, 255, .78);
  cursor: pointer;
}
.rm-btn.on { border-color: rgba(154, 214, 255, .5); background: rgba(154, 214, 255, .16); color: #cfe9ff; }
.rm-n {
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
.rm-ic {
  width: 17px; height: 17px; display: block;
  background-repeat: no-repeat; background-position: center; background-size: contain;
  background-image: url("data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0 0 24 24'%20fill='none'%20stroke='%23ffffff'%20stroke-width='1.8'%20stroke-linecap='round'%20stroke-linejoin='round'%3E%3Cpath%20d='M3.5 12a8.5 8.5 0 1 0 2.5-6L3.5 8.5'/%3E%3Cpath%20d='M3.5 3.5v5h5'/%3E%3Cpath%20d='M12 7.5V12l3.2 2'/%3E%3C/svg%3E");
}

.rm-pop {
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
  animation: rm-in .16s ease both;
}
@keyframes rm-in {
  from { opacity: 0; transform: translateY(-6px); }
  to { opacity: 1; transform: none; }
}

.rm-hd {
  display: flex; align-items: baseline; justify-content: space-between;
  padding: 2px 4px 8px;
  font-size: 12px; font-weight: 600; color: rgba(255, 255, 255, .82);
}
.rm-cnt { font-size: 10.5px; font-weight: 400; color: rgba(255, 255, 255, .38); }

.rm-empty {
  margin: 0 4px 8px;
  font-size: 11.5px; line-height: 1.6; color: rgba(255, 255, 255, .5);
}

.rm-list { display: flex; flex-direction: column; gap: 3px; max-height: min(56vh, 380px); overflow: auto; }

.rm-row {
  display: grid;
  grid-template-columns: 1fr 20px;
  align-items: center;
  gap: 7px;
  padding: 8px 7px;
  border-radius: 9px;
  cursor: pointer;
  transition: background .15s;
}
.rm-row:hover, .rm-row:active { background: rgba(255, 255, 255, .07); }
.rm-row.on { background: rgba(154, 214, 255, .13); }
.rm-name {
  font-size: 12.5px; color: rgba(255, 255, 255, .9);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.rm-name .badge {
  display: inline-block; margin-left: 6px; padding: 1px 6px; border-radius: 6px;
  font-size: 10px; font-style: normal; font-weight: 500; vertical-align: 1px;
  color: #bfe0ff; background: rgba(90, 160, 255, .22); border: 1px solid rgba(120, 180, 255, .35);
}
.rm-name .badge.lv { letter-spacing: .3px; font-weight: 700; }
.rm-row.on .rm-name { color: #fff; font-weight: 600; }
.rm-x {
  width: 20px; height: 20px;
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: 6px;
  font-size: 14px; font-style: normal; line-height: 1;
  color: rgba(255, 255, 255, .34);
}
.rm-x:hover { background: rgba(255, 255, 255, .12); color: #fff; }

.rm-foot {
  display: flex; align-items: center; gap: 8px;
  margin-top: 8px; padding-top: 8px;
  border-top: 1px solid rgba(255, 255, 255, .09);
}
.rm-a {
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
.rm-a:active { background: rgba(154, 214, 255, .24); }
.rm-a.ghost { flex: 1; background: transparent; border-color: rgba(255, 255, 255, .16); color: rgba(255, 255, 255, .7); }

@media (prefers-reduced-motion: reduce) { .rm-pop { animation: none; } }
</style>
