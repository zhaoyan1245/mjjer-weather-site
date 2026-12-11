<script setup>
defineProps({
  text: { type: String, default: '' },
  variant: { type: String, default: 'advice' }   // advice | cmp
})
</script>

<template>
  <div :class="variant === 'cmp' ? 'cmpnote' : 'advice'">
    <span class="tag">AI</span>
    <p>{{ text }}</p>
  </div>
</template>