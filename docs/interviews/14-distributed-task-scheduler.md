# 14. Design a Distributed Task Scheduler

> **Prompt:** *"Design a distributed delayed task & cron job scheduler (like AWS EventBridge Scheduler, Temporal, or Airflow's scheduling core) capable of executing millions of one-off delayed tasks and recurring jobs reliably at scale."*

<PracticeBar
  difficulty="Hard"
  level="Senior / Staff (L5–L6)"
  duration="45 min"
  :topics="[
    'Time-Bucketed Scheduling & Polling',
    'Leases, Heartbeats & Fencing Tokens',
    'At-Least-Once Execution & Idempotency',
    'Worker Failover & Zombie Protection',
    'Multi-Tenant Fairness & Backpressure',
    'Cron Expansion & Retry / DLQ'
  ]"
/>

---

## Phase 1: Clarify Requirements & Scope (0–5 min)

<Dialogue speaker="interviewer" time="00:00">

Welcome! Today let's design a **Distributed Task Scheduler**—an internal infrastructure platform that lets engineering teams schedule both one-off delayed tasks (e.g., *"cancel unpaid order in 15 minutes"*) and recurring cron jobs (e.g., *"generate billing report every Monday at 00:00 UTC"*). Where would you like to begin?

</Dialogue>

<Dialogue speaker="candidate" time="00:30">

Awesome infrastructure problem! Let me clarify requirements first so we focus on the most impactful constraints.

On **functional requirements**:
1. **Schedule one-off delayed tasks** (`run_at` anywhere from 5 seconds to 1 year in the future) and **recurring cron jobs** (with timezone awareness).
2. **Cancel or update** a scheduled task before it executes.
3. **Configurable retry policies** (max retries, exponential backoff) and **execution history / status tracking** (`SCHEDULED`, `RUNNING`, `SUCCEEDED`, `FAILED`, `DEAD_LETTERED`).
4. How do tasks actually execute—do we invoke a **caller-provided HTTP/gRPC webhook** or push to a **worker pool** executing registered handlers?
5. Should we treat complex multi-step DAG workflows (like Airflow/Temporal parent-child dependencies) as out of scope and focus on **single-task reliable scheduling & execution**?

</Dialogue>

<Dialogue speaker="interviewer" time="01:55">

Yes—skip complex multi-step DAGs. Support **one-off delayed tasks**, **recurring cron schedules**, **cancellation**, and **retries**—executing via a stateless **Worker Pool** (which can invoke internal gRPC/HTTP callbacks).

</Dialogue>

<Dialogue speaker="candidate" time="02:30">

Got it. On the **non-functional side**:
- Scale: How many scheduled jobs stored at once, and how many task executions per second (especially at top-of-the-hour cron spikes like `00:00:00`!)?
- Precision / Latency: Does a task scheduled for `12:00:00` need **sub-second precision**, or is **within 1–2 seconds** acceptable?
- Delivery Semantics: I assume **at-least-once execution** (never silently drop a scheduled task!) paired with strong protections against **concurrent duplicate execution**?

</Dialogue>

<Dialogue speaker="interviewer" time="03:20">

Assume **100 million pending scheduled tasks** stored in the system, **10,000 tasks/sec** steady execution, spiking to **100,000 tasks/sec** at midnight/top-of-the-hour cron boundaries! Target **within 1–3 seconds** of scheduled time, **at-least-once delivery** with zero lost tasks, and strong **multi-tenant isolation** so one noisy team can't starve everyone else.

</Dialogue>

<Dialogue speaker="candidate" time="04:00">

That **100K/sec top-of-the-hour cron spike** is a classic real-world scheduler trap! Here is my plan:
1. Quick **storage & polling throughput math**.
2. **Task API & Time-Partitioned Data Model**.
3. **High-level scheduler architecture (`Whiteboard v1`)**.
4. **Deep dives** into:
   - **Scalable time-based dispatching** (solving DB polling bottlenecks & 100K/sec midnight spikes),
   - **Worker crashes, Leases, Heartbeats & Fencing Tokens** (preventing zombie double-execution!),
   - **Recurring cron safety & multi-tenant fairness**.
5. **Production ops & wrap-up**.

</Dialogue>

<CoachNote title="Spotting the 'Midnight Cron Spike' early">

