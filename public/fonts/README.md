# 网页中文字体

`hm1-NN.woff2` 由 `scripts/split_cn_font.py` 从 **HarmonyOS Sans SC Regular** 切出，
按 unicode-range 每片约 250 字，浏览器只下载页面实际用到的片（首屏通常 3~6 片，100~200 KB）。

- 字体：HarmonyOS Sans（华为），官方许可允许免费商用，不得单独售卖字体文件。
- 只在 `PingFang SC`（iOS/macOS）与 `HarmonyOS Sans SC` / `MiSans`（鸿蒙、MIUI）都缺失时才加载，
  也就是基本只对 Windows 生效。
- 换字体时改文件名前缀（hm2-）重新生成，避免 Service Worker 缓存优先拿到旧字形。
