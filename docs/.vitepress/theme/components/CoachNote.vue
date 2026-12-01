<script setup lang="ts">
import { ref } from 'vue'

const props = withDefaults(
  defineProps<{
    title?: string
    defaultOpen?: boolean
  }>(),
  {
    title: "Coach's Note",
    defaultOpen: false,
  }
)

const isOpen = ref(props.defaultOpen)
</script>

<template>
  <aside class="sd-coach" :class="{ 'is-open': isOpen }">
    <button
      type="button"
      class="sd-coach__toggle"
      :aria-expanded="isOpen"
      @click="isOpen = !isOpen"
    >
      <span class="sd-coach__badge">COACH</span>
      <span class="sd-coach__title">{{ title }}</span>
      <span class="sd-coach__chevron" aria-hidden="true">{{ isOpen ? '−' : '+' }}</span>
    </button>
    <div v-if="isOpen" class="sd-coach__body">
      <slot />
    </div>
  </aside>
</template>