Almost every team writes `0 0 * * *` (midnight UTC) or `0 * * * *` (top of every hour). Even if average throughput is 10K tasks/sec, minute `:00` easily spikes 10x–20x! Surfacing this in Phase 1 immediately motivates **time-bucket partitioning + queue buffering + multi-tenant pacing**.

</CoachNote>

---

## Phase 2: Back-of-the-Envelope Estimation (5–10 min)

<Dialogue speaker="candidate" time="05:00">

Let's size our storage and dispatch throughput:

- **Pending Tasks Storage**:
  - `100M pending tasks × 1 KB` (payload, schedule metadata, retry config) = **100 GB** of active pending tasks—very manageable across a sharded database!
- **Execution Throughput**:
  - Average: **10,000 tasks/sec** (`~1B executions/day`).
  - Peak (top-of-the-hour cron spike): **100,000 tasks/sec**!
- **Why a Single PostgreSQL `SELECT ... WHERE next_run_at <= NOW()` Fails**:
  - Polling a single 100M-row table every second at 100K tasks/sec creates brutal index contention, lock waiting, and vacuum bloat (every task transitions `SCHEDULED -> RUNNING -> SUCCEEDED`!).
  - Furthermore, if you put a single Scheduler Master in charge of scanning 100M rows, it becomes both a **throughput bottleneck and a single point of failure**.

Key architectural conclusions:
1. **Partition scheduled tasks by `(time_bucket, shard_id)`** so dispatchers only scan the **tiny slice of tasks due in the next 60 seconds**—never the 99.9M tasks due next week!
2. **Decouple "Time Triggering" (Scheduler) from "Task Execution" (Workers)** via a durable **Execution Queue (Kafka / SQS)** so slow downstream callbacks never stall the clock!

</Dialogue>

<Dialogue speaker="interviewer" time="08:30">

Separating time-triggering from task execution via a queue—and partitioning by time bucket so we never scan next month's tasks—is spot on. Let's look at the API and schema.

</Dialogue>

---

## Phase 3: API & Data Model (10–15 min)

<Dialogue speaker="candidate" time="09:15">

### Core API
```http
POST /api/v1/tasks
Idempotency-Key: order_8812_auto_cancel
Content-Type: application/json

{
  "tenant_id": "checkout_team",
  "task_type": "ONE_OFF",            // ONE_OFF | CRON
  "run_at": "2026-12-01T10:15:00Z",  // or "cron_expr": "0 0 * * *"
  "target_url": "grpc://orders-svc/CancelUnpaid",
  "payload": { "order_id": "8812" },
  "max_retries": 5,
  "timeout_sec": 30
}
```
Plus `DELETE /api/v1/tasks/{task_id}` for cancellation and `GET /api/v1/tasks/{task_id}` for status inspection.

### Data Model: Separating Schedule Definitions from Execution Instances
A key modeling mistake is cramming recurring cron definitions and individual run states into one row. Separating **Schedules** from **Task Executions** keeps retries, audit history, and cancellation crystal clean:

```sql
-- 1. Task Definitions (Source of truth for cron rules & payloads)
Table: task_definitions
--------------------------------------------------------------------
task_id           BIGINT        PRIMARY KEY
tenant_id         VARCHAR(64)   NOT NULL
idempotency_key   VARCHAR(128)  UNIQUE
cron_expr         VARCHAR(64)   NULL   -- NULL for one-off tasks
timezone          VARCHAR(64)   DEFAULT 'UTC'
target_url        VARCHAR(512)  NOT NULL
payload           JSONB
status            ENUM('ACTIVE', 'PAUSED', 'CANCELLED')
next_run_at       TIMESTAMP     NULL

-- 2. Time-Bucketed Execution Schedule (Cassandra / DynamoDB / Sharded PG)
-- Partition Key: (time_bucket_min, sub_shard_id)  e.g. ('2026-12-01T10:15', shard 0..63)
-- Clustering Key: (run_at_ms, execution_id)
Table: scheduled_executions
--------------------------------------------------------------------
time_bucket_min   INT           -- epoch_minute (e.g., floor(run_at / 60))
sub_shard_id      SMALLINT      -- hash(task_id) % 64 (avoids hot midnight partition!)
run_at_ms         BIGINT
execution_id      BIGINT
task_id           BIGINT
tenant_id         VARCHAR(64)
status            ENUM('PENDING', 'LEASED', 'SUCCEEDED', 'FAILED', 'CANCELLED')
lease_owner       VARCHAR(64)   NULL
lease_expires_at  TIMESTAMP     NULL
fencing_token     BIGINT        DEFAULT 0   -- monotonic epoch on every lease!
attempt           INT           DEFAULT 0
PRIMARY KEY ((time_bucket_min, sub_shard_id), run_at_ms, execution_id)
```

