# Message Queues & Async Decoupling

Asynchronous messaging decouples producers from slow or bursty consumers, absorbs traffic spikes (**load leveling**), and prevents cascading failures across microservices.

## Kafka vs. RabbitMQ vs. Amazon SQS

| Dimension | Apache Kafka / Redpanda | RabbitMQ | Amazon SQS |
| :--- | :--- | :--- | :--- |
| **Architecture** | Distributed append-only **commit log** | Smart broker pushing to consumers | Fully managed serverless queue |
| **Message Retention** | Retained by time/size (days/weeks); **replayable** | Deleted once acknowledged | Deleted once acknowledged (up to 14 days retention) |
| **Ordering Guarantee** | Strict ordering **within a partition** | Per-queue FIFO (single consumer) | Best-effort (Standard) or strict per MessageGroupId (FIFO) |
| **Throughput** | Very high (100K–1M+ msgs/sec/broker) | Moderate (10K–50K msgs/sec) | Elastic, near-infinite (Standard); 3K/sec w/ batching (FIFO) |
| **Routing / Filtering** | Topic + partition key | Rich exchanges (topic, headers, fan-out) | Simple queue (pair with SNS for fan-out) |
| **Best Fit** | Event streaming, click analytics, CDC, audit logs, multi-consumer fan-out | Complex task routing, RPC-style work queues, priority queues | Simple decoupled job queues with zero ops overhead |

## Delivery Semantics & Idempotency

In distributed networks, **at-least-once delivery** is the practical default because network timeouts make it impossible to distinguish "message lost" from "ACK lost."

- **At-Most-Once**: Fire-and-forget. Acceptable for non-critical telemetry/metrics; unacceptable for payments or notifications.
- **At-Least-Once + Idempotent Consumers** *(Industry standard)*: Producer retries until ACKed; consumer deduplicates using a unique `event_id` or `idempotency_key` before applying side effects.
- **Exactly-Once**: Achievable only within closed ecosystems (e.g., Kafka Streams transactional read-process-write), not across arbitrary external APIs (like Stripe or Twilio).

## Production Patterns Interviewers Love

1. **Transactional Outbox Pattern**: When you must update a database AND publish an event atomically, write both the domain row and an `outbox_events` row in the **same local DB transaction**. A background relay (or Debezium CDC) tails the outbox and publishes to Kafka.
2. **Dead-Letter Queue (DLQ)**: Poison-pill messages that fail after `N` retries with exponential backoff + jitter are routed to a DLQ for alerting and inspection—never blocking healthy messages behind them.
3. **Partition Key Choice**: In Kafka, pick a partition key that matches your ordering unit (e.g., `user_id` or `order_id`), while watching out for hot partitions from celebrity/mega-tenant keys.
