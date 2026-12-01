# 11. Design a Ticket Booking System (Ticketmaster)

> **Prompt:** *"Design an online event ticket booking system like Ticketmaster that lets users browse events, select specific seats on a venue map, temporarily hold seats during checkout, and purchase tickets with zero overselling—even during mega-concert flash drops."*

<PracticeBar
  difficulty="Hard"
  level="Senior / Staff (L5–L6)"
  duration="45 min"
  :topics="[
    'Zero-Overselling & ACID Concurrency',
    'Two-Phase Seat Hold (TTL Reservation)',
    'Pessimistic vs. Optimistic vs. Redis Locks',
    'Virtual Waiting Room (Flash-Sale Queuing)',
    'Seat Map Caching & Read/Write Separation',
    'Payment Webhook & Expiration Races'
  ]"
/>

---

## Phase 1: Clarify Requirements & Scope (0–5 min)

<Dialogue speaker="interviewer" time="00:00">

Thanks for joining! Today let's design a high-concurrency ticket booking platform like Ticketmaster. Where would you like to begin?

</Dialogue>

<Dialogue speaker="candidate" time="00:30">

Awesome problem—this is the quintessential **strong consistency under extreme flash-sale contention** design. Let me clarify scope first.

On **functional requirements**:
1. Users can **search/browse events** and view an interactive **venue seat map** showing available vs. taken seats.
2. Users can select specific seats (e.g., 2 adjacent seats), **temporarily hold them for 10 minutes** while entering payment details, and complete purchase via an external Payment Service Provider (Stripe/Adyen).
3. If the user abandons checkout or payment fails, the held seats must **automatically release** back into inventory.
4. Should we treat ticket resale/secondary market and dynamic pricing algorithms as out of scope, and focus tightly on **browsing, seat locking, checkout, and surviving Taylor-Swift-scale ticket drops**?

</Dialogue>

<Dialogue speaker="interviewer" time="01:55">

Yes—skip resale and dynamic pricing. Nail **browsing**, **10-minute seat holds**, **strict zero-overselling**, and **surviving a 1-million-user flash drop for a 50,000-seat stadium concert**.

</Dialogue>

<Dialogue speaker="candidate" time="02:35">

That 1M-user flash drop for 50K seats is a fantastic constraint! On the **non-functional side**:
- **Consistency**: **Strict strong consistency** on seat booking—double-booking a seat is unacceptable (CP for inventory mutations).
- **Read vs. Write**: Slight staleness (1–2 seconds) on the visual seat map is acceptable *as long as* attempting to click a just-taken seat fails cleanly at reservation time.
- **Fairness & Stability**: During a flash drop, the site must stay responsive and fair instead of collapsing under a database lock storm.

</Dialogue>

<Dialogue speaker="interviewer" time="03:25">

Exactly right—1–2s staleness on the seat map is fine, zero double-booking is mandatory, and surviving flash drops gracefully is critical. Let's hear your plan.

</Dialogue>

<Dialogue speaker="candidate" time="03:55">

Here is my roadmap:
1. Quick **scale & flash-drop contention math**.
2. **Core API & relational ACID data model**.
3. **High-level baseline architecture (`Whiteboard v1`)**.
4. **Deep dives** into:
   - **Zero-overselling seat reservation** (Pessimistic vs. Optimistic vs. Redis Holds + TTL expiration),
   - **Surviving 1M-user flash drops** (**Virtual Waiting Room**),
   - **Tricky race conditions** (payment succeeds 1 second *after* a 10-minute hold expires!).
5. **Production ops & wrap-up**.

</Dialogue>

<CoachNote title="Separating Browse Consistency from Booking Consistency">

A classic Senior move in Phase 1: explicitly relaxing consistency on **seat-map reads** (1–2s cached) while demanding **strict ACID consistency on seat holds/bookings**. That single insight keeps 99% of browsing traffic off the primary database!

</CoachNote>

---

## Phase 2: Back-of-the-Envelope Estimation (5–10 min)

<Dialogue speaker="candidate" time="05:00">

Let's compare **normal steady-state traffic** vs. **flash-sale spike traffic**:

