<script setup>
/* 天气图标：内联 SVG 而不是背景图，因为要做动画——
   太阳光芒要转、雨滴要落、云要飘，这些动的是图形内部元素，
   背景图只能整块缩放/旋转，做不出来。
   动画本身在 app.css 的 .wx-anim 段里，逐日小图标不带 animated 就不动。 */
import { computed } from 'vue'

const props = defineProps({
  name: { type: String, default: 'sun' },
  animated: { type: Boolean, default: false }
})

/* 后端给的 icon 可能带别的值，落回多云 */
const kind = computed(() => {
  const n = String(props.name || '').replace(/^wi-/, '')
  return ['sun', 'moon', 'cloud', 'suncloud', 'mooncloud', 'rain', 'thunder', 'snow', 'fog'].includes(n) ? n : 'cloud'
})
const hasSun = computed(() => kind.value === 'sun' || kind.value === 'suncloud')
const hasMoon = computed(() => kind.value === 'moon' || kind.value === 'mooncloud')
const hasCloud = computed(() => ['cloud', 'suncloud', 'mooncloud', 'rain', 'thunder', 'snow', 'fog'].includes(kind.value))
const wet = computed(() => ['rain', 'thunder', 'snow'].includes(kind.value))
</script>

<template>
  <span class="wi" :class="['wi-' + kind, { 'wx-anim': animated }]">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"
         stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <!-- 太阳：圆 + 八条光芒，光芒单独成组才好整体旋转 -->
      <g v-if="hasSun" class="wx-sun">
        <circle class="wx-core" :cx="kind === 'sun' ? 12 : 16.6" :cy="kind === 'sun' ? 12 : 7.2" :r="kind === 'sun' ? 4.3 : 2.5" />
        <g v-if="kind === 'sun'" class="wx-rays">
          <path d="M12 2.4v2.2M12 19.4v2.2M21.6 12h-2.2M4.6 12H2.4M18.8 5.2l-1.6 1.6M6.8 17.2l-1.6 1.6M18.8 18.8l-1.6-1.6M6.8 6.8L5.2 5.2" />
        </g>
        <g v-else class="wx-rays">
          <path d="M16.6 2.6v1.3M21.2 7.2h-1.3M20.1 3.7l-1 1M13.2 3.7l1 1" />
        </g>
      </g>

      <!-- 月亮 -->
      <path v-if="hasMoon && kind === 'moon'" class="wx-moon"
            d="M20.2 14.6A8.2 8.2 0 1 1 9.4 3.8a6.5 6.5 0 0 0 10.8 10.8z" />
      <path v-if="kind === 'mooncloud'" class="wx-moon"
            d="M19.2 9.4a3.9 3.9 0 1 1-5.6-5.4 3.1 3.1 0 0 0 5.6 5.4z" />

      <!-- 云：大云（单独）与压在下方的小云 -->
      <path v-if="kind === 'cloud'" class="wx-cloud"
            d="M7.6 18.4h8.9a3.9 3.9 0 0 0 .3-7.8 5.4 5.4 0 0 0-10.3 1.5 3.3 3.3 0 0 0 1.1 6.3z" />
      <path v-if="kind === 'suncloud' || kind === 'mooncloud'" class="wx-cloud"
            d="M6.8 19.4h8.4a3.4 3.4 0 0 0 .3-6.8 4.7 4.7 0 0 0-9 1.3 2.9 2.9 0 0 0 .3 5.5z" />
      <path v-if="kind === 'mooncloud'" class="wx-cloud"
            d="M6.6 19.4h8.6a3.4 3.4 0 0 0 .3-6.8 4.7 4.7 0 0 0-9.1 1.3 2.9 2.9 0 0 0 .2 5.5z" />
      <path v-if="kind === 'rain' || kind === 'thunder'" class="wx-cloud"
            d="M7.4 16.2h9a3.6 3.6 0 0 0 .3-7.2 5 5 0 0 0-9.6 1.4 3 3 0 0 0 .3 5.8z" />
      <path v-if="kind === 'snow'" class="wx-cloud"
            d="M7.4 15.4h9a3.6 3.6 0 0 0 .3-7.2 5 5 0 0 0-9.6 1.4 3 3 0 0 0 .3 5.8z" />
      <path v-if="kind === 'fog'" class="wx-cloud"
            d="M7.4 13.4h8.4a3.3 3.3 0 0 0 .3-6.6 4.6 4.6 0 0 0-8.8 1.3 2.8 2.8 0 0 0 .1 5.3z" />

      <!-- 雨：三滴错开时间往下落 -->
      <g v-if="kind === 'rain'" class="wx-drops">
        <path class="wx-drop d1" d="M8.6 19v2.2" />
        <path class="wx-drop d2" d="M12 19.4v2.2" />
        <path class="wx-drop d3" d="M15.4 19v2.2" />
      </g>

      <!-- 雷：闪电亮一下再灭 -->
      <path v-if="kind === 'thunder'" class="wx-bolt" d="M12.8 16.2l-2.2 3.4h2l-.9 2.9 3.3-3.9h-2z" />

      <!-- 雪：两个雪花点错位飘 -->
      <g v-if="kind === 'snow'" class="wx-flakes">
        <g class="wx-flake f1"><path d="M8.8 18.6v2.6M7.5 19.9h2.6" /></g>
        <g class="wx-flake f2"><path d="M15.2 18.6v2.6M13.9 19.9h2.6" /></g>
      </g>

      <!-- 雾：三条横线错位横移 -->
      <g v-if="kind === 'fog'" class="wx-foglines">
        <path class="l1" d="M5 17h14" />
        <path class="l2" d="M7 20.4h10" />
      </g>
    </svg>
  </span>
</template>

<style scoped>
.wi > svg { width: 100%; height: 100%; display: block; overflow: visible }
/* span 原本用 background 撑尺寸，换成 svg 后 size 仍由 .wi 的宽高决定 */
</style>