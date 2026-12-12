<script setup>
import { detect } from '../lib/ua.js'
defineEmits(['close'])

/* 交给 PwaTip 处理：不想为了一个教程面板再引一份状态进来 */
function askPwa(platform) {
  window.dispatchEvent(new CustomEvent('pwa:guide', { detail: platform }))
}

/* 按平台只留一个按钮：iPhone 上放「加到安卓主屏幕」、Mac 上放「加到安卓」都只会让人多点一下 */
const env = detect()
const isIos = env.ios
const isAndroid = env.android && !env.wechat
const pwaMode = isIos ? 'ios' : (isAndroid ? 'android' : (env.mac ? 'mac' : 'desktop'))
const pwaLabel = {
  ios: '加到 iPhone 主屏幕',
  android: env.harmony ? '加到桌面' : '加到安卓主屏幕',
  mac: '加到 Mac 程序坞',
  desktop: '装到桌面',
}[pwaMode]
</script>

<template>
  <section class="about">
    <h2>关于 MJJer-AI 天气预报</h2>
    <p>
      出门不多，一个月挑一个周末，一年下来攒成五座山：庐山、三清山、泰山、九华山、天柱山，
      都是 5A 的山岳景区，也大多是周六进山、周日下撤，周一照常上班。麻烦的从来不是走路，是出发前那几天——
      一座山要翻三四个 App，这个说晴、那个说雨，报的还是山脚下的城区；
      等真爬到顶上，温差七八度、风大起雾，日出落空，一趟就白跑了。
    </p>
    <p>
      后来索性自己做一个：把城里的逐小时、雷达回波，和山顶按海拔单独重算过的气温、日出日落、云海雾凇概率，
      收进同一页。同一座山，不管从景点卡、对比栏还是 7 天预报点进去，看到的是同一个数字，不再各报各的。
    </p>
    <p>
      数据接了一串源交叉着用：和风管实况、短临降水和逐小时，华风爱科（中国气象局华风集团与 AccuWeather 合资）
      给景点级点位，彩云天气的雷达同化实况带 DEM 订正，山顶这一档比 9 km 的模式格点贴得多；
      Open-Meteo 用 ECMWF、GFS、CMA 做校验和海拔重算，中央气象台与 OpenWeatherMap 依次兜底。
      几方差超过 1℃ 会标「已校准」；措辞由豆包模型来写，数值全在后端算好。
    </p>
    <p>
      香港是单独一路：香港天文台的开放数据只覆盖本港，所以只有看香港本地天气时才会接上，
      页脚那一行数据来源也会跟着多出这一家。内地任何城市和山都不走它。
    </p>
    <p>
      山顶优先吃中国天气网的景区实测站（气压反算海拔校验过站址），拿不到才按海拔往上推；
      准确率看板里山头那几列也是拿山顶站当日实测极值对账，不是拿 9 km 格点当标准答案——
      不然一座孤峰偏冷七八度，会把「谁更准」算反。
    </p>
    <p>
      一个周末只有两天，所以特别在意「哪天去」：顶部把未来 10 天的降水、云量、风速和山顶体感揉成一个分数，
      直接挑出最适合上山的那天；真到了山上，最上面那条实时播报会告诉你这场雨、这场雪、这片雾还要下多久。
    </p>
    <p>
      它不设账号、不埋第三方统计、没有广告。关注地只存在你自己的浏览器里，邮件提醒要你主动填地址才会存，定位不落库；
      页脚那个访客数只按 IP 哈希去重，不记明文、不串门。
    </p>
    <p class="about-quota">
      <b>关于额度：</b>数据来自各家免费档，不够就买点低价套餐——额度没有定数，用完我会补。
      打开一次要打十来个接口，刷新等于重算一遍，所以别把 F5 当玩具，也别写脚本轮询。
      哪家到期或额度见底，后台的数据源开关点一下先摘掉，不会拖成整页转圈。
    </p>
    <p>
      这里本来只是我给自己做的一个页面，后来越做越觉得，这些坑不该只有我一个人踩。<br />
      所以它一直开着，不用注册、不用付费，谁都能打开。<br />
      去下一座山之前，先在这里看一眼——山顶几度、雾会不会封顶、那趟车值不值得赶。<br />
      能帮你少踩一次，就够本了。
    </p>

    <p class="about-go">
      各家报得准不准，导航里有独立的<b>「准确率看板」</b>，这里就不重复了。
    </p>

    <p class="about-made">
      顺带说一句：这站的代码是豆包大模型写的，我只负责提需求、挑毛病、盯着它别胡来。
      所以别把它当成品，当个还在长的周末项目看比较合适。
    </p>
    <p class="about-sign">—— MJJer，写于 2026 年冬，五座山回来之后</p>

    <!-- 顶部那条引导关掉之后，还能从这里找回来 -->
    <p class="about-pwa">
      <button class="about-pwa-btn" type="button" @click="askPwa(pwaMode)">{{ pwaLabel }}</button>
      <span>不用装 App，从图标进来是全屏的，没有地址栏</span>
    </p>

    <button class="about-back" @click="$emit('close')">返回天气</button>
  </section>
</template>

<style scoped>
.about-go { font-size: 13px; line-height: 1.8; color: rgba(255, 255, 255, .55); margin-top: 14px; }
.about-go b { color: rgba(255, 255, 255, .85); font-weight: 600; }

.about-pwa {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 8px 10px;
  margin: 18px 0 8px;
  text-align: center;
}
.about-pwa-btn {
  padding: 8px 14px;
  border: 1px solid rgba(154, 214, 255, .34);
  border-radius: 11px;
  background: rgba(154, 214, 255, .13);
  color: #cfe9ff;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}
.about-pwa-btn:active { background: rgba(154, 214, 255, .24); }
.about-pwa span {
  flex: 1 1 100%;
  text-align: center;
  font-size: 11.5px;
  line-height: 1.5;
  color: rgba(255, 255, 255, .4);
}
</style>