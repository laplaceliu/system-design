# 15. Design a Real-Time Ad Click Aggregator

> **Prompt:** *"Design a real-time ad click aggregation system (like Google Ads / Meta Ads reporting) that ingests billions of ad clicks per day, serves minute-level dashboards with low latency, finds top-K trending ads, and guarantees billing-grade accuracy."*

<PracticeBar
  difficulty="Hard"
  level="Senior / Staff (L5–L6)"
  duration="45 min"
  :topics="[
    'Kafka + Flink Stream Processing',
    'Event Time vs. Processing Time',
    'Watermarks & Late-Arriving Data',
    'Lambda vs. Kappa Reconciliation',
    'Click Deduplication & Fraud Filtering',
    'Hot-Ad Pre-Aggregation & OLAP (ClickHouse)'
  ]"
/>

---

## Phase 1: Clarify Requirements & Scope (0–5 min)

<Dialogue speaker="interviewer" time="00:00">

Thanks for joining! For today's system design round, let's design a **Real-Time Ad Click Aggregation System**—powering both live advertiser dashboards (how many clicks an ad received in the last minute/hour) and accurate billing totals. Where would you like to start?

</Dialogue>

<Dialogue speaker="candidate" time="00:30">

Awesome data-intensive problem! Real-time analytics paired with billing-grade accuracy creates a super interesting tension between **low latency** and **exactness**. Let me clarify requirements first.

On **functional requirements**:
1. Ingest raw **ad click events** (`click_id, ad_id, user_id, country, timestamp`) as users click ads across web and mobile.
2. **Query 1 (Per-Ad Time-Series)**: Return total click count for a specific `ad_id` over the last `M` minutes (1-minute granularity) or custom date ranges, filterable by dimensions like `country` or `device`.
3. **Query 2 (Top-K Ads)**: Return the **Top 100 most-clicked ads** over the last `M` minutes (e.g., last 5 minutes or 1 hour).
4. **Deduplication & Accuracy**: Handle duplicate click events (mobile retries / double-clicks) and support **late-arriving events** (e.g., a mobile app loses signal in an elevator and flushes clicks 10 minutes later) so advertiser billing is rock-solid!
5. Should we treat **ad targeting/bidding auctions** as out of scope and focus strictly on **click ingestion, stream aggregation, querying, and billing reconciliation**?

</Dialogue>

<Dialogue speaker="interviewer" time="02:00">

Yes—keep ad auction/serving out of scope. Focus deeply on **ingestion, windowed stream aggregation, Event Time vs. Processing Time, late data, Top-K, and billing-grade accuracy**.

</Dialogue>

<Dialogue speaker="candidate" time="02:35">

Great. On the **non-functional side**:
- Scale: Roughly how many ad clicks per day (and peak QPS during major events like the Super Bowl)?
- Freshness & Latency: Live dashboard numbers fresh within **1–2 minutes**, dashboard queries returning in **< 500 ms**, and **zero lost click revenue** (strong durability + exactness for billing!).

</Dialogue>

<Dialogue speaker="interviewer" time="03:20">

Assume **1 billion ad clicks/day** (~10K/sec avg, peaking up to **50K–100K clicks/sec** during big events), **2 million active ads**, **< 1 minute dashboard freshness**, **< 500 ms query latency**, and **billing-grade accuracy** (no double-counting duplicates, no silently dropped late mobile clicks).

</Dialogue>

<Dialogue speaker="candidate" time="04:00">

Crystal clear. Here's my roadmap:
1. Quick **ingestion throughput & storage estimation**.
2. **Event schema, query APIs & OLAP storage choice**.
3. **High-level streaming architecture (`Whiteboard v1`)**.
4. **Deep dives** into:
   - **Event Time, Watermarks & Late-Arriving Data**,
   - **Exactness, Deduplication & Reconciliation (Lambda vs. Kappa)**,
   - **Hot-Ad Skew (Super Bowl ad) & Top-K Computation**.
5. **Production ops & wrap-up**.

</Dialogue>

<CoachNote title="Spotting the tension between '1-min freshness' and 'billing accuracy'">

A naive streaming system drops events that arrive 15 minutes late—losing advertiser money! A naive batch system runs nightly—missing the 1-minute live dashboard! Naming that exact tension in Phase 1 sets up **Event-Time Watermarks + Reconciliation** naturally.

