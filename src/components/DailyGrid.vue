<script setup>
import { computed } from 'vue'
import { dayLabel, shortDate } from '../lib/date.js'
import WeatherIcon from './WeatherIcon.vue'

const props = defineProps({
  ranges: { type: Array, default: () => [7, 15, 30] },
  range: { type: Number, default: 7 },
  days: { type: Array, default: () => [] }
})
defineEmits(['select'])

/* 哪些天并入了 UApiPro：后端取中位数，这里只做可见提示 */
const tri = computed(() => (props.days || []).some((d) => d && d.uaMax != null))
const triTip = computed(() => {
  const ds = (props.days || []).filter((d) => d && d.uaMax != null)
  if (!ds.length) return ''
  const tri3 = ds.filter((d) => d.nsrc >= 3).length
  return `前 ${ds.length} 天并入 UApiPro，其中 ${tri3} 天为三源中位数，其余为两家平均`
})

function cells() {
  const arr = props.days.slice(0, props.range)
  while (arr.length < props.range) arr.push(null)
  return arr
}
</script>

<template>
  <section class="gbox">
    <div class="shead">
      <span class="stitle">逐日预报</span>
      <span v-if="tri" class="gtri" :title="triTip">含 UApiPro</span>
      <div class="gtabs">
        <button v-for="r in ranges" :key="r" :class="{ on: range === r }" @click="$emit('select', r)">
          {{ r }}天
        </button>
      </div>
    </div>

    <div class="dgrid" :data-range="range">
      <div v-for="(d, i) in cells()" :key="i" class="dcell" :class="{ void: !d }">
        <template v-if="d">
          <div class="dd">{{ i === 0 ? '今天' : dayLabel(d.date, i) }}</div>
          <div class="ddate">{{ shortDate(d.date) }}</div>
          <WeatherIcon :name="d.icon" />
          <div class="dt"><b>{{ d.max }}°</b><i>{{ d.min }}°</i></div>
        </template>
        <template v-else>
          <div class="dd">—</div>
          <div class="ddate">—</div>
          <span class="wi wi-cloud" style="opacity:.16"></span>
          <div class="dt"><b>—</b></div>
        </template>
      </div>
    </div>
  </section>
</template>