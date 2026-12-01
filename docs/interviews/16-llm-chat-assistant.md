# 16. Design an LLM Chat Platform (ChatGPT / Claude)

> **Prompt:** *"Design a large-scale conversational AI platform like ChatGPT or Claude that streams real-time token responses from large language models, manages multi-turn conversation histories, and serves millions of concurrent users efficiently on expensive GPU clusters."*

<PracticeBar
  difficulty="Hard"
  level="Senior / Staff (L5–L6)"
  duration="45 min"
  :topics="[
    'SSE Token Streaming & Abort',
    'Prefill vs. Decode Disaggregation',
    'KV Cache & PagedAttention (vLLM)',
    'Continuous Batching & Prefix Caching',
    'Context Window & Conversation Tree',
    'TTFT / TPOT SLOs & GPU Autoscaling'
  ]"
/>

---

## Phase 1: Clarify Requirements & Scope (0–5 min)

<Dialogue speaker="interviewer" time="00:00">

Thanks for joining! Today let's design a consumer and enterprise conversational AI platform—think ChatGPT or Claude. Where would you like to start?

</Dialogue>

<Dialogue speaker="candidate" time="00:30">

Excited for this one—LLM serving blends classic distributed backend engineering with GPU memory and scheduling physics. Let me align on scope first.

On **functional requirements**:
1. Users start **multi-turn conversations**, send prompts, and receive **real-time streamed token responses** (with a "Stop Generating" button).
2. Conversations persist across sessions and devices—including **editing/branching** an earlier turn or regenerating a response.
3. Users can choose between **multiple model tiers** (e.g., a fast lightweight model vs. a flagship 70B+ frontier model).
4. Should we assume the **model weights are already trained**, and focus tightly on **serving, streaming, conversation state, and GPU efficiency**—leaving web search/RAG and autonomous coding agents for separate designs?

</Dialogue>

<Dialogue speaker="interviewer" time="01:55">

Yes—assume pre-trained model weights are ready. Focus deeply on **real-time token streaming**, **conversation history & context management**, **GPU inference throughput/latency**, and **handling viral traffic spikes**.

</Dialogue>

<Dialogue speaker="candidate" time="02:35">

Awesome. On the **non-functional side**:
- What scale are we designing for (DAU, prompts/day, average prompt & response length)?
- What are our streaming latency SLOs—specifically **TTFT (Time-to-First-Token)** and **TPOT (Time-Per-Output-Token)**?
- Availability & Safety: High availability with graceful degradation (e.g., queuing or falling back to a smaller model during extreme load) plus basic safety moderation without stalling the stream?

</Dialogue>

<Dialogue speaker="interviewer" time="03:20">

Assume **100 million DAU**, **500 million prompts/day**, averaging **1,500 input tokens** (including conversation history) and **400 output tokens** per turn. Target **TTFT under 500 ms p95** and **TPOT under 30 ms (~33+ tokens/sec)** so streaming feels effortless.

</Dialogue>

<Dialogue speaker="candidate" time="04:00">

Great constraints! Here's my roadmap for the next 40 minutes:
1. Quick **token throughput, KV cache VRAM, and GPU fleet sizing**.
2. **Streaming protocol (SSE vs. WebSockets) & conversation data model**.
3. **High-level end-to-end architecture (`Whiteboard v1`)**.
4. **Deep dives** into:
   - **Inside the GPU Inference Engine** (Continuous Batching, PagedAttention, Prefix Caching, Prefill/Decode Disaggregation),
   - **Multi-turn Context Window Management & Session Stickiness**,
   - **Traffic Spikes, Model Fallback & GPU Cold-Start Mitigation**.
5. **Production SLOs & wrap-up**.

</Dialogue>

<CoachNote title="Introducing TTFT and TPOT right in Phase 1">

In LLM serving, total request latency (`12 seconds` for a 400-token answer) is the wrong metric! Immediately breaking latency into **TTFT (perceived responsiveness)** and **TPOT (streaming smoothness)** shows deep AI infrastructure fluency.

</CoachNote>

---

## Phase 2: Back-of-the-Envelope Estimation (5–10 min)

<Dialogue speaker="candidate" time="05:00">

