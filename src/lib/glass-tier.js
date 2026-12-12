/* 液态玻璃的渲染档位：按 GPU 反推 SoC，再定档。

   为什么不直接读 CPU 型号：
   · UA 早已冻结，Chrome 110+ 的 UA 里没有机型信息
   · navigator.hardwareConcurrency 只有核数——入门安卓 8 核，iPhone 才 6 核，
     按核数分会把 iPhone 判成低端
   · Android Chrome 的 navigator.userAgentData.model 只对部分机型返回可读名，
     小米 / Redmi / POCO 返回的是内部料号（如 23127PN0CC），没法查表
   · WebGL 的 UNMASKED_RENDERER_WEBGL 是目前唯一稳定的硬件指纹，
     GPU 和 SoC 又是一对一绑定的

   所以走「GPU 型号 → SoC 名 → 档位」。下表覆盖 2024–2026 主流平台。
   手机上调参对比可以用 ?glass=hi|mid|lite 强制指定。 */

const TABLE = [
  /* ---- 高通骁龙 ---- */
  [/adreno[^0-9]*840/i, '骁龙 8 Elite Gen 5', 'hi'],
  [/adreno[^0-9]*830/i, '骁龙 8 Elite', 'hi'],
  [/adreno[^0-9]*829/i, '骁龙 8 Gen 5', 'hi'],
  [/adreno[^0-9]*825/i, '骁龙 8s Gen 4', 'hi'],
  [/adreno[^0-9]*750/i, '骁龙 8 Gen 3', 'hi'],
  [/adreno[^0-9]*740/i, '骁龙 8 Gen 2', 'hi'],
  [/adreno[^0-9]*73\d/i, '骁龙 8 Gen 1 / 7+ Gen 3', 'mid'],
  [/adreno[^0-9]*72\d/i, '骁龙 7 Gen 3/4、6 Gen 4', 'mid'],
  [/adreno[^0-9]*71\d/i, '骁龙 6 Gen 1/3、7s Gen 3', 'lite'],
  [/adreno[^0-9]*6\d\d/i, '骁龙 6 系及以下', 'lite'],
  /* ---- 联发科天玑 ---- */
  [/immortalis-g9\d\d|mali-g1-ultra/i, '天玑 9400 / 9500', 'hi'],
  [/immortalis-g7\d\d/i, '天玑 9300 / 8300', 'hi'],
  [/mali-g7\d\d/i, '天玑 9200 / 8400', 'mid'],
  [/mali-g6\d\d/i, '天玑 8xxx / 7xxx', 'mid'],
  [/mali-g[5-9]\d/i, '天玑 7xx / Helio', 'lite'],
  /* ---- 三星 Exynos ---- */
  [/xclipse\s*9[4-9]\d/i, 'Exynos 2400 / 2500', 'mid'],
  [/xclipse\s*9[0-3]\d/i, 'Exynos 2200 系', 'lite'],
  /* ---- 华为麒麟 ---- */
  [/maleoon\s*9\d\d/i, '麒麟 9000S / 9010 / 9020', 'mid'],
  /* ---- Apple ---- */
  [/apple\s*(gpu|m\d)/i, 'Apple A/M 系', 'hi'],
]

const FALLBACK = { tier: 'mid', soc: '未知平台' }

/* 档位覆盖参数必须在模块加载时就读出来：App 启动后会用一个新 query 重写地址栏
   （stateQS），TabDock 挂载时 location.search 里早就没有 glass 了 */
const BOOT_FORCED = (() => {
  try { return (/[?&]glass=(hi|mid|lite)\b/.exec(location.search) || [])[1] || '' } catch (e) { return '' }
})()

let cached = null

/* 只是问一句型号，问完把 context 还回去：浏览器并存的 WebGL 上下文有上限，
   页面后面的降水雷达图还要用 */
function readGpu() {
  try {
    const c = document.createElement('canvas')
    const gl = c.getContext('webgl') || c.getContext('experimental-webgl')
    if (!gl) return ''
    const dbg = gl.getExtension('WEBGL_debug_renderer_info')
    const r = String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : (gl.getParameter(gl.RENDERER) || ''))
    try { gl.getExtension('WEBGL_lose_context')?.loseContext() } catch (e) { /* 忽略 */ }
    return r
  } catch (e) { return '' }
}

export function detectGlassTier() {
  if (cached) return cached

  const gpu = readGpu()
  let out
  if (!gpu) {
    /* 连 WebGL 都拿不到：老实按低档走，别拿中端 GPU 试 22px 模糊 */
    out = { tier: 'lite', soc: '无 WebGL', gpu: '' }
  } else {
    const hit = TABLE.find(([re]) => re.test(gpu))
    out = hit ? { tier: hit[2], soc: hit[1], gpu } : { ...FALLBACK, gpu }
  }

  /* 手动覆盖：只在本次会话生效，方便在真机上 A/B 三档效果 */
  const forced = BOOT_FORCED || ((/[?&]glass=(hi|mid|lite)\b/.exec(location.search) || [])[1] || '')
  if (forced) out = { ...out, tier: forced, forced: true }

  try {
    document.documentElement.dataset.glass = out.tier
    if (out.gpu) document.documentElement.dataset.gpu = out.gpu
    document.documentElement.dataset.soc = out.soc
  } catch (e) { /* 忽略 */ }

  cached = out
  return out
}
