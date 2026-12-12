<script setup>
/* 「添加到主屏幕」引导，iOS 和安卓各一套步骤。
   为什么要做：iOS 上 PWA 的唯一入口是 Safari 的分享菜单（Chrome/Edge 在 iOS 上没有这一项）；
   安卓的入口在浏览器菜单里，名字还随版本变（「安装应用」/「添加到主屏幕」）。
   用户找不到就只能一直当网页用——存不下来、每次重开都从地址栏进。

   安卓有个更省事的路子：Chrome 系浏览器支持 beforeinstallprompt，
   能在按钮点击时直接弹系统安装框，不用教用户翻菜单。国产浏览器多半没这个事件，
   所以两条路都留着——有事件就原生弹，没事件就打开图文教程。

   不占底部导航位：条目已经 7 个，再塞会破坏 44×48 的热区。
   入口做成顶部条上的一个按钮，点开是底部弹出的三步教程（不跳页）。
   关掉记在 localStorage；清缓存会再来一次，可接受。
   `?pwa=1` 可以强制预览，方便在桌面机上看样式。 */
import { ref, onMounted, onUnmounted } from 'vue'
import { detect } from '../lib/ua.js'
import { deferred as bip, promptInstall } from '../lib/pwa.js'

const KEY = 'pwa:tip:off'
const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : ''
const env = detect()
const isIos = env.ios
const isWx = env.wechat
/* iOS 只认 Safari 本体：CriOS / FxiOS / EdgiOS 没有「添加到主屏幕」，
   QQ 浏览器、UC、夸克这些壳同样没有——它们的 UA 里也带 Safari 字样，
   只靠 /Safari/ 判断会把它们误当成 Safari，于是和顶部的换浏览器提示条叠在一起。 */
const isSafari = isIos && env.key === 'safari' && !/CriOS|FxiOS|EdgiOS/i.test(ua)
const isAndroid = env.android && !isWx
const canTip = (isIos && isSafari) || isAndroid
const isStandalone = (typeof window !== 'undefined')
  && (window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true)

const force = typeof location !== 'undefined' && /[?&]pwa=1/.test(location.search)

const show = ref(false)
const open = ref(false)
/* 四套教程：ios / android / mac / desktop。
   以前只有 ios 和「其它」，结果 Mac 上点开会看到「点右上角的 ⋮ 菜单」这种安卓路径。 */
const autoMode = isIos ? 'ios' : (isAndroid ? 'android' : (env.mac ? 'mac' : 'desktop'))
const mode = ref(autoMode)

const TITLES = {
  ios: '加到 iPhone 主屏幕',
  android: env.harmony ? '加到桌面' : '加到安卓主屏幕',
  mac: '加到 Mac 程序坞',
  desktop: '装到桌面',
}
const FINE = {
  ios: '用的是 Safari 自带的分享菜单，不用装任何东西。',
  android: '它不是一个独立的 App，装的是这个网页本身，二十来 KB，也不占后台。',
  mac: 'Safari 会把它存成一个网页 App，不是安装包，不占额外空间。',
  desktop: '装的是这个网页本身，一个壳的大小，不占额外空间。',
}

/* 安卓 Chrome 的安装事件由 lib/pwa.js 统一保存（main.js 里最早挂的监听），
   这里只读不写——以前两边各存一份，组件挂载晚于事件就永远是 null。 */
onMounted(() => {
  window.addEventListener('pwa:guide', onGuide)

  if (force) { show.value = true; return }
  if (!canTip || isWx || isStandalone) return
  let off = false
  try { off = !!localStorage.getItem(KEY) } catch (e) { off = false }
  show.value = !off
})

onUnmounted(() => {
  window.removeEventListener('pwa:guide', onGuide)
})

/* 关于页那两个按钮带 detail 进来：安卓能原生弹就先弹，弹不了再开教程 */
async function onGuide(e) {
  const raw = (e && e.detail) || autoMode
  const want = raw === 'iphone' ? 'ios' : raw
  if (want === 'android' && isAndroid) {
    const r = await promptInstall()
    if (r === 'accepted' || r === 'dismissed') { closeTip(); return }
  }
  mode.value = TITLES[want] ? want : autoMode
  open.value = true
}