Let's size **tokens/sec** and **GPU fleet capacity**—because GPUs dominate both cost and architecture here:

- **Request & Token Throughput**:
  - `500M prompts/day / 100,000` = **5,000 prompts/sec** average, **~15,000 prompts/sec** at peak!
  - **Input tokens/sec (Prefill)**: `15,000 × 1,500` ≈ **22.5M input tokens/sec** at peak.
  - **Output tokens/sec (Decode)**: `15,000 × 400` = **6M output tokens/sec** at peak!
- **GPU Fleet Sizing (Flagship 70B FP8 Model)**:
  - Model weights: `70B params × 1 byte (FP8)` = **70 GB** (fits across **2× H100 80 GB GPUs** with Tensor Parallelism `TP=2`, leaving ~90 GB of HBM3 free for KV Cache!).
  - KV Cache per concurrent 2K-token request on 70B GQA FP8: ~320 MB → 90 GB holds **~250 concurrent requests** per 2-GPU replica!
  - One 2×H100 node outputs roughly **3,000–4,000 tokens/sec** under continuous batching at `<30 ms` TPOT.
  - To sustain **6M output tokens/sec** peak → **`~1,500 to 2,000` 2×H100 replicas (~3,000–4,000 H100 GPUs)**!
- **Conversation Storage**:
  - `500M turns/day × ~4 KB` (prompt + response text) = **2 TB/day** ≈ **730 TB/year**—easily handled by a sharded document/wide-column store!

Two huge architectural takeaways:
1. **Every 2x gain in GPU utilization (via PagedAttention, Continuous Batching, Prefix Caching) literally saves tens of millions of dollars/year in H100 spend!**
2. **Long-lived streaming connections**: `15,000 req/s × ~12 sec avg generation` = **~180,000 concurrent open streams** at peak—our stateless API gateway tier must handle hundreds of thousands of open HTTP streams cleanly.

</Dialogue>

<Dialogue speaker="interviewer" time="08:50">

Connecting 6M output tokens/sec directly to ~3,500 H100s—and showing why 180K concurrent open streams matter for the edge tier—is crystal clear. Walk me through the API and data model.

</Dialogue>

---

## Phase 3: Protocol, API & Data Model (10–15 min)

<Dialogue speaker="candidate" time="09:30">

### Streaming Transport: Server-Sent Events (SSE) over HTTP/2
Why **SSE (`text/event-stream`)** instead of WebSockets for LLM chat?
- Each turn is strictly **client sends 1 prompt → server streams 400 tokens back** (unidirectional server streaming).
- SSE runs over standard HTTP/2, traverses corporate firewalls and CDNs seamlessly, supports built-in automatic reconnect with `Last-Event-ID`, and lets load balancers route cleanly per turn.
- If the user clicks **"Stop Generating"**, the client simply closes the HTTP stream (or sends `POST /conversations/{id}/cancel`), which immediately propagates a `CANCEL` RPC down to the GPU scheduler to free that sequence's KV Cache!

### Core API
```http
POST /api/v1/conversations/{conv_id}/messages
Idempotency-Key: msg_9921_turn_4
Accept: text/event-stream

{
  "parent_message_id": "m_881",   // Enables branching & editing earlier turns!
  "model": "flagship-70b",
  "content": "Explain how PagedAttention reduces VRAM fragmentation."
}
```
Streamed SSE chunks:
```text
event: token
data: {"message_id":"m_882","seq":1,"delta":"PagedAttention"}

event: done
data: {"message_id":"m_882","usage":{"prompt_tokens":1420,"completion_tokens":385}}
```

### Data Model: Conversation Tree (Supporting Regenerate & Edit)
Instead of a flat list of messages, store messages as a **tree (`parent_message_id`)** so users can edit Turn 2 or click "Regenerate" without destroying earlier branches!

