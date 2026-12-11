<script setup>
import { computed } from 'vue'

/* 历史距平：一句话说清「今年这一段比常年暖/冷多少」，顺带给降雪对比。
   数据来自 /api?hist（ERA5 30 年同期，0.1° 网格缓存 30 天），拿不到就整块不渲染。 */

const props = defineProps({
  data: { type: Object, default: null }
})

const delta = computed(() => (props.data && props.data.delta != null ? Number(props.data.delta) : null))

const kind = computed(() => {
  const d = delta.value
  if (d === null) return 'flat'
  if (d > 0.5) return 'warm'
  if (d < -0.5) return 'cold'
  return 'flat'
})

const word = computed(() => (kind.value === 'warm' ? '偏暖' : kind.value === 'cold' ? '偏冷' : '基本持平'))

/* 降雪也值得说：用户问「今年雪怎么这么少」，这一行就是答案 */
const snow = computed(() => {
  const d = props.data
  if (!d || d.snowDelta == null || d.snowNorm == null) return ''
  const diff = Number(d.snowDelta)
  if (Math.abs(diff) < 0.3) return '降雪与常年相当'
  return `降雪比常年${diff < 0 ? '少' : '多'} ${Math.abs(diff)} cm`
})
</script>

<template>
  <p v-if="data && delta !== null" class="anom" :class="kind"
     :title="'对照 ' + (data.years || 30) + ' 年 ERA5 同期平均 ' + data.norm + '℃'">
    <svg class="an-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"
         stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path v-if="kind === 'warm'" d="M12 19V5M5.5 11.5 12 5l6.5 6.5"/>
      <path v-else-if="kind === 'cold'" d="M12 5v14M5.5 12.5 12 19l6.5-6.5"/>
      <path v-else d="M5 12h14"/>
    </svg>
    <span class="an-tx">
      <em class="an-lb">{{ data.label }}</em>{{ ' ' }}
      <b>{{ data.cur }}℃</b>，比常年{{ word }}<b v-if="kind !== 'flat'">{{ ' ' + Math.abs(delta) }}℃</b>
      <span v-if="snow" class="an-sub">· {{ snow }}</span>
    </span>
  </p>
</template>