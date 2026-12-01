# 08. Design Search Autocomplete (Typeahead)

> **Prompt:** *"Design a search autocomplete / typeahead service like Google Search or Amazon product search that returns the top 5–10 query suggestions in real time as a user types each character."*

<PracticeBar
  difficulty="Medium"
  level="Senior (L5)"
  duration="45 min"
  :topics="[
    'Trie & Top-K Precomputation',
    'Read/Write Path Decoupling',
    'Offline Aggregation & Sampling',
    'Multi-Tier Caching (Browser/CDN/Trie)',
    'Prefix Sharding & Hot Prefixes',
    'Content Moderation & Trending Queries'
  ]"
/>

---

## Phase 1: Clarify Requirements & Scope (0–5 min)

<Dialogue speaker="interviewer" time="00:00">

Hi there! Today let's design a Search Autocomplete (Typeahead) system—the dropdown suggestions you see as you type into a search bar like Google or Amazon. Where would you like to start?

</Dialogue>

<Dialogue speaker="candidate" time="00:30">

Fun problem—typeahead is a great mix of classic data structures (Tries) and ultra-low-latency read-heavy distributed systems. Let me clarify scope first.

On **functional requirements**:
1. Given a **prefix** typed by the user (e.g., `"sys"`), return the **top 5 suggestions** ranked by query popularity/frequency.
2. Are we matching strictly **from the beginning of the query (prefix match)**, or also mid-string substring matching and fuzzy typo correction?
3. Should suggestions stay **English lowercase** to start (and keep multi-language/Unicode in mind), and do we need a **content filter** to block offensive or banned queries?
4. Do suggestions need to update **on every single search in real time**, or is periodic freshness (say every hour or day, plus a fast path for breaking trends) acceptable?

</Dialogue>

<Dialogue speaker="interviewer" time="01:55">

Let's focus on **prefix matching** returning the **top 5 suggestions**, with **content filtering** for inappropriate terms. Normal popularity updates can be **asynchronous / near-real-time (hourly or daily)**—we don't need a search submitted 1 second ago to change rankings instantly, though feel free to mention how breaking news trends could work.

</Dialogue>

<Dialogue speaker="candidate" time="02:35">

Awesome—knowing that rankings can be updated asynchronously makes the read path dramatically cleaner and faster! On the **non-functional side**:
- Scale: Say **10 million DAU** (or larger, like 100M DAU) and roughly how many keystrokes per search?
- Latency: For typeahead to feel instantaneous while typing, server response time needs to stay **under 50–100 ms p99** (ideally <30 ms at the backend).
- Availability: High availability—and if typeahead ever degrades, the user can still hit Enter and run normal search.

</Dialogue>

<Dialogue speaker="interviewer" time="03:20">

Let's plan for **50 million DAU**, each performing **10 searches/day** with an average query length of **15 characters**. Target **under 50 ms p99** end-to-end (around **< 20 ms backend**).

</Dialogue>

<Dialogue speaker="candidate" time="04:00">

Crystal clear. Here's my roadmap:
1. Quick **QPS and memory estimation** (keystroke amplification!).
2. **API & Trie data structure design** (precomputed Top-K per node).
3. **High-level architecture** (`Whiteboard v1`) splitting the **Online Serving Path** from the **Offline Data-Gathering Pipeline**.
4. **Deep dives** into **Trie memory/sharding & hot prefixes**, **multi-tier caching + debouncing**, and **live updates without read pauses (plus breaking trends)**.
5. **Production ops & wrap-up**.

</Dialogue>

<CoachNote title="Why clarifying 'synchronous vs. asynchronous ranking updates' is pivotal">

If you try to mutate a shared in-memory Trie live on every single incoming search query at 200K QPS, lock contention destroys latency. Confirming that ranking freshness can lag by minutes/hours unlocks a **lock-free, immutable read-only Trie snapshot** architecture!

</CoachNote>

---

## Phase 2: Back-of-the-Envelope Estimation (5–10 min)

<Dialogue speaker="candidate" time="05:00">

Let's compute the numbers—especially watching out for **keystroke amplification**:

- **Completed Searches/Day**: `50M DAU × 10 searches` = **500M searches/day** (`~5,000 searches/sec` avg).
- **Autocomplete QPS (Keystrokes)**:
  - Each search averages 15 characters; even with client-side debouncing (~100 ms) cutting raw keystrokes roughly in half, that's ~8 typeahead requests per search → **4 billion autocomplete requests/day**!
  - Average QPS: `4B / 100,000` = **40,000 QPS** average, **~120,000+ QPS** at peak!
