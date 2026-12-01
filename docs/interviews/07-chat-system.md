# 07. Design a Real-Time Chat System (WhatsApp / Discord)

> **Prompt:** *"Design a real-time messaging platform like WhatsApp or Discord that supports 1-on-1 chats, group chats, online presence indicators, delivery receipts, and message history sync across multiple devices."*

<PracticeBar
  difficulty="Hard"
  level="Senior / Staff (L5–L6)"
  duration="45 min"
  :topics="[
    'WebSocket Gateways & Stateful Routing',
    'Message Ordering & Per-Channel Seq IDs',
    'At-Least-Once + Client Idempotency',
    'Offline Push & Multi-Device Sync',
    'Group Chat Fan-Out (Small vs. Large)',
    'Presence & Heartbeat Storm Prevention'
  ]"
/>

---

## Phase 1: Clarify Requirements & Scope (0–5 min)

<Dialogue speaker="interviewer" time="00:00">

Thanks for joining! Today let's design a real-time chat system—something along the lines of WhatsApp or Discord. How would you like to scope it?

</Dialogue>

<Dialogue speaker="candidate" time="00:30">

Excited to tackle this—stateful real-time connections introduce very different scaling challenges from stateless HTTP APIs. Let me clarify requirements first.

On **functional requirements**:
1. **1-on-1 messaging** with real-time delivery and **sent / delivered / read** receipts.
2. **Group chats**: Are we supporting typical small groups (up to ~500 members like WhatsApp), or massive Discord-style channels with 100K+ members?
3. **Online presence** (online / last seen) and **multi-device support** (e.g., phone + desktop web open simultaneously).
4. **Persistent message history** stored in the cloud (searchable/scrollable on new devices) and **media attachments** (images/voice notes).
5. Should we treat voice/video calling and end-to-end encryption key exchange (Signal protocol) as out of scope or touch on E2EE briefly?

</Dialogue>

<Dialogue speaker="interviewer" time="02:00">

Focus on **1-on-1** and **group chats up to 500 members** (we can briefly discuss massive groups as a follow-up), **multi-device sync**, **delivery/read receipts**, **online presence**, and **persistent history**. Skip voice/video calls, and just note where E2EE fits conceptually without designing the cryptography.

</Dialogue>

<Dialogue speaker="candidate" time="02:40">

Got it. And on the **non-functional side**:
- Scale: Say **50 million DAU** sending **tens of billions of messages/day**?
- Latency: Real-time delivery under **100–200 ms** when both users are online?
- Reliability & Ordering: **Zero lost messages**, **strict causal ordering within a conversation**, and **no duplicate bubbles** even on flaky mobile networks?

</Dialogue>

<Dialogue speaker="interviewer" time="03:30">

Spot on—plan for **50M DAU**, **10M peak concurrent WebSocket connections**, **50 billion messages/day**, **< 200 ms p99** online delivery, and **strict per-conversation ordering** with zero dropped or duplicated messages.

</Dialogue>

<Dialogue speaker="candidate" time="04:05">

Great constraints. Here's my plan:
1. Quick **connection, throughput, and storage math**.
2. **Protocol choice** (WebSocket vs. Long Polling) & **data model**.
3. **High-level stateful architecture** (`Whiteboard v1`).
4. **Deep dives** into **stateful routing & ordering/idempotency**, **group chat fan-out & offline sync**, and **presence without heartbeat storms**.
5. **Production ops & wrap-up**.

</Dialogue>

<CoachNote title="Why '10M concurrent connections' is the anchor metric">

Unlike stateless REST apps where QPS dominates, chat systems are constrained by **persistent socket memory, stateful connection-to-server routing, and mobile reconnect storms**. Asking for concurrent connections immediately shapes the gateway tier.

</CoachNote>

---

## Phase 2: Back-of-the-Envelope Estimation (5–10 min)

<Dialogue speaker="candidate" time="05:00">

