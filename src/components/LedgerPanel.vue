<script setup>
/* 准确率看板：每天把各家对当天的日高低温存一份，第二天用 OM 再分析实况对账。
   主指标是「±2℃ 命中率」——当天最高温和最低温都在 2℃ 内算报对，比 MAE 更像人话；
   MAE 缩成小字放在下面，用来解释到底差了多少。 */
import { ref, onMounted, computed } from 'vue'

defineEmits(['close'])

const led = ref(null)
const ledErr = ref('')
const loading = ref(false)

const SRC_NAME = { qw: '和风', om: 'Open-Meteo', hf: '华风', caiyun: '彩云', uapi: 'UApiPro', nmc: '中央气象台' }

async function load() {
  loading.value = true
  ledErr.value = ''
  try {
    const r = await fetch('/api?ledger=1&t=' + Date.now())
    const d = await r.json()
    if (d && d.code === '200') led.value = d
    else ledErr.value = '看板暂时取不到'
  } catch (e) {
    ledErr.value = '网络不太顺，看板没加载出来'
  } finally {
    loading.value = false
  }
}
onMounted(load)

const ready = computed(() => !!(led.value && led.value.total >= 3))

/* 全站平均准确度：按各地点各源的有效样本加权，避免样本少的地点把均值拉偏 */
const overall = computed(() => {
  const ps = (led.value && led.value.places) || []
  const out = {}
  for (const s of (led.value && led.value.srcs) || []) {
    let hit = 0, n = 0
    for (const p of ps) {
      const c = p.cells && p.cells[s]
      if (!c || !c.n) continue
      hit += c.hit || 0
      n += c.n
    }
    out[s] = n ? Math.round((hit / n) * 100) : null
  }
  return out
})

/* 这一行的基准是不是山顶站实测（非 0 才标「站」徽标） */
function stnOf(p) {
  let n = 0
  for (const s of (led.value && led.value.srcs) || []) {
    const c = p.cells && p.cells[s]
    if (c && c.stn) n = Math.max(n, c.stn)
  }
  return n
}
function stnTitle(p) {
  let stn = 0, omn = 0
  for (const s of (led.value && led.value.srcs) || []) {
    const c = p.cells && p.cells[s]
    if (!c) continue
    stn = Math.max(stn, c.stn || 0)
    omn = Math.max(omn, c.omn || 0)
  }
  return '基准：山顶站实测 ' + stn + ' 天 / 模式再分析 ' + omn + ' 天'
}

/* 每个地点最准的那家：先看准确度，相同再看 MAE */
function bestOf(p) {
  let best = '', acc = null, mae = Infinity
  for (const s of (led.value && led.value.srcs) || []) {
    const c = p.cells && p.cells[s]
    if (!c || c.acc == null) continue
    const m = (c.maeMax || 0) + (c.maeMin || 0)
    if (acc == null || c.acc > acc || (c.acc === acc && m < mae)) { acc = c.acc; best = s; mae = m }
  }
  return { src: best, acc }
}

/* 所有地点里平均准确度最高的源 */
const leader = computed(() => {
  const o = overall.value
  let v = -1
  const names = []
  for (const s of Object.keys(o)) {
    if (o[s] == null) continue
    if (o[s] > v) { v = o[s]; names.length = 0; names.push(s) }
    else if (o[s] === v) names.push(s)
  }
  /* 并列就都写出来，不随便挑一个当冠军 */
  const label = names.map((s) => SRC_NAME[s] || s).join(' / ')
  return { src: names[0] || '', label, acc: v >= 0 ? v : null }
})

const meanAcc = computed(() => {
  const vals = Object.keys(overall.value).map((k) => overall.value[k]).filter((v) => v != null)
  if (!vals.length) return null
  return Math.round(vals.reduce((a, b) => a + b, 0) / vals.length)
})

/* ---------------- 近 90 天走势 ----------------
   后端每天为每个源存一行 [命中天数, 结算天数]，这里只换算成百分比画线。
   某天没有数据就留 null，让线断开——不拿 0% 去糊一段假的急跌。 */
const SRC_COLOR = { qw: '#6ee7a8', om: '#7fb8ff', caiyun: '#a78bfa', uapi: '#ffd166', nmc: '#f97362' }

const trendRows = computed(() => {
  const t = (led.value && led.value.trend) || []
  return Array.isArray(t) ? t.filter((r) => r && r.date) : []
})

