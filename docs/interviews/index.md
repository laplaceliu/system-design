# Mock Interview Curriculum & Topic Explorer

All **21 realistic English system design mock interviews** are live across four progressive tiers—covering classic distributed systems through modern **AI & LLM infrastructure**. Each interview includes a full 45-minute 1-on-1 dialogue, iterative Mermaid whiteboards (`v1 → v3`), collapsible Coach's Notes, Self-Practice Mode, and a structured post-interview **Summary**.

## Interactive Topic Explorer

Filter by **Tier**, **Difficulty**, **Knowledge Domain**, or **Keyword** to target specific concepts before your interview:

<TopicFilter />

---

## Full Curriculum Matrix

### Tier 1: Fundamentals

| # | Mock Interview | Difficulty | Core Knowledge Areas | Status |
| :--- | :--- | :--- | :--- | :--- |
| 01 | **[Design a URL Shortener (TinyURL)](/interviews/01-url-shortener)** | Easy–Medium | Base62 & Range IDs, Read-Heavy Caching, 301 vs. 302, DB Sharding, Cache Penetration | **Live** |
| 02 | **[Design a Distributed Rate Limiter](/interviews/02-rate-limiter)** | Medium | Token Bucket, Sliding Window, Redis + Lua Atomicity, Fail-Open vs. Fail-Closed | **Live** |
| 03 | **[Design a Distributed Key-Value Store](/interviews/03-key-value-store)** | Hard | Consistent Hashing & VNodes, Quorum (N/W/R), Vector Clocks, Merkle Trees, LSM-Tree | **Live** |
| 04 | **[Design Cloud File Storage (Dropbox)](/interviews/04-cloud-file-storage)** | Medium | FastCDC Chunking, S3 Pre-Signed URLs, Deduplication, Sync Cursor, OCC Conflicts | **Live** |
| 05 | **[Design a Notification System](/interviews/05-notification-system)** | Medium | Priority Bulkheads, Idempotency, Exponential Backoff & DLQ, Frequency Capping, Failover | **Live** |

### Tier 2: High-Scale Social, Real-Time & Search

| # | Mock Interview | Difficulty | Core Knowledge Areas | Status |
| :--- | :--- | :--- | :--- | :--- |
| 06 | **[Design a News Feed (Twitter / X)](/interviews/06-news-feed)** | Medium–Hard | Hybrid Fan-Out, Celebrity Hotspots, ID-Only Redis Timelines, Cursor Pagination, ML Ranking | **Live** |
| 07 | **[Design a Real-Time Chat System (WhatsApp)](/interviews/07-chat-system)** | Hard | WebSocket Gateways, Per-Channel `seq_id`, ScyllaDB Time Buckets, Batched Group Fan-Out, Presence | **Live** |
| 08 | **[Design Search Autocomplete (Typeahead)](/interviews/08-search-autocomplete)** | Medium | Precomputed Top-K Radix Trie, Flat `mmap` Snapshots, Prefix Sharding, CDN, Trending Overlay | **Live** |
| 09 | **[Design a Web Crawler](/interviews/09-web-crawler)** | Medium–Hard | Mercator Frontier, Hostname Sharding, Bloom Filter & SimHash (LSH), Local DNS, Trap Defense | **Live** |
| 10 | **[Design a Video Streaming Platform (YouTube)](/interviews/10-video-streaming)** | Medium–Hard | Parallel GOP DAG Transcoding, HLS/DASH ABR, CDN Origin Shield, Tiered Storage, AV1 Economics | **Live** |

### Tier 3: Consistency, Geo, Data-Intensive & Infra

| # | Mock Interview | Difficulty | Core Knowledge Areas | Status |
| :--- | :--- | :--- | :--- | :--- |
| 11 | **[Design a Ticket Booking System (Ticketmaster)](/interviews/11-ticket-booking)** | Hard | Zero Overselling, TTL Seat Holds, `SKIP LOCKED`, Edge Virtual Waiting Room, Refund Saga | **Live** |
| 12 | **[Design a Payment System (Stripe)](/interviews/12-payment-system)** | Hard | Dual-Boundary Idempotency, Double-Entry Ledger, Transactional Outbox, PSP Recovery, Reconciliation | **Live** |
| 13 | **[Design a Ride-Sharing Service (Uber)](/interviews/13-ride-sharing)** | Hard | Uber H3 Index, 500K GPS Ingestion, Road-Graph ETA, Atomic Offer Lease, Streaming Surge | **Live** |
| 14 | **[Design a Distributed Task Scheduler](/interviews/14-distributed-task-scheduler)** | Hard | Time-Bucket + Sub-Shard Partitioning, Timing Wheels, Leases & Fencing Tokens, Multi-Tenant Fairness | **Live** |
| 15 | **[Design a Real-Time Ad Click Aggregator](/interviews/15-ad-click-aggregator)** | Hard | Kafka + Flink Event-Time Watermarks, Allowed Lateness, Salted Hot-Ad Aggregation, ClickHouse, Billing Recon | **Live** |

### Tier 4: AI & LLM Systems

| # | Mock Interview | Difficulty | Core Knowledge Areas | Status |
| :--- | :--- | :--- | :--- | :--- |
| 16 | **[Design an LLM Chat Platform (ChatGPT / Claude)](/interviews/16-llm-chat-assistant)** | Hard | SSE Token Streaming, Prefill/Decode Disaggregation, PagedAttention, Continuous Batching, Prefix Caching, TTFT/TPOT | **Live** |
| 17 | **[Design an Enterprise RAG Knowledge Base (Glean)](/interviews/17-enterprise-rag-search)** | Medium–Hard | Structure-Aware Chunking, BM25 + HNSW Hybrid Search + RRF, Cross-Encoder Reranking, Zero-Leakage ACLs, Citations | **Live** |
| 18 | **[Design a Multi-Tenant LLM API Gateway & Router](/interviews/18-llm-api-gateway)** | Medium–Hard | Token-Aware TPM Pre-Reserve & Reconcile, Pre-Token Failover, Semantic Cache, Reversible PII Masking, Smart Routing | **Live** |
| 19 | **[Design an Autonomous AI Coding Agent Platform](/interviews/19-ai-coding-agent)** | Hard | Durable Event-Sourced Loop, Sub-5s Firecracker MicroVMs, CoW Repo Snapshots, Epoch Compaction, HITL Hibernation | **Live** |
| 20 | **[Design a GenAI Image & Video Platform (Midjourney)](/interviews/20-ai-image-video-generation)** | Medium–Hard | Async GPU Queuing, WFQ Fairness, LoRA-Aware Routing, Spot Latent Checkpointing, 2ms TAESD Previews, NSFW & C2PA | **Live** |
| 21 | **[Design an LLM Evaluation & Observability Platform](/interviews/21-llm-evaluation-observability)** | Medium–Hard | ClickHouse + Micro-Batched S3 Byte-Range Traces, Calibrated LLM-as-a-Judge, Shadow Eval, Drift Alerts, CI Gates | **Live** |