Look closely at **`(time_bucket_min, sub_shard_id)`**:
- Partitioning by `time_bucket_min` means at `10:15`, dispatchers ONLY read the `10:15` partitions—ignoring 99.99% of the 100M future tasks!
- Adding **`sub_shard_id = hash(task_id) % 64`** spreads a 100K-task midnight spike (`00:00`) cleanly across **64 independent DB partitions and 64 parallel Scheduler workers**—eliminating single-partition midnight hotspots!

</Dialogue>

<Dialogue speaker="interviewer" time="13:45">

Splitting `(time_bucket_min, sub_shard_id)` specifically to kill the midnight single-partition hotspot is awesome. Sketch out the v1 architecture.

</Dialogue>

---

## Phase 4: High-Level Architecture (15–25 min)

<Dialogue speaker="candidate" time="14:30">

Let me draw **Whiteboard v1** showing how tasks are ingested, picked up by partitioned Schedulers, dispatched through an Execution Queue, and run by stateless Workers.

</Dialogue>

<Whiteboard
  version="Whiteboard v1"
  title="Baseline Distributed Task Scheduler Architecture"
  caption="API writes into time-bucketed shards; distributed Schedulers claim due buckets, enqueue runnable executions to Kafka, and Workers execute callbacks with leases."
>

```mermaid
flowchart TB
    Clients["Product Services"] -->|"POST /tasks"| API["Scheduler API Service"]
    API -->|"Write time-bucketed execution"| TaskDB[("Sharded Schedule DB ((time_bucket, sub_shard))")]

    Coord[("Shard Coordinator (etcd / ZooKeeper)")] -.->|"Assign sub_shards 0..63"| Sched["Partitioned Scheduler Fleet"]
    Sched -->|"1. Scan current minute bucket"| TaskDB
    Sched -->|"2. Enqueue due tasks"| ExecQ[["Execution Queue (Kafka / SQS)"]]

    ExecQ --> Workers["Stateless Executor Worker Pool"]
    Workers -->|"3. Claim Lease + Execute"| Targets["Target Internal Services (gRPC / HTTP)"]
    Workers -->|"4. Mark SUCCEEDED / Schedule Retry"| TaskDB
```

</Whiteboard>

<Dialogue speaker="candidate" time="17:30">

Walking through the happy path:
1. Checkout service calls `POST /api/v1/tasks` to cancel Order #8812 in 15 minutes (`10:15:00`). API persists the `task_definition` and inserts a `PENDING` row into `scheduled_executions` under bucket `(10:15, sub_shard = 17)`.
2. A coordinator (`etcd`) assigns the 64 `sub_shard_id`s across our **Scheduler Fleet** (say 16 Scheduler nodes owning 4 sub-shards each—if one Scheduler crashes, `etcd` automatically reassigns its 4 sub-shards within seconds!).
3. Every second, Scheduler #5 queries its owned sub-shards for `time_bucket_min <= current_minute AND run_at_ms <= now + 1s`, transitions due rows to `QUEUED`, and pushes them into the **Execution Queue (Kafka)**.
4. **Executor Workers** pull ready tasks, call `grpc://orders-svc/CancelUnpaid`, and mark the execution `SUCCEEDED` in `TaskDB`!

Does v1 look solid before we stress-test **worker crashes & zombie double-execution**, **midnight 100K/sec spikes & cron expansion**, and **multi-tenant fairness**?

</Dialogue>

<Dialogue speaker="interviewer" time="20:15">

Clean separation of concerns. Now let's attack the three hardest distributed systems failure modes in schedulers:
1. **Worker Crashes & Zombie Workers**: Worker A picks up a task, freezes in a 45-second GC pause, the Scheduler thinks Worker A died and assigns the task to Worker B—and then **Worker A wakes up** and executes the task *concurrently* with Worker B! How do you stop zombie workers?
2. **Recurring Cron Jobs**: Suppose a cron job runs every minute (`* * * * *`). When do you materialize future executions—and what if the `10:00` run takes 90 seconds and overlaps `10:01`?
3. **Noisy Neighbor / Multi-Tenant Fairness**: Team A dumps 2 million broken tasks that time out after 30 seconds each—how do you prevent Team A from starving Team B's critical billing tasks?

