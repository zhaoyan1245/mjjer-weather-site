<script setup>
/* 独立返回按钮：从 TabDock 里拆出来，不再和导航项混在一起
   variant=inline：顶部模式，嵌在品牌行最左侧
   variant=float ：底部/右侧模式，单独浮在药丸条左端（桌面端也自动右移卡片，不压正文）
   样式统一放在 tab-dock.css（同属导航系统，仍是独立文件资源） */
import '../assets/tab-dock.css'

defineProps({
  variant: { type: String, default: 'float' },  /* inline | float */
  label: { type: String, default: '返回' },
})
defineEmits(['back'])
</script>

<template>
  <button type="button" class="back-fab" :class="'v-' + variant" :title="label" :aria-label="label"
          @click="$emit('back')">
    <span class="ic ic-back"></span>
    <span v-if="variant === 'inline'" class="bf-txt">{{ label }}</span>
  </button>
</template>