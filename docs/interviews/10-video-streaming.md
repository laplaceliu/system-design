# 10. Design a Video Streaming Platform (YouTube / Netflix)

> **Prompt:** *"Design a global video upload and streaming platform like YouTube—supporting creator video uploads, multi-resolution transcoding, smooth adaptive playback across varying networks, and massive global read traffic."*

<PracticeBar
  difficulty="Medium-Hard"
  level="Senior (L5)"
  duration="45 min"
  :topics="[
    'DAG Transcoding Pipeline',
    'Adaptive Bitrate Streaming (HLS / DASH)',
    'CDN Edge Caching & Origin Shield',
    'Resumable Multipart Uploads',
    'Hot vs. Cold Tiered Storage',
    'Global Playback Latency & Rebuffering'
  ]"
/>

---

## Phase 1: Clarify Requirements & Scope (0–5 min)

<Dialogue speaker="interviewer" time="00:00">

Thanks for coming in! Today let's design a global video streaming platform like YouTube—specifically focusing on **video upload, processing, and smooth global video playback**. Where do you want to start?

</Dialogue>

<Dialogue speaker="candidate" time="00:30">

Love this problem—it's the ultimate bandwidth-dominated system where media engineering and distributed systems intersect. Let me scope requirements clearly first.

On **functional requirements**:
1. **Creators can upload videos** (potentially large files—up to several gigabytes, up to 4K) with metadata (title, description, thumbnail).
2. **Viewers can stream videos smoothly** across mobile 3G/4G, Wi-Fi, and 4K smart TVs—meaning automatic quality adaptation and fast seeking.
3. Let's focus tightly on **video-on-demand (VOD) upload, transcoding, and playback**—should we treat **live streaming (WebRTC/LL-HLS)**, **comments/likes**, and **ML recommendation feeds** as out of scope for today?

</Dialogue>

<Dialogue speaker="interviewer" time="01:55">

Yes—keep live streaming, comments, and recommendations out of scope. Focus deeply on **resumable uploads**, **fast parallel transcoding**, **adaptive bitrate playback**, and **serving massive global read traffic cost-effectively**.

</Dialogue>

<Dialogue speaker="candidate" time="02:30">

Awesome. And on **non-functional requirements**:
- Scale: Roughly how many DAU, daily uploads, and daily video views?
- Latency & UX: **Fast time-to-first-frame (< 1–2 seconds)**, **minimal rebuffering**, and **global availability**.
- Processing latency: Creators shouldn't wait 3 hours for a 10-minute video to finish encoding—ideally **playable within minutes**!

</Dialogue>

<Dialogue speaker="interviewer" time="03:15">

Assume **500 million DAU**, **5 million new videos uploaded/day** (average raw size **300 MB**, average length 5 minutes), and **5 billion video views/day** (average watched size ~50 MB). Global audience, low startup latency, and high cost efficiency on egress bandwidth.

</Dialogue>

<Dialogue speaker="candidate" time="03:55">

Those bandwidth numbers are going to be enormous—which immediately puts **CDN architecture** and **smart transcoding economics** at the center of our design! Here's my plan:
1. Quick **bandwidth and storage estimation**.
2. **Core APIs & metadata model**.
3. **High-level upload + playback architecture** (`Whiteboard v1`).
4. **Deep dives** into **parallel DAG transcoding**, **Adaptive Bitrate Streaming (HLS/DASH)**, and **CDN edge caching + cost-aware storage tiering**.
5. **Production QoE metrics & wrap-up**.

</Dialogue>

<CoachNote title="Recognizing a bandwidth-bound system immediately">

Unlike TinyURL (QPS-bound) or Chat (connection-bound), YouTube/Netflix is **bandwidth- and compute-bound**. Every single design choice—chunked transcoding, codec selection (H.264 vs. AV1), and ISP-embedded CDNs—exists to control egress cost and rebuffering!

</CoachNote>

---

## Phase 2: Back-of-the-Envelope Estimation (5–10 min)

<Dialogue speaker="candidate" time="05:00">

