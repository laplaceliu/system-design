import { withMermaid } from 'vitepress-plugin-mermaid'

export default withMermaid({
  title: 'System Design Dialogues',
  description:
    'Realistic English system design mock interviews—covering classic distributed systems and modern AI/LLM architectures—with iterative whiteboards and structured summaries.',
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
          { text: 'Curriculum & Topic Explorer', link: '/interviews/' },
          {
            text: 'Tier 1: Fundamentals',
            collapsed: false,
            items: [
              { text: '01. URL Shortener (TinyURL)', link: '/interviews/01-url-shortener' },
              { text: '02. Distributed Rate Limiter', link: '/interviews/02-rate-limiter' },
              { text: '03. Distributed Key-Value Store', link: '/interviews/03-key-value-store' },
              { text: '04. Cloud File Storage (Dropbox)', link: '/interviews/04-cloud-file-storage' },
              { text: '05. Notification System', link: '/interviews/05-notification-system' },
            ],
          },
          {
            text: 'Tier 2: High-Scale Social & Search',
            collapsed: false,
            items: [
              { text: '06. News Feed (Twitter / X)', link: '/interviews/06-news-feed' },
              { text: '07. Real-Time Chat (WhatsApp)', link: '/interviews/07-chat-system' },
              { text: '08. Search Autocomplete', link: '/interviews/08-search-autocomplete' },
              { text: '09. Web Crawler', link: '/interviews/09-web-crawler' },
              { text: '10. Video Streaming (YouTube)', link: '/interviews/10-video-streaming' },
            ],
          },
          {
            text: 'Tier 3: Consistency & Data-Intensive',
            collapsed: false,
            items: [
              { text: '11. Ticket Booking (Ticketmaster)', link: '/interviews/11-ticket-booking' },
              { text: '12. Payment System (Stripe)', link: '/interviews/12-payment-system' },
              { text: '13. Ride-Sharing (Uber)', link: '/interviews/13-ride-sharing' },
              { text: '14. Distributed Task Scheduler', link: '/interviews/14-distributed-task-scheduler' },
              { text: '15. Real-Time Ad Click Aggregator', link: '/interviews/15-ad-click-aggregator' },
            ],
          },
          {
            text: 'Tier 4: AI & LLM Systems',
            collapsed: false,
            items: [
              { text: '16. LLM Chat Platform (ChatGPT)', link: '/interviews/16-llm-chat-assistant' },
              { text: '17. Enterprise RAG Search (Glean)', link: '/interviews/17-enterprise-rag-search' },
              { text: '18. LLM API Gateway & Router', link: '/interviews/18-llm-api-gateway' },
              { text: '19. Autonomous AI Coding Agent', link: '/interviews/19-ai-coding-agent' },
              { text: '20. GenAI Image & Video (Midjourney)', link: '/interviews/20-ai-image-video-generation' },
              { text: '21. LLM Eval & Observability', link: '/interviews/21-llm-evaluation-observability' },
            ],
          },
        ],
      },
      {
        text: 'Building Blocks',
        collapsed: false,
        items: [
          { text: 'Overview', link: '/building-blocks/' },
          { text: 'Distributed ID Generation', link: '/building-blocks/id-generation' },
          { text: 'Caching Strategies', link: '/building-blocks/caching-strategies' },
          { text: 'Consistent Hashing & VNodes', link: '/building-blocks/consistent-hashing' },
          { text: 'SQL vs. NoSQL Matrix', link: '/building-blocks/sql-vs-nosql' },
          { text: 'Message Queues & Async', link: '/building-blocks/message-queues' },
          { text: 'Rate Limiting Algorithms', link: '/building-blocks/rate-limiting-algorithms' },
          { text: 'Geospatial Indexing', link: '/building-blocks/geospatial-indexing' },
          { text: 'LLM Inference & GPU Serving', link: '/building-blocks/llm-inference-serving' },
          { text: 'Vector Search & Hybrid RAG', link: '/building-blocks/vector-search-hybrid-rag' },
          { text: 'AI Gateways & Guardrails', link: '/building-blocks/semantic-caching-guardrails' },
          { text: 'Agent Sandboxing & Memory', link: '/building-blocks/agent-sandboxing-memory' },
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
