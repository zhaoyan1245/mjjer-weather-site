/* 只做两件事：让壳离线可用，让静态资源少走网络。
   接口请求一律放行——数据的离线兜底在 localStorage 里（api.js 的 wx:v2 缓存），
   SW 再缓存一份只会带来“看起来是新的、其实是旧的”这类误判。 */
const VER = 'wx-shell-v5'
const SHELL = ['/', '/index.html', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png']

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VER).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()).catch(() => {}))
})

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then(ks => Promise.all(ks.filter(k => k !== VER).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  )
})

self.addEventListener('fetch', (e) => {
  const req = e.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== location.origin) return
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return   // 接口不碰
  /* 无指纹的独立脚本（gate.js/css、sw.js）不缓存：改了要能立刻生效，避免拿到旧版打废弃接口 */
  if (/\/(gate\.(js|css)|sw\.js)$/.test(url.pathname)) return

  /* 页面导航：先网络（保证拿到最新哈希），断网才给缓存的壳 */
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req, { cache: 'no-store' }).then(r => {
        const copy = r.clone()
        caches.open(VER).then(c => c.put('/index.html', copy)).catch(() => {})
        return r
      }).catch(() => caches.match('/index.html').then(r => r || caches.match('/')))
    )
    return
  }

  /* 静态资源：缓存优先，回填缓存 */
  e.respondWith(
    caches.match(req).then(hit => hit || fetch(req).then(r => {
      if (r && r.ok && (url.pathname.startsWith('/assets/') || /\.(css|js|png|svg|woff2?)$/.test(url.pathname))) {
        const copy = r.clone()
        caches.open(VER).then(c => c.put(req, copy)).catch(() => {})
      }
      return r
    }))
  )
})