</CoachNote>

---

## Phase 2: Back-of-the-Envelope Estimation (5–10 min)

<Dialogue speaker="candidate" time="05:00">

Let's quantify ingestion, raw event storage, and aggregated query storage:

- **Click Ingestion QPS**:
  - `1B clicks/day / 100,000` ≈ **10,000 clicks/sec** average, **50,000–100,000 clicks/sec** peak!
- **Raw Click Log Storage** (mandatory to retain for audit, replay, and billing disputes!):
  - Each click event ≈ **150 bytes** (Avro/Protobuf).
  - `1B/day × 150 bytes` = **150 GB/day** raw (~30 GB/day compressed Parquet on S3) → **~11 TB/year**—super cheap in S3!
- **Aggregated 1-Minute Rollup Storage**:
  - Suppose across 2M active ads, ~200K ads get at least 1 click in any given minute (~5 countries/ad on average = 1M rollup rows/min → ~1.4B rows/day × ~64 bytes ≈ **90 GB/day** uncompressed, **~10–15 GB/day** in a columnar OLAP DB like **ClickHouse / Apache Pinot / Druid**!).
- **Dashboard Query QPS**:
  - Advertisers/internal tools querying dashboards is relatively modest (~1K–5K QPS)—trivial for an OLAP database serving pre-aggregated 1-minute buckets!

Key architectural takeaways:
1. **Never write 100K raw clicks/sec directly into a relational DB**—buffer in **Apache Kafka** and aggregate in memory with **Apache Flink** into **1-minute rollups** (slashing DB writes by 100x–1,000x!).
2. **Always archive immutable raw clicks to S3** alongside the real-time stream so we can replay, re-compute, and audit billing at any time!

</Dialogue>

<Dialogue speaker="interviewer" time="08:40">

Great math—especially justifying raw S3 archival right alongside Flink aggregation. Walk me through the APIs and data schema next.

</Dialogue>

---

## Phase 3: API & Data Model (10–15 min)

<Dialogue speaker="candidate" time="09:20">

### Ingestion Event & Query APIs
1. **Click Event Payload** (emitted by our Ad Redirector / Click Collector to Kafka):
   ```json
   {
     "click_id": "clk_99a81f2c",     // Unique per ad-impression + click for dedup!
     "ad_id": "ad_48291",
     "campaign_id": "cmp_77",
     "user_id": "u_8831",
     "country": "US",
     "device": "IOS",
     "event_time_ms": 1733011205120  // When user ACTUALLY clicked!
   }
   ```
2. **Query Per-Ad Clicks**:
   `GET /api/v1/ads/{ad_id}/clicks?from=2026-12-01T10:00Z&to=2026-12-01T11:00Z&granularity=1m&country=US`
3. **Query Top-K Ads**:
   `GET /api/v1/ads/top?window_minutes=5&limit=100`

### OLAP Aggregated Schema (ClickHouse / Apache Pinot / Druid)
Why a **Columnar OLAP Database (ClickHouse / Pinot)** instead of PostgreSQL? Because advertiser queries filter and sum over time ranges and dimensions (`SUM(click_count) WHERE ad_id = X AND time BETWEEN ... GROUP BY country`). Columnar storage compresses repetitive dimensions by 10x and scans millions of rollup rows in **< 50 ms**!

```sql
-- 1. 1-Minute Pre-Aggregated Rollups (ClickHouse ReplacingMergeTree / SummingMergeTree)
Table: ad_click_rollups_1m
---------------------------------------------------------------------
window_start    DATETIME      -- 1-minute tumbling bucket (Event Time!)
ad_id           BIGINT
campaign_id     BIGINT
country         LOWCARDINALITY(STRING)
device          LOWCARDINALITY(STRING)
click_count     BIGINT
updated_at      DATETIME      -- Supports idempotent upsert / late-data overwrite!
ORDER BY (ad_id, window_start, country, device)

-- 2. Top-K Precomputed Snapshots (Redis / OLAP)
-- Key: "top_ads:1m:{window_start}" -> Sorted list of Top 100 (ad_id, click_count)
```

