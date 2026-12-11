<script setup>
/* 环境提示条：安卓套壳浏览器 / iOS 非 Safari。
 *
 * 和 WxTip 是两条独立的条子，互斥显示（微信里有自己的提示，不必叠第二条）。
 * 关一次记 localStorage，之后不再出现——用户已经知道这件事了，反复提示只是烦人。
 */
import { ref } from 'vue'
import { detect, tipText } from '../lib/ua.js'

const KEY = 'env:tip:off'
const info = detect()
const text = info.wechat ? null : tipText(info)

const show = ref(false)
if (text) {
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
  <div v-if="show && text" class="env-tip" role="note">
    <span class="env-ico" aria-hidden="true">!</span>
    <div class="env-body">
      <b>{{ text.title }}</b>
      <p>{{ text.body }}</p>
    </div>
    <button class="env-x" type="button" aria-label="不再提示" @click="close">×</button>
  </div>
</template>

<style scoped>
.env-tip {
  position: fixed;
  z-index: 948;
  left: 12px;
  right: 12px;
  top: calc(env(safe-area-inset-top, 0px) + 8px);
  max-width: 520px;
  margin-inline: auto;
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 10px 8px 10px 11px;
  border-radius: 14px;
  border: 1px solid rgba(255, 196, 120, .28);
  background: rgba(38, 28, 12, .94);
  -webkit-backdrop-filter: blur(10px) saturate(130%);
  backdrop-filter: blur(10px) saturate(130%);
  box-shadow: 0 10px 26px rgba(4, 16, 30, .4);
  animation: env-in .32s ease both;
}
@keyframes env-in {
  from { opacity: 0; transform: translateY(-8px); }
  to { opacity: 1; transform: none; }
}
.env-ico {
  flex: 0 0 auto;
  width: 22px;
  height: 22px;
  margin-top: 1px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
  font-weight: 700;
  color: #ffcf8a;
  background: rgba(255, 196, 120, .18);
}
.env-body {
  flex: 1 1 auto;
  min-width: 0;
}
.env-body b {
  display: block;
  font-size: 12.5px;
  font-weight: 600;
  color: #ffe2b8;
  margin-bottom: 2px;
}
.env-body p {
  margin: 0;
  font-size: 12px;
  line-height: 1.55;
  color: rgba(255, 255, 255, .72);
}
.env-x {
  flex: 0 0 auto;
  width: 44px;
  height: 44px;
  margin: -8px -4px 0 0;
  border: 0;
  border-radius: 12px;
  background: transparent;
  color: rgba(255, 255, 255, .5);
  font-size: 20px;
  line-height: 1;
  cursor: pointer;
}
.env-x:active { background: rgba(255, 255, 255, .1); color: #fff; }

@media (prefers-reduced-motion: reduce) {
  .env-tip { animation: none; }
}
</style>