Let's size connections, throughput, and storage:

- **Concurrent WebSocket Fleet**:
  - **10M concurrent open sockets**.
  - A tuned Linux box (Go/Erlang/Rust/Netty with `epoll`) holds **~100K–200K idle/active WebSockets** comfortably (~10–20 KB kernel + app buffer per socket ≈ 2–4 GB RAM).
  - Using a conservative **100K connections/server** for headroom → **~100–120 Chat Gateway servers** globally.
- **Message Throughput**:
  - `50B messages/day / 100,000` ≈ **500,000 messages/sec** average, **~1.5M messages/sec** peak!
- **Message Storage**:
  - Average text message + metadata ≈ **200 bytes**:
    `50B/day × 200 bytes` = **10 TB/day** → **~3.6 PB/year** (mostly append-only writes and recent-range reads!).
  - Media attachments (images/video) are uploaded separately to **S3 + CDN** via pre-signed URLs—only a tiny URL/hash sits in the message row.

Key architectural takeaways:
1. **Stateful Chat Gateways** must be separated from **Stateless Messaging Services** so business logic can scale and deploy independently without dropping millions of open sockets.
2. **1.5M write QPS + 10 TB/day append-only time-range reads** is a textbook workload for a **Wide-Column LSM-Tree store** like **Cassandra / ScyllaDB / HBase** (Discord famously runs ScyllaDB!).

</Dialogue>

<Dialogue speaker="interviewer" time="08:45">

Spot on—separating stateful WebSocket edge gateways from stateless logic and picking an LSM-Tree wide-column store for 1.5M msg/sec writes is the exact right intuition. Let's look at the protocol and schema.

</Dialogue>

---

## Phase 3: Protocol & Data Model (10–15 min)

<Dialogue speaker="candidate" time="09:30">

### Transport Protocol: Persistent WebSocket (over TLS)
- HTTP Polling wastes battery and adds latency; Server-Sent Events (SSE) are unidirectional (server→client only).
- **WebSockets** give us full-duplex, low-overhead framing for messages, typing indicators, receipts, and heartbeats over a single persistent TCP/TLS connection per device.
- *(Non-real-time actions like login, profile fetch, media upload, and scrolling older history still use normal stateless HTTPS REST APIs!)*

### Data Model: Unified `channel_id` for 1-on-1 and Group Chats
Treat every 1-on-1 DM and every Group Chat uniformly as a **`channel`** (`channel_id`). That keeps storage, ordering, and multi-device sync completely unified!

```sql
-- 1. Messages Table (Cassandra / ScyllaDB)
-- Partition Key: (channel_id, bucket_month) -> prevents unbounded partition growth!
-- Clustering Key: message_id DESC -> fast "fetch latest 50 messages" range scan!
Table: messages
-------------------------------------------------------------------
channel_id        BIGINT
bucket_month      INT          -- e.g. 202612 (keeps partitions < 100MB)
message_id        BIGINT       -- Time-sortable Snowflake / per-channel seq
sender_id         BIGINT
client_msg_id     UUID         -- Client-generated idempotency token
content           TEXT         -- (or E2EE ciphertext blob)
media_ref         VARCHAR(255)
created_at        TIMESTAMP
PRIMARY KEY ((channel_id, bucket_month), message_id)

-- 2. Channel Membership & Read Cursors (Sharded PG or DynamoDB)
Table: channel_members
-------------------------------------------------------------------
channel_id        BIGINT
user_id           BIGINT
last_read_msg_id  BIGINT       -- Drives unread badges & read receipts
role              ENUM('MEMBER', 'ADMIN')
PRIMARY KEY (channel_id, user_id)

-- 3. User Inbox / Sync Index (For multi-device catch-up)
-- Maps (user_id) -> list of channels with latest_msg_id
```

Notice the **composite partition key `(channel_id, bucket_month)`** in Cassandra/ScyllaDB: without time bucketing, an active 500-person group chat running for 5 years creates a multi-gigabyte hot partition that degrades LSM compaction!

