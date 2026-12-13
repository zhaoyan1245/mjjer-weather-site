<script setup>
import { computed, ref } from 'vue'
import ScenicProfile from './ScenicProfile.vue'
import WeatherIcon from './WeatherIcon.vue'

const props = defineProps({
  data: { type: Object, default: null },
  loading: { type: Boolean, default: false },
  now: { type: Object, default: null },
  /* 刚点下的档位 key（optimistic）：请求回来前先用它点灯，
     否则 4~6 秒里界面还停在旧档，看起来像「点了没反应」 */
  tierKey: { type: String, default: '' },
  tierPending: { type: Boolean, default: false },
  /* 后端 elevAdj 与当前档位不一致：手里这份温度属于别的海拔，先别摆出来 */
  elevStale: { type: Boolean, default: false }
})
const emit = defineEmits(['pick', 'all', 'tier'])

const s = computed(() => (props.data && props.data.scenic) || null)
const sun = computed(() => (props.data && props.data.sun) || null)
const items = computed(() => (props.data && props.data.outlook) || [])
const score = computed(() => (props.data && props.data.score) || 0)
const level = computed(() => (props.data && props.data.level) || '')
const ai = computed(() => (props.data && props.data.ai) || '')
/* 分型：后端给出 lake/mountain/hill/plain，老缓存没有时按 null 处理，
   下面 terrain 仍走 kindOf 兜底，不会因为缺字段就渲染成山地 */
const mode = computed(() => (props.data && props.data.mode) || null)
const isLake = computed(() => !!(mode.value && mode.value.key === 'lake'))
const tagText = computed(() => (isLake.value ? '湖泊模式' : '景观模式'))
/* 游船安全：只有湖泊会有，不进分数，单独一条硬提示 */
const boat = computed(() => (props.data && props.data.boat) || null)
/* 水温与封湖：都没有实测源，是 15 天滑动均温估出来的，界面上如实标「估算」 */
const water = computed(() => (props.data && props.data.water) || null)
const BAND_TEXT = { cold: '冰冷', cool: '偏凉', mild: '舒适', warm: '偏暖', hot: '温热' }
/* 湖温周报：后端在湖泊模式下顺带下发，一周才更新一次，默认收起，不干扰看天气 */
const insight = computed(() => (props.data && props.data.insight) || null)
const insightOpen = ref(false)
const bandText = computed(() => (water.value ? (BAND_TEXT[water.value.band] || '') : ''))
const iceText = computed(() => {
  const w = water.value
  if (!w || w.ice === 'open') return ''
  return w.ice === 'likely' ? '可能封冻' : '边缘结薄冰'
})
/* 口径必须说清楚：15 天滑动均温是常态路径，数据源降级时只剩 3 天，误差更大 */
const waterTitle = computed(() => {
  const w = water.value
  if (!w) return ''
  /* 账本走的是逐日递推，不是均温回归，两句话不能混着说，
     否则用户 hover 看到的解释和实际算法对不上 */
  if (w.book) {
    return `本地湖温账本：按一阶热储模型逐日递推，已积累 ${Number(w.span || 0)} 天，`
      + '水体有热惯性，比按均温估算更贴近真实湖温；目前还没有卫星实测做校准'
  }
  const sp = Number(w.span || w.days || 0)
  if (sp >= 10) return `没有湖面水温实测源，按过去 ${sp} 天滑动均温估算，误差约 ±2~3℃`
  return `数据源降级，只按近 ${sp} 天均温粗估，误差比平时更大`
})

/* 订正说明：后端现在是多源融合（点位实测 / 按海拔重算 / 历史实测偏差 / 分层直减），
   不能再写死「0.65℃/100m」——那句话既不准，也埋掉了算法到底做了什么 */
