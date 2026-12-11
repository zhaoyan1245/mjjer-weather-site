/* ================= 人机验证层（独立脚本，不参与打包） =================
 *  用法：
 *    WXGate.check()       启动时问一句“要不要验证”，返回 Promise<boolean>
 *    WXGate.challenge()   直接弹出验证层，通过后 resolve(true)
 *    WXGate.wrap(fetch)   接口层拦截 429，自动验证并重试（在 api.js 里用）
 *  依赖：同目录 gate.css（index.html 里已引入）
 * ==================================================================== */
(function () {
  'use strict'

  var SITEKEY = '0x4AAAAAAGmcPJvhcNs8c6rT'
  var API = '/api'
  var SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=__wxgOnload'

  var mask = null, slot = null, tipEl = null
  var widgetId = null
  var scriptState = 0        // 0=未加载 1=加载中 2=就绪 3=失败
  var waiters = []
  var resolving = null

  function el(tag, cls, html) {
    var e = document.createElement(tag)
    if (cls) e.className = cls
    if (html != null) e.innerHTML = html
    return e
  }

  function build() {
    if (mask) return
    mask = el('div', 'wxg-mask')
    var box = el('div', 'wxg-box')
    box.appendChild(el('div', 'wxg-ico', '🛡️'))
    box.appendChild(el('h2', 'wxg-title', '需要先验证一下'))
    box.appendChild(el('p', 'wxg-desc',
      '检测到这个网络在很短时间里反复刷新页面。<br>' +
      '本站数据都跑在<b>免费额度</b>上，麻烦过一下人机验证——' +
      '验证后 30 分钟内不会再打扰你。'))
    slot = el('div', 'wxg-slot')
    box.appendChild(slot)
    tipEl = el('div', 'wxg-tip', '正在加载验证组件…')
    box.appendChild(tipEl)
    var foot = el('div', 'wxg-foot',
      '验证由 Cloudflare Turnstile 提供，不采集你的浏览记录，也不需要点图片。')
    box.appendChild(foot)
    mask.appendChild(box)
    document.body.appendChild(mask)
  }

  function show() {
    build()
    mask.classList.add('wxg-show')
  }

  function hide() {
    if (mask) mask.classList.remove('wxg-show')
  }

  function tip(msg, bad) {
    if (!tipEl) return
    tipEl.textContent = msg || ''
    tipEl.className = 'wxg-tip' + (bad ? ' wxg-bad' : '')
  }

  function loadScript() {
    if (scriptState === 2) return Promise.resolve()
    if (scriptState === 1) return new Promise(function (res, rej) { waiters.push({ res: res, rej: rej }) })
    scriptState = 1
    var s = document.createElement('script')
    s.src = SCRIPT_URL
    s.async = true
    s.onerror = function () { scriptState = 3; flush(new Error('load')) }
    window.__wxgOnload = function () { scriptState = 2; flush(null) }
    document.head.appendChild(s)
    return new Promise(function (res, rej) { waiters.push({ res: res, rej: rej }) })
  }

  function flush(err) {
    var w = waiters
    waiters = []
    w.forEach(function (x) { err ? x.rej(err) : x.res() })
  }

  function render(onOk, onFail) {
    if (!window.turnstile) { onFail('组件未就绪'); return }
    if (widgetId !== null) {
      try { window.turnstile.reset(widgetId) } catch (e) { /* 忽略 */ }
      return
    }
    try {
      widgetId = window.turnstile.render(slot, {
        sitekey: SITEKEY,
        theme: 'dark',
        size: 'normal',
        callback: function (token) { submit(token, onOk, onFail) },
        'error-callback': function () { tip('验证出错，请刷新页面重试', true) },
        'timeout-callback': function () { tip('验证超时，请再试一次', true) },
        'expired-callback': function () { tip('验证已过期，请再试一次', true) }
      })
      tip('请完成下方验证')
    } catch (e) {
      onFail('组件渲染失败')
    }
  }

  function submit(token, onOk, onFail) {
    tip('正在校验…')
    fetch(API + '?turnstile=1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'token=' + encodeURIComponent(token),
      credentials: 'same-origin'
    }).then(function (r) { return r.json() })
      .then(function (j) {
        if (j && j.ok) {
          tip('通过')
          hide()
          try { if (widgetId !== null) { window.turnstile.reset(widgetId); widgetId = null } } catch (e) { }
          onOk()
        } else {
          tip((j && j.msg) || '校验失败，请重试', true)
          try { window.turnstile.reset(widgetId) } catch (e) { }
          onFail()
        }
      })
      .catch(function () {
        tip('网络异常，校验失败', true)
        onFail()
      })
  }

  /* 弹出并等待通过；同一时刻只跑一个 */
  function challenge() {
    if (resolving) return resolving
    show()
    tip('正在加载验证组件…')
    resolving = new Promise(function (resolve) {
      loadScript().then(function () {
        render(function () { resolving = null; resolve(true) },
               function (m) { tip(m, true); resolving = null; resolve(false) })
      }).catch(function () {
        tip('验证组件加载失败（可能被网络拦截），请稍后刷新重试', true)
        resolving = null
        resolve(false)
      })
    })
    return resolving
  }

  /* 启动时问一句：这次要不要验证？不需要就静默放行 */
  function check() {
    return fetch(API + '?gate=1', { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) { return r.json() })
      .then(function (j) {
        if (j && j.challenge) return challenge()
        return true
      })
      .catch(function () { return true })   // 心跳失败不挡人，交给接口层判断
  }

  window.WXGate = { check: check, challenge: challenge }
})()
