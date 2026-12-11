<script setup>
import { ref, computed } from 'vue'

const props = defineProps({
  city: { type: String, default: '' },
  loc: { type: String, default: '' },
  lat: { type: [String, Number], default: '' },
  lon: { type: [String, Number], default: '' },
  name: { type: String, default: '' },
  scenic: { type: [String, Boolean], default: '' },
  hf: { type: String, default: '' },
  elev: { type: [String, Number], default: 0 }
})
defineEmits(['close'])

const email = ref('')
const wantAlert = ref(true)
const wantWarn = ref(true)
/* 景区专属：只在真的值得上山时才发信 */
const wantHike = ref(true)
const busy = ref(false)
const msg = ref('')
const err = ref('')
/* 后端说「这个地点你已经订过」时放这里，配一个「仍然订阅」的按钮 */
const dup = ref('')

const place = computed(() => props.name || props.city || '当前地点')
const valid = computed(() => /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email.value.trim()))

/* 景区才显示「上山窗口」：props.scenic 可能是布尔或 '1'，也可能没传，
   所以再用海拔兜一层（有海拔基本就是山地景区） */
const isScenic = computed(() => {
  const s = props.scenic
  if (s === true || s === '1' || s === 'true') return true
  if (s === false || s === '0' || s === '' || s == null) return Number(props.elev) > 0
  return true
})

async function submit(force) {
  if (!valid.value) { err.value = '邮箱格式看起来不太对'; return }
  if (!props.loc) { err.value = '当前位置还没确定，稍后再试'; return }
  busy.value = true; err.value = ''; msg.value = ''
  if (force !== true) dup.value = ''
  try {
    const body = new URLSearchParams({
      email: email.value.trim(),
      location: props.loc,
      lat: String(props.lat || ''),
      lon: String(props.lon || ''),
      name: props.name || props.city || '',
      scenic: props.scenic === true || props.scenic === '1' || props.scenic === 'true' ? '1' : '0',
      hf: props.hf || '',
      alert: wantAlert.value ? '1' : '0',
      warn: wantWarn.value ? '1' : '0',
      hike: isScenic.value && wantHike.value ? '1' : '0',
      elev: String(props.elev || ''),
      force: force === true ? '1' : '0'
    })
    const r = await fetch('/api?subscribe=1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    })
    const d = await r.json()
    if (d.code === '200' && d.dup) {
      // 过去一段时间订过同一地点：不入队、不发信，只提示
      dup.value = d.msg || '这个地点你之前订阅过'
      msg.value = ''
    } else if (d.code === '200') {
      msg.value = d.msg || '确认邮件已发送，请查收（含垃圾箱）'
      email.value = ''
      dup.value = ''
    } else {
      err.value = d.msg || '订阅失败，稍后再试'
    }
  } catch (e) {
    err.value = '网络不太顺，稍后再试'
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="about mail">
    <h2>邮件提醒</h2>
    <p class="mail-lead">
      把邮箱留下，<strong>{{ place }}</strong> 的天气要变，或者气象台发了预警，就送到你信箱里。每天早上 07:00 还会有一封「今天怎么样」的早安简报。<template v-if="isScenic">景区还能反过来：只在明早适合上山的那天才提醒你。</template>
    </p>

    <div class="mail-box">
      <label class="mail-lab">邮箱地址</label>
      <input v-model="email" class="mail-input" type="email" inputmode="email"
             placeholder="you@example.com" autocomplete="email" :disabled="busy">

      <div class="mail-opts">
        <label v-if="isScenic" class="mail-opt hike" :class="{ on: wantHike }">
          <input v-model="wantHike" type="checkbox">
          <span class="dot"></span>
          <span class="ot">
            <b>明早值得上山就叫我</b>
            <i>不是每天推：算出一个降水小、气温扛得住的清晨窗口才发；云海或日出概率够高时加分提前叫</i>
          </span>
        </label>
        <label class="mail-opt" :class="{ on: wantAlert }">
          <input v-model="wantAlert" type="checkbox">
          <span class="dot"></span>
          <span class="ot">
            <b>天气突变</b>
            <i>骤降 6℃、转雪、大风、能见度骤降</i>
          </span>
        </label>
        <label class="mail-opt" :class="{ on: wantWarn }">
          <input v-model="wantWarn" type="checkbox">
          <span class="dot"></span>
          <span class="ot">
            <b>官方预警</b>
            <i>气象台发布的黄色及以上预警</i>
          </span>
        </label>
      </div>

      <button class="mail-btn" :disabled="busy || !valid" @click="submit">
        {{ busy ? '发送中…' : '订阅提醒' }}
      </button>

      <p v-if="msg" class="mail-msg ok">{{ msg }}</p>
      <p v-if="err" class="mail-msg bad">{{ err }}</p>
      <div v-if="dup" class="mail-msg dup">
        <p class="dup-t">{{ dup }}</p>
        <button class="dup-btn" type="button" :disabled="busy" @click="submit(true)">
          {{ busy ? '发送中…' : '仍然订阅' }}
        </button>
      </div>
    </div>

    <ul class="mail-facts">
      <li>先收到一封确认邮件，点开链接才生效</li>
      <li>一个邮箱最多订阅 3 个地点，同一地点 6 小时内最多一封</li>
      <li>不群发、不推广，每封邮件底部都能一键退订</li>
    </ul>

    <button class="about-back" @click="$emit('close')">返回天气</button>
  </section>
</template>