const chart = computed(() => {
  const rows = trendRows.value
  if (rows.length < 2) return null
  const W = 320, H = 104, pl = 4, pr = 4, pt = 10, pb = 18
  const iw = W - pl - pr
  const ih = H - pt - pb
  const X = (i) => pl + (i / (rows.length - 1)) * iw
  const Y = (v) => pt + (1 - v / 100) * ih
  const srcs = (led.value && led.value.srcs) || []
  const lines = srcs.map((s) => {
    const segs = []
    let cur = []
    rows.forEach((r, i) => {
      const v = r[s]
      if (v == null) {
        /* 单点连不成线，丢掉；两点以上才画 */
        if (cur.length > 1) segs.push(cur)
        cur = []
        return
      }
      cur.push([X(i), Y(v)])
    })
    if (cur.length > 1) segs.push(cur)
    return {
      s,
      d: segs.map((g) => g.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ')),
    }
  })
  return {
    W, H, lines,
    first: rows[0].date,
    last: rows[rows.length - 1].date,
    n: rows.length,
    grid: [0, 50, 100],
    gY: (g) => pt + (1 - g / 100) * ih,
  }
})

/* 每个源最近一次有数的准确度，放在图例上当「现在多少」 */
function lastVal(s) {
  const rows = trendRows.value
  for (let i = rows.length - 1; i >= 0; i--) {
    const v = rows[i][s]
    if (v != null) return v + '%'
  }
  return '—'
}

const updText = computed(() => {
  const t = led.value && led.value.updated
  if (!t) return '尚未开始记账'
  const d = new Date(t)
  const p = (x) => String(x).padStart(2, '0')
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${p(d.getHours())}:${p(d.getMinutes())}`
})

function tone(acc) {
  if (acc == null) return ''
  if (acc >= 85) return 'good'
  if (acc >= 70) return 'mid'
  return 'low'
}
function maeText(c) {
  if (!c || !c.n || c.maeMax == null) return ''
  return c.maeMax.toFixed(1) + ' / ' + c.maeMin.toFixed(1)
}
</script>

<template>
  <section class="lg">
    <h2>准确率看板</h2>
    <p class="lg-lead">
      每天把各家对当天的日高低温存一份，第二天用 Open-Meteo 的再分析实况对账。
      准确度按 <b>±2℃ 命中率</b>算：当天最高温、最低温都在 2℃ 内才算报对，比平均误差更像人话。
      华风免费档没有逐日接口；UApiPro 只有城市点位，山头那一列因此留空。
    </p>

    <div class="lg-sum">
      <div class="lg-k">
        <b>{{ led ? led.total : '—' }}</b><span>样本天数</span>
      </div>
      <div class="lg-k">
        <b :class="'tone-' + tone(meanAcc)">{{ meanAcc != null ? meanAcc + '%' : '—' }}</b><span>平均准确度</span>
      </div>
      <div class="lg-k">
        <b :class="'tone-' + tone(leader.acc)">{{ leader.label || '—' }}</b>
        <span>当前最准确度 {{ leader.acc != null ? leader.acc + '%' : '—' }}</span>
      </div>
      <div class="lg-k"><b class="sm">{{ updText }}</b><span>最近结算</span></div>
    </div>

    <p v-if="ledErr" class="lg-tip">{{ ledErr }}</p>
    <p v-else-if="led && !ready" class="lg-tip">
      刚开始记账，目前只有 {{ led.total }} 天样本，攒到 3 天以上再下结论。
    </p>

    <div v-if="led" class="lg-wrap">
      <table class="lg-tb">
        <thead>
          <tr>
            <th class="pl">地点</th>
            <th v-for="s in led.srcs" :key="s">{{ SRC_NAME[s] || s }}</th>
            <th class="best">准确度</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="p in led.places" :key="p.place">
            <td class="pl">{{ p.place }}<i v-if="p.scenic">山</i><i v-if="stnOf(p)" class="st" :title="stnTitle(p)">站</i></td>
            <td v-for="s in led.srcs" :key="s" :class="{ win: bestOf(p).src === s }">
              <div v-if="p.cells[s] && p.cells[s].acc != null" class="acc" :class="tone(p.cells[s].acc)">
                <b>{{ p.cells[s].acc }}%</b>
                <span class="bar"><i :style="{ width: p.cells[s].acc + '%' }"></i></span>
                <span class="mae">{{ maeText(p.cells[s]) }}℃</span>
              </div>
              <span v-else class="dash">—</span>
            </td>
            <td class="best">
              <div v-if="bestOf(p).acc != null" class="acc big" :class="tone(bestOf(p).acc)">
                <b>{{ bestOf(p).acc }}%</b>
                <span class="bar"><i :style="{ width: bestOf(p).acc + '%' }"></i></span>
                <span class="mae">{{ SRC_NAME[bestOf(p).src] || bestOf(p).src }}</span>
              </div>
              <span v-else class="dash">—</span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- 近 90 天走势：把「今天多少」延长成「一直是多少」 -->
    <div v-if="chart" class="lg-tr">
      <div class="lg-tr-h">
        <span class="lg-tr-t">近 90 天准确度走势</span>
        <span class="lg-tr-n">{{ chart.n }} 天有数据</span>
      </div>

      <div class="lg-tr-lg">
        <span v-for="s in (led.srcs || [])" :key="'lg' + s" class="lg-tr-i">
          <i :style="{ background: SRC_COLOR[s] || '#fff' }"></i>{{ SRC_NAME[s] || s }}<b>{{ lastVal(s) }}</b>
        </span>
      </div>

      <svg class="lg-chart" :viewBox="`0 0 ${chart.W} ${chart.H}`" preserveAspectRatio="none"
           role="img" :aria-label="`各数据源近 90 天准确度走势，${chart.first} 至 ${chart.last}`">
        <line v-for="g in chart.grid" :key="'grid' + g" x1="4" :x2="chart.W - 4"
              :y1="chart.gY(g)" :y2="chart.gY(g)"
              stroke="rgba(255,255,255,.15)" stroke-width="1" vector-effect="non-scaling-stroke" />
        <path v-for="ln in chart.lines" :key="'ln' + ln.s" :d="ln.d" fill="none"
              :stroke="SRC_COLOR[ln.s] || '#fff'" stroke-width="1.8"
              stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke" />
      </svg>

      <div class="lg-tr-x">
        <span>{{ chart.first.slice(5) }}</span>
        <span class="lg-tr-y">满格 100%</span>
        <span>{{ chart.last.slice(5) }}</span>
      </div>
    </div>

    <p v-if="led" class="lg-note">
      口径：{{ led.rule }}。基准：{{ led.basis }}。单元格下方小字为最高温 / 最低温的平均绝对误差（MAE，℃）。带「站」的地点表示该行已用山顶站实测对账。
    </p>

    <div class="lg-act">
      <button class="lg-btn" :disabled="loading" @click="load">{{ loading ? '读取中…' : '刷新看板' }}</button>
      <button class="lg-btn ghost" @click="$emit('close')">返回天气</button>
    </div>
  </section>
</template>

<style scoped>
.lg { padding-bottom: 8px; }
.lg-lead { font-size: 13px; line-height: 1.85; color: rgba(255, 255, 255, .66); margin: 0 0 14px; }
.lg-lead b { color: rgba(255, 255, 255, .88); font-weight: 600; }

.lg-sum { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin: 0 0 14px; }
.lg-k { padding: 10px 11px; border-radius: 12px; border: 1px solid rgba(255, 255, 255, .1);
  background: rgba(255, 255, 255, .045); display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.lg-k b { font-size: 17px; color: rgba(255, 255, 255, .93); font-weight: 650; letter-spacing: -.01em; }
.lg-k b.sm { font-size: 12.5px; font-weight: 600; color: rgba(255, 255, 255, .8); white-space: nowrap;
  overflow: hidden; text-overflow: ellipsis; }
.lg-k span { font-size: 11px; color: rgba(255, 255, 255, .45); }

.tone-good { color: #6ee7a8 !important; }
.tone-mid { color: #ffd166 !important; }
.tone-low { color: #ff9b7a !important; }

.lg-tip { font-size: 12.5px; color: #ffd166; margin: 0 0 12px; }

.lg-wrap { overflow-x: auto; border-radius: 12px; border: 1px solid rgba(255, 255, 255, .12); }
.lg-tb { width: 100%; border-collapse: collapse; font-size: 13px; }
.lg-tb th, .lg-tb td { padding: 9px 10px; text-align: center; vertical-align: middle; }
.lg-tb th { font-size: 12px; font-weight: 600; color: rgba(255, 255, 255, .55); background: rgba(255, 255, 255, .05); }
.lg-tb th.pl, .lg-tb td.pl { text-align: left; white-space: nowrap; }
.lg-tb td { color: rgba(255, 255, 255, .86); border-top: 1px solid rgba(255, 255, 255, .07); }
.lg-tb td.pl { color: rgba(255, 255, 255, .78); }
.lg-tb td.pl i { font-style: normal; font-size: 10px; margin-left: 5px; padding: 0 5px; border-radius: 6px;
  color: #9ad6ff; background: rgba(154, 214, 255, .14); }
.lg-tb td.pl i.st { color: #b8e986; background: rgba(184, 233, 134, .14); }
.lg-tb th.best, .lg-tb td.best { border-left: 1px solid rgba(255, 255, 255, .07); }
.lg-tb .win { background: rgba(255, 255, 255, .03); }

/* 准确度：数字 + 进度条 + MAE 小字 */
.acc { display: flex; flex-direction: column; align-items: center; gap: 3px; min-width: 56px; }
.acc b { font-size: 13px; font-weight: 650; color: rgba(255, 255, 255, .92); line-height: 1; }
.acc .bar { display: block; width: 46px; height: 3px; border-radius: 2px; background: rgba(255, 255, 255, .12); overflow: hidden; }
.acc .bar i { display: block; height: 100%; border-radius: 2px; background: rgba(255, 255, 255, .5); }
.acc .mae { font-size: 10px; color: rgba(255, 255, 255, .38); line-height: 1; }
.acc.good b { color: #6ee7a8; }
.acc.good .bar i { background: #34d399; }
.acc.mid b { color: #ffd166; }
.acc.mid .bar i { background: #f0b429; }
.acc.low b { color: #ff9b7a; }
.acc.low .bar i { background: #f87171; }

/* 右侧汇总列宽一些，进度条也长一些 */
.acc.big { min-width: 78px; }
.acc.big b { font-size: 14.5px; }
.acc.big .bar { width: 64px; height: 4px; }

.dash { color: rgba(255, 255, 255, .28); }

/* 近 90 天走势 */
.lg-tr { margin: 4px 0 14px; padding: 11px 12px 9px; border-radius: 12px;
  border: 1px solid rgba(255, 255, 255, .1); background: rgba(255, 255, 255, .04); }
.lg-tr-h { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
.lg-tr-t { font-size: 12.5px; font-weight: 600; color: rgba(255, 255, 255, .82); }
.lg-tr-n { font-size: 11px; color: rgba(255, 255, 255, .4); }
.lg-tr-lg { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-bottom: 6px; }
.lg-tr-i { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: rgba(255, 255, 255, .56); }
.lg-tr-i i { width: 8px; height: 8px; border-radius: 50%; flex: 0 0 auto; }
.lg-tr-i b { font-weight: 600; color: rgba(255, 255, 255, .86); }
.lg-chart { display: block; width: 100%; height: 104px; }
.lg-tr-x { display: flex; justify-content: space-between; gap: 8px; margin-top: 3px;
  font-size: 10.5px; color: rgba(255, 255, 255, .34); }
.lg-tr-y { color: rgba(255, 255, 255, .28); }

@media (max-width: 560px) {
  .lg-chart { height: 92px; }
}

.lg-note { font-size: 11.5px; line-height: 1.75; color: rgba(255, 255, 255, .42); margin: 9px 0 16px; }

.lg-act { display: flex; gap: 10px; }
.lg-btn { flex: 1; height: 40px; border-radius: 11px; cursor: pointer; color: #fff; font: inherit; font-size: 13.5px;
  border: 1px solid rgba(255, 255, 255, .18); background: rgba(255, 255, 255, .1); }
.lg-btn.ghost { background: transparent; color: rgba(255, 255, 255, .72); }
.lg-btn:disabled { opacity: .5; cursor: default; }
.lg-btn:active { transform: translateY(1px); }

@media (max-width: 560px) {
  .lg-sum { grid-template-columns: repeat(2, 1fr); }
  .lg-tb th, .lg-tb td { padding: 8px 6px; font-size: 12px; }
  .acc { min-width: 46px; }
  .acc .bar { width: 38px; }
  .acc.big .bar { width: 46px; }
}
</style>