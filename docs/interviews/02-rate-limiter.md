# 02. Design a Distributed Rate Limiter

> **Prompt:** *"Design a distributed rate limiter that protects our public REST APIs from traffic spikes, abusive clients, and runaway scripts across multiple API gateway instances."*

<PracticeBar
  difficulty="Medium"
  level="Senior (L5)"
  duration="45 min"
  :topics="[
    'Token Bucket vs. Sliding Window',
    'Redis + Lua Atomicity',
    'Rule Configuration & Hot Reload',
    'Fail-Open vs. Fail-Closed',
    'Multi-Region Sync',
    'HTTP 429 & Retry-After'
  ]"
/>

---

## Phase 1: Clarify Requirements & Scope (0–5 min)

<Dialogue speaker="interviewer" time="00:00">

Welcome! Today let's design a distributed rate limiter for our public API platform. How would you kick this off?

</Dialogue>

<Dialogue speaker="candidate" time="00:30">

Thanks—happy to jump in. Before sketching components, let me clarify a few product and operational requirements so we design the right thing.

On the **functional side**:
1. Are we rate limiting at the **API Gateway / server side**, rather than client-side?
2. What dimensions should rules support—for example, per **user ID**, per **API key**, per **IP address**, and per **endpoint** (like `POST /v1/payments` vs. `GET /v1/items`)?
3. When a request is throttled, should we reject it immediately with **HTTP `429 Too Many Requests`** and informative headers (`X-RateLimit-Remaining`, `Retry-After`), or should we queue/delay it?
4. Do product teams need to **update rate-limit rules dynamically** without restarting gateway servers?

</Dialogue>

<Dialogue speaker="interviewer" time="01:50">

Good checklist. Yes—server-side at the API Gateway layer. Support flexible dimensions (user ID, IP, API key, endpoint), return `429` immediately with standard headers, and allow dynamic rule updates propagating within a few seconds.

</Dialogue>

<Dialogue speaker="candidate" time="02:30">

Got it. And on the **non-functional side**:
- What peak request rate does our API gateway handle?
- How much **latency overhead** can the rate limiter add on the critical path?
- If the rate limiter's backing store fails, should we **fail-open** (allow traffic to keep the API alive) or **fail-closed** (block traffic to protect sensitive endpoints)?
- Do we need **exact global counts** across regions, or is slight eventual inaccuracy (say 1–2% overage during bursts) acceptable?

</Dialogue>

<Dialogue speaker="interviewer" time="03:20">

Let's target **1 million requests/sec** at peak across our API gateway fleet, with **under 2–5 ms p99** added latency. Slight overage (~1–2%) during extreme concurrency is totally fine for normal APIs, and we'd prefer **fail-open** for general endpoints while allowing **fail-closed** for sensitive routes like login or payments.

</Dialogue>

<Dialogue speaker="candidate" time="04:00">

That's super clear. Here's how I'll structure our discussion:
1. Quick **capacity and memory estimation**.
2. **Algorithm selection** and rule/API contract.
3. **High-level architecture** (`v1`).
4. **Deep dives** into atomic distributed counting (`Redis + Lua`), multi-gateway hot-key/scaling strategies, dynamic rule distribution, and failure modes.
5. **Production observability & wrap-up**.

</Dialogue>

<CoachNote title="Why Fail-Open vs. Fail-Closed belongs in Phase 1">

Rate limiters sit on the **critical path of every single API request**. Asking early whether an outage should fail-open or fail-closed shows immediately that you think about blast radius—a single misconfigured rate-limiter dependency can otherwise take down an entire company's API.

</CoachNote>

---

## Phase 2: Back-of-the-Envelope Estimation (5–10 min)

<Dialogue speaker="candidate" time="05:00">

Let's run quick numbers to understand our memory footprint and throughput bottlenecks:

