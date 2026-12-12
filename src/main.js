import { createApp } from 'vue'
import App from './App.vue'
import './assets/fonts.css'   // 中文字体分片（HarmonyOS Sans，按 unicode-range 按需加载）
import './assets/app.css'
import './lib/boot.js'   // 启动层兜底计时
import { initPwa } from './lib/pwa.js'  // 最早拦下 beforeinstallprompt，别等组件挂载

initPwa()
createApp(App).mount('#app')