- **Steady State**:
  - Say **10M DAU**, **500K tickets sold/day** → ~6 bookings/sec avg, ~5K browse QPS. Storage is tiny: 100K events/year × 20K avg seats = 2B seat rows × 100 bytes ≈ **200 GB/year**—easily fits in PostgreSQL!
- **Mega-Concert Flash Drop (The Real Bottleneck!)**:
  - **1,000,000 fans** refresh at `10:00:00 AM` fighting for **50,000 seats** in **one single `event_id`**!
  - Even if each user refreshes once every 2 seconds → **500,000 browse QPS** + **100,000+ concurrent "Hold Seat" write attempts/sec** hitting the **exact same event partition**!
  - A single PostgreSQL primary handles ~2,000–5,000 contentious transactional writes/sec—throwing 100K concurrent lock attempts at it causes immediate **lock-wait queue collapse and connection-pool exhaustion**!

Two big architectural takeaways:
1. **Storage volume isn't the problem (200 GB/year)—hot-event write contention is!** So **PostgreSQL (ACID)** is ideal for booking truth, *provided* we shield it during flash drops.
2. **We must control admission at the edge** (Virtual Waiting Room) AND **serve static/semi-static seat maps from CDN + Redis**.

</Dialogue>

<Dialogue speaker="interviewer" time="08:30">

Spotting that total storage is tiny (~200 GB/yr) while single-event contention is the monster bottleneck immediately explains why PostgreSQL + admission control beats throwing NoSQL at the problem. Let's look at the schema and API.

</Dialogue>

---

## Phase 3: API & Data Model (10–15 min)

<Dialogue speaker="candidate" time="09:15">

### Core APIs
1. **Browse Event & Seat Map**:
   `GET /api/v1/events/{event_id}/seats` → returns venue layout (static CDN JSON) + live seat availability bitmap/list (cached 1–2s in Redis).
2. **Hold Seats (Phase 1 of Booking)**:
   `POST /api/v1/bookings/hold` (with `Idempotency-Key`)
   Body: `{ "event_id": 42, "seat_ids": [101, 102], "user_id": 991 }`
   Response (`201 Created`): `{ "booking_id": "bk_771", "status": "HELD", "expires_at": "2026-12-01T10:10:00Z" }`, or `409 Conflict` if any requested seat is unavailable.
3. **Confirm Booking / Checkout (Phase 2)**:
   `POST /api/v1/bookings/{booking_id}/confirm` (with payment token + `Idempotency-Key`) → charges PSP and transitions `HELD -> CONFIRMED`.

### Relational Data Model (PostgreSQL — Sharded by `event_id`)
Why shard by `event_id`? Because every seat-hold transaction touches multiple seats inside **one event** (`seat_ids = [101, 102]`)—keeping all seats of an event on the same shard gives us **single-shard ACID multi-seat atomicity** (never booking Seat 101 while failing Seat 102!).

```sql
-- Seat inventory per event (partitioned/sharded by event_id)
Table: event_seats
--------------------------------------------------------------------
event_id          BIGINT        NOT NULL
seat_id           INT           NOT NULL
section           VARCHAR(32)
price_cents       INT           NOT NULL
status            ENUM('AVAILABLE', 'HELD', 'BOOKED') NOT NULL
booking_id        BIGINT        NULL
hold_expires_at   TIMESTAMP     NULL     -- Logical expiration!
version           INT           DEFAULT 0
PRIMARY KEY (event_id, seat_id)

-- Bookings ledger
Table: bookings
--------------------------------------------------------------------
booking_id        BIGINT        PRIMARY KEY
event_id          BIGINT        NOT NULL
user_id           BIGINT        NOT NULL
status            ENUM('HELD', 'CONFIRMED', 'EXPIRED', 'CANCELLED')
idempotency_key   VARCHAR(128)  UNIQUE
payment_intent_id VARCHAR(128)  NULL
total_cents       INT           NOT NULL
expires_at        TIMESTAMP     NOT NULL
created_at        TIMESTAMP     NOT NULL
```