const fuseNote = computed(() => {
  const n = props.now || {}
  const m = n.elevMode || ''
  if (m === 'cn') {
    /* 光说"采信了哪个站"没用——用户还得自己去中国天气网比一次才知道准不准。
       这里直接给出站点实测值和本站值，一致就写一致，折算就写折算到多少。 */
    const f = n.elevFuse || {}
    const c = f.stCity || '景区站'
    if (f.stTemp == null) return `中国天气网${c}实测（山顶站直接采信）`
    const st = Number(f.stTemp).toFixed(1)
    const mine = n.temp != null ? Number(n.temp).toFixed(1) : null
    const tgt = f.pick != null ? Number(f.pick) : null
    const ref = tgt != null ? tgt : Number(f.stTemp)
    if (mine != null && Math.abs(Number(mine) - ref) < 0.3) {
      return `中国天气网${c} ${st}℃ · 本站 ${mine}℃（一致）`
    }
    return `中国天气网${c} ${st}℃（站 ${f.stElev} m）→ 折算本站 ${ref.toFixed(1)}℃ · 本站 ${mine}℃`
  }
  if (m === 'cn-foot') {
    /* 山脚档：站点实测 + 双站/季节梯度，再把彩云同点位值摆出来。
       以前这一档没有分支，会掉到最后的「按海拔换算」，等于把实测说成了推算。 */
    const f = n.elevFuse || {}
    const st = f.stTemp != null ? Number(f.stTemp).toFixed(1) : null
    const site = f.footStation || '山脚站'
    const grad = f.grad != null ? Number(f.grad) : null
    const gs = f.gradSrc === 'pair' ? '当天双站实测' : '季节表'
    let t = st == null ? `中国天气网${site}站（山脚实测）` : `中国天气网${site}站 ${st}℃`
    if (grad != null) t += ` · 梯度 ${grad}℃/100m（${gs}）`
    if (f.cyGap != null) {
      const cy = (f.cand || []).find((c) => c.k === 'cy')
      if (cy) t += ` · 彩云 ${Number(cy.v).toFixed(1)}℃（差 ${f.cyGap}℃）`
    }
    return t
  }
  if (m === 'station') return '华风山上点位实测 + 分层直减（夜间含冷池修正）'
  if (m === 'delta') return '按实测落差做增量订正'
  if (m === 'fuse-ai') return n.elevNote ? '多源分歧较大，AI 复核：' + n.elevNote : '多源分歧较大，已做 AI 复核'
  if (m === 'fuse' && n.elevNote) return n.elevNote
  if (n.elevBase) return '多源融合（按海拔重算 + 分层直减）'
  return '按海拔换算'
})
const spots = computed(() => (s.value && s.value.spots) || [])
/* 海拔档位：后端下发 elevs（山顶 / 中位数山腰 / 山脚）。
   景区默认口径一直是「代表海拔＝主峰」，泰山 1545m、峨眉山 3079m 都是山顶数，
   游客问「泰山今天多少度」要的其实是红门 250m，两者差 8℃ 以上，所以给三档切换。
   中位数而不是平均值：四姑娘山景点是 [2926,3603,6250]，均值 4260m 会高于代表海拔，
   等于山腰比山顶还冷，中位数 3603m 才说得通。 */
