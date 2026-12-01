# Mock Interview Curriculum & Topic Map

This roadmap covers **15 realistic English system design mock interviews** organized in three tiers, systematically exercising all core distributed systems and architecture domains.

## Tier 1: Fundamentals

| # | Mock Interview | Difficulty | Core Knowledge Areas | Status |
| :--- | :--- | :--- | :--- | :--- |
| 01 | **[Design a URL Shortener (TinyURL)](/interviews/01-url-shortener)** | Easy–Medium | Base62 & Distributed IDs, Read-Heavy Caching, 301 vs. 302, DB Sharding, Cache Penetration | **Live** |
| 02 | Design a Distributed Rate Limiter | Medium | Token Bucket, Sliding Window, Redis + Lua Atomicity, Fail-Open vs. Fail-Closed | Planned |
| 03 | Design a Distributed Key-Value Store | Hard | Consistent Hashing, Quorum (N/W/R), Vector Clocks, LSM-Tree, Gossip | Planned |
| 04 | Design Cloud File Storage (Dropbox) | Medium | Chunked Uploads, Content Hashing & Deduplication, Object Storage, Sync Conflicts | Planned |
| 05 | Design a Notification System | Medium | Async Decoupling, Priority Queues, Idempotency, Exponential Backoff & DLQ | Planned |

## Tier 2: High-Scale Social, Real-Time & Search

| # | Mock Interview | Difficulty | Core Knowledge Areas | Status |
| :--- | :--- | :--- | :--- | :--- |
| 06 | Design a News Feed (Twitter / X) | Medium–Hard | Fan-out on Write vs. Read, Hybrid Fan-out, Celebrity Hotspots, Cursor Pagination | Planned |
| 07 | Design a Real-Time Chat System (WhatsApp) | Hard | WebSocket Gateways, Presence Heartbeats, Message Ordering, At-Least-Once + Dedup | Planned |
| 08 | Design Search Autocomplete (Typeahead) | Medium | Trie Optimization, Top-K Precomputation, Sampling, Multi-Tier Caching | Planned |
| 09 | Design a Web Crawler | Medium–Hard | URL Frontier, Politeness, Bloom Filter & SimHash Dedup, Distributed Fault Tolerance | Planned |
| 10 | Design a Video Streaming Platform (YouTube) | Medium–Hard | Transcoding DAG, Adaptive Bitrate (HLS/DASH), CDN Edge Caching, Tiered Storage | Planned |

## Tier 3: Consistency, Geo, Data-Intensive & Infra

| # | Mock Interview | Difficulty | Core Knowledge Areas | Status |
| :--- | :--- | :--- | :--- | :--- |
| 11 | Design a Ticket Booking System (Ticketmaster) | Hard | Preventing Overselling, Optimistic/Pessimistic Locks, TTL Holds, Virtual Waiting Room | Planned |
| 12 | Design a Payment System (Stripe) | Hard | Idempotency Keys, Double-Entry Ledger, Outbox + Saga, Reconciliation | Planned |
| 13 | Design a Ride-Sharing Service (Uber) | Hard | Geohash / QuadTree / H3, High-Frequency Location Ingestion, Dispatch Matching | Planned |
| 14 | Design a Distributed Task Scheduler | Hard | Delayed Execution, Leases & Heartbeats, Fencing Tokens, Worker Failover | Planned |
| 15 | Design a Real-Time Ad Click Aggregator | Hard | Kafka + Flink Streaming, Event Time & Watermarks, Windowing, Lambda vs. Kappa | Planned |

## Knowledge Domains Covered

- **Networking & Edge**: DNS, CDN, L4/L7 Load Balancing, API Gateway, HTTP/2, gRPC, WebSockets
- **Storage & Databases**: RDBMS vs. NoSQL, B+Tree vs. LSM-Tree, Sharding, Replication, Object Storage
- **Caching & Read Scaling**: Cache-Aside, Write-Through, Hot Keys, Bloom Filters, Cache Anomalies
- **Distributed Systems Core**: CAP/PACELC, Consistent Hashing, Quorum, Snowflake IDs, Idempotency, Leases
- **Async & Streaming**: Queues, Pub/Sub, Backpressure, DLQ, Outbox, Saga, Stream Windowing
- **Search & Geospatial**: Inverted Indexes, Tries, Geohash, QuadTree, H3
- **Reliability & Ops**: Rate Limiting, Circuit Breakers, Multi-Region Failover, Observability
