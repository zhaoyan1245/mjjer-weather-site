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