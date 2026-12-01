# 01. Design a URL Shortener (TinyURL)

> **Prompt:** *"Design a URL shortening service like TinyURL or Bitly that converts long URLs into short aliases and redirects users when they visit the short link."*

<PracticeBar
  difficulty="Easy-Medium"
  level="Senior (L5)"
  duration="45 min"
  :topics="[
    'Base62 & Range IDs',
    'Read-Heavy Caching',
    'HTTP 301 vs. 302',
    'Cache Penetration & Hot Keys',
    'Database Sharding',
    'Async Analytics'
  ]"
/>

---

## Phase 1: Clarify Requirements & Scope (0–5 min)

<Dialogue speaker="interviewer" time="00:00">

Thanks for joining today. For our system design round, I'd like you to design a URL shortening service—something like TinyURL or Bitly. Where would you like to start?

</Dialogue>

<Dialogue speaker="candidate" time="00:30">

Sounds great—classic problem with lots of interesting scaling trade-offs. Before drawing any boxes, let me ask a few clarifying questions to make sure we're aligned on scope.

First, on **functional requirements**:
1. Given a long URL, users can generate a unique short URL (for example, `https://sho.rt/aB9x2K1`).
2. Visiting the short URL redirects the user to the original long URL.
3. Should we support **custom aliases** (like `sho.rt/my-launch`) and **optional expiration times**?
4. Do we need **basic click analytics** (such as click counts), or should we treat analytics as out of scope?

</Dialogue>

<Dialogue speaker="interviewer" time="01:45">

Let's include custom aliases and optional expiration times—those are realistic features. For click analytics, we don't need a full dashboard, just keep in mind that we want to track total click counts without slowing down redirects. You can skip user authentication and billing.

</Dialogue>

<Dialogue speaker="candidate" time="02:15">

Got it. And on the **non-functional side**:
- What scale are we designing for? Say, tens of millions of new URLs per day?
- Is this heavily read-dominated, with very low redirect latency?
- For availability vs. consistency: is it okay if a newly created link takes a few milliseconds to propagate globally, as long as redirects stay highly available?

</Dialogue>

<Dialogue speaker="interviewer" time="03:00">

Good questions. Assume **100 million new URLs created per day** and a **100:1 read-to-write ratio**. Redirects should be fast—ideally **under 50ms p99** at the server side—and we want **high availability** (say 99.99%) so links don't break. Links should live for **5 years by default** unless an earlier expiration is set.

</Dialogue>

<Dialogue speaker="candidate" time="03:45">

Crystal clear. Here is my game plan for the remaining 40 minutes:
1. Run quick **back-of-the-envelope numbers** to spot our bottlenecks.
2. Define the **API & data model**.
3. Sketch a clean **high-level architecture** end to end.
4. Deep-dive into **short-code generation**, **read scaling & hot keys**, and **storage sharding**.
5. Wrap up with **metrics and production edge cases**.

Does that plan sound good?

</Dialogue>

<Dialogue speaker="interviewer" time="04:20">

Sounds solid—go ahead.

</Dialogue>

<CoachNote title="Why this opening earns strong Senior signal">

Notice two deliberate habits in the first 4 minutes:
1. The candidate grouped questions cleanly into **Functional** vs. **Non-Functional** instead of firing random questions.
2. They explicitly asked about **analytics**—which will immediately inform the **HTTP 301 vs. 302** decision in Phase 3.

</CoachNote>

---

## Phase 2: Back-of-the-Envelope Estimation (5–10 min)

<Dialogue speaker="candidate" time="05:00">

Let me do a quick order-of-magnitude estimate using `100,000` seconds per day to keep the math clean:

- **Write QPS**: `100M / 100,000` ≈ **1,000 writes/sec** average, and roughly **3,000 writes/sec** at peak (3x).
- **Read QPS (100:1 ratio)**: **100,000 reads/sec** average, and **300,000+ reads/sec** at peak.
- **Total URLs over 5 years**: `100M/day × 365 × 5` ≈ **180 billion URLs**.
- **Storage over 5 years**: Assuming ~500 bytes per record (short code, long URL, timestamps, metadata):
  `180B × 500 bytes` ≈ **90 TB** of raw data (around **270 TB** with 3x replication).