```sql
-- 1. Conversations Metadata (Sharded PostgreSQL by user_id)
Table: conversations
-------------------------------------------------------------------
conversation_id   UUID          PRIMARY KEY
user_id           BIGINT        NOT NULL
title             VARCHAR(255)
active_leaf_id    UUID          -- Points to current branch tip
model_id          VARCHAR(64)
updated_at        TIMESTAMP

-- 2. Message Tree (ScyllaDB / DynamoDB / Sharded PG by conversation_id)
Table: messages
-------------------------------------------------------------------
conversation_id   UUID
message_id        UUID
parent_message_id UUID          NULL
role              ENUM('SYSTEM', 'USER', 'ASSISTANT')
content           TEXT
token_count       INT           -- Precomputed so context assembly is O(1)!
status            ENUM('STREAMING', 'COMPLETED', 'ABORTED', 'MODERATED')
created_at        TIMESTAMP
PRIMARY KEY (conversation_id, message_id)
```

Notice we store **`token_count`** right on every message row so assembling a 128K context window doesn't re-tokenize 50 previous messages on every turn!

</Dialogue>

<Dialogue speaker="interviewer" time="13:45">

Modeling conversations as a `parent_message_id` tree with precomputed `token_count` is super clean. Sketch out the v1 end-to-end architecture.

</Dialogue>

---

## Phase 4: High-Level Architecture (15–25 min)

<Dialogue speaker="candidate" time="14:30">

Let me draw **Whiteboard v1** showing the Chat Orchestrator, Conversation Store, Safety Layer, and GPU Inference Cluster.

</Dialogue>

<Whiteboard
  version="Whiteboard v1"
  title="Baseline LLM Chat & Token Streaming Architecture"
  caption="Chat Orchestrator assembles conversation context, runs parallel input safety checks, streams tokens via gRPC from vLLM GPU clusters back over SSE, and persists completed turns."
>

```mermaid
flowchart TB
    Client["Web / Mobile Client (SSE)"] --> Edge["API Gateway / Edge Proxy (HTTP/2 SSE)"]
    Edge --> ChatSvc["Chat Orchestrator (Stateless)"]

    ChatSvc -->|"1. Fetch active branch + cache"| ConvCache[("Redis Hot Context + Message DB")]
    ChatSvc -->|"2. Input safety check"| Safety["Input / Output Guardrail Service"]
    ChatSvc -->|"3. Route prompt (gRPC stream)"| Router["Inference Router (KV-Cache Aware)"]

    Router --> GPU1["GPU Inference Pool (vLLM / TensorRT-LLM)"]
    GPU1 -.->|"4. Stream tokens back"| ChatSvc
    ChatSvc -.->|"5. Async persist turn + billing"| Kafka[["Kafka: chat_turns & telemetry"]]
```

</Whiteboard>

<Dialogue speaker="candidate" time="17:45">

Walking through a user turn end to end:
1. Client sends `POST /conversations/{id}/messages` over HTTP/2 SSE.
2. **Chat Orchestrator** checks user quota (TPM/RPM), loads the active conversation branch from **Redis** (hot recent chats) or **Message DB**, constructs the prompt within the model's context budget, and fires a fast **input safety check** (~15 ms classifier) in parallel.
3. The **Inference Router** forwards the tokenized prompt over internal gRPC streaming to an inference engine (**vLLM / TensorRT-LLM / SGLang**) hosting `flagship-70b`.
4. As the GPU decodes each token (~25 ms), it streams immediately back through `Chat Orchestrator → Edge Proxy → Client` over SSE (with lightweight rolling output moderation checking every ~20 tokens).
5. On `<EOS>` (or user abort), `Chat Orchestrator` persists the final assistant message and `token_count` to `Message DB` + `Redis`, and emits usage telemetry to Kafka!

Does v1 make sense before we dive deep into **GPU serving physics (PagedAttention, Prefix Caching, Disaggregation)**, **multi-turn context management**, and **GPU burst resilience**?

</Dialogue>

<Dialogue speaker="interviewer" time="20:30">

Very crisp v1. Now let's dig into the three hardest AI systems challenges:
1. **Inside the GPU Pool**: How do you actually achieve **TTFT < 500 ms** AND **TPOT < 30 ms** simultaneously at 15K prompts/sec without wasting half your H100 VRAM?
2. **Multi-Turn Prefix Reuse & Long Contexts**: In a 20-turn conversation (now 25,000 tokens long!), how do you avoid recomputing Prefill over all 25,000 tokens on Turn 21—and what happens when history exceeds the context window?
3. **Resilience & Cost**: What happens during a viral launch spike when GPU autoscaling takes **5–10 minutes** (because downloading 70 GB model weights is slow!)?

