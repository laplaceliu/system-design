# 04. Design Cloud File Storage (Dropbox)

> **Prompt:** *"Design a cloud file storage and synchronization service like Dropbox or Google Drive that lets users upload, download, version, and automatically sync files across multiple devices."*

<PracticeBar
  difficulty="Medium"
  level="Senior (L5)"
  duration="45 min"
  :topics="[
    'Chunked Uploads & Resumability',
    'Content-Addressable Deduplication',
    'Metadata vs. Blob Separation',
    'Real-Time Device Sync',
    'Optimistic Concurrency & Conflicts',
    'Pre-Signed URLs & CDN'
  ]"
/>

---

## Phase 1: Clarify Requirements & Scope (0–5 min)

<Dialogue speaker="interviewer" time="00:00">

Thanks for being here! Today I'd like you to design a cloud file storage and syncing service—think Dropbox or Google Drive. How would you like to scope the problem?

</Dialogue>

<Dialogue speaker="candidate" time="00:30">

Great problem—there's a rich interplay between large blob transfers, metadata consistency, and multi-device sync. Let me narrow down the scope with a few clarifying questions.

On **functional requirements**:
1. Users can **upload, download, update, and delete** files and folders.
2. Changes made on one device should **automatically sync** to the user's other online devices (laptop, phone, desktop).
3. Do we need **file version history** (rolling back to earlier versions) and **sharing** with other users?
4. Should we treat real-time collaborative text editing (like Google Docs OT/CRDT) as out of scope and focus on **file-level sync**?

</Dialogue>

<Dialogue speaker="interviewer" time="01:50">

Yes—definitely keep collaborative live-doc editing out of scope. Focus on file-level upload, download, multi-device automatic sync, basic version history, and folder/file sharing. Support large files too—say up to **10 GB** per file.

</Dialogue>

<Dialogue speaker="candidate" time="02:30">

Got it—10 GB files immediately tell us naive single-POST uploads won't work! On the **non-functional side**:
- What scale are we designing for (DAU, total storage)?
- How critical is **durability** vs. **sync latency**? I assume zero data loss once an upload is acknowledged, and sync notifications arriving within a few seconds?
- Should we optimize **bandwidth efficiency** when users make small edits to big files or upload duplicate files?

</Dialogue>

<Dialogue speaker="interviewer" time="03:20">

Assume **50 million DAU**, **10 million daily active uploads/edits**, **11 nines of durability** for stored blobs, and **2–5 seconds sync latency** across online devices. Bandwidth efficiency matters a lot—nobody wants to re-upload a 2 GB file because they changed one slide.

</Dialogue>

<Dialogue speaker="candidate" time="04:00">

Crystal clear. Here is my roadmap:
1. Quick **capacity and bandwidth estimation**.
2. **Core API & metadata schema** (separating metadata from binary blocks).
3. **High-level architecture** (`Whiteboard v1`) with pre-signed object storage transfers.
4. **Deep dives** into **chunking & deduplication**, **multi-device real-time sync**, and **offline edit conflict resolution**.
5. **Production ops & wrap-up**.

</Dialogue>

<CoachNote title="Spotting the 10 GB constraint immediately">

As soon as the interviewer mentions *"up to 10 GB files"* and *"changed one slide"*, the candidate connects the dots to **client-side chunking + delta sync + resumable uploads**. Calling out that implication right in Phase 1 sets up the entire architecture naturally.

</CoachNote>

---

## Phase 2: Back-of-the-Envelope Estimation (5–10 min)

<Dialogue speaker="candidate" time="05:00">

Let's run quick order-of-magnitude numbers:

- **Upload / Sync Write QPS**: `10M file uploads/edits per day / 100,000` ≈ **100 file mutations/sec** average, **300–500/sec** peak.
- **Chunk QPS**: If an average modified file touches ~5 chunks (say 4 MB each), that's roughly **1,500–2,500 chunk uploads/sec** at peak.
- **Metadata Read/Sync QPS**: With 50M DAU polling/syncing metadata (e.g., 20 metadata operations/day/user) → **10,000 metadata QPS** average, **30,000 QPS** peak.
- **Storage Growth**: Suppose the average daily upload adds 5 MB of *unique* data after deduplication:
  `10M × 5 MB` = **50 TB/day** → **~18 PB/year** of raw blob storage.