/* 顶部条上的按钮：安卓能原生弹就直接弹，弹不了再走教程 */
async function tut() {
  mode.value = autoMode
  if (isAndroid && bip.value) {
    const r = await promptInstall()
    if (r === 'accepted' || r === 'dismissed') { closeTip(); return }
  }
  open.value = true
}

function closeTip() {
  show.value = false
  try { localStorage.setItem(KEY, '1') } catch (e) {}
}

function done() {
  open.value = false
  closeTip()
}
</script>

<template>
  <div v-if="show && !open" class="pwat" role="note">
    <span class="pwat-badge" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor"
           stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
        <rect x="6" y="3" width="12" height="18" rx="3" />
        <path d="M12 8v6M9.5 11.5 12 14l2.5-2.5" />
      </svg>
    </span>
    <p class="pwat-txt">加到主屏幕，下次点图标就进，不用再翻浏览器。</p>
    <button class="pwat-btn" type="button" @click="tut">怎么加</button>
    <button class="pwat-x" type="button" aria-label="不再提示" @click="closeTip">×</button>
  </div>

  <!-- 三步教程：不跳页，原地弹一层 -->
  <div v-if="open" class="pwa-mask" @click.self="done">
    <section class="pwa-sheet" role="dialog" aria-modal="true" aria-labelledby="pwa-h">
      <header class="pwa-hd">
        <h2 id="pwa-h">{{ TITLES[mode] || '加到主屏幕' }}</h2>
        <button class="pwa-x" type="button" aria-label="关闭" @click="done">×</button>
      </header>

      <ol v-if="mode === 'ios'" class="pwa-steps">
        <li>
          <span class="pwa-ic" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
                 stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 15V4" /><path d="M8.5 7.5 12 4l3.5 3.5" />
              <path d="M5 13v5.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V13" />
            </svg>
          </span>
          <div class="pwa-step">
            <b>点底部的「分享」</b>
            <span>Safari 底部中间那个方框带箭头的按钮</span>
          </div>
        </li>
        <li>
          <span class="pwa-ic" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
                 stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <rect x="4" y="4" width="16" height="16" rx="4" /><path d="M12 8.5v7M8.5 12h7" />
            </svg>
          </span>
          <div class="pwa-step">
            <b>往下滑，选「添加到主屏幕」</b>
            <span>菜单要往下翻一点，通常和「加入书签」挨着</span>
          </div>
        </li>
        <li>
          <span class="pwa-ic" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
                 stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="M5 12.5 9.5 17 19 7" />
            </svg>
          </span>
          <div class="pwa-step">
            <b>右上角点「添加」</b>
            <span>之后从主屏幕图标进来是全屏的，没有地址栏</span>
          </div>
        </li>
      </ol>

      <!-- 安卓：入口在浏览器菜单里，名字随版本变，所以两步都要说清 -->
      <ol v-else-if="mode === 'android'" class="pwa-steps">
        <li>
          <span class="pwa-ic" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
              <circle cx="12" cy="5.4" r="1.7" /><circle cx="12" cy="12" r="1.7" /><circle cx="12" cy="18.6" r="1.7" />
            </svg>
          </span>
          <div class="pwa-step">
            <b>点右上角的「⋮」菜单</b>
            <span>Chrome、Edge 在右上角；有的国产浏览器在底部三条横线</span>
          </div>
        </li>
        <li>
          <span class="pwa-ic" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
                 stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <rect x="4" y="4" width="16" height="16" rx="4" /><path d="M12 8.5v7M8.5 12h7" />
            </svg>
          </span>
          <div class="pwa-step">
            <b>选「安装应用」或「添加到主屏幕」</b>
            <span>不同版本叫法不一样，带加号、带「安装」字样的就是它</span>
          </div>
        </li>
        <li>
          <span class="pwa-ic" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
                 stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="M5 12.5 9.5 17 19 7" />
            </svg>
          </span>
          <div class="pwa-step">
            <b>点「安装」确认</b>
            <span>桌面上会多一个图标，从它进来是全屏的，没有地址栏</span>
          </div>
        </li>
      </ol>

      <!-- Mac：Safari 走「文件 → 添加到程序坞」，Chrome/Edge 走地址栏的安装图标 -->
      <ol v-else-if="mode === 'mac'" class="pwa-steps">
        <li>
          <span class="pwa-ic" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
                 stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" />
            </svg>
          </span>
          <div class="pwa-step">
            <b>先看地址栏右端</b>
            <span>Safari 会出现「在网页 App 中打开」，Chrome / Edge 是一个小显示器图标，有就直接点</span>
          </div>
        </li>
        <li>
          <span class="pwa-ic" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
                 stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="M4 6h16M4 12h16M4 18h9" /><path d="M17 16.5 19.5 19 17 21.5" />
            </svg>
          </span>
          <div class="pwa-step">
            <b>没看到就用菜单栏</b>
            <span>Safari：菜单栏「文件」→「添加到程序坞」；Chrome / Edge：右上角「⋮」→「安装…」</span>
          </div>
        </li>
        <li>
          <span class="pwa-ic" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
                 stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="M5 12.5 9.5 17 19 7" />
            </svg>
          </span>
          <div class="pwa-step">
            <b>确认名字，点「添加」</b>
            <span>之后从程序坞或启动台打开，是独立窗口，没有地址栏</span>
          </div>
        </li>
      </ol>

      <!-- 桌面 Windows / Linux：入口在地址栏右侧的安装图标，或浏览器菜单里的「安装」 -->
      <ol v-else class="pwa-steps">
        <li>
          <span class="pwa-ic" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
                 stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <rect x="3" y="4" width="18" height="12" rx="2" /><path d="M12 8v4M10 10.5 12 12.5l2-2" /><path d="M8 20h8" />
            </svg>
          </span>
          <div class="pwa-step">
            <b>看地址栏右侧的安装图标</b>
            <span>Chrome、Edge 是一个显示器带向下箭头的按钮，点一下就能装</span>
          </div>
        </li>
        <li>
          <span class="pwa-ic" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
              <circle cx="12" cy="5.4" r="1.7" /><circle cx="12" cy="12" r="1.7" /><circle cx="12" cy="18.6" r="1.7" />
            </svg>
          </span>
          <div class="pwa-step">
            <b>找不到就翻右上角的「⋮」菜单</b>
            <span>里面有一项叫「安装 MJJer 天气」或「将此页作为应用安装」</span>
          </div>
        </li>
        <li>
          <span class="pwa-ic" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
                 stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="M5 12.5 9.5 17 19 7" />
            </svg>
          </span>
          <div class="pwa-step">
            <b>点「安装」</b>
            <span>桌面上会多一个图标，从它进来是独立窗口，没有地址栏</span>
          </div>
        </li>
      </ol>

      <p class="pwa-fine">{{ FINE[mode] }}</p>
      <button class="pwa-go" type="button" @click="done">知道了</button>
    </section>
  </div>