Notice we include `updated_at` with **`ReplacingMergeTree` (idempotent overwrite/upsert)**! Why? So when a late-arriving event updates minute `10:05`—or when a batch reconciliation job re-writes an exact finalized count for `10:05`—it **cleanly replaces the bucket without ever double-counting**!

</Dialogue>

<Dialogue speaker="interviewer" time="13:45">

Using `ReplacingMergeTree` / idempotent bucket upserts so late-data updates and replays never double-count is a great design choice. Sketch out the v1 architecture.

</Dialogue>

---

## Phase 4: High-Level Architecture (15–25 min)

<Dialogue speaker="candidate" time="14:30">

Let me draw **Whiteboard v1** showing raw click ingestion, dual fan-out to **Flink Real-Time Aggregation** and **S3 Raw Archive**, and the **OLAP Query Service**.

</Dialogue>

<Whiteboard
  version="Whiteboard v1"
  title="Baseline Real-Time Ad Click Aggregation Pipeline"
  caption="Click Collectors write raw events durably to Kafka; Flink computes 1-minute windowed rollups into ClickHouse while raw clicks archive to S3 for replay and billing."
>

```mermaid
flowchart LR
    Users["Users Clicking Ads"] --> Collector["Click Collector / Redirector"]
    Collector -->|"Persist raw click"| Kafka[["Kafka: raw_ad_clicks (Partitioned by ad_id)"]]

    Kafka -->|"Real-time stream"| Flink["Apache Flink (Dedup + 1-Min Tumbling Windows)"]
    Flink -->|"Idempotent 1m rollups"| OLAP[("OLAP DB (ClickHouse / Pinot)")]
    Flink -->|"Top-100 per minute"| TopCache[("Redis Top-K Cache")]

    Kafka -->|"Raw archive (Parquet)"| S3[("S3 Data Lake (Immutable Raw Log)")]

    Dashboard["Advertiser Dashboard"] --> QueryAPI["Reporting Query Service"]
    QueryAPI --> OLAP
    QueryAPI --> TopCache
```

</Whiteboard>

<Dialogue speaker="candidate" time="17:30">

Tracing a click end to end:
1. User clicks an ad → **Click Collector** immediately redirects them to the advertiser's landing page (never blocking UX!) while asynchronously writing the raw click event to **Kafka** (`acks=all`, replicated 3x so zero clicks are lost).
2. Two independent Kafka consumer groups read `raw_ad_clicks`:
   - **Consumer 1 (S3 Archiver)**: Batches raw clicks into compressed Parquet files in **S3** every few minutes for permanent auditability and batch reconciliation.
   - **Consumer 2 (Apache Flink)**: Deduplicates `click_id`, groups into **1-minute tumbling windows**, writes compact rollups to **ClickHouse** (for per-ad queries), and maintains **Top-100 Ads** in **Redis**!
3. Advertisers querying the dashboard hit the **Reporting Query Service**, which reads pre-aggregated 1-minute rollups from ClickHouse in <100 ms!

How does v1 look before we tackle **Event Time & late mobile clicks**, **exact deduplication & Lambda vs. Kappa reconciliation**, and **Super Bowl hot-ad partition skew**?

</Dialogue>

<Dialogue speaker="interviewer" time="20:15">

Clean, readable v1. Now let's stress-test the four gnarliest streaming problems:
1. **Event Time vs. Processing Time**: A mobile user clicks an ad at `10:02:50`, enters an elevator, and the click arrives at our servers at `10:08:10`—how does Flink handle **late-arriving data** without either delaying live dashboards by 10 minutes OR losing the click?
2. **Deduplication & Click Fraud**: How do you deduplicate billions of `click_id`s in Flink without blowing RAM?
3. **Billing-Grade Accuracy**: Compare **Lambda vs. Kappa**—how do we guarantee advertiser invoices are 100% exact even if Flink had a bug or a 2-hour late event?
4. **Hot-Ad Skew**: A Super Bowl ad generates **40,000 clicks/sec** for ONE single `ad_id`—won't partitioning Kafka & Flink by `ad_id` melt a single partition?!

</Dialogue>

---

## Phase 5: Deep Dives & Bottlenecks (25–40 min)

### Deep Dive 1: Event Time, Watermarks & Late-Arriving Data

