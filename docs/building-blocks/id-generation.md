# Distributed ID Generation

Generating globally unique identifiers across multiple servers without creating a single-node bottleneck is one of the most common sub-problems in system design interviews.

## Quick Comparison

| Approach | Length / Size | Sortable by Time? | Collision-Free? | Coordination Needed? | Best Fit |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **DB Auto-Increment** | 64-bit int | Yes | Yes | Single DB (bottleneck) | Small single-DB systems |
| **UUID v4** | 128-bit (36 chars) | No (hurts B+Tree) | Practically yes | None | Internal trace IDs, correlation IDs |
| **Snowflake (64-bit)** | 64-bit int | Roughly yes | Yes | Minimal (worker ID lease) | High-throughput feeds, messages, orders |
| **Counter Range / Ticket Service** | 64-bit int | Roughly yes | Yes | Rare (batch lease every N IDs) | URL shorteners, compact Base62 IDs |
| **Hash + Truncation (MD5/SHA)** | Arbitrary | No | **No (collisions possible)** | Check-and-retry on DB | Deterministic dedup (needs collision handling) |

## Base62 Encoding Math

Base62 uses `[0-9, a-z, A-Z]` (62 URL-safe characters):

- **6 characters**: 62⁶ ≈ **56.8 billion** unique keys
- **7 characters**: 62⁷ ≈ **3.52 trillion** unique keys
- **8 characters**: 62⁸ ≈ **218 trillion** unique keys

> [!TIP]
> At 100M new URLs per day (~36.5B/year), **7 Base62 characters** gives you nearly **100 years** of key space without ever colliding.

## Range-Based Counter Allocation (ZooKeeper / etcd / DB Lease)

Instead of asking a central coordinator for *every* ID:

1. Each application instance requests a **range** of IDs (for example, `1,000,000` to `1,999,999`) from a lightweight coordinator (`etcd`, ZooKeeper, or a tiny DB counter table).
2. The instance dispenses IDs purely **in memory** with an atomic counter—zero network calls per write.
3. When 80% of the range is consumed, the server asynchronously pre-fetches the next range.
4. If a server crashes, unused IDs in its range are simply skipped (tiny acceptable gap).

### Avoiding Predictable Sequential Short Codes

Pure sequential Base62 codes (`0000001`, `0000002`) let competitors enumerate your links and estimate daily creation volume. Two lightweight fixes:

- **Bijective permutation / Feistel cipher (or XOR + modular multiplication)** over the 42-bit integer before Base62 encoding—preserves 1-to-1 uniqueness with zero collisions while making codes look random.
- **Randomly picking from pre-generated batches** (Key Generation Service / KGS).