- **Peak Traffic**: **1,000,000 requests/sec** across gateway nodes.
- **Active Keys**: Suppose we have **50 million** active rate-limit keys (user IDs / API keys / IPs) in any rolling window.
- **Memory per Key**: If we use an O(1) algorithm like **Token Bucket** or **Sliding Window Counter**, each key stores ~64–128 bytes (key string + 2 integers/floats + Redis overhead).
  `50M × 128 bytes` ≈ **6.4 GB** of RAM (well within a small Redis cluster!).
  *Contrast*: If we stored every request timestamp (Sliding Window Log) for 1M RPS over a 60-second window, that's 60M timestamps (~1–2 GB just for 1 minute, exploding for hourly windows) and O(N) cleanup per request.
- **Redis Shard Sizing**: One Redis shard comfortably handles **~50K–80K Lua script executions/sec**.
  To sustain **1M RPS** with headroom, we need roughly **20–25 Redis shards** (with replicas for HA).

Two immediate design conclusions:
1. We **must** pick an **O(1) memory algorithm** (Token Bucket or Sliding Window Counter) for high-QPS APIs.
2. A **sharded Redis cluster** easily holds all active counters in RAM while keeping network hops under ~1–2 ms in the same region.

</Dialogue>

<Dialogue speaker="interviewer" time="08:15">

Clean math—and immediately ruling out Sliding Window Log for 1M RPS is the right call. Let's talk about which algorithm you'd choose and how rules and responses look.

</Dialogue>

---

## Phase 3: Algorithm, Rule Schema & API Contract (10–15 min)

<Dialogue speaker="candidate" time="09:00">

Let's compare the two best O(1) candidates:

- **Token Bucket**: Each key has a bucket of capacity `C` refilling at rate `R` tokens/sec. Every request consumes 1 token.
  - *Strength*: Naturally allows **controlled short bursts** (e.g., a mobile app firing 10 parallel requests on startup) while enforcing a steady long-term rate. Super compact state: just `(tokens, last_refill_ts)`.
- **Sliding Window Counter**: Keeps two fixed-window buckets (current and previous minute) and estimates the rolling count via weighted overlap.
  - *Strength*: Smooths out the classic Fixed Window boundary spike (where a client sends 100 requests at `00:59` and 100 more at `01:01`).

I'd make **Token Bucket** our primary default because APIs almost always benefit from configurable burst capacity (`burst_size`) alongside steady rate (`refill_rate`), and support **Sliding Window Counter** as a pluggable policy for strict per-minute/per-hour quotas (like "max 5 OTPs per 10 minutes").

Here is how a rule looks in our configuration service:

```json
{
  "rule_id": "payments_create_per_user",
  "route": "POST /v1/payments",
  "dimension": "user_id",
  "algorithm": "token_bucket",
  "capacity": 20,
  "refill_rate_per_sec": 5,
  "failure_mode": "fail_closed"
}
```

And every gateway response—allowed or rejected—returns standard headers so well-behaved SDKs can self-throttle:

```http
HTTP/1.1 429 Too Many Requests
X-RateLimit-Limit: 20
X-RateLimit-Remaining: 0
X-RateLimit-Reset: 1733011205
Retry-After: 2
```

</Dialogue>

<Dialogue speaker="interviewer" time="12:30">

Nice. Should the rate limiter be a standalone microservice that gateways call over gRPC, or embedded as middleware inside the API Gateway itself?

</Dialogue>

<Dialogue speaker="candidate" time="13:00">

Great architectural fork. Let's weigh both:

- **Embedded Gateway Middleware / Sidecar (e.g., Envoy filter)**: Saves an extra network hop (critical for our <5 ms p99 budget), shares gateway autoscaling, and directly talks to Redis. Downside: rule-evaluation logic is coupled to the gateway runtime language.
- **Dedicated Rate-Limiter Service**: Centralizes logic across heterogeneous gateways (Envoy, NGINX, internal gRPC proxies) and lets us independently tune connection pooling to Redis—at the cost of ~0.5–1 ms extra hop within the same VPC.

Given our **2–5 ms p99** target, I'd embed the **thin decision client directly inside the API Gateway** (or as a localhost Envoy sidecar) with local rule caching, talking directly to the Redis cluster. That keeps us to **one single network hop** per request.

</Dialogue>

---

## Phase 4: High-Level Architecture (15–25 min)

<Dialogue speaker="candidate" time="15:00">

Let me draw **Whiteboard v1** showing the baseline request flow and dynamic rule management.

