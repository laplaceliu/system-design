<script setup lang="ts">
withDefaults(
  defineProps<{
    version?: string
    title: string
    caption?: string
  }>(),
  {
    version: 'Whiteboard',
    caption: undefined,
  }
)
</script>

<template>
  <figure class="sd-whiteboard">
    <div class="sd-whiteboard__bar">
      <span class="sd-whiteboard__version">{{ version }}</span>
      <span class="sd-whiteboard__title">{{ title }}</span>
    </div>
    <div class="sd-whiteboard__canvas">
      <slot />
    </div>
    <figcaption v-if="caption" class="sd-whiteboard__caption">
      {{ caption }}
    </figcaption>
  </figure>
</template>
