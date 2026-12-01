# The 45-Minute System Design Framework

A great system design interview is not a monologue—it is a **structured engineering conversation**. Interviewers evaluate how you navigate ambiguity, reason about bottlenecks, communicate trade-offs, and adapt when constraints change.

Every mock interview in this collection follows this six-phase cadence:

```mermaid
flowchart LR
    P1["1. Clarify & Scope (0–5 min)"] --> P2["2. Estimation (5–10 min)"]
    P2 --> P3["3. API & Data Model (10–15 min)"]
    P3 --> P4["4. High-Level Design (15–25 min)"]
    P4 --> P5["5. Deep Dives (25–40 min)"]
    P5 --> P6["6. Wrap-up & Ops (40–45 min)"]
```

## Phase 1: Problem Clarification & Scope (0–5 min)

Never jump straight to drawing boxes. Spend the first 4–5 minutes narrowing the problem to a concrete MVP.

- **Functional requirements**: Pick the top 2–3 core user flows and explicitly confirm what is *out of scope*.
- **Non-functional requirements**: Ask about scale (DAU/QPS), read/write ratio, latency targets, consistency vs. availability preferences, and data retention.
- **Signpost your plan**: Briefly tell the interviewer how you'll structure the remaining 40 minutes.

## Phase 2: Back-of-the-Envelope Estimation (5–10 min)

Estimate only the numbers that actually change your architecture:

- **Traffic**: Average QPS and peak QPS (typically 2x–5x average).
- **Read/Write ratio**: Tells you immediately whether to optimize for read caching or write ingestion.
- **Storage & Bandwidth**: Tells you whether data fits on one machine or needs sharding, object storage, or a CDN.

> [!TIP]
> Always connect a number back to a design decision—for example: *"At 100K read QPS vs. 1K write QPS, this is heavily read-dominated, so a cache layer in front of the database will do most of the heavy lifting."*

## Phase 3: API & Data Model (10–15 min)

Keep interfaces clean and pragmatic:

- Define 2–4 core endpoints (REST, gRPC, or WebSocket) with clear inputs, outputs, and status codes.
- Choose the storage paradigm (Relational vs. Key-Value vs. Document vs. Wide-Column vs. Object Store) and justify *why* based on access patterns.
- Sketch the primary entities, keys, and indexes.

## Phase 4: High-Level Architecture (15–25 min)

Build an **end-to-end working v1** before optimizing prematurely:

- Walk through the **write path** step by step.
- Walk through the **read path** step by step.
- Pause and check in: *"Does this baseline flow make sense before we scale it up and dive into bottlenecks?"*

## Phase 5: Deep Dives & Trade-offs (25–40 min)

This is where Senior and Staff signals are made. Expect 2–3 targeted follow-ups on:

- **Scaling bottlenecks** (sharding keys, hot partitions, fan-out amplification)
- **Correctness & consistency** (idempotency, race conditions, replication lag, caching anomalies)
- **Failure modes** (single points of failure, retry storms, regional outages)

Always present **at least two viable options**, weigh their trade-offs, and make a clear recommendation.

## Phase 6: Wrap-up & Production Readiness (40–45 min)

Close like an engineer who owns systems in production:

- Highlight the top 3–4 metrics and alerts you would put on a dashboard (latency percentiles, error rates, cache hit ratio, queue lag).
- Call out graceful degradation and future evolutions if you had more time.
