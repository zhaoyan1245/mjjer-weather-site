<script setup>
import { ref, onMounted } from 'vue'

const props = defineProps({
  keyword: { type: String, default: '' },
  results: { type: Array, default: () => [] },
  searching: { type: Boolean, default: false }
})
const emit = defineEmits(['update:keyword', 'input', 'pick', 'clear'])

const inputEl = ref(null)

onMounted(() => {
  // 移动端同样直接聚焦，禁缩放后不会引起页面放大
  setTimeout(() => inputEl.value && inputEl.value.focus(), 30)
})

function pathOf(r) {
  if (r.kind === 'spot') {
    const seg = []
    if (r.adm2) seg.push(r.adm2)
    if (r.adm1) seg.push(r.adm1)
    return seg.join(' · ') + (r.elev ? ' · 海拔 ' + r.elev + 'm' : '')
  }
  if (r.kind === 'scenic') {
    const s2 = []
    if (r.adm1) s2.push(r.adm1)
    if (r.adm2 && r.adm2 !== r.adm1) s2.push(r.adm2)
    return (s2.join(' · ') || '景点') + (r.hf ? ' · 景点级预报' : (r.level ? ' · 区县级预报' : ''))
  }
  const seg = []
  if (r.adm1 && r.adm1 !== r.name) seg.push(r.adm1)
  if (r.adm2 && r.adm2 !== r.name && r.adm2 !== r.adm1) seg.push(r.adm2)
  if (!seg.length) return r.intl ? '境外' : '行政区'
  return seg.join(' · ')
}
</script>

<template>
  <div class="search-wrap">
    <div class="searchbar">
      <span class="ic ic-search"></span>
      <input ref="inputEl" type="search" name="q" inputmode="search"
             autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false"
             aria-autocomplete="list" aria-label="搜索城市或景点"
             :value="keyword" @input="$emit('update:keyword', $event.target.value); $emit('input')"
             placeholder="搜索城市/景点，也可直接输拼音 huangshan / hs">
      <button v-if="keyword" class="sb-clear" @click="$emit('clear')">×</button>
    </div>
    <TransitionGroup v-if="keyword.trim()" name="res" tag="div" class="results">
      <template v-for="(r, i) in results" :key="(r.kind || 'city') + r.name + r.id">
        <div v-if="i > 0 && results[i - 1].kind === 'city' && (r.kind === 'scenic' || r.kind === 'spot')" class="res-sep">景点</div>
        <div class="res" :style="{ '--i': i }" @click="$emit('pick', r)">
          <b>{{ r.name }}<i v-if="r.level" class="badge lv">{{ r.level }}</i><i v-else-if="r.kind === 'scenic' && !/景区|风景区$/.test(r.name)" class="badge">景区</i><i v-else-if="r.kind === 'spot'" class="badge">观景点</i></b>
          <small>{{ pathOf(r) }}</small>
        </div>
      </template>
      <div v-if="!searching && !results.length" class="res-empty">没有找到「{{ keyword }}」</div>
    </TransitionGroup>
  </div>
</template>