- **Distinct Query Corpus & Memory Size**:
  - Suppose we keep the top **50 million unique popular queries** (dropping one-off typos/gibberish that only appeared once).
  - Average query length = 20 bytes → raw strings ≈ `50M × 20B` = **1 GB**.
  - Wait—what about the **Trie**? If we store prefix nodes up to length 30–50 and cache the **Top 5 suggestion strings** (or IDs) at each node:
    - Say ~50M Trie nodes × ~150 bytes (with string interning / IDs + 5 pointers) ≈ **7.5–15 GB**!
    - **Huge realization**: **15 GB fits completely inside the RAM of a single modern server (64–128 GB RAM)!** Or if our corpus grows 10x (500M queries ≈ 150 GB), we can cleanly shard across just a handful of prefix-partitioned servers!

Key architectural takeaways:
1. **120K peak read QPS** + **<20 ms backend latency** means we should serve strictly from **in-memory immutable Tries** behind **Browser + CDN/Edge caching**.
2. **Client debouncing + caching short prefixes (`"a"`, `"ap"`) at the CDN** can eliminate **70–80%** of backend traffic before it even reaches our servers!

</Dialogue>

<Dialogue speaker="interviewer" time="08:45">

Spotting both the keystroke amplification and the fact that the entire active Trie fits in ~15 GB of RAM (so we can replicate it horizontally easily!) is awesome. Let's design the API and Trie structure.

</Dialogue>

---

## Phase 3: API & Core Data Structure (10–15 min)

<Dialogue speaker="candidate" time="09:30">

### Autocomplete API
```http
GET /api/v1/suggest?q=sys&locale=en-US&limit=5
```
Response (`200 OK`, cacheable via `Cache-Control: public, max-age=300` for popular short prefixes):
```json
{
  "prefix": "sys",
  "suggestions": [
    "system design interview",
    "system of a down",
    "system requirements lab",
    "system restore windows 11",
    "system monitor"
  ]
}
```
Notice we normalize `q` on both client and server: lowercase, trim leading whitespace, collapse multiple spaces, and cap prefix length at **50 characters** (nobody types a 200-char query expecting prefix autocomplete!).

### Optimizing the Trie for O(1) Top-K Lookup
A textbook Trie walks down to the prefix node (`O(p)` where `p <= 50`) and then runs a DFS over the entire subtree to collect and sort all child words—which for `"a"` scans **millions of nodes** (`O(N)` = seconds!).

**Two critical production optimizations**:
1. **Cache Top-K (`K = 5`) at Every Node**:
   - During offline build, precompute and store the **top 5 `(query_string, score)`** directly on *every* Trie node!
   - Lookup time drops from `O(subtree)` to strictly **`O(p)`**—walking at most 50 pointers in RAM takes **< 0.1 milliseconds**!
2. **Compressed Trie (Radix Tree) + String Interning**:
   - Compress single-child chains (e.g., `"s-y-s-t-e-m"` becomes one edge `"system"` instead of 6 separate nodes) and store 4-byte integer `query_id` pointers to a flat string pool instead of duplicating strings across parent nodes—cutting RAM usage by **4x–6x**!

</Dialogue>

<Dialogue speaker="interviewer" time="13:30">

Precomputing Top-5 at every node plus Radix compression is textbook perfection. Let's see the end-to-end architecture now.

</Dialogue>

---

## Phase 4: High-Level Architecture (15–25 min)

<Dialogue speaker="candidate" time="14:15">

Let me draw **Whiteboard v1** showing the two decoupled halves of the system: the **Ultra-Fast Read Path** and the **Async Data-Gathering & Trie-Builder Pipeline**.

</Dialogue>

<Whiteboard
  version="Whiteboard v1"
  title="Baseline Autocomplete Architecture (Decoupled Serving & Offline Pipeline)"
  caption="Read servers serve lock-free in-memory Tries behind CDN caching; search logs flow asynchronously through Kafka and batch aggregation to rebuild fresh Trie snapshots."
>

