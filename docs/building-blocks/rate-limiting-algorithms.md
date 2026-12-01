# Rate Limiting Algorithms

Rate limiters protect APIs from abuse, DDoS spikes, runaway clients, and downstream resource exhaustion by capping how many requests a caller (by user ID, API key, or IP) can make within a time window.

## Algorithm Comparison

| Algorithm | How It Works | Burst Handling | Memory per Key | Accuracy | Best Fit |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Token Bucket** | Bucket holds up to `C` tokens, refilling at rate `R`/sec; each request consumes 1 token | **Allows controlled bursts** up to `C` | O(1) — 2 numbers (`tokens`, `last_refill`) | High | General public APIs (Stripe, AWS API Gateway) |
| **Leaky Bucket** | Requests enter a fixed FIFO queue and drain at a constant rate `R` | **Smooths traffic** to strict constant outflow | O(queue size) or O(1) metering | High | Protecting fragile downstream services that hate bursts |
| **Fixed Window Counter** | Increment a counter keyed by `floor(now / window)` | **Boundary spike bug** (up to 2x limit across window edge) | O(1) — 1 integer | Low at boundaries | Simple coarse quotas (e.g., daily limits) |
| **Sliding Window Log** | Store exact timestamps of every request in a sorted set; prune older than `now - W` | Exact | **O(N)** — stores every request timestamp | Exact | Low-volume strict limits (login attempts, OTP sends) |
| **Sliding Window Counter** | Weighted average of current + previous fixed window counters | Smooths boundary spikes well | **O(1)** — 2 integers | Very good (~99%+) | High-scale API gateways needing low memory + good accuracy |

## Why Redis + Lua Scripts Are Essential

A naive `GET` → check → `INCR` sequence across multiple stateless gateway nodes suffers from a **classic race condition**: two concurrent requests read `count = 99` (limit 100) and both pass.

Wrapping the read-calculate-write logic in a **single Redis Lua script** guarantees **atomic execution** on the Redis server in a single network round trip:

- Token Bucket Lua script: computes elapsed time since `last_refill`, caps tokens at `capacity`, checks `tokens >= 1`, decrements if allowed, and sets a TTL so idle keys auto-expire.
- Sliding Window Counter Lua script: reads current and previous window buckets, computes the weighted overlap count, increments atomically if under quota.

## Fail-Open vs. Fail-Closed

Always clarify what happens if Redis becomes unreachable:

- **Fail-Open** *(common for consumer traffic)*: Allow requests through (optionally falling back to coarse local in-memory limits) so a cache outage doesn't take down your whole site.
- **Fail-Closed** *(common for auth/payment/expensive AI endpoints)*: Reject requests with `503` or `429` to protect billing and security invariants.