</Dialogue>

---

## Phase 5: Deep Dives & Bottlenecks (25–40 min)

### Deep Dive 1: Leases, Heartbeats & Fencing Tokens (Killing Zombie Workers)

<Dialogue speaker="candidate" time="21:15">

The **zombie worker / GC pause** problem is one of the classic bugs in distributed systems (famously analyzed by Martin Kleppmann)! Let's solve it cleanly in three layers:

**1. Visibility Timeout / Execution Lease + Heartbeats**
- When Worker A claims an execution, it atomically acquires a **Lease** in `TaskDB`:
  ```sql
  UPDATE scheduled_executions
  SET status = 'LEASED',
      lease_owner = 'worker-A',
      lease_expires_at = NOW() + INTERVAL '30 seconds',
      fencing_token = fencing_token + 1
  WHERE execution_id = $1
    AND (status = 'PENDING' OR (status = 'LEASED' AND lease_expires_at < NOW()))
  RETURNING fencing_token;
  ```
- Suppose Worker A gets `fencing_token = 1`. For long-running tasks (>15s), Worker A sends a lightweight **heartbeat** every 10 seconds to extend `lease_expires_at += 30s` (only if `fencing_token == 1`).
- If Worker A crashes (or pauses for 45 seconds), its lease expires at `t = 30s`. A **Lease Reaper** sees `lease_expires_at < NOW()`, re-enqueues the execution, and Worker B claims it with **`fencing_token = 2`**!

**2. Fencing Tokens Against Zombie Writes**
- At `t = 45s`, Zombie Worker A wakes up from its GC pause and tries to:
  - Mark the execution `SUCCEEDED` in `TaskDB` → **Rejected!** Because our update checks `WHERE execution_id = $1 AND fencing_token = 1`, and the DB already holds `fencing_token = 2`!
  - Call the downstream target service (`CancelUnpaid`) → We pass **`(execution_id, fencing_token)`** in the request headers! Downstream stateful services check `incoming_token >= last_seen_token` (or deduplicate by `execution_id` as an **Idempotency-Key**) and **reject stale zombie token `1`** once token `2` has arrived!

This guarantees **at-least-once recovery** on crashes while neutralizing zombie split-brain writes!

</Dialogue>

<Whiteboard
  version="Whiteboard v2"
  title="Lease + Heartbeat + Monotonic Fencing Token Protection"
  caption="Every lease takeover increments a monotonic fencing_token, allowing both TaskDB and downstream services to reject stale zombie workers."
>

```mermaid
sequenceDiagram
    participant DB as TaskDB (Execution Store)
    participant WA as Worker A (Freezes in GC)
    participant WB as Worker B (Takeover)
    participant Target as Downstream Service

    WA->>DB: Claim lease -> Granted (fencing_token = 1, TTL 30s)
    Note over WA: Worker A pauses for 45s (Lease expires at 30s)
    WB->>DB: Claim expired lease -> Granted (fencing_token = 2)
    WB->>Target: Execute(exec_id=99, fencing_token=2)
    Target-->>WB: 200 OK (Records max_token = 2)
    WB->>DB: Mark SUCCEEDED (WHERE fencing_token = 2) -> OK
    Note over WA: Zombie Worker A wakes up at 45s!
    WA->>Target: Execute(exec_id=99, fencing_token=1)
    Target-->>WA: 409 Rejected (token 1 < 2!)
    WA->>DB: Mark SUCCEEDED (WHERE fencing_token = 1) -> 0 rows!
```

</Whiteboard>

<CoachNote title="Why Fencing Tokens elevate this from Senior to Staff">

Most candidates stop at *"use a 30s lease/heartbeat."* A Staff-level engineer explicitly traces what happens when a **paused (not dead) worker wakes up after the lease expires** and introduces a **monotonic `fencing_token`** passed all the way to storage/downstream services!

</CoachNote>

### Deep Dive 2: Safe Cron Materialization & Pre-Fetching Time Wheels

<Dialogue speaker="interviewer" time="27:15">

