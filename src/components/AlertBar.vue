<script setup>
import { computed } from 'vue'

/* 突变提醒：只用现成的 fused 逐小时（t / pop / text），不发新请求。
   三条规则取最早发生的一条，避免堆成一堵墙。 */
const props = defineProps({
  hours: { type: Array, default: () => [] },
})

const ev = computed(() => {
  const hs = (props.hours || []).slice(0, 13)
  if (hs.length < 3) return null

  /* 1. 转雪（山上有雪比“几度”重要得多） */
  for (let i = 1; i < hs.length; i++) {
    const t = hs[i].text || ''
    const p = hs[i - 1].text || ''
    if (/雪/.test(t) && !/雪/.test(p)) {
      return { k: 'snow', tone: 's', at: hs[i].time, txt: `${hs[i].time} 前后转雪，路面易结冰` }
    }
  }

  /* 2. 一小时降温 ≥3℃，或 6 小时内累计 ≥6℃ */
  for (let i = 1; i < hs.length; i++) {
    const d = hs[i].t - hs[i - 1].t
    if (d <= -3) {
      return { k: 'cold', tone: 'c', at: hs[i].time, txt: `${hs[i].time} 起一小时降 ${Math.abs(Math.round(d))}℃，注意添衣` }
    }
  }
  for (let i = 1; i < hs.length; i++) {
    const j = Math.min(hs.length - 1, i + 5)
    const d = hs[j].t - hs[i].t
    if (d <= -6) {
      return { k: 'cold', tone: 'c', at: hs[i].time, txt: `${hs[i].time} 后 6 小时持续降温约 ${Math.abs(Math.round(d))}℃` }
    }
  }

  /* 3. 降水概率从低档跳到高档 */
  for (let i = 1; i < hs.length; i++) {
    const a = hs[i - 1].pop, b = hs[i].pop
    if (a != null && b != null && a < 20 && b >= 60) {
      return { k: 'rain', tone: 'r', at: hs[i].time, txt: `${hs[i].time} 起降水概率升到 ${b}%，出门带伞` }
    }
  }

  /* 4. 升温（冬日反常回暖常伴大风） */
  for (let i = 1; i < hs.length; i++) {
    const d = hs[i].t - hs[i - 1].t
    if (d >= 5) return { k: 'warm', tone: 'w', at: hs[i].time, txt: `${hs[i].time} 起一小时升温 ${Math.round(d)}℃` }
  }
  return null
})
</script>

<template>
  <div v-if="ev" class="alert" :class="'t-' + ev.tone">
    <i class="alert-i"></i>
    <span class="alert-t">{{ ev.txt }}</span>
    <span class="alert-n">未来 12 小时</span>
  </div>
</template>
