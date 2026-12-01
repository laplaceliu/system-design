# 06. Design a News Feed (Twitter / X)

> **Prompt:** *"Design a home timeline / news feed system like Twitter (X) or Instagram where users can post updates, follow other accounts, and load a fast, reverse-chronological (or ranked) feed of posts from everyone they follow."*

<PracticeBar
  difficulty="Medium-Hard"
  level="Senior (L5)"
  duration="45 min"
  :topics="[
    'Fan-Out on Write vs. Fan-Out on Read',
    'Hybrid Fan-Out & Celebrity Hotspots',
    'Timeline Caching (Redis ZSET)',
    'Cursor Pagination & Snowflake IDs',
    'Social Graph Storage',
    'Media Offloading (S3 + CDN)'
  ]"
/>

---

## Phase 1: Clarify Requirements & Scope (0–5 min)

<Dialogue speaker="interviewer" time="00:00">

Welcome! For today's system design interview, let's design a Twitter/X-style News Feed—specifically publishing posts and reading your Home Timeline. Where would you like to begin?

</Dialogue>

<Dialogue speaker="candidate" time="00:30">

Classic high-scale problem! Let's start by nailing down scope so we invest our time in the hardest bottlenecks.

On **functional requirements**:
1. Users can **publish posts** (short text plus optional images/video).
2. Users can **follow and unfollow** other users (asymmetric social graph—you can follow someone with 50 million followers).
3. Users can **load their Home Timeline**: posts from accounts they follow, paginated cleanly as they scroll.
4. Should we design for **reverse-chronological ordering** first (with a clean hook for ML ranking later), or build a full ML recommendation pipeline today?

</Dialogue>

<Dialogue speaker="interviewer" time="01:50">

Start with **reverse-chronological ordering** and show me briefly how ranking could plug in later. Skip direct messages, search, and trending topics—focus tightly on posting, following, and timeline generation.

</Dialogue>

<Dialogue speaker="candidate" time="02:25">

Got it. And on **non-functional requirements**:
- What scale are we targeting (DAU, posts/day, follower distribution)?
- Latency target for loading the home feed—say **under 200 ms p99**?
- Consistency: Is **eventual consistency** acceptable so a new tweet appears in followers' feeds within 2–5 seconds (while the author immediately sees their own tweet)?

</Dialogue>

<Dialogue speaker="interviewer" time="03:15">

Assume **300 million DAU**, **500 million new posts/day**, and an average user follows **~300 accounts**—while top celebrities have **50 million+ followers**. Feed load latency should stay **under 200 ms p99**, and **eventual consistency** within a few seconds is totally fine (with read-your-writes for the author).

</Dialogue>

<Dialogue speaker="candidate" time="03:55">

Those numbers—especially **50M-follower celebrities**—immediately spotlight the core trade-off of this system! Here is my plan:
1. Quick **QPS and cache sizing math**.
2. **API & data model** (cursor pagination + social graph + posts).
3. **High-level baseline (`Whiteboard v1`)**.
4. **Deep dives** into **Hybrid Fan-out (solving the celebrity problem)**, **timeline cache memory & hydration**, and **inactive-user / unfollow edge cases**.
5. **Production ops & wrap-up**.

</Dialogue>

<CoachNote title="Spotting the asymmetric graph right away">

In Facebook (symmetric friends capped at 5,000), pure fan-out-on-write works smoothly. In Twitter/Instagram (asymmetric follows up to 50M+), fan-out-on-write melts down on celebrity posts. Calling out that celebrity skewness in Phase 1 signals strong intuition.

</CoachNote>

---

## Phase 2: Back-of-the-Envelope Estimation (5–10 min)

<Dialogue speaker="candidate" time="05:00">

Let's run quick numbers to guide our storage and caching design:

- **Post Write QPS**: `500M posts/day / 100,000` ≈ **5,000 writes/sec** average, **~15,000 writes/sec** peak.
- **Feed Read QPS**: Suppose 300M DAU each open/refresh their feed ~10 times/day = **3 billion feed reads/day**:
  `3B / 100,000` ≈ **30,000 feed reads/sec** average, **~100,000 reads/sec** at peak.
