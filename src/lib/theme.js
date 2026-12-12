/* 后端把两家的天气码统一成枚举，这里映射到背景动画场景 */
export const SCENE_OF = {
  sun: 'clear', moon: 'clear',
  suncloud: 'cloudy', mooncloud: 'cloudy',
  cloud: 'overcast',
  rain: 'rain', thunder: 'thunder',
  snow: 'snow', fog: 'fog'
}

export const NIGHT_ICONS = ['moon', 'mooncloud']

const rnd = (a, b) => a + Math.random() * (b - a)

/* 粒子只在模块加载时生成一次，避免重渲染时跳动 */
export const RAIN_DROPS = Array.from({ length: 110 }, () => ({
  x: rnd(0, 100), h: rnd(11, 26), o: rnd(0.35, 0.85),
  t: rnd(0.55, 1.15), dl: -rnd(0, 2)
}))

export const SNOW_FLAKES = Array.from({ length: 48 }, () => ({
  x: rnd(0, 100), s: rnd(3, 7),
  t: rnd(7, 15), dl: -rnd(0, 12)
}))

export const STARS = Array.from({ length: 64 }, () => ({
  x: rnd(0, 100), y: rnd(0, 62), s: rnd(1, 2.4),
  d: rnd(2.5, 6), dl: -rnd(0, 6)
}))

/* ================= 浏览器外壳配色 =================
 * 把当前天色写进 <meta name="theme-color">，安卓 Chrome 地址栏、iOS Safari 工具栏会跟着变。
 * 网页里的白天/夜间是我们自己判的（isNightHour + 天气图标），但浏览器只看 theme-color，
 * 它以前写死 #0b1f33，导致白天晴天时页面是亮蓝、地址栏还是深蓝。
 * 色值取自 styles/base.css 里每个场景渐变的第一个色，改那边记得同步这里。 */

const SKY_DAY = {
  clear: '#2f7fd4', cloudy: '#5b8dc4', overcast: '#59687a', rain: '#2b3c4e',
  snow: '#5e7791', fog: '#6e7c88', thunder: '#1e2833',
}
const SKY_NIGHT = {
  clear: '#050c17', cloudy: '#0a1421', overcast: '#101a24', rain: '#08131c',
  snow: '#0d1826', fog: '#141c25', thunder: '#05090f',
}

export function skyColor(isNight, scene) {
  const table = isNight ? SKY_NIGHT : SKY_DAY
  return table[scene] || (isNight ? '#08111f' : '#5b8dc4')
}

/* 安卓 PWA（从桌面图标打开、display:standalone）里，底部那条系统导航栏不听
 * <meta theme-color>，它只认安装时 manifest 里的 theme_color，运行时改不动。
 * 唯一能让它跟着天色走的办法是把 theme-color 设成全透明：
 * 系统栏透出页面底色，而页面底色（html/body）本来就被我们同步成了当前场景色。
 * 浏览器里打开、iOS 上都不这么干，那些地方实色更稳。 */
export function isAndroidPwa() {
  try {
    const standalone = window.matchMedia('(display-mode: standalone)').matches
      || window.navigator.standalone === true
    const forced = /[?&]tc=solid/.test(location.search)
    return !forced && /Android/i.test(navigator.userAgent) && standalone
  } catch (e) {
    return false
  }
}

export function applyThemeColor(isNight, scene) {
  const c = skyColor(isNight, scene)

  const meta = document.querySelector('meta[name="theme-color"]')
  const bar = isAndroidPwa() ? '#00000000' : c
  /* 值没变就别碰 head，省得每次数据刷新都重算一遍工具栏 */
  if (meta && meta.getAttribute('content') !== bar) meta.setAttribute('content', bar)

  /* 跟上色：iOS 顶部/底部橡皮筋回弹时会露出 html 底色，那是写死的 #0e1c2e，
     雾霾天回弹一下就是一道深蓝边。这里让外层也跟着当前场景色走。 */
  const root = document.documentElement
  if (root.style.backgroundColor !== c) root.style.backgroundColor = c
  if (document.body && document.body.style.backgroundColor !== c) {
    document.body.style.backgroundColor = c
  }
}
