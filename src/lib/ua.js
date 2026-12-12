/* 浏览器 / 运行环境识别
 *
 * 目的只有一个：判断「这个壳是不是会拖累体验」，而不是给用户贴标签。
 *
 * 为什么不看内核版本号：安卓上这些浏览器的 UA 版本号经常和真实内核对不上，
 * 报 Chrome/89 实际可能是 Chromium 7x 套皮。按品牌判断更可靠——同一个品牌的
 * 内核代际基本一致，而且它们的问题也不只在版本：
 *
 *   UC / 夸克   默认开「云端加速 / 网页转码」，会把页面重排、抽掉部分 CSS，
 *               表现是排版错位但控制台不报错，最难查
 *   360         极速模式同上，另外内置拦截有时会吞掉 fetch 的响应头
 *   QQ 系       内核跟得不算慢，但 X5 内核对 canvas 绘制和地图拖拽的调度较差
 *   搜狗 / 猎豹  内核普遍停在 Chromium 7x-8x
 *
 * iOS 是另一回事：系统强制所有浏览器用 WebKit，内核没有代差问题。
 * 那边的问题在「长按存图」「添加到主屏幕」这些外围能力，只有 Safari 最完整。
 */

const BAD_ANDROID = [
  /* key, 显示名, 正则（顺序有意义：具体品牌排在通用词前面） */
  ['qq-inapp', 'QQ 内置浏览器', /\bQQ\/\d/i],
  ['qq', 'QQ 浏览器', /MQQBrowser/i],
  ['uc', 'UC 浏览器', /UCBrowser|UCWEB/i],
  ['quark', '夸克', /Quark\//i],
  ['360', '360 浏览器', /QihooBrowser|360SE|360Browser|QHBrowser|360browser/i],
  ['baidu', '百度浏览器', /baidubrowser|BIDUBrowser/i],
  ['sogou', '搜狗浏览器', /MetaSr|SogouMobileBrowser/i],
  ['liebao', '猎豹浏览器', /LieBao|LBBROWSER/i],
]

const NEUTRAL = [
  ['huawei', '华为浏览器', /HuaweiBrowser/i],
  ['miui', '小米浏览器', /MiuiBrowser/i],
  ['vivo', 'vivo 浏览器', /VivoBrowser/i],
  ['oppo', 'OPPO 浏览器', /HeyTapBrowser|OppoBrowser/i],
  ['samsung', '三星浏览器', /SamsungBrowser/i],
  ['qqbiz', 'QQ 浏览器', /QQBrowser/i],
]

const SAFE_IOS = /Safari/i

/* iOS 上被允许「不提示」的三个：Safari 本体，以及 Chrome / Edge / Firefox 的 iOS 版。
   它们都是 WKWebView，但至少是正经厂商维护的壳，不会注入转码。 */
const IOS_OK = /CriOS|EdgiOS|FxiOS/i

export function detect(input) {
  let ua
  if (typeof input === 'string') {
    ua = input
  } else {
    ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : ''
    /* `?ua=xxx` 调试口：把某个浏览器的 UA 灌进来预览提示条，省得真换设备。
       放在这里而不是某个组件里，是因为 PwaTip 和 BrowserTip 都要用它。 */
    try {
      const forced = new URLSearchParams(location.search).get('ua')
      if (forced) ua = forced
    } catch (e) { /* file:// 或无 location 时忽略 */ }
  }

  const ios = /iPhone|iPad|iPod/i.test(ua)
  /* iPadOS 13 之后 UA 伪装成 Mac，靠触摸点数量补救 */
  const ipadOS = !ios && /Macintosh/i.test(ua)
    && typeof navigator !== 'undefined' && (navigator.maxTouchPoints || 0) > 1
  /* 鸿蒙要单独认：纯血鸿蒙（HarmonyOS NEXT）的 UA 里既没有 Android 也没有 HarmonyOS，
     只写 OpenHarmony / ArkWeb，漏了它就会被当成桌面或其他环境，安装引导、视口判断全落空。
     老鸿蒙（兼容安卓）UA 两者兼有，一并命中。 */
  const harmony = /HarmonyOS|OpenHarmony|ArkWeb/i.test(ua)
  const android = /Android/i.test(ua) || harmony
  const wechat = /MicroMessenger/i.test(ua)

  let key = 'other'
  let name = ''

  for (const [k, label, re] of BAD_ANDROID) {
    if (re.test(ua)) { key = k; name = label; break }
  }
  if (key === 'other') {
    for (const [k, label, re] of NEUTRAL) {
      if (re.test(ua)) { key = k; name = label; break }
    }
  }
  if (key === 'other') {
    if (/Edg\//i.test(ua)) { key = 'edge'; name = 'Edge' }
    else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) { key = 'chrome'; name = 'Chrome' }
    else if (/Firefox\//i.test(ua)) { key = 'firefox'; name = 'Firefox' }
    else if (SAFE_IOS.test(ua)) { key = 'safari'; name = 'Safari' }
  }

  const badKeys = BAD_ANDROID.map((r) => r[0])
  const isBad = badKeys.includes(key)

  /* iOS：除了 Safari 和三大厂的 iOS 版，其余一律给一条温和提示 */
  let iosWarn = false
  if ((ios || ipadOS) && !wechat) {
    iosWarn = !(key === 'safari' && !/CriOS|EdgiOS|FxiOS|MicroMessenger/i.test(ua))
      && !IOS_OK.test(ua)
  }

  const isIosFinal = ios || ipadOS
  /* 桌面端：安装引导要讲「程序坞 / 安装图标」，不能套安卓那套菜单路径。
     iPadOS 的 UA 也是 Macintosh，所以必须先排除 iOS。 */
  const mac = !isIosFinal && /Macintosh|Mac OS X/i.test(ua)
  const win = !isIosFinal && /Windows/i.test(ua)
  const desktop = !isIosFinal && !android

  return {
    ua, ios: isIosFinal, android, harmony, wechat, key, name, mac, win, desktop,
    bad: isBad && !wechat,
    iosWarn,
  }
}

/* 文案分开写，因为两个平台的问题不是一回事：
   安卓是「壳会改你的页面」，iOS 是「外围能力不全」。 */
export function tipText(info) {
  /* iOS 优先：那边的 QQ / UC 也是 WKWebView，说「内核偏旧」不对，
     问题只在长按存图和主屏幕这些外围能力上。 */
  if (info.ios) {
    if (!info.iosWarn) return null
    return {
      title: '建议用 Safari 打开',
      body: 'iOS 上各家浏览器共用系统内核，但长按存图、添加到主屏幕这几处 Safari 支持最完整。'
        + '地址不变，复制到 Safari 里打开即可。',
    }
  }
  if (info.bad) {
    /* 鸿蒙上 Chrome / Edge 根本装不了，得指到能用的那个 */
    if (info.harmony) {
      return {
        title: '换成系统浏览器打开',
        body: `${info.name || '当前浏览器'} 会开网页转码、拦掉部分请求，排版和地图容易出问题。`
          + '鸿蒙上装不了 Chrome，用系统自带的「浏览器」打开就能正常显示。',
      }
    }
    return {
      title: '建议换个浏览器',
      body: `${info.name || '当前浏览器'} 的内核偏旧，部分还会开网页转码把排版冲掉，`
        + '地图拖拽和长图保存容易出问题。换成 Chrome 或 Edge 会正常很多。',
    }
  }
  return null
}