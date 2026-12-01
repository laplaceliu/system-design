# 12. Design a Payment System (Stripe / Digital Wallet)

> **Prompt:** *"Design a reliable, auditable payment processing system like Stripe or an e-commerce checkout platform that accepts customer payments via external Payment Service Providers (PSPs), pays out sellers, and guarantees zero lost money and zero double charges."*

<PracticeBar
  difficulty="Hard"
  level="Senior / Staff (L5–L6)"
  duration="45 min"
  :topics="[
    'End-to-End Idempotency Keys',
    'Double-Entry Accounting Ledger',
    'Transactional Outbox & Saga Pattern',
    'PSP Retries & Webhook Handling',
    'Automated Reconciliation Pipeline',
    'PCI-DSS Tokenization & Auditability'
  ]"
/>

---

## Phase 1: Clarify Requirements & Scope (0–5 min)

<Dialogue speaker="interviewer" time="00:00">

Welcome! Today's prompt is one of the highest-stakes backend designs: design a **Payment System** for an online marketplace (like Stripe Connect / Airbnb / Amazon checkout) handling **pay-in** from buyers and **pay-out** to sellers. Where do you want to start?

</Dialogue>

<Dialogue speaker="candidate" time="00:30">

Love this problem—in payments, **correctness, auditability, and idempotency** trump raw throughput every time. Let me clarify scope first.

On **functional requirements**:
1. **Pay-in**: A buyer checks out an order (possibly containing items from multiple sellers), and we charge their card/bank via an external **Payment Service Provider (PSP)** like Stripe or Adyen.
2. **Ledger & Wallet Accounting**: Track every cent entering our platform, platform fees, and balances owed to each seller.
3. **Pay-out**: Periodically (or on demand) disburse accumulated balances to sellers' bank accounts via a payout provider.
4. **Refunds / Cancellations**: Support full or partial refunds cleanly.
5. Should we assume we **never store raw credit card numbers (PAN/CVV)** directly—using PSP client-side tokenization (`card_token`) to stay out of heavy PCI-DSS Level 1 scope?

</Dialogue>

<Dialogue speaker="interviewer" time="01:55">

Yes—definitely use PSP tokenization so raw card numbers never touch our servers. Focus deeply on **pay-in orchestration, double-entry ledger, idempotency, handling flaky external PSPs, and reconciliation**.

</Dialogue>

<Dialogue speaker="candidate" time="02:35">

Awesome. On the **non-functional side**:
- Scale: Roughly how many payment transactions per day (and peak TPS)?
- Financial invariants: **Zero double charges**, **zero lost/unaccounted cents**, **full immutable audit trail** (never overwrite financial history!).
- Latency: Checkout pay-in completes in **1–3 seconds** (dominated by external card-network auth), while seller payouts and reconciliation run asynchronously.

</Dialogue>

<Dialogue speaker="interviewer" time="03:20">

Assume **1 million payment transactions/day** (peaking around **100–200 TPS** during Black Friday), **99.99% availability**, and **strict financial integrity**: every cent must balance and survive network failures, retries, and external PSP glitches.

</Dialogue>

<Dialogue speaker="candidate" time="03:55">

Notice how **100–200 peak TPS** is super revealing—this is NOT a hyperscale throughput problem; it's a **distributed correctness and state-machine engineering** problem! Here's my plan:
1. Quick **scale & database implications**.
2. **Payment API & Double-Entry Ledger schema**.
3. **High-level payment architecture (`Whiteboard v1`)**.
4. **Deep dives** into:
   - **End-to-end Idempotency** (client → our DB → external PSP),
   - **Transactional Outbox + State Machine** for flaky PSPs & webhooks,
   - **Double-Entry Ledger & Automated T+1 Reconciliation**.
5. **Security, fraud hooks & wrap-up**.

</Dialogue>

<CoachNote title="Recognizing a Correctness-Bound vs. QPS-Bound problem">

Candidates often over-engineer payments with Cassandra and eventual consistency! Calling out that **200 TPS fits comfortably on ACID PostgreSQL**—and that **strict correctness, idempotency, and auditability** are the real design drivers—shows immediate maturity.

