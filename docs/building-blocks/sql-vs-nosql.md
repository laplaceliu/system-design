# SQL vs. NoSQL Selection Matrix

Interviewers rarely want a dogmatic "SQL is old, NoSQL is fast" answer. They want to see you pick storage based on **access patterns, consistency requirements, schema stability, and scale**.

## High-Level Decision Matrix

| Storage Type | Examples | Best Access Patterns | Strengths | Trade-offs |
| :--- | :--- | :--- | :--- | :--- |
| **Relational (RDBMS)** | PostgreSQL, MySQL | Complex joins, ad-hoc filters, multi-row ACID transactions | Strong consistency, foreign keys, mature indexing, expressive SQL | Harder horizontal write sharding; cross-shard joins/transactions are expensive |
| **Key-Value Store** | DynamoDB, Redis, RocksDB | Point lookups by primary key (`GET/PUT key`) | Predictable single-digit ms latency, seamless horizontal partitioning | No ad-hoc secondary querying without extra indexes |
| **Wide-Column Store** | Cassandra, ScyllaDB, HBase | High-throughput append/range scans by `(partition_key, clustering_key)` | Massive write throughput (LSM-Tree), multi-region active-active | Rigid query-first data modeling; weak cross-partition transactions |
| **Document Store** | MongoDB, Firestore | Semi-structured nested entities (catalogs, profiles, configs) | Flexible evolving schemas, rich nested queries | Less ideal for heavily normalized relational graphs |
| **Time-Series DB (TSDB)** | Prometheus, TimescaleDB, ClickHouse | Time-ordered metrics, logs, clickstreams, rollups | Extreme compression, fast time-range aggregations & downsampling | Not suited for random point updates/deletes |
| **Object Storage** | Amazon S3, GCS | Immutable blobs (videos, photos, chunks, backups) | Virtually infinite durability (11 nines) and cheap capacity | High latency (tens of ms), not for mutable row updates |

## Storage Engine Internals: B+Tree vs. LSM-Tree

Knowing the underlying storage engine lets you justify write-heavy vs. read-heavy choices from first principles:

| Dimension | B+Tree (PostgreSQL, MySQL InnoDB) | LSM-Tree (Cassandra, RocksDB, ScyllaDB) |
| :--- | :--- | :--- |
| **Write Path** | In-place page update + WAL (random I/O on dirty page flush) | Sequential append to WAL + in-memory MemTable → immutable SSTables |
| **Read Path** | Predictable `O(log N)` tree traversal (3–4 page hops) | Check MemTable + Bloom Filters across multiple SSTable levels |
| **Write Amplification** | Higher for random updates | Lower initial write cost; background compaction overhead |
| **Sweet Spot** | Balanced reads/writes, strong transactional workloads | Write-heavy ingestion (chat history, logs, telemetry, timelines) |

## Interview Heuristics

- **Choose RDBMS first** when you need ACID transactions, uniqueness constraints, financial correctness (payments, ticket inventory), or relational queries—modern PostgreSQL handles tens of thousands of QPS easily with read replicas.
- **Choose NoSQL (KV / Wide-Column)** when you have known, fixed key/range access patterns, 100+ TB datasets, or massive write throughput where native horizontal partitioning shines.
- **Polyglot persistence is normal**: Most production systems pair PostgreSQL for transactional source-of-truth with Redis for caching, S3 for blobs, and ClickHouse/Elasticsearch for analytics or search.
