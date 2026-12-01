<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { practiceMode, revealVersion } from '../practiceState'

const props = withDefaults(
  defineProps<{
    speaker: 'interviewer' | 'candidate'
    label?: string
    time?: string
  }>(),
  {
    label: undefined,
    time: undefined,
  }
)

const isRevealed = ref(false)

watch([practiceMode, revealVersion], () => {
  isRevealed.value = false
})

const isCandidate = computed(() => props.speaker === 'candidate')
const isMasked = computed(() => isCandidate.value && practiceMode.value && !isRevealed.value)

const displayName = computed(() => {
  if (props.label) return props.label
  return isCandidate.value ? 'Candidate' : 'Interviewer'
})

const avatarText = computed(() => (isCandidate.value ? 'CD' : 'IV'))
</script>

<template>
  <div
    class="sd-dialogue"
    :class="[isCandidate ? 'sd-dialogue--candidate' : 'sd-dialogue--interviewer']"
  >
    <div class="sd-dialogue__header">
      <div class="sd-dialogue__identity">
        <span class="sd-dialogue__avatar" aria-hidden="true">{{ avatarText }}</span>
        <span class="sd-dialogue__name">{{ displayName }}</span>
        <span v-if="time" class="sd-dialogue__time">{{ time }}</span>
      </div>
      <button
        v-if="isCandidate && practiceMode"
        type="button"
        class="sd-dialogue__peek-btn"
        @click="isRevealed = !isRevealed"
      >
        {{ isRevealed ? 'Hide answer' : 'Reveal answer' }}
      </button>
    </div>

    <div v-if="isMasked" class="sd-dialogue__masked" @click="isRevealed = true">
      <span class="sd-dialogue__masked-icon" aria-hidden="true">🎙️</span>
      <div>
        <div class="sd-dialogue__masked-title">Self-Practice Mode Active</div>
        <div class="sd-dialogue__masked-sub">
          Pause and answer aloud first, then click anywhere here to reveal the candidate's response.
        </div>
      </div>
    </div>

    <div v-else class="sd-dialogue__body">
      <slot />
    </div>
  </div>
</template>
