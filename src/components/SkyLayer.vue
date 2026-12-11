<script setup>
import { computed } from 'vue'
import { RAIN_DROPS, SNOW_FLAKES, STARS } from '../lib/theme.js'

const props = defineProps({
  scene: { type: String, default: 'clear' },
  isNight: { type: Boolean, default: false }
})

/* 只有晴朗/多云才看得到星空与月亮，雾、阴、雨雪雷都遮住 */
const dim = computed(() => ['fog', 'overcast', 'rain', 'snow', 'thunder'].includes(props.scene))
</script>

<template>
  <div class="sky" v-if="scene">
    <template v-if="isNight && !dim">
      <span v-for="(s, i) in STARS" :key="'s' + i" class="sky-star"
            :style="{ left: s.x + '%', top: s.y + '%', width: s.s + 'px', height: s.s + 'px',
                      animationDuration: s.d + 's', animationDelay: s.dl + 's' }"></span>
      <div class="sky-moon"></div>
    </template>
    <div v-else-if="scene === 'clear' || scene === 'cloudy'" class="sky-sun"></div>

    <div v-if="['cloudy', 'overcast', 'rain', 'snow', 'thunder'].includes(scene)" class="sky-clouds">
      <div class="sky-cloud c1"></div>
      <div class="sky-cloud c2"></div>
      <div class="sky-cloud c3"></div>
    </div>

    <div v-if="scene === 'rain' || scene === 'thunder'" class="sky-rain">
      <span v-for="(d, i) in RAIN_DROPS" :key="'d' + i" class="sky-drop"
            :style="{ left: d.x + '%', height: d.h + 'px', opacity: d.o,
                      animationDuration: d.t + 's', animationDelay: d.dl + 's' }"></span>
    </div>

    <div v-if="scene === 'snow'" class="sky-snow">
      <span v-for="(f, i) in SNOW_FLAKES" :key="'f' + i" class="sky-flake"
            :style="{ left: f.x + '%', width: f.s + 'px', height: f.s + 'px',
                      animationDuration: f.t + 's', animationDelay: f.dl + 's' }"></span>
    </div>

    <div v-if="scene === 'fog'" class="sky-fog"><span></span><span></span><span></span><span></span></div>
    <div v-if="scene === 'thunder'" class="sky-flash"></div>
  </div>
</template>