Notice `hold_expires_at` right on `event_seats`! We don't have to wait for a background cron job to mark a seat `AVAILABLE`—a seat is logically claimable whenever `status = 'AVAILABLE' OR (status = 'HELD' AND hold_expires_at < NOW())`!

</Dialogue>

<Dialogue speaker="interviewer" time="13:30">

Storing `hold_expires_at` inline so expired holds become logically available the exact millisecond they expire—without relying on a cron sweep—is super clean! Sketch out the v1 architecture.

</Dialogue>

---

## Phase 4: High-Level Architecture (15–25 min)

<Dialogue speaker="candidate" time="14:15">

Let me draw **Whiteboard v1** showing the baseline browse, hold, and confirm flows.

</Dialogue>

<Whiteboard
  version="Whiteboard v1"
  title="Baseline Ticket Booking Architecture (Two-Phase Hold & Confirm)"
  caption="Read-heavy browsing hits CDN/Redis; booking holds and confirmations execute atomic ACID transactions against PostgreSQL sharded by event_id."
>

```mermaid
flowchart TB
    Client["User Client"] --> GW["API Gateway"]
    Client <-->|"Static venue SVG / JSON"| CDN["CDN"]

    GW -->|"GET /events/{id}/seats"| SearchSvc["Event & Seat Map Service"]
    SearchSvc --> SeatCache[("Redis Seat Map Cache (1-2s TTL)")]
    SeatCache -.->|"Miss"| ReadRep[("PG Read Replicas")]

    GW -->|"POST /hold & /confirm"| BookSvc["Booking Service"]
    BookSvc -->|"ACID Seat Lock & Confirm"| PGPrimary[("PostgreSQL Primary (Sharded by event_id)")]
    BookSvc -->|"Charge Card"| PSP["External Payment Provider (Stripe)"]
    PSP -.->|"Async Webhook"| BookSvc
    BookSvc -->|"Emit booking_confirmed"| Kafka[["Kafka: ticket_events"]]
    Kafka --> TicketGen["Ticket PDF / QR & Email Worker"]
```

</Whiteboard>

<Dialogue speaker="candidate" time="17:30">

Walking through the two-phase booking flow:
1. User browses the venue map served from **CDN** (static layout) overlaid with live availability from **Redis** (`1–2s` TTL).
2. User clicks Seats `101` & `102` → `POST /bookings/hold`. **Booking Service** runs an atomic PostgreSQL transaction locking seats `101` and `102` (always sorted in ascending `seat_id` order to prevent deadlocks!), checks they are `AVAILABLE` (or expired `HELD`), sets `status = 'HELD'`, `hold_expires_at = NOW() + 10 min`, creates the `bookings` row, and invalidates/updates the Redis seat map.
3. User has 10 minutes to pay. On submit, **Booking Service** calls **Stripe** (outside the DB lock—never hold a database row lock while making a 2-second external HTTP call!), and once Stripe confirms payment (synchronously or via webhook), transitions `event_seats` to `BOOKED` and `bookings` to `CONFIRMED`, then emits an event to Kafka to email the QR tickets!

How does v1 look before we stress-test **concurrency locking options**, **1M-user flash drops**, and **hold-expiration vs. payment race conditions**?

</Dialogue>

<Dialogue speaker="interviewer" time="20:15">

Very clean baseline—especially calling out **never holding a DB lock during an external Stripe HTTP call** and **sorting `seat_id`s to avoid deadlocks**. Let's dive into three deep problems:
1. Compare **Pessimistic DB Locks (`SELECT FOR UPDATE`)**, **Optimistic Locking (`version`)**, and **Redis Distributed Locks** for reserving seats—which one wins here?
2. How does your system survive **1 million fans hitting a 50,000-seat Taylor Swift drop at 10:00:00 AM**?
3. What happens if a user clicks "Pay" at minute `9:59`, Stripe charges their credit card at `10:00:02`, **two seconds after their 10-minute hold expired** and someone else grabbed Seat 101?!

</Dialogue>

---

## Phase 5: Deep Dives & Bottlenecks (25–40 min)

### Deep Dive 1: Concurrency Control (Pessimistic vs. Optimistic vs. Redis Locks)

