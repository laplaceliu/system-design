<script setup lang="ts">
import { computed, ref } from 'vue'
import { withBase } from 'vitepress'

interface InterviewItem {
  id: string
  title: string
  slug: string
  tier: 'Tier 1' | 'Tier 2' | 'Tier 3' | 'Tier 4'
  tierLabel: string
  difficulty: 'Easy-Medium' | 'Medium' | 'Medium-Hard' | 'Hard'
  summary: string
  domains: string[]
  topics: string[]
}

const interviews: InterviewItem[] = [
  {
    id: '01',
    title: 'Design a URL Shortener (TinyURL)',
    slug: '/interviews/01-url-shortener',
    tier: 'Tier 1',
    tierLabel: 'Tier 1: Fundamentals',
    difficulty: 'Easy-Medium',
    summary: 'Base62 range-leased IDs, 301 vs. 302 redirects, L1/L2 caching, cache penetration, and async click analytics.',
    domains: ['Caching & Read Scaling', 'Storage & Sharding', 'Distributed Core & Consistency'],
    topics: ['Base62 & Range IDs', 'Redis Cache', '301 vs. 302', 'Sharding', 'Bloom Filter'],
  },
  {
    id: '02',
    title: 'Design a Distributed Rate Limiter',
    slug: '/interviews/02-rate-limiter',
    tier: 'Tier 1',
    tierLabel: 'Tier 1: Fundamentals',
    difficulty: 'Medium',
    summary: 'Token Bucket vs. Sliding Window Counter, atomic Redis + Lua scripts, hot-key batching, and fail-open fallbacks.',
    domains: ['Caching & Read Scaling', 'Real-Time & Networking', 'Distributed Core & Consistency'],
    topics: ['Token Bucket', 'Redis + Lua', 'Circuit Breaker', 'Fail-Open / Fail-Closed', 'Multi-Region'],
  },
  {
    id: '03',
    title: 'Design a Distributed Key-Value Store',
    slug: '/interviews/03-key-value-store',
    tier: 'Tier 1',
    tierLabel: 'Tier 1: Fundamentals',
    difficulty: 'Hard',
    summary: 'Consistent hashing with VNodes, tunable quorums (N/W/R), vector clocks, hinted handoff, Merkle trees, and LSM-Trees.',
    domains: ['Distributed Core & Consistency', 'Storage & Sharding'],
    topics: ['Consistent Hashing', 'Quorum (N/W/R)', 'Vector Clocks', 'Merkle Trees', 'LSM-Tree / SSTable'],
  },
  {
    id: '04',
    title: 'Design Cloud File Storage (Dropbox)',
    slug: '/interviews/04-cloud-file-storage',
    tier: 'Tier 1',
    tierLabel: 'Tier 1: Fundamentals',
    difficulty: 'Medium',
    summary: 'FastCDC chunking, S3 pre-signed direct transfers, deduplication, cursor-based sync logs, and OCC conflict copies.',
    domains: ['Storage & Sharding', 'Real-Time & Networking', 'Distributed Core & Consistency'],
    topics: ['Content-Defined Chunking', 'S3 Pre-Signed URLs', 'Deduplication', 'Sync Cursor', 'OCC Conflicts'],
  },
  {
    id: '05',
    title: 'Design a Notification System',
    slug: '/interviews/05-notification-system',
    tier: 'Tier 1',
    tierLabel: 'Tier 1: Fundamentals',
    difficulty: 'Medium',
    summary: 'Multi-channel Push/SMS/Email pipeline with priority bulkheads, idempotency, retry delay topics, DLQs, and frequency caps.',
    domains: ['Async & Streaming', 'Distributed Core & Consistency'],
    topics: ['Priority Bulkheads', 'Idempotency', 'Retry & DLQ', 'Frequency Capping', 'Vendor Failover'],
  },
  {
    id: '06',
    title: 'Design a News Feed (Twitter / X)',
    slug: '/interviews/06-news-feed',
    tier: 'Tier 2',
    tierLabel: 'Tier 2: High-Scale Social & Search',
    difficulty: 'Medium-Hard',
    summary: 'Hybrid push/pull fan-out for 50M-follower celebrities, Snowflake cursor pagination, ID-only Redis timelines, and ML ranking.',
    domains: ['Caching & Read Scaling', 'Async & Streaming', 'Storage & Sharding'],
    topics: ['Hybrid Fan-Out', 'Celebrity Hotspots', 'Redis ZSET', 'Cursor Pagination', 'ML Ranking'],
  },
  {
    id: '07',
    title: 'Design a Real-Time Chat System (WhatsApp)',
    slug: '/interviews/07-chat-system',
    tier: 'Tier 2',
    tierLabel: 'Tier 2: High-Scale Social & Search',
    difficulty: 'Hard',
    summary: 'Stateful WebSocket gateways, per-channel monotonic seq_ids, time-bucketed ScyllaDB, batched group fan-out, and presence.',
    domains: ['Real-Time & Networking', 'Storage & Sharding', 'Distributed Core & Consistency'],
    topics: ['WebSockets', 'Per-Channel Seq ID', 'ScyllaDB / Cassandra', 'Group Fan-Out', 'Presence'],
  },
  {
    id: '08',
    title: 'Design Search Autocomplete (Typeahead)',
    slug: '/interviews/08-search-autocomplete',
    tier: 'Tier 2',
    tierLabel: 'Tier 2: High-Scale Social & Search',
    difficulty: 'Medium',
    summary: 'Precomputed Top-K Radix Tries, flat mmap snapshot swaps, balanced prefix sharding, CDN caching, and live trending overlay.',
    domains: ['Search & Geospatial', 'Caching & Read Scaling', 'Async & Streaming'],
    topics: ['Radix Trie', 'Top-K Precomputation', 'mmap Snapshots', 'CDN Caching', 'Trending Overlay'],
  },
  {
    id: '09',
    title: 'Design a Web Crawler',
    slug: '/interviews/09-web-crawler',
    tier: 'Tier 2',
    tierLabel: 'Tier 2: High-Scale Social & Search',
    difficulty: 'Medium-Hard',
    summary: 'Mercator Front/Back URL Frontier, hostname sharding, Bloom filter + SimHash dedup, local DNS caching, and trap defense.',
    domains: ['Search & Geospatial', 'Distributed Core & Consistency', 'Real-Time & Networking'],
    topics: ['Mercator Frontier', 'Politeness', 'Bloom Filter', 'SimHash (LSH)', 'DNS Cache'],
  },
  {
    id: '10',
    title: 'Design a Video Streaming Platform (YouTube)',
    slug: '/interviews/10-video-streaming',
    tier: 'Tier 2',
    tierLabel: 'Tier 2: High-Scale Social & Search',
    difficulty: 'Medium-Hard',
    summary: 'Parallel GOP-aligned DAG transcoding, HLS/DASH adaptive bitrate playback, Origin Shield CDNs, and popularity-gated AV1.',
    domains: ['Caching & Read Scaling', 'Async & Streaming', 'Storage & Sharding'],
    topics: ['DAG Transcoding', 'HLS / DASH ABR', 'CDN Origin Shield', 'Tiered Storage', 'AV1 Economics'],
  },
  {
    id: '11',
    title: 'Design a Ticket Booking System (Ticketmaster)',
    slug: '/interviews/11-ticket-booking',
    tier: 'Tier 3',
    tierLabel: 'Tier 3: Consistency & Data-Intensive',
    difficulty: 'Hard',
    summary: 'ACID zero-overselling seat holds, SKIP LOCKED, Edge Virtual Waiting Room, and payment-expiration compensating refunds.',
    domains: ['Payments & Concurrency', 'Distributed Core & Consistency', 'Caching & Read Scaling'],
    topics: ['Zero Overselling', 'TTL Seat Hold', 'SKIP LOCKED', 'Virtual Waiting Room', 'Refund Saga'],
  },
  {
    id: '12',
    title: 'Design a Payment System (Stripe)',
    slug: '/interviews/12-payment-system',
    tier: 'Tier 3',
    tierLabel: 'Tier 3: Consistency & Data-Intensive',
    difficulty: 'Hard',
    summary: 'Dual-boundary idempotency, append-only double-entry ledger, Transactional Outbox, PSP crash recovery, and T+1 reconciliation.',
    domains: ['Payments & Concurrency', 'Distributed Core & Consistency', 'Async & Streaming'],
    topics: ['Idempotency Keys', 'Double-Entry Ledger', 'Transactional Outbox', 'PSP Webhooks', 'Reconciliation'],
  },
  {
    id: '13',
    title: 'Design a Ride-Sharing Service (Uber)',
    slug: '/interviews/13-ride-sharing',
    tier: 'Tier 3',
    tierLabel: 'Tier 3: Consistency & Data-Intensive',
    difficulty: 'Hard',
    summary: 'In-memory H3 hexagonal indexing at 500K GPS/sec, road-graph ETA ranking, atomic driver offer leases, and streaming surge.',
    domains: ['Search & Geospatial', 'Real-Time & Networking', 'Payments & Concurrency'],
    topics: ['Uber H3 Index', '500K GPS Ingestion', 'Road ETA', 'Offer Lease Lock', 'Surge Pricing'],
  },
  {
    id: '14',
    title: 'Design a Distributed Task Scheduler',
    slug: '/interviews/14-distributed-task-scheduler',
    tier: 'Tier 3',
    tierLabel: 'Tier 3: Consistency & Data-Intensive',
    difficulty: 'Hard',
    summary: 'Time-bucket + sub-shard partitioning for midnight spikes, Timing Wheels, leases + fencing tokens, and multi-tenant isolation.',
    domains: ['Distributed Core & Consistency', 'Async & Streaming', 'Payments & Concurrency'],
    topics: ['Time-Bucket Shards', 'Leases & Heartbeats', 'Fencing Tokens', 'Timing Wheel', 'Multi-Tenant Fairness'],
  },
  {
    id: '15',
    title: 'Design a Real-Time Ad Click Aggregator',
    slug: '/interviews/15-ad-click-aggregator',
    tier: 'Tier 3',
    tierLabel: 'Tier 3: Consistency & Data-Intensive',
    difficulty: 'Hard',
    summary: 'Kafka + Flink Event-Time watermarks, allowed lateness, two-stage salted hot-ad aggregation, ClickHouse, and billing reconciliation.',
    domains: ['Async & Streaming', 'Storage & Sharding', 'Distributed Core & Consistency'],
    topics: ['Kafka + Flink', 'Event Time & Watermarks', 'Salted Pre-Aggregation', 'ClickHouse OLAP', 'Billing Recon'],
  },
  {
    id: '16',
    title: 'Design an LLM Chat Platform (ChatGPT / Claude)',
    slug: '/interviews/16-llm-chat-assistant',
    tier: 'Tier 4',
    tierLabel: 'Tier 4: AI & LLM Systems',
    difficulty: 'Hard',
    summary: 'SSE token streaming, Prefill/Decode disaggregation, PagedAttention & continuous batching, prefix-aware routing, and preemptible GPUs.',
    domains: ['AI & LLM Systems', 'Real-Time & Networking', 'Caching & Read Scaling'],
    topics: ['Prefill vs. Decode', 'PagedAttention', 'Prefix Caching', 'SSE Streaming', 'TTFT / TPOT'],
  },
  {
    id: '17',
    title: 'Design an Enterprise RAG Knowledge Base (Glean)',
    slug: '/interviews/17-enterprise-rag-search',
    tier: 'Tier 4',
    tierLabel: 'Tier 4: AI & LLM Systems',
    difficulty: 'Medium-Hard',
    summary: 'Structure-aware small-to-big chunking, BM25 + HNSW hybrid search + RRF, Cross-Encoder reranking, and zero-leakage document ACLs.',
    domains: ['AI & LLM Systems', 'Search & Geospatial', 'Storage & Sharding'],
    topics: ['Hybrid RAG (BM25+HNSW)', 'Cross-Encoder Rerank', 'Pre-Filtered ACLs', 'Small-to-Big Chunks', 'Citations'],
  },
  {
    id: '18',
    title: 'Design a Multi-Tenant LLM API Gateway & Router',
    slug: '/interviews/18-llm-api-gateway',
    tier: 'Tier 4',
    tierLabel: 'Tier 4: AI & LLM Systems',
    difficulty: 'Medium-Hard',
    summary: 'Token-aware TPM Pre-Reserve & Reconcile, transparent pre-first-token failover, complexity cascading, semantic cache, and reversible PII masking.',
    domains: ['AI & LLM Systems', 'Real-Time & Networking', 'Caching & Read Scaling'],
    topics: ['TPM Rate Limiting', 'Multi-Provider Failover', 'Semantic Cache', 'Reversible PII Mask', 'Smart Routing'],
  },
  {
    id: '19',
    title: 'Design an Autonomous AI Coding Agent Platform',
    slug: '/interviews/19-ai-coding-agent',
    tier: 'Tier 4',
    tierLabel: 'Tier 4: AI & LLM Systems',
    difficulty: 'Hard',
    summary: 'Durable event-sourced agent loops, sub-5s Firecracker MicroVMs with CoW repo snapshots, epoch compaction, VM hibernation, and budget caps.',
    domains: ['AI & LLM Systems', 'Distributed Core & Consistency', 'Async & Streaming'],
    topics: ['Firecracker MicroVMs', 'CoW Repo Snapshots', 'Durable Agent Loop', 'Epoch Compaction', 'HITL Hibernation'],
  },
  {
    id: '20',
    title: 'Design a GenAI Image & Video Platform (Midjourney)',
    slug: '/interviews/20-ai-image-video-generation',
    tier: 'Tier 4',
    tierLabel: 'Tier 4: AI & LLM Systems',
    difficulty: 'Medium-Hard',
    summary: 'Async GPU orchestration, WFQ fairness, LoRA-aware routing, Spot GPU latent checkpointing, 2ms TAESD previews, and C2PA watermarking.',
    domains: ['AI & LLM Systems', 'Async & Streaming', 'Caching & Read Scaling'],
    topics: ['Diffusion GPU Pools', 'LoRA Caching', 'Spot Preemption Checkpoints', 'TAESD Previews', 'NSFW & C2PA'],
  },
  {
    id: '21',
    title: 'Design an LLM Evaluation & Observability Platform',
    slug: '/interviews/21-llm-evaluation-observability',
    tier: 'Tier 4',
    tierLabel: 'Tier 4: AI & LLM Systems',
    difficulty: 'Medium-Hard',
    summary: 'ClickHouse metadata + micro-batched S3 byte-range blobs, calibrated LLM-as-a-Judge in CI, stratified online drift alerts, and data flywheel.',
    domains: ['AI & LLM Systems', 'Async & Streaming', 'Storage & Sharding'],
    topics: ['LLM Tracing (ClickHouse+S3)', 'LLM-as-a-Judge', 'Shadow Eval', 'Drift Detection', 'CI Regression Gates'],
  },
]