- **Read/Write Ratio**: ~6:1 at the API layer—*but* if every post fans out to 300 followers, internal fan-out writes are `5,000 × 300 = 1.5 million timeline inserts/sec`!
- **Timeline Cache Memory**:
  Suppose we pre-compute and cache the latest **500 post IDs** (just 8-byte Snowflake IDs + 8-byte timestamps = 16 bytes/entry) for our **300M DAU** (not inactive users!):
  `300M users × 500 posts × 16 bytes` ≈ **2.4 TB** of RAM across a sharded Redis cluster (~40–50 nodes with 64 GB RAM each—totally practical!).
- **Post Storage**: `500M/day × 500 bytes` (text + metadata, excluding media blobs on S3/CDN) = **250 GB/day** ≈ **90 TB/year**.

Two big takeaways:
1. **Store only tiny `(post_id, timestamp)` pairs in cached timelines**, never full post JSON—that keeps 300M user timelines inside ~2.4 TB of RAM and ensures edits/deletes/like-counts stay fresh on hydration!
2. **Never fan out synchronously on write**—and **never fan out to 50M followers for celebrities**.

</Dialogue>

<Dialogue speaker="interviewer" time="08:45">

Great catch on caching only post IDs instead of full post objects—saving both memory and stale-data headaches. Let's look at the API and data model.

</Dialogue>

---

## Phase 3: API & Data Model (10–15 min)

<Dialogue speaker="candidate" time="09:30">

### Core APIs
1. **Publish Post**:
   `POST /api/v1/posts`
   Body: `{ "text": "Shipping v2 today!", "media_urls": ["https://cdn.example.com/m/991.jpg"] }`
   *(Note: images/videos are uploaded directly to S3 via pre-signed URLs beforehand.)*
   Returns `201 Created` with a **64-bit time-sortable Snowflake `post_id`**.

2. **Follow / Unfollow**:
   `POST /api/v1/users/{target_id}/follow` and `DELETE /api/v1/users/{target_id}/follow`

3. **Fetch Home Feed (Cursor Pagination!)**:
   `GET /api/v1/feed?cursor={last_seen_post_id}&limit=20`
   Why **cursor pagination** (`post_id < cursor`) instead of `OFFSET 40`? Because new posts arrive every second! Offset pagination shifts the window and shows duplicate posts while scrolling, whereas a Snowflake ID cursor is stable and O(log N) in Redis/DB.

### Data Model
We separate three distinct datasets by access pattern:

```sql
-- 1. Posts Store (DynamoDB / Cassandra / Sharded PG, partitioned by post_id or author_id)
Table: posts
-------------------------------------------------------------
post_id       BIGINT        PRIMARY KEY  -- 64-bit Snowflake ID
author_id     BIGINT        NOT NULL
text          VARCHAR(280)
media_keys    JSONB
created_at    TIMESTAMP

-- 2. Social Graph (Sharded MySQL/PG or Graph/KV Store like TAO)
-- Indexed BOTH ways: (follower_id, followee_id) and (followee_id, follower_id)
Table: follows
-------------------------------------------------------------
follower_id   BIGINT        NOT NULL
followee_id   BIGINT        NOT NULL
created_at    TIMESTAMP
PRIMARY KEY (follower_id, followee_id)

-- 3. Pre-computed Home Timelines (Redis Sorted Set per active user)
-- Key: "timeline:{user_id}"
-- Members: post_id (8B), Score: created_at_ms (or Snowflake ID)
-- Capped at latest 500–800 entries via ZREMRANGEBYRANK
```

</Dialogue>

<Dialogue speaker="interviewer" time="13:30">

Using Snowflake IDs as both primary key and pagination cursor is super clean. Let's sketch out the v1 architecture.

</Dialogue>

---

## Phase 4: High-Level Architecture (15–25 min)

<Dialogue speaker="candidate" time="14:15">

Let me draw **Whiteboard v1** showing the write path, async fan-out, and read hydration path.

</Dialogue>

<Whiteboard
  version="Whiteboard v1"
  title="Baseline News Feed Architecture (Fan-Out on Write)"
  caption="Post Service persists posts and publishes to Kafka; Fan-Out Workers push post IDs into followers' Redis timelines; Feed Service hydrates post details on read."
>