- **Metadata Storage**: Suppose 500M total users × 1,000 files each = 500B files × ~500 bytes metadata ≈ **250 TB** of metadata (far smaller than petabytes of blobs, but big enough to shard!).

Key takeaways:
1. **Never proxy petabytes of file bytes through application servers**—clients should upload/download binary chunks **directly to/from Object Storage (S3) via Pre-Signed URLs** (and CDN for hot shared downloads).
2. **Strict separation of Metadata Service (strong ACID) and Block Storage (immutable S3 blobs)** lets us scale each independently.

</Dialogue>

<Dialogue speaker="interviewer" time="08:30">

Separating control-plane metadata from data-plane block transfers is crucial here. Let's look at the data model and API.

</Dialogue>

---

## Phase 3: API & Data Model (10–15 min)

<Dialogue speaker="candidate" time="09:15">

### Data Model: Separating Files, Versions, and Chunks
Why use a **Relational DB (sharded PostgreSQL / MySQL)** for metadata? Because directory trees, file versions, sharing ACLs, and atomic *"commit new version only if parent_version == v4"* checks benefit massively from **ACID transactions and strong consistency**. Meanwhile, immutable 4 MB binary chunks live in **Amazon S3** keyed by their **SHA-256 content hash** (`Content-Addressable Storage`).

```sql
-- 1. Logical file/folder entry (sharded by namespace_id / workspace_id)
Table: files
-----------------------------------------------------------
file_id           BIGINT        PRIMARY KEY
namespace_id      BIGINT        NOT NULL  -- personal or shared folder root
parent_folder_id  BIGINT        NULL
name              VARCHAR(255)  NOT NULL
current_rev       INT           NOT NULL  -- monotonic revision for OCC
is_deleted        BOOLEAN       DEFAULT FALSE
updated_at        TIMESTAMP

-- 2. Immutable file revisions (enables version history & rollback!)
Table: file_revisions
-----------------------------------------------------------
revision_id       BIGINT        PRIMARY KEY
file_id           BIGINT        NOT NULL
rev_number        INT           NOT NULL
size_bytes        BIGINT        NOT NULL
chunk_hashes      JSONB         NOT NULL  -- ordered list: ["sha256_a", "sha256_b", ...]
created_by        BIGINT        NOT NULL
created_at        TIMESTAMP

-- 3. Content-addressable chunk registry
Table: chunks
-----------------------------------------------------------
chunk_hash        CHAR(64)      PRIMARY KEY  -- SHA-256
s3_key            VARCHAR(255)  NOT NULL
size_bytes        INT           NOT NULL
ref_count         BIGINT        NOT NULL     -- or GC sweep mark
```

### Core API Flow (3-Step Chunked Upload)
1. **Plan Upload / Deduplicate**:
   `POST /api/v1/files/{file_id}/upload-plan`
   Body: `{ "expected_rev": 4, "chunk_hashes": ["h1", "h2", "h3"] }`
   Response: Returns `missing_chunks: ["h2"]` with **short-lived S3 Pre-Signed PUT URLs** (only for chunks not already in our store!).
2. **Direct Chunk Upload**:
   Client `PUT`s chunk `h2` directly to S3 in parallel (with resumable retries if Wi-Fi drops).
3. **Commit Revision**:
   `POST /api/v1/files/{file_id}/commit`
   Body: `{ "expected_rev": 4, "chunk_hashes": ["h1", "h2", "h3"] }`
   Metadata service verifies all chunks exist in S3, runs an atomic conditional update (`WHERE current_rev = 4`), bumps `current_rev` to `5`, and emits a sync event!

</Dialogue>

<Dialogue speaker="interviewer" time="13:30">

That 3-step upload plan + direct S3 PUT + atomic commit is super clean. Go ahead and sketch the end-to-end architecture.

</Dialogue>

---

## Phase 4: High-Level Architecture (15–25 min)

<Dialogue speaker="candidate" time="14:30">

Let me draw **Whiteboard v1** showing how the desktop/mobile client, Metadata Service, Object Storage, and Sync Notification pipeline fit together.

</Dialogue>

<Whiteboard
  version="Whiteboard v1"
  title="Baseline Cloud File Storage & Sync Architecture"
  caption="Clients split files into chunks locally, upload missing chunks directly to S3 via pre-signed URLs, commit metadata atomically, and notify peer devices."
>