<Dialogue speaker="candidate" time="21:15">

Let's compare all three mechanisms honestly for a high-contention seat drop:

1. **Optimistic Concurrency Control (`UPDATE ... WHERE version = v`)**:
   - *Pros*: No row locks held during reads.
   - *Cons*: Under extreme flash-sale contention (100 users clicking the exact same front-row seat simultaneously), 99 transactions fail and retry—causing wasted DB CPU and retry storms.
2. **Redis Distributed Lock (`SET seat:42:101 user NX EX 600`)**:
   - *Pros*: Ultra-fast sub-millisecond locking, offloads contention from PostgreSQL, automatic Redis TTL expiration!
   - *Cons*: **Redis is not ACID durable**! If a Redis primary crashes before async replication to its replica finishes, a freshly promoted replica doesn't know Seat 101 is locked—allowing **double-booking**!
3. **PostgreSQL Pessimistic Conditional Update (`SELECT ... FOR UPDATE SKIP LOCKED` or Atomic Conditional `UPDATE`)** *(My Primary Source of Truth)*:
   - Execute a single ultra-fast (~1–2 ms) **conditional `UPDATE`** inside PostgreSQL—sorting `seat_ids` ascending:
     ```sql
     UPDATE event_seats
     SET status = 'HELD', booking_id = $1, hold_expires_at = NOW() + INTERVAL '10 minutes'
     WHERE event_id = $2
       AND seat_id = ANY($3)
       AND (status = 'AVAILABLE' OR (status = 'HELD' AND hold_expires_at < NOW()));
     ```
   - Check `rows_affected == len(seat_ids)`: if fewer rows updated, **ROLLBACK** immediately (guaranteeing all-or-nothing multi-seat booking!) and return `409 Conflict`.
   - **Pro tip for "Best Available" (auto-assign) tickets**: Use **`SELECT ... FOR UPDATE SKIP LOCKED LIMIT 2`**! Concurrent transactions skip rows currently locked by another transaction instead of queuing behind each other—giving **10x higher throughput** with zero double-booking!
   - **Optional Hybrid Shield**: Put a lightweight Redis pre-check (`SET NX`) in front *purely as a fast-reject filter* to shed obvious duplicate clicks before hitting PostgreSQL, while **PostgreSQL remains the sole authoritative ACID lock**!

</Dialogue>

<CoachNote title="Why 'Redis as Fast-Reject Filter + PostgreSQL as Source of Truth' is unbeatable">

Never trust Redis alone for financial/inventory invariants (asynchronous replication loses locks on failover!). Using PostgreSQL's atomic conditional `UPDATE` (plus `SKIP LOCKED` for general admission / best-available seats) guarantees **100% mathematical zero-overselling**.

</CoachNote>

### Deep Dive 2: Surviving 1M-User Flash Drops (Virtual Waiting Room)

<Dialogue speaker="interviewer" time="26:45">

That locking analysis is airtight. Now: even with a 2 ms PostgreSQL `UPDATE`, if **1 million fans** all hit `POST /bookings/hold` at `10:00:00 AM`, the API fleet and database will still get crushed. How do you control the flood?

</Dialogue>

<Dialogue speaker="candidate" time="27:30">

You don't let 1 million users into the stadium box office at the exact same second—you put them in a **Virtual Waiting Room (Edge Admission Queue)**, exactly like real Ticketmaster!

Here is how the **Virtual Waiting Room** works end to end:

1. **Edge Queue Entry (Pre-Sale Lobby)**:
   - When a high-demand event (`is_high_demand = true`) goes on sale, the **CDN / Edge Worker** intercepts traffic to `/events/42` and checks for a **signed Admission Token (JWT)** in the user's cookie.
   - Without a valid Admission Token, users are served a lightweight static Waiting Room page (hosted on CDN/S3—costing our backend zero compute!) and enqueued into a **per-event FIFO Queue** (e.g., Redis Sorted Set `waitq:event_42` scored by join timestamp, or shuffled randomly for fans who entered the pre-sale lobby early to defeat bot speed!).