</Dialogue>

---

## Phase 5: Deep Dives & Bottlenecks (25–40 min)

### Deep Dive 1: Inside the GPU Serving Engine (Continuous Batching, PagedAttention & Disaggregation)

<Dialogue speaker="candidate" time="21:30">

This is where LLM systems diverge completely from web apps—because **Prefill** and **Decode** fight for opposite GPU resources (see [LLM Inference & GPU Serving](/building-blocks/llm-inference-serving)):

1. **Continuous (Iteration-Level) Batching + PagedAttention**:
   - **PagedAttention (vLLM)** breaks KV Cache into tiny **16-token virtual VRAM blocks** allocated dynamically instead of reserving huge contiguous `max_seq_len` buffers—eliminating 60–80% VRAM fragmentation and tripling concurrent batch size!
   - **Continuous Batching** packs new requests into the batch on the very next token step the moment any sequence finishes (`<EOS>`), maximizing GPU utilization.
2. **Solving Prefill/Decode Interference (Chunked Prefill & Disaggregation)**:
   - Suppose 100 users are streaming smoothly at 25 ms/token (Decode), and suddenly ONE user pastes a **60,000-token PDF**!
   - Running that massive 60K-token Prefill on the *same* GPU pauses all 100 active Decode streams for **2 full seconds**—visible UI stutter!
   - **Fix A — Chunked Prefill**: Slice the 60K prompt into 2K-token chunks interleaved with Decode steps so Decode never stalls for more than ~30 ms.
   - **Fix B — Disaggregated Prefill & Decode Pools** *(Frontier scale, e.g., DistServe / Mooncake)*: Dedicate **Prefill GPU nodes** (optimized for Tensor Core FLOPs / TTFT) and **Decode GPU nodes** (optimized for HBM bandwidth / high batch size)! The Prefill node processes the prompt once, streams the resulting KV Cache over **NVLink / InfiniBand RDMA** (<10 ms) to a Decode node, and the Decode node streams tokens smoothly with zero interference!
3. **Speculative Decoding**:
   - Pair `flagship-70b` with a tiny `3B` draft model (or Medusa/EAGLE heads) that predicts 4–5 tokens ahead, verified in one parallel forward pass by the 70B model—cutting TPOT by **~1.8x** with mathematically identical quality!

</Dialogue>

<Whiteboard
  version="Whiteboard v2"
  title="Disaggregated Prefill/Decode GPU Architecture & KV-Cache-Aware Routing"
  caption="KV-Cache-aware routing directs multi-turn prompts to warm Prefill workers; KV blocks transfer over RDMA to dedicated Decode GPUs for stutter-free streaming."
>

```mermaid
flowchart LR
    ChatSvc["Chat Orchestrator"] --> Router["Prefix-Aware Inference Router"]

    Router -->|"Sticky hash on conv prefix"| Prefill["Prefill GPU Pool (Compute-Optimized + Radix Prefix Cache)"]
    Prefill -->|"RDMA KV-Cache Transfer (InfiniBand)"| Decode["Decode GPU Pool (PagedAttention + Continuous Batching)"]
    Decode -->|"SSE Token Stream (TPOT < 30ms)"| ChatSvc

    DRAM[("Host DRAM / NVMe KV Offload Pool")] <-->|"Evict / Restore warm prefixes"| Prefill
```

</Whiteboard>

<CoachNote title="Why Disaggregated Prefill & Decode signals top-tier LLM Infra mastery">

Many candidates say *"just scale vLLM horizontally."* Explaining *why* a single 60K-token Prefill causes tail-latency stutters for 100 concurrent Decode users—and solving it with **Chunked Prefill** and **Prefill/Decode Disaggregation over RDMA**—is the exact architecture behind modern frontier serving stacks.

</CoachNote>

### Deep Dive 2: Prefix Caching, Sticky Routing & Context Window Management

<Dialogue speaker="interviewer" time="27:30">