```mermaid
flowchart TB
    DevA["Device A (Desktop Sync Client)"] -->|"1. Upload Plan & Commit"| API["API Gateway / Metadata Service"]
    DevA -->|"2. Direct PUT missing chunks"| S3[("Object Storage (S3 - Content-Addressable Chunks)")]

    API --> MetaDB[("Sharded Metadata DB (PostgreSQL)")]
    API -->|"3. Publish file_changed"| MQ[["Kafka: sync_events"]]

    MQ --> Notify["Notification / Sync Gateway (Long Poll / WebSocket)"]
    Notify -->|"4. Push delta cursor"| DevB["Device B (Laptop / Phone)"]
    DevB -->|"5. Fetch metadata delta"| API
    DevB -->|"6. Download changed chunks"| CDN["CDN / S3 Pre-Signed GET"]
    S3 --> CDN
```

</Whiteboard>

<Dialogue speaker="candidate" time="17:30">

Let's walk through a real edit from **Device A** syncing to **Device B**:
1. Device A's local **File Watcher** detects a saved file, splits it into chunks, and hashes each chunk (`SHA-256`).
2. Device A calls `/upload-plan`. Say only 1 out of 50 chunks changed—the server sees the other 49 hashes already exist and returns a single S3 pre-signed URL for just the 1 changed chunk.
3. Device A uploads that 1 chunk straight to **S3** (compressed + encrypted in transit/at rest).
4. Device A calls `/commit`. The **Metadata Service** atomically writes `file_revisions` (rev 5), updates `files.current_rev = 5`, and appends a `file_changed` event to **Kafka** (using a Transactional Outbox so DB and event stay consistent).
5. The **Sync Gateway** pushes a tiny wakeup ping to Device B over a persistent WebSocket / HTTP long-poll connection.
6. Device B fetches the metadata delta since its last `sync_cursor`, compares the new `chunk_hashes` against its local file, downloads **only the 1 missing chunk** from S3/CDN, and reassembles the file atomically on disk!

How does this v1 look before we dive into chunking boundaries, deduplication edge cases, and offline conflicts?

</Dialogue>

<Dialogue speaker="interviewer" time="20:15">

Really crisp end-to-end flow. Let's push deeper on three places where cloud storage gets tricky:
1. If I insert **10 bytes at the very beginning** of a 1 GB file, doesn't fixed 4 MB chunking shift every single byte and invalidate all 250 chunks?
2. How does **syncing work reliably** when Device B was offline on an airplane for 6 hours?
3. What if both Device A and Device B edit the same file offline and reconnect at the same time?

</Dialogue>

---

## Phase 5: Deep Dives & Bottlenecks (25–40 min)

### Deep Dive 1: Content-Defined Chunking (CDC) & Deduplication Security

<Dialogue speaker="candidate" time="21:15">

That 10-byte-insertion question is a classic trap for fixed-size chunking!

**Why Fixed 4 MB Chunking Fails on Insertions**
If you slice at offsets `[0..4MB]`, `[4MB..8MB]`, inserting 10 bytes at offset 0 shifts every boundary by 10 bytes—so all 250 chunk hashes change, forcing a full 1 GB re-upload!

**Solution: Content-Defined Chunking (Rabin Fingerprinting / FastCDC)**
- Instead of cutting at fixed byte offsets, the client slides a small rolling-hash window (say 48 bytes) across the file and sets a **chunk boundary whenever `rolling_hash(window) % 4MB == 0`** (clamped between a min size of 1 MB and max size of 8 MB).
- Now, if you insert 10 bytes at the beginning of a 1 GB file, **only the first chunk changes**—after that, the rolling window hits the exact same content-defined boundary as before, so the remaining **249 chunks keep identical SHA-256 hashes** and need zero bytes uploaded!

**Bonus Security Nuance on Global Deduplication**:
- If we deduplicate chunks *globally across all users*, an attacker could probe whether someone else owns a sensitive document by checking if `/upload-plan` skips uploading its chunk hash (*side-channel existence oracle*).
- Two clean defenses:
  1. **Per-account / per-organization dedup** (salted hash `HMAC(tenant_key, chunk)`): saves space across a user's versions and company shared folders with zero cross-tenant leakage.
  2. Or for global dedup, require **Proof-of-Ownership** (ask client to return a random slice hash of the chunk) before trusting they possess it. For enterprise cloud storage, **per-tenant/workspace dedup** is usually the cleanest security/cost sweet spot.