```mermaid
flowchart TB
    subgraph ReadPath["Online Serving Path (< 20ms)"]
        Client["Browser / Mobile (Debounce 100ms + Local Cache)"] --> CDN["CDN / Edge Cache (Hot 1-3 char prefixes)"]
        CDN -->|"Cache Miss"| LB["Load Balancer"]
        LB --> TrieSvc["Trie Serving Fleet (In-Memory Immutable Radix Trie)"]
    end

    subgraph WritePath["Offline Data & Trie Pipeline"]
        SearchLogs["Search Service Logs"] -->|"Sampled Events"| Kafka[["Kafka: search_queries"]]
        Kafka --> Agg["Batch / Stream Aggregator (Spark / Flink)"]
        Agg --> Filter["Moderation & Blocklist Filter"]
        Filter --> Builder["Trie Snapshot Builder"]
        Builder --> S3[("Snapshot Store (S3)")]
        S3 -.->|"Atomic Blue/Green Reload"| TrieSvc
    end
```

</Whiteboard>

<Dialogue speaker="candidate" time="17:45">

Tracing both paths on v1:

- **Online Serving Path**:
  1. As a user types, the client applies **100 ms debouncing** (canceling stale in-flight requests via `AbortController` so responses never arrive out of order) and checks a small **in-browser LRU cache** (handling Backspace instantly!).
  2. Short, ultra-hot prefixes (`"a"`, `"am"`, `"sys"`) hit **CDN / Edge Cache** (`max-age=300s`), absorbing ~70% of traffic in <10 ms globally.
  3. Cache misses reach our stateless **Trie Serving Fleet**, where each server holds an **immutable in-memory Radix Trie** and returns Top-5 in **<1 ms**.
- **Offline Data Pipeline**:
  1. Whenever a user submits a *completed* search (not partial keystrokes!), the Search Service emits a **sampled log event** (say 1-in-10 or 1-in-100 sampling at massive scale—statistically preserving top rankings while slashing pipeline costs by 10x!) to **Kafka**.
  2. A **Spark/Flink Aggregator** computes time-decayed query frequencies (e.g., exponential decay over the last 7 days so old queries fade out naturally).
  3. A **Safety Filter** removes hate speech, PII (credit cards, SSNs, emails), and legally banned queries.
  4. The **Trie Builder** compiles a compact binary **Trie Snapshot**, uploads it to **S3**, and serving nodes hot-swap it atomically in RAM!

How does this v1 look before we tackle zero-downtime reloads, sharding beyond single-machine RAM, and real-time trending queries?

</Dialogue>

<Dialogue speaker="interviewer" time="20:30">

Super clean separation of read and write paths. Let's dig into three tough questions:
1. How do serving servers **reload a 15 GB Trie snapshot** every hour without pausing reads or running out of RAM?
2. Suppose we expand globally to 50 languages and 500M unique queries so the Trie grows to **200 GB** and no longer fits on one server—how do you **shard it without hotspots**?
3. What if a major **breaking news event** happens right now—how do we surface `"earthquake california"` within 2 minutes instead of waiting for tomorrow's batch rebuild?

</Dialogue>

---

## Phase 5: Deep Dives & Bottlenecks (25–40 min)

### Deep Dive 1: Zero-Downtime Snapshot Reloads & Sharding Without Hotspots

<Dialogue speaker="candidate" time="21:30">

**1. Zero-Downtime Reload (Double Buffering / Memory-Mapped Snapshots)**
- Never mutate a live Trie in place while reader threads traverse it!
- Instead, the **Trie Builder** serializes the Radix Trie into a **flat, pointer-free binary file** (using integer array offsets instead of heap pointers—zero deserialization cost and zero GC pause!).
- A serving node downloads the new snapshot from S3 to local NVMe, **`mmap()`s** it into memory (or warms pages in the background), and flips a single **atomic pointer** (`current_trie.store(new_trie)`).
- Old in-flight requests finish on the previous snapshot via reference counting, and once drained, the old snapshot is unmapped cleanly. Zero lock contention, zero GC pause!

**2. Sharding a 200 GB Global Trie Without Hotspots**
- First, **partition by `locale / language`** (`en-US`, `ja-JP`, `es-ES`): a user typing English never needs Japanese Trie nodes, which immediately cuts per-cluster corpus size dramatically!
- Second, within a giant language like English (`en-US`), **never shard naively by first letter (`a`–`z` = 26 shards)**! Why? Because `"s"`, `"c"`, and `"p"` have 10x more queries and traffic than `"x"`, `"y"`, `"z"`—creating huge hotspots!
- **Better Sharding — Range-Balanced Prefix Sharding (Dynamic Prefix Map)**:
  - During the offline build, analyze **actual query volume and node size** across 2-character prefixes (`"aa"`..`"zz"`).
  - Pack prefixes into balanced shards using a small **Shard Map** (e.g., Shard 1: `a–am`, Shard 2: `an–az`, ..., Shard 8: `u–z`) so every shard holds ~equal memory AND ~equal QPS!
  - The API Gateway / Router caches this tiny 2 KB Shard Map and routes `q="amazon"` straight to Shard 1 in O(1).