Love the disaggregated Prefill/Decode explanation. Now trace **Turn 21 of a 25,000-token conversation**: if Round-Robin load balancing sends Turn 21 to a random Prefill GPU, doesn't it still have to recompute 25,000 tokens of Prefill?

</Dialogue>

<Dialogue speaker="candidate" time="28:15">

Spot on—naive Round-Robin destroys **Prefix Cache hit rate**! Here's how we make Turn 21 almost free:

1. **Prefix-Aware Consistent Routing (Locality-Aware Load Balancing)**:
   - Every Prefill engine maintains a **Radix Tree Prefix Cache** hashing KV blocks by `(system_prompt + conversation_prefix)`—and spills evicted warm KV blocks into cheaper **Host DRAM / NVMe** (e.g., 1 TB CPU RAM per H100 host!).
   - Our **Inference Router** uses **Consistent Hashing (with bounded-load overflow)** on `(model_id, conversation_id)` (or the hash of the first 2K prompt tokens) so Turn 21 lands on the **exact same Prefill replica** that processed Turn 20!
   - Result: All 24,500 historical tokens hit the Radix Prefix Cache directly—we only run Prefill on the **500 brand-new tokens**, slashing TTFT from **~2.5 seconds down to ~150 ms** and cutting Prefill GPU compute by **>80%**!
2. **When History Exceeds the Model Context Window (e.g., > 128K tokens)**:
   - Keep the **System Prompt** pinned at the top and the **latest `K` turns** verbatim at the bottom.
   - Asynchronously run a lightweight background model to **compress/summarize older middle turns** into a compact `rolling_summary` block stored on the conversation branch (never modifying raw historical messages in `Message DB` so the UI still renders full history!).
   - Also handle **client disconnects gracefully**: if a user's mobile phone loses signal mid-stream, buffer generated tokens in a short-TTL **Redis Stream (`stream:{message_id}`)** for 60 seconds so the app reconnects with `Last-Event-ID` and catches up seamlessly without wasting a second GPU run!

</Dialogue>

### Deep Dive 3: GPU Autoscaling, Cold Starts & Viral Traffic Spikes

<Dialogue speaker="interviewer" time="33:30">

Final deep dive: unlike stateless Node/Go pods that scale out in 5 seconds, spinning up a new H100 pod and downloading a **70 GB checkpoint from S3** takes **5–10 minutes**! How do you survive a sudden 3x viral spike without melting TTFT?

</Dialogue>

<Dialogue speaker="candidate" time="34:15">

GPU cold start is one of the biggest operational realities in AI serving. We attack it from **both** supply speed and demand shaping:

**1. Slashing GPU Cold-Start Latency (from 8 min → ~30 seconds)**:
- Never pull 70 GB sequentially from standard S3 over a single TCP stream!
- Pre-stage sharded safetensors weights in **high-throughput regional NVMe caches / Lustre / P2P weight streaming (like Dragonfly or S3 Express One Zone)** + **Tensorizer / memory-mapped zero-copy loading** straight from host PCIe Gen5 NVMe to GPU HBM at ~20+ GB/s → loads 70 GB across 2 GPUs in **~15–30 seconds**!
- Keep a small **over-provisioned Warm Standby Pool** (e.g., 15% headroom serving low-priority offline batch evals/summarization jobs that can be **preempted in < 2 seconds** the instant interactive chat spikes!).

**2. Graceful Demand Shaping & Priority Queuing**:
- **Tiered Priority Queues**: Paid / Enterprise tiers get priority scheduling ahead of Free-tier traffic during saturation.
- **Smart Capacity-Aware Fallback**: When `flagship-70b` queue wait exceeds our 500 ms TTFT budget, automatically route Free-tier or simple prompts (via a fast 5 ms intent router) to our **smaller, 5x faster `fast-8b` model**—keeping the platform fast and responsive instead of timing out!
- **Per-User Concurrency & Token Limits**: Enforce at most 1–2 concurrent active streams per user (preventing scripted fan-out abuse) and dynamic TPM quotas.

</Dialogue>