That sequence diagram for fencing tokens is textbook perfection. Now talk through **recurring cron jobs** and that **100K/sec midnight spike**!

</Dialogue>

<Dialogue speaker="candidate" time="28:00">

**1. Lazy Horizon Materialization for Cron Jobs (Never Generate Infinite Rows!)**
- Obviously we don't pre-populate 10 years of rows for `* * * * *`!
- Instead, we materialize **only the next occurrence** (or a rolling **1-hour lookahead window**):
  - When a cron execution for `10:00` is triggered (or finishes), the Scheduler atomically computes `next_run_at = cron.next(10:00, timezone)` → `10:01`, and inserts the next `scheduled_executions` row with deterministic key `execution_id = hash(task_id + "2026-12-01T10:01")` so duplicate scheduler ticks can **never create two `10:01` executions**!
- **Handling Overlapping Cron Runs** (`10:00` takes 90 seconds and overlaps `10:01`):
  - Expose an explicit per-job **`overlap_policy`** (just like Kubernetes CronJobs & Temporal):
    - `ALLOW`: Run `10:01` concurrently.
    - `SKIP` *(safest default)*: Check if an execution for `task_id` is still `LEASED`; if so, skip `10:01` and log `SKIPPED_OVERLAP`.
    - `CANCEL_PREVIOUS`: Signal cancellation to `10:00` and start `10:01`.
- **Daylight Saving Time (DST) Pitfall**: Always evaluate cron schedules in the user's IANA timezone (e.g., `America/New_York`) and convert immediately to UTC epoch timestamps!

**2. Sub-Second Precision & Midnight 100K/sec Spikes (Lookahead Time Wheel)**
- Rather than slamming `TaskDB` every 100 ms, each Scheduler shard **pre-fetches the next 60 seconds** of due tasks in a single batch range query once every 10–30 seconds and loads them into a local in-memory **Hierarchical Timing Wheel** (or Min-Heap).
- At `00:00:00`, the 64 Scheduler shards flush their pre-fetched midnight tasks smoothly into Kafka (with optional **configurable cron jitter**—e.g., `jitter_sec: 30` for non-strict hourly reports—flattening 100K/sec cliffs into a smooth 3K/sec plateau!).

</Dialogue>

### Deep Dive 3: Multi-Tenant Isolation, Retries & Backpressure

<Dialogue speaker="interviewer" time="33:30">

Now tackle my third failure scenario: **Team A schedules 2 million slow/broken tasks** that hang for 30 seconds each. How do we stop Team A from starving Team B's critical billing tasks?

</Dialogue>

<Dialogue speaker="candidate" time="34:15">

If all tenants share one FIFO worker queue and one global worker thread pool, Team A's 2M slow tasks will fill every worker slot and completely starve Team B (**noisy-neighbor head-of-line blocking**)!

We defend against this with **three isolation layers**:

1. **Priority Lanes + Virtual Per-Tenant Queues (Fair Scheduling)**:
   - Separate `HIGH` priority (critical order/billing tasks) from `STANDARD` / `BULK` topics.
   - Inside workers, enforce **Per-Tenant Concurrency Limits (Bulkhead Semaphores)**—for example, no single `tenant_id` can occupy more than **20% of the worker pool** (or their contracted concurrency quota, tracked in Redis / worker pool)!
   - Even better: route heavy/noisy tenants dynamically to **isolated spillover queues** (Weighted Fair Queuing / Shuffle Sharding) so Team A only queues behind *itself*, never behind Team B!
2. **Adaptive Circuit Breakers per Target URL**:
   - If `grpc://team-a-svc/Broken` starts timing out on >50% of calls, our Worker Pool trips a **per-target Circuit Breaker**! Instead of tying up worker threads waiting 30 seconds per timeout, tasks for Team A fast-fail back to a **Retry Delay Bucket** with **Exponential Backoff + Jitter** (`10s → 30s → 2m → 10m`).
3. **Dead-Letter Queue (DLQ) & Cancellation Check**:
   - Once `attempt > max_retries`, mark the execution `DEAD_LETTERED`, move to a per-tenant DLQ, and fire a tenant alert.
   - Before executing any queued task, workers do a fast cached check on `task_definitions.status` so if a user called `DELETE /tasks/{id}` *after* the task was already pre-fetched into Kafka, it is cleanly skipped!

</Dialogue>