2. **Paced Token Minting (Admission Controller)**:
   - A **Queue Admission Controller** monitors Booking Service & DB health and continuously pops users at a **controlled rate**—say **2,000 users every 10 seconds** (matching our DB's comfortable ~200–500 booking QPS!).
   - When a user reaches the front of the queue, they receive a **cryptographically signed short-lived Admission JWT** (`{event_id: 42, user_id: 991, exp: now + 15m}`) via Server-Sent Events (SSE) or lightweight polling (`GET /queue/status` every 10s).
3. **Gateway Enforcement**:
   - The **API Gateway** verifies the Admission JWT signature locally in microseconds before allowing requests to touch `/events/42/seats` or `/bookings/hold`.
   - Result: **998,000 waiting fans sit harmlessly on CDN edge + Redis status checks**, while **only 2,000 active shoppers** ever touch PostgreSQL at a time! The database cruises at 20% CPU with zero lock storms!

</Dialogue>

<Whiteboard
  version="Whiteboard v2"
  title="Virtual Waiting Room (Edge Admission Control for Flash Drops)"
  caption="Edge workers divert excess flash-sale traffic to a CDN-hosted waiting room; an Admission Controller mints signed JWT passes at a DB-safe pace."
>

```mermaid
flowchart LR
    Fans["1M Flash-Sale Fans"] --> Edge["CDN / Edge Worker (Verify Admission JWT)"]

    Edge -->|"No Valid Pass (998K users)"| WaitPage["Static Waiting Room (CDN)"]
    WaitPage <-->|"Poll queue position (10s)"| QueueSvc["Queue Service + Redis ZSET"]
    Admin["Admission Controller (Paced 2K users / 10s)"] -->|"Pop & Sign JWT"| QueueSvc

    Edge -->|"Valid Admission JWT (2K active shoppers)"| GW["API Gateway"]
    GW --> BookSvc["Booking Service"]
    BookSvc --> PG[("PostgreSQL Primary (Smooth 20% CPU)")]
```

</Whiteboard>

### Deep Dive 3: The Hold-Expiration vs. Payment Race Condition

<Dialogue speaker="interviewer" time="33:15">

Love the Virtual Waiting Room—especially checking the Admission JWT right at the Edge. Now hit that nasty edge case I raised earlier:
Alice holds Seat 101 until `10:10:00`. At `10:09:59`, Alice clicks **Pay**. Stripe charges her card at `10:10:02`—**2 seconds after her hold expired**—and Bob already grabbed Seat 101 at `10:10:01`! What happens?

</Dialogue>

<Dialogue speaker="candidate" time="34:00">

This is one of the best real-world distributed systems bugs—because an external PSP (Stripe) cannot participate in our PostgreSQL transaction! We fix it with **two defenses working together**:

1. **Grace Period Buffer (UI Timer vs. Server TTL)**:
   - Show Alice a **10-minute countdown (`10:10:00`)** in the UI, and reject new `POST /confirm` attempts after `10:09:30`.
   - Set the actual database `hold_expires_at` to **11 minutes (`10:11:00`)**—giving a **60-second safety buffer** so in-flight Stripe calls initiated before the countdown ends almost *always* finish while Seat 101 is still safely locked for Alice!
2. **Mandatory Post-Payment Verification + Automated Compensating Refund (Saga)**:
   - Even with a 60-second buffer, a slow Stripe outage or delayed webhook could still arrive at `10:12:00` after Bob legitimately took Seat 101.
   - When the payment webhook arrives, our **Booking Service** runs an atomic check inside PostgreSQL:
     ```sql
     UPDATE event_seats
     SET status = 'BOOKED'
     WHERE event_id = $1 AND seat_id = ANY($2)
       AND status = 'HELD' AND booking_id = $3;
     ```
   - Notice we check **`booking_id = $3`**!
     - If `rows_affected == len(seats)` (even if `hold_expires_at` passed 1 second ago, as long as nobody else claimed it yet!): Alice gets her seats cleanly!
     - If `rows_affected == 0` (meaning Bob already claimed Seat 101!): **We NEVER double-book!** We mark Alice's booking `EXPIRED_REFUNDED` and **automatically trigger an idempotent Stripe Refund** + apology notification (and alert Ops if this rate ever spikes!).

</Dialogue>

<Whiteboard
  version="Whiteboard v3"
  title="End-to-End Resilient Checkout, Grace Buffer & Automated Refund Saga"
  caption="UI timer runs 60s shorter than DB hold TTL; payment webhooks verify booking ownership atomically and trigger an automatic compensating refund if a seat was lost."
>

```mermaid
flowchart TB
    User["User Clicks Pay (UI Timer < 10m)"] --> BookSvc["Booking Service"]
    BookSvc -->|"1. Verify hold still valid + Create PaymentIntent"| PSP["Stripe / PSP (Idempotency Key)"]
    PSP -->|"2. Webhook: payment_succeeded"| Webhook["Payment Webhook Handler"]
    Webhook --> Check{"3. Atomic PG Check: seat still owned by booking_id?"}

    Check -->|"Yes"| Confirm["Mark BOOKED & CONFIRMED -> Emit Ticket Event"]
    Check -->|"No (Expired & Reclaimed)"| Refund["Mark EXPIRED_REFUNDED -> Trigger Auto-Refund Saga"]
    Confirm --> Kafka[["Kafka: ticket_events"]]
    Refund --> PSP
```

</Whiteboard>

<CoachNote title="Why 'UI Timer < Server Hold TTL + Compensating Refund' is gold">

Trying to force 2-Phase Commit across an external payment gateway (Stripe) is impossible. Pairing a **server-side grace buffer** (eliminating 99.9% of races) with an **atomic ownership re-check + compensating refund Saga** (handling the remaining 0.1% cleanly) is true production architecture.

</CoachNote>

---

## Phase 6: Wrap-up & Production Readiness (40–45 min)

<Dialogue speaker="interviewer" time="40:15">

We have a few minutes left. What anti-bot, operational, and monitoring measures would you put around this before opening ticket sales?

</Dialogue>

<Dialogue speaker="candidate" time="40:45">

Four high-impact production guardrails:

1. **Bot & Scalper Mitigation**:
   - Require **verified accounts + CAPTCHA / Proof-of-Work / Device Fingerprinting** *before* issuing a Waiting Room spot, enforce **per-user & per-payment-card ticket caps** (e.g., max 4 tickets per event), and rate-limit rapid seat-hold cycling (so bots can't lock and re-lock seats forever).
2. **Real-Time Seat Map Sync Without DB Polling**:
   - Instead of polling PostgreSQL every second to update Redis seat maps, tail PostgreSQL changes via **CDC (Debezium → Kafka)** or publish seat state transitions directly on commit to update a compact **Redis Bitmap / Hash** (`event_map:42`), optionally pushing diffs to active shoppers over SSE/WebSockets.
3. **Key Operational Metrics**:
   - **Double-booking count** (strict invariant monitor: **must equal 0!**).
   - **Auto-refund-on-expiry count** (if this spikes, increase the grace buffer or inspect Stripe latency).
   - **Waiting Room queue depth, admission rate, and checkout conversion rate**.
   - **PostgreSQL transaction latency (`p99`), deadlock count, and connection pool saturation**.

</Dialogue>

<Dialogue speaker="interviewer" time="43:35">

Really comprehensive—zero-overselling invariants, `SKIP LOCKED`, Edge Waiting Room, and the payment-expiration refund saga hit every mark. Great job!

</Dialogue>

---

## Summary

### 1. Final Architecture Overview

A high-concurrency ticket booking system protects **strict ACID zero-overselling** against **1M-user flash-sale floods** through three defensive layers:

- **Edge Admission Control**: High-demand events divert excess fans into a CDN-hosted **Virtual Waiting Room** (Redis FIFO/randomized queue); an **Admission Controller** mints signed short-lived **JWT passes** at a DB-safe pace.
- **Read/Write Separation**: Static venue maps live on **CDN** and live seat availability (1–2s TTL) lives in **Redis**; mutations execute strictly against **PostgreSQL sharded by `event_id`**.
- **Two-Phase Reservation & Payment Saga**: Atomic conditional `UPDATE`s (with sorted `seat_id`s and inline `hold_expires_at`, plus `FOR UPDATE SKIP LOCKED` for best-available seats) lock seats for 10 minutes (+60s server grace buffer). Payment webhooks re-verify seat ownership atomically before confirming—triggering an **automatic compensating refund** if a seat was reclaimed after expiry.

### 2. Key Trade-offs Matrix

| Decision | Options Considered | Chosen Approach | Why |
| :--- | :--- | :--- | :--- |
| **Inventory Source of Truth** | Redis Locks vs. NoSQL vs. Sharded PostgreSQL | **PostgreSQL (sharded by `event_id`)** | Single-shard ACID transactions guarantee all-or-nothing multi-seat locking with zero double-booking. |
| **Seat Lock Mechanism** | Optimistic (`version`) vs. Redis Lock vs. Conditional `UPDATE` / `SKIP LOCKED` | **Atomic Conditional `UPDATE` (+ `SKIP LOCKED`)** | Eliminates retry storms under extreme contention and avoids Redis async-failover lock loss. |
| **Hold Expiration** | Background cron job only vs. Inline `hold_expires_at` + Lazy Claim | **Inline `hold_expires_at` + 60s Grace Buffer** | Expired seats become claimable instantly with zero cron lag while shielding in-flight payments. |
| **Flash-Sale Survival** | Autoscale DB vs. Reject 503 vs. Edge Virtual Waiting Room | **Virtual Waiting Room + Signed Admission JWT** | Absorbs 1M users cheaply at the CDN edge while feeding a smooth, fair trickle to PostgreSQL. |
| **External Payment Consistency** | Hold DB lock during Stripe call vs. Two-Phase Hold + Refund Saga | **Two-Phase Hold + Webhook Verification + Auto-Refund** | Never blocks DB connections on slow external HTTP calls while safely resolving late-payment races. |

### 3. Reusable Design Patterns

1. **Virtual Waiting Room (Edge Admission Control)**: Essential whenever bounded scarce inventory (concert tickets, sneakers, flash sales) faces unbounded bursty demand.
2. **Inline Logical TTL (`expires_at < NOW()`)**: Makes temporary reservations self-expiring at the exact millisecond without relying on background sweepers for correctness.
3. **UI Deadline < Server Grace TTL + Compensating Saga**: Bridges the consistency gap between an internal ACID database and an external non-transactional Payment Provider.
4. **Canonical Lock Ordering (`ORDER BY seat_id`)**: Prevents deadlocks whenever transactions lock multiple resources simultaneously.

### 4. Common Pitfalls & Interview Red Flags

- **Holding a PostgreSQL transaction open while calling Stripe**: Exhausts the DB connection pool in seconds under load.
- **Using Redis `SET NX` as the sole seat lock**: Redis failover can lose keys and double-book seats.
- **Ignoring the late-payment race condition**: Charging a customer's card after their hold expired without either honoring ownership or triggering an automatic refund.
- **Trying to scale PostgreSQL directly to 1M simultaneous flash-sale shoppers**: Without a Virtual Waiting Room, single-event lock contention will crush any database.
- **Sharding by `user_id` instead of `event_id`**: Forces cross-shard distributed transactions just to reserve 2 adjacent seats in one stadium.

### 5. Useful English Phrases from This Interview

- *"We can tolerate 1–2 seconds of staleness on the visual seat map, as long as actual seat holds enforce strict ACID consistency."*
- *"Total storage is tiny at 200 GB per year—the real bottleneck is single-event write contention during a 1-million-user flash drop."*
- *"We never hold a database row lock across an external Stripe HTTP call; instead we use a two-phase hold with a 60-second server-side grace buffer."*
- *"An Edge Virtual Waiting Room keeps 998,000 waiting fans harmlessly on CDN infrastructure while feeding a steady trickle of signed JWT passes to PostgreSQL."*
- *"If a delayed payment webhook arrives after a seat was reclaimed, our atomic ownership check catches it and triggers an idempotent compensating refund."*