- **Short code length**: Using Base62 (`[0-9a-zA-Z]`):
  - 6 chars → `62^6` ≈ 56.8 billion *(not enough for 180B over 5 years!)*
  - 7 chars → `62^7` ≈ **3.52 trillion** *(plenty of headroom—almost 20x our 5-year need).*

The two biggest takeaways from these numbers:
1. **Reads are our primary scaling challenge** (300K peak QPS)—an aggressive caching tier is essential.
2. **90 TB won't fit comfortably on a single database node**, so we will need horizontal partitioning (sharding), even though write QPS (~3K peak) is relatively modest.

</Dialogue>

<Dialogue speaker="interviewer" time="08:30">

Nice—connecting 180 billion records directly to why 6 characters won't cut it is exactly what I wanted to see. Let's move to the API and data model.

</Dialogue>

<CoachNote title="Don't calculate numbers you never use">

Notice how every number the candidate calculated led directly to an architectural implication:
- `180B URLs` → chose **7-character Base62** instead of 6.
- `300K peak read QPS` → justified **multi-tier caching**.
- `90 TB raw storage` → justified **sharding**.

See the [Estimation Cheat Sheet](/playbook/estimation-cheatsheet) for handy shortcuts.

</CoachNote>

---

## Phase 3: API & Data Model (10–15 min)

<Dialogue speaker="candidate" time="10:00">

Let's keep the external API minimal and RESTful—just two core endpoints:

**1. Create a short URL**
```http
POST /api/v1/urls
Content-Type: application/json

{
  "long_url": "https://example.com/articles/distributed-systems-deep-dive?ref=nav",
  "custom_alias": "dist-sys",       // optional
  "expires_at": "2027-01-01T00:00:00Z" // optional
}
```
Response (`201 Created`):
```json
{
  "short_url": "https://sho.rt/dist-sys",
  "short_code": "dist-sys",
  "expires_at": "2027-01-01T00:00:00Z"
}
```
We should validate the `long_url` format, reject invalid schemes (like `javascript:`), and return `409 Conflict` if a `custom_alias` is already taken.

**2. Redirect to the original URL**
```http
GET /{short_code}
```
Response: `302 Found` (or `301 Moved Permanently`) with `Location: <long_url>`, or `404 Not Found` / `410 Gone` if missing or expired.

</Dialogue>

<Dialogue speaker="interviewer" time="11:45">

Hold on—you mentioned both `301` and `302`. Which one would you actually pick here, and why?

</Dialogue>

<Dialogue speaker="candidate" time="12:00">

Great question—this is a classic trade-off between **server load** and **observability/control**:

- **`301 Moved Permanently`**: Browsers and intermediate proxies aggressively cache the redirect. Subsequent clicks from the same user never hit our servers, which lowers our read QPS and latency. **However**, because requests bypass us, our **click analytics become inaccurate**, and if a link expires or needs to be disabled for abuse, cached browsers keep redirecting to the old target.
- **`302 Found` (or `307 Temporary Redirect`)**: Every click hits our redirect service first. That gives us **accurate click counts**, immediate **expiration enforcement**, and the ability to block malicious links instantly—at the cost of higher server read traffic.

Since you mentioned we want to track click counts and support expirations, I'd choose **`302 Found`** as the default. If a specific enterprise link doesn't need analytics and wants maximum edge speed, we could even allow `301` as a per-link option later.

</Dialogue>

<Dialogue speaker="interviewer" time="13:15">

Makes total sense. What about the database choice and schema?

</Dialogue>

<Dialogue speaker="candidate" time="13:30">

Let's look at the access pattern:
- Writes: Insert a single key-value mapping (`short_code -> long_url, expires_at, created_at`).
- Reads: Pure point lookup by `short_code`.
- No complex joins, no multi-row transactions.