</CoachNote>

---

## Phase 2: Back-of-the-Envelope Estimation (5–10 min)

<Dialogue speaker="candidate" time="05:00">

Let's quickly sanity-check the numbers:

- **Transaction Throughput**:
  - `1M payments/day / 100,000` ≈ **10 TPS average**, **~100–200 TPS peak** (Black Friday).
  - If each checkout splits across ~2 sellers + platform fee, that generates ~6 ledger line items per payment → **~1,200 ledger inserts/sec** at peak.
- **Storage Growth**:
  - `1M payments/day × ~3 KB` (payment event + payment orders + immutable ledger rows) = **3 GB/day** ≈ **~1 TB/year** (keep 7–10 years for financial/tax regulatory retention → **~10 TB**).
- **Database Choice**:
  - **1,200 writes/sec** and **10 TB** over 10 years is **effortless for PostgreSQL** (with synchronous standby replication for zero RPO + partitioning by month for archival)!
  - Choosing an **ACID Relational Database** gives us `SERIALIZABLE` / `READ COMMITTED` transactions, `UNIQUE` constraints for idempotency, and atomic balanced ledger writes out of the box.

</Dialogue>

<Dialogue speaker="interviewer" time="07:45">

Spot on—no reason to sacrifice ACID for NoSQL at 200 TPS. Walk me through the API and how you model payments and accounting.

</Dialogue>

---

## Phase 3: API & Double-Entry Ledger Data Model (10–15 min)

<Dialogue speaker="candidate" time="08:30">

### Core Pay-In API
```http
POST /api/v1/payments
Idempotency-Key: chk_9921847_attempt_1
Content-Type: application/json

{
  "checkout_id": "chk_9921847",
  "buyer_id": "u_102",
  "currency": "USD",
  "total_amount_cents": 10000,          // ALWAYS integer minor units, NEVER float!
  "psp_card_token": "tok_visa_4242",
  "payment_orders": [
    { "order_id": "ord_1", "seller_id": "s_55", "amount_cents": 9500 },
    { "order_id": "fee_1", "seller_id": "platform", "amount_cents": 500 }
  ]
}
```
Notice two critical financial details right in the payload:
1. **`total_amount_cents` as 64-bit integer** (never IEEE 754 `float`/`double`, which introduces rounding errors like `0.1 + 0.2 = 0.30000000000000004`!).
2. **Mandatory `Idempotency-Key`** supplied by the caller.

### Data Model: Payment State Machine + Immutable Double-Entry Ledger
Never track money just by mutating `UPDATE accounts SET balance = balance + 9500`! If a bug or retry runs twice, you have no audit trail proving *why* the balance is wrong.

Instead, we build an **append-only Double-Entry Ledger** where **every financial movement writes balanced Debit (`-`) and Credit (`+`) entries that sum strictly to `0`**:

```sql
-- 1. Payment Execution State Machine
Table: payment_events
--------------------------------------------------------------------
payment_id        BIGINT        PRIMARY KEY
idempotency_key   VARCHAR(128)  UNIQUE NOT NULL
buyer_id          BIGINT        NOT NULL
amount_cents      BIGINT        NOT NULL
currency          CHAR(3)       NOT NULL
status            ENUM('INITIATED', 'PSP_PENDING', 'SUCCEEDED', 'FAILED')
psp_charge_id     VARCHAR(128)  NULL
created_at        TIMESTAMP     NOT NULL
updated_at        TIMESTAMP     NOT NULL

-- 2. Immutable Double-Entry Ledger (Append-Only! NEVER UPDATE OR DELETE!)
Table: ledger_entries
--------------------------------------------------------------------
entry_id          BIGINT        PRIMARY KEY
transaction_id    BIGINT        NOT NULL   -- groups balanced debit+credit rows
account_id        VARCHAR(64)   NOT NULL   -- e.g. 'psp_clearing', 'seller:55', 'platform_rev'
direction         ENUM('DEBIT', 'CREDIT')  NOT NULL
amount_cents      BIGINT        NOT NULL   -- strictly positive
currency          CHAR(3)       NOT NULL
created_at        TIMESTAMP     NOT NULL
-- Invariant enforced in DB tx: SUM(DEBIT) == SUM(CREDIT) per transaction_id!

-- 3. Materialized Account Balances (Updated atomically alongside ledger inserts)
Table: wallet_balances
--------------------------------------------------------------------
account_id        VARCHAR(64)   PRIMARY KEY
balance_cents     BIGINT        NOT NULL
version           BIGINT        NOT NULL
```

