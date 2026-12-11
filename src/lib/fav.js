/* 关注地点：存在 Cookie 里（wxfav），不预置任何默认项。
   值为紧凑 JSON 数组，单条约 30~50 字节，6 条也远在 4KB 限制内。 */
const CK = 'wxfav'
export const FAV_LIMIT = 6

function readCookie() {
  try {
    const m = document.cookie.match(new RegExp('(?:^|; )' + CK + '=([^;]*)'))
    return m ? decodeURIComponent(m[1]) : ''
  } catch (e) { return '' }
}

export function readFav() {
  const raw = readCookie()
  if (!raw) return []
  try {
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return []
    return arr
      .filter(x => x && x.n && x.l)
      .map(x => ({
        name: String(x.n), loc: String(x.l), lat: x.a, lon: x.o,
        scenic: !!x.s, elev: x.e || 0, hf: x.h || '',
      }))
      .slice(0, FAV_LIMIT)
  } catch (e) { return [] }
}

export function writeFav(list) {
  try {
    const c = list.slice(0, FAV_LIMIT).map(f => {
      const o = { n: f.name, l: f.loc, a: f.lat, o: f.lon }
      if (f.scenic) o.s = 1
      if (f.elev) o.e = f.elev
      if (f.hf) o.h = f.hf
      return o
    })
    const secure = location.protocol === 'https:' ? '; Secure' : ''
    document.cookie = CK + '=' + encodeURIComponent(JSON.stringify(c)) +
      '; path=/; max-age=31536000; SameSite=Lax' + secure
  } catch (e) { /* 忽略（隐私模式禁写 Cookie 时静默降级） */ }
}

export function toFav(loc) {
  if (!loc || !loc.loc) return null
  return {
    name: loc.name || '未命名',
    loc: loc.loc,
    lat: loc.lat, lon: loc.lon,
    scenic: !!loc.scenic,
    elev: loc.elev || 0,
    hf: loc.hf || '',
  }
}

/* 清掉早期写在 localStorage 里的那份（含当时预置的三项），避免两套数据打架 */
export function dropLegacy() {
  try { localStorage.removeItem('wx:fav:v1') } catch (e) { /* 忽略 */ }
}
