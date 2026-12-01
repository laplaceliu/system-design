# LLM Inference & GPU Serving

Serving Large Language Models at scale is fundamentally different from stateless web services: **GPU VRAM capacity and HBM memory bandwidth**—not CPU or network—govern throughput, batching, and tail latency.

## Prefill vs. Decode (The Two-Phase Bottleneck)

Every autoregressive LLM generation splits into two starkly different phases:

| Dimension | Prefill Phase (Process Prompt) | Decode Phase (Generate Tokens) |
| :--- | :--- | :--- |
| **Workload** | Processes all `N` input prompt tokens **in parallel** | Generates **1 output token at a time** sequentially |
| **Hardware Bottleneck** | **Compute-bound** (saturated GPU Tensor Cores / FLOPs) | **Memory-bandwidth-bound** (reading entire model weights from HBM per token) |
| **User Metric Impact** | **TTFT (Time-to-First-Token)** — target 200–800 ms | **TPOT / ITL (Time-Per-Output-Token)** — target 15–50 ms |
| **Scaling Strategy** | Tensor parallelism, chunked prefill, prefix caching | Higher batch size (amortizing weight reads), FP8/INT4 quantization |

```mermaid
flowchart LR
    Prompt["Input Prompt (2K tokens)"] --> Prefill["Prefill Phase (Compute-Bound -> TTFT)"]
    Prefill -->|"Populate KV Cache"| Decode["Decode Loop (Memory-BW-Bound -> TPOT)"]
    Decode -->|"Stream token via SSE"| Client["User Browser / SDK"]
```

## Core Serving Optimizations

### 1. KV Cache & PagedAttention (vLLM)
- During decode, recomputing attention over all prior tokens at every step would be `O(N²)`. Caching each token's Key/Value tensors (**KV Cache**) makes decode `O(N)`, *but* consumes gigabytes of GPU VRAM per concurrent request.
- Naive allocators pre-allocate a contiguous VRAM slab up to `max_seq_len` (wasting **60–80% of VRAM** to fragmentation!).
- **PagedAttention** borrows OS virtual memory paging: splits KV Cache into small fixed-size **KV blocks** (e.g., 16 tokens/block) allocated on demand—boosting max concurrent batch size by **2x–4x**!

### 2. Continuous (Iteration-Level) Batching
- Static batching forces fast 20-token answers to sit idle waiting for a 2,000-token essay in the same batch.
- **Continuous Batching** schedules at the **single-token iteration boundary**: the instant Request A emits `<EOS>`, a waiting Request D slots into its batch seat on the very next decode step!

### 3. Prefix Caching (Automatic Radix Attention)
- System prompts, tool definitions, and multi-turn conversation histories share identical leading tokens.
- Hashing KV blocks by prefix lets requests **reuse pre-computed KV blocks directly from GPU VRAM (or host DRAM)**—slashing TTFT by **50–90%** on multi-turn chats and agent loops!

### 4. Disaggregated Prefill & Decode + Speculative Decoding
- **Disaggregated Serving**: At massive scale, running a 32K-token Prefill on the same GPU as active Decode batches causes visible streaming stutters. Splitting dedicated **Prefill GPU Pools** and **Decode GPU Pools** (transferring KV Cache over NVLink / InfiniBand RDMA) isolates TTFT from TPOT!
- **Speculative Decoding**: A tiny draft model guesses 4–5 tokens cheaply; the large target model verifies all 5 in a single parallel forward pass—cutting decode latency by **1.5x–2.5x** with mathematically identical output distribution!