For a \$100.00 checkout (\$95.00 to Seller 55, \$5.00 platform fee), we insert **3 immutable rows** inside one transaction:
- `DEBIT  psp_clearing_usd   $100.00` (money owed to us by Stripe)
- `CREDIT seller:55          $95.00` (payable to seller)
- `CREDIT platform_revenue   $5.00` (our fee)
Total Debits (`$100`) == Total Credits (`$100`)! A refund never deletes those rows—it appends **reversing entries** (`DEBIT seller:55`, `CREDIT psp_clearing_usd`)!

</Dialogue>

<Dialogue speaker="interviewer" time="13:30">

Integer minor units plus an append-only double-entry ledger is textbook financial engineering. Go ahead and draw the high-level architecture.

</Dialogue>

---

## Phase 4: High-Level Architecture (15–25 min)

<Dialogue speaker="candidate" time="14:15">

Let me draw **Whiteboard v1** showing how the Payment Service orchestrates checkout, talks to the external PSP, records the immutable ledger, and drives seller payouts.

</Dialogue>

<Whiteboard
  version="Whiteboard v1"
  title="Baseline Payment Processing & Ledger Architecture"
  caption="Client tokenizes card directly with the PSP; Payment Service persists state atomically in PostgreSQL, executes charges via a PSP Adapter, updates the Double-Entry Ledger, and processes async webhooks."
>

```mermaid
flowchart TB
    Buyer["Buyer Browser / App"] -->|"1. Tokenize raw card (PCI-safe)"| PSP["External PSP (Stripe / Adyen)"]
    Buyer -->|"2. POST /payments (card_token + Idempotency-Key)"| PaySvc["Payment Service"]

    PaySvc -->|"3. ACID State + Outbox"| PayDB[("PostgreSQL Primary (Sync Standby)")]
    PaySvc -->|"4. Charge (with PSP Idempotency-Key)"| PSPExec["PSP Executor / Adapter"]
    PSPExec <--> PSP

    PSP -.->|"5. Async Webhook (charge.succeeded)"| Webhook["Webhook Receiver (Verify HMAC Sig)"]
    Webhook --> PaySvc

    PaySvc -->|"6. Append Balanced Debits/Credits"| Ledger["Ledger & Wallet Service"]
    Ledger --> PayDB

    PaySvc -->|"7. Emit payment_succeeded"| Kafka[["Kafka: payment_events"]]
    Kafka --> Orders["Order Fulfillment Service"]
```

</Whiteboard>

<Dialogue speaker="candidate" time="17:30">

Walking through the pay-in lifecycle:
1. The buyer's browser sends raw card details directly to **Stripe Elements / Adyen SDK** and gets back a single-use `psp_card_token`. Raw card numbers never enter our VPC!
2. Checkout calls `POST /api/v1/payments` with an `Idempotency-Key`.
3. **Payment Service** runs a fast ACID transaction: inserts `payment_events (status = 'INITIATED')` (rejecting/deduplicating any duplicate `Idempotency-Key`).
4. **Outside the DB transaction**, the **PSP Executor** calls Stripe's Charge API passing **our `payment_id` as Stripe's `Idempotency-Key`**.
5. Once Stripe responds `SUCCEEDED` (or asynchronously via signed webhook), **Payment Service** runs a single ACID transaction that:
   - Transitions `payment_events.status` from `PSP_PENDING -> SUCCEEDED` (guarded by `WHERE status != 'SUCCEEDED'`),
   - Appends the balanced **Double-Entry Ledger** rows and updates `wallet_balances`,
   - Writes a `payment_succeeded` event to an **`outbox_events`** table so Order Fulfillment is guaranteed to be notified!

How does this v1 look before we stress-test **double-clicks & network timeouts**, **Transactional Outbox vs. dual writes**, and **T+1 Reconciliation**?

