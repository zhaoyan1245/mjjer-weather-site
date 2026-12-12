/* 天地图瓦片记账与熔断。
   瓦片是浏览器直连 tianditu.gov.cn 的，服务端一条请求都看不到，
   所以由前端逐片计数、攒一批报一次（POST /api?tilehit=1），后端累计进 usage.json，
   后台看板「天地图」那一行的今日数就是这个数。

   两条退让线：
   1) 用量逼近上限（后端 returning full，85%~95% 之间）→ 写 localStorage 记住当天，
      当天再打开首页/全国页直接走高德，第二天日期一对不上就自动恢复；
   2) 瓦片连续报错（多半是配额打到 429）→ 本页立刻切高德，并且只锁这次会话。
      不写 localStorage 是因为网络瞬断也会连报错误，误判成"配额用尽"会白白放弃一天。 */
import { ref, computed, watch } from 'vue'
import { tdTk, tdUsed, tdLimit } from './mbkey.js'

let batch = 0
let timer = null

const DAY = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)

/* 当天是否已被判为"配额用尽"（跨天自动失效） */
export function tdBlocked() {
  try { return localStorage.getItem('tdBlock') === DAY() } catch (e) { return false }
}

export function blockTd() {
  try { localStorage.setItem('tdBlock', DAY()) } catch (e) { /* 无痕模式下写不了，靠本次会话内存标记 */ }
}

/* 还能不能用天地图：有 key、没被锁、今日用量没逼近上限 */
export const tdAvail = ref(true)
watch([tdUsed, tdLimit], () => {
  tdAvail.value = tdUsed.value < Math.floor(tdLimit.value * 0.95)
}, { immediate: true })

/* 本次会话内已经判定天地图不可用（瓦片连着失败）。
   只锁当前标签页：网络瞬断也会让瓦片连报错误，那种情况不该惩罚一整天，
   所以这里不进 localStorage，刷新一下还能再试 */
export const tdOff = ref(false)
export function tdTrip() { tdOff.value = true }

/* 综合判断：配额够 + 没被会话锁 + 没被当天锁 */
export const tdUsable = computed(() => !!tdTk.value && tdAvail.value && !tdOff.value && !tdBlocked())

/* 同一片瓦片当天只记一次。
   天地图给瓦片带 Cache-Control: max-age=432000（5 天），同一个人五天内重看同一区域
   浏览器直接读本地缓存、根本不会再发请求，但 Leaflet 照样抛 tileload。
   页面里 getEntriesByType('resource') 拿不到这些跨域瓦片的 timing（transferSize 恒 0，
   部分情况下干脆没有条目），没法按"是否真回源"来判断，所以退一步按"当天是否见过这片"
   去重：真实回源次数一定 ≤ 当天见过的不同瓦片数，这样记出来的是上界，不会低估。 */
const SEEN_KEY = () => 'tdSeen:' + DAY()
const SEEN_MAX = 6000
let seen = null

function seenSet() {
  if (seen) return seen
  try { seen = new Set(JSON.parse(localStorage.getItem(SEEN_KEY()) || '[]')) } catch (e) { seen = new Set() }
  return seen
}

/* 把瓦片 URL 归一成 layer/z/x/y：去掉 tk 和 t0-t7 子域，换 CDN 节点后同一片不该重复算 */
function norm(url) {
  const m = /LAYER=([a-z]+)/i.exec(url)
  const z = /TILEMATRIX=(\d+)/i.exec(url)
  const r = /TILEROW=(\d+)/i.exec(url)
  const c = /TILECOL=(\d+)/i.exec(url)
  return m && z && r && c ? `${m[1]}/${z[1]}/${r[1]}/${c[1]}` : url
}

function saveSeen() {
  if (!seen || seen.size > SEEN_MAX) return
  try { localStorage.setItem(SEEN_KEY(), JSON.stringify([...seen])) } catch (e) { /* 写不下就算了，下次再试 */ }
}

/* 一张瓦片加载成功报一次；给了 url 就先过一遍当天去重 */
export function tdHit(url) {
  if (url) {
    const s = seenSet()
    const k = norm(url)
    if (s.has(k)) return
    s.add(k)
  }
  batch++
  if (batch >= 24) return flush()
  if (!timer) timer = setTimeout(flush, 20000)
}

export function flushTd() { return flush() }

function flush() {
  if (timer) { clearTimeout(timer); timer = null }
  const n = batch
  batch = 0
  if (!n) return Promise.resolve()
  saveSeen()
  return fetch('/api?tilehit=1', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ok: n }),
    keepalive: true,
  })
    .then((r) => r.json())
    .then((j) => {
      if (!j) return
      if (typeof j.used === 'number') tdUsed.value = j.used
      if (typeof j.limit === 'number' && j.limit > 0) tdLimit.value = j.limit
      if (j.full) blockTd()
    })
    /* 上报失败就把这批丢掉：记账不能拖慢地图，下一次 flush 再算 */
    .catch(() => {})
}

/* 关页面前把没报完的那一批送出去，否则最后几十片永远记不上 */
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => { flush() })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush()
  })
}