Because we need **90 TB of horizontally scalable key-value lookups** with low p99 latency and simple schema, a **distributed NoSQL key-value / wide-column store** (like DynamoDB or Cassandra) or a **sharded relational database** (PostgreSQL/MySQL sharded by `short_code`) both work well.

I'd lean toward **DynamoDB (or sharded PostgreSQL if we want full open-source control)** with a single primary table:

```sql
-- Logical schema (partition key = short_code)
Table: url_mappings
---------------------------------------------------------
short_code   VARCHAR(16)   PRIMARY KEY   -- Partition Key
long_url     VARCHAR(2048) NOT NULL
created_at   TIMESTAMP     NOT NULL
expires_at   TIMESTAMP     NULL          -- TTL attribute
is_custom    BOOLEAN       DEFAULT FALSE
```

And we can enforce custom-alias uniqueness atomically using a conditional write (`attribute_not_exists(short_code)` in DynamoDB, or `UNIQUE` constraint in SQL).

</Dialogue>

---

## Phase 4: High-Level Architecture (15–25 min)

<Dialogue speaker="candidate" time="15:30">

Now let me sketch a **v1 high-level design** so we have an end-to-end working baseline, and then we'll zoom into the hard parts.

</Dialogue>

<Whiteboard
  version="Whiteboard v1"
  title="Baseline End-to-End Architecture (MVP)"
  caption="Separating stateless write and read services behind a load balancer, with a Redis cache in front of the URL store."
>

```mermaid
flowchart LR
    Client["Client / Browser"] --> LB["Load Balancer / API Gateway"]
    LB -->|"POST /api/v1/urls"| WriteSvc["Write Service"]
    LB -->|"GET /{short_code}"| ReadSvc["Redirect Service"]

    WriteSvc --> IDGen["ID Generator"]
    WriteSvc --> DB[("URL Mapping DB")]
    WriteSvc -.->|"Optional warm cache"| Cache[("Redis Cache")]

    ReadSvc -->|"1. Check cache"| Cache
    ReadSvc -->|"2. Cache miss"| DB
```

</Whiteboard>

<Dialogue speaker="candidate" time="17:45">

Let me trace both core paths on this diagram:

**Write Path (`POST /api/v1/urls`)**:
1. The client hits the Load Balancer / API Gateway (which handles TLS termination and basic rate limiting).
2. The stateless **Write Service** validates the `long_url`.
3. If `custom_alias` is provided, we validate its character set and length, then perform a conditional insert into the **URL Mapping DB**.
4. Otherwise, we ask the **ID Generator** for a unique 7-character `short_code`, persist the mapping to the DB, and return `201 Created`. (We can keep cache population lazy on first read, or optionally warm the cache if links are usually clicked immediately after creation.)

**Read Path (`GET /{short_code}`)**:
1. The request routes to the stateless **Redirect Service**.
2. It checks **Redis** first (`GET short_code`). Assuming an 80/20 Pareto distribution—where ~20% of URLs drive ~80% of clicks—most requests are served in ~1–2 ms from Redis.
3. On a cache miss, it reads from the **URL Mapping DB**, checks `expires_at`, populates Redis with a TTL, and returns `302 Found` with `Location: <long_url>`.

How does this v1 baseline look before we stress-test the bottlenecks?

</Dialogue>

<Dialogue speaker="interviewer" time="20:15">

Clean baseline. Now let's dig into three specific areas where things can go wrong at 300K QPS and 180 billion records:
1. How does your **ID Generator** actually work without collisions or bottlenecks?
2. What happens if a single link goes viral, or an attacker floods us with random non-existent short codes?
3. How do we handle **click analytics** and **database sharding** cleanly?

</Dialogue>

---

## Phase 5: Deep Dives & Bottlenecks (25–40 min)

### Deep Dive 1: Collision-Free Short Code Generation

<Dialogue speaker="candidate" time="21:30">

Let's compare the three main ways to generate a 7-character Base62 `short_code`—and see why one stands out here.

