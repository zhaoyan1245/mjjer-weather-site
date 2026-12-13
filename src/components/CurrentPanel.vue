<script setup>
import { computed } from 'vue'
import WeatherIcon from './WeatherIcon.vue'

const props = defineProps({
  now: { type: Object, required: true },
  extra: { type: Object, default: null },
  /* 口径未对齐（后端 elevAdj 与当前档位差 > 40 m）时，温度一律画破折号：
     显示一个「看起来正常」的错值，比空着更容易误导 */
  stale: { type: Boolean, default: false }
})

const air = computed(() => (props.extra && props.extra.air) || null)
const uv = computed(() => (props.extra && props.extra.uv) || null)
const idx = computed(() => (props.extra && props.extra.idx) || [])

/* 缺失值统一走这里：值为空就画一个破折号，别让「hPa」「km」这种空壳单位露出来。
   备源（UAPI）只有温度湿度风，气压 / 能见度 / 云量全是 null，之前直接拼单位就成了一张
   写着「hPa」「km」的怪卡片。 */
const fmt = (v, unit) => (v === null || v === undefined || v === '' || (typeof v === 'number' && isNaN(v)))
  ? '—' : v + unit

/* 风向风力：和风给的是数字，备源给的是「微风」这种文字，别再统一补「级」 */
const scaleText = computed(() => {
  const s = props.now.windScale
  if (s === null || s === undefined || s === '') return ''
  return /^\d+$/.test(String(s)) ? s + '级' : String(s)
})
const windText = computed(() => {
  const d = props.now.windDir || ''
  return (d + ' ' + scaleText.value).trim() || '—'
})

/* AQI 六档配色，和国标色板对齐 */
const AQI_CLS = { 1: 'aqi-1', 2: 'aqi-2', 3: 'aqi-3', 4: 'aqi-4', 5: 'aqi-5', 6: 'aqi-6' }
const aqiCls = computed(() => (air.value ? (AQI_CLS[air.value.level] || 'aqi-2') : ''))

const uvCat = computed(() => (uv.value && uv.value.cat) || '')
const uvTip = computed(() => (uv.value && uv.value.text) || '')
const pm25 = computed(() => (air.value && air.value.pm25 !== null && air.value.pm25 !== undefined) ? air.value.pm25 : null)
const visTip = computed(() => {
  const v = props.now.vis
  if (v === null || v === undefined) return ''
  if (v >= 15) return '通透'
  if (v >= 10) return '通透'
  if (v >= 5) return '略浑'
  return '有雾'
})
const spf = computed(() => {
  if (!uv.value) return ''
  const l = uv.value.level
  return l <= 2 ? 'SPF 8-12' : l === 3 ? 'SPF 15-20' : 'SPF 30+'
})
</script>

<template>
  <div class="hero">
    <WeatherIcon :name="now.icon" animated />
    <div class="temp">{{ stale ? '—' : now.temp }}<span v-if="!stale" class="deg">°</span></div>
  </div>

  <p class="cond">
    {{ now.text }}
    <span class="feels">体感 {{ stale ? '—' : now.feelsLike + '°' }}</span>
  </p>

  <div class="meta">
    <div class="cell">
      <div class="k">湿度</div><div class="v">{{ fmt(now.humidity, '%') }}</div>
      <div class="sub">{{ now.dew !== null && now.dew !== undefined ? '露点 ' + now.dew + '°' : '相对湿度' }}</div>
    </div>
    <div class="cell">
      <div class="k">风向风力</div><div class="v">{{ windText }}</div>
      <div class="sub">{{ now.windSpeed ? now.windSpeed + ' km/h' : '瞬时风速' }}</div>
    </div>
    <div class="cell">
      <div class="k">气压</div><div class="v">{{ fmt(now.pressure, 'hPa') }}</div>
      <div class="sub">{{ now.cloud !== null && now.cloud !== undefined ? '云量 ' + now.cloud + '%' : '本站气压' }}</div>
    </div>
    <div class="cell">
      <div class="k">能见度</div><div class="v">{{ fmt(now.vis, 'km') }}</div>
      <div class="sub">{{ visTip }}</div>
    </div>

    <div class="cell" :title="air && air.primary ? '首要污染物 ' + air.primary : '数据来自中国环境监测总站'">
      <div class="k">空气质量</div>
      <div class="v" :class="aqiCls">
        {{ air ? air.cat : '—' }}<em v-if="air" class="num">{{ air.aqi }}</em>
      </div>
      <div class="sub">{{ pm25 !== null ? 'PM2.5 ' + pm25 : (air ? 'QWeather' : '暂不可用') }}</div>
    </div>

    <div class="cell" :title="uvTip">
      <div class="k">紫外线</div>
      <div class="v">{{ uvCat || '—' }}</div>
      <div class="sub">{{ uv ? spf : '暂不可用' }}</div>
    </div>
  </div>

  <div v-if="idx.length" class="idx">
    <span v-for="(t, i) in idx" :key="i" class="idx-i">
      <b>{{ t.k }}</b>{{ t.v }}
    </span>
  </div>
</template>