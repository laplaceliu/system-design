# 20. Design a Generative AI Image & Video Platform (Midjourney / Sora)

> **Prompt:** *"Design a large-scale generative AI media platform like Midjourney or Sora that accepts text/image prompts, generates high-resolution images and short videos using diffusion models on GPU clusters, streams live progress previews, enforces safety/watermarking, and delivers media globally."*

<PracticeBar
  difficulty="Medium-Hard"
  level="Senior (L5)"
  duration="45 min"
  :topics="[
    'Async GPU Job Orchestration',
    'Priority & Fair Tenant Queuing',
    'Diffusion Cold-Start & Weight Distribution',
    'Progressive Denoising Previews',
    'Spot vs. Reserved GPU Cost Mixing',
    'NSFW Safety Classifiers & C2PA Watermarking'
  ]"
/>

---

## Phase 1: Clarify Requirements & Scope (0–5 min)

<Dialogue speaker="interviewer" time="00:00">

Welcome! Today let's design a **Generative AI Image & Video Creation Platform**—something like Midjourney or Sora—where users submit text prompts and receive high-resolution AI-generated images or 5–10 second video clips. Where would you like to begin?

</Dialogue>

<Dialogue speaker="candidate" time="00:30">

Awesome problem—diffusion inference has a totally different latency and queuing profile from autoregressive LLM chat! Let me clarify scope first.

On **functional requirements**:
1. Users submit **text-to-image** (e.g., 1024×1024 PNGs, 4 variants per prompt) and **text-to-video** (e.g., 5–10s 1080p MP4 clips) generation requests—optionally specifying model version, aspect ratio, seed, or reference image.
2. Users see **real-time generation progress** (queue position, % complete, and low-res **progressive denoising previews** while generating!).
3. Completed assets are stored durably, browsable in a user gallery, and served rapidly worldwide via CDN.
4. **Safety & Provenance**: Block unsafe/CSAM/NSFW prompts and outputs, and embed tamper-evident provenance metadata (**C2PA / invisible watermarks**).
5. Should we assume models are pre-trained and focus on **async GPU orchestration, queuing/fairness, GPU cost optimization, safety, and media delivery**?

</Dialogue>

<Dialogue speaker="interviewer" time="02:00">

Yes—assume pre-trained diffusion weights (both Image and Video models, plus user-selected LoRA style adapters). Focus deeply on **async job orchestration**, **image vs. video workload isolation**, **GPU scaling & Spot-instance cost savings**, **safety**, and **delivery**.

</Dialogue>

<Dialogue speaker="candidate" time="02:40">

Adding **LoRA style adapters** is a super realistic twist—I'll make sure we design dynamic adapter caching on GPUs! On the **non-functional side**:
- Scale: Roughly how many image and video generations per day, and what are target latencies?
- Tiered UX: Paid "Fast Mode" users expect images in **5–15 seconds** and videos in **1–3 minutes**, while Free/Relaxed-tier users can tolerate longer queuing in exchange for low cost?

</Dialogue>

<Dialogue speaker="interviewer" time="03:25">

Assume **50 million images/day** (each taking ~4 GPU-seconds on an H100/A100) and **2 million 10-second videos/day** (each taking ~60 GPU-seconds across multi-GPU inference). Target **< 10s p95** for Paid Image jobs, **< 3 min** for Paid Video jobs, and maximize GPU cost efficiency!

</Dialogue>

<Dialogue speaker="candidate" time="04:00">

Crystal clear. Here is my roadmap:
1. Quick **GPU-second fleet & media storage estimation**.
2. **Async Job API & Data Model**.
3. **High-level async generation architecture (`Whiteboard v1`)**.
4. **Deep dives** into:
   - **Priority/Fair Queuing & Image/Video Isolation** (preventing 60s video jobs from blocking 4s image jobs),
   - **GPU Cost & Latency Optimization** (Dynamic LoRA caching, Spot + Reserved GPU mixing with checkpointing, P2P weight loading),
   - **Progressive Previews, Dual-Stage Safety & C2PA Watermarking**.
5. **Production ops & wrap-up**.

</Dialogue>

<CoachNote title="Spotting the '4s Image vs. 60s Video' job-duration asymmetry">

