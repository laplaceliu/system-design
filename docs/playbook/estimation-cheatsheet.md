# Back-of-the-Envelope Estimation Cheat Sheet

Use rough, memorable powers of 10 in interviews. Precision is rarely rewarded; **connecting scale to architectural choices** is.

## Time & Traffic Shortcuts

| Quantity | Exact Value | Interview Shortcut |
| :--- | :--- | :--- |
| Seconds per day | 86,400 | **100,000 (10⁵)** |
| Seconds per month | ~2.6M | **2.5M (2.5 × 10⁶)** |
| Seconds per year | ~31.5M | **30M (3 × 10⁷)** |
| 100M requests / day | 1,157 QPS | **~1,000 QPS** |
| Peak QPS multiplier | Varies by product | **2x – 5x average QPS** |

## Storage & Data Size Rules of Thumb

| Unit / Payload | Typical Size |
| :--- | :--- |
| 1 ASCII char / UTF-8 char | 1 byte / 1–4 bytes |
| UUID / 64-bit integer ID | 16 bytes (binary) or 36 bytes (string) / 8 bytes |
| Typical metadata row (URL, tweet, user) | **500 B – 1 KB** |
| Compressed image (thumbnail / full photo) | **50 KB / 200 KB – 2 MB** |
| 1 minute of 1080p video | **~50 – 100 MB** |
| 1 million rows × 1 KB | **1 GB** |
| 1 billion rows × 1 KB | **1 TB** |

## Latency Numbers Every Engineer Should Know

| Operation | Typical Latency |
| :--- | :--- |
| L1 / L2 cache reference | ~1–10 ns |
| Main memory (RAM) read | ~100 ns |
| Redis / Memcached lookup (same datacenter) | **0.5 – 2 ms** |
| SSD random read | ~0.1 ms |
| Relational DB indexed query (same datacenter) | **2 – 10 ms** |
| Same-region network round trip | ~0.5 – 1 ms |
| Cross-continent network round trip (US ↔ Europe) | **70 – 150 ms** |

## Single-Node Capacity Heuristics

| Component | Rough Single-Node Throughput |
| :--- | :--- |
| Stateless web / API server | 1K – 10K RPS (workload-dependent) |
| Relational DB (PostgreSQL / MySQL) | 2K – 5K write QPS, 10K – 20K simple read QPS |
| Redis (in-memory KV) | **50K – 100K ops/sec** per core/shard |
| Kafka broker | **100K+ msgs/sec**, hundreds of MB/s sequential I/O |
| Single HDD / NVMe SSD | ~200 MB/s / 2–5 GB/s sequential |

## AI & LLM Back-of-the-Envelope Numbers

AI interviews add **tokens, GPU VRAM, memory bandwidth, and vector index RAM** to your estimation toolkit:

| Quantity / Component | Interview Rule of Thumb |
| :--- | :--- |
| **1 token (English text)** | **~0.75 words** or **~4 characters** (1,000 tokens ≈ 750 words) |
| **Model weights VRAM** | **2 bytes/param (FP16/BF16)** or **1 byte/param (FP8/INT8)** — e.g., 70B FP16 ≈ **140 GB**, FP8 ≈ **70 GB** |
| **KV Cache VRAM (70B GQA FP16)** | **~320 KB per token** (a 4K-token prompt ≈ **1.3 GB** of KV cache; 32K ≈ **10 GB**) |
| **NVIDIA H100 (80 GB) GPU** | **80 GB HBM3 VRAM**, **~3.35 TB/s** memory bandwidth, ~2,000–4,000 aggregate output tokens/sec (batched) |
| **Embedding vector size (1,536-dim)** | **6 KB (FP32)**, **3 KB (FP16)**, or **~1.5 KB (INT8)** — 100M FP16 chunks ≈ **300 GB** raw (+ ~1.5x HNSW graph ≈ **450–500 GB RAM**) |
| **LLM Streaming Latency SLOs** | **TTFT (Time-to-First-Token)**: 200–800 ms; **TPOT (Time-Per-Output-Token)**: 15–50 ms (~20–65 tok/s, faster than human reading speed) |
| **Vector ANN + Rerank Latency** | HNSW search: **5–20 ms**; Cross-Encoder reranking top-50 chunks: **30–80 ms** |

