/* Mapbox 公钥由后端 /api?cfg=1 下发：
   token 属于部署者自己的账号，不能打进前端包，否则源码一公开就等于把额度送人 */
import { ref } from 'vue'

export const mbToken = ref('')
/* OpenWeatherMap 的图层 key：只用于气温/降水/风速三种色带瓦片 */
export const owmKey = ref('')
export const mailOn = ref(false)
/* 站点自身的身份信息：不写进代码，由部署者在 .env 里给。
   ICP 为空 → 页脚不出现备案行；siteUrl 为空 → 分享链接与卡片域名用当前域名 */
export const siteIcp = ref('')
export const siteUrl = ref('')
let loading = null
let tried = 0

export function loadCfg() {
  if (loading) return loading
  loading = (async () => {
    try {
      const j = await fetch('/api?cfg=1', { credentials: 'same-origin' }).then((r) => r.json())
      if (j && typeof j.mapbox === 'string') mbToken.value = j.mapbox
      if (j && typeof j.owm === 'string') owmKey.value = j.owm
      if (j && typeof j.icp === 'string') siteIcp.value = j.icp
      if (j && typeof j.siteUrl === 'string') siteUrl.value = j.siteUrl
      mailOn.value = !!(j && j.mail)
    } catch (e) { /* 拿不到就退化成纯高德底图 */ }
    tried = Date.now()
    return mbToken.value
  })()
  return loading
}

/* 失败后 5 分钟内不重复请求 */
export function ensureCfg() {
  if (mbToken.value || (tried && Date.now() - tried < 300000)) return Promise.resolve(mbToken.value)
  return loadCfg()
}