Just like mixing OTPs and marketing emails in one queue breaks notifications, mixing **4-second image jobs** and **60-second multi-GPU video jobs** in the same GPU pool causes severe head-of-line blocking and underutilized multi-GPU nodes!

</CoachNote>

---

## Phase 2: Back-of-the-Envelope Estimation (5–10 min)

<Dialogue speaker="candidate" time="05:00">

Let's size **GPU-seconds** (the dominant cost!) and **media storage**:

- **Image Generation GPU Compute**:
  - `50M images/day × 4 GPU-seconds` = **200M GPU-seconds/day**.
  - Divided by `100,000 sec/day` ≈ **2,000 GPUs** average, **~4,000 GPUs** at peak (or ~2,500–3,000 GPUs using Fast/Relaxed queuing to smooth peaks!).
- **Video Generation GPU Compute**:
  - `2M videos/day × 60 GPU-seconds` = **120M GPU-seconds/day**.
  - Divided by `100,000 sec/day` ≈ **1,200 GPUs** average, **~2,400 GPUs** at peak!
- **Control Plane QPS (Tiny!)**:
  - `(50M + 2M) / 100,000` ≈ **520 job submissions/sec** avg, **~1,500 req/sec** peak—effortless for stateless APIs and PostgreSQL!
- **Media Storage Growth**:
  - Images: `50M/day × 1.5 MB` (WebP/PNG) = **75 TB/day**.
  - Videos: `2M/day × 15 MB` (10s 1080p H.264/MP4) = **30 TB/day**.
  - Total: **~105 TB/day** ≈ **~38 PB/year** in Object Storage (S3/R2) behind a **Global CDN**!

Two massive architectural takeaways:
1. **Never use synchronous HTTP request-response for 10s–180s GPU jobs**—use **strict asynchronous job queuing (`202 Accepted`) + SSE/WebSocket progress streaming**!
2. **GPU compute (~5,000+ GPUs) is 90%+ of our COGS**—combining **Reserved GPUs (Fast tier)** with **60–70% cheaper Spot/Preemptible GPUs (Relaxed/Batch tier)** and **LoRA-aware routing** saves tens of millions of dollars per year!

</Dialogue>

<Dialogue speaker="interviewer" time="08:40">

Clean math—especially quantifying that 520 QPS is tiny on the control plane while 5,000+ GPUs and 105 TB/day of media drive the whole architecture. Walk me through the API and data model.

</Dialogue>

---

## Phase 3: API & Data Model (10–15 min)

<Dialogue speaker="candidate" time="09:20">

### Asynchronous Generation API
```http
POST /api/v1/generations
Idempotency-Key: gen_u42_99182
Content-Type: application/json

{
  "media_type": "IMAGE",              // IMAGE | VIDEO
  "model": "diffusion-xl-v3",
  "lora_adapter": "anime-watercolor-v2",
  "priority_tier": "FAST",            // FAST (paid credits) | RELAXED (free/slow)
  "prompt": "Isometric cozy Tokyo bookstore in autumn rain, warm lantern glow",
  "aspect_ratio": "16:9",
  "seed": 429104
}
```
Response (`202 Accepted`):
```json
{
  "job_id": "job_881294",
  "status": "QUEUED",
  "estimated_wait_sec": 4,
  "stream_url": "/api/v1/generations/job_881294/stream"
}
```
The client opens an **SSE stream** (`GET /generations/{job_id}/stream`) to receive `queue_position`, `step_progress (12/30)`, optional low-res `preview_base64`, and finally `completed` with signed CDN asset URLs!

### Data Model (Sharded PostgreSQL + S3/CDN)
```sql
Table: generation_jobs
---------------------------------------------------------------------
job_id            UUID          PRIMARY KEY
user_id           BIGINT        NOT NULL
idempotency_key   VARCHAR(128)  UNIQUE
media_type        ENUM('IMAGE', 'VIDEO')
model_id          VARCHAR(64)   NOT NULL
lora_id           VARCHAR(64)   NULL
priority_tier     ENUM('FAST', 'RELAXED')
prompt_text       TEXT          NOT NULL
prompt_hash       CHAR(64)      -- Enables exact-seed dedup / abuse tracking
status            ENUM('QUEUED', 'RUNNING', 'SUCCEEDED', 'BLOCKED_SAFETY', 'FAILED')
progress_pct      SMALLINT      DEFAULT 0
credit_cost       INT           NOT NULL
s3_asset_keys     JSONB         NULL
created_at        TIMESTAMP
completed_at      TIMESTAMP
```
And we deduct user **generation credits** via a two-phase reservation (hold credits on `QUEUED`, commit on `SUCCEEDED`, auto-refund on `FAILED` or `BLOCKED_SAFETY`!).