<Whiteboard
  version="Whiteboard v3"
  title="Production Elastic LLM Serving with Warm Preemptible Pool & Streaming Recovery"
  caption="Preemptible batch GPUs absorb sudden spikes in seconds; P2P NVMe weight loading slashes cold starts; Redis Streams allow seamless mobile reconnects."
>

```mermaid
flowchart TB
    Clients["Global Clients (Free / Pro / Enterprise)"] --> Edge["Edge SSE Proxy (Auth + TPM Quota)"]
    Edge --> ChatSvc["Chat Orchestrator (Context Compaction + Redis Stream Buffer)"]
    ChatSvc -->|"Reconnect Last-Event-ID"| StreamBuf[("Redis Stream Buffer (60s TTL)")]

    ChatSvc --> Router["KV-Aware & Priority Router"]
    Router -->|"Paid / Complex"| Flagship["Flagship 70B Pool (Prefill + Decode)"]
    Router -->|"Overflow / Simple"| FastModel["Fast 8B Fallback Pool"]

    BatchGPUs["Warm Batch GPU Pool (Offline Evals)"] -.->|"Preempt in <2s on Spike"| Flagship
    WeightCache[("Regional NVMe / P2P Weight Store")] -.->|"30s Fast Weight Load"| Flagship
```

</Whiteboard>

<CoachNote title="Why 'Preempting Offline Batch GPUs in 2 Seconds' is a killer answer">

Keeping idle H100s sitting at 0% utilization just for headroom wastes millions of dollars. Running **interruptible offline jobs** (batch summarization, synthetic data generation, eval runs) on your headroom GPUs lets you stay near 95% fleet utilization while reclaiming instant interactive capacity in **< 2 seconds** when chat traffic spikes!

</CoachNote>

---

## Phase 6: Wrap-up & Production Readiness (40–45 min)

<Dialogue speaker="interviewer" time="40:15">

We have a few minutes left. What key production metrics, safety traps, and operational safeguards would you put on your dashboard?

</Dialogue>

<Dialogue speaker="candidate" time="40:45">

Four critical production pillars:

1. **GPU & User-Facing SLOs**:
   - **TTFT (`p50/p95 < 500 ms`)** and **TPOT (`p50/p95 < 30 ms`)** broken down by model and prompt-length bucket (1K vs. 32K tokens).
   - **KV Cache utilization %** and **Prefix Cache hit rate** (if hit rate drops suddenly, check router stickiness or system-prompt drift!).
   - **GPU Model FLOPs Utilization (MFU)** and **queue wait time** (driving predictive autoscaling).
2. **Streaming Safety & Moderation**:
   - Run fast input classifiers in parallel with Prefill (so benign prompts pay 0 ms extra TTFT!) and run incremental **output moderation** on sliding token windows—cleanly replacing the SSE stream with a safe refusal message if a violation triggers mid-generation.
3. **Graceful Aborts & Zombie Streams**:
   - Propagate client disconnects immediately to cancel GPU generation—an uncanceled zombie 2,000-token generation wastes precious Decode slots and KV Cache!
4. **Silent Hardware Degradation (GPU Stragglers)**:
   - GPUs suffer silent ECC memory errors and NVLink degradation that slow one replica by 3x without crashing it. Continuously monitor per-replica TPOT and automatically cordon/drain slow GPU nodes!

</Dialogue>

<Dialogue speaker="interviewer" time="43:40">

Catching zombie uncanceled generations, parallelizing safety checks with prefill, and cordoning slow ECC-degraded GPU stragglers shows real-world LLM serving experience. Fantastic interview!

</Dialogue>

---

## Summary

### 1. Final Architecture Overview

A production LLM chat platform optimizes **GPU VRAM utilization and streaming tail latency** while keeping the application tier stateless and resilient:

- **Edge & Orchestration**: Clients stream turns over **HTTP/2 SSE**; the **Chat Orchestrator** maintains a **tree-structured conversation store** (`parent_message_id` + precomputed `token_count`), buffers active streams in **Redis Streams** for mobile reconnects, and runs rolling context compaction for long histories.
- **KV-Aware GPU Serving**: A **Prefix-Aware Router** hashes `(model_id, conversation_id)` to maximize **Radix Prefix Cache hits** (>80% compute saved on multi-turn chats), feeding **Disaggregated Prefill & Decode GPU Pools** running **PagedAttention + Continuous Batching + Speculative Decoding**.
- **Elasticity & Cost Control**: **Preemptible batch GPUs** absorb viral spikes in <2 seconds, **P2P NVMe weight caches** cut GPU cold starts to ~30 seconds, and priority queues + **small-model fallback** protect paid TTFT SLOs.