</Dialogue>

<Whiteboard
  version="Whiteboard v2"
  title="Balanced Prefix Sharding & Memory-Mapped Atomic Reload"
  caption="Partitioning by locale and traffic-balanced prefix ranges eliminates letter-frequency hotspots; mmap binary snapshots enable zero-GC reloads."
>

```mermaid
flowchart TB
    CDN["CDN / Edge Cache"] --> Router["Prefix Router (Cached Range Map)"]
    Router -->|"en-US: a..am"| S1["Trie Shard 1 (mmap v42 -> v43)"]
    Router -->|"en-US: an..c"| S2["Trie Shard 2 (mmap v42 -> v43)"]
    Router -->|"en-US: s..sz"| S3["Trie Shard 3 (mmap v42 -> v43)"]
    Router -->|"en-US: t..z"| S4["Trie Shard 4 (mmap v42 -> v43)"]

    S3Store[("S3 Versioned Binary Snapshots")] -.->|"Download + mmap + Atomic Swap"| S1
    S3Store -.->|"Download + mmap + Atomic Swap"| S2
    S3Store -.->|"Download + mmap + Atomic Swap"| S3
    S3Store -.->|"Download + mmap + Atomic Swap"| S4
```

</Whiteboard>

<CoachNote title="Why 'Flat Binary mmap Snapshot' is an impressive systems detail">

Loading a 15 GB Trie of millions of Java/Go heap objects triggers huge GC stop-the-world pauses during hourly reloads. Compiling the Trie offline into a **contiguous flat byte array with integer offsets** (`mmap`ed directly off NVMe) eliminates both serialization time and GC pauses!

</CoachNote>

### Deep Dive 2: Surfacing Breaking News & Trending Queries in Real Time

<Dialogue speaker="interviewer" time="27:30">

Love the flat `mmap` snapshot and balanced prefix sharding. Now how do we solve **breaking news**—say a surprise championship win happens at 8:02 PM and millions of people start typing `"world cup..."` before our hourly/daily batch rebuild finishes?

</Dialogue>

<Dialogue speaker="candidate" time="28:15">

We don't want to rebuild the entire 50M-query base Trie every 60 seconds—that's wasteful and risky. Instead, we use a **Two-Tier Delta Merge (Base Trie + Tiny Live Trending Overlay)**—a classic Lambda-style split:

1. **Base Trie (Rebuilt hourly/daily)**:
   - Holds the long-tail 50 million queries with exponential time decay (`score_new = score_old × 0.9 + today_count`).
2. **Real-Time Trending Overlay (Updated every 30–60 seconds)**:
   - A **Flink** streaming job consumes `search_queries` from Kafka in **1-minute sliding windows**, tracking heavy hitters via a space-efficient **Count-Min Sketch + Top-K Min-Heap**.
   - Queries whose velocity spikes sharply above baseline (e.g., >5x normal Z-score) pass through a fast safety filter and get pushed into a **tiny in-memory Trending Trie** (~only 10,000–50,000 active trending phrases ≈ a few megabytes!).
3. **Merge at Serve Time**:
   - On `GET /suggest?q=world`, the Trie Server queries **both** the Base Trie (Top 5) and the tiny Trending Overlay (Top 5)—each takes <0.1 ms—merges and deduplicates the 10 candidates (boosting trending velocity), and returns the final Top 5!

This gives us **1-minute freshness for breaking trends** while keeping the 50M-query Base Trie completely rock-solid and cheap to rebuild!

</Dialogue>

<Whiteboard
  version="Whiteboard v3"
  title="Hybrid Base Trie + Real-Time Trending Overlay & Safety Filter"
  caption="Merging a stable hourly Base Trie with a tiny 1-minute Flink Trending Overlay delivers breaking-news freshness at sub-20ms latency."
>