</Dialogue>

<Dialogue speaker="interviewer" time="20:15">

Super crisp. Now let's attack the three scariest failure modes in payments:
1. **The Double-Charge Trap**: What if the buyer double-clicks Pay, OR our server crashes right after Stripe charges the card *before* we write `SUCCEEDED` to PostgreSQL?
2. **Dual-Write Consistency**: How do we guarantee Order Fulfillment and Ledger *never* drift out of sync if Kafka is down when payment succeeds?
3. **Reconciliation**: Even with all this, how do we prove to finance and regulators at the end of every day that our ledger matches Stripe's actual bank settlement to the exact penny?

</Dialogue>

---

## Phase 5: Deep Dives & Bottlenecks (25–40 min)

### Deep Dive 1: End-to-End Idempotency & Crash Recovery

<Dialogue speaker="candidate" time="21:15">

Preventing double charges requires **idempotency at TWO boundaries**—client-to-us AND us-to-PSP—plus a **state-machine recovery sweeper**:

**Boundary 1: Client → Payment Service (Double-Click / Mobile Retry)**
- The `payment_events.idempotency_key` column has a PostgreSQL **`UNIQUE` constraint** (plus we hash the request payload so reusing the same key with a *different* amount immediately fails with `422 Unprocessable Entity`!).
- If Request 1 is currently in flight (`status = 'PSP_PENDING'`) and Request 2 arrives with the exact same `Idempotency-Key`, the unique insert detects the conflict and returns `409 Conflict (Request In Progress)` or waits/returns the stored result once completed—**never invoking Stripe twice**!

**Boundary 2: Payment Service → External PSP (Timeout / Server Crash)**
- Suppose we mark the row `PSP_PENDING`, call Stripe with `Idempotency-Key: pay_8821`, Stripe **successfully charges the card**, and **our pod OOM-crashes before receiving Stripe's HTTP response!**
- Now our DB still says `PSP_PENDING`, while Stripe actually took the money. How do we recover with zero lost orders and zero double charges?
  1. **PSP Webhook (Fast Path)**: Within seconds, Stripe fires a `charge.succeeded` webhook containing `metadata.payment_id = pay_8821`. Our Webhook Receiver verifies Stripe's HMAC signature and cleanly completes the state transition `PSP_PENDING -> SUCCEEDED` + Ledger entries!
  2. **Stuck-Payment Poller (Safety Net)**: If the webhook itself was dropped, a background **Recovery Sweeper** queries any `payment_events` stuck in `PSP_PENDING` for `> 2 minutes` and calls Stripe's `GET /v1/charges?idempotency_key=pay_8821` (or safely retries with the exact same `Idempotency-Key`!). Because Stripe deduplicates by `Idempotency-Key`, we learn the exact final outcome (`SUCCEEDED` or `FAILED`) with **zero risk of charging twice**!

</Dialogue>

<CoachNote title="Why 'Payload Hash Check on Idempotency-Key' is a pro move">

Stripe itself validates that a retried `Idempotency-Key` carries the **exact same request parameters** (amount, currency, destination). Mentioning that subtle bug defense—preventing a buggy client from reusing an old key on a brand-new purchase—signals real payments experience.

</CoachNote>

### Deep Dive 2: Transactional Outbox & Ledger Integrity (No Dual Writes!)

<Dialogue speaker="interviewer" time="27:00">

That handles crash recovery cleanly. Now suppose `payment_events` transitions to `SUCCEEDED` in PostgreSQL, and **1 millisecond later Kafka times out**—now we charged the buyer and credited the seller, but Order Fulfillment never ships the product! How do you guarantee atomic messaging?

</Dialogue>

<Dialogue speaker="candidate" time="27:45">

Never do a naive dual write (`commit DB`, then `kafka.send()`)!

**Solution: Transactional Outbox Pattern**
Inside the **exact same PostgreSQL ACID transaction** where we:
1. Update `payment_events.status = 'SUCCEEDED'`, AND
2. Insert the balanced `ledger_entries` + update `wallet_balances`,

