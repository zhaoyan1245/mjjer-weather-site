/* 首屏启动层的收尾：数据落地后淡出，8s 兜底防止接口异常把页面卡死 */
let done = false

export function hideBoot() {
  if (done) return
  done = true
  const el = document.getElementById('boot')
  if (!el) return
  el.classList.add('gone')
  setTimeout(() => el.remove(), 450)
}

if (typeof window !== 'undefined') {
  setTimeout(hideBoot, 8000)
}