```mermaid
flowchart TB
    Author["Author Client"] --> GW["API Gateway"]
    GW -->|"POST /posts"| PostSvc["Post Service"]
    PostSvc --> PostDB[("Posts DB + Post Cache")]
    PostSvc -->|"Publish post_created"| Kafka[["Kafka: post_events"]]

    Kafka --> Fanout["Fan-Out Workers"]
    Fanout -->|"Query followers"| GraphDB[("Social Graph DB / Cache")]
    Fanout -->|"ZADD timeline:{follower_id}"| TimelineCache[("Redis Timeline Cluster")]

    Reader["Reader Client"] --> GW
    GW -->|"GET /feed"| FeedSvc["Feed Service"]
    FeedSvc -->|"1. ZREVRANGE post IDs"| TimelineCache
    FeedSvc -->|"2. MGET hydrate posts & authors"| PostDB
```

</Whiteboard>

<Dialogue speaker="candidate" time="17:30">

Let's walk through both paths on v1:
- **Write Path**: The author posts → **Post Service** generates a Snowflake `post_id`, writes to `Posts DB`, updates the author's own timeline cache immediately (giving instant **read-your-writes**), and emits `post_created` to Kafka. **Fan-Out Workers** read the author's follower list from the **Social Graph** and push `post_id` into each follower's Redis Sorted Set.
- **Read Path**: The reader calls `GET /feed?limit=20` → **Feed Service** fetches the top 20 `post_id`s from the reader's Redis timeline in ~1 ms, then batch-hydrates the full post text, author avatars, and like counts via pipelined `MGET` from the **Post & User Cache** (falling back to DB on miss). Total latency easily stays under **50–100 ms**!

Now, there's one glaring flaw in pure v1 when a **50M-follower celebrity** tweets—ready to dive straight into that?

</Dialogue>

<Dialogue speaker="interviewer" time="19:45">

Yes! Let's tear into three tough challenges:
1. How do you solve the **50M-follower celebrity problem** cleanly?
2. What happens when a user **logs in after 2 months of inactivity**, or **follows/unfollows** someone?
3. How would you evolve this if Product asks for an **ML-ranked "For You" feed** instead of pure chronological?

</Dialogue>

---

## Phase 5: Deep Dives & Bottlenecks (25–40 min)

### Deep Dive 1: Hybrid Fan-Out (Solving the Celebrity Hotspot)

<Dialogue speaker="candidate" time="20:45">

Let's compare the two pure extremes first so the hybrid choice is obvious:

- **Pure Fan-Out on Write (Push)**:
  - *Reads*: Blazing fast (`O(1)` lookup in Redis).
  - *Writes*: Disaster for celebrities! When Taylor Swift (50M followers) posts, pushing 50M Redis `ZADD`s clogs the fan-out workers for minutes (**celebrity lag**) and wastes memory pushing to millions of inactive accounts.