**Option A: Hash the `long_url` (MD5/SHA-256) and take the first 7 Base62 characters**
- *Pros*: Stateless; naturally deduplicates identical long URLs if desired.
- *Cons*: **Hash collisions**. As the table grows toward 180 billion rows, truncation collisions happen more frequently, forcing a read-before-write or retry loop (appending a salt and re-hashing) against the DB.

**Option B: Central DB auto-increment counter**
- *Pros*: Zero collisions, tiny sequential integers.
- *Cons*: Single database writer becomes a **single point of failure and write bottleneck**, and sequential IDs (`0000001`, `0000002`) leak our business volume and allow easy enumeration.

**Option C: Range-Based Counter Allocation (ZooKeeper / etcd) + Obfuscated Base62** *(My recommendation)*
- Each **Write Service** instance leases a block of, say, **100,000 integer IDs** from a lightweight coordinator (`etcd` or a tiny strongly consistent range-allocator table).
- The instance dispenses IDs **purely in memory** via an atomic counter—zero network calls per write, zero collisions across servers, easily scales to hundreds of thousands of writes/sec.
- When 80% of the local range is used, it asynchronously pre-fetches the next range. If an instance crashes, we lose at most a tiny unused sliver of IDs—totally fine given our 3.52 trillion key space.
- To prevent predictable sequential codes, we pass the 42-bit counter through a fast **bijective permutation** (like a 3-round Feistel network with a secret key) before Base62 encoding. Because a bijection is strictly 1-to-1, it guarantees **zero collisions** while making short codes look random and non-enumerable!

</Dialogue>

<Dialogue speaker="interviewer" time="25:00">

I really like the range allocation + bijective permutation detail—that avoids both collision retries and enumeration without adding runtime DB lookups. Quick edge case: what if a user submits a `custom_alias` that happens to be 7 characters long and later collides with a generated code?

</Dialogue>

<Dialogue speaker="candidate" time="25:45">