</Dialogue>

<Dialogue speaker="interviewer" time="13:30">

Good catch on holding and auto-refunding credits on failure or safety blocks. Sketch out the v1 end-to-end architecture.

</Dialogue>

---

## Phase 4: High-Level Architecture (15–25 min)

<Dialogue speaker="candidate" time="14:15">

Let me draw **Whiteboard v1** showing prompt safety screening, priority queuing, dedicated GPU worker pools, output moderation + watermarking, and CDN delivery.

</Dialogue>

<Whiteboard
  version="Whiteboard v1"
  title="Baseline Generative AI Image & Video Architecture"
  caption="API runs fast text-safety checks and credit holds, enqueues jobs by media type and priority to dedicated GPU pools, streams progress via Redis Pub/Sub, and delivers watermarked outputs via S3 + CDN."
>

```mermaid
flowchart TB
    Client["Web / Mobile / Discord Client"] --> API["Generation API & SSE Gateway"]
    API -->|"1. Check prompt safety (20ms)"| TextSafe["Text Safety Classifier"]
    API -->|"2. Hold credits & persist QUEUED"| JobDB[("PostgreSQL (Jobs & Credits)")]

    API -->|"3. Enqueue by (media, tier)"| QImgFast[["Queue: image.fast"]]
    API -->|"3b."| QVidFast[["Queue: video.fast"]]

    QImgFast --> ImgGPUs["Image GPU Pool (Single-GPU Diffusion)"]
    QVidFast --> VidGPUs["Video GPU Pool (Multi-GPU DiT)"]

    ImgGPUs -->|"4. Step previews"| PubSub[["Redis Pub/Sub -> SSE Progress"]]
    VidGPUs --> PubSub
    PubSub --> API

    ImgGPUs --> PostProc["Output Safety (NSFW) + C2PA Watermark"]
    VidGPUs --> PostProc
    PostProc -->|"5. Upload final asset"| S3[("Object Storage (S3 / R2)")] --> CDN["Global CDN"]
```

</Whiteboard>

<Dialogue speaker="candidate" time="17:45">

Tracing a paid image generation end to end:
1. User submits prompt → **Generation API** runs a fast **Text Safety Classifier (~20 ms)** rejecting banned/CSAM prompts immediately before touching any GPU!
2. API holds credits, persists `QUEUED` in PostgreSQL, and pushes the job to `image.fast`.
3. An **Image GPU Worker** claims the job (with a lease/visibility timeout), runs 25–30 diffusion denoising steps (~4s total), publishing tiny low-res blurry previews every 5 steps via **Redis Pub/Sub → SSE** so the UI feels alive right away!
4. Before exposing the final image to the user, a fast **Output Visual Safety Classifier** (~30 ms) checks the rendered image (catching adversarial prompts that sneaked past text filtering!), embeds **C2PA cryptographic provenance + invisible watermark**, uploads WebP/PNG to **S3**, marks the job `SUCCEEDED`, and pushes the **CDN URL** to the client!

Ready to dive deep into **multi-tenant fairness & LoRA affinity routing**, **Spot GPU preemption + cold-start weight distribution**, and **dual-stage safety & storage cost control**?

</Dialogue>

<Dialogue speaker="interviewer" time="20:30">

Super clear baseline. Let's press on three real production bottlenecks:
1. **LoRA Affinity & Fairness**: We host 500 different user-selected **LoRA style adapters** (~200 MB each) and 10 base models (20 GB each). If Worker #7 randomly pulls a different base model + LoRA on every job, it spends **more time loading weights than generating images**! And how do you stop one power user submitting 500 jobs from stalling everyone else?
2. **Spot GPUs & Preemption**: Running 5,000 on-demand H100s costs a fortune! How do you safely run **60–70% cheaper Spot GPUs** for 60-second video jobs without losing progress when AWS sends a 2-minute preemption notice?
3. **Progressive Previews & Media Cost**: How do you generate progressive previews *without* running a heavy VAE decode on every step—and how do you keep **38 PB/year** of generated media from bankrupting storage?

