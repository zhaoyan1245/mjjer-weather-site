<script setup>
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'

/* 气象预警：和风下发（源头 12379），按等级排序，顶部置顶 */
const props = defineProps({
  list: { type: Array, default: () => [] },
})
const open = ref(false)
const top = computed(() => props.list[0] || null)
const rest = computed(() => props.list.slice(1))

const SHORT_N = 78
function short(t, n = SHORT_N) {
  const s = String(t || '').replace(/\s+/g, '')
  return s.length > n ? s.slice(0, n) + '…' : s
}
/* 折叠入口只在“真的被截断”或“还有别的预警”时出现：
   宽屏一行能放下的短文案点开也没有任何变化，会让按钮看起来是坏的。
   用真实 DOM 溢出判断，兼顾手机窄屏（CSS 两行裁剪）和桌面宽屏。 */
const txtEl = ref(null)
const clipped = ref(false)
function measure() {
  const el = txtEl.value
  if (!el || open.value) return
  clipped.value = el.scrollHeight - el.clientHeight > 2
}
/* 文本本身超过截断阈值时按钮必须常驻，否则收起后短版不再溢出，
   按钮会消失、用户再也展不开。 */
const longText = computed(() => String((top.value && top.value.text) || '').replace(/\s+/g, '').length > SHORT_N)
const canToggle = computed(() => rest.value.length > 0 || longText.value || clipped.value)
watch(open, () => nextTick(measure))
watch(() => (top.value && top.value.text), () => nextTick(measure))
onMounted(() => { measure(); window.addEventListener('resize', measure) })
onBeforeUnmount(() => window.removeEventListener('resize', measure))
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

    <div class="wb-main" :class="{ tog: canToggle }" @click="canToggle && (open = !open)">
      <div class="wb-top">
        <b>{{ top.type }}</b>
        <i class="wb-lv">{{ top.level }}预警</i>
        <span class="wb-time">{{ top.pub }}</span>
      </div>
      <p ref="txtEl" class="wb-txt" :class="{ full: open }">{{ open ? top.text : short(top.text) }}</p>
      <div class="wb-foot">
        <span>{{ top.sender }}<template v-if="top.end"> · 有效至 {{ top.end }}</template></span>
        <button v-if="canToggle" type="button" class="wb-more" :aria-expanded="open"
                @click.stop="open = !open">{{ rest.length ? `另有 ${rest.length} 条 · ${open ? '收起' : '展开'}` : (open ? '收起' : '详情') }}</button>
      </div>
      <ul v-if="open && rest.length" class="wb-rest">
        <li v-for="w in rest" :key="w.id">
          <i :class="'dot w-' + w.tone"></i>{{ w.title }}<em>{{ w.pub }}</em>
        </li>
      </ul>
    </div>
  </section>
</template>