### 2. Key Trade-offs Matrix

| Decision | Options Considered | Chosen Approach | Why |
| :--- | :--- | :--- | :--- |
| **Streaming Protocol** | HTTP Polling vs. WebSockets vs. HTTP/2 SSE | **HTTP/2 SSE (+ Cancel RPC)** | Ideal for unidirectional token streaming, CDN/firewall friendly, native `Last-Event-ID` reconnect, easy load balancing. |
| **GPU Batching & Memory** | Static Batching vs. PagedAttention + Continuous Batching | **PagedAttention + Continuous Batching** | Eliminates 60–80% KV Cache fragmentation and slots new requests in at every token iteration (2x–4x higher throughput). |
| **Prefill / Decode Layout** | Co-located vs. Chunked Prefill vs. Disaggregated Pools | **Chunked Prefill (Medium) / Disaggregated over RDMA (Massive)** | Prevents a single 60K-token prompt from pausing 100 active streaming Decode users. |
| **Load Balancing** | Random / Round-Robin vs. Prefix-Aware Consistent Hashing | **Bounded-Load Prefix-Aware Hashing** | Routes Turn 21 to the warm Prefill replica holding Turn 20's KV Cache—slashing TTFT by 50–90%. |
| **Spike Headroom** | Idle GPUs vs. Cold Autoscaling vs. Preemptible Batch Pool | **Preemptible Batch Pool + Fast NVMe Weight Load** | Maintains ~95% GPU utilization while reclaiming interactive capacity in <2s instead of waiting 8 min for S3 downloads. |

### 3. Reusable Design Patterns

1. **Prefill/Decode Disaggregation**: Separating compute-bound ingestion from memory-bandwidth-bound streaming so heavy prompts never degrade interactive tail latency.
2. **Locality-Aware Prefix Routing**: Hashing requests by shared prefix/session ID turns stateless GPU pools into high-hit-rate KV caches.
3. **Preemptible Headroom Pools**: Running interruptible offline workloads on peak-buffer GPUs gives instant elasticity without burning money on idle H100s.
4. **Redis Stream Replay Buffer**: Buffering ephemeral SSE tokens for 60s lets flaky mobile clients resume mid-generation without re-running expensive inference.

### 4. Common Pitfalls & Interview Red Flags

- **Measuring only total request latency instead of TTFT & TPOT**: Misses the entire UX and physics of streaming LLMs.
- **Using Round-Robin load balancing across LLM replicas**: Destroys multi-turn Prefix Cache hits and wastes huge Prefill compute.
- **Assuming GPU pods autoscale in 5 seconds like stateless web pods**: Ignoring 70–140 GB model weight download times breaks during real traffic spikes.
- **Forgetting to cancel GPU generation on client disconnect**: Zombie streams silently burn expensive KV Cache and Decode slots.
- **Running heavy moderation sequentially before Prefill**: Adds unnecessary TTFT delay when fast input safety checks can run in parallel.

### 5. Useful English Phrases from This Interview

- *"Total latency is the wrong metric for streaming LLMs—we need to separate TTFT, which is prefill compute-bound, from TPOT, which is decode memory-bandwidth-bound."*
- *"PagedAttention borrows OS virtual memory paging to eliminate 60–80% of KV Cache VRAM fragmentation."*
- *"Naive round-robin routing destroys multi-turn prefix caching; bounded-load consistent hashing on `conversation_id` cuts Turn 21 TTFT by over 80%."*
- *"Rather than leaving H100s idle for traffic spikes, we run preemptible offline eval jobs on headroom GPUs and reclaim them in under two seconds."*
- *"Whenever a user clicks Stop or drops off Wi-Fi, we must propagate cancellation straight to the GPU scheduler so zombie generations don't hold KV Cache."*