```mermaid
flowchart TB
    Kafka[["Kafka: search_queries"]] --> Batch["Hourly Batch Aggregator (Spark)"]
    Kafka --> Stream["1-Min Streaming Heavy Hitters (Flink + Count-Min Sketch)"]

    Batch --> Safety["PII & Abuse Filter"] --> BaseSnap[("Base Trie Snapshot (50M queries)")]
    Stream --> FastFilter["Fast Blocklist Filter"] --> TrendPush["Trending Overlay (Top 20K spikes)"]

    BaseSnap -.->|"Hourly mmap swap"| TrieSrv["Trie Serving Node (Merge Top-5 + Top-5)"]
    TrendPush -.->|"60s live push"| TrieSrv

    TrieSrv -->|"Kill-Switch Blacklist Check"| Resp["Final Top-5 Suggestions"]
```

</Whiteboard>

### Deep Dive 3: Instant Emergency Takedowns & Client UX Details

<Dialogue speaker="interviewer" time="34:15">

One quick safety question: what if a trending autocomplete suggestion turns out to be a **PR disaster, defamation, or leaked PII**—we can't wait an hour for the next Trie snapshot to remove it! How do you kill a bad suggestion in seconds?

</Dialogue>

<Dialogue speaker="candidate" time="34:50">

Great catch—relying solely on offline filtering is too slow for Trust & Safety emergencies.

- Keep a **Runtime Denylist / Kill-Switch** (pushed via `etcd` / Config Service to every Trie Server within **2–5 seconds**).
- That's also why each Trie node actually precomputes **Top `K + buffer`** (say **Top 10** instead of strictly 5!):
  - At serve time, the Trie Server filters out any candidate matching the live denylist (and purges affected CDN prefix keys via fast purge API), then slices the first **5 clean results**!
  - Even if 2 suggestions get banned mid-hour, users still seamlessly receive 5 valid suggestions without waiting for a rebuild.
- And on the **client side**, two small details make typeahead feel buttery smooth:
  1. **Debounce 100–150 ms** + **cancel stale requests** (or ignore responses whose sequence number is older than the latest input) so a slow response for `"ap"` never overwrites `"apple"`.
  2. **Personalization hook**: Optionally blend 1–2 items from the user's own local recent search history at the top of the dropdown—zero extra backend load!

</Dialogue>

<CoachNote title="Why storing 'Top 10' when returning 'Top 5' is a clever safeguard">

Precomputing a small buffer (`Top 10` for a `Top 5` API) lets you apply live Trust & Safety denylists, regional legal blocks, or user-specific filters at serve time without ever returning an awkwardly short 3-item list!

</CoachNote>

---

## Phase 6: Wrap-up & Production Readiness (40–45 min)

<Dialogue speaker="interviewer" time="40:15">

We have a few minutes left. What would you monitor in production, and what's the first thing you'd build if we had more time?

</Dialogue>

<Dialogue speaker="candidate" time="40:45">

Four key operational focus areas:

1. **Latency & Cache Efficiency**:
   - Monitor **CDN cache hit ratio** (target >70% on 1–3 char prefixes), **backend p99 latency** (<20 ms), and **zero-result rate** (a sudden spike in empty suggestions signals a corrupted snapshot!).
2. **Snapshot Validation Gate (Canary Before Fleet Rollout)**:
   - Never push a freshly built Trie snapshot to 100% of servers blindly! Run automated sanity checks on the builder output (total query count within ±10% of yesterday, top 100 benchmark prefixes return expected results, blocklist regression tests pass), then canary to **1% of servers** before rolling out globally.
3. **Graceful Degradation**:
   - If the Trending Overlay stream lags or breaks, serve cleanly from the Base Trie alone. If Trie servers are overloaded, serve slightly stale CDN responses (`stale-while-revalidate`).
4. **Next Evolutions (With More Time)**:
   - **Typo tolerance** (precomputing common 1-edit-distance misspellings or phonetic keys like `"recieve" -> "receive"` inside the offline pipeline rather than expensive live Levenshtein search).
   - **Personalized / geo-aware suggestions** (regional shards or passing coarse `city/country` bucket to boost local places like `"weather"` or `"DMV near me"`).

</Dialogue>

<Dialogue speaker="interviewer" time="43:40">

Canarying snapshots with automated top-100 prefix checks and precomputing typo redirects offline are fantastic engineering touches. Great job!

</Dialogue>

---

## Summary

### 1. Final Architecture Overview

A real-time search autocomplete system decouples **sub-20ms lock-free reads** from **asynchronous query aggregation**:

