const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

export function dayLabel(dateStr, i) {
  if (i === 0) return '今天'
  if (i === 1) return '明天'
  return WEEK[new Date(dateStr + 'T00:00:00').getDay()] || '—'
}

export function shortDate(d) {
  return String(d).slice(5).replace('-', '/')
}

export function hhmm(iso) {
  return (iso || '').slice(11, 16) || '--:--'
}

export function isNightHour() {
  const h = new Date().getHours()
  return h < 6 || h >= 19
}