</Dialogue>

<CoachNote title="Content-Defined Chunking + Dedup Security = Staff-level bonus">

Almost every candidate knows "split files into 4 MB chunks." Knowing **why fixed chunks break on byte insertions** and invoking **Content-Defined Chunking (Rabin / FastCDC)** immediately distinguishes someone who truly understands Dropbox/rsync mechanics.

</CoachNote>

### Deep Dive 2: Reliable Multi-Device Sync (Push + Cursor Pull)

<Dialogue speaker="interviewer" time="26:30">

Great answer on FastCDC. Now walk me through Device B being offline on a 6-hour flight—how do we guarantee Device B never misses a single rename, move, or delete?

</Dialogue>

<Dialogue speaker="candidate" time="27:15">

Never rely on push notifications alone for correctness—WebSockets drop all the time and ephemeral pushes get lost while a device sleeps!

Instead, we use a **Cursor-Based Sync Log (Pull for Correctness, Push for Low Latency)**:

1. **Per-Namespace Monotonic Sync Log**:
   - Every mutation inside a user's workspace (or shared folder `namespace_id`) writes an entry to a `change_log` table with a strictly increasing **`seq_id`** (`(namespace_id, seq_id, file_id, rev_number, op_type)`), committed in the **exact same database transaction** as the file update.
2. **Local Device Cursor**:
   - Device B persists its last synced `seq_id` (say `seq_id = 420`) in its local SQLite database.
3. **Two Trigger Paths (Same Sync API!)**:
   - **Online**: The Sync Gateway sends a lightweight ping (`"namespace 99 has changes"`) over WebSocket / HTTP Long Polling (Dropbox famously uses Long Polling to traverse corporate firewalls cleanly). Device B immediately calls `GET /api/v1/sync/delta?cursor=420&limit=500`.
   - **Reconnecting after a 6-hour flight**: Device B automatically calls the exact same `GET /api/v1/sync/delta?cursor=420` on reconnect and pages through every change up to `seq_id = 485` in order!
   - If the device has been offline for months and falls behind log retention, the server returns `reset_required: true` and Device B runs a clean metadata tree reconciliation.

</Dialogue>

<Whiteboard
  version="Whiteboard v2"
  title="Reliable Sync Engine: Transactional Change Log + Push-Triggered Cursor Pull"
  caption="WebSocket/Long-Poll is strictly a low-latency wakeup signal; the monotonic change_log guarantees lossless catch-up after offline periods."
>

```mermaid
flowchart LR
    MetaSvc["Metadata Service"] -->|"Single ACID Tx"| DB[("PostgreSQL: files + file_revisions + change_log")]
    DB -->|"CDC / Outbox"| Kafka[["Kafka: namespace_updates"]]
    Kafka --> SyncGW["Sync Gateway (Long Poll / WebSocket)"]
    SyncGW -.->|"1. Wakeup ping only"| DevB["Device B (Local SQLite cursor=420)"]
    DevB -->|"2. GET /sync/delta?cursor=420"| MetaSvc
    MetaSvc -->|"3. Return ordered deltas 421..485"| DevB
```

</Whiteboard>

### Deep Dive 3: Offline Conflicts, Garbage Collection & Sharding

<Dialogue speaker="interviewer" time="32:30">

Now what happens when both Device A and Device B are offline, both edit `budget.xlsx` (starting from `rev = 4`), and then both come back online and try to sync?

</Dialogue>

<Dialogue speaker="candidate" time="33:15">

We protect against silent overwrites using **Optimistic Concurrency Control (OCC)** on `current_rev`:

1. Device A reconnects first and sends `POST /commit` with `expected_rev = 4`.
   The Metadata DB runs:
   `UPDATE files SET current_rev = 5 WHERE file_id = X AND current_rev = 4;`
   1 row updated → **Device A succeeds!**
2. Five seconds later, Device B reconnects and sends `POST /commit` also with `expected_rev = 4`.
   The conditional `UPDATE` matches **0 rows** because `current_rev` is already `5` → Server returns **`409 Conflict`** along with the latest rev 5 metadata.
