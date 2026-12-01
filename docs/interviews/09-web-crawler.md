# 09. Design a Web Crawler

> **Prompt:** *"Design a polite, fault-tolerant distributed web crawler that continuously discovers, downloads, and refreshes billions of web pages to feed a search engine's indexing pipeline."*

<PracticeBar
  difficulty="Medium-Hard"
  level="Senior (L5)"
  duration="45 min"
  :topics="[
    'URL Frontier (Priority & Politeness)',
    'Bloom Filter URL Deduplication',
    'SimHash Content Deduplication',
    'DNS Caching & Crawler Traps',
    'Robots.txt & Recrawl Scheduling',
    'Distributed Fault Tolerance'
  ]"
/>

---

## Phase 1: Clarify Requirements & Scope (0–5 min)

<Dialogue speaker="interviewer" time="00:00">

Welcome! Today's design problem is a classic distributed systems challenge: design a web-scale distributed Web Crawler that continuously fetches pages for a search engine. Where would you like to start?

</Dialogue>

<Dialogue speaker="candidate" time="00:30">

Awesome problem—crawlers look like a simple BFS graph traversal on paper, until politeness, spider traps, and billions of duplicate pages show up! Let me clarify scope first.

On **functional requirements**:
1. Starting from a set of **seed URLs**, continuously fetch HTML pages, extract outgoing links, store the raw HTML/content for downstream indexing, and schedule newly discovered links for crawling.
2. Respect **politeness**: honor each site's `robots.txt` rules and avoid overwhelming any single web server with too many concurrent requests.
3. **Deduplicate** both previously crawled URLs and near-duplicate page contents.
4. Support **periodic recrawling** so high-churn sites (like news homepages) stay fresh while static archives are crawled rarely.
5. Should we focus mainly on **HTML text pages** (and skip full search indexing/ranking and heavy JS headless-browser rendering except briefly noting where it fits)?

</Dialogue>

<Dialogue speaker="interviewer" time="02:00">

Yes—stick to HTML crawling, politeness, deduplication, and recrawl freshness. Keep full-text search indexing out of scope, and briefly note how you'd handle JS-heavy pages if time permits.

</Dialogue>

<Dialogue speaker="candidate" time="02:30">

Great. On the **non-functional side**:
- How many pages per month (or per second) are we aiming to crawl?
- What is our average page size, and how long should we retain crawled HTML?
- Fault tolerance: Crawler nodes will inevitably crash or hit malicious slow/infinite sites—so **robustness against traps and partial failures** is key.

</Dialogue>

<Dialogue speaker="interviewer" time="03:15">

Plan to crawl **1 billion web pages per month** (roughly continuous crawling with recrawls), average page size **500 KB**, and retain crawled snapshots for **5 years** (or latest snapshots + history). Robustness, politeness, and extensibility matter most.

</Dialogue>

<Dialogue speaker="candidate" time="03:55">

Got it. Here's my game plan:
1. Quick **QPS, bandwidth, and storage estimation**.
2. **Core crawl loop & high-level architecture** (`Whiteboard v1`).
3. **Deep dives** into:
   - The **URL Frontier** (balancing **Priority** and **Politeness** cleanly),
   - **URL & Content Deduplication** (Bloom Filter + SimHash),
   - **Performance & Robustness** (DNS bottleneck, spider traps, crash recovery, and recrawl scheduling).
4. **Production ops & wrap-up**.

</Dialogue>

<CoachNote title="Why 'Politeness & Robustness' are the heart of this interview">

Anyone can draw `Queue → Fetcher → Parser → DB`. Interviewers specifically grade whether you proactively solve **host politeness**, **priority vs. politeness queue separation**, **DNS bottlenecks**, **URL/content dedup**, and **infinite crawler traps**.

</CoachNote>

---

## Phase 2: Back-of-the-Envelope Estimation (5–10 min)

<Dialogue speaker="candidate" time="05:00">

Let's size our crawler throughput, network bandwidth, and storage:

- **Crawl QPS**:
  - `1 billion pages / month` ≈ `1B / 2.5M seconds` = **400 pages/sec** average, and **~800–1,000 pages/sec** peak.