<Whiteboard
  version="Whiteboard v3"
  title="Production Task Scheduler with Timing Wheel, Multi-Tenant Isolation & DLQ"
  caption="64 sub-sharded Schedulers pre-fetch into Timing Wheels; Priority + Per-Tenant Fair Queues, Circuit Breakers, and Lease Reapers guarantee resilience."
>

```mermaid
flowchart TB
    API["Scheduler API (Idempotent)"] --> TaskDB[("Time-Bucketed DB ((minute, sub_shard 0..63))")]
    Etcd[("etcd Shard Ownership")] -.-> Sched["Partitioned Schedulers (60s Pre-Fetch Timing Wheel)"]
    Sched <--> TaskDB

    Sched --> QHigh[["Kafka: tasks.high"]]
    Sched --> QNorm[["Kafka: tasks.standard (Fair / Spillover)"]]

    QHigh --> Workers["Executor Workers (Per-Tenant Semaphore + Target Circuit Breaker)"]
    QNorm --> Workers
    Workers -->|"Execute (exec_id + fencing_token)"| Targets["Downstream Services"]

    Workers -->|"Transient Fail"| Retry["Reschedule Future Bucket (Exp Backoff + Jitter)"]
    Retry --> TaskDB
    Workers -->|"Max Retries Exceeded"| DLQ[["Per-Tenant DLQ + Alerts"]]

    Reaper["Lease Expiration Reaper"] -.->|"Reclaim expired LEASED rows"| TaskDB
```

</Whiteboard>

<CoachNote title="Why 'Rescheduling Retries Back Into a Future Time Bucket' is so clean">

Because we *already built* a scalable delayed task scheduler, retries with exponential backoff (`now + 2^attempt * 10s + jitter`) don't need a separate retry-queue infrastructure—they simply insert back into the **exact same `scheduled_executions` future time bucket**!

</CoachNote>

---

## Phase 6: Wrap-up & Production Readiness (40–45 min)

<Dialogue speaker="interviewer" time="40:15">

We have a few minutes left. What key SLIs, clock-skew issues, and disaster recovery checks would you put in place before onboarding mission-critical billing teams?

</Dialogue>

<Dialogue speaker="candidate" time="40:45">

Four critical operational pillars:

1. **Top Production SLIs & Alerts**:
   - **Schedule Delay / Drift (`actual_start_time - run_at`)**: Alert if `p99 > 3 seconds` (signals Scheduler starvation or midnight spike saturation).
   - **Lease Expiration / Takeover Rate**: A spike in expired leases signals worker OOMs, GC pauses, or broken heartbeats.
   - **Per-Tenant Concurrency Throttling & Circuit-Breaker Trips**: Immediately exposes noisy neighbors before they impact platform SLOs.
   - **DLQ Depth & Oldest Unprocessed Time Bucket** (ensuring no time bucket was ever skipped during a Scheduler rebalance!).
2. **Handling Clock Skew & Catch-Up After Outage**:
   - Sync all Scheduler hosts via NTP/Chrony (`<10 ms` drift) and never rely on exact equality (`time_bucket == now`)—always track a per-shard **`high_watermark_minute`** checkpoint and scan `high_watermark..now`! That way, even if the whole cluster went offline for 10 minutes, on restart it catches up every missed minute cleanly!
3. **Canarying & Replay Tooling**:
   - Give tenants a self-serve **DLQ Bulk Replay API** (rate-limited!) so once Team A fixes their broken microservice, they can safely redrive their failed tasks without overwhelming production.

</Dialogue>

<Dialogue speaker="interviewer" time="43:40">

Tracking `high_watermark_minute` so missed buckets are never skipped after an outage—and reusing our own time-bucket store for exponential backoff retries—is super clean engineering. Great interview!

</Dialogue>

---

## Summary

### 1. Final Architecture Overview

A scalable distributed task scheduler separates **time-indexed storage**, **partitioned triggering**, and **tenant-isolated execution**:

