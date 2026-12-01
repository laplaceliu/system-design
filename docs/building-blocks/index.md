# Building Blocks Reference

Concise, interview-ready reference cards for recurring distributed systems patterns. Mock interviews link directly to these pages so conversations stay focused on problem-specific trade-offs.

## Reference Cards

- **[Distributed ID Generation](/building-blocks/id-generation)** — Auto-increment, UUIDs, Snowflake, Range Allocation (Ticket Server), and Base62 encoding.
- **[Caching Strategies](/building-blocks/caching-strategies)** — Cache-Aside, Write-Through, Cache Penetration, Breakdown, Avalanche, and Hot Key mitigation.
- **[Consistent Hashing & Virtual Nodes](/building-blocks/consistent-hashing)** — Hash ring topology, virtual nodes for uniform load, and distinct-node replication.
- **[SQL vs. NoSQL Selection Matrix](/building-blocks/sql-vs-nosql)** — Choosing storage by access pattern, B+Tree vs. LSM-Tree internals, and polyglot persistence.
- **[Message Queues & Async Decoupling](/building-blocks/message-queues)** — Kafka vs. RabbitMQ vs. SQS, delivery semantics, Transactional Outbox, and Dead-Letter Queues.
- **[Rate Limiting Algorithms](/building-blocks/rate-limiting-algorithms)** — Token Bucket, Leaky Bucket, Sliding Window Counter, Redis + Lua atomicity, and Fail-Open vs. Fail-Closed.
- **[Geospatial Indexing](/building-blocks/geospatial-indexing)** — Geohash, QuadTree, Uber H3 hexagons, and neighbor-cell boundary searches.