</Dialogue>

<Dialogue speaker="interviewer" time="13:45">

Calling out time-bucketing (`bucket_month`) to prevent unbounded wide-column partitions is a great catch. Sketch out the high-level architecture next.

</Dialogue>

---

## Phase 4: High-Level Architecture (15–25 min)

<Dialogue speaker="candidate" time="14:30">

Let me draw **Whiteboard v1** showing how Alice (on Gateway 1) sends a message to Bob (connected on Gateway 2—plus Bob's offline tablet).

</Dialogue>

<Whiteboard
  version="Whiteboard v1"
  title="Baseline Real-Time Chat Architecture (Stateful Gateways + Session Registry)"
  caption="Clients hold WebSockets to Chat Gateways; a Redis Session Registry maps each online user/device to its gateway host for cross-node routing."
>

```mermaid
flowchart LR
    Alice["Alice (Phone)"] <-->|"WebSocket"| GW1["Chat Gateway 1"]
    GW1 -->|"1. Send msg"| MsgSvc["Messaging Service (Stateless)"]
    MsgSvc -->|"2. Persist"| MsgDB[("ScyllaDB / Cassandra (Messages)")]
    MsgSvc -->|"3. Lookup Bob's active devices"| SessReg[("Redis Session Registry")]
    MsgSvc -->|"4. Route via internal RPC / PubSub"| GW2["Chat Gateway 2"]
    GW2 -->|"5. WebSocket Push"| Bob["Bob (Desktop - Online)"]
    MsgSvc -.->|"5b. Offline Device"| Push["Push Service (APNs / FCM)"]
```

</Whiteboard>

<Dialogue speaker="candidate" time="17:30">

Walking through Alice sending *"Hey Bob!"* to Bob:
1. Alice's phone generates a client UUID `client_msg_id`, immediately renders the message optimistically with a "sending" clock icon, and sends it over her WebSocket to **Chat Gateway 1**.
2. **Gateway 1** forwards the message to the stateless **Messaging Service** over internal gRPC.
3. **Messaging Service** assigns a server-generated `message_id`, persists the message durably to **ScyllaDB**, and sends a **`SENT` ACK** back to Alice's phone (updating her UI to a single checkmark).
4. **Messaging Service** looks up Bob's active sessions in the **Redis Session Registry** (`user:bob -> [{device_1: gw-2}, {device_2: offline}]`) and also Alice's *other* online devices (like Alice's laptop!) so all devices stay in sync.
5. For Bob's online desktop on **Gateway 2**, it pushes the message to Gateway 2 (via direct gRPC or a per-gateway Kafka/Redis channel), which delivers it over Bob's WebSocket in <100 ms. Once Bob's client receives it, it ACKs back → Alice sees **Delivered (double checkmark)**.
6. For Bob's offline phone, it fires an async wakeup notification via **APNs / FCM**.

Does this v1 flow look solid before we stress-test ordering, flaky mobile retries, group chats, and presence storms?

</Dialogue>

<Dialogue speaker="interviewer" time="20:15">

Very clean baseline. Let's dive into three critical areas:
1. **Ordering & Exactly-Once UX**: What if Alice sends 3 messages rapidly on spotty subway Wi-Fi and retries message 2—how do we ensure **exact order** and **no duplicates**?
2. **Group Chats**: How does fan-out work for a 500-person group—and what changes if someone later asks for a 100K-member Discord server?
3. **Online Presence**: With 10M online users, if everyone sends heartbeats every 5 seconds and broadcasts online/offline status to 500 friends, won't presence traffic drown out actual chat messages?

</Dialogue>

---

## Phase 5: Deep Dives & Bottlenecks (25–40 min)

### Deep Dive 1: Strict Ordering, Idempotency & Multi-Device Catch-Up

<Dialogue speaker="candidate" time="21:15">

Spotty mobile networks break naive chat apps constantly. We solve this cleanly with three guarantees:

**1. No Duplicate Bubbles (Idempotency via `client_msg_id`)**
- Suppose Alice sends `client_msg_id = uuid_123`, the server persists it, *but* the `SENT` ACK drops in the subway tunnel. Alice's phone retries `uuid_123` 3 seconds later.
- Before inserting into ScyllaDB, the Messaging Service checks a short-TTL **Redis deduplication cache** (`SET dedup:{channel_id}:{client_msg_id} {message_id} NX EX 3600`).
- On retry, Redis immediately returns the original `message_id`, and the server re-sends the `SENT` ACK without persisting or pushing a duplicate!

**2. Strict Per-Channel Ordering**
- Relying on client wall clocks is broken (phones have skewed clocks). Even standard Snowflake IDs across different Messaging Service nodes can have ~1–5 ms NTP skew between two rapid concurrent messages in the same chat!
- **Fix — Partitioned Sequencing by `channel_id`**: Route all writes for a given `channel_id` consistently to a single **Channel Partition / Actor** (or use a lightweight Redis `INCR seq:{channel_id}` / Kafka partition keyed by `channel_id`) that assigns a **strictly monotonic per-channel `seq_id`** (`101, 102, 103...`) alongside the timestamp!
- Every participant's client renders messages strictly sorted by `seq_id`—so Alice and Bob are **100% guaranteed to see the exact same order**, AND a client immediately detects a gap (e.g., got `seq 105` while last seen was `102`) and fetches the missing range `103..104` via REST (`GET /channels/{id}/messages?after_seq=102`)!

**3. Multi-Device & Offline Catch-Up**
- Each device stores its own local `last_synced_seq` per channel in SQLite.
- When Bob's phone wakes up from airplane mode and reconnects its WebSocket, it sends a lightweight sync handshake (`GET /sync?since_ts=...`), pulls every channel where `latest_seq > local_seq`, and fetches missed messages cleanly in order.

</Dialogue>

<CoachNote title="Why 'Gap Detection with Per-Channel seq_id' is a Staff-level insight">

Timestamps alone never tell a mobile client *"did I miss a WebSocket packet while switching from Wi-Fi to 5G?"* A strictly contiguous per-channel **`seq_id`** (`101, 102, 103`) gives clients automatic gap detection and self-healing sync!

</CoachNote>

### Deep Dive 2: Group Chat Fan-Out (500-Member vs. 100K-Member Channels)

<Dialogue speaker="interviewer" time="27:00">

Awesome explanation on `seq_id` gap detection. Now walk me through a **500-person group chat**—and briefly contrast what changes for a **100,000-person Discord channel**.

</Dialogue>

<Dialogue speaker="candidate" time="27:45">

This mirrors the classic Push vs. Pull trade-off, applied to real-time sockets:

**1. Small/Medium Groups (`<= 500` members — WhatsApp / Slack channels)**
- **Write once to storage**: The message is stored **only once** in `messages` under the group's `channel_id` (never duplicated 500 times in the DB!).
- **Fan-out on Delivery**:
  - Messaging Service publishes `{channel_id, message_id, sender_id}` to a **Delivery Fan-Out Worker** (via Kafka).
  - The worker fetches the 500 `member_ids` (cached in Redis), batch-queries the **Session Registry** (`MGET`) to see which members are online and which Chat Gateways host them.
  - **Crucial Gateway Batching Optimization**: Suppose 200 online members sit across 40 Gateways (~5 members per gateway). Instead of sending 200 separate RPCs, we send **40 batched RPCs** (1 per gateway carrying `[msg, [conn_id_1..conn_id_5]]`), and the gateway fans out locally over its sockets!
  - Offline members get pushed via APNs/FCM (with smart collapsing/rate-limiting so a noisy group doesn't fire 50 notifications per minute).

**2. Massive Channels (`100K+` members — Discord / Twitch chat)**
- You **cannot** look up 100K users in Redis on every message!
- Instead, invert the routing using **Gateway-Level Topic Subscriptions (Pub/Sub)**:
  - Only users actively viewing that channel subscribe via their **Chat Gateway** to the channel's pub/sub shard (`channel_sub:{channel_id}`).
  - A Gateway with 2,000 users watching that channel holds **just 1 subscription** to the broker—it receives the message once and broadcasts it locally to those 2,000 open WebSockets!
  - Offline users don't receive push fan-out; they simply pull the latest 50 messages from ScyllaDB when they open the channel.

</Dialogue>

<Whiteboard
  version="Whiteboard v2"
  title="Sequenced Messaging, Batched Group Fan-Out & Multi-Device Sync"
  caption="Consistent channel partitioning guarantees monotonic seq_ids; batched per-gateway delivery minimizes cross-cluster RPCs."
>

```mermaid
flowchart TB
    Client["Sender Client (client_msg_id)"] --> GW1["Chat Gateway"]
    GW1 -->|"Hash by channel_id"| MsgSvc["Channel Sequencer / Messaging Service"]
    MsgSvc -->|"1. Dedup check"| Dedup[("Redis Dedup Cache")]
    MsgSvc -->|"2. Persist (seq_id)"| Scylla[("ScyllaDB (channel_id, month)")]
    MsgSvc -->|"3. Emit delivery event"| Kafka[["Kafka: msg_deliveries"]]

    Kafka --> Fanout["Fan-Out Router (Batch by Target Gateway)"]
    Fanout -->|"Lookup online devices"| Sess[("Redis Session Registry")]
    Fanout -->|"1 batched RPC per GW"| GW2["Target Chat Gateways"]
    Fanout -.->|"Offline members"| Push["APNs / FCM Push"]
    GW2 --> Recv["Recipient Online Devices"]
```

</Whiteboard>

### Deep Dive 3: Presence Service Without Heartbeat Storms

<Dialogue speaker="interviewer" time="33:15">

Now let's tackle presence! With **10 million concurrent users**, if everyone sends a heartbeat every 5 seconds and flips online/offline as they open/close their phone, how do you stop presence broadcasts from consuming 90% of your cluster bandwidth?

</Dialogue>

<Dialogue speaker="candidate" time="34:00">

Presence is notorious for generating **10x more traffic than actual messages** if designed naively! Here are four concrete techniques to tame it:

1. **Piggyback on Existing WebSockets + Coarse TTL (30–45s)**:
   - Don't send heartbeats every 5 seconds. Send lightweight WebSocket PING/PONG frames every **25–30 seconds** (and reset the timer whenever the user sends a real message).
   - Store `presence:{user_id} = {status: "online", last_seen: ts}` in a dedicated **Presence Redis Cluster** with a **60-second TTL**. If the client silently loses signal, the key auto-expires cleanly.
2. **Debounce Flapping (Grace Period)**:
   - Mobile users constantly switch apps or drop signal for 5 seconds. Wait **15–20 seconds** after a socket disconnects before broadcasting `offline`—if they reconnect within that grace window, emit **zero** presence events!
3. **Pull-on-View + Active-Chat Subscriptions (No Global Friend Broadcast!)**:
   - **Never** broadcast *"Alice came online"* to all 500 of Alice's contacts! 498 of them aren't even looking at Alice's chat right now.
   - Instead:
     - When Bob opens his chat list, his client does a single **batch `POST /presence/batch`** for the ~20 visible contacts on screen.
     - Only when Bob **actively opens his 1-on-1 chat screen with Alice** does Bob's gateway subscribe to `presence_updates:alice` (and unsubscribes when Bob leaves that screen!).
   - For large groups (>100 members), disable live per-member online dots altogether or show only an approximate online count.

</Dialogue>

<Whiteboard
  version="Whiteboard v3"
  title="Isolated Presence Subsystem & Connection Draining"
  caption="Presence runs isolated from messaging, using 30s heartbeats, disconnect debouncing, and on-screen pull/subscribe instead of global broadcasts."
>

```mermaid
flowchart LR
    Alice["Alice's Phone"] <-->|"30s WS Heartbeat"| GW1["Chat Gateway"]
    GW1 -->|"Refresh 60s TTL (Debounced)"| PresSvc["Presence Service"]
    PresSvc --> PresRedis[("Redis Presence Cluster")]

    Bob["Bob (Viewing Chat List)"] -->|"1. Batch Pull visible 20 contacts"| PresSvc
    Bob2["Bob (Inside Alice's Chat)"] <-->|"2. Subscribe ONLY while screen open"| GW2["Chat Gateway"]
    PresSvc -.->|"Status change to active viewers only"| GW2
```

</Whiteboard>

<CoachNote title="Why 'Active-Screen Subscriptions' beats global fan-out">

Broadcasting every online/offline transition to all friends scales as `O(N × avg_friends)` and floods mobile batteries. Switching to **batch pull for the chat list + subscribe only while viewing a chat** slashes presence fan-out by **>95%**!

</CoachNote>

---

## Phase 6: Wrap-up & Production Readiness (40–45 min)

<Dialogue speaker="interviewer" time="40:15">

We've got about four minutes left. What operational headaches happen when running 10M stateful WebSockets in production?

</Dialogue>

<Dialogue speaker="candidate" time="40:45">

Three real-world headaches I'd plan for from day one:

1. **Reconnect Thundering Herds (Gateway Deploys & Crashes)**:
   - If a Chat Gateway holding 100K WebSockets restarts (during a deploy or crash), all 100K phones immediately reconnect at the exact same millisecond—overwhelming Auth, Session Registry, and Sync endpoints!
   - **Fix**: During rolling deploys, **gradually drain connections** over 5–10 minutes (`CloseCode 1001` with a server-provided jittered reconnect delay), and enforce **exponential backoff + full jitter** on mobile clients.
2. **Where End-to-End Encryption (E2EE) Fits**:
   - In our architecture, E2EE (Signal Double Ratchet) lives cleanly in the **client layer**: `messages.content` simply stores opaque ciphertext bytes, while the server still routes by `channel_id`, sequences by `seq_id`, and pushes silent wakeups (the mobile OS decrypts the preview locally!).
3. **Key Operational Metrics**:
   - End-to-end message delivery latency (`p50/p99 < 200 ms`), active WebSocket count & memory per gateway, disconnect/reconnect rate, Kafka delivery consumer lag, ScyllaDB p99 write latency & partition size alerts, and push notification delivery rate.

</Dialogue>

<Dialogue speaker="interviewer" time="43:40">

Calling out connection draining with jittered reconnects and explaining how E2EE slots cleanly into the payload layer is top-notch. Awesome interview!

</Dialogue>

---

## Summary

### 1. Final Architecture Overview

A real-time chat platform separates **stateful WebSocket edge gateways** from **stateless messaging, sequencing, and presence services**:

- **Connection Layer**: ~100+ tuned **Chat Gateways** terminate persistent WebSockets (~100K sockets/host) and register active `(user_id, device_id) -> gateway_id` mappings in a **Redis Session Registry**.
- **Messaging & Storage**: Requests route by `channel_id` through a **Channel Sequencer** that deduplicates via `client_msg_id`, assigns a strictly monotonic per-channel **`seq_id`**, and persists to time-bucketed **ScyllaDB / Cassandra** (`PRIMARY KEY ((channel_id, bucket_month), message_id)`).
- **Delivery & Multi-Device Sync**: Messages fan out via **batched per-gateway RPCs** to online devices (including the sender's other devices) and via **APNs/FCM** to offline devices; clients detect gaps via `seq_id` and catch up cleanly after offline periods.
- **Presence**: Isolated **Presence Service** using 30s heartbeats, 15–20s disconnect debouncing, batch pulls for chat lists, and active-viewer-only subscriptions.

### 2. Key Trade-offs Matrix

| Decision | Options Considered | Chosen Approach | Why |
| :--- | :--- | :--- | :--- |
| **Client Transport** | Short Polling vs. Long Polling vs. SSE vs. WebSockets | **WebSockets (real-time) + HTTPS REST (history/media)** | Full-duplex low latency (<200 ms) for chat/receipts/heartbeats; standard REST for stateless uploads & history pagination. |
| **Message Database** | Relational DB vs. Wide-Column LSM (ScyllaDB/Cassandra) | **ScyllaDB/Cassandra with `(channel_id, bucket_month)`** | Handles 1.5M write QPS & 10 TB/day sequentially; time-bucketing prevents unbounded hot partitions in active groups. |
| **Message Ordering** | Client timestamps vs. Uncoordinated Snowflake vs. Per-Channel `seq_id` | **Per-Channel Monotonic `seq_id`** | Guarantees identical display order on all clients and enables automatic client-side gap detection. |
| **Group Delivery** | Per-user individual RPCs vs. Per-Gateway Batched Fan-Out vs. Pub/Sub | **Batched Fan-Out (<=500) / Gateway Pub-Sub (>10K)** | Minimizes cross-cluster RPC amplification for WhatsApp-sized groups and scales smoothly to mega-channels. |
| **Presence Updates** | Broadcast to all friends vs. Pull-on-List + Active-Chat Subscribe | **Pull-on-List + Active-Chat Subscribe + Debounce** | Cuts presence traffic by >95% and prevents mobile reconnect flapping from flooding the cluster. |

### 3. Reusable Design Patterns

1. **Stateful Edge + Stateless Core**: Keep long-lived socket state isolated in thin edge gateways so core business services remain stateless and independently deployable.
2. **Idempotent Client Token + Server Monotonic Sequence**: Combine client-generated `client_msg_id` (deduplication on retries) with server-assigned `seq_id` (strict ordering + gap detection).
3. **Time-Bucketed Wide-Column Partitions**: Pair an entity ID with a time bucket (`(channel_id, YYYYMM)`) in Cassandra/ScyllaDB to cap partition growth over multi-year lifespans.
4. **Jittered Connection Draining**: Whenever terminating stateful gateways (WebSockets, gRPC streams), stagger client disconnects with jittered backoff to avoid reconnect thundering herds.

### 4. Common Pitfalls & Interview Red Flags

- **Duplicating group messages 500 times in the database**: Always store a group message once under `channel_id` and fan out only delivery pointers.
- **Using client timestamps for message ordering**: Skewed phone clocks scramble conversations and can't detect missed packets.
- **Broadcasting presence changes to all friends**: Generates an order of magnitude more traffic than chat messages themselves.
- **Forgetting multi-device sync for the *sender***: If Alice sends from her phone, her open desktop browser must receive the message too!
- **Ignoring gateway deploys / reconnect storms**: Restarting a server with 100K sockets without jittered draining DDoSs your own backend.

### 5. Useful English Phrases from This Interview

- *"Unlike stateless HTTP APIs, a chat system's primary constraint is holding 10 million stateful sockets—so I'll separate thin stateful Chat Gateways from stateless Messaging Services."*
- *"Adding `bucket_month` to the Cassandra partition key prevents an active 500-person group from growing into an unbounded multi-gigabyte partition."*
- *"A strictly monotonic per-channel `seq_id` guarantees identical ordering across devices and lets clients immediately detect packet gaps."*
- *"Broadcasting online status to all 500 friends wastes massive bandwidth—instead, we batch-pull visible rows and only subscribe while a chat screen is actively open."*
- *"During rolling gateway deploys, we drain connections gradually with jittered reconnect delays to prevent a 100K-client thundering herd."*
