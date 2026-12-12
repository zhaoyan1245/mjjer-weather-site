<script setup>
/* 导航条：三种形态共用一套逻辑与样式
   - top    桌面 / 宽屏：嵌在顶栏品牌行右侧的横向胶囊（不悬浮，不挡正文）
   - bottom 手机 / 窄屏：底部居中药丸条
   - rail   折叠内屏（iPhone DUO）：屏幕右侧竖排
   形态由外部传入（lib/dockmode.js 判定），本组件只负责渲染与药丸跟随。
   独立文件资源：本组件 + tab-dock.css，不掺进 app.css */
import { ref, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { detectGlassTier } from '../lib/glass-tier.js'
import { mailOn } from '../lib/mbkey.js'
import '../assets/tab-dock.css'

const props = defineProps({
  mode: { type: String, default: 'bottom' },   /* top | bottom | rail */
  canBack: { type: Boolean, default: false },
  cmpOpen: { type: Boolean, default: false },
  mailOpen: { type: Boolean, default: false },
  nationOpen: { type: Boolean, default: false },
  aboutOpen: { type: Boolean, default: false },
  ledgerOpen: { type: Boolean, default: false },
})
const emit = defineEmits(['home', 'back', 'compare', 'mail', 'nation', 'share', 'about', 'ledger'])

const dockEl = ref(null)
const pill = ref({ left: 0, top: 0, width: 0, height: 0, ready: false })

const items = computed(() => {
  const list = []
  /* 返回已独立成 BackBtn（App 里挂在品牌行左侧 / 药丸条左端），这里不再重复 */
  if (props.canBack) list.push({ k: 'home', t: '首页', ic: 'ic-home', on: false })
  list.push({ k: 'compare', t: '对比', ic: 'ic-cmp', on: props.cmpOpen })
  if (mailOn.value) list.push({ k: 'mail', t: '提醒', ic: 'ic-mail', on: props.mailOpen })
  list.push({ k: 'nation', t: '全国', ic: 'ic-nation', on: props.nationOpen })
  list.push({ k: 'ledger', t: '看板', full: '准确率看板', ic: 'ic-ledger', on: props.ledgerOpen })
  list.push({ k: 'share', t: '分享', ic: 'ic-share', on: false })
  list.push({ k: 'about', t: '关于', ic: 'ic-info', on: props.aboutOpen })
  return list
})

/* ---------- 选中药丸跟随 ---------- */
function publishRailBottom() {
  const eq = dockEl.value
  if (!eq) return
  const r = eq.getBoundingClientRect()
  /* 右侧竖排时，把条的下边缘与右侧居中线写给返回按钮用（返回钮贴在条正下方并居中对齐） */
  const root = document.documentElement.style
  root.setProperty('--dock-rail-bottom', Math.round(r.bottom + 10) + 'px')
  root.setProperty('--dock-rail-edge', Math.round((window.innerWidth - r.right) + (r.width - 52) / 2) + 'px')
}

/* 切 tab 时 watch(items) 和 ResizeObserver 会连着来好几次，
   每次都 getBoundingClientRect + getComputedStyle 就是连续强制同步布局。
   合并到一帧里，最多算一次。 */
let placeRaf = 0
function placePill() {
  if (placeRaf) return
  placeRaf = requestAnimationFrame(() => {
    placeRaf = 0
    doPlacePill()
  })
}

function doPlacePill() {
  const eq = dockEl.value
  if (!eq) return
  const el = eq.querySelector('.dock-item.on')
  if (!el) { pill.value = { ...pill.value, ready: false }; return }
  /* 用 rect 差值而不是 offsetLeft：容器带 1px 描边时 offsetLeft 会偏 1px */
  const r = eq.getBoundingClientRect()
  const b = el.getBoundingClientRect()
  const cs = getComputedStyle(eq)
  const bl = parseFloat(cs.borderLeftWidth) || 0
  const bt = parseFloat(cs.borderTopWidth) || 0
  pill.value = {
    left: b.left - r.left - bl,
    top: b.top - r.top - bt,
    width: b.width,
    height: b.height,
    ready: true,
  }
  if (props.mode === 'rail') publishRailBottom()
}

watch(items, () => nextTick(placePill), { deep: true })
watch(() => props.mode, () => nextTick(placePill))

/* ---------- 光标跟随柔光 ---------- */
let raf = 0
function onMove(e) {
  const el = dockEl.value
  if (!el) return
  /* 只认鼠标。手指划过 Dock 时 pointermove 一样会来，而这里改的是
     radial-gradient 的位置，等于每帧重绘一层柔光——手机上没必要，也太贵。 */
  if (e.pointerType !== 'mouse') return
  el.classList.add('can-hover')
  const r = el.getBoundingClientRect()
  const x = e.clientX - r.left
  const y = e.clientY - r.top
  if (raf) cancelAnimationFrame(raf)
  raf = requestAnimationFrame(() => {
    el.style.setProperty('--mx', x.toFixed(1) + 'px')
    el.style.setProperty('--my', y.toFixed(1) + 'px')
    el.style.setProperty('--glow', '1')
  })
}
function onLeave() {
  if (raf) cancelAnimationFrame(raf)
  dockEl.value?.style.setProperty('--glow', '0')
}

let ro = null
onMounted(() => {
  nextTick(placePill)
  dockEl.value?.classList.add('glass-' + detectGlassTier().tier)
  /* 有精细指针（真实鼠标）才挂 hover 光效，不依赖 hover:hover 媒体查询——
     远程桌面/部分环境会把它报成 none，导致整套 hover 消失 */
  const mq = window.matchMedia
  if (mq && (mq('(pointer:fine)').matches || mq('(hover:hover)').matches)) {
    dockEl.value?.classList.add('can-hover')
  }
  window.addEventListener('resize', onResize)
  if (window.ResizeObserver && dockEl.value) {
    ro = new ResizeObserver(() => placePill())
    ro.observe(dockEl.value)
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('resize', onResize)
  if (ro) ro.disconnect()
  if (raf) cancelAnimationFrame(raf)
  if (placeRaf) cancelAnimationFrame(placeRaf)
})

function onResize() {
  nextTick(placePill)
  if (props.mode === 'rail') nextTick(publishRailBottom)
}

function tap(it) { emit(it.k) }

const cls = computed(() => ({
  /* 没有可返回的上一级时（当前定位主页 / 根视图），底部药丸条左右对称居中，
     不再给左侧返回按钮预留 72px 空槽 */
  'no-back': !props.canBack,
  'is-top': props.mode === 'top',
  'is-bottom': props.mode === 'bottom',
  'is-rail': props.mode === 'rail',
  /* 7 项是窄屏极限：项数达到这个数就该让位给图标，见 tab-dock.css 的 ≤400px 档 */
  many: props.mode === 'bottom' && items.value.length >= 7,
}))
</script>

<template>
  <nav ref="dockEl" class="dock" :class="cls" :aria-label="mode === 'top' ? '功能导航' : '快捷导航'"
       @pointermove="onMove" @pointerleave="onLeave">
    <span class="dock-glass"></span>
    <span class="dock-glow"></span>
    <span class="dock-edge"></span>
    <span class="dock-sheen" aria-hidden="true"></span>
    <span class="dock-disp" aria-hidden="true"></span>
    <span v-show="pill.ready" class="dock-pill" :style="{
      transform: 'translate3d(' + pill.left + 'px,' + pill.top + 'px,0)',
      width: pill.width + 'px', height: pill.height + 'px',
    }"></span>
    <button v-for="it in items" :key="it.k" type="button"
            class="dock-item" :class="{ on: it.on }" :title="it.full || it.t"
            :aria-label="it.full || it.t" :aria-current="it.on ? 'page' : null" @click="tap(it)">
      <span class="ic" :class="it.ic" aria-hidden="true"></span>
      <span class="dock-label">{{ it.t }}</span>
    </button>
  </nav>
</template>