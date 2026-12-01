# 03. Design a Distributed Key-Value Store

> **Prompt:** *"Design a highly available, horizontally scalable distributed key-value store—similar to Amazon Dynamo or Apache Cassandra—supporting `put(key, value)` and `get(key)` at massive scale."*

<PracticeBar
  difficulty="Hard"
  level="Senior / Staff (L5–L6)"
  duration="45 min"
  :topics="[
    'Consistent Hashing & VNodes',
    'Quorum (N, W, R)',
    'Vector Clocks & Conflict Resolution',
    'Sloppy Quorum & Hinted Handoff',
    'Merkle Trees & Anti-Entropy',
    'LSM-Tree & SSTable Storage Engine'
  ]"
/>

---

## Phase 1: Clarify Requirements & Scope (0–5 min)

<Dialogue speaker="interviewer" time="00:00">

Let's dive into a core infrastructure question today: design a distributed key-value store like Amazon Dynamo or Cassandra. Where do you want to begin?

</Dialogue>

<Dialogue speaker="candidate" time="00:30">

Awesome—this is one of my favorite distributed systems problems because every design choice maps cleanly to fundamental trade-offs. Let me clarify scope first.

On **functional requirements**:
1. Core API is `put(key, value)` and `get(key)` (plus optional `delete(key)`).
2. Keys are strings (say up to 256 bytes) and values are opaque byte blobs—say up to **10 KB** per value (so not a multi-gigabyte object store like S3).
3. Do we need secondary indexes, range queries, or multi-key ACID transactions, or are we strictly focusing on **single-key operations**?

</Dialogue>

<Dialogue speaker="interviewer" time="01:45">

Stick strictly to single-key `put`, `get`, and `delete` with values up to 10 KB. No secondary indexes or cross-key transactions.

</Dialogue>

<Dialogue speaker="candidate" time="02:15">

Great. On the **non-functional side**—especially regarding CAP/PACELC:
- Are we prioritizing **high availability and partition tolerance (AP)** with **tunable consistency**, like Dynamo/Cassandra, rather than strict CP consensus on every write like etcd?
- What scale should we target in terms of storage volume, throughput, and latency?
- Should the cluster handle **automatic node addition, removal, and hardware failures** without manual sharding?

</Dialogue>

<Dialogue speaker="interviewer" time="03:10">

Yes—let's design an **AP-leaning leaderless store with tunable consistency**. Target **100 TB of data**, **500K ops/sec** mixed reads and writes, **single-digit millisecond p99** latency within a datacenter, and seamless horizontal scaling with zero single points of failure.

</Dialogue>

<Dialogue speaker="candidate" time="03:50">

Perfect. Here's my plan:
1. Quick **cluster sizing math**.
2. **Client API & cluster topology** (Consistent Hashing + Virtual Nodes).
3. **High-level read/write paths** (`Whiteboard v1`) with **Quorum (`N`, `W`, `R`)**.
4. **Deep dives** into:
   - Conflict handling (**Vector Clocks / LWW**),
   - Temporary & permanent failure recovery (**Hinted Handoff, Merkle Trees, Gossip**),
   - On-disk storage engine (**WAL + MemTable + LSM-Tree/SSTables**).
5. **Production ops & wrap-up**.

</Dialogue>

<CoachNote title="Establishing the CAP/PACELC posture right away">

A distributed KV store can be built two completely different ways: **Leader-based CP** (Raft/Paxos like etcd/Spanner) or **Leaderless AP** (Dynamo/Cassandra). Clarifying this in Minute 2 prevents wasting 20 minutes designing the wrong paradigm.

</CoachNote>

---

## Phase 2: Back-of-the-Envelope Estimation (5–10 min)

<Dialogue speaker="candidate" time="05:00">

Let's size the cluster so our storage engine and partitioning choices are grounded in real numbers:

- **Logical Data Size**: **100 TB**.
- **Replication Factor (`N = 3`)**: Storing 3 copies for durability across racks/AZs → **300 TB raw storage** (plus ~30% headroom for LSM compaction & overhead → **~400 TB**).
- **Node Count**: Assuming commodity NVMe nodes with **4 TB usable SSD** each:
  `400 TB / 4 TB` ≈ **100 storage nodes** minimum (say **120 nodes** for safe operating headroom).
