# Consistent Hashing & Virtual Nodes

When distributing keys across `N` cache or database nodes, naive modulo hashing (`hash(key) % N`) breaks down whenever a node is added or removed: almost every key remaps to a different server, triggering a massive cache miss storm or full-cluster data rebalance.

**Consistent hashing** limits remapping to roughly `1 / N` of the keys when the cluster topology changes.

## How the Hash Ring Works

1. Map the hash space (e.g., `0` to `2³² - 1`) onto a logical ring.
2. Hash each server's identifier onto a position on the ring.
3. Hash each key onto the ring and walk **clockwise** until you hit the first server—that server owns the key.

```mermaid
flowchart LR
    K1["Key A (pos 120)"] --> N1["Node 1 (pos 180)"]
    K2["Key B (pos 210)"] --> N2["Node 2 (pos 300)"]
    K3["Key C (pos 340)"] --> N3["Node 3 (pos 50 - wraps around)"]
```

- **Adding a node**: Only keys lying between the new node and its counter-clockwise predecessor move to the new node.
- **Removing a node**: Only keys owned by the departed node move clockwise to the next live node.

## Why Virtual Nodes (VNodes) Are Mandatory in Production

With only 1 position per physical server, two serious issues arise:

1. **Uneven Partition Sizes**: Random hash positions can leave one node owning 45% of the ring and another owning 8%.
2. **Hotspot Cascade on Failure**: If Node 2 dies, 100% of its traffic dumps onto a single neighbor (Node 3), potentially knocking Node 3 over too.

**Solution — Virtual Nodes**: Assign each physical machine `100–200` virtual positions scattered around the ring (e.g., `hash("node-1#vnode-42")`):

| Property | Without Virtual Nodes | With Virtual Nodes (100–200/node) |
| :--- | :--- | :--- |
| Key distribution variance | High (often >30% skew) | Low (<5% standard deviation) |
| Failure blast radius | 100% hits 1 neighbor | Evenly spread across all surviving nodes |
| Heterogeneous hardware | Hard to weight | Easy—give a 2x beefier machine 2x VNodes |
| Ring lookup complexity | `O(log N)` binary search | `O(log (N × V))` binary search (still microseconds) |

## Replication on the Ring

To tolerate node failures (as in DynamoDB or Cassandra), store each key on the **first `R` distinct physical nodes** encountered walking clockwise from `hash(key)`—skipping duplicate VNodes belonging to a physical server already in the preference list.

> [!TIP]
> In interviews, always pair "consistent hashing" with **virtual nodes** and **distinct physical node selection for replication**. Mentioning bounded-load consistent hashing (or L1 local caches) for hot keys adds extra Senior/Staff polish.