- **Download Bandwidth**:
  - `400 pages/sec × 500 KB` = **200 MB/sec** (~**1.6 Gbps**) average, **~4 Gbps** peak—very manageable across a modest fleet of distributed fetcher nodes!
- **Monthly & 5-Year Storage**:
  - `1B pages/month × 500 KB` = **500 TB/month** uncompressed!
  - With gzip/zstd compression (~5:1 on HTML text) → **~100 TB/month**, or **~6 PB over 5 years** stored in Object Storage (S3/HDFS).
- **URL Seen-Set Memory**:
  - Over 5 years (accounting for recrawls and ~10B unique URLs discovered), storing 10B raw URL strings (~100 bytes each) = **1 TB**!
  - Putting a **Bloom Filter** in RAM (~1.5 bytes/URL for 1% false-positive rate) takes only **~15 GB**—or a distributed disk-backed KV store (RocksDB) holds exact 128-bit URL hashes cheaply!

Key architectural takeaways:
1. **Network I/O wait** (not CPU) dominates crawling—fetchers should be **async/event-driven** (hundreds of concurrent sockets per worker) with strict per-host concurrency caps.
2. **10B+ URLs** require space-efficient **Bloom Filters + partitioned RocksDB** rather than a single in-memory hash set.

</Dialogue>

<Dialogue speaker="interviewer" time="08:30">

Good catch factoring in gzip compression for HTML storage and sizing the 10B URL seen-set. Before drawing the pipeline, walk me through the core interfaces and metadata schema you'd maintain for each crawled URL and host.

</Dialogue>

---

## Phase 3: Core Interfaces & Data Model (10–15 min)

<Dialogue speaker="candidate" time="09:15">

Unlike user-facing apps, a web crawler is driven by internal pipeline interfaces and three compact metadata stores:

1. **Seed & Control API** (for internal search/ops teams):
   `POST /api/v1/seeds` to inject high-priority seed URLs or domains, and `POST /api/v1/blocklist` to immediately halt crawling on a trap or opt-out domain.
2. **Downstream Output Contract**:
   Whenever a page is newly fetched or changed, the crawler writes compressed HTML to Object Storage (`s3://crawl-archive/{date}/{shard}/{url_hash}.html.zst`) and publishes a lightweight metadata event to Kafka (`crawled_pages`) for Search Indexers.

### Core Metadata Schema

```sql
-- 1. URL Metadata Store (Hostname-sharded RocksDB / Wide-Column Store)
Table: url_metadata
-------------------------------------------------------------------
url_hash          BINARY(16)    PRIMARY KEY  -- 128-bit hash of canonical URL
canonical_url     VARCHAR(2048) NOT NULL
hostname          VARCHAR(255)  NOT NULL
last_crawled_at   TIMESTAMP
next_crawl_at     TIMESTAMP
etag              VARCHAR(128)  NULL         -- Enables HTTP 304 Not Modified
content_simhash   BIGINT        NULL         -- 64-bit LSH fingerprint
s3_snapshot_key   VARCHAR(255)
change_interval_s INT                        -- Adaptive recrawl cadence

-- 2. Per-Host Politeness & robots.txt Cache (Local Shard Memory + RocksDB)
Table: host_policies
-------------------------------------------------------------------
hostname          VARCHAR(255)  PRIMARY KEY
robots_rules      TEXT          -- Parsed Allow / Disallow paths
crawl_delay_ms    INT           -- From Crawl-delay directive or adaptive latency
last_fetched_at   TIMESTAMP
robots_expires_at TIMESTAMP     -- Refresh every 24h
```

</Dialogue>

<Dialogue speaker="interviewer" time="12:30">

Storing `etag`, `content_simhash`, and `change_interval_s` right alongside `url_metadata` sets up freshness and dedup super cleanly. Go ahead and draw the high-level pipeline.

</Dialogue>

---

## Phase 4: High-Level Architecture (15–22 min)

<Dialogue speaker="candidate" time="13:15">

Let me draw **Whiteboard v1** showing the full lifecycle of a URL from seed ingestion through fetching, parsing, deduplicating, and re-enqueueing.

</Dialogue>