</Dialogue>

---

## Phase 5: Deep Dives & Bottlenecks (25–40 min)

### Deep Dive 1: Model-Pool Separation, LoRA-Aware Routing & Fair Queuing

<Dialogue speaker="candidate" time="21:30">

Swapping a 20 GB base diffusion checkpoint on and off GPU VRAM takes several seconds—doing that per job would destroy throughput!

**1. Dedicated Base-Model Pools + Dynamic LoRA Caching (vLLM / Punica / S-LoRA Style)**
- **Pin Base Models**: Partition GPU worker pools by **`base_model_id`** (`diffusion-xl-v3` pool vs. `sora-video-v2` pool)—a GPU keeps its 20 GB base weights **permanently resident in VRAM**!
- **Hot LoRA Adapter LRU Cache (VRAM + Host RAM)**:
  - Each LoRA adapter is tiny (~50–200 MB). Each GPU worker reserves ~2 GB of VRAM for the **top 10 hottest LoRAs** and ~64 GB of Host CPU RAM for **300 warm LoRAs** (swapping a 100 MB LoRA over PCIe Gen5 takes **< 5 milliseconds!**).
  - Our **Job Scheduler** uses **Locality-Aware Routing** (consistent hashing on `lora_id` with bounded-load overflow) so requests for `anime-watercolor-v2` land on workers that already have it hot in VRAM—eliminating weight-loading stalls completely!

**2. Preventing Single-User Starvation (Weighted Fair Queuing)**
- If a single API user dumps **500 `FAST` jobs** at once into a plain FIFO queue, User B's single image waits behind all 500!
- **Fix — Virtual Per-User Fair Queuing (DRR / Redis Per-User Queues)**:
  - Track active in-flight + queued jobs per `user_id` (cap concurrent active jobs per user, e.g., max 4 concurrent Fast jobs).
  - Schedule jobs using **Weighted Fair Queuing (or Priority Score = `enqueue_ts + user_active_count × penalty_sec`)** in a Redis Sorted Set! User B (with 0 active jobs) jumps straight to the front, while User A's 500 jobs drain smoothly at 4 concurrent slots without starving anyone!

</Dialogue>

<Whiteboard
  version="Whiteboard v2"
  title="Fair Priority Scheduler, Base-Model Pools & LoRA-Aware Routing"
  caption="Fair priority scoring prevents single-user starvation; LoRA-aware routing directs jobs to pinned base-model GPUs with warm VRAM/RAM adapter caches."
>

```mermaid
flowchart TB
    API["Generation API"] --> FairSched["Fair Priority Scheduler (Per-User Concurrency Cap + WFQ)"]

    FairSched -->|"image.fast (Reserved GPUs)"| ImgFast["Pinned Base-Model Pool: Image Fast (VRAM/RAM LoRA LRU)"]
    FairSched -->|"image.relaxed (Spot GPUs)"| ImgSpot["Image Relaxed Pool (Spot GPUs - 70% Cheaper)"]
    FairSched -->|"video.fast (Reserved Multi-GPU)"| VidFast["Video Fast Pool (4x/8x H100 DiT)"]
    FairSched -->|"video.relaxed (Spot Multi-GPU)"| VidSpot["Video Relaxed Pool (Spot + Step Checkpointing)"]

    LoRAStore[("Regional NVMe / S3 LoRA & Weight Cache")] -.->|"5ms PCIe swap / 20s cold load"| ImgFast
    LoRAStore -.-> ImgSpot
```

</Whiteboard>

<CoachNote title="Why 'Priority Score = enqueue_ts + user_active_count × penalty' is so clean">

Implementing full multi-queue Weighted Fair Queuing from scratch can get complex. A single Redis Sorted Set scored by **`enqueue_timestamp + (user_queued_index × 5s)`** achieves near-identical per-user fairness in 5 lines of code!

</CoachNote>

### Deep Dive 2: Mixing Reserved + Spot GPUs & Surviving Preemption

<Dialogue speaker="interviewer" time="27:15">

Love that fair-queuing score formula and LoRA RAM/VRAM hierarchy. Now explain how you run **60–70% cheaper Spot GPUs** for 60-second video jobs without blowing user SLOs when cloud providers reclaim Spot instances!

