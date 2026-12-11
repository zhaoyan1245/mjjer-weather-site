<script setup>
/* 微信内置浏览器提示条。
   微信 WebView 里 PWA 装不了、卡片长图容易存糊、部分接口被拦，
   但朋友圈进来的用户九成是这里——所以不拦人，只给一条可关的引导。
   关一次记在 localStorage，之后不再出现（换浏览器/清缓存会再来一次，可接受）。 */
import { ref } from 'vue'

const KEY = 'wx:tip:off'
const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : ''
const isWx = /MicroMessenger/i.test(ua)

const show = ref(false)
if (isWx) {
  let off = false
  try { off = !!localStorage.getItem(KEY) } catch (e) { off = false }
  show.value = !off
}

function close() {
  show.value = false
  try { localStorage.setItem(KEY, '1') } catch (e) {}
}
</script>

<template>
  <div v-if="show" class="wxt" role="note">
    <span class="wxt-dots" aria-hidden="true">⋯</span>
    <p class="wxt-txt">
      微信里能看，但装不了桌面版、长图存下来会糊。
      点右上角 <b>⋯</b> 选<b>在浏览器打开</b>，体验更完整。
    </p>
    <button class="wxt-x" type="button" aria-label="不再提示" @click="close">×</button>
  </div>
</template>

<style scoped>
.wxt {
  position: fixed;
  z-index: 950;
  left: 12px;
  right: 12px;
  top: calc(env(safe-area-inset-top, 0px) + 8px);
  max-width: 520px;
  margin-inline: auto;
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 9px 8px 9px 11px;
  border-radius: 14px;
  border: 1px solid rgba(255, 255, 255, .16);
  background: rgba(11, 32, 55, .93);
  -webkit-backdrop-filter: blur(10px) saturate(130%);
  backdrop-filter: blur(10px) saturate(130%);
  box-shadow: 0 10px 26px rgba(4, 16, 30, .36);
  animation: wxt-in .32s ease both;
}
@keyframes wxt-in {
  from { opacity: 0; transform: translateY(-8px); }
  to { opacity: 1; transform: none; }
}
.wxt-dots {
  flex: 0 0 auto;
  width: 22px;
  height: 22px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
  line-height: 1;
  color: #9ad6ff;
  background: rgba(154, 214, 255, .16);
}
.wxt-txt {
  flex: 1 1 auto;
  margin: 0;
  font-size: 12.5px;
  line-height: 1.55;
  color: rgba(255, 255, 255, .82);
}
.wxt-txt b { color: #fff; font-weight: 600; }
.wxt-x {
  flex: 0 0 auto;
  width: 44px;
  height: 44px;
  margin: -6px -4px -6px 0;
  border: 0;
  border-radius: 12px;
  background: transparent;
  color: rgba(255, 255, 255, .5);
  font-size: 20px;
  line-height: 1;
  cursor: pointer;
}
.wxt-x:active { background: rgba(255, 255, 255, .1); color: #fff; }

@media (prefers-reduced-motion: reduce) {
  .wxt { animation: none; }
}
</style>