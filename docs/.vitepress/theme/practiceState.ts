import { ref } from 'vue'

export const practiceMode = ref(false)
export const revealVersion = ref(0)

export function togglePracticeMode() {
  practiceMode.value = !practiceMode.value
  revealVersion.value++
}
