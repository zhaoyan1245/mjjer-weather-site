/* 最近访问过的地点：存 localStorage（wx:recent:v1），最多保留 10 条。
   与收藏（Cookie wxfav）分开：收藏是用户主动标星，最近记录是访问轨迹，
   重复访问同一地点会顶到最前，不新增条目。隐私模式禁写时静默降级。 */
const KEY = 'wx:recent:v1'
export const RECENT_LIMIT = 10

export function readRecent() {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return []
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return []
    return arr
      .filter(x => x && x.n && x.l)
      .map(x => ({
        name: String(x.n), loc: String(x.l), lat: x.a, lon: x.o,
        scenic: !!x.s, elev: x.e || 0, hf: x.h || '', level: x.v || '',
        ts: x.t || 0,
      }))
      .slice(0, RECENT_LIMIT)
  } catch (e) { return [] }
}

function writeRecent(list) {
  try {
    const c = list.slice(0, RECENT_LIMIT).map(r => {
      const o = { n: r.name, l: r.loc, a: r.lat, o: r.o, t: r.ts || Date.now() }
      if (r.scenic) o.s = 1
      if (r.elev) o.e = r.elev
      if (r.hf) o.h = r.hf
      if (r.level) o.v = r.level
      return o
    })
    localStorage.setItem(KEY, JSON.stringify(c))
  } catch (e) { /* 忽略 */ }
}

/* 记录一次访问：按 loc 去重，命中就移到最前；无名字 / 纯定位点不入库 */
export function pushRecent(loc) {
  if (!loc || !loc.loc || !loc.name) return
  if (loc.name === '当前位置') return
  const list = readRecent().filter(x => x.loc !== loc.loc)
  list.unshift({
    name: loc.name, loc: loc.loc, lat: loc.lat, lon: loc.lon,
    scenic: !!loc.scenic, elev: loc.elev || 0, hf: loc.hf || '',
    level: loc.level || '', ts: Date.now(),
  })
  writeRecent(list)
}

export function dropRecent(loc) {
  writeRecent(readRecent().filter(x => x.loc !== loc))
}

/* 服务端列表回填本地镜像：离线时拿本地这份兜底 */
export function syncLocal(list) {
  writeRecent((Array.isArray(list) ? list : []).map(x => ({
    name: x.name, loc: x.loc, lat: x.lat, lon: x.lon,
    scenic: !!x.scenic, elev: x.elev || 0, hf: x.hf || '', level: x.level || '',
  })))
}

export function clearRecent() {
  try { localStorage.removeItem(KEY) } catch (e) { /* 忽略 */ }
}