- **Time-Bucketed Storage**: Tasks persist in `scheduled_executions` partitioned by **`(time_bucket_min, sub_shard_id 0..63)`**, eliminating full-table scans and spreading 100K/sec midnight cron spikes across 64 independent shards.
- **Partitioned Scheduling**: `etcd` assigns sub-shards across a **Scheduler Fleet**; each Scheduler tracks a durable `high_watermark_minute`, pre-fetches the next 60s into an in-memory **Timing Wheel**, and enqueues due runs to Kafka.
- **Crash-Safe Execution**: Stateless **Executor Workers** acquire **30s leases with heartbeats** and a **monotonic `fencing_token`**, neutralizing zombie GC-paused workers at both `TaskDB` and downstream idempotent services.
- **Fairness & Retries**: Priority lanes, **per-tenant concurrency semaphores**, and **per-target circuit breakers** isolate noisy neighbors; transient failures reschedule into future time buckets with exponential backoff + jitter before landing in a per-tenant DLQ.

### 2. Key Trade-offs Matrix

| Decision | Options Considered | Chosen Approach | Why |
| :--- | :--- | :--- | :--- |
| **Time Indexing** | Single `WHERE run_at <= NOW()` SQL index vs. `(time_bucket_min, sub_shard_id)` | **Composite `(time_bucket_min, sub_shard_id)`** | Bounds scans strictly to the current minute while spreading midnight spikes across 64 parallel shards. |
| **Trigger Precision** | Tight 100ms DB polling vs. 60s Batch Pre-Fetch + In-Memory Timing Wheel | **60s Pre-Fetch + Local Timing Wheel** | Achieves ~1s trigger precision while slashing database polling load by >100x. |
| **Zombie Worker Defense** | Lease TTL only vs. Lease + Heartbeat + Monotonic Fencing Token | **Lease + Heartbeat + Fencing Token** | Guarantees stalled/GC-paused workers cannot corrupt state or double-apply mutations after lease takeover. |
| **Cron Materialization** | Pre-generate years of rows vs. Next-Occurrence Deterministic Materialization | **Lazy Next-Occurrence (`hash(task_id + run_ts)`)** | Avoids table bloat, prevents duplicate cron firing on scheduler retries, and supports `SKIP/ALLOW` overlap policies. |
| **Noisy Neighbor Defense** | Single shared worker pool vs. Priority Queues + Per-Tenant Bulkheads + Circuit Breakers | **Priority + Per-Tenant Semaphores + Target Circuit Breakers** | Stops one team's 2M timing-out tasks from starving critical billing jobs. |

### 3. Reusable Design Patterns

1. **Composite Time-Bucket + Sub-Shard Partitioning**: The standard blueprint for any time-ordered workload facing massive top-of-the-hour or midnight spikes.
2. **Lease + Heartbeat + Monotonic Fencing Token**: Universal defense against split-brain and zombie workers in distributed locks, job runners, and leader election.
3. **Durable High-Watermark Catch-Up**: Scanning `high_watermark..now` instead of `== now` ensures zero silently skipped buckets after crashes or rebalances.
4. **Self-Referential Backoff Scheduling**: Reusing the scheduler's own future time buckets to implement retry delays cleanly without extra delay-queue tooling.

### 4. Common Pitfalls & Interview Red Flags

- **Polling `SELECT * FROM tasks WHERE run_at <= NOW()` on a single 100M-row table**: Collapses under lock contention and midnight spikes.
- **Scanning only `time_bucket == current_minute`**: Silently loses every task scheduled during a 2-minute scheduler outage or deployment!
- **Ignoring zombie GC-paused workers**: Assuming a 30s lease timeout automatically kills the previous worker's in-flight RPC.
- **No isolation between tenants**: Letting one buggy service's 30-second timeouts occupy 100% of worker threads.
- **Forgetting DST & timezone handling on cron jobs**: Running `"0 9 * * *"` in naive UTC breaks every spring/fall daylight saving transition.

### 5. Useful English Phrases from This Interview

- *"Because teams disproportionately schedule cron jobs at `00:00:00`, partitioning by `(time_bucket_min, sub_shard_id)` prevents a midnight single-partition hotspot."*
- *"Decoupling time triggering from task execution via a queue ensures slow downstream webhooks never stall the scheduler clock."*
- *"Every lease takeover increments a monotonic `fencing_token` passed to both our database and downstream services, neutralizing zombie workers waking up from long GC pauses."*
- *"Instead of querying `time_bucket == now`, each shard tracks a durable `high_watermark_minute` so it cleanly catches up any missed minutes after a restart."*
- *"Per-tenant concurrency semaphores paired with per-target circuit breakers stop one noisy team's timing-out jobs from starving critical billing tasks."*
