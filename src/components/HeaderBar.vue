<script setup>
import SearchBox from './SearchBox.vue'
import RecentMenu from './RecentMenu.vue'
import { computed } from 'vue'
import { mailOn } from '../lib/mbkey.js'

const props = defineProps({
  city: { type: String, default: '' },
  level: { type: String, default: '' },
  updated: { type: String, default: '--:--' },
  loading: { type: Boolean, default: false },
  searchOpen: { type: Boolean, default: false },
  keyword: { type: String, default: '' },
  results: { type: Array, default: () => [] },
  searching: { type: Boolean, default: false },
  recents: { type: Array, default: () => [] },
  curLoc: { type: String, default: '' },
  trail: { type: Array, default: () => [] },
  canBack: { type: Boolean, default: false },
  aboutOpen: { type: Boolean, default: false },
  ledgerOpen: { type: Boolean, default: false },
  offline: { type: Boolean, default: false },
  mailOpen: { type: Boolean, default: false },
  cmpOpen: { type: Boolean, default: false },
  nationOpen: { type: Boolean, default: false },
  locMode: { type: String, default: '' },
  /* 当前命中的天气源名称，及其区县站兜底标记 */
  srcLabel: { type: String, default: '' },
  scenicFallback: { type: Boolean, default: false }
})
defineEmits(['toggle-search', 'locate', 'update:keyword', 'search-input', 'pick', 'clear', 'back', 'home', 'about', 'mail', 'compare', 'share', 'nation', 'pick-recent', 'remove-recent', 'clear-recent'])

/* 顶部并排展示的天气源名；区县站兜底时附短后缀，缓存状态由离线文案另行说明。
   彩云不标「区县站」：它给的是格点/点位值（景区点位带 DEM 订正），标成区县站
   会让人以为数据来自山下城区。 */
const srcName = computed(() => {
  const label = props.srcLabel || '和风天气'
  const cityStation = label.indexOf('彩云') < 0
  return props.scenicFallback && cityStation ? label + '（区县站）' : label
})
</script>

<template>
  <div class="brandbar">
    <slot name="back"></slot>
    <span class="logo"><i></i></span><span>MJJer-AI 天气预报</span>
    <slot name="dock"></slot>
  </div>

  <nav v-if="trail && trail.length" class="crumb" aria-label="层级">
    <template v-for="(t, i) in trail" :key="i">
      <span v-if="i" class="sep">›</span>
      <span class="c" :class="{ last: i === trail.length - 1 }">{{ t }}</span>
    </template>
    <span v-if="srcLabel && !aboutOpen && !cmpOpen && !mailOpen && !nationOpen && !ledgerOpen" class="crumb-src">使用的天气源：<b class="cs-name">{{ srcName }}</b></span>
  </nav>

  <div v-if="!aboutOpen && !cmpOpen && !mailOpen && !nationOpen && !ledgerOpen" class="top">
    <div class="place">
      <h1>{{ city }}<i v-if="level" class="lv-tag">{{ level }}</i></h1>
      <p><template v-if="offline">离线 · {{ updated }} 的数据</template><template v-else>{{ updated }} 更新</template><span v-if="locMode === 'ip'" class="loc-badge" title="GPS 未就绪，已按网络位置定位">网络定位</span></p>
    </div>
    <div class="acts">
      <slot name="fav"></slot>
      <RecentMenu :items="recents" :cur="curLoc"
                  @pick="$emit('pick-recent', $event)"
                  @remove="$emit('remove-recent', $event)"
                  @clear="$emit('clear-recent')" />
      <button class="icon-btn" :class="{ on: searchOpen }" title="搜索地点" @click="$emit('toggle-search')">
        <span class="ic ic-search"></span>
      </button>
      <button class="icon-btn" :class="{ spin: loading }" title="重新定位" @click="$emit('locate')">
        <span class="ic ic-locate"></span>
      </button>
    </div>
  </div>

  <Transition name="drop">
  <SearchBox v-if="searchOpen" :keyword="keyword" :results="results" :searching="searching"
             @update:keyword="$emit('update:keyword', $event)"
             @input="$emit('search-input')"
             @pick="$emit('pick', $event)"
             @clear="$emit('clear')" />
  </Transition>
</template>