const tiers = computed(() => {
  if (isLake.value || !s.value) return []
  const e = s.value.elevs
  if (!e) return []
  const cur = Number(s.value.elev) || 0
  /* 30 m 容差：后端回的是整数，但山门估算/旧缓存会有几米漂移，
     1 m 硬判会让三档同时熄灭 */
  /* 30 m 容差是为整数化后的漂移准备的；但山脚多入口只差 1~2 m
     （三清山金沙 395、港首 397），用 30 m 会一起点灯，看起来像点错了档 */
  const near = (v, tol = 30) => Math.abs(Number(v) - cur) <= tol
  const mk = (key, label, elev, tip, tol) => ({
    key, label, elev, tip, on: near(elev, tol),
    pend: props.tierPending && props.tierKey === key,
  })
  const arr = [
    mk('summit', '山顶', e.summit, '景区代表海拔，一般是主峰或最高观景点'),
    mk('median', '山腰', e.median, e.midEst
      ? '这个景区没有子景点高程，山腰取山顶与山脚的折中值'
      : '各景点海拔的中位数，不会被单个极端峰拉偏'),
  ]
  /* 山脚入口：一座山可能有好几条上山的口子（三清山金沙/外双溪/港首），
     各自海拔差几百米，气温差好几度，必须分开给，不能只留一个「山脚」。
     以前只有一条兜底数据时，三清山把南清园 1370m 当成了山脚。 */
  const feet = Array.isArray(e.feet) ? e.feet.filter((f) => Number(f.elev) > 0) : []
  const TS = { srtm30: '30m 地形高程取样', manual: '人工核定', dem: 'DEM 网格推算' }
  /* 按钮上放短名：金沙索道下站 → 金沙，柯村游客中心 → 柯村；
     完整名字与来源放进悬停提示，省按钮宽度 */
  const shortOf = (n) => String(n)
    .replace(/索道下站$/, '').replace(/游客中心$/, '').replace(/游客服务中心$/, '')
    .replace(/风景区$/, '').replace(/景区$/, '') || String(n)
  if (feet.length) {
    feet.forEach((f, i) => {
      const tip = [f.name + ' ' + f.elev + 'm', TS[f.src] || '来源未标注']
        .concat(f.note ? [f.note] : []).join(' · ')
      const t = mk('foot:' + i, shortOf(f.name), f.elev, tip, 3)
      t.full = f.name
      arr.push(t)
    })
  } else if (Number(e.footElev) > 0 && Number(e.footElev) !== Number(e.summit)) {
    /* 山脚的可信度分四档：悬停要说清这一档是量出来的还是推出来的 */
    const FOOT_TIP = {
      gap: e.foot ? ('山门·' + e.foot.name + '（人工核定）') : '人工核定的山门',
      db: '库里回填的山脚高程',
      dem: '按地形推算：±9km 网格取 10 分位，误差可达上百米，不是实测山门',
      est: '没有山门也没有地形数据，按景区内最低景点估算',
    }
    const t = mk('foot', '山脚', e.footElev, FOOT_TIP[e.footSrc] || FOOT_TIP.est)
    /* 推算值要看得出来：一个「估」字，避免和核定山门混为一谈 */
    t.est = !!e.footEst
    arr.push(t)
  }
  /* 去重：A 级库里那 2547 个没有子景点高程的景区，山顶/山腰/山脚会算出同一个数，
     不去重会并排出现几个一模一样的按钮，点了也没变化 */
  const seen = new Set()
  const out = arr.filter((t) => {
    const k = Number(t.elev)
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
  /* 当前海拔不在这三档里（旧分享链接里的自定义 elev、山门估算漂移、或后端换了口径），
     三档会同时熄灭，界面就完全说不出「现在看的是哪一档」。
     补一个只读的「自定义」格把当前值摆出来，比留一条全灰的档位条强 */
  if (cur > 0 && !out.some((t) => t.on)) {
    /* 站在具体景点上时，当前海拔就是那个景点的高度（西海大峡谷 1600m），
       它本来就不该等于任何一档。叫「当前点位」比「自定义」准确——
       用户没自定义任何东西，是页面自己走到了这个高度 */
    const atSpot = !!(s.value.spot && s.value.spot !== s.value.name)
    out.push({ key: 'custom', label: atSpot ? '当前点位' : '自定义', elev: cur, ro: true, on: true, pend: false,
      tip: atSpot
        ? '当前看的是具体景点，海拔与三档都不同；点任意一档可回到景区整档'
        : '当前海拔不在这三档内，可能来自旧链接或手动指定的海拔' })
  }
  return out
})
const prof = computed(() => (props.data && props.data.profile) || null)

/* 剖面上的点只有在景区点位表里有坐标时才能跳转，山脚参考点只做展示 */
function onProfPick(p) {
  const hit = spots.value.find((x) => x.name === p.name)
  if (hit) emit('pick', hit)
}

function tone(p) {
  if (p >= 66) return 'hi'
  if (p >= 33) return 'mid'
  return 'lo'
}

/* 地形图标：后端给 kind，老缓存没有时这里按名字兜一层 */
const ICONS = {
  peak:   { d: 'M3 19h18M5 19l6-11 3 5.2 2-3.2 3.6 9', t: '山峰' },
  ridge:  { d: 'M2 18h20M4 18l4-6.5 3 3.2 3-5 6 8.3', t: '山脊' },
  valley: { d: 'M2 19h20M3 19c3-1 4-7 8-7s5 6 8 7', t: '峡谷' },
  water:  { d: 'M3 13c2-2.2 4-2.2 6 0s4 2.2 6 0 4-2.2 6 0M3 18.5c2-2.2 4-2.2 6 0s4 2.2 6 0 4-2.2 6 0', t: '水域' },
  cave:   { d: 'M4 19.5v-6a8 8 0 0 1 16 0v6M9.5 19.5v-3a2.5 2.5 0 0 1 5 0v3', t: '洞穴' },
  site:   { d: 'M3.5 19h17M6.5 19v-6.5M17.5 19v-6.5M3 12.5 12 6l9 6.5', t: '人文' },
  plain:  { d: 'M2 17.5c4-6 8-6 10-2s6 4 10 2', t: '平原' }
}
/* 取数性质角标：实=站点就在这个高度带，推=山腰站按海拔推上来，估=无站纯推算。
   不给角标的话，三个数字在界面上长得一模一样，用户没法判断哪个能信 */
function srcLabel(sp) {
  if (sp.src === 'peak') return '实'
  if (sp.src === 'base') return '推'
  return '估'
}
function srcTip(sp) {
  const pre = sp.note ? sp.note + '\uFF5C' : ''
  if (sp.src === 'peak') return pre + `中国天气网站点实测（约 ${sp.cnElev}m），直接采信`
  if (sp.src === 'base') return pre + `没有峰顶站，按中国天气网 ${sp.cnElev}m 山腰站推到 ${sp.elev}m`
  return pre + '没有可用站点，按海拔梯度推算'
}

/* 水体判定与后端 server/water.js 同一套规则的前端兜底版。
   只在老缓存缺 kind 时用得上，但规则必须一致——
   否则会出现「后端按城市景点算分、前端画了个水波」的矛盾 */
const NO_WATER = ['极地馆', '海洋馆', '海底世界', '水族馆', '水上乐园', '海洋公园', '温泉', '漂流',
  '华清池', '通湖草原', '金湖杨', '观澜湖', '涠洲岛', '海陵岛', '金石滩', '红海滩', '银滩',
  '大角湾', '亚龙湾', '天涯海角', '大峡谷', '乾坤湾', '响沙湾', '江湾']
function isWaterName(n) {
  const s = String(n || '').replace(/[（(][^）)]*[）)]/g, '')
  for (const d of NO_WATER) if (s.indexOf(d) >= 0) return false
  if (/寺|庙|宫|观|祠|塔|院|庵/.test(s) && !/湖/.test(s)) return false
  return /湖|海子|池|湿地|水库/.test(s)
}

function kindOf(name, elev) {
  const n = String(name || '')
  if (/冰川|雪山|雪峰|峰|顶|巅|尖|岭|岳/.test(n)) return 'peak'
  if (/坳|垭|口$|关$/.test(n)) return 'ridge'
  if (/峡谷|大峡谷|谷$|涧|溪/.test(n)) return 'valley'
  if (isWaterName(n)) return 'water'
  if (/泉|瀑/.test(n)) return 'water'
  if (/洞|岩|窟|崖/.test(n)) return 'cave'
  const e = Number(elev) || 0
  if (/镇|村|街|城|寺|庙|宫|楼|阁|台|园|馆|站/.test(n)) return e >= 2500 ? 'ridge' : 'site'
  if (e >= 1200) return 'peak'
  if (e >= 300) return 'ridge'
  return 'plain'
}
const terrain = computed(() => {
  if (!s.value) return null
  return s.value.kind || kindOf(s.value.spot || s.value.name, s.value.elev)
})
const icon = computed(() => ICONS[terrain.value] || ICONS.peak)
const spotKind = (sp) => sp.kind || kindOf(sp.name, sp.elev)

/* 点位实测（多为山下站）与山顶换算值：两个都给，避免被第三方 App 的低海拔数字误导 */
const pair = computed(() => {
  const n = props.now
  if (!n || n.srcTemp == null) return null
  const lo = Number(n.srcTemp)
  /* 湖泊的湖面气温取接口里按湖面海拔重算的格点值，不用「山脚站 → 山顶」那套递推：
     青海湖没有山下站、基准兜底 500 m，递推会把 -9℃ 硬算成 -26℃，差 17℃ 全是虚构 */
  const lakeT = props.data && props.data.now ? props.data.now.temp : null
  const hi = isLake.value && lakeT != null && isFinite(Number(lakeT)) ? Number(lakeT) : Number(n.temp)
  if (!isFinite(lo) || !isFinite(hi) || Math.abs(lo - hi) < 0.6) return null
  return { lo: lo.toFixed(1), hi: hi.toFixed(1), d: Math.abs(lo - hi).toFixed(1) }
})
/* 湖泊不走海拔递推，口径说明也要换，否则会挂着「按海拔重算（基准 500 m）」这种山地说法 */
const pairNote = computed(() => (isLake.value ? '湖面按湖面海拔取格点值' : fuseNote.value))
</script>

<template>
  <section class="sc" :class="{ 'is-lake': isLake }">
    <div class="sc-head">
      <span class="sc-tag">{{ tagText }}</span>
      <b>{{ s ? s.name : '景区' }}</b>
      <span v-if="now && now.icon" class="sc-wi"><WeatherIcon :name="now.icon" animated /></span>
      <span v-if="s && terrain" class="sc-kind" :class="'k-' + terrain" :title="icon.t">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="icon.d"/></svg>
      </span>
      <span v-if="s && s.elev > 0" class="sc-elev">{{ s.elev }} m</span>
      <span v-else-if="s" class="sc-elev sc-elev-na" title="这个点位没有收录海拔，气温不做海拔订正">海拔未收录</span>
      <span class="sc-idx" :class="tone(score)">{{ isLake ? '湖景' : '观景' }} {{ score }} · {{ level }}</span>
    </div>

    <div v-if="tiers.length > 1" class="sc-tier">
      <span class="sc-tier-cap">海拔档</span>
      <button v-for="t in tiers" :key="t.key" class="sc-tier-btn"
              :class="{ on: t.on, pend: t.pend, ro: t.ro }"
              :disabled="t.ro"
              :title="t.tip" @click="!t.on && !t.ro && $emit('tier', t.key, t.elev)">
        {{ t.label }}<i>{{ t.elev }}m</i><em v-if="t.est" class="sc-tier-est" title="推算值，非实测山门">估</em><span v-if="t.pend" class="sc-tier-tick" aria-hidden="true"></span>
      </button>
    </div>

    <div v-if="pair && !elevStale" class="sc-pair">
      <template v-if="!isLake && now.elevMode === 'delta' && now.elevBase">
        <span class="sc-pair-lo">景区基准 {{ now.elevBase }} m 实测 {{ pair.lo }}°</span>
        <i aria-hidden="true">→</i>
        <span class="sc-pair-hi">{{ s && s.elev ? s.elev + ' m 处' : '山脊' }} {{ pair.hi }}°</span>
        <span class="sc-pair-note">{{ pairNote }}，差 {{ pair.d }}℃</span>
      </template>
      <template v-else>
        <span class="sc-pair-lo">{{ isLake ? '城区本站' : '山下点位' }} {{ pair.lo }}°</span>
        <i aria-hidden="true">→</i>
        <span class="sc-pair-hi">{{ isLake ? '湖面' : (s && s.elev ? s.elev + ' m 处' : '山顶') }} {{ pair.hi }}°</span>
        <span class="sc-pair-note">{{ pairNote }}，差 {{ pair.d }}℃</span>
      </template>
    </div>

    <div v-if="spots.length" class="sc-spots">
      <button class="sc-spot sc-all" :class="{ on: s && !s.spot }" title="回到整个景区的汇总预报"
              @click="$emit('all')">
        <span class="sc-sp-ico k-overview">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 18h18v1.6H3zM5 16.4l3.6-6.2 2.4 3.2 3-5 3.4 8z"/></svg>
        </span>整个景区<i v-if="s && s.baseElev">{{ s.baseElev }}m</i>
      </button>
      <button v-for="sp in spots" :key="sp.name" class="sc-spot"
              :class="{ on: s && sp.name === s.spot }" :title="srcTip(sp)"
              @click="$emit('pick', sp)">
        <span class="sc-sp-ico" :class="'k-' + spotKind(sp)">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="(ICONS[spotKind(sp)] || ICONS.peak).d"/></svg>
        </span>{{ sp.name }}<i>{{ sp.elev }}m</i>
        <em v-if="sp.src" class="sc-src" :class="'src-' + sp.src">{{ srcLabel(sp) }}</em>
      </button>
    </div>

    <ScenicProfile v-if="prof" :prof="prof" :cur-elev="(s && s.elev) || 0" @pick="onProfPick" />

    <div v-if="sun" class="sc-sun">
      <div class="sun-cell">
        <span>日出</span><b>{{ sun.rise }}</b><small>{{ sun.dawn }} 天亮</small>
      </div>
      <div class="sun-cell">
        <span>日落</span><b>{{ sun.set }}</b><small>{{ sun.dusk }} 天黑</small>
      </div>
      <div class="sun-cell wide gold">
        <span>黄金时刻</span><b>{{ sun.gSet[0] }}–{{ sun.gSet[1] }}</b><small>清晨 {{ sun.gRise[0] }}–{{ sun.gRise[1] }}</small>
      </div>
      <div class="sun-cell wide blue">
        <span>蓝调时刻</span><b>{{ sun.bSet[0] }}–{{ sun.bSet[1] }}</b><small>清晨 {{ sun.bRise[0] }}–{{ sun.bRise[1] }}</small>
      </div>
      <div class="sun-cell day">
        <span>白昼 {{ sun.dayLenText }}</span>
        <b class="sm">正午太阳高度 {{ sun.maxAlt }}°</b>
        <small>海拔订正：日出提前约 {{ Math.round(sun.dip * 4) }} 分钟</small>
      </div>
    </div>

    <div v-if="boat" class="sc-boat" :class="'b-' + boat.level">
      <span class="boat-ico" aria-hidden="true">
        <svg viewBox="0 0 24 24"><path d="M3.5 15.2h17l-2.3 3.6H5.8zM7.6 15.2V8.2h3.4l3 7M11 11.6h3.6"/></svg>
      </span>
      <span class="boat-txt">{{ boat.note }}</span>
      <span class="boat-num">峰值 {{ boat.maxWind }} 级 · {{ boat.at }}</span>
    </div>

    <div v-if="water" class="sc-water">
      <span class="w-ico" aria-hidden="true">
        <svg viewBox="0 0 24 24"><path d="M12 3.5c3.2 4 5.4 6.9 5.4 9.6a5.4 5.4 0 0 1-10.8 0c0-2.7 2.2-5.6 5.4-9.6z"/></svg>
      </span>
      <span class="w-txt">湖面水温约 <b>{{ water.est }}℃</b></span>
      <em class="w-band" :class="'b-' + water.band">{{ bandText }}</em>
      <span v-if="iceText" class="w-ice" :class="'i-' + water.ice">{{ iceText }}</span>
      <small class="w-tag" :title="waterTitle" :class="{ 'w-rough': water.approx, 'w-book': water.book }">{{ water.book ? '账本' : '估算' }}</small>
    </div>

    <div class="sc-out">
      <div v-for="it in items" :key="it.key" class="ou">
        <span class="ou-l">{{ it.label }}</span>
        <span class="ou-bar"><i :class="tone(it.p)" :style="{ width: Math.max(3, it.p) + '%' }"></i></span>
        <b class="ou-p">{{ it.p }}%</b>
        <small class="ou-n">{{ it.note }}</small>
      </div>
    </div>

    <p v-if="!items.length && loading" class="sc-empty">正在计算日出与景观条件…</p>

    <div v-if="ai" class="sc-ai"><span class="ai-badge">AI</span>{{ ai }}</div>

    <div v-if="isLake && insight" class="sc-insight">
      <div class="si-head" @click="insightOpen = !insightOpen">
        <span class="si-badge">周报</span>
        <span class="si-line">{{ insight.summary }}</span>
        <span class="si-more">{{ insightOpen ? '收起' : '详情' }}</span>
      </div>
      <div v-if="insightOpen" class="si-body">
        <p v-for="(p, i) in insight.points" :key="'p' + i">{{ p }}</p>
        <p v-for="(a, i) in insight.alerts" :key="'a' + i" class="si-alert">{{ a }}</p>
        <small>{{ insight.at }} · {{ insight.source === 'ark' ? '豆包分析' : '本地汇总' }}</small>
      </div>
    </div>
  </section>
</template>