- **Client & Edge**: 100 ms debouncing, local LRU cache (for Backspace), and **CDN edge caching** absorb ~70% of short-prefix keystroke traffic before it hits the origin.
- **Serving Fleet**: Stateless servers hold **flat, memory-mapped (`mmap`) immutable Radix Tries** sharded by **locale + traffic-balanced prefix ranges**, precomputing **Top 10** suggestions at every node for strictly `O(p)` lookup (<1 ms).
- **Freshness & Trends**: An hourly/daily **Spark** pipeline aggregates sampled search logs with exponential time decay into the Base Trie, while a 1-minute **Flink** heavy-hitter stream feeds a tiny **Trending Overlay** merged at serve time.
- **Safety**: Offline PII/abuse filtering plus a **live 2-second Runtime Denylist** (enabled by the Top-10 buffer) guarantees rapid emergency takedowns.

### 2. Key Trade-offs Matrix

| Decision | Options Considered | Chosen Approach | Why |
| :--- | :--- | :--- | :--- |
| **Trie Querying** | Live subtree DFS vs. Precomputed Top-K per node | **Precomputed Top-10 at every node (Radix compressed)** | Turns `O(subtree)` million-node scans into strictly `O(prefix_len)` (<1 ms) lookups while supporting live denylist filtering. |
| **Updating the Trie** | Live in-place mutation vs. Offline Snapshot + Atomic Swap | **Immutable `mmap` Snapshot + Tiny Live Trending Overlay** | Eliminates read/write lock contention and GC pauses while still surfacing breaking trends within 60 seconds. |
| **Sharding Strategy** | First-letter (`a`–`z`) vs. Traffic-Balanced Prefix Ranges | **Locale + Traffic-Balanced Prefix Ranges** | Avoids 10x skew between popular letters (`s`, `c`) and rare letters (`x`, `z`). |
| **Log Ingestion** | Log 100% of queries vs. Sampled completed searches | **Sampled completed searches (e.g., 1-in-10)** | Statistically preserves popular rankings while slashing Kafka/Spark ingestion costs by an order of magnitude. |
| **Caching Layers** | Origin-only vs. Browser + CDN + Origin Trie | **Multi-Tier (Browser + CDN + In-Memory Trie)** | Short prefixes (`"a"`, `"am"`) are wildly repetitive—CDN absorbs ~70% of 120K peak QPS at <10 ms globally. |

### 3. Reusable Design Patterns

1. **Precomputation on Read-Heavy Trees**: When writes can be asynchronous, pre-materializing Top-K results directly on internal index nodes converts linear scans into constant-time hops.
2. **Flat `mmap` Snapshots + Atomic Pointer Swap**: Compiling read-only indexes offline into pointer-free binary blobs avoids deserialization overhead and stop-the-world GC pauses during updates.
3. **Base + Live Delta Overlay (Lambda Merge)**: Pair a large, stable batch index with a tiny real-time streaming overlay to get both scale and 1-minute freshness.
4. **Top-(K + Buffer) for Live Filtering**: Precompute slightly more candidates than you display so runtime safety/policy filters never leave gaps in the UI.

### 4. Common Pitfalls & Interview Red Flags

- **Mutating the Trie live on every incoming search**: Causes severe lock contention and inconsistent state at 120K QPS.
- **Forgetting keystroke amplification**: Estimating QPS from completed searches instead of keystrokes underestimates read load by 8x–15x.
- **Sharding alphabetically 1 letter per shard (`a`..`z`)**: Creates massive hotspots on common letters (`s`, `c`, `a`).
- **Ignoring out-of-order responses on the client**: Without request cancellation/sequence checking, a slower response for `"ap"` overwrites `"apple"`.
- **No fast kill-switch for offensive/PII suggestions**: Waiting 24 hours for a batch rebuild to remove a harmful autocomplete suggestion is unacceptable in production.

### 5. Useful English Phrases from This Interview

- *"Because rankings can update asynchronously, we can serve strictly from lock-free, immutable in-memory Trie snapshots."*
- *"Keystroke amplification turns 5,000 searches/sec into over 120,000 autocomplete QPS at peak—so client debouncing and CDN caching on short prefixes are huge levers."*
- *"Naive first-letter sharding creates massive skew between `s` and `z`; instead, we build traffic-balanced prefix ranges offline."*
- *"Compiling the Radix Trie into a flat binary file and `mmap`-ing it lets us hot-swap 15 GB snapshots with an atomic pointer flip and zero GC pause."*
- *"We precompute Top 10 at each node even though we only return Top 5, so a live Trust & Safety denylist can suppress bad terms instantly without leaving gaps."*
