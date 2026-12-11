<script setup>
/* 分享卡片弹层：自包含，不改动任何既有页面样式。
   父组件只需 <ShareCard ref="shareRef" /> 然后 shareRef.value.open(payload)。 */
import { ref, onUnmounted, watch } from 'vue'
import { renderShareCard } from '../lib/sharecard.js'

const open = ref(false)
const busy = ref(false)
const err = ref('')
const shot = ref(null)          // { url, fileName, width, height }
const isTouch = ref(false)

let lastPayload = null

function cleanup() {
  if (shot.value && shot.value.url) {
    try { URL.revokeObjectURL(shot.value.url) } catch (e) { /* 忽略 */ }
  }
  shot.value = null
}

function lockScroll(on) {
  if (typeof document === 'undefined') return
  const b = document.body
  if (on) {
    b.dataset.shareLock = b.style.overflow || ''
    b.style.overflow = 'hidden'
  } else {
    b.style.overflow = b.dataset.shareLock || ''
    delete b.dataset.shareLock
  }
}

async function build(payload) {
  busy.value = true
  err.value = ''
  try {
    const r = await renderShareCard(payload)
    cleanup()
    shot.value = r
  } catch (e) {
    err.value = '图片生成失败，请换个浏览器或稍后再试'
  } finally {
    busy.value = false
  }
}

async function show(payload) {
  if (!payload) return
  /* 已经开着就直接复用，连点两下不重复渲染 */
  if (open.value && shot.value) return
  lastPayload = payload
  open.value = true
  lockScroll(true)
  isTouch.value = typeof window !== 'undefined' &&
    ('ontouchstart' in window || (navigator.maxTouchPoints || 0) > 0)
  await build(payload)
}

function close() {
  open.value = false
  lockScroll(false)
  cleanup()
}

function save() {
  if (!shot.value) return
  const a = document.createElement('a')
  a.href = shot.value.url
  a.download = shot.value.fileName
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
}

function onKey(e) {
  if (e.key === 'Escape' && open.value) close()
}

if (typeof window !== 'undefined') window.addEventListener('keydown', onKey)
onUnmounted(() => {
  if (typeof window !== 'undefined') window.removeEventListener('keydown', onKey)
  lockScroll(false)
  cleanup()
})

watch(open, (v) => { if (!v) lockScroll(false) })

defineExpose({ open: show, close })
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="sh-mask" @click.self="close">
      <div class="sh-box" role="dialog" aria-label="分享卡片">
        <div class="sh-head">
          <span class="sh-title">分享卡片 <i>9:16 · 1080×1920</i></span>
          <button class="sh-x" aria-label="关闭" @click="close">×</button>
        </div>

        <div class="sh-body">
          <div v-if="busy" class="sh-load">正在生成 1080×1920 卡片…<i>首次生成约需 1–2 秒</i></div>
          <div v-else-if="err" class="sh-err">{{ err }}</div>
          <img v-else-if="shot" class="sh-img" :src="shot.url" alt="天气分享卡片" />

          <p v-if="isTouch && shot" class="sh-tip">长按图片也可直接保存到相册</p>
        </div>

        <div class="sh-foot">
          <button class="sh-btn ghost" @click="close">关闭</button>
          <button class="sh-btn main" :disabled="busy || !shot" @click="save">保存图片</button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.sh-mask{position:fixed;inset:0;z-index:9998;background:rgba(6,14,24,.72);
  backdrop-filter:blur(6px);display:flex;align-items:center;justify-content:center;
  padding:20px;box-sizing:border-box;animation:shFade .18s ease both}
@keyframes shFade{from{opacity:0}to{opacity:1}}

.sh-box{width:min(420px,100%);max-height:calc(100dvh - 40px);display:flex;flex-direction:column;
  background:linear-gradient(180deg,#1b3a58,#14293f);border:1px solid rgba(255,255,255,.16);
  border-radius:22px;box-shadow:0 24px 60px rgba(0,0,0,.5);overflow:hidden;
  animation:shPop .22s cubic-bezier(.2,.9,.3,1.2) both}
@keyframes shPop{from{opacity:0;transform:translateY(10px) scale(.97)}to{opacity:1;transform:none}}

.sh-head{display:flex;align-items:center;justify-content:space-between;gap:10px;
  padding:14px 16px 12px;border-bottom:1px solid rgba(255,255,255,.09)}
.sh-title{font-size:13.5px;font-weight:600;color:#fff}
.sh-title i{font-style:normal;font-weight:400;font-size:11px;color:rgba(255,255,255,.45);margin-left:6px}
.sh-x{width:26px;height:26px;line-height:1;border:0;border-radius:50%;cursor:pointer;
  background:rgba(255,255,255,.12);color:#fff;font-size:17px;padding:0}
.sh-x:hover{background:rgba(255,255,255,.22)}

.sh-body{flex:1;min-height:0;overflow:auto;padding:14px 16px 4px;display:flex;
  flex-direction:column;align-items:center;gap:8px}
.sh-img{display:block;width:auto;max-width:100%;max-height:min(62dvh,600px);
  border-radius:14px;box-shadow:0 10px 30px rgba(0,0,0,.38)}
.sh-load,.sh-err{min-height:180px;display:flex;flex-direction:column;gap:8px;align-items:center;justify-content:center;
  font-size:13px;color:rgba(255,255,255,.72);text-align:center;padding:24px}
.sh-err{color:#ffb4a8}
.sh-load i{font-style:normal;font-size:11.5px;color:rgba(255,255,255,.42)}
.sh-tip{margin:0;font-size:11.5px;color:rgba(255,255,255,.5)}

.sh-foot{display:flex;gap:10px;padding:12px 16px calc(14px + env(safe-area-inset-bottom))}
.sh-btn{flex:1;height:44px;border-radius:12px;border:1px solid transparent;cursor:pointer;
  font:inherit;font-size:14px;font-weight:600;transition:transform .14s ease,background .18s ease}
.sh-btn:active{transform:scale(.97)}
.sh-btn.main{background:#4a9be0;color:#fff}
.sh-btn.main:hover{background:#5aa8ea}
.sh-btn.main:disabled{opacity:.5;cursor:not-allowed}
.sh-btn.ghost{background:rgba(255,255,255,.1);color:#fff;border-color:rgba(255,255,255,.18)}
.sh-btn.ghost:hover{background:rgba(255,255,255,.18)}

@media (max-width:520px){
  .sh-mask{padding:0}
  .sh-box{width:100%;max-height:100dvh;height:100dvh;border-radius:0;border:0}
  .sh-img{max-height:min(66dvh,760px)}
}
</style>