const tiers = ['All', 'Tier 1', 'Tier 2', 'Tier 3', 'Tier 4'] as const
const difficulties = ['All', 'Easy-Medium', 'Medium', 'Medium-Hard', 'Hard'] as const
const domains = [
  'All',
  'AI & LLM Systems',
  'Caching & Read Scaling',
  'Distributed Core & Consistency',
  'Async & Streaming',
  'Storage & Sharding',
  'Real-Time & Networking',
  'Search & Geospatial',
  'Payments & Concurrency',
] as const

const selectedTier = ref<string>('All')
const selectedDifficulty = ref<string>('All')
const selectedDomain = ref<string>('All')
const searchQuery = ref('')

const filteredInterviews = computed(() => {
  const q = searchQuery.value.trim().toLowerCase()
  return interviews.filter((item) => {
    if (selectedTier.value !== 'All' && item.tier !== selectedTier.value) return false
    if (selectedDifficulty.value !== 'All' && item.difficulty !== selectedDifficulty.value) return false
    if (selectedDomain.value !== 'All' && !item.domains.includes(selectedDomain.value)) return false
    if (q) {
      const haystack = `${item.id} ${item.title} ${item.summary} ${item.topics.join(' ')} ${item.domains.join(' ')}`.toLowerCase()
      if (!haystack.includes(q)) return false
    }
    return true
  })
})