</Dialogue>

<Whiteboard
  version="Whiteboard v1"
  title="Baseline Distributed Rate Limiter Architecture"
  caption="API Gateway middleware loads rules locally and checks shared counters in a sharded Redis cluster."
>

```mermaid
flowchart LR
    Client["Client / SDK"] --> GW["API Gateway (Rate Limit Middleware)"]
    GW -->|"Allow"| Backend["Upstream Microservices"]
    GW -.->|"429 Too Many Requests"| Client

    GW <-->|"1. Eval Lua Script"| Redis[("Redis Cluster (Sharded Counters)")]
    RuleAdmin["Admin UI / API"] --> RuleDB[("Config Store (Postgres / etcd)")]
    RuleDB -->|"2. Push / Poll Rules"| GW
```

</Whiteboard>

<Dialogue speaker="candidate" time="17:30">

Walking through the happy path:
1. Each **API Gateway** maintains an **in-memory copy of all rate-limit rules** (a few thousand rules take <10 MB of RAM), synced from the **Config Store** (`etcd` or PostgreSQL + pub/sub). Evaluating *which rules match a request* takes microseconds locally—zero network calls.
2. For each matching rule, the gateway computes the composite Redis key (e.g., `rl:{rule_id}:{user_id}`) and sends an atomic check to the appropriate **Redis shard**.
3. If allowed, the gateway attaches `X-RateLimit-*` headers and forwards the request to the upstream microservice.
4. If denied, the gateway short-circuits immediately with `429 Too Many Requests` + `Retry-After`, protecting upstream services from ever seeing the load.

Does this baseline make sense before we dive into race conditions, hot keys, and multi-region traffic?

</Dialogue>

<Dialogue speaker="interviewer" time="19:45">

Yes, very clean. Let's push on three hard problems now:
1. How do you guarantee **no race conditions** when 50 gateways hit Redis for the same user concurrently?
2. What if a single tenant or IP sends **200,000 requests/sec**—doesn't that melt one Redis shard?
3. How do you handle **Redis outages** and **multi-region deployments**?

</Dialogue>

---

## Phase 5: Deep Dives & Bottlenecks (25–40 min)

### Deep Dive 1: Atomic Distributed Counting with Redis + Lua

<Dialogue speaker="candidate" time="20:45">

If a gateway did `GET tokens` → compute refill in app memory → `SET tokens`, two concurrent gateways reading `tokens = 1` would both decrement to `0` and let both requests through—a classic read-modify-write race condition.

**Solution: Redis Lua Script (or Redis Functions)**
Redis executes Lua scripts **atomically on a single thread** without interleaving other commands, and does the entire check in **one single network round trip** (`EVALSHA` using a cached script hash):

```lua
-- Token Bucket atomic check (pseudo-Lua)
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill_rate = tonumber(ARGV[2])
local now_ms = tonumber(ARGV[3])

local data = redis.call("HMGET", key, "tokens", "last_ts")
local tokens = tonumber(data[1]) or capacity
local last_ts = tonumber(data[2]) or now_ms

local elapsed_sec = math.max(0, (now_ms - last_ts) / 1000.0)
tokens = math.min(capacity, tokens + elapsed_sec * refill_rate)

local allowed = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
end

redis.call("HSET", key, "tokens", tokens, "last_ts", now_ms)
redis.call("PEXPIRE", key, math.ceil((capacity / refill_rate) * 2000))
return {allowed, math.floor(tokens)}
```

Two subtle details worth calling out:
1. **Clock skew**: Instead of trusting each gateway's wall clock (`ARGV[3]`), we can call `redis.call("TIME")` inside Lua so all gateways share the Redis shard's single monotonic-ish clock reference.
2. **Automatic memory cleanup**: Setting `PEXPIRE` to `2 × full-refill-time` guarantees idle keys evaporate automatically without manual sweeping.

</Dialogue>

<CoachNote title="Why mentioning redis.call('TIME') impresses interviewers">

Passing `now_ms` from 50 different gateway hosts introduces clock drift across machines (one host 150ms behind could miscalculate elapsed refill time). Calling Redis's server-side `TIME` inside the Lua script eliminates cross-host clock skew in one line. See [Rate Limiting Algorithms](/building-blocks/rate-limiting-algorithms).

