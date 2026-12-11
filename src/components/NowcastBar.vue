<script setup>
/* 顶部临近降水条：把「还有多久停 / 几点开始下」压在页面最上方一行。
   无降水时退成一条淡字，有降水才亮起来——不抢视线，但一眼能看到。 */
import { computed } from 'vue'

const props = defineProps({
  data: { type: Object, default: null },
  /* 实况还在飘雨/雪但分钟级已经判停：两个源的口径差，别让条子自相矛盾 */
  wet: { type: Boolean, default: false },
})

const state = computed(() => (props.data && props.data.state) || 'none')
const kind = computed(() => (props.data && props.data.kind) || 'rain')
const active = computed(() => state.value === 'now' || state.value === 'soon')

const text = computed(() => {
  if (!props.data) return ''
  if (state.value === 'none' && props.wet) return '实况仍有零星降水，2 小时内不会再下'
  return props.data.text || ''
})
const sub = computed(() => {
  if (!props.data) return ''
  const bits = []
  if (state.value === 'none' && props.wet) bits.push('分钟级预报已判停')
  else if (props.data.short) bits.push(props.data.short)
  if (props.data.stale) bits.push('数据略旧')
  return bits.join(' · ')
})
</script>

<template>
  <div v-if="data" class="ncb" :class="[state, kind, { dim: !active }]">
    <i class="ncb-ic" aria-hidden="true"></i>
    <div class="ncb-main">
      <span class="ncb-t">{{ text }}</span>
      <span v-if="sub" class="ncb-s">{{ sub }}</span>
    </div>
    <span class="ncb-tag">{{ data.tag || (state === 'now' ? '实时' : state === 'soon' ? '临近' : '2 小时') }}</span>
  </div>
</template>