function resetFilters() {
  selectedTier.value = 'All'
  selectedDifficulty.value = 'All'
  selectedDomain.value = 'All'
  searchQuery.value = ''
}
</script>

<template>
  <div class="sd-explorer">
    <div class="sd-explorer__controls">
      <div class="sd-explorer__row">
        <label class="sd-explorer__field">
          <span>Tier</span>
          <select v-model="selectedTier">
            <option v-for="t in tiers" :key="t" :value="t">{{ t }}</option>
          </select>
        </label>

        <label class="sd-explorer__field">
          <span>Difficulty</span>
          <select v-model="selectedDifficulty">
            <option v-for="d in difficulties" :key="d" :value="d">{{ d }}</option>
          </select>
        </label>

        <label class="sd-explorer__field">
          <span>Knowledge Domain</span>
          <select v-model="selectedDomain">
            <option v-for="dom in domains" :key="dom" :value="dom">{{ dom }}</option>
          </select>
        </label>

        <label class="sd-explorer__field sd-explorer__field--search">
          <span>Keyword</span>
          <input
            v-model="searchQuery"
            type="search"
            placeholder="e.g. RAG, vLLM, Firecracker, Kafka, H3..."
          />
        </label>
      </div>

      <div class="sd-explorer__status">
        <span>Showing <strong>{{ filteredInterviews.length }}</strong> of {{ interviews.length }} mock interviews</span>
        <button
          v-if="selectedTier !== 'All' || selectedDifficulty !== 'All' || selectedDomain !== 'All' || searchQuery"
          type="button"
          class="sd-explorer__reset"
          @click="resetFilters"
        >
          Reset filters
        </button>
      </div>
    </div>

    <div v-if="filteredInterviews.length === 0" class="sd-explorer__empty">
      No mock interviews match those filters. Try clearing one of the filters above.
    </div>

    <div v-else class="sd-explorer__grid">
      <a
        v-for="item in filteredInterviews"
        :key="item.id"
        :href="withBase(item.slug)"
        class="sd-card"
      >
        <div class="sd-card__top">
          <span class="sd-card__num">#{{ item.id }}</span>
          <span class="sd-card__tier">{{ item.tier }}</span>
          <span class="sd-card__diff">{{ item.difficulty }}</span>
        </div>
        <div class="sd-card__title">{{ item.title }}</div>
        <p class="sd-card__summary">{{ item.summary }}</p>
        <div class="sd-card__tags">
          <span v-for="topic in item.topics" :key="topic" class="sd-topic-tag">
            {{ topic }}
          </span>
        </div>
      </a>
    </div>
  </div>
</template>