<Whiteboard
  version="Whiteboard v1"
  title="Baseline Distributed Web Crawler Pipeline"
  caption="Seed URLs enter the URL Frontier, get fetched politely via local DNS and robots.txt caches, deduplicated by content hash, parsed for new links, and stored in Object Storage."
>

```mermaid
flowchart TB
    Seeds["Seed URLs"] --> Frontier["URL Frontier (Priority + Politeness Scheduler)"]
    Frontier -->|"Next polite URL"| Fetcher["Async HTML Fetcher Fleet"]
    Fetcher <--> DNS["Local DNS Resolver Cache"]
    Fetcher <--> Robots["robots.txt Cache"]
    Fetcher -->|"HTTP GET"| Web(("Public Internet"))

    Fetcher --> ContentDedup["Content Dedup (SimHash)"]
    ContentDedup -->|"New / Changed"| BlobStore[("Compressed HTML Store (S3)")]
    ContentDedup --> Parser["HTML Parser & Link Extractor"]

    Parser --> Filter["URL Normalizer & Trap Filter"]
    Filter --> URLSeen["URL Seen Store (Bloom Filter + RocksDB)"]
    URLSeen -->|"Unseen URL"| Frontier
```

</Whiteboard>

<Dialogue speaker="candidate" time="16:30">

Let's trace one URL step by step:
1. **Seed URLs** (chosen across diverse domains and topics) enter the **URL Frontier**, which decides *which* URL to crawl next and *when* it's polite to hit that domain.
2. **HTML Fetcher** checks our cached `robots.txt` rules for that host, resolves the IP via our **Local DNS Cache**, and downloads the HTML with strict connect/read timeouts and max body size (e.g., 5 MB cap).
3. **Content Deduplicator** computes a content fingerprint (**SimHash**) to drop exact or near-duplicate pages (like mirrors or printer-friendly copies) before archiving compressed HTML to **S3** and notifying downstream search indexers.
4. **HTML Parser** extracts `<a href>` links, resolves relative URLs, strips tracking params (`utm_*`) and fragments (`#section`), and drops invalid/blacklisted extensions (`.exe`, `.zip`) and trap patterns.
5. **URL Seen Store** checks if the normalized URL was already crawled; unseen URLs flow back into the **URL Frontier**!

Does this baseline pipeline make sense before we unpack the **URL Frontier internals**, **SimHash/Bloom dedup**, and **crawler traps / fault tolerance**?

</Dialogue>

<Dialogue speaker="interviewer" time="19:15">

Very clean pipeline. Now let's zoom into the three hardest components of any production crawler:
1. Open up the **URL Frontier** black box—how do you simultaneously crawl **high-priority pages first** (like NYTimes) AND stay **strictly polite** (max 1 req/sec per domain)?
2. Explain **URL Deduplication** and **Content Deduplication** at 10 billion pages—why isn't simple MD5 enough for content?
3. How do you defeat **DNS bottlenecks**, **infinite spider traps**, and **fetcher crashes**?

</Dialogue>

---

## Phase 5: Deep Dives & Bottlenecks (22–40 min)

### Deep Dive 1: Inside the URL Frontier (Mercator Architecture: Priority + Politeness)

<Dialogue speaker="candidate" time="20:15">

If you use a single FIFO queue, all links extracted from `wikipedia.org` land right next to each other—so 50 fetcher threads hammer Wikipedia simultaneously and get our crawler IP banned!

The battle-tested solution (from the **Mercator crawler**) splits the URL Frontier into **two distinct stages**:

**Stage 1: Front Queues (Priority)**
- A **Prioritizer** scores every incoming URL (based on PageRank, domain authority, update frequency, or freshness) and routes it into one of `K` priority queues (`F1` = highest priority news/homepages, ..., `Fk` = low-priority deep archives).
- A **Biased Selector** pulls from Front Queues with weighted probabilities (e.g., 50% from `F1`, 30% from `F2`, ..., 5% from `Fk`) so high-priority sites crawl fast while low-priority sites never starve.