</Dialogue>

<Dialogue speaker="candidate" time="28:00">

Spot GPUs are a game changer for GenAI margins—and diffusion jobs are **uniquely well-suited** for Spot because they are **stateless, iterative, and checkpointable**!

1. **Tiered Pool Allocation**:
   - **Reserved / On-Demand Pool**: Sized for baseline `FAST` tier traffic (strict `<10s` image / `<3m` video SLO).
   - **Spot / Preemptible Pool** (diversified across multiple GPU SKUs like `H100`, `A100`, `L40S` and multiple AZs!): Handles 100% of `RELAXED` (free/economy) traffic **plus** overflows to help `FAST` traffic during peaks!
2. **Graceful Spot Preemption Handling (Zero Lost Video Progress!)**:
   - Cloud providers issue an **Instance Termination Notice 30–120 seconds** before reclaiming a Spot VM.
   - The instant our GPU node daemon receives the preemption signal:
     - **Step 1**: Immediately **stop pulling new jobs** from the queue (drain mode).
     - **Step 2**: Finish any short 4-second image job cleanly!
     - **Step 3**: For an in-flight 60-second video job at denoising step `28/50`, dump the compact **intermediate latent tensor** (~20–50 MB—tiny compared to raw RGB video!) to a regional Redis/S3 scratch bucket and immediately re-enqueue the job at **front-of-queue (`resume_step = 28`)**! Another worker picks up at Step 28 and finishes the remaining 22 steps seamlessly!
3. **Fast Cold-Start Weight Loading**:
   - Store sharded `safetensors` weights on **regional high-bandwidth NVMe / Lustre / P2P caches** so newly spun-up Spot GPUs load a 20 GB diffusion model in **~10–15 seconds** instead of 4 minutes from cold S3!

</Dialogue>

### Deep Dive 3: Cheap Progressive Previews, Dual-Stage Safety & 38 PB Storage Control

<Dialogue speaker="interviewer" time="33:15">

Last deep dive:
1. Running a full VAE decoder at steps 5, 10, 15, 20 to show blurry previews adds ~20% GPU overhead—how do you make previews virtually free?
2. How do you enforce **safety on both input and output** AND stop **38 PB/year** of abandoned drafts from exploding your S3 bill?

</Dialogue>

<Dialogue speaker="candidate" time="34:00">

**1. Nearly-Free Progressive Previews (Tiny Approximate Latent Decoder)**
- Never run the heavy 1024×1024 VAE decoder for intermediate previews!
- Diffusion models operate in compressed **latent space** (e.g., `128 × 128 × 4`). Use a **tiny distilled linear/TAESD decoder** (~5 MB model, takes **< 2 milliseconds** on GPU!) to decode a crisp `256×256` WebP preview every 5 steps, emitting it over Redis Pub/Sub → SSE. Total overhead: **< 0.5%**!

**2. Dual-Stage Safety + Cryptographic Provenance (C2PA)**
- **Stage 1 (Pre-GPU Text Safety + Prompt Rewrite)**: Blocks illegal/CSAM/violence prompts in 20 ms before spending a single GPU cycle.
- **Stage 2 (Post-GPU Visual Safety + Perceptual Hash)**: Runs a dedicated vision safety classifier (plus PhotoDNA/CSAM hash matching) on the generated pixels/video keyframes *before* uploading to public CDN URLs. If flagged, quarantine the asset (never show it!), return `BLOCKED_SAFETY`, and log for Trust & Safety review.
- **Provenance**: Embed both **C2PA cryptographic metadata** (industry standard for AI provenance) AND a **robust invisible pixel watermark** (surviving JPEG compression/cropping) right inside the post-processing CPU worker!

**3. Taming 38 PB/Year Storage Costs**
- **Draft vs. Saved Lifecycle**: Most users generate 4 image variants, upscale/save **1**, and abandon the other 3!
  - Store un-saved/free-tier drafts in **WebP** (3x–5x smaller than PNG!) with a **30–90 day S3 Lifecycle Expiration** (or transition to Glacier Instant Retrieval after 60 days).
  - Keep saved/upscaled/paid gallery assets in **S3/Cloudflare R2** (R2 eliminates S3 egress fees!) fronted by **immutable CDN caching**.
