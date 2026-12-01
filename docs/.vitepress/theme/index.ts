import DefaultTheme from 'vitepress/theme'
import type { Theme } from 'vitepress'
import Dialogue from './components/Dialogue.vue'
import CoachNote from './components/CoachNote.vue'
import Whiteboard from './components/Whiteboard.vue'
import PracticeBar from './components/PracticeBar.vue'
import TopicFilter from './components/TopicFilter.vue'
import './style.css'

export default {
  extends: DefaultTheme,
  enhanceApp({ app }) {
    app.component('Dialogue', Dialogue)
    app.component('CoachNote', CoachNote)
    app.component('Whiteboard', Whiteboard)
    app.component('PracticeBar', PracticeBar)
    app.component('TopicFilter', TopicFilter)
  },
} satisfies Theme
