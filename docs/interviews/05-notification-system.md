# 05. Design a Notification System

> **Prompt:** *"Design a scalable multi-channel notification system that delivers Push Notifications (iOS/Android), SMS, and Emails for a large consumer platform—handling both urgent transactional alerts and high-volume marketing blasts."*

<PracticeBar
  difficulty="Medium"
  level="Senior (L5)"
  duration="45 min"
  :topics="[
    'Multi-Channel Async Decoupling',
    'Priority Queues & Lane Isolation',
    'Idempotency & Deduplication',
    'Exponential Backoff & DLQ',
    'User Preferences & Frequency Capping',
    'Third-Party Provider Failover'
  ]"
/>

---

## Phase 1: Clarify Requirements & Scope (0–5 min)

<Dialogue speaker="interviewer" time="00:00">

Hi! Today's prompt is to design a notification system that sends Push notifications, SMS, and Emails across our entire product suite—from OTP codes and order updates to promotional campaigns. How would you start?

</Dialogue>

<Dialogue speaker="candidate" time="00:30">

Love this problem—it looks deceptively simple on the surface, but reliability, priority isolation, and spam prevention make it super interesting at scale. Let me clarify requirements first.

On **functional requirements**:
1. Channels: **Mobile Push** (APNs for iOS, FCM for Android), **SMS** (Twilio / SNS), and **Email** (SendGrid / SES).
2. Both **real-time transactional notifications** (e.g., 2FA OTPs, payment receipts—must arrive in seconds) and **bulk promotional notifications** (e.g., 10M-user flash sale announcements).
3. Should we support **user opt-out preferences**, **quiet hours** (do-not-disturb), **template rendering / localization**, and **frequency capping** (so we don't spam a user with 20 pushes in an hour)?
4. Do we need **delivery tracking & status logs** (sent, delivered, bounced, failed)?

</Dialogue>

<Dialogue speaker="interviewer" time="01:55">

Yes to all of those! Supporting preferences, templates, frequency capping, and delivery tracking is realistic and important. You can assume we integrate with external providers (APNs, FCM, Twilio, SendGrid) rather than building our own SMTP or cellular gateway.

</Dialogue>

<Dialogue speaker="candidate" time="02:30">

Makes total sense. On the **non-functional side**:
- Roughly how many notifications per day across all channels, and what's the peak burst during a major sale?
- Delivery semantics: I assume **at-least-once** with strong **deduplication** (so a user never receives three identical OTPs or payment confirmations)?
- Latency targets: say **< 5 seconds** for high-priority OTP/transactional messages, while bulk marketing can tolerate a few minutes?

</Dialogue>

<Dialogue speaker="interviewer" time="03:20">

Spot on. Plan for **100 million notifications/day** (roughly 60M Push, 30M Email, 10M SMS), with bursty campaigns spiking up to **50,000 notifications/sec**. High-priority OTP/security messages must never get stuck behind a 10M-user marketing blast—target **under 5 seconds p99** for critical alerts.

</Dialogue>

<Dialogue speaker="candidate" time="04:00">

That priority-isolation requirement is a huge anchor for the design. Here's my plan:
1. Quick **throughput & storage math**.
2. **Notification API & data model** (templates, preferences, delivery ledger).
3. **High-level multi-channel architecture** (`Whiteboard v1`).
4. **Deep dives** into **priority lane isolation**, **idempotency & retry/DLQ mechanics**, **provider rate limits/failover**, and **frequency capping**.
5. **Observability & wrap-up**.

</Dialogue>

<CoachNote title="Spotting the 'OTP stuck behind marketing' requirement early">

Mixing transactional traffic (OTPs, fraud alerts) and bulk marketing traffic in the same FIFO queue is the #1 real-world outage pattern in notification systems. Surfacing that distinction in Phase 1 immediately sets up **priority lane isolation** as a centerpiece of the architecture.

</CoachNote>

---

## Phase 2: Back-of-the-Envelope Estimation (5–10 min)

<Dialogue speaker="candidate" time="05:00">

Let's size the traffic and storage:

- **Average QPS**: `100M / 100,000` ≈ **1,000 notifications/sec** average.
- **Peak Burst QPS**: Up to **50,000 notifications/sec** during flash-sale campaigns or breaking events (a **50x burst factor**!).
- **Channel Breakdown at Peak**:
  - Push: ~30K/sec (APNs/FCM support HTTP/2 multiplexing & batching).
  - Email: ~15K/sec.
  - SMS: ~5K/sec (strict carrier rate limits & highest unit cost!).
- **Delivery Log Storage**: Assuming ~1 KB per notification log record (status, provider response, timestamps):
  `100M/day × 1 KB` = **100 GB/day** → **~3 TB/month** (keep hot logs for 30–90 days, archive older logs to S3).

Two architectural conclusions jump right out:
1. A **50x burst factor** plus slow, rate-limited third-party APIs (Twilio/SendGrid) means **strict asynchronous decoupling via message queues** is mandatory—upstream services must never block waiting on external vendors.
2. **Channel & Priority isolation** is mandatory: if SendGrid slows down or a 10M marketing blast drops in, Push/SMS OTPs must remain completely unaffected.

</Dialogue>

<Dialogue speaker="interviewer" time="08:15">

Great connection between the 50x burst and async isolation. Let's design the API and core data model next.

</Dialogue>

---

## Phase 3: API & Data Model (10–15 min)

<Dialogue speaker="candidate" time="09:00">

### Internal Notification API
Upstream services (Auth, Orders, Marketing) call a single unified internal API:

```http
POST /api/v1/notifications
Idempotency-Key: order_98213_shipped_push
Content-Type: application/json

{
  "user_id": "u_48291",
  "event_type": "ORDER_SHIPPED",
  "priority": "HIGH",            // CRITICAL | HIGH | LOW (marketing)
  "channels": ["PUSH", "EMAIL"],
  "template_id": "tpl_order_shipped_v2",
  "params": { "order_id": "98213", "eta": "Tomorrow 2 PM" }
}
```
Response: **`202 Accepted`** with `{ "notification_id": "ntf_771290" }`—returning in <20 ms once safely persisted/enqueued!

For 10M-user **bulk campaigns**, instead of calling this endpoint 10 million times synchronously, the Marketing service creates a **Campaign Job** referencing a target audience segment (e.g., S3 file or Segment ID), which a **Campaign Fan-Out Worker** streams into the **`LOW` priority** topic at a controlled pace.

### Data Model
We split metadata (strongly consistent relational DB) from high-volume delivery logs (append-heavy store):

```sql
-- User contact endpoints & opt-in settings (PostgreSQL + Redis cache)
Table: user_preferences
--------------------------------------------------------------
user_id           BIGINT        PRIMARY KEY
email_enabled     BOOLEAN
sms_enabled       BOOLEAN
push_enabled      BOOLEAN
quiet_hours_start TIME          -- e.g. 22:00 local time
quiet_hours_end   TIME          -- e.g. 08:00 local time
timezone          VARCHAR(64)
unsubscribed_cats JSONB         -- e.g. ["MARKETING", "DIGEST"]

-- Device push tokens (1 user -> N devices)
Table: user_devices
--------------------------------------------------------------
device_id         VARCHAR(64)   PRIMARY KEY
user_id           BIGINT        NOT NULL
platform          ENUM('IOS', 'ANDROID')
push_token        VARCHAR(255)  NOT NULL
is_active         BOOLEAN       DEFAULT TRUE

-- Delivery Ledger (Cassandra / DynamoDB / partitioned PG, TTL 90d)
Table: notification_logs
--------------------------------------------------------------
notification_id   VARCHAR(64)   PRIMARY KEY
idempotency_key   VARCHAR(128)  UNIQUE
user_id           BIGINT
channel           ENUM('PUSH', 'EMAIL', 'SMS')
status            ENUM('QUEUED', 'SENT', 'DELIVERED', 'FAILED', 'SUPPRESSED')
provider_msg_id   VARCHAR(128)
attempt_count     INT
updated_at        TIMESTAMP
```

</Dialogue>

<Dialogue speaker="interviewer" time="13:30">

Good call separating single-user transactional calls from bulk Campaign Fan-Out jobs. Go ahead and draw the high-level architecture.

</Dialogue>

---

## Phase 4: High-Level Architecture (15–25 min)

<Dialogue speaker="candidate" time="14:15">

Let me draw **Whiteboard v1** showing the ingestion gateway, validation/enrichment, per-channel queues, and third-party workers.

</Dialogue>

<Whiteboard
  version="Whiteboard v1"
  title="Baseline Multi-Channel Notification Pipeline"
  caption="Decoupling callers from third-party delivery via validation, enrichment, and channel-specific message queues."
>

```mermaid
flowchart LR
    Callers["Upstream Services (Auth, Orders, Marketing)"] --> API["Notification API Service"]
    API -->|"1. Dedup, Check Prefs, Render Template"| Meta[("Prefs, Templates & Devices (PG + Redis)")]
    API -->|"2. Write QUEUED"| LogDB[("Delivery Log DB")]

    API --> QPush[["Queue: Push"]]
    API --> QEmail[["Queue: Email"]]
    API --> QSms[["Queue: SMS"]]

    QPush --> WPush["Push Workers"] --> APNs["APNs / FCM"]
    QEmail --> WEmail["Email Workers"] --> SES["SendGrid / SES"]
    QSms --> WSms["SMS Workers"] --> Twilio["Twilio / Backup SMS"]
```

</Whiteboard>

<Dialogue speaker="candidate" time="17:15">

Tracing a request end to end:
1. An upstream service (say Orders) calls `POST /api/v1/notifications` with an `Idempotency-Key`.
2. The **Notification API** deduplicates the key, looks up **user preferences, quiet hours, and device tokens** (cached heavily in Redis), checks **frequency caps**, renders the localized template, logs `QUEUED` (or `SUPPRESSED` if the user opted out), and publishes channel-specific payloads to **separate per-channel queues** (`Push`, `Email`, `SMS`).
3. **Channel Workers** pull from their dedicated queue, call the external provider (APNs/FCM/Twilio/SendGrid), and update the Delivery Log.
4. External providers also send asynchronous **delivery/bounce webhooks** (e.g., invalid push token or hard-bounced email) back to a Webhook Collector that marks stale tokens inactive automatically.

How does this v1 look before we tackle priority starvation, retries/DLQs, and provider outages?

</Dialogue>

<Dialogue speaker="interviewer" time="20:00">

Solid foundation. Now let's stress-test three failure scenarios:
1. Marketing launches a **10M-email & push campaign** at noon, and 2 seconds later a user requests a **2FA login SMS/Push**—how do we guarantee the OTP isn't delayed?
2. Twilio returns `503` or times out after accepting our request—how do you handle **retries without sending duplicate SMSs**?
3. How do you enforce **frequency capping** (e.g., max 3 marketing pushes per user per day) and **quiet hours** cleanly?

</Dialogue>

---

## Phase 5: Deep Dives & Bottlenecks (25–40 min)

### Deep Dive 1: Priority Lane Isolation (Bulkhead Pattern)

<Dialogue speaker="candidate" time="21:00">

If `CRITICAL` OTPs and `LOW` marketing blasts share the same Kafka topic or worker pool, a 10M-message marketing burst creates a huge backlog—even with autoscaling, OTPs sit behind millions of messages (**head-of-line blocking**).

**Solution: Separate Priority Topics + Dedicated Worker Pools (Bulkheads)**
Instead of one queue per channel, we partition by **`(channel, priority)`**—for example:
- `sms.critical` (OTPs, fraud alerts) → Dedicated always-warm **Critical SMS Worker Pool** with reserved provider quota!
- `sms.standard` (order updates) → Standard worker pool.
- `push.critical` vs. `push.marketing` → Separate topics and completely separate worker pools.

Even better, for `marketing` blasts:
- The **Campaign Fan-Out Worker** paces emission into `push.marketing` using a **Token Bucket rate limiter** matched to downstream capacity, preventing sudden queue explosions.
- For **provider quotas** (e.g., Twilio allows 1,000 SMS/sec on our account), we reserve **20–30% dedicated quota** strictly for `sms.critical`, and rate-limit `standard/low` workers to the remaining 70%.

</Dialogue>

<Whiteboard
  version="Whiteboard v2"
  title="Priority Lane Isolation (Bulkheads) & Provider Failover"
  caption="Isolating critical OTP traffic from bulk marketing queues, with dedicated provider quota and multi-vendor failover."
>

```mermaid
flowchart LR
    API["Notification Router"] -->|"CRITICAL (OTP)"| QCrit[["Topic: sms.critical"]]
    API -->|"LOW (Promo)"| QLow[["Topic: sms.marketing (Paced)"]]

    QCrit --> WCrit["Critical Workers (Reserved Quota)"]
    QLow --> WLow["Marketing Workers (Rate-Limited)"]

    WCrit --> Router["Provider Router (Circuit Breaker)"]
    WLow --> Router

    Router -->|"Primary (80-100%)"| P1["Twilio"]
    Router -.->|"Failover on 5xx / High Latency"| P2["AWS SNS / Vonage"]
```

</Whiteboard>

### Deep Dive 2: Retries, Exponential Backoff, DLQ & Deduplication

<Dialogue speaker="interviewer" time="26:30">

Now walk me through the nasty failure case: our SMS worker calls Twilio, Twilio actually sends the SMS, **but the HTTP response times out** before reaching our worker. What happens next?

</Dialogue>

<Dialogue speaker="candidate" time="27:15">

Great edge case—this hits the heart of distributed delivery semantics. Let's break it into **three layers of protection**:

**1. Preventing Duplicate Ingestion (Upstream Retries)**:
- Before enqueueing, we check `Idempotency-Key` in **Redis (`SET key 1 NX EX 86400`)** backed by a `UNIQUE` constraint on `notification_logs.idempotency_key`. If the Orders service retries a timed-out HTTP request, we return the original `notification_id` without re-enqueueing.

**2. Preventing Duplicate External Sends (Worker Retries)**:
- Where the external provider supports idempotency headers or deduplication IDs, we pass our `notification_id` so retries don't double-send.
- For providers without idempotency (many SMS gateways), we distinguish **safe vs. ambiguous errors**:
  - `4xx` permanent errors (invalid phone number, unsubscribed email) → **Never retry!** Mark `FAILED` immediately and deactivate bad device tokens.
  - `429` (provider throttled) or `5xx` (server error before processing) → **Safe to retry** with **Exponential Backoff + Jitter** (e.g., `2s → 8s → 30s → 2m`, routed via **Retry Delay Topics** so a failing message never blocks healthy messages in the main partition!).
  - **Network Read Timeout** → For `CRITICAL` OTPs, we accept the rare risk of 2 identical OTPs (same code) or failover to a backup provider (`AWS SNS`) so the user isn't locked out; for non-critical marketing, we prefer **at-most-once** on ambiguous timeouts rather than spamming the user.

**3. Dead-Letter Queue (DLQ) & Multi-Vendor Failover**:
- After max retries (e.g., 5 attempts—or for OTPs, if `now > created_at + 120s`, drop it because an expired OTP is useless!), route the message to a **Dead-Letter Queue (DLQ)** with alerts for on-call triage.
- Wrap each provider (Twilio, SendGrid) in a **health score / circuit breaker**: if Twilio's error rate crosses 10% over 30 seconds, the **Provider Router** automatically shifts traffic to backup provider **Vonage / AWS SNS**.

</Dialogue>

<CoachNote title="Notice the 'TTL expiration on OTP retries' detail!">

Retrying a 2FA code 15 minutes later is worse than dropping it—it confuses the user and wastes SMS money. Checking a **per-notification `valid_until` TTL** inside the worker before every retry attempt is a classic real-world production detail. See [Message Queues & Async Decoupling](/building-blocks/message-queues) for Retry Topics and DLQs.

</CoachNote>

### Deep Dive 3: Frequency Capping, Quiet Hours & Delivery Webhooks

<Dialogue speaker="interviewer" time="33:15">

Last deep dive: how do you enforce **"max 3 marketing pushes per user per 24 hours"** and **user quiet hours** (e.g., don't wake someone up at 2 AM for a promo, delay it until 8 AM)?

</Dialogue>

<Dialogue speaker="candidate" time="34:00">

Both are super clean when handled right in the **Policy & Scheduling layer** before dispatch:

**1. Frequency Capping (Sliding Counter in Redis)**
- Keep a lightweight Redis counter per `(user_id, category, channel)`—for instance, `cap:{user_id}:marketing:push:2026-12-01` (or a small Redis Sorted Set of timestamps for strict rolling 24h windows, since `N <= 5` entries per user!).
- Because `N` is tiny (at most 3–5 entries), a Redis Lua script checks count `< 3`, adds the timestamp, sets a 24h TTL atomically, and if the cap is reached, marks the log `SUPPRESSED_FREQ_CAP`—skipping the queue entirely.
- Critical transactional messages (`priority == CRITICAL`) **always bypass** frequency caps and quiet hours!

**2. Quiet Hours (Deferral / Delay Scheduler)**
- Look up the user's `timezone` and `quiet_hours` (say `22:00–08:00`).
- If a `LOW`/`STANDARD` notification arrives at `02:15` local time, instead of dropping it or sending it immediately, we compute `deliver_at = 08:00 + random_jitter(0..15m)` (jitter avoids a massive 8:00:00 AM thundering herd across a whole timezone!) and insert it into a **Delayed Notification Store** (time-partitioned DB or Redis ZSET polled by a lightweight Scheduler).
- At `08:00+jitter`, the Scheduler re-enqueues it into `push.marketing`.

**3. Delivery Feedback Loop (Webhooks)**
- Providers call our **Webhook Ingestion Service** for `DELIVERED`, `BOUNCED`, `SPAM_COMPLAINT`, or `UNREGISTERED_TOKEN`.
- We asynchronously update `notification_logs` AND auto-suppress bounced emails / deactivate uninstalled device tokens—protecting our email sender reputation (IP warm-up / domain score) and saving SMS/Push costs.

</Dialogue>

<Whiteboard
  version="Whiteboard v3"
  title="Complete Production Notification Platform"
  caption="End-to-end platform featuring Policy Engine (Preferences, Caps, Quiet-Hours Deferral), Priority Bulkheads, Retry/DLQ, Provider Failover, and Webhook Feedback."
>

```mermaid
flowchart TB
    Callers["Upstream Services & Campaign Fan-Out"] --> API["Notification API (Dedup + Policy Engine)"]
    API --> PrefCache[("Redis: Prefs, Freq Caps, Idempotency")]
    API -->|"Quiet Hours Defer"| DelayStore[("Delayed Schedule Store")]
    DelayStore -->|"Release at 8AM + Jitter"| API

    API --> QCrit[["Priority Topics: *.critical"]]
    API --> QNorm[["Standard / Marketing Topics"]]

    QCrit --> Workers["Isolated Worker Pools + Provider Router"]
    QNorm --> Workers

    Workers -->|"Fail (Retryable)"| RetryQ[["Retry Delay Topics (Exp Backoff)"]]
    RetryQ --> Workers
    Workers -->|"Exhausted"| DLQ[["Dead-Letter Queue (Alerting)"]]

    Workers --> Providers["APNs / FCM / Twilio / SNS / SendGrid"]
    Providers -.->|"Delivery & Bounce Webhooks"| Webhook["Webhook Collector"]
    Webhook --> LogDB[("Delivery Log DB")]
    Webhook -->|"Deactivate Bad Tokens"| PrefCache
```

</Whiteboard>

<CoachNote title="Why '8:00 AM + random jitter' catches every interviewer's eye">

Without jitter, deferring millions of quiet-hour notifications until `08:00:00` local time creates a gigantic synchronized spike on the dot of 8:00 AM in every major timezone! Adding 0–15 minutes of random jitter smooths that wave effortlessly.

</CoachNote>

---

## Phase 6: Wrap-up & Production Readiness (40–45 min)

<Dialogue speaker="interviewer" time="40:30">

We have a few minutes left. What metrics and operational safeguards matter most once this system is live?

</Dialogue>

<Dialogue speaker="candidate" time="41:00">

Four operational pillars I'd track closely:

1. **End-to-End Delivery Latency by Priority**:
   - Alert immediately if `CRITICAL` p99 (ingestion → provider ACK) exceeds **5 seconds**, or if `sms.critical` consumer lag exceeds a few hundred messages.
2. **Delivery & Conversion Funnel per Provider**:
   - Track `Queued → Sent → Delivered → Bounced/Failed` broken down by vendor and country/carrier—if SMS delivery in one country suddenly drops from 98% to 70%, automatically shift traffic to our secondary carrier.
3. **DLQ Depth & Cost Anomaly Alerts**:
   - SMS costs real money per message (~$0.01–$0.05 each)! A buggy retry loop or SMS-pumping bot attack on an OTP endpoint can burn tens of thousands of dollars in an hour—so pair the notification service with **per-user and per-IP OTP rate limiting** and **spend-velocity circuit breakers**.
4. **Template Safety & Localization**:
   - Version templates with schema validation and a sandbox preview mode so a missing placeholder variable (`Hello {{first_name}}`) never ships raw braces to 10 million customers.

</Dialogue>

<Dialogue speaker="interviewer" time="43:30">

Calling out SMS-pumping cost protection and per-country carrier delivery monitoring shows real-world scars. Awesome job!

</Dialogue>

---

## Summary

### 1. Final Architecture Overview

A production multi-channel notification platform protects both **latency-critical alerts** and **external vendor stability** through strict decoupling and bulkheads:

- **Ingestion & Policy Layer**: Deduplicates via `Idempotency-Key`, enforces user opt-outs and Redis **frequency caps**, defers quiet-hour non-critical messages with **jitter**, and renders versioned templates—returning `202 Accepted` immediately.
- **Priority & Channel Isolation**: Separates Kafka/SQS topics and worker pools by **`(channel, priority)`** (`sms.critical` vs. `push.marketing`) so 10M-user campaigns never starve 2FA OTPs.
- **Resilient Delivery**: Channel workers enforce **exponential backoff via Retry Delay Topics**, respect **`valid_until` TTLs** (dropping expired OTPs), route poison pills to a **DLQ**, and dynamically failover across multiple external vendors (e.g., Twilio ↔ AWS SNS).
- **Feedback Loop**: Provider **webhooks** update the delivery ledger and automatically prune uninstalled push tokens and hard-bounced emails.

### 2. Key Trade-offs Matrix

| Decision | Options Considered | Chosen Approach | Why |
| :--- | :--- | :--- | :--- |
| **Queue Topology** | Single shared queue vs. Per-(Channel, Priority) Bulkheads | **Per-(Channel, Priority) Topics & Pools** | Prevents bulk marketing campaigns or one slow vendor from head-of-line blocking critical OTPs. |
| **Delivery Semantics** | At-Most-Once vs. At-Least-Once + Idempotency | **At-Least-Once + Idempotency (CRITICAL); At-Most-Once on ambiguous timeout (Marketing)** | Ensures users aren't locked out of 2FA while preventing duplicate promotional spam. |
| **Quiet Hours Release** | Drop vs. Immediate vs. Fixed 8:00 AM vs. 8:00 AM + Jitter | **Defer to 8:00 AM + Random Jitter** | Respects user sleep without creating a massive synchronized timezone thundering herd at 8:00:00. |
| **Provider Integration** | Single Vendor vs. Multi-Vendor Router w/ Circuit Breaker | **Multi-Vendor Router** | Protects critical OTP/email delivery against third-party outages and regional carrier degradation. |
| **Delivery Logs Storage** | Single RDBMS vs. Append-Heavy Store (Cassandra / Partitioned DB + S3) | **Append-Heavy Store (90d TTL) + S3 Archive** | Handles 100 GB/day of write-heavy status updates cheaply without bloating transactional metadata tables. |

### 3. Reusable Design Patterns

1. **Priority Bulkheads (Lane Isolation)**: Always split latency-sensitive real-time jobs and high-volume batch jobs into separate queues, worker pools, and downstream rate-limit quotas.
2. **Retry Delay Topics + Dead-Letter Queue (DLQ)**: Never `sleep()` inside a queue consumer thread or infinitely requeue to the head—move failed messages to tiered delay topics and quarantine permanently failed messages in a DLQ.
3. **Time-Shifted Jitter**: Whenever deferring work to a fixed calendar boundary (8:00 AM, midnight, top of the hour), spread execution with random jitter to prevent synchronized traffic spikes.
4. **Closed-Loop Hygiene via Webhooks**: Feed downstream failure signals (bounces, invalid tokens) automatically back into upstream routing tables.

### 4. Common Pitfalls & Interview Red Flags

- **Putting OTPs and marketing campaigns in the same queue**: Guaranteed head-of-line blocking during every major sale.
- **Calling Twilio/SendGrid synchronously inside the API request**: Ties up upstream callers and cascades vendor outages into your core product.
- **Retrying `4xx` permanent errors or expired OTPs**: Burns SMS budget, triggers vendor throttling, and annoys users with stale codes.
- **Ignoring frequency capping and SMS-pumping abuse**: Leaves the company vulnerable to spam complaints and massive runaway SMS bills.
- **Forgetting delivery feedback / token cleanup**: Sending millions of pushes to uninstalled tokens degrades throughput and email sender reputation.

### 5. Useful English Phrases from This Interview

- *"High-priority OTPs must never suffer head-of-line blocking behind a 10-million-user marketing campaign, so I'll isolate them into dedicated priority lanes."*
- *"With a 50x burst factor and slow third-party vendors, our API should persist, enqueue, and return `202 Accepted` in under 20ms."*
- *"Before every retry attempt, the worker checks a `valid_until` TTL—retrying an expired 2FA code 15 minutes later is worse than dropping it."*
- *"When deferring quiet-hour notifications to 8:00 AM local time, we add random jitter so we don't trigger a synchronized thundering herd across an entire timezone."*
- *"We should distinguish permanent `4xx` failures from retryable `5xx` errors, routing exhausted messages to a DLQ so poison pills never stall healthy partitions."*