Let's quantify the sheer scale of storage and egress bandwidth:

- **Upload Ingestion**:
  - `5M videos/day × 300 MB` = **1.5 PB/day** of raw uploads!
  - After transcoding into ~6 resolutions/bitrates (`360p` to `4K`, H.264/VP9/AV1), total encoded output is roughly ~1.5x–2x raw size → **~2–3 PB/day** → **~1 Exabyte/year** if we transcoded everything blindly!
- **Streaming Read Bandwidth (The Monster Number)**:
  - `5B views/day × 50 MB avg streamed` = **250 PB/day**!
  - Divided by `100,000 sec/day` → **2.5 TB/sec** = **20 Tbps** average, and **50–60 Tbps** at evening peak!
- **Control Plane QPS (Tiny by comparison!)**:
  - Upload QPS: `5M / 100,000` ≈ **50 uploads/sec** avg (~150 peak).
  - Playback start QPS: `5B / 100,000` ≈ **50,000 playback starts/sec** avg (~150,000 peak).

Three massive architectural conclusions from these numbers:
1. **Serving 50 Tbps from cloud origins (S3) is impossible and bankruptingly expensive**—**90%+ of video bytes MUST be served from geographically distributed CDNs / ISP Edge Caches** (like Netflix Open Connect / Google Global Cache).
2. **Never transcode an entire 2-hour video sequentially on one CPU**—split it into parallel chunks (**GOP-aligned segments**) so a 1-hour video finishes in 2 minutes!
3. **Be smart about transcoding cost**: 90% of uploaded videos get <100 views—encode cheap fast formats (`360p/720p H.264`) immediately on upload, and only trigger expensive `AV1/VP9/4K` re-encoding once a video crosses a popularity threshold!

</Dialogue>

<Dialogue speaker="interviewer" time="08:50">