- **Prompt + Seed Deduplication**: Hash `(model_id, lora_id, normalized_prompt, seed, params)` so identical deterministic regenerations (or viral template clicks) serve straight from CDN at **\$0 GPU cost**!

</Dialogue>

<Whiteboard
  version="Whiteboard v3"
  title="Spot-Resilient Diffusion Execution, Tiny Preview Decoder & Post-Processing"
  caption="Preemption-safe latent checkpointing protects long video runs on Spot GPUs; 2ms TAESD previews, dual-stage safety, C2PA watermarking, and tiered R2/S3 storage control UX and cost."
>

```mermaid
flowchart LR
    GPU["GPU Worker (Denoising Step 1..50)"] -->|"Every 5 steps: 2ms TAESD"| Preview["256px WebP Preview -> Redis Pub/Sub -> SSE"]
    GPU -.->|"Spot Preemption Notice!"| LatCkpt[("Latent Tensor Checkpoint (20MB) -> Re-Queue Step N")]

    GPU -->|"Final Pixels"| SafeVis["Visual NSFW / CSAM Classifier"]
    SafeVis -->|"Blocked"| Quar["Quarantine & Audit Log"]
    SafeVis -->|"Clean"| Watermark["C2PA Metadata + Invisible Watermark + WebP/MP4 Encode"]
    Watermark --> ObjStore[("S3 / R2 (30d Draft TTL / Long-Term Saved)")] --> CDN["Global CDN"]
```

</Whiteboard>

<CoachNote title="Why mentioning 'Latent Tensor Checkpointing (~20 MB)' + 'TAESD 2ms Previews' stands out">

Knowing that diffusion runs in compressed latent space unlocks *both* ultra-cheap progressive previews (2 ms TAESD instead of full VAE decode) and tiny preemption checkpoints (~20 MB latent tensor instead of gigabytes of uncompressed frames)!

</CoachNote>

---

## Phase 6: Wrap-up & Production Readiness (40–45 min)

<Dialogue speaker="interviewer" time="40:15">

With a few minutes left, what operational metrics, abuse vectors, and cost levers would you monitor once launched?

</Dialogue>

<Dialogue speaker="candidate" time="40:45">

Four critical production guardrails:

1. **Key Production Metrics**:
   - **Queue Wait Time vs. Inference Time** (`p50/p95`) split by `(media_type, priority_tier)`—so we know immediately whether slowness is queue backlog or GPU degradation!
   - **GPU Utilization % & Spot Preemption Resume Rate** (alert if regional Spot revocations spike so we shift capacity to backup AZs/SKUs).
   - **LoRA Cache Hit Rate** (target `> 90%`) and **Cost per Generated Image/Video**.
   - **Pre-GPU vs. Post-GPU Safety Block Rate** (a spike in Post-GPU blocks means users discovered a new jailbreak bypassing text filters!).
2. **Abuse & Free-Tier Farming Defense**:
   - Free GPU credits attract massive bot farms! Enforce account verification, per-IP/device generation quotas, and lower-priority `RELAXED` queues for unverified accounts.
3. **Graceful Degradation During Viral Spikes**:
   - When `image.fast` saturates, automatically reduce default batch variants from 4 images to 2 (or switch from 30 steps to a distilled 8-step Turbo/LCM sampler!) to double fleet throughput instantly!

</Dialogue>

<Dialogue speaker="interviewer" time="43:40">

Dynamically falling back to a distilled 8-step sampler during viral spikes and watching the Pre-GPU vs. Post-GPU safety block ratio as a jailbreak detector are awesome ideas. Great interview!

</Dialogue>

---

## Summary

### 1. Final Architecture Overview

A generative AI image & video platform pairs **fair asynchronous GPU job orchestration** with **Spot-resilient diffusion serving and dual-stage safety**:

- **Async Ingestion & Fairness**: Generation API runs a **20 ms Text Safety check**, holds user credits, returns `202 Accepted` + SSE progress URL, and schedules jobs via **Weighted Fair Queuing** separated by **`(media_type, priority_tier)`** so 60s video runs never block 4s images.
- **Cost-Efficient GPU Serving**: Base models stay pinned in VRAM; **LoRA-aware routing** hits warm VRAM/Host-RAM adapter caches (<5 ms swap); **Reserved GPUs** guarantee `FAST` SLOs while **60–70% cheaper Spot GPUs** (with **20 MB latent-tensor preemption checkpointing**) absorb `RELAXED` and burst workloads.
- **Previews, Safety & Delivery**: Tiny **2 ms TAESD decoders** stream progressive previews via Redis Pub/Sub; post-GPU **Visual Safety + C2PA/invisible watermarking** guard outputs before writing WebP/MP4 to **S3/R2 + Global CDN** with aggressive draft TTL tiering.