<Dialogue speaker="candidate" time="21:30">

Never use **Processing Time** (when the server received the event) for ad billing or charts—network hiccups or Kafka lag would distort what actually happened at `10:02`! Always aggregate strictly by **Event Time** (`event_time_ms`, clamped against wild client clock skew using server-signed ad-impression timestamps!).

Now, how do we balance **< 1 minute dashboard freshness** against **late mobile events arriving 10 minutes later**?

**Solution: Bounded Watermarks + Allowed Lateness + Side Output**
1. **Watermark (Fast Dashboard Emission)**:
   - Flink tracks a moving **Watermark** = `max_seen_event_time - 15 seconds`.
   - As soon as the watermark passes `10:03:00` (at ~`10:03:15`), Flink immediately emits the **initial 1-minute rollup** for `[10:02, 10:03)` to ClickHouse—giving advertisers **< 15–30 second live freshness**!
2. **Allowed Lateness (Graceful Updates)**:
   - Rather than closing and discarding the `10:02` window state immediately, we configure **Allowed Lateness = 15 minutes**!
   - When the elevator user's click from `10:02:50` finally arrives at `10:08:10`, Flink updates the `10:02` window count in its **RocksDB state backend** and emits an **updated upsert** to ClickHouse (`ReplacingMergeTree` cleanly overwrites the old count for `10:02`!).
3. **Late Side Output (Events > 15 Minutes Late)**:
   - Any ultra-late event arriving >15 minutes late (e.g., an offline app syncing 2 hours later) is routed to a **Flink Late-Data Side Output → Kafka/S3** and swept cleanly into our **Reconciliation / Billing Layer**—so **not a single valid click is ever silently dropped**!

</Dialogue>

<CoachNote title="Why 'Server-Signed Impression Timestamp' beats trusting raw phone clocks">

Client mobile clocks can be off by hours (or intentionally manipulated by click-fraud bots!). Including a **server-signed `impression_ts` + `impression_id` token** when the ad is rendered lets our Click Collector bound event-time skew and immediately detect forged/replayed clicks!

</CoachNote>

### Deep Dive 2: Scalable Deduplication & Lambda vs. Kappa Accuracy

<Dialogue speaker="interviewer" time="26:45">

Love the bounded watermark + allowed lateness + side output trio. Now address **deduplicating 1B clicks/day** and **Lambda vs. Kappa for billing accuracy**.

</Dialogue>

<Dialogue speaker="candidate" time="27:30">

**1. Exact Click Deduplication & Fraud Filtering**
- We must deduplicate at two levels:
  - **Duplicate Clicks (Retries / Double-Taps)**: Every rendered ad embeds a server-signed unique `impression_id` (`click_id = hash(impression_id)`). In Flink, we keep a keyed **RocksDB TTL state store** of seen `click_id`s for a rolling **1–2 hour window** (1 hour ≈ 40M clicks × 24 bytes ≈ **~1 GB total across the cluster**—tiny for RocksDB!). Any duplicate `click_id` within that window is dropped before counting!
  - **Click Fraud / Bot Filtering**: Run lightweight stateful rules right in Flink (e.g., if one `user_id` or `IP` clicks >10 ads in 10 seconds, flag/quarantine) plus deeper offline ML fraud scoring before finalizing advertiser bills!

