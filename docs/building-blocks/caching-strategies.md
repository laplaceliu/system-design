# Caching Strategies & Failure Modes

In read-heavy systems (10:1 to 1000:1 read/write ratios), caching is usually the single highest-leverage optimization—but interviewers will test whether you understand its failure modes.

## Core Caching Patterns

| Pattern | How It Works | Pros | Cons |
| :--- | :--- | :--- | :--- |
| **Cache-Aside (Lazy Loading)** | App checks cache → on miss, reads DB and populates cache | Only caches actually requested data; resilient to cache failure | First read is slower (cache miss); slight staleness window on updates |
| **Write-Through** | App writes to cache, which synchronously writes to DB | Cache is always fresh | Higher write latency; pollutes cache with write-once/never-read data |
| **Write-Back (Write-Behind)** | App writes to cache only; cache flushes asynchronously to DB | Ultra-fast writes | Risk of data loss if cache node crashes before flush |

## Three Classic Cache Anomalies

### 1. Cache Penetration (Queries for Non-Existent Keys)
- **Symptom**: Malicious or buggy clients repeatedly request keys that don't exist in either cache or DB—every request bypasses cache and hammers the database.
- **Mitigations**:
  - **Negative Caching**: Cache a sentinel `NOT_FOUND` value with a short TTL (e.g., 60 seconds).
  - **Bloom Filter**: Keep a space-efficient Bloom filter in front of the cache/DB to reject definitely-non-existent keys in O(1) memory lookups.

### 2. Cache Breakdown / Stampede (Thundering Herd on One Hot Key)
- **Symptom**: A single viral key expires (or isn't cached yet), and thousands of concurrent requests miss simultaneously and all hit the database at once.
- **Mitigations**:
  - **Request Coalescing (`singleflight`)**: Only one in-flight request per app server queries the DB for a given key; other concurrent callers wait for that same result.
  - **Probabilistic Early Refresh / Background Refresh**: Refresh hot keys slightly before their TTL expires.

### 3. Cache Avalanche (Mass Expiration or Cache Cluster Outage)
- **Symptom**: Millions of keys expire at the same timestamp (e.g., after a bulk load with identical TTL) or an entire cache tier fails, causing a massive traffic spike to the DB.
- **Mitigations**:
  - **TTL Jitter**: Add random jitter (`base_ttl + random(0, 10%)`) to every cached entry.
  - **Multi-Tier Caching**: Combine tiny in-process L1 LRU caches (for ultra-hot keys) with distributed Redis L2 caches, plus circuit breakers / rate limiting protecting the DB.