3. **Never silently overwrite a user's work!** Just like Dropbox, Device B's client handles `409 Conflict` automatically by:
   - Pulling rev 5 as `budget.xlsx`, AND
   - Saving Device B's local edits as a sibling file: **`budget (Device B's conflicted copy 2026-12-01).xlsx`** and uploading it as a brand-new `file_id`!
   Both versions are 100% preserved, and the user decides how to merge them.

And two quick operational details on **Storage Sharding & Chunk Garbage Collection**:
- **Sharding Metadata**: Shard PostgreSQL by **`namespace_id`** (each user's personal root or a shared team folder is one namespace). That keeps every folder listing, atomic file move, and monotonic `change_log` transaction on a **single shard**—zero distributed two-phase commits!
- **Chunk Garbage Collection**: Because chunks are shared across versions (and deleted files stay in Trash for 30 days), we **never delete S3 chunks synchronously** on file delete. Instead, run an offline **Mark-and-Sweep GC** (with a safety grace period like 7 days for in-flight uploads) to purge unreferenced S3 objects safely.

</Dialogue>

<Whiteboard
  version="Whiteboard v3"
  title="Sharded Control Plane, Conflict Handling & Offline Chunk GC"
  caption="Sharding metadata by namespace_id keeps transactions local; offline Mark-and-Sweep GC safely reclaims unreferenced S3 blocks."
>

```mermaid
flowchart TB
    Clients["Multi-Device Clients (FastCDC + Local SQLite + OCC Conflict Copy)"] --> GW["API Gateway"]
    GW --> MetaPool["Metadata Service Pool"]
    MetaPool -->|"Shard by namespace_id"| Shard1[("Meta Shard 1 (PG Primary + Replica)")]
    MetaPool -->|"Shard by namespace_id"| Shard2[("Meta Shard 2 (PG Primary + Replica)")]

    Clients <-->|"Direct Pre-Signed Chunk PUT/GET"| S3[("S3 Object Storage (11x9s Durability)")]
    MetaPool -->|"Outbox -> Kafka"| SyncGW["Sync Gateway Fleet"]
    SyncGW -.->|"Push wakeup"| Clients

    GC["Offline Mark-and-Sweep GC Job"] -.->|"Verify unreferenced > 7 days"| Shard1
    GC -.->|"Delete orphan blobs"| S3
