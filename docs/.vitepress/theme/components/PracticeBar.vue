<script setup lang="ts">
import { practiceMode, togglePracticeMode } from '../practiceState'

withDefaults(
  defineProps<{
    difficulty: 'Easy' | 'Easy-Medium' | 'Medium' | 'Medium-Hard' | 'Hard'
    level?: string
    duration?: string
    topics?: string[]
  }>(),
  {
    level: 'Senior (L5)',
    duration: '45 min',
    topics: () => [],
  }
)
</script>

<template>
  <div class="sd-meta-card">
    <div class="sd-meta-card__top">
      <div class="sd-meta-card__badges">
        <span class="sd-pill sd-pill--difficulty">{{ difficulty }}</span>
        <span class="sd-pill">{{ level }}</span>
        <span class="sd-pill">{{ duration }}</span>
      </div>

      <button
        type="button"
        class="sd-practice-btn"
        :class="{ 'is-active': practiceMode }"
        @click="togglePracticeMode"
      >
        <span class="sd-practice-btn__dot" aria-hidden="true" />
        {{ practiceMode ? 'Self-Practice Mode: ON' : 'Self-Practice Mode: OFF' }}
      </button>
    </div>

    <div v-if="topics.length" class="sd-meta-card__topics">
      <span v-for="topic in topics" :key="topic" class="sd-topic-tag">
        {{ topic }}
      </span>
    </div>
  </div>
</template>