- **Pure Fan-Out on Read (Pull)**:
  - *Writes*: Instant (`O(1)` write to author's own post list).
  - *Reads*: Slow! If a user follows 500 people, every feed refresh merges 500 different authors' timelines at read time—wrecking our 200 ms p99 budget at 100K read QPS.

**Solution: Hybrid Fan-Out (Twitter's real-world pattern)**
We classify accounts using a configurable follower threshold (e.g., **`follower_count > 10,000` = Celebrity / High-Fanout account**):

1. **Normal Users (`<= 10K` followers)** → **Fan-Out on Write (Push)**:
   - On publish, Fan-Out Workers push `post_id` into the Redis timelines of their **recently active followers** (e.g., active in the last 7–14 days—skipping dormant accounts!).
2. **Celebrities (`> 10K` followers)** → **Fan-Out on Read (Pull)**:
   - On publish, we **skip fan-out completely!** We only append `post_id` to the celebrity's own **User Timeline Cache** (`user_posts:{celeb_id}`, kept hot in Redis + local L1 cache).
3. **Merge at Read Time (`Feed Service`)**:
   - When a reader loads their feed:
     - Fetch top `K` pre-computed `post_id`s from `timeline:{reader_id}` (covers all normal followees in 1 Redis call).
     - Fetch the small list of celebrities the reader follows (typically only 5–20 accounts, cached in Redis).
     - Pipelined `ZREVRANGE` on each celebrity's `user_posts:{celeb_id}` (or from L1 in-memory cache on the Feed Server, since celebrity timelines are super hot and tiny!).
     - Run a fast **K-way merge** by Snowflake ID / timestamp in memory, pick the top 20, and hydrate!

This keeps both writes and reads bounded: zero 50M-write storms, and reads only merge a tiny handful of hot cached celebrity lists!

</Dialogue>

<Whiteboard
  version="Whiteboard v2"
  title="Hybrid Fan-Out Architecture (Push for Normal, Pull-Merge for Celebrities)"
  caption="Normal posts fan out asynchronously to active followers; celebrity posts stay in hot per-author caches and merge in memory at read time."
>

```mermaid
flowchart TB
    PostSvc["Post Service"] --> Kafka[["Kafka: post_events"]]
    Kafka --> Router{"Author followers > 10K?"}

    Router -->|"No (Normal)"| Fanout["Fan-Out Workers (Active Followers Only)"]
    Fanout --> HomeCache[("Redis: home_timeline:{user_id}")]

    Router -->|"Yes (Celebrity)"| CelebCache[("Redis + L1 Cache: user_posts:{celeb_id}")]

    FeedSvc["Feed Service (K-Way Merge)"] -->|"1. Pre-computed normal posts"| HomeCache
    FeedSvc -->|"2. Followed celeb posts"| CelebCache
    FeedSvc -->|"3. Batch hydrate post/user JSON"| Hydrate[("Post & User Cache / DB")]
```

</Whiteboard>

<CoachNote title="Catching the 'Active Followers Only' optimization">

Even for a normal user with 5,000 followers, 60–70% of those followers might not have opened the app in months! Filtering out dormant users (tracked via a lightweight `last_active_ts` cache) cuts fan-out write traffic and Redis RAM consumption by **more than half**.

</CoachNote>

### Deep Dive 2: Dormant Users, Unfollows & Hydrating Fresh Engagement Counts

<Dialogue speaker="interviewer" time="27:15">

Nice—you anticipated inactive users! That brings up my second question:
1. What happens when a dormant user who hasn't logged in for 2 months opens the app—their Redis timeline is empty!
2. What if I **unfollow** or **mute** someone whose posts were already pushed into my Redis timeline?

</Dialogue>

<Dialogue speaker="candidate" time="28:00">

Both are great real-world edge cases:

**1. Cold-Start / Dormant User Fallback**:
- When `Feed Service` sees a cache miss on `home_timeline:{user_id}` (evicted or never populated), it falls back to a **Pull-on-Read Rebuild**:
  - Fetch the user's followee list from the Social Graph, query the latest posts from each followee's `user_posts:{author_id}` store in parallel batches, merge the top 200, return the first 20 immediately, and asynchronously populate `home_timeline:{user_id}` so subsequent scrolls hit Redis at 1 ms.
- Because cold-start logins are a small fraction of traffic, this fallback stays well within latency and DB budgets (and we protect it with a bounded timeout/concurrency cap).

**2. Unfollow / Block / Deleted Posts**:
- **Never scan 10 million timelines synchronously when a post is deleted or a user unfollows someone!**
- Instead, handle it cleanly in two steps:
  - **Read-time Filtering (Instant Correctness)**: When `Feed Service` hydrates the 20 `post_id`s, it checks the user's cached **muted/blocked/recently-unfollowed set** (and skips any `post_id` marked `deleted` in Post Cache). So deleted or blocked posts disappear **instantly**!
  - **Async Background Cleanup**: On unfollow, optionally enqueue a low-priority job to prune that author's old posts from `home_timeline:{user_id}`—or let them naturally age out of the 500-post window.

**3. Live Like / Reply Counts**:
- Because `home_timeline` stores only `post_id`s and `Feed Service` hydrates from a shared **Post & Counter Cache**, engagement counts (likes, retweets) and edited text are always up to date across every viewer's feed without rewriting timelines!

</Dialogue>

### Deep Dive 3: Plugging In ML Ranking ("For You" Feed)

<Dialogue speaker="interviewer" time="33:15">

Last deep dive: suppose six months after launch, Product says chronological feeds aren't engaging enough—they want an **ML-ranked Home Feed**. Do we have to throw away this architecture?

</Dialogue>

<Dialogue speaker="candidate" time="34:00">

Not at all! In fact, modern ranked feeds (like X, Instagram, and LinkedIn) use this **exact same pipeline as Stage 1 (Candidate Generation)**:

1. **Candidate Sourcing (our existing Hybrid Fan-Out)**:
   - Instead of returning the top 20 chronologically, `Feed Service` pulls a larger candidate pool—say the latest **200–500 candidate `post_id`s** from `home_timeline` + followed celebrities (plus optional out-of-network candidates from an embedding/ANN index).
2. **Lightweight Feature Fetch & Ranking Service**:
   - Pass the 200–500 candidate IDs to a **Ranking Service** that loads cached user/author/post features (affinity score, recency decay, media type, engagement velocity) from a **Feature Store (Redis/RocksDB)** and scores them with a fast model (GBDT / Two-Tower + lightweight neural net) within a strict **50–80 ms SLA**.
3. **Re-Ranking & Business Rules**:
   - Apply diversity rules (don't show 5 consecutive posts from the same author), deduplicate already-seen posts (using a per-user **Bloom Filter / Seen Set**), inject ads, and return the top 20!
4. **Graceful Fallback**:
   - If the ML Ranker times out (>80 ms), `Feed Service` seamlessly falls back to the **reverse-chronological candidate list**—so the feed *never* goes down!

</Dialogue>

<Whiteboard
  version="Whiteboard v3"
  title="Production Feed Architecture with Candidate Generation, ML Ranking & Fallback"
  caption="Hybrid Fan-Out serves as fast Candidate Sourcing feeding an optional ML Ranker with graceful chronological fallback and CDN media delivery."
>

```mermaid
flowchart TB
    Client["Mobile / Web Client"] --> GW["API Gateway"]
    Client <-->|"Fetch Images / Video"| CDN["CDN + S3 Object Storage"]

    GW --> FeedSvc["Feed Orchestrator"]
    FeedSvc -->|"1. Gather ~300 candidates"| Hybrid["Hybrid Fan-Out (Home Redis + Celeb L1/Redis)"]
    FeedSvc -->|"2. Score candidates (80ms SLA)"| Ranker["ML Ranking Service + Feature Store"]
    Ranker -.->|"Timeout fallback: Chronological"| FeedSvc
    FeedSvc -->|"3. Filter muted/seen & Hydrate top 20"| Hydrate[("Post / User / Counter Cache")]
```

</Whiteboard>

<CoachNote title="Why 'Chronological Fallback on Ranker Timeout' is gold">

ML ranking services are complex and occasionally spike in latency. Explicitly stating a **strict timeout budget (80 ms) with graceful fallback to reverse-chronological order** shows battle-tested reliability engineering.

</CoachNote>

---

## Phase 6: Wrap-up & Production Readiness (40–45 min)

<Dialogue speaker="interviewer" time="40:15">

We have a few minutes left. What key operational metrics, failure modes, and scaling bottlenecks would you keep on your radar?

</Dialogue>

<Dialogue speaker="candidate" time="40:45">

Four critical areas for production operations:

1. **Fan-Out Lag & Queue Health**:
   - Monitor Kafka consumer lag on `post_events` and end-to-end **publish-to-visible latency** (`p99 < 5s`). Isolate VIP/normal fan-out workers and shard `post_events` by `author_id` so one noisy user can't block others.
2. **Celebrity Hot-Key Protection on Read**:
   - When a mega-celebrity posts during a breaking event, 100K Feed Service calls/sec may read that celebrity's `user_posts:{celeb_id}` simultaneously. Replicate celebrity post lists into **in-process L1 caches** on Feed Service hosts (5–10s TTL) so a single Redis shard never melts down!
3. **Redis Memory Eviction & Seen-Post Hygiene**:
   - Cap every `home_timeline` at ~500 IDs (`ZREMRANGEBYRANK`) and expire timelines for users inactive >14 days. Track **cold-start fallback rate** so Redis memory pressure doesn't silently overload the Posts DB.
4. **Core Dashboard Metrics**:
   - Feed load `p50/p95/p99` (<200 ms), ranker fallback rate, Redis timeline hit ratio (>95%), hydration batch latency, and fan-out lag.

</Dialogue>

<Dialogue speaker="interviewer" time="43:30">

Really sharp—catching that celebrity read-side hot keys also need L1 caching on Feed Servers ties everything together nicely. Great work!

</Dialogue>

---

## Summary

### 1. Final Architecture Overview

A scalable social news feed balances **fast feed reads (<200 ms)** against **extreme follower-count skewness (50M+ celebrity accounts)** via **Hybrid Fan-Out**:

- **Normal Authors (`<= 10K` followers)**: Asynchronous **Fan-Out on Write** via Kafka pushes compact `(post_id, ts)` entries into **active followers'** Redis Sorted Sets (`home_timeline:{user_id}`).
- **Celebrity Authors (`> 10K` followers)**: **Fan-Out on Read** appends only to hot per-author caches (`user_posts:{celeb_id}` replicated in Feed Server L1 RAM) and merges in memory at read time.
- **Hydration & Ranking**: Feed Service gathers ~300 candidate IDs, optionally scores them through an **ML Ranker** (with chronological timeout fallback), filters blocked/deleted/seen posts, and batch-hydrates full post/author/counter JSON.

### 2. Key Trade-offs Matrix

| Decision | Options Considered | Chosen Approach | Why |
| :--- | :--- | :--- | :--- |
| **Fan-Out Strategy** | Pure Push vs. Pure Pull vs. Hybrid | **Hybrid (Push <=10K, Pull >10K)** | Eliminates 50M-write celebrity storms while keeping read-time merging bounded to a handful of hot celebrity caches. |
| **Timeline Cache Payload** | Full post JSON vs. `(post_id, ts)` IDs only | **IDs Only + Read-Time Hydration** | Shrinks 300M timelines to ~2.4 TB RAM and guarantees fresh like counts, edits, and instant delete filtering. |
| **Pagination** | `OFFSET / LIMIT` vs. Cursor (`Snowflake post_id`) | **Cursor Pagination** | Prevents duplicate/skipped posts as new items stream in; enables `O(log N)` Redis range slices. |
| **Dormant Users** | Push to all followers vs. Active followers + Cold-Start Pull | **Active-Only Push + Pull Fallback** | Cuts fan-out write traffic and Redis RAM by 50–70% without breaking returning inactive users. |
| **ML Ranking Integration** | Separate pipeline vs. Stage-2 over Hybrid Candidates | **Candidate Sourcing + Ranker (with Chrono Fallback)** | Reuses the fast hybrid cache while protecting feed uptime if ML scoring slows down. |

### 3. Reusable Design Patterns

1. **Hybrid Push/Pull (Fan-Out Splitting)**: Whenever a graph has extreme power-law degree skew (social networks, live chats, pub/sub channels), push for the long tail and pull-merge for the heavy hitters.
2. **Store IDs in Indexes, Hydrate on Read**: Keeping secondary indexes/timelines slim (8-byte IDs) drastically lowers memory cost and avoids distributed fan-out updates whenever an entity changes.
3. **Cursor-Based Pagination**: Standard pattern for any real-time append-heavy feed where `OFFSET` drifts continuously.
4. **Graceful Degradation to Baseline**: Wrap ML/personalization layers in tight SLAs that fall back to deterministic chronological order on timeout.

### 4. Common Pitfalls & Interview Red Flags

- **Pure Fan-Out on Write with celebrities**: Pushing 50M Redis entries on one tweet causes minutes-long lag and melts Redis.
- **Caching full post objects inside every follower's timeline**: Blows up RAM by 30x and makes likes, edits, and deletes impossible to keep fresh.
- **Using `OFFSET` pagination on a live feed**: Causes duplicate posts as new tweets arrive at the top.
- **Forgetting inactive users or unfollow/delete visibility**: Either wastes terabytes of RAM on churned accounts or leaves deleted/blocked posts lingering in feeds.
- **Ignoring read-side hot keys on celebrity caches**: Switching celebrities to Pull solves the write storm—but without L1 caching on Feed Servers, a viral celebrity post creates a read storm on one Redis shard!

### 5. Useful English Phrases from This Interview

- *"Because the social graph is asymmetric—with celebrities exceeding 50 million followers—pure fan-out on write will cause severe celebrity lag."*
- *"Caching only 8-byte Snowflake post IDs instead of full post payloads keeps 300 million timelines within 2.4 TB of RAM and keeps engagement counts fresh."*
- *"We use cursor pagination keyed on the Snowflake `post_id` so new posts arriving at the top never cause duplicate rows while scrolling."*
- *"Filtering out dormant followers cuts our fan-out write amplification by more than half, and returning users seamlessly fall back to a pull-on-read rebuild."*
- *"Our Hybrid Fan-Out pipeline doubles as fast Candidate Generation for an ML Ranker, with a strict 80ms timeout that degrades gracefully to reverse-chronological order."*
