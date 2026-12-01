import { withMermaid } from 'vitepress-plugin-mermaid'

export default withMermaid({
  title: 'System Design Dialogues',
  description:
    'Realistic English system design mock interviews with iterative whiteboards and structured summaries.',
  base: '/system-design/',
  lang: 'en-US',
  lastUpdated: true,

  head: [
    ['meta', { name: 'theme-color', content: '#0f766e' }],
    ['link', { rel: 'icon', type: 'image/svg+xml', href: '/system-design/logo.svg' }],
  ],

  themeConfig: {
    logo: '/logo.svg',
    siteTitle: 'System Design Dialogues',

    nav: [
      { text: 'Playbook', link: '/playbook/framework' },
      { text: 'Mock Interviews', link: '/interviews/' },
      { text: 'Building Blocks', link: '/building-blocks/' },
    ],

    sidebar: [
      {
        text: 'Interview Playbook',
        collapsed: false,
        items: [
          { text: '45-Minute Framework', link: '/playbook/framework' },
          { text: 'English Phrasebook', link: '/playbook/english-phrases' },
          { text: 'Estimation Cheat Sheet', link: '/playbook/estimation-cheatsheet' },
        ],
      },
      {
        text: 'Mock Interviews',
        collapsed: false,
        items: [
          { text: 'Curriculum & Topic Map', link: '/interviews/' },
          { text: '01. URL Shortener (TinyURL)', link: '/interviews/01-url-shortener' },
        ],
      },
      {
        text: 'Building Blocks',
        collapsed: false,
        items: [
          { text: 'Overview', link: '/building-blocks/' },
          { text: 'Distributed ID Generation', link: '/building-blocks/id-generation' },
          { text: 'Caching Strategies', link: '/building-blocks/caching-strategies' },
        ],
      },
    ],

    outline: {
      level: [2, 3],
      label: 'Interview Phases',
    },

    search: {
      provider: 'local',
    },

    socialLinks: [
      { icon: 'github', link: 'https://github.com/laplaceliu/system-design' },
    ],

    footer: {
      message: 'Practice real-world English system design interviews, one dialogue at a time.',
      copyright: 'MIT License',
    },
  },

  mermaid: {
    theme: 'neutral',
  },
})
