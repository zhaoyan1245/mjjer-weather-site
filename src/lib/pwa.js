/* PWA 安装：把 beforeinstallprompt 收到模块里存一次。
   这个事件在页面加载后很早就触发，而「装到桌面」按钮在关于页里、
   要等用户点开才挂载——组件内监听会永远收不到，所以在 main.js 里先挂好。 */
import { ref } from 'vue'

export const deferred = ref(null)
export const installed = ref(false)

function isStandalone() {
  try {
    if (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) return true
  } catch (e) {}
  return navigator.standalone === true
}

export function initPwa() {
  if (typeof window === 'undefined') return
  installed.value = isStandalone()
  window.addEventListener('beforeinstallprompt', (e) => {
    /* 拦下 Chrome 自己的迷你横幅，改成我们按钮里手动触发 */
    e.preventDefault()
    deferred.value = e
  })
  window.addEventListener('appinstalled', () => {
    installed.value = true
    deferred.value = null
  })
}

/* 返回 'accepted' / 'dismissed' / 'none'（没有可用的原生弹窗） */
export async function promptInstall() {
  const e = deferred.value
  if (!e) return 'none'
  try {
    e.prompt()
    const r = await e.userChoice
    deferred.value = null
    return (r && r.outcome) || 'none'
  } catch (err) {
    return 'none'
  }
}