we **also** insert a row into an **`outbox_events`** table (`{event_id, topic: 'payment_succeeded', payload, published: false}`).

- Either **all three commit atomically**, or **none of them do**.
- A separate **Outbox Relay** (using **Debezium CDC** reading PostgreSQL's WAL, or a lightweight polling worker using `SELECT ... FOR UPDATE SKIP LOCKED`) publishes `outbox_events` to **Kafka** with **at-least-once delivery**!
- Downstream **Order Fulfillment** consumes `payment_succeeded` **idempotently** (keyed on `payment_id`), guaranteeing every paid order is fulfilled even if Kafka is down for 10 minutes!

And for **Multi-Step Failure / Refunds (Saga Pattern)**:
If Order Fulfillment discovers a sudden unrecoverable failure (e.g., item out of stock after payment), it publishes `order_cancelled`, triggering a **Compensating Refund Transaction** in Payment Service that calls Stripe's Refund API (idempotently) and appends reversing `DEBIT/CREDIT` rows to our ledger!

</Dialogue>

<Whiteboard
  version="Whiteboard v2"
  title="Crash-Safe State Machine, Transactional Outbox & Recovery Sweeper"
  caption="Combining DB UNIQUE idempotency, PSP Idempotency-Keys, webhook/poller recovery, and Transactional Outbox eliminates dual-write drift and double charges."
>

```mermaid
flowchart TB
    Req["Checkout Request (Idempotency-Key)"] --> PaySvc["Payment Service"]
    PaySvc -->|"1. Tx1: Insert INITIATED -> PSP_PENDING"| PG[("PostgreSQL (Payments + Ledger + Outbox)")]
    PaySvc -->|"2. Charge (PSP Idempotency-Key)"| PSP["External PSP (Stripe)"]

    PSP -.->|"3a. Signed Webhook"| PaySvc
    Sweeper["Stuck-Payment Poller (>2m PSP_PENDING)"] -.->|"3b. Query Status"| PSP
    Sweeper -.->|"3c. Reconcile State"| PaySvc

    PaySvc -->|"4. Tx2 (Single ACID Tx): SUCCEEDED + Double-Entry Ledger + Outbox Row"| PG
    PG -->|"5. Debezium CDC / Relay"| Kafka[["Kafka: payment_events"]]
    Kafka --> OrderSvc["Order Fulfillment (Idempotent Consumer)"]
```

</Whiteboard>

### Deep Dive 3: Seller Payouts & Automated Daily Reconciliation

<Dialogue speaker="interviewer" time="33:15">

Last deep dive: our system is live, processing 1M transactions/day across Stripe and Adyen. At the end of each day, how do we **verify every single cent matches actual bank money**—and catch silent discrepancies like chargebacks, FX fee changes, or missed webhooks?

</Dialogue>

<Dialogue speaker="candidate" time="34:00">

In real payments, **automated Reconciliation is our ultimate safety net**—never assume your internal ledger and the bank magically agree forever!

**How Automated Three-Way Reconciliation Works (Daily T+1 Batch + Streaming Checks)**:
Every night, our PSPs (Stripe/Adyen) and settlement banks drop a **Settlement File** (CSV/Parquet via SFTP or API) listing every single settled charge, refund, dispute/chargeback, and exact interchange fee.

Our **Reconciliation Engine** compares **three sources of truth**:
1. **Internal Payment Events (`payment_events`)**
2. **Internal Double-Entry Ledger (`ledger_entries`)**
3. **External PSP Settlement Report**

It classifies any mismatch into actionable buckets:
- **Exact Match**: Mark settled! Now we know the cash truly arrived in our bank account—unlocking those funds for **Seller Payouts** (moving `seller:55:pending` → `seller:55:available` via balanced ledger entries!).
- **Auto-Fixable Timing Drift**: E.g., a payment settled at `23:59:58` UTC appears in tomorrow's bank file → automatically carry forward and match on `T+2`.
- **Known External Events**: E.g., a customer filed a **Chargeback/Dispute** directly with their bank—automatically ingest the dispute, append ledger adjustment rows, and hold seller payout.
- **Unexplained Discrepancy (Hard Break!)**: E.g., Stripe settled \$500 that doesn't exist in our ledger (or vice versa) → **page Finance Engineering immediately** and create a high-priority investigation ticket!

And for **Seller Payouts**, we run a batch payout job that transfers `seller:55:available` balances to sellers' bank accounts via ACH/SEPA (using the exact same idempotent state machine + double-entry `DEBIT seller:55:available / CREDIT bank_payout_clearing`).

</Dialogue>

<Whiteboard
  version="Whiteboard v3"
  title="Double-Entry Ledger, Automated Reconciliation & Seller Payouts"
  caption="Three-way reconciliation matches internal ledger entries against external PSP settlement files before releasing funds for seller payouts."
>

```mermaid
flowchart LR
    PayDB[("Internal Payment Events & Double-Entry Ledger")] --> Recon["Daily Three-Way Reconciliation Engine"]
    PSPFile[("PSP & Bank Settlement Reports (T+1)")] --> Recon

    Recon -->|"Matched (Settled Cash)"| Payout["Seller Payout Service (ACH / SEPA)"]
    Recon -->|"Timing Drift (23:59 UTC)"| Carry["Carry Forward to T+2"]
    Recon -->|"Hard Break / Mismatch"| Alert["Finance Ops Queue & PagerDuty"]

    Payout -->|"Append Debit Seller / Credit Bank"| PayDB
    Payout --> Bank["Payout Provider / Bank Rails"]
```

</Whiteboard>

<CoachNote title="Why Reconciliation seals a Strong Hire in Payments interviews">

Even if your online state machine has 99.999% correctness, real-world banking includes **asynchronous chargebacks, FX rounding, and partial captures**. Explaining **Three-Way Reconciliation** (Internal Orders ↔ Ledger ↔ External Bank Settlement) shows you understand how real fintech systems like Stripe and Uber Payments protect money.

</CoachNote>

---

## Phase 6: Wrap-up & Production Readiness (40–45 min)

<Dialogue speaker="interviewer" time="40:15">

We have a few minutes left. What security, multi-PSP resilience, and alerting measures would you ensure are live before taking real customer money?

</Dialogue>

<Dialogue speaker="candidate" time="40:45">

Four must-have production safeguards:

1. **Multi-PSP Smart Routing & Failover**:
   - Don't depend on a single PSP! If Stripe has a regional outage or elevated decline rate on European cards, our **PSP Adapter** can route new checkouts dynamically to **Adyen / Braintree**—improving both uptime and authorization approval rates.
2. **Pre-Authorization Fraud Screening**:
   - Run lightweight real-time risk checks (velocity limits per card/IP, device fingerprint, geo-mismatch, Radar/ML risk score) *before* calling the PSP to block card-testing bots!
3. **Strict Ledger Invariant Checks & Security**:
   - Run a continuous automated invariant query verifying `SUM(DEBIT) - SUM(CREDIT) == 0` across every `transaction_id`—any non-zero row is a **SEV-0 page**.
   - Verify HMAC signatures and replay timestamps on every incoming PSP webhook, encrypt PII at rest, and lock down `ledger_entries` with DB permissions revoking `UPDATE` and `DELETE` from application roles!
4. **Core Metrics**:
   - Payment authorization approval rate (sudden drop = PSP or fraud-rule bug!), `p99` checkout latency, stuck `PSP_PENDING` count, Outbox relay lag, and daily reconciliation match rate (target **99.99%+**).

</Dialogue>

<Dialogue speaker="interviewer" time="43:40">

Revoking `UPDATE` and `DELETE` at the DB role level on `ledger_entries` and monitoring authorization approval rate are killer production touches. Fantastic interview!

</Dialogue>

---

## Summary

### 1. Final Architecture Overview

A production payment platform prioritizes **financial correctness, strict idempotency, and auditability** on top of an ACID relational core:

- **PCI-Safe Ingestion**: Clients tokenize cards directly with the PSP; **Payment Service** stores amounts in **64-bit integer minor units (cents)** and enforces `UNIQUE` `Idempotency-Key` checks in **PostgreSQL (sync standby)**.
- **Crash-Safe State Machine**: External PSP calls execute outside DB transactions with our `payment_id` forwarded as the PSP's `Idempotency-Key`, backed by **signed webhooks + a stuck-payment recovery poller**.
- **Immutable Accounting & Messaging**: Every settled financial event atomically updates payment state, appends balanced **`DEBIT`/`CREDIT` rows** to an **append-only Double-Entry Ledger**, and writes to a **Transactional Outbox** relayed via CDC to Kafka.
- **Reconciliation & Payouts**: A daily **Three-Way Reconciliation Engine** matches internal events, ledger rows, and external PSP settlement reports before releasing settled balances for seller payouts.

### 2. Key Trade-offs Matrix

| Decision | Options Considered | Chosen Approach | Why |
| :--- | :--- | :--- | :--- |
| **Core Database** | NoSQL (Cassandra/Dynamo) vs. ACID PostgreSQL | **PostgreSQL (Sync Standby)** | 200 peak TPS fits easily; gives strict ACID transactions, `UNIQUE` idempotency, and atomic balanced ledger writes. |
| **Balance Accounting** | Mutable `balance += x` column vs. Append-Only Double-Entry Ledger | **Append-Only Double-Entry Ledger (+ Materialized Balance)** | Every cent is auditable, reversible via compensating entries, and mathematically verifiable (`SUM(DEBIT) == SUM(CREDIT)`). |
| **Event Publishing** | Dual write (DB + Kafka) vs. Transactional Outbox + CDC | **Transactional Outbox + Debezium CDC** | Eliminates silent drift where a buyer is charged but Order Fulfillment never receives the event. |
| **Ambiguous PSP Timeouts** | Immediately mark `FAILED` vs. `PSP_PENDING` + Webhook + Poller | **`PSP_PENDING` + Webhook + Idempotent Poller** | Prevents double-charging a customer when our server crashes after the PSP already charged the card. |
| **Card Security** | Process raw PAN on backend vs. Client-Side PSP Tokenization | **Client-Side PSP Tokenization** | Keeps raw card numbers out of our servers, dramatically shrinking PCI-DSS compliance scope and breach risk. |

### 3. Reusable Design Patterns

1. **Dual-Boundary Idempotency**: Enforce idempotency keys *both* on incoming API requests (DB `UNIQUE` + payload hash) and outgoing third-party calls (forwarding stable keys to PSPs).
2. **Append-Only Double-Entry Ledger**: Standard blueprint for any system tracking money, credits, loyalty points, or inventory—never overwrite history; always append reversing entries.
3. **Transactional Outbox + Idempotent Consumers**: Atomic DB-to-Kafka consistency without expensive distributed two-phase commits (2PC).
4. **Three-Way Reconciliation**: Always pair online transactional systems that talk to external financial rails with an automated offline reconciliation safety net.

### 4. Common Pitfalls & Interview Red Flags

- **Using `FLOAT` or `DOUBLE` for money**: Introduces binary floating-point rounding bugs; always use integer minor units (`cents`) + ISO `currency` code.
- **Updating a mutable `balance` column without a ledger**: Leaves zero audit trail when disputes or bugs occur.
- **Holding a DB transaction open while calling Stripe**: Exhausts connections and triggers timeouts/deadlocks.
- **Marking a timed-out PSP call as `FAILED` immediately**: Causes double charges when the user retries while the first charge actually succeeded at Stripe!
- **Skipping Reconciliation**: Assuming online webhooks will never miss an edge case like bank chargebacks or FX adjustments.

### 5. Useful English Phrases from This Interview

- *"At 200 peak TPS, this isn't a throughput problem—it's a distributed correctness and financial auditability problem, which makes ACID PostgreSQL the clear choice."*
- *"We always represent money in 64-bit integer minor units paired with an ISO currency code—never floating-point numbers."*
- *"Every financial movement writes balanced debit and credit entries to an append-only ledger; refunds never mutate history, they append reversing entries."*
- *"If our pod crashes after Stripe charges the card, our webhook receiver and stuck-payment poller resolve `PSP_PENDING` safely using the exact same PSP idempotency key."*
- *"Automated daily three-way reconciliation against external bank settlement files is our ultimate guarantee that every single cent balances."*