**Stage 2: Back Queues (Politeness — Strict Per-Host Serialization)**
- We maintain `B` **Back Queues** (say `B = 3 × number_of_fetcher_threads`), where **every Back Queue holds URLs from ONE single hostname at a time**!
- A **Mapping Table** maps `host -> back_queue_id` (e.g., `en.wikipedia.org -> B12`).
- A **Min-Heap** tracks `(next_allowed_fetch_time, back_queue_id)` for each Back Queue!
- Whenever a fetcher thread is idle:
  1. Pop the Back Queue from the Min-Heap whose `next_allowed_fetch_time <= now`.
  2. Fetch the single front URL from that queue, measuring response latency `T_download`.
  3. Re-insert that Back Queue into the Min-Heap with `next_allowed_fetch_time = now + max(robots_crawl_delay, 10 × T_download)`! *(Adaptive politeness: if a slow server takes 500 ms to respond, wait 5 seconds before hitting it again!)*
  4. When a Back Queue becomes empty, pull a new host from the Front Queues!

And to scale across **multiple crawler machines**, we **partition hosts across crawler shards via Consistent Hashing on `hostname`**! That way, every URL for `example.com` always lands on the *same* crawler shard—guaranteeing global politeness with **zero cross-node locking**!

</Dialogue>

<Whiteboard
  version="Whiteboard v2"
  title="Inside the Mercator URL Frontier (Front Priority + Back Politeness Queues)"
  caption="Front queues prioritize important domains; host-mapped Back queues + a Min-Heap guarantee only one polite, delayed request hits any domain at a time."
>

```mermaid
flowchart LR
    In["Normalized URLs"] --> Prio["Prioritizer (PageRank / Freshness)"]
    Prio --> F1[["Front Q1 (High Priority)"]]
    Prio --> F2[["Front Q2 (Medium)"]]
    Prio --> F3[["Front Q3 (Low)"]]

    F1 --> Selector["Biased Selector + Host Router"]
    F2 --> Selector
    F3 --> Selector

    Selector -->|"Host: nytimes.com"| B1[["Back Q1 (nytimes.com)"]]
    Selector -->|"Host: wiki.org"| B2[["Back Q2 (wiki.org)"]]
    Selector -->|"Host: blog.io"| B3[["Back Q3 (blog.io)"]]

    B1 --> Heap["Min-Heap (next_allowed_ts, Q_id)"]
    B2 --> Heap
    B3 --> Heap

    Heap -->|"Pop ready host"| Workers["Fetcher Threads (Update next_ts = now + delay)"]
```

</Whiteboard>

<CoachNote title="Why 'Consistent Hashing by Hostname' is a huge scaling win">

Partitioning crawler workers by **`hash(hostname)`** simultaneously solves three things on a single shard:
1. Global per-host politeness (no distributed lock needed!).
2. Hot local `robots.txt` cache and local DNS cache per shard.
3. Host-local URL deduplication!

See [Consistent Hashing & Virtual Nodes](/building-blocks/consistent-hashing).

</CoachNote>

### Deep Dive 2: URL Deduplication & Near-Duplicate Content (SimHash)

<Dialogue speaker="interviewer" time="23:30">

That Mercator frontier + hostname sharding is super crisp. Now explain deduplication:
1. How do you check 10 billion seen URLs fast without false-negatives or blowing RAM?
2. Why isn't MD5/SHA-256 enough for content deduplication?

</Dialogue>

<Dialogue speaker="candidate" time="24:15">