</CoachNote>

### Deep Dive 2: Surviving 200K RPS Hot Keys & Minimizing Redis Load

<Dialogue speaker="interviewer" time="25:00">

That handles correctness cleanly. Now what about that DDoS or mega-tenant scenario—say one abusive IP or enterprise API key hammers us at **200,000 RPS**? Even with Lua, a single Redis shard will choke on 200K ops/sec for one key.

</Dialogue>

<Dialogue speaker="candidate" time="25:45">

Spot on—this is where naive centralized Redis rate limiters fall over. We can solve this with a **two-layer (Local + Distributed) hybrid approach**:

1. **Short-Circuit Local Deny Cache (for Abusive Hot Keys)**:
   - Once Redis tells a gateway *"this key is exhausted for the next `retry_after` seconds (e.g., 1s)"*, the gateway caches a tiny **local deny marker** in memory for `min(retry_after, 500ms)`.
   - If a bot blasts 200K RPS from one IP, 99.9% of those requests get rejected **in gateway RAM in <0.1 ms** without ever touching Redis again!
2. **Local Batch Quota Leasing (for High-Quota Legitimate Tenants)**:
   - Suppose an enterprise tenant has a huge limit (e.g., 100K RPS). Instead of calling Redis on every single request for 1 token, each gateway **leases a batch of tokens** (say 50 tokens at a time) from Redis, decrements locally in memory, and only talks to Redis every 50th request.
   - *Trade-off*: Slightly looser accuracy (up to `num_gateways × batch_size` burst variance), which fits right inside our 1–2% tolerance while slashing Redis QPS by **50x**!
   - Even simpler: **Async Periodic Sync** (like Envoy/Lyft's local-plus-global model), where gateways count locally in memory and flush/pull deltas to Redis every 100–200 ms for ultra-high-throughput routes.

</Dialogue>

<Whiteboard
  version="Whiteboard v2"
  title="Two-Layer Hybrid Rate Limiter (Local Fast Path + Redis Cluster)"
  caption="Local deny caching stops abusive floods at the gateway; batched token leasing prevents high-quota tenants from saturating a Redis shard."
>

```mermaid
flowchart TB
    Client["Client / Bot"] --> GW["API Gateway Node"]
    GW --> LocalCheck["1. Local Rule Match + Local Deny Cache"]
    LocalCheck -->|"Blocked locally (0.1ms)"| Reject["429 Too Many Requests"]
    LocalCheck -->|"Local batch tokens > 0"| Backend["Upstream Service"]
    LocalCheck -->|"Batch empty / Normal rule"| Redis[("Redis Cluster (Lua EVALSHA)")]
    Redis -->|"Allowed / Grant Batch"| Backend
    Redis -->|"Denied (Set Local Deny TTL)"| Reject
```

</Whiteboard>

### Deep Dive 3: Redis Outages, Rule Propagation & Multi-Region

<Dialogue speaker="interviewer" time="31:15">

What happens if a Redis shard goes down—or even the whole Redis cluster becomes unreachable? And what if our gateways run in both US-East and EU-West?

</Dialogue>

<Dialogue speaker="candidate" time="32:00">

Let's cover both resilience and multi-region cleanly:

**1. Handling Redis Failures (Graceful Degradation)**
- First, set a **tight client timeout** on Redis calls (e.g., **5–10 ms**) and wrap Redis calls in a **circuit breaker**—otherwise, slow Redis timeouts will hang every gateway worker thread and take down the entire API.
- When the circuit opens, inspect the rule's `failure_mode`:
  - **`fail_open` (general APIs)**: Fall back to a **per-gateway local in-memory Token Bucket** (`global_limit / active_gateway_count`). Even during a total Redis outage, we still protect upstreams from runaway traffic rather than running completely blind!
  - **`fail_closed` (login, OTP, payments)**: Reject with `503 Service Unavailable` or `429` to protect security/financial invariants.

**2. Dynamic Rule Propagation**
- Rules live in PostgreSQL as source of truth and publish versioned snapshots to **`etcd` / Redis Pub-Sub** (or an S3/ConfigMap poll fallback every 30s).
- Gateways validate schema integrity before hot-swapping their in-memory rule table—preventing a malformed regex or `limit: 0` typo from nuking production traffic (plus dry-run/shadow mode before enforcing new rules!).

**3. Multi-Region Deployments**
- Cross-region synchronous Redis calls add 80–150 ms—completely breaking our 5 ms budget.
- Instead, deploy a **regional Redis cluster per region** and combine two techniques:
  - **Geo-sticky routing** (users normally hit their nearest region), so 95%+ of a user's requests naturally land in one regional Redis cluster.
  - **Asynchronous cross-region delta replication** (or CRDT counter gossip every 1–2 seconds) via Kafka/Redis streams for global quotas, accepting brief cross-region overage in exchange for sub-2ms local latency.

</Dialogue>

<Whiteboard
  version="Whiteboard v3"
  title="Multi-Region Resilient Architecture with Circuit Breaker & Shadow Telemetry"
  caption="Regional Redis clusters keep latency under 2ms while local fallback limiters and async cross-region sync provide high availability."
>

```mermaid
flowchart TB
    subgraph RegionUS["Region: US-East"]
        GW1["Gateway Fleet (Local Rules + Circuit Breaker + Fallback Limiter)"]
        R1[("Redis Cluster US")]
        GW1 <--> R1
    end

    subgraph RegionEU["Region: EU-West"]
        GW2["Gateway Fleet (Local Rules + Circuit Breaker + Fallback Limiter)"]
        R2[("Redis Cluster EU")]
        GW2 <--> R2
    end

    ControlPlane["Rule Control Plane (Postgres + Validator + Shadow Mode)"] -->|"Push versioned rules"| GW1
    ControlPlane -->|"Push versioned rules"| GW2
    R1 <-.->|"Async quota delta sync (Kafka)"| R2
    GW1 -.->|"Async throttle metrics"| Metrics[("Metrics & Alerting")]
    GW2 -.->|"Async throttle metrics"| Metrics
```

</Whiteboard>

<CoachNote title="Shadow Mode + Local Fallback = Strong Senior/Staff Signal">

Two small operational details elevate this answer above textbook designs:
1. **Local fallback limiter on Redis outage** (better than blindly letting 100% traffic flood upstreams).
2. **Dry-run / Shadow Mode** for new rate-limit rules—logging *"would have throttled"* before flipping enforcement on avoids accidentally blocking legitimate mobile clients.

</CoachNote>

---

## Phase 6: Wrap-up & Production Readiness (40–45 min)

<Dialogue speaker="interviewer" time="40:15">

We have a few minutes left. What would you put on your production dashboard, and are there any edge cases you'd tighten up?

</Dialogue>

<Dialogue speaker="candidate" time="40:45">

Three critical operational guardrails:

1. **Key Metrics & Alerts**:
   - Rate-limiter **decision latency** (`p50`, `p99` < 5 ms) and Redis error/timeout rate.
   - **Throttle rate (`429 %`) per route and per rule**—a sudden jump after a rule deploy signals a misconfiguration or an active attack.
   - **Circuit-breaker open events** and fallback activation count.
   - **Hot-key telemetry** (top N throttled keys) so security/SRE teams can escalate DDoS IPs to WAF/CDN edge blocking.
2. **Rule Hierarchy & Precedence**:
   - A single request may match multiple rules (e.g., global IP limit + per-user route limit + tenant monthly quota). We should evaluate them in a single pipelined Redis call (or short-circuit on the strictest/local rule first) and avoid deducting tokens from Rule A if Rule B is going to reject the request.
3. **Client-Friendly Rollouts**:
   - Support **shadow mode** (`enforce: false`) so teams can validate rule thresholds against live traffic before turning on `429`s.

</Dialogue>

<Dialogue speaker="interviewer" time="43:30">

Really thorough—especially catching multi-rule token deduction and shadow mode. Thanks for walking through this!

</Dialogue>

---

## Summary

### 1. Final Architecture Overview

A high-throughput distributed rate limiter embeds **lightweight middleware inside the API Gateway** backed by **regional sharded Redis clusters**:

- **Fast Local Path**: Rules are cached in gateway memory; abusive hot keys are short-circuited via a short-TTL **local deny cache**; high-quota tenants lease **batched token blocks** to reduce Redis load.
- **Atomic Shared State**: Redis **Lua scripts (`EVALSHA`)** execute Token Bucket or Sliding Window Counter updates atomically in one round trip using server-side `TIME` and automatic `PEXPIRE`.
- **Resilience & Multi-Region**: Tight 5–10 ms timeouts + circuit breakers degrade to **local in-memory fallback limiters** (`fail_open`) or strict rejection (`fail_closed`), while regional Redis clusters sync quotas asynchronously across regions.

### 2. Key Trade-offs Matrix

| Decision | Options Considered | Chosen Approach | Why |
| :--- | :--- | :--- | :--- |
| **Algorithm** | Fixed Window vs. Sliding Window Log vs. Token Bucket / Sliding Counter | **Token Bucket (default) + Sliding Window Counter** | O(1) memory per key (~6.4 GB for 50M keys), supports controlled bursts, avoids Fixed Window 2x boundary spikes. |
| **Deployment Topology** | Standalone gRPC Service vs. Gateway Middleware / Sidecar | **Gateway Middleware / Sidecar** | Saves an extra network hop to meet the <5 ms p99 latency budget. |
| **Atomicity** | App-side `GET`+`SET` vs. Distributed Lock vs. Redis Lua | **Redis Lua Script (`EVALSHA`)** | Zero lock overhead, single round trip, strictly atomic on Redis's single-threaded loop. |
| **Hot Key Protection** | Redis-only vs. Local Deny Cache + Batched Token Leasing | **Hybrid Local + Redis** | Prevents a single 200K RPS abusive IP or mega-tenant from saturating one Redis shard. |
| **Multi-Region Consistency** | Synchronous cross-region Redis vs. Regional Redis + Async Sync | **Regional Redis + Async Sync** | Avoids 80–150 ms cross-continent latency; trades 1–2% temporary overage for <2 ms p99. |

### 3. Reusable Design Patterns

1. **Server-Side Atomic Scripts (Lua)**: Whenever multiple stateless nodes perform read-modify-write on a shared Redis key, push the math into a tiny Lua script to eliminate race conditions and extra round trips.
2. **Two-Layer Hybrid Counting (Local + Global)**: Combine local in-memory batching/negative-caching with a shared store to handle extreme skew without sacrificing cluster stability.
3. **Circuit Breaker + Degraded Fallback**: Critical-path infrastructure should never hang caller threads; pair tight timeouts with a local fallback policy (`fail_open` vs. `fail_closed`).
4. **Shadow Mode for Policy Rollouts**: Always test newly deployed blocking rules in log-only mode before enforcing rejections.

### 4. Common Pitfalls & Interview Red Flags

- **Picking Sliding Window Log at 1M RPS**: Storing every timestamp blows up memory and CPU during pruning.
- **Non-atomic `GET` then `INCR` in Redis**: Creates obvious race conditions under concurrent gateway traffic.
- **Forgetting `EXPIRE` / TTL on Redis keys**: Idle keys accumulate forever until Redis runs out of memory and starts evicting active counters.
- **Ignoring Redis failure behavior**: Letting a Redis timeout stall every API request turns a minor cache blip into a total site outage.
- **No answer for hot keys**: Assuming consistent sharding protects you when a single key generates 200K RPS.

### 5. Useful English Phrases from This Interview

- *"Because the rate limiter sits on the critical path of every API call, I want to clarify our fail-open vs. fail-closed policy up front."*
- *"Using Redis's server-side `TIME` inside the Lua script eliminates clock drift across our gateway fleet."*
- *"If a bot blasts 200K RPS from one IP, a short-TTL local deny cache rejects 99.9% of requests in gateway RAM without touching Redis."*
- *"We should wrap Redis calls in a tight 5ms timeout and a circuit breaker so a cache blip can't cascade into a full API outage."*
- *"Before enforcing a new rule in production, I'd run it in shadow mode so we can verify throttle rates safely."*