</template>

<style scoped>
/* 顶部条：和微信提示条同一套质感，位置也一致 */
.pwat {
  position: fixed;
  z-index: 950;
  left: 12px;
  right: 12px;
  top: calc(env(safe-area-inset-top, 0px) + 8px);
  max-width: 520px;
  margin-inline: auto;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 6px 8px 10px;
  border-radius: 14px;
  border: 1px solid rgba(255, 255, 255, .16);
  background: rgba(11, 32, 55, .93);
  -webkit-backdrop-filter: blur(10px) saturate(130%);
  backdrop-filter: blur(10px) saturate(130%);
  box-shadow: 0 10px 26px rgba(4, 16, 30, .36);
  animation: pwat-in .32s ease both;
}
@keyframes pwat-in {
  from { opacity: 0; transform: translateY(-8px); }
  to { opacity: 1; transform: none; }
}
.pwat-badge {
  flex: 0 0 auto;
  width: 24px; height: 24px;
  border-radius: 7px;
  display: inline-flex; align-items: center; justify-content: center;
  color: #9ad6ff;
  background: rgba(154, 214, 255, .16);
}
.pwat-txt {
  flex: 1 1 auto;
  margin: 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: rgba(255, 255, 255, .82);
}
.pwat-btn {
  flex: 0 0 auto;
  min-height: 34px;
  padding: 0 12px;
  border: 1px solid rgba(154, 214, 255, .34);
  border-radius: 10px;
  background: rgba(154, 214, 255, .14);
  color: #cfe9ff;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}
.pwat-btn:active { background: rgba(154, 214, 255, .26); }
.pwat-x {
  flex: 0 0 auto;
  width: 40px; height: 40px;
  margin: -4px -2px -4px 0;
  border: 0; border-radius: 11px;
  background: transparent;
  color: rgba(255, 255, 255, .5);
  font-size: 19px; line-height: 1; cursor: pointer;
}
.pwat-x:active { background: rgba(255, 255, 255, .1); color: #fff; }

/* 教程面板 */
.pwa-mask {
  position: fixed;
  inset: 0;
  z-index: 1200;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  background: rgba(3, 10, 20, .58);
  -webkit-backdrop-filter: blur(3px);
  backdrop-filter: blur(3px);
  animation: pwa-fade .2s ease both;
}
@keyframes pwa-fade { from { opacity: 0; } to { opacity: 1; } }

.pwa-sheet {
  width: 100%;
  max-width: 520px;
  padding: 16px 16px calc(16px + env(safe-area-inset-bottom, 0px));
  border-radius: 20px 20px 0 0;
  border: 1px solid rgba(255, 255, 255, .14);
  border-bottom: 0;
  background: rgba(12, 30, 52, .98);
  box-shadow: 0 -12px 40px rgba(2, 10, 20, .5);
  animation: pwa-up .28s cubic-bezier(.22, .9, .3, 1) both;
}
@keyframes pwa-up {
  from { transform: translateY(100%); }
  to { transform: none; }
}
.pwa-hd {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 12px;
}
.pwa-hd h2 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: #fff;
  letter-spacing: .2px;
}
.pwa-x {
  width: 40px; height: 40px;
  margin: -8px -8px -8px 0;
  border: 0; border-radius: 12px;
  background: transparent;
  color: rgba(255, 255, 255, .5);
  font-size: 20px; line-height: 1; cursor: pointer;
}
.pwa-x:active { background: rgba(255, 255, 255, .1); color: #fff; }

.pwa-steps {
  margin: 0 0 12px;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.pwa-steps li {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 11px;
  border-radius: 12px;
  border: 1px solid rgba(255, 255, 255, .09);
  background: rgba(255, 255, 255, .045);
}
.pwa-ic {
  flex: 0 0 auto;
  width: 30px; height: 30px;
  border-radius: 9px;
  display: inline-flex; align-items: center; justify-content: center;
  color: #9ad6ff;
  background: rgba(154, 214, 255, .14);
}
.pwa-step { display: flex; flex-direction: column; gap: 2px; }
.pwa-step b { font-size: 13px; font-weight: 600; color: rgba(255, 255, 255, .9); }
.pwa-step span { font-size: 11.5px; line-height: 1.5; color: rgba(255, 255, 255, .52); }

.pwa-fine {
  margin: 0 0 12px;
  font-size: 11px;
  line-height: 1.5;
  color: rgba(255, 255, 255, .38);
}
.pwa-go {
  width: 100%;
  min-height: 46px;
  border: 0;
  border-radius: 13px;
  background: linear-gradient(180deg, rgba(154, 214, 255, .96), rgba(110, 186, 240, .96));
  color: #07253d;
  font-size: 14px;
  font-weight: 700;
  cursor: pointer;
}
.pwa-go:active { filter: brightness(.94); }

@media (prefers-reduced-motion: reduce) {
  .pwat, .pwa-mask, .pwa-sheet { animation: none; }
}
</style>