<script setup>
import { ref, computed } from 'vue'

/* 气象预警：和风下发（源头 12379），按等级排序，顶部置顶 */
const props = defineProps({
  list: { type: Array, default: () => [] },
})
const open = ref(false)
const top = computed(() => props.list[0] || null)
const rest = computed(() => props.list.slice(1))

function short(t, n = 78) {
  const s = String(t || '').replace(/\s+/g, '')
  return s.length > n ? s.slice(0, n) + '…' : s
}
</script>

<template>
  <section v-if="top" class="wbar" :class="'w-' + top.tone">
    <div class="wb-ic" aria-hidden="true">
      <span class="wb-ring"></span>
      <span class="wb-ring d2"></span>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"
           stroke-linecap="round" stroke-linejoin="round">
        <path d="M12 3.6 21 19.4H3L12 3.6Z" />
        <path d="M12 9.6v4.2" />
        <circle cx="12" cy="16.6" r=".9" fill="currentColor" stroke="none" />
      </svg>
    </div>

    <div class="wb-main" @click="open = !open">
      <div class="wb-top">
        <b>{{ top.type }}</b>
        <i class="wb-lv">{{ top.level }}预警</i>
        <span class="wb-time">{{ top.pub }}</span>
      </div>
      <p class="wb-txt" :class="{ full: open }">{{ open ? top.text : short(top.text) }}</p>
      <div class="wb-foot">
        <span>{{ top.sender }}<template v-if="top.end"> · 有效至 {{ top.end }}</template></span>
        <span v-if="rest.length" class="wb-more">另有 {{ rest.length }} 条 · {{ open ? '收起' : '展开' }}</span>
        <span v-else class="wb-more">{{ open ? '收起' : '详情' }}</span>
      </div>
      <ul v-if="open && rest.length" class="wb-rest">
        <li v-for="w in rest" :key="w.id">
          <i :class="'dot w-' + w.tone"></i>{{ w.title }}<em>{{ w.pub }}</em>
        </li>
      </ul>
    </div>
  </section>
</template>
