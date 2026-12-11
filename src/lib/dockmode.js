/* 导航形态判定：桌面走顶部胶囊条，手机走底部药丸，折叠内屏（DUO）走右侧竖排 */
export function detectDockMode() {
  const q = location.search
  if (/[?&]dock=rail/.test(q)) return 'rail'
  if (/[?&]dock=top/.test(q)) return 'top'
  if (/[?&]dock=bottom/.test(q)) return 'bottom'

  const ua = navigator.userAgent || ''
  const touch = (navigator.maxTouchPoints || 0) > 1

  /* 用 CSS 视口而不是 screen：iOS Safari / 内嵌 WebView 的 screen 可能返回物理像素，
     会把 iPhone(430×932 逻辑) 当成 1488×2266 的折叠内屏，误判成右侧竖排 */
  const vw = window.innerWidth || document.documentElement.clientWidth
  const vh = window.innerHeight || document.documentElement.clientHeight
  const short = Math.min(vw, vh)
  const long = Math.max(vw, vh)

  /* 未发布机型先按名字兜住 */
  const named = /iPhone\s*Duo|Duo[\d,]*|iPhone\s*Fold/i.test(ua)
  /* 折叠机展开内屏 / iPad：触屏 + 短边 ≥700 + 接近方形 */
  const innerScreen = /iPhone|iPad|iPod/i.test(ua) && touch && short >= 700 && long / short < 1.6
  if (named || innerScreen) return 'rail'

  return window.innerWidth >= 760 ? 'top' : 'bottom'
}