Calling out popularity-tiered codec encoding (don't burn AV1 CPU on a video with 3 views!) is a real-world YouTube/Netflix engineering gem. Let's design the API and data model.

</Dialogue>

---

## Phase 3: API & Data Model (10–15 min)

<Dialogue speaker="candidate" time="09:30">

### Core APIs
1. **Initialize Resumable Upload**:
   `POST /api/v1/videos/uploads` → returns `{ "video_id": "v_9921", "upload_id": "up_81", "presigned_part_urls": [...] }`.
   Client splits the raw file into **5–10 MB parts**, uploads them **directly to Raw Object Storage (S3 Multipart Upload)** in parallel, and can resume seamlessly if mobile Wi-Fi drops at 80%.
   `POST /api/v1/videos/{video_id}/complete` finalizes the multipart upload and triggers the transcoding pipeline.

2. **Start Playback (Fetch Manifest)**:
   `GET /api/v1/videos/{video_id}/playback`
   Returns video metadata + a **signed CDN URL to the Adaptive Bitrate Master Manifest** (`.m3u8` for HLS or `.mpd` for MPEG-DASH):
   ```json
   {
     "video_id": "v_9921",
     "title": "Distributed Consensus Explained",
     "duration_sec": 620,
     "manifest_url": "https://cdn.example.com/v_9921/master.m3u8?sig=...",
     "thumbnail_sprite_url": "https://cdn.example.com/v_9921/scrub_sprites.jpg"
   }
   ```

### Data Model
Keep metadata tiny and fast in **Sharded PostgreSQL / MySQL** (cached in Redis), while all binary video segments live in **Object Storage (S3)**:

```sql
Table: videos
--------------------------------------------------------------
video_id          BIGINT        PRIMARY KEY
creator_id        BIGINT        NOT NULL
title             VARCHAR(255)
status            ENUM('UPLOADING', 'PROCESSING', 'READY_SD', 'READY_HD', 'FAILED')
duration_sec      INT
manifest_s3_key   VARCHAR(255)
view_count        BIGINT        DEFAULT 0
created_at        TIMESTAMP

Table: video_renditions
--------------------------------------------------------------
video_id          BIGINT
codec             ENUM('H264', 'VP9', 'AV1')
resolution        ENUM('360p', '480p', '720p', '1080p', '4K')
bitrate_kbps      INT
playlist_s3_key   VARCHAR(255)
status            ENUM('PENDING', 'READY')
PRIMARY KEY (video_id, codec, resolution)
```

Notice `status = 'READY_SD'`! We can mark a video **playable as soon as `360p/720p` finishes** while `1080p/4K` continues encoding in the background—slashing perceived creator wait time!

</Dialogue>

<Dialogue speaker="interviewer" time="13:45">

Love the progressive `READY_SD` → `READY_HD` status transition. Sketch out the v1 end-to-end architecture.

</Dialogue>

---

## Phase 4: High-Level Architecture (15–25 min)

<Dialogue speaker="candidate" time="14:30">

Let me draw **Whiteboard v1** separating the **Upload & Transcoding Flow** from the **Global CDN Playback Flow**.

</Dialogue>

<Whiteboard
  version="Whiteboard v1"
  title="Baseline Video Upload, Transcoding & Global Playback Architecture"
  caption="Creators upload directly to S3; an async DAG Transcoding Pipeline generates multi-bitrate HLS/DASH segments; viewers stream segments straight from Edge CDNs."
>

```mermaid
flowchart TB
    subgraph UploadFlow["Upload & Transcoding Pipeline"]
        Creator["Creator Client"] -->|"1. Metadata & Upload Plan"| UploadAPI["Upload API Service"]
        Creator -->|"2. Multipart Direct PUT"| RawS3[("Raw Video Store (S3)")]
        UploadAPI --> MetaDB[("Video Metadata DB")]
        UploadAPI -->|"3. Enqueue job"| MQ[["Kafka: transcode_jobs"]]
        MQ --> Transcode["Transcoding Pipeline (DAG Workers)"]
        RawS3 --> Transcode
        Transcode -->|"4. Write encoded segments + manifests"| EncS3[("Encoded Media Store (S3)")]
        Transcode -->|"5. Mark READY"| MetaDB
    end

    subgraph PlaybackFlow["Global Streaming Path (50 Tbps)"]
        Viewer["Viewer Player (HLS / DASH)"] -->|"1. GET /playback"| PlayAPI["Playback API + Redis"]
        PlayAPI --> MetaDB
        Viewer -->|"2. Fetch manifest & 4s video chunks"| CDN["Global CDN Edge PoPs"]
        CDN -->|"Cache Miss"| EncS3
    end
```

</Whiteboard>

<Dialogue speaker="candidate" time="17:45">

Tracing both flows:
- **Upload**: Creator uploads raw chunks directly to `Raw S3` → `Upload API` enqueues a job to Kafka → **Transcoding Workers** decode, split, encode into multiple resolutions + audio tracks + thumbnails, write `.ts`/`.m4s` segments and `.m3u8`/`.mpd` manifests to `Encoded S3`, and mark the video `READY`.
- **Playback**: Viewer hits `Playback API` (~150K QPS, heavily cached in Redis) to get the signed CDN `master.m3u8` URL → the video player streams 4-second chunks directly from the nearest **CDN Edge PoP**, never touching our app servers again!

Ready to dive into **parallel DAG transcoding**, **HLS/DASH Adaptive Bitrate mechanics**, and **CDN Origin Shield + hot/cold economics**?

</Dialogue>

<Dialogue speaker="interviewer" time="20:15">

Yes! Let's tackle three deep dives:
1. Open up the **Transcoding Pipeline**: how do you encode a 1-hour 4K video in 2 minutes instead of 2 hours, and handle partial worker failures?
2. Walk me through how **Adaptive Bitrate Streaming (HLS/DASH)** handles a commuter walking from 5G into a slow subway tunnel—and fast seeking!
3. At **50 Tbps** and **1 EB/year**, how do you keep **CDN cache hit ratio >95%** and avoid melting S3 Origin when a viral video drops?

</Dialogue>

---

## Phase 5: Deep Dives & Bottlenecks (25–40 min)

### Deep Dive 1: Parallel GOP-Aligned DAG Transcoding Pipeline

<Dialogue speaker="candidate" time="21:15">

Encoding a 1-hour video sequentially on a single server takes 1–3 hours—and if the machine crashes at 95%, you lose everything!

**Solution: Parallel Map-Reduce DAG Transcoding**
We orchestrate transcoding as a **Directed Acyclic Graph (DAG)** of small, idempotent tasks:

1. **Inspection & Audio/Video Split**:
   - Inspect container format, verify valid codecs (reject corrupt/malicious files), extract audio track separately, and run a **Keyframe / GOP (Group of Pictures) Splitter**.
   - **Crucial detail**: You must split strictly on **I-frame / GOP boundaries** (every ~4 seconds) so each 4-second segment is independently decodable with zero cross-chunk artifacts!
2. **Parallel Fan-Out Encoding (Map Step)**:
   - A 1-hour video becomes **900 independent 4-second chunks**!
   - Across our worker fleet (or GPU/ASIC transcoders like hardware H.264/AV1 encoders), **hundreds of workers encode all 900 chunks × 5 resolutions in parallel**—completing a 1-hour video in **~1–2 minutes**!
   - **Fault Tolerance**: If Worker #42 crashes mid-chunk, only that single 4-second task retries on another worker—zero wasted work!
3. **Parallel Sidecar Tasks**:
   - In parallel with video encoding: generate **thumbnails & scrub preview sprites**, run **audio loudness normalization**, run **Content Safety / Copyright (Content ID) fingerprinting**, and extract **auto-captions (ASR)**.
4. **Manifest Assembly (Reduce Step)**:
   - Once all segments for a rendition finish (prioritizing `360p`/`720p` first so `READY_SD` publishes fast!), the **Packager** writes the HLS/DASH playlist manifests and notifies `Metadata DB`.

</Dialogue>

<Whiteboard
  version="Whiteboard v2"
  title="Parallel GOP-Aligned DAG Transcoding Pipeline"
  caption="Splitting raw video on keyframe (GOP) boundaries unlocks massive parallel chunk encoding, fast failure retries, and progressive SD-before-HD publishing."
>

```mermaid
flowchart LR
    Raw["Raw Upload (S3)"] --> Inspect["1. Inspect & GOP Splitter (4s Chunks)"]
    Inspect --> Audio["Audio Encode (AAC / Opus)"]
    Inspect --> Thumbs["Thumbnails, Captions & Safety Scan"]

    Inspect --> C1["Chunk 1..N -> 360p / 720p (Priority Lane)"]
    Inspect --> C2["Chunk 1..N -> 1080p / 4K (Standard Lane)"]

    C1 --> Pack["Manifest Packager (.m3u8 / .mpd)"]
    Audio --> Pack
    Pack -->|"Mark READY_SD fast!"| Meta[("Metadata DB")]
    C2 -->|"Append HD/4K tracks"| Pack
```

</Whiteboard>

<CoachNote title="Why mentioning 'GOP / I-frame boundaries' earns instant respect">

Video compression encodes most frames as diffs (`P/B frames`) relative to keyframes (`I-frames`). Pointing out that parallel splitting **must align on GOP/I-frame boundaries** (typically 2–4 seconds) shows you actually understand how video streaming works under the hood!

</CoachNote>

### Deep Dive 2: Adaptive Bitrate Streaming (HLS / DASH) & Fast Startup

<Dialogue speaker="interviewer" time="27:15">

That DAG pipeline is rock solid. Now explain what happens inside the **viewer's video player** when they press play—and when their network drops from 50 Mbps Wi-Fi to 2 Mbps cellular mid-video.

</Dialogue>

<Dialogue speaker="candidate" time="28:00">

Both **HLS (Apple)** and **MPEG-DASH (open standard)** solve this using the same two-level manifest mechanism:

1. **Master Manifest (`master.m3u8`)**: Lists every available rendition (`360p @ 800 kbps`, `720p @ 2.5 Mbps`, `1080p @ 5 Mbps`, `4K @ 15 Mbps`) along with codec and separate audio tracks.
2. **Media Playlists (`720p.m3u8`)**: Lists the ordered sequence of **4-second immutable HTTP chunk URLs** (`seg_0001.m4s`, `seg_0002.m4s`, ...).

**How Smooth Adaptation Works**:
- **Fast Startup (<1s time-to-first-frame)**: The player doesn't wait to download 1080p right away—it starts by fetching `seg_0001` at a **safe low/mid bitrate (`480p` or `720p`)** (and optionally keeps the first 2 segments shorter—2 seconds—or pre-fetches them when the user hovers/scrolls in feed!).
- **Mid-Stream ABR Switching**: The player maintains a **~15–30 second playback buffer** and continuously measures throughput + buffer health. When the commuter enters a subway tunnel and throughput drops to 2 Mbps, the player simply requests the **very next 4-second chunk (`seg_0042`) from the `480p` playlist instead of `1080p`**! Because all renditions share **identical 4-second GOP boundaries**, the quality switch happens seamlessly with **zero stutter or audio glitch**!
- **Instant Seeking**: If the user drags the scrubber to minute `08:00`, the player calculates `chunk_index = 480 / 4 = 120`, immediately fetches `seg_0120.m4s` via standard HTTP GET (cacheable at CDN!), and resumes playback in milliseconds.

</Dialogue>

### Deep Dive 3: CDN Architecture, Origin Shield & Storage Economics

<Dialogue speaker="interviewer" time="33:15">

Finally, let's look at **50 Tbps egress** and **1 Exabyte/year** storage. Two critical challenges:
1. A mega-creator drops a video and **2 million viewers click Play in the first 30 seconds**—how do you stop 2 million edge cache misses from destroying S3?
2. How do you avoid spending a fortune storing and encoding millions of unpopular videos?

</Dialogue>

<Dialogue speaker="candidate" time="34:00">

**1. Multi-Tier CDN + Request Collapsing + Origin Shield**
- Every 4-second video segment (`seg_0001.m4s`) is **100% immutable**—so it carries `Cache-Control: public, max-age=31536000, immutable`!
- **Edge PoP Request Collapsing (Coalescing)**: When 50,000 viewers in New York hit the local Edge PoP for `seg_0001.m4s` simultaneously on a cold cache, the Edge PoP forwards **only ONE request upstream** and streams the bytes live to all 50,000 waiting viewers!
- **Origin Shield (Mid-Tier Cache)**: Between 200+ global Edge PoPs and S3, place regional **Origin Shield** caches. Instead of 200 PoPs hitting S3 on a viral launch, only 3–4 Origin Shields fetch each segment once from S3!
- **Proactive Pre-Warming**: For mega-creators (>1M subscribers) or Netflix premieres, push the first 60 seconds (or full top-tier catalog overnight during off-peak hours!) straight into Edge PoPs **before** publishing the video!

**2. Popularity-Tiered Transcoding & Storage Economics**
Video views follow an extreme **Zipf / 95-5 distribution** (top ~5% of videos drive >85% of watch time):
- **Just-In-Time / Popularity-Gated Codec Upgrade**:
  - On upload: Encode **H.264 (`360p`, `720p`, `1080p`)** cheaply and fast (supported on every device on earth).
  - Once a video crosses e.g. **1,000+ views/day**: Asynchronously encode **VP9 / AV1**, which cuts video bitrate by **30–50%** at identical visual quality—saving millions of dollars in CDN egress bandwidth!
- **Hot vs. Cold Storage Tiering**:
  - Keep **hot videos** (top 5–10%) on NVMe-backed **CDN Edge / ISP Open Connect appliances**.
  - Keep **warm videos** in **S3 Standard**.
  - Move **cold tail videos** (zero views in 90 days) to **S3 Infrequent Access / Glacier Instant Retrieval**—and delete raw uploaded source files (or move them to Deep Archive) once transcoding is verified!

</Dialogue>

<Whiteboard
  version="Whiteboard v3"
  title="Multi-Tier CDN with Origin Shield, Request Collapsing & Tiered Storage"
  caption="Immutable 4s chunks, Edge request collapsing, Origin Shields, and popularity-gated AV1 encoding tame 50 Tbps global egress."
>

```mermaid
flowchart TB
    Viewers["Global Viewers (ABR Players)"] --> Edge["200+ Edge PoPs / ISP Caches (Request Collapsing)"]
    Edge -->|"Top 5% Viral Pre-Warm / Cache Hit (>95%)"| Viewers

    Edge -->|"Edge Miss"| Shield["Regional Origin Shields (Mid-Tier Cache)"]
    Shield -->|"Shield Miss (1x per segment)"| S3Hot[("S3 Standard (Active Segments)")]
    S3Hot -.->|"Lifecycle >90d idle"| S3Cold[("S3 Glacier Instant Retrieval (Long Tail)")]

    Analytics["Popularity Detector"] -.->|"Views > 1K/day -> Trigger AV1"| Transcode["AV1 / VP9 Re-Encoder (30-50% Egress Savings)"]
    Transcode --> S3Hot
```

</Whiteboard>

<CoachNote title="Why 'Compute vs. Egress Bandwidth Trade-off (H.264 vs. AV1)' shines">

Connecting **CPU encoding cost** directly to **CDN bandwidth savings**—encoding universally cheap H.264 for the long tail and spending extra CPU on AV1 *only* for popular videos—is the exact economic optimization YouTube and Netflix run in production.

</CoachNote>

---

## Phase 6: Wrap-up & Production Readiness (40–45 min)

<Dialogue speaker="interviewer" time="40:15">

With a few minutes left, how do you measure whether viewers are actually having a good streaming experience in production?

</Dialogue>

<Dialogue speaker="candidate" time="40:45">

In video streaming, server `200 OK` isn't enough—we instrument **Client Quality of Experience (QoE) telemetry** (sampled pings from players to an analytics collector):

1. **Top 4 QoE Metrics**:
   - **Video Startup Time / Time-to-First-Frame** (target `< 1.5s p95`).
   - **Rebuffer Ratio** (`total_rebuffer_time / total_watch_time` — target `< 0.5%`).
   - **Average Playback Bitrate & Downshift Frequency** (detecting regional ISP congestion).
   - **Playback Failure Rate** (corrupt segments, DRM/signed-URL expiration, CDN 5xx).
2. **Multi-CDN Steering**:
   - Never rely on a single CDN vendor globally! Use real-time QoE telemetry (via DNS or dynamic manifest steering) to route viewers in each ISP/region to whichever CDN (Fastly, Akamai, CloudFront, or owned ISP caches) currently has the lowest rebuffer ratio and cost.
3. **Security & Piracy Controls**:
   - Protect premium/private videos using **short-lived signed CDN cookies/URLs** (scoped to IP/TTL) and optional **DRM** (Widevine / FairPlay) for studio content.
   - Run **malicious file sandboxing** on raw uploads before invoking FFmpeg (video decoders are a notorious CVE attack surface!).

</Dialogue>

<Dialogue speaker="interviewer" time="43:35">

Mentioning FFmpeg sandboxing, Multi-CDN QoE steering, and rebuffer ratio is awesome production depth. Really strong interview!

</Dialogue>

---

## Summary

### 1. Final Architecture Overview

A global video streaming platform separates **resumable uploads & parallel DAG transcoding** from **50 Tbps CDN-driven adaptive playback**:

- **Upload & Transcoding**: Clients upload 5–10 MB multipart chunks directly to **Raw S3**; a **DAG Pipeline** splits videos on **4-second GOP/I-frame boundaries**, encodes chunks in parallel across resolutions, marks `READY_SD` early, and writes immutable segments + **HLS/DASH manifests** to `Encoded S3`.
- **Adaptive Playback**: Viewers fetch signed manifests from a cached **Playback API** and stream 4-second chunks from **Edge CDNs**, seamlessly switching bitrates mid-playback as network throughput changes.
- **Scale & Cost Economics**: **Edge Request Collapsing + Origin Shields** protect S3 during viral launches, **popularity-gated AV1/VP9 encoding** slashes egress bandwidth by 30–50%, and **S3 lifecycle tiering** moves long-tail videos to cold storage.

### 2. Key Trade-offs Matrix

| Decision | Options Considered | Chosen Approach | Why |
| :--- | :--- | :--- | :--- |
| **Transcoding Execution** | Single-node sequential vs. Parallel GOP-Chunk DAG | **Parallel GOP-Aligned DAG** | Cuts 1-hour video encoding from hours to ~2 minutes and isolates retries to single 4s chunks. |
| **Streaming Protocol** | Progressive MP4 download vs. HLS / MPEG-DASH (ABR) | **HLS / MPEG-DASH (4s immutable chunks)** | Adapts seamlessly to changing network speed, enables instant seeking, and is 100% CDN-cacheable. |
| **Codec Strategy** | Encode all codecs upfront vs. Popularity-Gated AV1/VP9 | **H.264 upfront; AV1/VP9 after popularity threshold** | Avoids wasting expensive CPU on 90% of videos with few views while cutting egress bills on viral hits by 30–50%. |
| **Viral Origin Protection** | Direct Edge→S3 vs. Edge Request Collapsing + Origin Shield + Pre-Warm | **Collapsing + Origin Shield + Pre-Warming** | Prevents 2M simultaneous viewers on a new upload from stampeding S3 Origin. |
| **CDN Strategy** | Single CDN vs. Multi-CDN + QoE Steering | **Multi-CDN (or ISP Edge Caches) w/ QoE Steering** | Optimizes regional rebuffer ratio, availability, and bandwidth pricing dynamically. |

### 3. Reusable Design Patterns

1. **Chunk-Level Map-Reduce DAG**: Splitting huge media/data jobs along clean natural boundaries (GOP keyframes) converts multi-hour brittle jobs into fast, fault-tolerant parallel pipelines.
2. **Progressive Availability (`READY_SD → READY_HD`)**: Publish a usable baseline quality quickly while heavier background enrichment finishes asynchronously.
3. **Origin Shield + Request Collapsing**: Standard multi-tier CDN defense for immutable assets experiencing massive flash crowds.
4. **Popularity-Gated Optimization**: Invest heavy compute (AV1 encoding, edge pre-warming) only on the top 5% Zipf head that drives 85%+ of traffic.

### 4. Common Pitfalls & Interview Red Flags

- **Streaming video bytes through API servers or directly from S3**: Impossible at 50 Tbps—CDNs/ISP caches must carry 90%+ of egress.
- **Transcoding a 2-hour video sequentially on one worker**: Slow and loses all progress if the worker crashes.
- **Splitting video chunks arbitrarily without GOP/I-frame alignment**: Causes decoding glitches and broken ABR switches.
- **Encoding every zero-view upload in 4K AV1 immediately**: Burns massive compute budget with zero bandwidth ROI.
- **Ignoring Client QoE metrics**: Monitoring only HTTP 200s misses rebuffering, slow startup, and regional CDN degradation.

### 5. Useful English Phrases from This Interview

- *"At 50 terabits per second of peak egress, this is fundamentally a bandwidth-bound problem—90%+ of video bytes must terminate at Edge CDNs, never our origin."*
- *"Splitting raw videos strictly on 4-second GOP keyframe boundaries lets hundreds of workers transcode chunks in parallel while keeping ABR quality switches glitch-free."*
- *"We can mark a video `READY_SD` as soon as 360p/720p finishes so creators don't wait on 4K encoding."*
- *"Because views follow an extreme Zipf curve, we encode cheap H.264 on upload and only spend CPU on AV1 once a video crosses a popularity threshold."*
- *"Edge request collapsing paired with regional Origin Shields ensures a 2-million-viewer viral drop hits S3 only once per segment."*