**2. Lambda vs. Kappa for Billing-Grade Accuracy**
- **Pure Kappa (Flink only)**: One codebase! If you find a bug, you replay Kafka from offset `0`. *Limitation*: Replaying 30 days of Kafka logs for billing reconciliation or running heavy ML click-fraud graph models is expensive in pure streaming, and Kafka retention is usually bounded (7–14 days).
- **Pragmatic Hybrid / Lambda-Lite** *(My recommendation for Ad Billing)*:
  - **Speed Layer (Apache Flink + Checkpointing)**: Powers the **real-time advertiser dashboard (<1 min freshness)** with `EXACTLY_ONCE` Flink checkpointing + idempotent ClickHouse upserts.
  - **Batch Reconciliation Layer (Hourly / Daily Spark over S3 Parquet)**: Runs over the **immutable S3 raw click archive**, applies exact global deduplication across the full 24h window + deep offline bot/fraud removal + ultra-late mobile clicks, and writes the **finalized, immutable billing totals** (both overwriting `ad_click_rollups_1m` cleanly via `ReplacingMergeTree` AND feeding the **Billing / Invoicing Service**)!
  - *(Better yet: using **Apache Flink's unified Batch+Stream API**, we can even run the **exact same business logic** in both modes—avoiding the classic Lambda dual-codebase maintenance nightmare!)*

</Dialogue>

<Whiteboard
  version="Whiteboard v2"
  title="Event-Time Flink Aggregation + Unified Batch Reconciliation (Billing Exactness)"
  caption="Flink handles <1m live dashboards with 15m allowed lateness; a periodic Batch Reconciliation job over S3 Parquet finalizes exact, fraud-filtered billing numbers."
>

```mermaid
flowchart TB
    Kafka[["Kafka: raw_ad_clicks"]] --> Flink["Flink Stream (RocksDB Dedup + 15s Watermark + 15m Lateness)"]
    Kafka --> Archiver["S3 Parquet Archiver"] --> S3[("S3 Immutable Raw Clicks")]

    Flink -->|"Live 1m Upserts (<30s)"| OLAP[("ClickHouse (ReplacingMergeTree)")]
    Flink -.->|"Ultra-late >15m Side Output"| S3

    S3 --> BatchRecon["Hourly / Daily Reconciliation Job (Exact Dedup + Offline Fraud Filter)"]
    BatchRecon -->|"Finalize / Overwrite 1m Rollups"| OLAP
    BatchRecon -->|"Authoritative Final Counts"| Billing[("Advertiser Billing & Ledger")]
```

</Whiteboard>

### Deep Dive 3: Solving Hot-Ad Skew (Super Bowl Ad) & Top-K Computation

<Dialogue speaker="interviewer" time="33:15">

Last deep dive—and it's a classic scale breaker: during the Super Bowl, **one single `ad_id` gets 40,000 clicks/sec**! If Kafka and Flink partition strictly by `ad_id`, that single partition and Flink subtask will melt down. How do you solve **hot-key skew** AND compute **Top-100 Ads** accurately?

</Dialogue>

<Dialogue speaker="candidate" time="34:00">

Spot on—partitioning naively by `ad_id` is a ticking time bomb during major events!

**Solution: Two-Stage Salted Pre-Aggregation (Local Combine → Global Merge)**

1. **Stage 1 — Salted / Sharded Partitioning (Breaking the Hot Key)**:
   - In Kafka, partition `raw_ad_clicks` by **`click_id`** (uniformly distributed across all partitions—zero hot Kafka brokers!) or by **`ad_id + random_salt(0..99)`** for known hot campaigns!
   - In Flink Stage 1 (`Local Pre-Aggregator`), each parallel subtask deduplicates by `click_id` (if keyed by `click_id` first!) and then **pre-aggregates partial counts per `(ad_id, salt_bucket, window_start)`** every 10–60 seconds!
   - Instead of sending **40,000 individual click events/sec** for the Super Bowl ad to one reducer, 100 Stage-1 subtasks send **just 100 partial sum messages** (`{ad_id: SB, count: 400}`)!
2. **Stage 2 — Global Window Merge**:
   - Stage 2 keys strictly by `(ad_id, window_start)` and simply **sums those 100 partial counts** (`400 × 100 = 40,000`) in microseconds—completely eliminating hot-key backpressure!
3. **Computing Top-100 Ads Across All 2M Ads**:
   - Once Stage 2 emits finalized 1-minute counts `(ad_id, count)`, we compute Top-100 cleanly in two stages too:
     - Each Stage-2 Flink partition keeps a tiny **Min-Heap of size 100** (finding its local Top-100 ads for minute `10:02` in `O(N log 100)` time).
     - A single final **Global Top-K Merger** collects only `num_partitions × 100` items (e.g., `32 × 100 = 3,200` numbers—microseconds!), merges the true global **Top-100**, and writes it to **Redis (`top_ads:1m:10:02`)**!
   - For multi-minute queries like *"Top 100 ads over the last 5 minutes"*, either run a **5-minute sliding window** (1-minute slide) in Flink directly, or query ClickHouse's pre-aggregated 1-minute table (`SUM(click_count) GROUP BY ad_id ORDER BY sum DESC LIMIT 100`)—which scans only 5 minutes of rollups in ~50 ms!

</Dialogue>

<Whiteboard
  version="Whiteboard v3"
  title="Two-Stage Salted Pre-Aggregation & Distributed Top-K Pipeline"
  caption="Salting hot ad_ids across Stage-1 combiners collapses 40K clicks/sec into 100 partial sums, feeding a skew-free Global Merger and Top-100 Min-Heap."
>

```mermaid
flowchart LR
    Kafka[["Kafka: raw_ad_clicks (Uniform by click_id)"]] --> S1["Stage 1: Dedup (by click_id) + Salted Local Pre-Agg (ad_id, salt 0..99)"]
    S1 -->|"100 partial sums (not 40K clicks!)"| S2["Stage 2: Global Sum by (ad_id, 1m_window)"]
    S2 --> OLAP[("ClickHouse 1m Rollups")]
    S2 --> LocalHeap["Per-Partition Min-Heap (Local Top-100)"]
    LocalHeap --> GlobalTopK["Global Top-100 Merger"]
    GlobalTopK --> Redis[("Redis: top_ads:1m:{ts}")]
```

</Whiteboard>

<CoachNote title="Why keying Stage 1 by click_id THEN pre-aggregating solves TWO problems at once">

Notice the beauty of ordering the Flink DAG as **`keyBy(click_id)` (uniform dedup!) → local combine by `(ad_id, salt)` → `keyBy(ad_id)` (global sum)**:
1. Deduplication is 100% exact AND completely free of `ad_id` skew (because `click_id` hashes uniformly!).
2. Hot Super Bowl ads never overwhelm a single Flink subtask!

</CoachNote>

---

## Phase 6: Wrap-up & Production Readiness (40–45 min)

<Dialogue speaker="interviewer" time="40:15">

We have a few minutes left. How would you monitor the health and accuracy of this streaming pipeline in production?

</Dialogue>

<Dialogue speaker="candidate" time="40:45">

Four high-signal operational checks I'd wire up immediately:

1. **Stream Freshness & Watermark Lag**:
   - Monitor **Kafka consumer lag** and **Flink Event-Time Watermark Lag (`now - watermark`)**. If watermark lag crosses 60 seconds (e.g., due to a stalled partition or RocksDB checkpoint slowdown), alert immediately!
2. **Real-Time vs. Batch Reconciliation Drift**:
   - Track the percentage delta between **Flink's live counts** and the **hourly Batch Reconciliation counts** per hour! Normally drift should stay under **< 0.5%** (just ultra-late clicks and offline fraud removal). If drift suddenly jumps to 5%, we immediately catch a streaming bug or silent event drop!
3. **Checkpoint Health & Backpressure**:
   - Monitor Flink checkpoint duration & failure rate (using incremental RocksDB checkpoints to S3 so checkpoints finish in <2s without pausing ingestion) and per-subtask backpressure ratio to spot emerging hot-key skew early.
4. **End-to-End Synthetic Canary Clicks**:
   - Inject synthetic test clicks (for an internal canary `ad_id`) every minute at the Click Collector and assert they show up in ClickHouse within 45 seconds—catching broken schema changes, dead pipelines, or stalled watermarks end to end!

</Dialogue>

<Dialogue speaker="interviewer" time="43:45">

Tracking live-vs-batch reconciliation drift and injecting synthetic canary clicks end to end is awesome operational rigor. Really strong interview!

</Dialogue>

---

## Summary

### 1. Final Architecture Overview

A real-time ad click aggregator balances **sub-minute live dashboards** against **billing-grade financial exactness**:

- **Durable Ingestion**: Click Collectors redirect users immediately while persisting server-timestamped raw clicks to **Kafka** (`acks=all`, uniformly partitioned by `click_id`) and archiving raw Parquet logs permanently to **S3**.
- **Skew-Free Stream Aggregation**: **Apache Flink** executes a **Two-Stage DAG**—uniformly deduplicating `click_id` in RocksDB, pre-aggregating hot ads via **salted local combiners**, and emitting **Event-Time 1-minute rollups** using **15s Watermarks + 15m Allowed Lateness + Late Side Outputs**.
- **Serving & Top-K**: Rollups upsert idempotently into **ClickHouse (`ReplacingMergeTree`)** for <100 ms dimensional queries, while partitioned Min-Heaps compute **Global Top-100 Ads** in **Redis**.
- **Billing Reconciliation**: An hourly/daily unified **Batch Reconciliation job** over S3 Parquet applies full-window dedup, late mobile clicks, and offline fraud filtering to finalize authoritative billing totals.

### 2. Key Trade-offs Matrix

| Decision | Options Considered | Chosen Approach | Why |
| :--- | :--- | :--- | :--- |
| **Window Time Basis** | Processing Time vs. Event Time + Watermarks | **Event Time (Server-Signed Impression Bound) + Watermarks** | Keeps hourly/minute charts and billing accurate even during network lag or Kafka backlogs. |
| **Late Data Handling** | Drop late events vs. Delay dashboard 15m vs. Allowed Lateness + Side Output | **15s Watermark + 15m Allowed Lateness + Side Output** | Gives <30s live freshness while updating late elevator clicks cleanly and never losing revenue. |
| **Architecture Pattern** | Pure Batch vs. Pure Kappa vs. Unified Stream + Batch Reconciliation | **Flink Stream + Periodic Batch Reconciliation (Unified Logic)** | Pairs real-time dashboards with 100% auditable, fraud-filtered, replayable billing numbers. |
| **Hot-Ad Skew** | Partition by `ad_id` vs. Salted Two-Stage Pre-Aggregation | **Uniform `click_id` Dedup → Salted Pre-Agg → Global Sum** | Collapses 40K clicks/sec on a Super Bowl ad into 100 partial sums—zero hot-partition meltdowns. |
| **Analytics Storage** | Row-oriented RDBMS vs. Columnar OLAP (ClickHouse / Pinot) | **ClickHouse (`ReplacingMergeTree`) + Redis (Top-K)** | Compresses dimensional rollups 10x, serves range queries in <50 ms, and supports idempotent upserts. |

### 3. Reusable Design Patterns

1. **Event-Time Watermarks + Allowed Lateness + Side Outputs**: The canonical pattern for any real-time analytics pipeline that needs both low latency and zero dropped late mobile events.
2. **Two-Stage Salted Pre-Aggregation (Local Combine → Global Merge)**: Universal defense against hot-key skew in Kafka/Flink/Spark aggregations (viral ads, trending hashtags, celebrity counters).
3. **Immutable Raw Log Archive + Idempotent Upsert Sink**: Archiving raw events to S3 and using idempotent overwrites (`ReplacingMergeTree`) makes bug recovery and billing reconciliation painless.
4. **Live-vs-Batch Drift Alerting**: Continuously comparing streaming output against reconciled batch truth is the fastest way to catch silent streaming correctness bugs.

### 4. Common Pitfalls & Interview Red Flags

- **Using Processing Time instead of Event Time**: A 5-minute Kafka consumer restart shifts millions of clicks into the wrong billing hour.
- **Partitioning Kafka/Flink strictly by `ad_id`**: A single viral or Super Bowl ad melts one partition while the other 99 sit idle.
- **Dropping late-arriving mobile clicks**: Silently loses real advertiser spend and breaks reconciliation.
- **Writing 100K raw clicks/sec straight to PostgreSQL**: Saturates DB I/O instead of pre-aggregating into 1-minute rollups in Flink.
- **Ignoring click deduplication & fraud**: Counting retried mobile requests or bot farms directly into advertiser invoices.

### 5. Useful English Phrases from This Interview

- *"This problem sits right at the tension between sub-minute dashboard freshness and billing-grade exactness."*
- *"We aggregate strictly by Event Time—bounded by server-signed impression timestamps so client clock skew or fraud bots can't manipulate windows."*
- *"A 15-second watermark gives fast live dashboards, 15 minutes of allowed lateness updates delayed mobile clicks cleanly, and a side output ensures ultra-late clicks are never dropped."*
- *"Partitioning naively by `ad_id` breaks during a Super Bowl ad; two-stage salted pre-aggregation collapses 40,000 clicks/sec into 100 partial sums."*
- *"Using `ReplacingMergeTree` makes both late-data updates and batch reconciliation overwrites completely idempotent."*