### 2. Key Trade-offs Matrix

| Decision | Options Considered | Chosen Approach | Why |
| :--- | :--- | :--- | :--- |
| **API Interaction** | Sync HTTP vs. Async `202` + SSE Progress | **Async Queue (`202`) + SSE Stream** | 10s–180s diffusion jobs exceed HTTP proxy timeouts and need live queue/preview UX. |
| **GPU Pool Topology** | Single shared pool vs. Pinned Base-Model Pools + LoRA Affinity | **Pinned Base-Model Pools + LoRA-Aware Routing** | Eliminates multi-second 20 GB base-weight swapping while keeping 500 LoRAs swappable in <5 ms over PCIe. |
| **Compute Economics** | 100% On-Demand vs. Reserved + Spot w/ Latent Checkpoints | **Reserved (Fast Baseline) + Spot (Relaxed + Burst)** | Cuts GPU COGS by 40–60% while latent checkpointing protects 60s video runs from Spot revocations. |
| **Progressive Previews** | Full VAE decode every 5 steps vs. 2 ms TAESD Latent Decoder | **2 ms TAESD Approximate Decoder** | Keeps preview overhead under 0.5% instead of wasting 20% GPU compute. |
| **Safety Enforcement** | Text filter only vs. Dual-Stage (Pre-GPU Text + Post-GPU Vision) | **Dual-Stage Text + Vision + C2PA Watermark** | Text filter saves GPU spend on obvious violations; Vision filter catches adversarial jailbreaks before CDN publish. |

### 3. Reusable Design Patterns

1. **Job-Duration Lane Isolation + Weighted Fair Queuing**: Always separate short (4s) vs. long (60s+) compute jobs and penalize per-user concurrency so one user can't monopolize a GPU fleet.
2. **Pinned Heavy Base + Dynamic Light Adapter Caching**: Keep giant shared weights resident in VRAM while routing lightweight per-request adapters (LoRAs) via locality-aware hashing.
3. **Preemption-Safe Latent Checkpointing**: Checkpointing tiny intermediate state (~20 MB) unlocks 70% cheaper Spot GPUs for long-running iterative workloads.
4. **Dual-Stage Safety Gate (Pre-Compute + Post-Compute)**: Cheap ingress filters protect compute budgets; egress classifiers protect users and detect new jailbreaks.

### 4. Common Pitfalls & Interview Red Flags

- **Handling 60s video generation synchronously inside HTTP requests**: Drops connections and ties up API workers.
- **Mixing 4s images and 60s multi-GPU videos in one FIFO queue**: Causes terrible head-of-line blocking and fragmented multi-GPU scheduling.
- **Swapping 20 GB base checkpoints on every job**: Spends more GPU time on PCIe/S3 I/O than actual diffusion math.
- **Skipping Post-GPU visual safety checks**: Adversarial prompts easily bypass text-only keyword filters.
- **Storing 38 PB/year of abandoned uncompressed PNG drafts forever**: Quietly explodes cloud storage bills.

### 5. Useful English Phrases from This Interview

- *"Unlike autoregressive LLM chat, diffusion generation is an asynchronous batch-like GPU workload—so we return `202 Accepted` immediately and stream denoising progress over SSE."*
- *"Pinning 20 GB base models to dedicated GPU pools while caching 100 MB LoRAs across VRAM and Host RAM eliminates multi-second weight-loading stalls."*
- *"Scoring our Redis fair queue by `enqueue_ts + user_active_count × penalty` guarantees one power user submitting 500 prompts never starves other users."*
- *"When AWS sends a Spot preemption notice mid-video, we checkpoint the tiny 20 MB latent tensor and re-enqueue at Step 28 so zero GPU work is wasted."*
- *"A sudden spike in Post-GPU visual safety blocks relative to Pre-GPU text blocks is our fastest early-warning signal that users found a new prompt jailbreak."*
