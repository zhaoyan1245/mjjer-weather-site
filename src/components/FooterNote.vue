<script setup>
import { computed } from 'vue'

const props = defineProps({
  err: { type: String, default: '' },
  srcLabel: { type: String, default: '' },
  degraded: { type: Boolean, default: false },
  stale: { type: Boolean, default: false },
  scenicFallback: { type: Boolean, default: false },
  /* 湖泊景区才把卫星源挂出来：山地/城市页写 NASA Earthdata 是虚标 */
  lake: { type: Boolean, default: false },
  mapProvider: { type: String, default: 'Mapbox' },
  visit: { type: Object, default: null },
  /* 备案号由部署者填，留空就整段不渲染——源码公开时不带任何站点专属信息 */
  icp: { type: String, default: '' },
  /* 当前地点是否在香港：香港天文台只发本港天气，内地页面不能把列进来源 */
  hk: { type: Boolean, default: false }
})

const ICP_URL = 'https://beian.miit.gov.cn/'
const REPO_URL = 'https://github.com/zhaoyan1245/mjjer-weather-site'

/* 站点接入的全部数据源清单，固定展示，不随当前命中源变化 */
const baseList = computed(() => {
  const parts = [props.srcLabel || '和风天气', '华风爱科', '彩云天气', 'Open-Meteo', 'OpenWeatherMap', '中央气象台']
  /* 香港天文台只在看香港本地时才有意义，行内插在中央气象台之后 */
  if (props.hk) parts.push('香港天文台')
  parts.push('UApiPro')
  const base = '数据来源：' + parts.join(' · ')
  /* 湖泊多两个源：湖面水温来自本地账本，卫星夜间地表温度（Earthdata）用于校准。
     Earthdata 现在只完成凭证与续期，还没跑校准任务，所以措辞是「校准」不是「实况」。 */
  return props.lake ? base + ' · 本地湖温账本 · NASA Earthdata（湖温校准）' : base
})
</script>

<template>
  <p v-if="err" class="foot" style="color:#ffdede;opacity:.95">{{ err }}</p>
  <p v-if="visit && visit.today" class="foot fvisit">
    <i class="fdot"></i>今日已有 <b>{{ visit.today }}</b> 位用户访问本应用，你是第 <b>{{ visit.you }}</b> 位
  </p>
  <p class="foot">{{ baseList }}</p>
  <p class="foot foot2">AI 融合：豆包大模型 · 出行建议同源生成</p>
  <p class="foot foot2">地图：{{ mapProvider }} · RainViewer 雷达 · 逐 10 分钟刷新</p>
  <p class="foot foot2">本站源码（Vue 3 + Node 22）由豆包大模型生成</p>
  <p class="foot foot3">
    <template v-if="icp">
      <a :href="ICP_URL" target="_blank" rel="noopener noreferrer">{{ icp }}</a>
      <span class="sep">·</span>
    </template>
    <a class="gh" :href="REPO_URL" target="_blank" rel="noopener noreferrer" title="本站源码">
      <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.012 8.012 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>
      本站源码
    </a>
  </p>
</template>