- **Per-Node Throughput**:
  With `N = 3`, each logical write fans out to 3 nodes and each quorum read (`R = 2`) hits 2–3 nodes.
  At 500K client ops/sec (~1.25M internal node ops/sec) spread across 120 nodes → **~10,000 ops/sec per node**, well within a modern NVMe + LSM-Tree node's capacity.

Key architectural implications:
1. **120+ nodes** means node failures happen regularly—failure detection and repair must be completely automated.
2. **No central master** should sit on the data path—clients (or any coordinator node) must route directly to the owning nodes.

</Dialogue>

<Dialogue speaker="interviewer" time="07:45">

Clear sizing. Walk me through how you partition keys across those 120 nodes and handle replication.

</Dialogue>

---

## Phase 3: Partitioning, Replication & API Design (10–15 min)

<Dialogue speaker="candidate" time="08:15">

### API Contract
To support causal conflict detection later, our API carries an opaque `context` (version vector):

```text
get(key) -> { values: [v1, ...], context: VectorClock }
put(key, value, context) -> { status: OK, new_context: VectorClock }
delete(key, context) -> { status: OK }  // writes a tombstone
```

### Partitioning: Consistent Hashing with Virtual Nodes
If we used `hash(key) % 120`, adding a 121st node would reshuffle ~99% of our 300 TB—completely unacceptable.

Instead, we organize nodes on a **Consistent Hash Ring** (`0` to `2^128 - 1` using MurmurHash3):
- Each physical server is assigned **~128 Virtual Nodes (VNodes)** scattered around the ring.
- **Why VNodes?** They smooth out key-distribution skew (<5% variance), let heterogeneous hardware take proportional load, and ensure that if one node dies, its recovery traffic is spread across *all* surviving nodes rather than overwhelming one single neighbor.

### Replication (`N = 3`)
To replicate a key:
1. Hash the key onto the ring and walk clockwise.
2. Select the first **`N = 3` distinct physical nodes** (skipping duplicate VNodes from the same physical host—and ideally spanning **3 different Availability Zones** for rack/AZ fault tolerance). That ordered list is the key's **Preference List**.

See [Consistent Hashing & Virtual Nodes](/building-blocks/consistent-hashing) for the ring mechanics.

</Dialogue>

<Dialogue speaker="interviewer" time="12:15">

Great call on skipping duplicate physical nodes and spanning AZs. Now sketch out how reads and writes actually flow through the cluster.

</Dialogue>

---

## Phase 4: High-Level Architecture & Tunable Quorums (15–25 min)

<Dialogue speaker="candidate" time="13:00">

Because this is a **leaderless** system, **any node** (or a smart client) can act as the **Coordinator** for a request. Let's trace **Whiteboard v1**.

</Dialogue>

<Whiteboard
  version="Whiteboard v1"
  title="Leaderless Quorum Read & Write Path (N=3, W=2, R=2)"
  caption="Any node acts as Coordinator, routing parallel requests to the N=3 preference-list replicas on the consistent hash ring."
>

```mermaid
flowchart LR
    Client["Client"] --> Coord["Coordinator Node (Any Node)"]
    Coord -->|"Write / Read"| N1["Replica 1 (AZ-a)"]
    Coord -->|"Write / Read"| N2["Replica 2 (AZ-b)"]
    Coord -->|"Write / Read"| N3["Replica 3 (AZ-c)"]

    N1 -.->|"ACK (1/2)"| Coord
    N2 -.->|"ACK (2/2) -> Quorum Met"| Coord
    N3 -.->|"Async / Slow ACK"| Coord
```

</Whiteboard>

<Dialogue speaker="candidate" time="15:30">

### Tunable Consistency via Quorum (`N`, `W`, `R`)
- **`N = 3`**: Total replicas per key.
- **`W`**: Number of replicas that must acknowledge a write before the coordinator returns success.
- **`R`**: Number of replicas that must respond to a read before the coordinator returns the result.

Whenever **`W + R > N`**, the write set and read set are guaranteed to **overlap on at least one node**, giving us **strong consistency** (in the absence of concurrent conflicting writes or sloppy quorums):