Great catch! We have two clean ways to prevent any namespace collision between custom and auto-generated codes:
1. **Reserve a namespace or length rule**: For example, auto-generated codes are always **strictly 7 characters**, while custom aliases must be **either 8–32 characters** or contain a hyphen/underscore (which aren't in Base62).
2. Even if we allow 7-character custom aliases, our write path uses a **conditional insert** (`INSERT ... ON CONFLICT DO NOTHING` / `attribute_not_exists`). In the vanishingly rare event a generated code hits an existing custom alias, the Write Service simply increments its local counter by 1 and retries once.

Combining a namespace rule (e.g., custom aliases ≥ 8 chars or prefixed) with conditional writes gives us defense in depth.

</Dialogue>

<CoachNote title="Look at how the candidate handled the interviewer's curveball">

Notice the pattern when hit with an unexpected edge case:
1. **Validate the catch** (*"Great catch!"*)
2. **Offer a structural invariant** (separate namespaces by length/charset)
3. **Add a safety net** (conditional write + retry)

For a deeper refresher on ID strategies, see [Distributed ID Generation](/building-blocks/id-generation).

</CoachNote>

### Deep Dive 2: Read Scaling, Hot Keys & Cache Penetration

<Dialogue speaker="interviewer" time="27:30">

Now let's talk about the read path at 300K peak QPS. Two failure scenarios worry me:
1. A celebrity tweets a single short link and suddenly **100,000 requests/sec** hit that exact same key.
2. A bot scrapes us with **50,000 requests/sec** for random, non-existent short codes.

How does your design survive both?

</Dialogue>

<Dialogue speaker="candidate" time="28:15">

Both of those can take down a naive Redis-plus-DB setup. Let's handle each one specifically.

**Scenario 1: Viral Hot Key (100K QPS on one key)**
- A single Redis shard tops out around 50K–100K ops/sec, so a single viral link can saturate one Redis node's CPU or NIC.
- **Fix 1 — In-Process L1 LRU Cache on Redirect Servers**: Since URL mappings are virtually immutable, each stateless Redirect Service instance can keep a small **in-memory L1 LRU cache** (say 100 MB, holding the hottest ~100K links) with a short TTL (e.g., 30–60 seconds). That absorbs viral spikes right inside the app server's RAM with **microsecond latency**, taking Redis completely off the hot path for celebrity links.
- **Fix 2 — Request Coalescing (`singleflight`)**: When a hot key expires in L1 or Redis simultaneously across 500 concurrent requests on a server, only **one** goroutine/thread fetches from Redis/DB while the other 499 await that same promise. That prevents cache stampedes.
- **Fix 3 — CDN / Edge Caching (optional for 302 with edge workers)**: For global sub-50ms p99, we can even replicate the hottest read-only mappings to edge KV stores (like Cloudflare Workers KV) while emitting click events asynchronously.

**Scenario 2: Cache Penetration (50K QPS of non-existent keys)**
- Every miss bypasses Redis and hammers our database shards.
- **Fix 1 — Negative Caching**: If the DB returns "not found", we cache a lightweight sentinel value (`NULL_MARKER`) in Redis with a short TTL (say 60 seconds) so repeated hits to the same bogus key don't reach the DB.
- **Fix 2 — Bloom Filter + Rate Limiting**: For truly random, never-repeating bogus keys (where negative caching doesn't help because every key is unique), we can place a **rate limiter** at the API Gateway per IP/subnet, and optionally maintain a **Counting Bloom Filter** (or partitioned Bloom Filter) in memory/Redis for valid short codes—rejecting >99% of invalid keys before touching the DB.
- **Bonus — Input Validation**: Reject any path that doesn't match valid Base62/custom-alias length or regex immediately at the edge/gateway.

</Dialogue>

<Whiteboard
  version="Whiteboard v2"
  title="Hardened Read Path (L1 + Redis L2 + Anti-Penetration)"
  caption="Adding in-process L1 caching, singleflight coalescing, negative caching, and edge rate limiting to protect storage."
>

```mermaid
flowchart LR
    Client["Client"] --> GW["API Gateway (Rate Limit + Regex Validation)"]
    GW --> ReadSvc["Redirect Service (In-Process L1 LRU + Singleflight)"]
    ReadSvc -->|"L1 miss"| Redis["Redis Cluster (L2 Cache + Negative Cache)"]
    ReadSvc -.->|"Optional check"| BF["Bloom Filter"]
    Redis -->|"L2 miss"| DB[("Sharded URL DB")]
```

</Whiteboard>

<CoachNote title="Why mentioning both Negative Caching AND Bloom Filters matters">

Many candidates mention only Negative Caching for Cache Penetration. A sharp interviewer will immediately counter: *"What if the attacker generates a brand-new random string on every request?"* Proactively distinguishing repeated misses (Negative Caching) from random misses (Gateway Rate Limiting + Bloom Filter) shows real production experience. See [Caching Strategies](/building-blocks/caching-strategies).

</CoachNote>

### Deep Dive 3: Sharding, Expiration & Async Click Analytics

<Dialogue speaker="interviewer" time="33:45">

That's a very thorough read path. Let's look at storage and analytics next:
1. How do you shard 90 TB of URLs, and how do expired links get cleaned up?
2. How do we count clicks without hurting our sub-50ms redirect p99?

</Dialogue>

<Dialogue speaker="candidate" time="34:30">

**1. Sharding & Expiration**
- Because our obfuscated `short_code` values are uniformly distributed, **hash-based sharding on `short_code`** (using consistent hashing or DynamoDB's native partition key) spreads both storage (90 TB) and traffic evenly across shards with zero hotspots from sequential writes.
- For **expiration**, I'd combine **lazy expiration** with **background TTL cleanup**:
  - On read, the Redirect Service always checks `now() > expires_at` and immediately returns `410 Gone` (or `404`), so users never get redirected by a stale expired link.
  - In storage, we enable native **TTL deletion** (DynamoDB TTL) or run a low-priority background compaction job during off-peak hours to reclaim disk space.

**2. Non-Blocking Click Analytics**
- We should **never** run `UPDATE urls SET clicks = clicks + 1` synchronously on the redirect path—that turns a read-only path into a write-heavy database lock nightmare, especially on viral links.
- Instead, when the Redirect Service serves a `302`, it **asynchronously emits a lightweight click event** (`{short_code, timestamp, referrer, country}`) to a local in-memory ring buffer that batches and publishes to **Kafka** every few hundred milliseconds.
- A downstream **Analytics Consumer** (e.g., Flink or stateless consumer group) aggregates click counts in time windows (say 1-minute tumbling buckets) and flushes rolled-up deltas into an **Analytics Store** (like ClickHouse or a separate counters table).
- Even if Kafka lags or is briefly unavailable, redirects stay 100% unaffected because event emission is fire-and-forget (bounded buffer drops metrics rather than blocking user redirects).

</Dialogue>

<Whiteboard
  version="Whiteboard v3"
  title="Complete Scalable Architecture with Async Analytics & Sharded Storage"
  caption="Final architecture decoupling range-based ID generation, multi-tier read caching, sharded storage, and asynchronous click aggregation."
>

```mermaid
flowchart TB
    Client["Client / Browser"] --> GW["API Gateway / Load Balancer"]

    GW -->|"POST /api/v1/urls"| WriteSvc["Write Service Pool"]
    GW -->|"GET /{short_code}"| ReadSvc["Redirect Service Pool (L1 LRU + Singleflight)"]

    Coord[("Range Allocator (etcd)")] -.->|"Lease ID blocks"| WriteSvc
    WriteSvc -->|"Write mapping"| DB[("Sharded URL DB (by short_code)")]

    ReadSvc -->|"L1 miss"| Redis[("Redis Cluster (L2 + Negative Cache)")]
    Redis -->|"L2 miss"| DB

    ReadSvc -.->|"Async batched click events"| Kafka[["Kafka Topic: url_clicks"]]
    Kafka --> Consumer["Stream Aggregator"]
    Consumer --> AnalyticsDB[("Analytics DB (ClickHouse / Counters)")]
```

</Whiteboard>

---

## Phase 6: Wrap-up & Production Readiness (40–45 min)

<Dialogue speaker="interviewer" time="40:30">

We have about four minutes left. Imagine we're launching this tomorrow—what operational concerns, metrics, or security issues would you watch most closely?

</Dialogue>

<Dialogue speaker="candidate" time="41:00">

Great question—four things would be at the top of my launch checklist:

1. **Key Production Metrics & Alerts**:
   - Redirect latency (`p50`, `p95`, `p99` < 50ms) and `5xx` error rate.
   - **Cache hit ratio** (L1 and Redis L2)—a sudden drop usually signals a cache eviction bug, TTL misconfiguration, or penetration attack.
   - **ID range allocator health** and local range depletion alerts so writes never stall waiting on `etcd`.
   - Kafka consumer lag for click analytics.
2. **Abuse & Malware Protection**:
   - URL shorteners are prime targets for phishing and spam. On write, we should run `long_url` against a blocklist (such as Google Safe Browsing API) asynchronously or inline, plus allow instant **link takedown** (deleting from DB and publishing a cache-invalidation event so L1/L2 caches purge it within seconds).
3. **Multi-Region Read Replicas**:
   - To keep global redirect latency under 50ms across US/EU/APAC, we can deploy Redirect Services, Redis clusters, and read replicas (e.g., DynamoDB Global Tables) in multiple regions, routing users via GeoDNS / Anycast.
4. **Graceful Degradation**:
   - If the analytics pipeline fails, shed click events and keep redirecting. If Redis fails completely, rely on L1 caches + DB read-replica autoscaling + gateway rate limiting to avoid cascading failure.

</Dialogue>

<Dialogue speaker="interviewer" time="43:30">

That wraps up everything I wanted to cover. Really clear walkthrough and strong trade-off reasoning—thanks for your time!

</Dialogue>

---

## Summary

### 1. Final Architecture Overview

A production-grade URL shortener separates a **modest write path (~3K peak QPS)** from a **heavily read-dominated redirect path (~300K peak QPS)**:

- **Writes**: Stateless Write Services lease integer ranges from `etcd`, apply a bijective permutation + Base62 encoding to produce collision-free, non-predictable 7-character codes, and persist to a sharded key-value store.
- **Reads**: Stateless Redirect Services use an **in-process L1 LRU cache + `singleflight`** in front of a **Redis L2 cluster** (with negative caching and TTL jitter) and sharded DB replicas, returning **`302 Found`**.
- **Analytics**: Redirects stay strictly read-only by emitting batched click events asynchronously to **Kafka** for windowed aggregation.

### 2. Key Trade-offs Matrix

| Decision | Options Considered | Chosen Approach | Why |
| :--- | :--- | :--- | :--- |
| **Redirect Status Code** | `301 Permanent` vs. `302 Found` | **`302 Found`** | Preserves accurate click analytics, immediate expiration enforcement, and rapid abuse takedown (at the cost of higher server read QPS). |
| **Short Code Generation** | MD5/SHA truncation vs. Single DB Auto-Increment vs. Range Allocation + Permutation | **Range Allocation (`etcd`) + Bijective Permutation + Base62** | Zero hash collisions, zero per-write coordination, horizontally scalable, and non-enumerable codes. |
| **Database Model** | Single RDBMS vs. Distributed KV / Sharded DB | **Distributed KV (DynamoDB) or Sharded PostgreSQL** | 90 TB over 5 years exceeds single-node comfort; access pattern is pure point lookup by `short_code` with no joins. |
| **Hot Key Protection** | Redis-only vs. In-Process L1 LRU + Redis L2 | **L1 LRU + `singleflight` + Redis L2** | Absorbs viral celebrity spikes in app server memory without saturating a single Redis shard. |
| **Click Counting** | Sync DB increment vs. Async Kafka aggregation | **Async batched Kafka → Stream Aggregator** | Keeps redirect p99 < 50ms and prevents hot-row write contention on viral links. |

### 3. Reusable Design Patterns

1. **Range-Based ID Leasing**: Anytime you need globally unique compact IDs at high throughput without per-request DB coordination, lease blocks of IDs per worker and dispense them in memory.
2. **Two-Tier Caching (L1 In-Process + L2 Distributed)**: When data is mostly immutable and exhibits extreme power-law skewness (viral items), a tiny local LRU cache protects distributed cache shards from hot-key collapse.
3. **Decoupling Read Paths from Side Effects**: Never put non-critical writes (analytics, audit logs, billing telemetry) synchronously on a latency-sensitive read path—buffer and emit asynchronously.
4. **Lazy Expiration + Background Compaction**: Enforce logical expiration on read immediately for correctness, and reclaim storage asynchronously in the background.

### 4. Common Pitfalls & Interview Red Flags

- **Picking 6 characters without doing the math**: `62^6` (~56.8B) runs out well before 180B URLs over 5 years. Always verify key-space capacity.
- **Choosing `301` while promising click analytics**: Browsers cache `301`, silently breaking click counts.
- **Ignoring hash collisions or sequential predictability**: Saying "just MD5 and take the first 7 chars" without handling collisions—or exposing raw auto-increment IDs—is a classic red flag.
- **Synchronous `clicks = clicks + 1` in the database**: Immediately creates row-level lock contention on popular URLs.
- **Forgetting cache penetration**: Only discussing cache hits without addressing bots querying millions of random non-existent short codes.

### 5. Useful English Phrases from This Interview

- *"Before drawing any boxes, let me ask a few clarifying questions to make sure we're aligned on scope."*
- *"Let me do a quick order-of-magnitude estimate using 100,000 seconds per day to keep the math clean."*
- *"This is a classic trade-off between server load and observability."*
- *"Because a bijection is strictly 1-to-1, it guarantees zero collisions while making short codes non-enumerable."*
- *"We should never run a synchronous counter update on the redirect path—that turns a read-only path into a write-contention nightmare."*
- *"Combining a namespace rule with conditional writes gives us defense in depth."*