**1. URL Deduplication (10B URLs)**
- First, **canonicalize** URLs aggressively before checking: lowercase scheme/host, remove default ports (`:80`), sort query params, drop session/tracking params (`utm_source`, `fbclid`), and strip `#fragments`.
- Second, store 128-bit URL hashes in a **hostname-sharded RocksDB** (each shard only stores URLs for the domains it owns!) with an **in-memory Bloom Filter** in front:
  - If the Bloom Filter says *"NOT seen"*, we know with **100% certainty** it's brand new—skip disk completely!
  - If the Bloom Filter says *"maybe seen"* (1% false-positive rate), check RocksDB to confirm. *(Note: if we're okay dropping 0.1% of unseen URLs at web scale, a Bloom Filter alone is sometimes used, though RocksDB confirms exactness cheaply!)*

**2. Content Deduplication (Why MD5 Fails → SimHash)**
- On the real web, **~25–30% of pages are near-duplicates**: same article with a different timestamp, ad banner, sidebar link, or session token.
- **MD5/SHA-256** is cryptographic—changing **one single byte** (like `"Page rendered in 12ms"` → `"14ms"`) produces a completely different hash, so MD5 misses almost all near-duplicates!
- **Solution: SimHash (Locality-Sensitive Hashing)**
  - Tokenize the main text into shingles/words (stripping HTML boilerplate/ads), hash each weighted token to a 64-bit vector, sum positive/negative bit weights across all tokens, and produce a single **64-bit SimHash fingerprint**.
  - **Magic property**: Two near-duplicate pages differ by at most **3 bits (Hamming distance `<= 3`)**!
  - How do we search 10B 64-bit SimHashes for Hamming distance `<= 3` in **O(1)** without scanning 10B records?
    - **Pigeonhole Principle Trick**: Split each 64-bit fingerprint into **4 blocks of 16 bits**! If two 64-bit numbers differ in at most 3 bits, **at least ONE of the 4 blocks MUST be 100% identical!**
    - Maintain 4 inverted lookup tables (keyed by each 16-bit block), check the small bucket of candidates for actual Hamming distance `<= 3`, and skip indexing/re-crawling near-duplicates!

</Dialogue>

<CoachNote title="The 4×16-bit Pigeonhole Principle trick for SimHash">

Mentioning SimHash is good; explaining *how* to query Hamming distance `<= 3` across billions of fingerprints in `O(1)` using 4×16-bit partitioned tables is an unmistakable Senior/Staff signal.

</CoachNote>

### Deep Dive 3: DNS Bottlenecks, Spider Traps, Recrawls & Crash Recovery

<Dialogue speaker="interviewer" time="30:15">

Awesome SimHash explanation. Last deep dive: what breaks a crawler in the wild on the open internet—specifically **DNS**, **malicious spider traps**, **dynamic JS sites**, and **recrawling**?

</Dialogue>

<Dialogue speaker="candidate" time="31:00">

The open internet is hostile—here are the four production defenses every real crawler needs:

**1. Eliminating the DNS Bottleneck**
- Standard synchronous `getaddrinfo()` DNS lookups block threads for **10–200 ms** each—at 1,000 pages/sec, external DNS quickly becomes your #1 bottleneck!
- **Fix**: Run a **dedicated local async DNS resolver + cache** (respecting DNS TTLs, typically 5–60 min) on every crawler shard. Because we shard by `hostname`, cache hit rates exceed **95%**, dropping lookup latency to microseconds!

**2. Defeating Crawler Traps (Infinite Dynamic URLs)**
- Sites often contain calendar loops (`/calendar/2099/12/31`), infinite query permutations (`?sort=a&filter=b&sort=a`), or malicious tarpits that drip 1 byte/second forever.
- **Defenses**:
  - **URL length & path-depth caps** (e.g., max 2,048 chars, max 10 path segments, detect repeated path segments like `/a/b/a/b/a/b`).
  - **Per-host page budget** (cap crawled pages per domain per cycle based on domain reputation).
  - **Strict socket timeouts** (5s connect, 10s read, max 5 MB response body) so slow tarpit servers can't tie up fetcher sockets.
  - **Dynamic blocklist** for manually or automatically detected spam/trap domains.

**3. Adaptive Recrawl Scheduling (Freshness)**
- Don't recrawl `cnn.com` and a 1998 static PDF on the same 30-day timer!
- Store `(last_crawled_at, last_simhash, change_frequency)` per URL in the metadata store.
- When a recrawl returns the **same SimHash** (or HTTP `304 Not Modified` using `ETag` / `If-Modified-Since`!), **exponentially back off** its next recrawl interval (e.g., 1d → 2d → 7d → 30d). If content changed, tighten the interval (e.g., back to 1 hour for active news homepages).

**4. Crash Recovery & JavaScript-Rendered Pages**
- **Checkpointing**: Persist Front/Back Queue state to disk (RocksDB / Kafka) periodically so if a crawler node crashes, it reloads its frontier without restarting from seeds.
- **JS-Heavy SPAs**: Standard HTTP fetchers handle 85% of pages cheaply. When a page looks like an empty JS shell (`<div id="root"></div>`), route only that small subset to a separate, resource-capped **Headless Chromium Rendering Pool**!

</Dialogue>

<Whiteboard
  version="Whiteboard v3"
  title="Production Sharded Crawler Fleet with DNS, Trap Defense & Headless Pool"
  caption="Hostname-consistent shards isolate politeness, local DNS/robots caches, and disk-backed frontiers, while a small headless rendering pool handles JS-heavy SPAs."
>

```mermaid
flowchart TB
    URLIn["Discovered URLs"] --> HostHash["Consistent Hash Router (by Hostname)"]

    subgraph Shard["Crawler Shard N (Owns Subset of Domains)"]
        Frontier["Disk-Backed Mercator Frontier"] --> Fetcher["Async HTTP Fetcher (Timeouts + Size Cap)"]
        Fetcher <--> LocalDNS["Local DNS & robots.txt Cache"]
        Fetcher -.->|"Empty JS Shell"| Headless["Headless Browser Pool (Capped)"]
        Fetcher --> Dedup["URL Bloom/RocksDB + SimHash 4x16"]
    end

    HostHash --> Frontier
    Dedup -->|"Changed Page"| S3[("Compressed HTML Store (S3)")]
    Dedup -->|"New Links (Cross-Host)"| HostHash
    Dedup -->|"Update ETag / Change Freq"| Recrawl["Adaptive Recrawl Scheduler"]
    Recrawl --> Frontier
```

</Whiteboard>

---

## Phase 6: Wrap-up & Production Readiness (40–45 min)

<Dialogue speaker="interviewer" time="39:45">

We have a few minutes left. What key operational metrics and compliance practices would you watch once this crawler goes live on the public internet?

</Dialogue>

<Dialogue speaker="candidate" time="40:15">

Four critical launch essentials:

1. **Good-Citizen Compliance**:
   - Always identify ourselves honestly with a clear **`User-Agent`** linking to a webmaster info page and abuse contact email, strictly honor **`robots.txt`** (re-fetching it every 24 hours and failing closed/paused if a host returns `5xx` on `robots.txt`), and immediately back off on HTTP `429` or `503` responses!
2. **Key Production Metrics**:
   - Pages crawled/sec and **HTTP status distribution** (`200`, `304`, `403`, `429`, `5xx`, timeouts)—a spike in `429`/`403` means our politeness delay is too aggressive!
   - **Frontier queue depth & age** per priority tier (detect starvation or stalled shards).
   - **Duplicate content ratio** (SimHash hit rate) and **Trap filter drop rate**.
   - **DNS cache hit ratio** (>95%) and **bytes saved via `ETag`/`304`**.
3. **Extensibility via Pluggable Post-Processors**:
   - Decouple downstream consumers via Kafka (`crawled_pages` topic pointing to S3 keys) so Search Indexing, Malware Detection, Image Extraction, and Language Classification can plug in independently without touching the crawler core.

</Dialogue>

<Dialogue speaker="interviewer" time="43:30">

Honoring `5xx` on `robots.txt` safely and monitoring `429`/`304` ratios shows real-world crawler experience. Great interview!

</Dialogue>

---

## Summary

### 1. Final Architecture Overview

A polite, resilient distributed web crawler shards work by **`hash(hostname)`** so every domain's politeness, DNS cache, and `robots.txt` state stay cleanly localized:

- **URL Frontier (Mercator)**: Separates **Front Queues** (priority by PageRank/freshness) from **Back Queues** (one hostname per queue, scheduled via a **Min-Heap** with adaptive `max(robots_delay, 10 × T_download)` politeness).
- **Fetching & Traps**: Async event-driven fetchers backed by **local DNS caches**, strict timeouts/body caps, URL depth filters, and a small capped **Headless Browser pool** for JS-heavy SPAs.
- **Deduplication**: Canonicalized URLs checked against **Bloom Filters + hostname-sharded RocksDB**; near-duplicate HTML detected via **64-bit SimHash** indexed with 4×16-bit pigeonhole tables (Hamming distance `<= 3`).
- **Storage & Freshness**: Compressed HTML stored in **S3**, emitting S3 pointers to Kafka for pluggable indexers, while an **Adaptive Recrawl Scheduler** uses `ETag`/`304` and SimHash diffs to tune recrawl intervals.

### 2. Key Trade-offs Matrix

| Decision | Options Considered | Chosen Approach | Why |
| :--- | :--- | :--- | :--- |
| **Frontier Design** | Single FIFO Queue vs. Priority-Only Heap vs. Mercator (Front + Back Queues) | **Mercator (Front Priority + Host-Mapped Back Queues)** | Simultaneously enforces domain priority AND strict single-request-at-a-time politeness per host. |
| **Cluster Sharding** | Random / Round-Robin vs. Consistent Hashing by `hostname` | **Consistent Hashing by `hostname`** | Enforces global per-host politeness, maximizes DNS/`robots.txt` cache hits, and avoids cross-node locking. |
| **Content Deduplication** | Cryptographic Hash (MD5/SHA-256) vs. SimHash (LSH) | **64-bit SimHash (4×16-bit index)** | Catches near-duplicate pages (~25–30% of the web) that differ only in timestamps or ad banners. |
| **JS Rendering** | Raw HTTP only vs. Headless Chrome for everything vs. Hybrid | **Async HTTP + Small Headless Pool for JS shells** | Headless browsers are 50–100x more expensive; reserving them for JS-only shells keeps cluster costs practical. |
| **Recrawl Cadence** | Fixed 30-day schedule vs. Adaptive Change-Frequency + `ETag`/`304` | **Adaptive Recrawl + Conditional GET (`304`)** | Keeps breaking news fresh while avoiding wasted bandwidth on static pages. |

### 3. Reusable Design Patterns

1. **Two-Stage Priority + Politeness Queuing (Mercator)**: Useful anywhere you schedule work across external rate-limited tenants (crawlers, webhook delivery engines, multi-tenant scrapers).
2. **Locality-Sensitive Hashing (SimHash + Pigeonhole Partitioning)**: Finding near-duplicates across billions of documents in `O(1)` time.
3. **Hostname Affinity Sharding**: Routing all work for one external target to one shard eliminates distributed rate-limiting coordination.
4. **Defensive Ingestion Boundaries**: Always enforce strict connect/read timeouts, max payload bytes, URL depth limits, and conditional `304` checks when talking to untrusted external servers.

### 4. Common Pitfalls & Interview Red Flags

- **Using a single BFS queue**: Immediately hammers one domain with dozens of concurrent threads and gets IP-banned.
- **Using MD5/SHA-256 for content deduplication**: Misses virtually all near-duplicates caused by dynamic timestamps or session IDs.
- **Forgetting DNS latency**: Treating `http.Get(url)` as free when synchronous DNS lookups at 1,000 QPS become a massive bottleneck.
- **Ignoring crawler traps & malicious tarpits**: An infinite calendar loop or 1-byte/sec slow server can stall an unprotected crawler forever.
- **Storing 10B raw URL strings in a single hash map**: Requires ~1 TB of RAM instead of a ~15 GB Bloom Filter + partitioned RocksDB.

### 5. Useful English Phrases from This Interview

- *"A web crawler looks like simple BFS on paper, until politeness, DNS bottlenecks, and infinite spider traps enter the picture."*
- *"Splitting the URL Frontier into Front Priority Queues and Host-Mapped Back Queues lets us prioritize high-authority sites without ever violating per-host politeness."*
- *"Partitioning crawler shards by `hash(hostname)` guarantees global politeness and >95% DNS cache hits with zero cross-node locking."*
- *"Cryptographic hashes like MD5 fail on near-duplicate web pages because a single changed timestamp flips the entire hash—SimHash with 4×16-bit pigeonhole tables finds Hamming-distance-3 matches in O(1)."*
- *"Using conditional GETs (`ETag` / `If-Modified-Since`) and adaptive backoff lets us recrawl breaking news hourly without wasting bandwidth on static archives."*