- **`W = 2, R = 2` (Balanced default)**: Tolerates 1 node failure on both reads and writes while guaranteeing overlap.
- **`W = 1, R = 3` (Fast writes / low-latency ingestion)**: Writes succeed as soon as 1 replica persists; reads are slower.
- **`W = 3, R = 1` (Fast reads)**: Reads hit only 1 replica; writes block if any replica is down.
- **`W = 1, R = 1` (Maximum availability, eventual consistency)**: Highest throughput, risk of stale reads.

And notice a subtle latency optimization on writes/reads: the coordinator sends the request to **all 3 replicas in parallel**, returns to the client as soon as the **fastest 2** reply, and lets the 3rd finish asynchronously! If the 3rd replica is stale during a read, the coordinator triggers **Read Repair** in the background to update it.

</Dialogue>

<Dialogue speaker="interviewer" time="18:45">

That's a crystal-clear quorum explanation. Now let's test the tricky edge cases that break naive leaderless stores:
1. Even with `W = 2, R = 2`, can two concurrent writes create **conflicting versions**? How do you detect and resolve them?
2. What happens during a **temporary network partition** vs. a **permanent disk failure**?
3. Zoom inside a single storage node—how do you actually store 4 TB on NVMe at 10K ops/sec?

</Dialogue>

---

## Phase 5: Deep Dives & Bottlenecks (25–40 min)

### Deep Dive 1: Versioning & Conflict Resolution (Vector Clocks vs. LWW)

<Dialogue speaker="candidate" time="20:00">

Yes! Even with `W + R > N`, two clients can concurrently write to the same key—say Client A hits `{N1, N2}` while Client B hits `{N2, N3}`—or a network partition splits the ring. Because there is no single leader serializing writes, we need a way to detect causality vs. true conflict.

Two main approaches:

**Option A: Last-Write-Wins (LWW) using Wall Clocks** *(Cassandra's default)*
- Attach a timestamp to each write; highest timestamp wins.
- *Pro*: Simple, zero extra client complexity, bounded metadata size.
- *Con*: **Silent data loss!** Physical clocks across servers drift (NTP skew), so a logically newer write can be silently overwritten by an older write with a slightly faster clock.

**Option B: Vector Clocks / Dotted Version Vectors** *(Dynamo's classic approach)*
- Each value carries a list of `(node_id, counter)` pairs—for example, `[(S1, 2), (S2, 1)]`.
- Every time coordinator `Si` handles a write, it increments `Si`'s counter.
- Comparing two versions `A` and `B`:
  - If every counter in `B` is `>=` the corresponding counter in `A` (and at least one is strictly greater), then **`B` causally supersedes `A`** → safe to discard `A` automatically!
  - If `A` has a higher counter for `S1` while `B` has a higher counter for `S2` (e.g., `[(S1, 2)]` vs. `[(S1, 1), (S2, 1)]`), they are **concurrent siblings (a true conflict)**.
- On `get(key)`, the store returns *both* sibling versions to the client application to merge semantically (e.g., union of two shopping carts), and the client writes back the merged value with the combined vector clock.

**My recommendation**: Offer **Vector Clocks** (capped/pruned to oldest entries if the vector ever exceeds e.g. 10 coordinators) for conflict-sensitive workloads, and allow **LWW** as a configurable table option when clients prefer simplicity over sibling merging.

</Dialogue>

<CoachNote title="Why mentioning Vector Clock pruning & Tombstones shows real depth">

Two subtle follow-ups interviewers love on leaderless stores:
1. *"What if a key gets updated by 100 different coordinators—doesn't the vector clock grow forever?"* → Prune oldest `(node, ts)` entries past a threshold (or use Dotted Version Vectors).
2. *"How does `delete(key)` work?"* → You cannot just erase the row on `N1` and `N2`, or `N3` will resurrect the deleted value during Read Repair! Deletes write a **Tombstone marker** with a version/timestamp that gets garbage-collected after `gc_grace_seconds` once all replicas have synced.

</CoachNote>

### Deep Dive 2: Failure Detection, Hinted Handoff & Anti-Entropy

<Dialogue speaker="interviewer" time="25:15">

Now walk me through failure handling. How do nodes even know when a peer is dead, how do we stay available if 2 of the 3 replicas are temporarily unreachable, and how do replicas converge once the outage ends?

</Dialogue>

<Dialogue speaker="candidate" time="26:00">

We layer **three complementary mechanisms**—each handling a different timescale of failure:

**1. Decentralized Failure Detection: Gossip Protocol**
- There is no central heartbeat master. Every second, each node picks a few random peers and exchanges membership tables containing `(node_id, heartbeat_counter, local_timestamp)`.
- If a node's heartbeat stops advancing for `T_fail` seconds (using an adaptive **Phi Accrual Failure Detector** rather than a brittle hard timeout), peers mark it **suspected** and then **down** once confirmed by other gossip members.

**2. Temporary Failures: Sloppy Quorum & Hinted Handoff**
- Suppose `N1` and `N2` are temporarily unreachable during a network blip, so strict quorum (`W = 2`) would fail writes.
- If we prioritize availability (AP), the coordinator uses a **Sloppy Quorum**: it walks further clockwise on the ring to the first healthy stand-in node (`N4`) and writes the value there along with a **Hint header** saying *"intended for `N1`"*.
- `N4` stores the hinted write in a separate local queue and periodically checks Gossip; as soon as `N1` comes back online, `N4` streams the hinted writes back to `N1` and deletes its local copy (**Hinted Handoff**).
- *Important trade-off*: Sloppy quorum temporarily weakens strict `W + R > N` consistency—so for workflows requiring strict consistency, clients can opt into **Strict Quorum** instead.

**3. Permanent Failures & Silent Drift: Anti-Entropy with Merkle Trees**
- What if `N1` was down for 3 days (exceeding hinted handoff retention) or suffered a disk replacement?
- Each node maintains a **Merkle Tree** (hash tree) per VNode key range: leaf nodes hash individual `(key, version)` pairs, and parent nodes hash their children.
- Two replicas exchange just their **root hashes** (32 bytes!). If they match, the entire multi-gigabyte range is 100% identical—zero data transferred.
- If root hashes differ, they recursively descend only the mismatched branches, pinpointing and streaming **only the exact divergent keys** in `O(log K)` steps.

</Dialogue>

<Whiteboard
  version="Whiteboard v2"
  title="Fault Tolerance: Gossip, Hinted Handoff & Merkle Anti-Entropy"
  caption="Combining Gossip failure detection, Hinted Handoff for short outages, and Merkle Tree repair for permanent divergence."
>

```mermaid
flowchart TB
    Coord["Coordinator"] -->|"Write OK"| N2["Replica 2 (Healthy)"]
    Coord -.->|"Unreachable"| N1["Replica 1 (Down)"]
    Coord -->|"Sloppy Quorum + Hint(for N1)"| N4["Stand-in Node 4"]
    N4 -.->|"Hinted Handoff when N1 recovers"| N1

    N2 <-->|"Background Anti-Entropy (Merkle Tree Diff)"| N1
    N1 <-->|"Gossip Heartbeats"| N2
    N2 <-->|"Gossip Heartbeats"| N4
```

</Whiteboard>

### Deep Dive 3: Single-Node Storage Engine (LSM-Tree Architecture)

<Dialogue speaker="interviewer" time="32:30">

Let's zoom all the way inside one storage node. How does it achieve single-digit millisecond writes and reads across 4 TB on NVMe?

</Dialogue>

<Dialogue speaker="candidate" time="33:15">

For a write-heavy distributed KV store, an **LSM-Tree (Log-Structured Merge-Tree)**—the engine behind RocksDB and Cassandra—is far better suited than an in-place B+Tree because it turns random writes into **sequential disk I/O**.

Here is the internal write and read path inside a single node:

**Write Path (Purely Sequential — Sub-millisecond)**:
1. Append the mutation sequentially to an on-disk **Write-Ahead Log (WAL)** for crash durability (`fsync` or group commit).
2. Insert the key-value pair into an in-memory sorted structure called the **MemTable** (typically a Skip List or Red-Black Tree).
3. Return `ACK` immediately!
4. When the MemTable reaches a threshold (e.g., 64 MB), freeze it and flush it asynchronously to disk as an immutable, sorted **SSTable (Sorted String Table)** alongside a sparse index and a **Bloom Filter**.

**Read Path (Fast via Bloom Filters & Block Cache)**:
1. Check the active **MemTable** first (in RAM).
2. If not found, check SSTables from **newest to oldest**.
3. Before touching disk for any SSTable, check its **in-memory Bloom Filter**: if the Bloom Filter says *"definitely not here"*, skip that SSTable completely!
4. For the one SSTable that matches, use its sparse index to jump directly to the 4 KB data block (often cached in the OS page cache / Block Cache).

**Background Compaction**:
- Over time, SSTables accumulate duplicate keys and tombstones. Background **Leveled Compaction** merges SSTables across levels, discards overwritten versions and expired tombstones, and keeps read amplification bounded.

</Dialogue>

<Whiteboard
  version="Whiteboard v3"
  title="Single-Node LSM-Tree Storage Engine"
  caption="Sequential WAL + MemTable ingestion with immutable SSTables, Bloom Filters, and background Leveled Compaction."
>

```mermaid
flowchart LR
    Write["Incoming Put / Delete"] --> WAL["1. Append-Only WAL (Disk)"]
    Write --> Mem["2. MemTable (In-Memory Skip List)"]
    Mem -->|"Flush when full (64MB)"| L0["L0 SSTables (Immutable + Bloom Filter)"]
    L0 -->|"Background Compaction"| L1["L1 / L2 Compacted SSTables"]

    Read["Incoming Get"] --> Mem
    Read -->|"Check Bloom Filters"| L0
    Read -->|"Check Bloom Filters + Block Cache"| L1
```

</Whiteboard>

<CoachNote title="Connecting LSM-Tree choices back to requirements">

Notice how cleanly the storage engine connects to the rest of the system:
- Why LSM-Tree? Sequential writes sustain high ingestion without B+Tree random-page write amplification.
- Why Bloom Filters? Without them, reading a missing key would scan every SSTable on disk!
- See [SQL vs. NoSQL Selection Matrix](/building-blocks/sql-vs-nosql) for B+Tree vs. LSM-Tree trade-offs.

</CoachNote>

---

## Phase 6: Wrap-up & Production Readiness (40–45 min)

<Dialogue speaker="interviewer" time="40:00">

With a few minutes left, what operational pitfalls would you watch out for when running a 120-node cluster like this in production?

</Dialogue>

<Dialogue speaker="candidate" time="40:30">

Four production realities I'd instrument from day one:

1. **Compaction Pressure & Tail Latency (`p99`)**:
   - Aggressive LSM compaction can saturate NVMe I/O bandwidth and spike read p99. We need **I/O rate-limiting on compaction**, separate disk queues, and alerts on pending compaction backlog / L0 SSTable count.
2. **Hot Partitions (Skewed Keys)**:
   - Consistent hashing balances *key count*, not *traffic per key*. If one key receives 50K reads/sec, we can place an optional **read-through cache** in front of the coordinator or add per-key rate limiting/shedding so one tenant doesn't degrade neighbors.
3. **Tombstone Accumulation**:
   - Heavy delete workloads leave millions of tombstones that slow down reads before compaction cleans them up. Monitor tombstone-to-live-row ratio and tune `gc_grace_seconds` carefully so dead nodes aren't brought back online *after* grace expiry (which would resurrect deleted data!).
4. **Key Metrics**:
   - Read/Write `p50/p95/p99` latency, quorum timeout rate, hinted-handoff queue depth, Merkle tree sync drift, Bloom filter false-positive rate, and node disk utilization (keeping nodes under 70% disk so compaction always has scratch space).

</Dialogue>

<Dialogue speaker="interviewer" time="43:30">

Bringing up tombstone resurrection after `gc_grace_seconds` and disk headroom for compaction is awesome production instinct. Great interview!

</Dialogue>

---

## Summary

### 1. Final Architecture Overview

A Dynamo/Cassandra-style distributed KV store eliminates single points of failure by combining four layers:

- **Routing & Partitioning**: Consistent Hash Ring with **Virtual Nodes (~128/server)** mapping each key to an AZ-diverse **Preference List of `N = 3` distinct physical replicas**.
- **Tunable Replication**: Any node acts as **Coordinator**, executing parallel reads/writes governed by **Quorum (`W`, `R`)** where `W + R > N` ensures overlap, backed by **Vector Clocks** (or optional LWW) for conflict handling.
- **Self-Healing Fault Tolerance**: **Gossip** detects failures, **Sloppy Quorum + Hinted Handoff** absorbs short blips, **Read Repair** heals hot stale keys, and **Merkle Tree Anti-Entropy** reconciles long-term divergence.
- **Local Storage Engine**: Each node uses a **WAL + MemTable + immutable SSTables (LSM-Tree)** accelerated by per-SSTable **Bloom Filters** and background **Leveled Compaction**.

### 2. Key Trade-offs Matrix

| Decision | Options Considered | Chosen Approach | Why |
| :--- | :--- | :--- | :--- |
| **Cluster Coordination** | Leader-based CP (Raft) vs. Leaderless AP (Dynamo) | **Leaderless AP with Tunable Quorum** | Eliminates single-leader write bottlenecks and keeps writes available during network partitions. |
| **Partitioning** | Modulo `hash % N` vs. Consistent Hashing + VNodes | **Consistent Hashing + 128 VNodes/node** | Minimizes rebalance traffic (`1/N`) on scale-out, balances skewed key ranges, and distributes failure recovery. |
| **Conflict Resolution** | Wall-clock LWW vs. Vector Clocks | **Vector Clocks (with optional LWW)** | Detects concurrent conflicts without silent data loss from NTP clock skew; lets apps resolve siblings cleanly. |
| **Temporary Outages** | Strict Quorum (fail writes) vs. Sloppy Quorum + Hinted Handoff | **Configurable (Sloppy for AP, Strict for CP)** | Preserves write availability during short outages and replays hints once the target replica recovers. |
| **Storage Engine** | B+Tree vs. LSM-Tree (WAL + MemTable + SSTables) | **LSM-Tree + Bloom Filters** | Converts random writes into fast sequential disk appends; Bloom filters keep point reads fast. |

### 3. Reusable Design Patterns

1. **Consistent Hashing + Virtual Nodes**: The universal blueprint for horizontally partitioned stateful clusters (caches, KV stores, sharded brokers).
2. **Quorum Intersection (`W + R > N`)**: Separates durability/availability (`N`) from per-request consistency and latency (`W`, `R`).
3. **Merkle Tree Anti-Entropy**: Synchronizing huge datasets across replicas by transferring `O(log K)` hashes instead of raw tables.
4. **Tombstone-Based Deletion**: Never hard-delete immediately in asynchronously replicated stores—write versioned tombstones so replicas converge instead of resurrecting deleted records.

### 4. Common Pitfalls & Interview Red Flags

- **Consistent hashing without Virtual Nodes**: Leaves massive data skew and causes cascading neighbor failures when a node dies.
- **Claiming `W + R > N` guarantees linearizability**: Concurrent writes and sloppy quorums can still produce conflicting versions or temporary stale reads.
- **Forgetting how `delete` works in AP stores**: Simply removing the row locally causes other replicas to silently restore the deleted key during Read Repair.
- **Ignoring what happens inside each node**: Treating each storage node as a magical black box without explaining WAL, MemTable, SSTables, Bloom Filters, and compaction.
- **Using NTP timestamps as absolute truth**: Failing to call out clock skew when mentioning Last-Write-Wins.

### 5. Useful English Phrases from This Interview

- *"Before sketching the topology, I want to clarify our CAP posture—are we aiming for an AP leaderless store with tunable consistency, or a strict CP consensus store?"*
- *"Adding virtual nodes spreads both data skew and failure blast radius evenly across all surviving hosts."*
- *"Whenever `W + R > N`, the write set and read set are guaranteed to overlap on at least one replica."*
- *"Because physical clocks drift across servers, Last-Write-Wins risks silent data loss—vector clocks let us detect true concurrent conflicts explicitly."*
- *"Merkle trees let two replicas verify gigabytes of data are in sync by comparing a single 32-byte root hash."*
- *"In a leaderless store, deletes can't just erase data immediately; we write a versioned tombstone so replicas don't resurrect the key."*