```

</Whiteboard>

<CoachNote title="Why sharding by namespace_id instead of file_id is a huge insight">

If you shard by `file_id`, moving a file between folders or reading a workspace's sequential `change_log` requires cross-shard coordination. Sharding by **`namespace_id`** keeps an entire personal drive or shared folder cleanly inside one ACID PostgreSQL shard!

</CoachNote>

---

## Phase 6: Wrap-up & Production Readiness (40–45 min)

<Dialogue speaker="interviewer" time="40:15">

We've got about four minutes left. What production metrics, edge cases, or storage cost optimizations would you prioritize?

</Dialogue>

<Dialogue speaker="candidate" time="40:45">

Four practical items I'd prioritize in production:

1. **Key Production Metrics**:
   - **End-to-end sync latency** (`p50`, `p99` from Device A commit to Device B delta pull < 5s).
   - **Chunk upload failure & resume rate** (broken down by client version & region).
   - **Deduplication ratio** and **S3 storage growth** (watch for orphan-chunk leaks in GC!).
   - **Metadata DB shard skew** (alert if a giant enterprise shared folder becomes a hot namespace shard).
2. **Cold Storage Tiering**:
   - Historical file versions older than 90 days are rarely downloaded—use S3 Lifecycle Policies to move old chunks to **S3 Infrequent Access / Glacier Instant Retrieval**, slashing storage costs by 50–70% without changing application code.
3. **Resumable Multipart Uploads & Bandwidth Throttling**:
   - Because uploads are broken into ~4 MB chunks, resumability is built-in: if Wi-Fi drops at 75% of a 10 GB file, the client only uploads the remaining 25% of chunks.
4. **End-to-End Integrity & Malware Scanning**:
   - Verify chunk SHA-256 on S3 upload (`Content-MD5` / `x-amz-checksum-sha256`) to eliminate silent bit flips, and scan newly committed files asynchronously for malware before enabling public share links.

</Dialogue>

<Dialogue speaker="interviewer" time="43:30">

Super well-rounded—from FastCDC and transactional sync cursors all the way to namespace sharding and S3 tiering. Thanks a lot!

</Dialogue>

---

## Summary

### 1. Final Architecture Overview

A scalable cloud file storage and sync system cleanly separates **ACID metadata** from **immutable content-addressable blobs**:

- **Data Plane (Blobs)**: Clients split files via **Content-Defined Chunking (FastCDC, ~4 MB avg)**, deduplicate hashes against the server, and transfer only missing chunks directly to/from **Amazon S3 (and CDN)** using **Pre-Signed URLs**.
- **Control Plane (Metadata)**: **PostgreSQL sharded by `namespace_id`** stores `files`, immutable `file_revisions`, and a monotonic `change_log` updated in a single ACID transaction, using **Optimistic Concurrency Control (`expected_rev`)** to prevent silent overwrites.
- **Sync Plane**: WebSockets / HTTP Long Polling deliver lightweight wakeup signals, while clients pull ordered deltas using a **durable local `seq_id` cursor** so offline devices never miss changes.

### 2. Key Trade-offs Matrix

| Decision | Options Considered | Chosen Approach | Why |
| :--- | :--- | :--- | :--- |
| **Chunking Method** | Fixed 4 MB chunks vs. Content-Defined Chunking (FastCDC) | **Content-Defined Chunking (1–8 MB)** | Prevents small byte insertions from shifting every subsequent chunk boundary and invalidating the whole file. |
| **Blob Transfer Path** | Proxy through API servers vs. Direct S3 Pre-Signed URLs | **Direct S3 Pre-Signed URLs + CDN** | Keeps petabytes of binary traffic off stateless API servers, slashing compute/bandwidth cost and latency. |
| **Metadata Store** | NoSQL KV vs. Sharded PostgreSQL (by `namespace_id`) | **Sharded PostgreSQL** | Folder trees, atomic revision commits (OCC), and monotonic `change_log` sequences thrive on single-shard ACID transactions. |
| **Sync Mechanism** | Pure Push vs. Pure Polling vs. Push Wakeup + Cursor Pull | **Push Wakeup + Cursor Pull** | Gives 2–5s latency when online AND 100% lossless catch-up when devices reconnect after being offline. |
| **Offline Conflict Handling** | Silent Last-Write-Wins vs. Conflicted Copy | **OCC (`409`) + Conflicted Copy File** | Guarantees zero user data loss when two offline devices modify the same binary file concurrently. |

### 3. Reusable Design Patterns

1. **Control-Plane / Data-Plane Separation (Pre-Signed URLs)**: Never stream large files (images, videos, backups) through your application tier—authorize in metadata servers, transfer directly to Object Storage.
2. **Content-Addressable Storage (CAS)**: Keying immutable chunks by SHA-256 unlocks automatic deduplication, integrity verification, cheap version history, and CDN cacheability simultaneously.
3. **Push as a Hint, Cursor Pull as Truth**: Use WebSockets/Long-Polling only to tell clients *"something changed"*; always pull state from a durable monotonic log so dropped connections never lose updates.
4. **Offline Mark-and-Sweep GC**: In reference-shared blob stores, decouple logical deletion from physical blob deletion with a grace period to avoid race conditions with in-flight uploads.

### 4. Common Pitfalls & Interview Red Flags

- **Uploading 10 GB files through API app servers**: Exhausts server RAM/sockets and doubles cloud bandwidth bills.
- **Using fixed-size chunks without realizing insertions break delta sync**: Inserting 1 byte at offset 0 invalidates every fixed chunk.
- **Relying solely on WebSocket push to sync files**: Missed pushes during sleep/airplane mode permanently desynchronize devices.
- **Silently overwriting offline edits (LWW)**: Destroys user work without warning.
- **Deleting S3 chunks synchronously when a user deletes a file**: Breaks shared references, version history, and Trash recovery.

### 5. Useful English Phrases from This Interview

- *"Ten-gigabyte files immediately tell us we need client-side chunking and resumable direct-to-S3 transfers rather than proxying bytes through our API tier."*
- *"With fixed chunk boundaries, inserting 10 bytes at the front of a file shifts every block; content-defined chunking keeps the remaining 99% of chunks identical."*
- *"We treat push notifications purely as a low-latency wakeup signal—the durable cursor-based change log is the source of truth."*
- *"Sharding metadata by `namespace_id` keeps every folder move, OCC revision bump, and change-log append inside a single ACID shard."*
- *"Never silently overwrite offline work—on a `409 Conflict`, preserve both revisions by saving a conflicted copy."*
