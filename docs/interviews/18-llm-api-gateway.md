# 18. Design a Multi-Tenant LLM API Gateway & Router (OpenRouter / Bedrock)

> **Prompt:** *"Design a multi-tenant LLM API Gateway and Smart Model Router—like OpenRouter, LiteLLM Enterprise, or AWS Bedrock Gateway—that provides a unified OpenAI-compatible API across multiple LLM providers with token-aware rate limiting, streaming proxy, semantic caching, safety guardrails, automatic failover, and usage billing."*

<PracticeBar
  difficulty="Medium-Hard"
  level="Senior (L5)"
  duration="45 min"
  :topics="[
    'Token-Aware Rate Limiting (TPM / RPM)',
    'Streaming SSE Proxy & Usage Extraction',
    'Semantic Caching & Tenant Isolation',
    'Multi-Provider Failover & Smart Routing',
    'PII Redaction & Prompt Injection Guardrails',
    'Token Accounting & FinOps Ledger'
  ]"
/>

---

## Phase 1: Clarify Requirements & Scope (0–5 min)

<Dialogue speaker="interviewer" time="00:00">

Hi! Today let's design a **Multi-Tenant LLM API Gateway & Model Router**—the unified proxy layer sitting between thousands of enterprise apps and multiple LLM providers (OpenAI, Anthropic, Gemini, and self-hosted vLLM clusters). Where would you like to start?

</Dialogue>

<Dialogue speaker="candidate" time="00:30">

Super relevant infrastructure problem—almost every AI-enabled company ends up building or adopting one of these! Let me clarify requirements first.

On **functional requirements**:
1. **Unified OpenAI-Compatible API** (`/v1/chat/completions`) supporting both **non-streaming** and **streaming SSE** responses, translating schemas seamlessly across upstream providers (OpenAI, Anthropic Messages, Gemini, internal vLLM).
2. **Token-Aware Rate Limiting & Spend Budgets**: Enforce per-tenant **RPM (Requests/Min)**, **TPM (Tokens/Min)**, and **monthly dollar budgets**.
3. **Smart Routing & Automatic Failover**: Route requests across multiple providers/regions—handling upstream `429`/`5xx` outages seamlessly and optionally routing simple prompts to cheaper/faster models.
4. **Optional Semantic Caching & Security Guardrails**: PII redaction, prompt-injection defense, and low-latency caching for repetitive prompts.
5. **Exact Token Accounting & Audit Logs** for tenant chargeback/billing.

</Dialogue>

<Dialogue speaker="interviewer" time="02:00">

Spot on—include all five! Focus especially on **token-aware rate limiting with streaming**, **failover during mid-stream vs. pre-stream errors**, **tenant-safe semantic caching**, and **low-overhead guardrails**.

</Dialogue>

<Dialogue speaker="candidate" time="02:40">

Got it. On the **non-functional side**:
- Scale: Peak request rate and concurrent open SSE streams across tenants?
- Added Latency Budget: A gateway sits on every single LLM call, so how tight is our overhead budget (excluding upstream LLM time)—say **< 20–50 ms p99**?
- Reliability & Isolation: **Strict tenant isolation** (never cross-contaminate cached prompts or keys!) and **99.99% availability** (the gateway must be far more reliable than any individual LLM vendor!).

</Dialogue>

<Dialogue speaker="interviewer" time="03:25">

Plan for **50,000 LLM requests/sec** at peak across **10,000 enterprise tenants** (~**500,000 concurrent streaming SSE connections**), **< 30 ms p99 gateway overhead** on normal non-cached calls, and **zero cross-tenant data leakage**.

</Dialogue>

<Dialogue speaker="candidate" time="04:00">

Awesome constraints! Here's my roadmap:
1. Quick **connection, throughput, and memory estimation**.
2. **Unified API, Policy Schema & Streaming Proxy Contract**.
3. **High-level gateway architecture (`Whiteboard v1`)**.
4. **Deep dives** into:
   - **Token-Aware Rate Limiting (Pre-Reserve & Reconcile)**,
   - **Multi-Provider Failover, Health Scoring & Cost-Quality Smart Routing**,
   - **Tenant-Isolated Semantic Caching & Parallel Guardrails**.
5. **Token billing, observability & wrap-up**.

</Dialogue>

<CoachNote title="Spotting the '500K concurrent long-lived SSE proxy connections' constraint">

Unlike a regular REST gateway where requests finish in 20 ms, LLM proxy requests stay open for **5–30 seconds**! At 50K RPS × 10s avg duration = **500K open upstream + 500K open downstream sockets**—immediately dictating an async, non-blocking event-loop runtime (Rust/Go/Envoy) rather than thread-per-request servers!

</CoachNote>

---

## Phase 2: Back-of-the-Envelope Estimation (5–10 min)

<Dialogue speaker="candidate" time="05:00">

Let's size our gateway fleet, Redis rate-limit load, and telemetry stream:

- **Concurrent Connections (The Runtime Constraint)**:
  - `50,000 req/sec × 10 sec avg stream duration` = **500,000 concurrent client SSE connections** + **500,000 upstream provider connections** = **1,000,000 open sockets**!
  - Using an async I/O runtime (Rust/Tokio or Go/Envoy) holding ~25K concurrent proxied streams per node (~1 GB RAM/node) → **~30–40 stateless Gateway instances** globally with comfortable headroom.
- **Redis Rate-Limit Ops**:
  - Each request performs **2 atomic Lua ops** (Pre-Reserve on ingress + Reconcile on stream finish) → **100,000 Redis ops/sec** total—comfortably served by a small **3–6 shard Redis cluster**!
- **Billing & Audit Log Throughput**:
  - `50K requests/sec × ~1 KB metadata` (tokens, model, latency, cost_micro_usd, status) = **50 MB/sec** → **~4 TB/day** streamed through **Kafka** into ClickHouse (analytics) and an async billing ledger!

Key takeaways:
1. **Zero blocking I/O on the gateway**: Everything—Redis checks, PII scanning, semantic lookup, and SSE chunk forwarding—must be **async streaming with zero full-body buffering** so TTFT overhead stays < 30 ms!
2. **All billing, audit logging, and analytics must be 100% asynchronous** off the critical path via Kafka.

</Dialogue>

<Dialogue speaker="interviewer" time="08:30">

Clean sizing—catching the 1M total open sockets (client + upstream) right away explains why you pick a non-blocking proxy runtime. Walk me through the unified API and tenant policy schema.

</Dialogue>

---

## Phase 3: Unified API & Policy Data Model (10–15 min)

<Dialogue speaker="candidate" time="09:15">

### Unified OpenAI-Compatible Proxy API
```http
POST /v1/chat/completions
Authorization: Bearer gw_live_tenant42_key99
X-Gateway-Routing: cost_optimized      // optional: latency | cost | fallback_only
X-Gateway-Cache: semantic              // optional: off | exact | semantic

{
  "model": "tier:frontier",            // virtual model alias OR explicit "claude-3-7-sonnet"
  "stream": true,
  "max_tokens": 1024,
  "messages": [{"role": "user", "content": "Summarize Q3 churn risks..."}]
}
```
Notice **Virtual Model Aliases** (`"tier:frontier"`, `"tier:fast"`): decoupling client code from hardcoded vendor model strings lets platform admins swap or failover providers centrally with **zero client code deploys**!

### Policy & Provider Configuration Model (PostgreSQL + Local Gateway Cache)
Each Gateway node keeps tenant configs, API key hashes, and routing rules cached in local RAM (refreshed via pub/sub every few seconds, ~20 MB total for 10K tenants):

```json
{
  "tenant_id": "t_42",
  "rpm_limit": 1000,
  "tpm_limit": 2000000,
  "monthly_budget_usd": 25000,
  "guardrails": { "pii_redaction": true, "prompt_injection_block": true },
  "semantic_cache_enabled": true,
  "routing_policy": {
    "tier:frontier": [
      { "provider": "anthropic", "model": "claude-3-7-sonnet", "region": "us-east", "weight": 70 },
      { "provider": "openai", "model": "gpt-4o", "region": "us-east", "weight": 30 },
      { "provider": "bedrock", "model": "claude-3-7-sonnet", "region": "us-west", "fallback": true }
    ]
  }
}
```

</Dialogue>

<Dialogue speaker="interviewer" time="13:30">

Virtual model aliases (`tier:frontier`) are super clean for enterprise governance. Sketch out the v1 end-to-end architecture.

</Dialogue>

---

## Phase 4: High-Level Architecture (15–25 min)

<Dialogue speaker="candidate" time="14:15">

Let me draw **Whiteboard v1** showing the streaming proxy pipeline from ingress auth through guardrails, rate limiting, routing, provider adapters, and async token billing.

</Dialogue>

<Whiteboard
  version="Whiteboard v1"
  title="Baseline Multi-Tenant LLM API Gateway Architecture"
  caption="Non-blocking Gateway Proxy enforces auth, TPM/RPM limits, guardrails, optional semantic cache, and protocol translation across multiple LLM providers while emitting usage asynchronously."
>

```mermaid
flowchart TB
    Apps["10K Tenant Apps (OpenAI SDK)"] --> GW["LLM Gateway Proxy Fleet (Rust / Go / Envoy)"]

    GW -->|"1. Auth & Policy (Local RAM)"| Config[("Config Plane (PG + etcd)")]
    GW -->|"2. Pre-Reserve & Reconcile TPM"| Redis[("Redis Cluster (Lua Rate Limits)")]
    GW -->|"3. Optional Cache Lookup"| SemCache[("Tenant-Scoped Semantic Cache")]
    GW -->|"4. Fast Input Guardrails"| Guard["Guardrail Service (PII / Injection)"]

    GW -->|"5. Protocol Translate + Health Route"| Providers["Upstream Providers (OpenAI / Anthropic / Gemini / vLLM)"]
    GW -.->|"6. Async Usage & Audit Events"| Kafka[["Kafka: llm_usage_events"]]
    Kafka --> Billing["Token Billing & FinOps Analytics (ClickHouse + PG)"]
```

</Whiteboard>

<Dialogue speaker="candidate" time="17:30">

Tracing a streaming request end to end (<25 ms overhead):
1. **Auth & Local Policy Lookup** (<1 ms): Verify API key hash, check monthly budget flag, load tenant's routing and guardrail settings from local RAM.
2. **Parallel Pre-Flight Checks (~15–20 ms)**:
   - Count exact `prompt_tokens` using a fast local tokenizer (Rust `tiktoken` binding takes <0.5 ms!).
   - Run **Redis TPM/RPM Pre-Reserve** + **Input PII/Injection Guardrail** + (if enabled) **Semantic Cache lookup** cleanly in parallel where applicable!
3. **Protocol Adapter & Streaming Proxy**:
   - Translate the OpenAI JSON payload to the chosen target (e.g., Anthropic's `/v1/messages` SSE format), open the upstream HTTP/2 stream, and translate incoming vendor SSE deltas back to standard OpenAI SSE chunks **zero-copy on the fly**!
4. **Stream Completion & Reconciliation**:
   - Intercept the final vendor usage chunk (`prompt_tokens`, `completion_tokens`), **reconcile the Redis TPM bucket**, compute exact `cost_micro_usd`, and fire an async usage event to **Kafka**!

How does v1 look before we tackle **TPM Pre-Reserve & Reconcile edge cases**, **pre-stream vs. mid-stream failover & smart routing**, and **safe semantic caching + PII masking**?

</Dialogue>

<Dialogue speaker="interviewer" time="20:15">

Very clean baseline. Let's push deep on three hard gateway problems:
1. **Token-Aware Rate Limiting**: You don't know `completion_tokens` until *after* the LLM finishes! What if a tenant sends 50 parallel requests with `max_tokens = 16,000`, or cancels mid-stream?
2. **Provider Failover & Smart Routing**: OpenAI returns `429 Rate Limit` or hangs for 10 seconds before emitting Token #1—vs. **dropping the connection halfway through Token #200**! How do you handle each case?
3. **Semantic Caching & PII Guardrails**: How do you prevent semantic caching from leaking Tenant A's prompt to Tenant B, and how does **reversible PII redaction** work with streaming responses?

</Dialogue>

---

## Phase 5: Deep Dives & Bottlenecks (25–40 min)

### Deep Dive 1: Token-Aware Rate Limiting (Pre-Reserve & Reconcile)

<Dialogue speaker="candidate" time="21:15">

Classic RPM limiters completely break for LLMs because one prompt can cost 2,000x more GPU compute than another (see [AI Gateways, Semantic Caching & Guardrails](/building-blocks/semantic-caching-guardrails)).

**Solution: Two-Phase Pre-Reserve & Reconcile (Atomic Redis Lua)**

1. **Phase 1 — Pre-Reserve Before Upstream Call**:
   - Compute exact `prompt_tokens` locally.
   - How much output should we reserve? If a client passes `max_tokens = 16,000`, reserving 16,000 tokens for every short Q&A would artificially choke legitimate bursts!
   - Instead, reserve **`estimated_output = min(max_tokens, tenant_p75_output_tokens)`** (e.g., default 512–1,000 tokens, or capped conservatively for untrusted free tiers).
   - Run a single **Redis Lua Token Bucket script** checking BOTH `rpm >= 1` AND `tpm >= (prompt_tokens + estimated_output)` atomically. If denied → immediately return `429 Too Many Requests` with `Retry-After`!
2. **Phase 2 — Reconcile on Stream End (or Client Disconnect!)**:
   - When the stream finishes, read exact `actual_output` from the provider's final usage chunk—**or if the client aborted mid-stream**, count the exact tokens we already forwarded locally so aborted streams **never bypass billing or TPM accounting**!
   - Compute `delta = actual_output - estimated_output` and run an async Redis Lua reconciliation:
     - If `delta < 0` (used fewer than reserved): **refund** `|delta|` tokens back to the bucket (clamped to bucket capacity).
     - If `delta > 0` (generated a 4,000-token essay): **debit** the extra tokens (allowing the bucket to dip slightly negative—a "debt"—which temporarily slows the next request without ever breaking an in-flight stream!).
3. **Monthly Dollar Spend Caps**:
   - Maintain a fast Redis counter `spend_micro_usd:{tenant}:{YYYYMM}` incremented asynchronously on every completed stream; once `spend >= hard_budget`, flip a local cached flag to block new requests within 1 second!

</Dialogue>

### Deep Dive 2: Health-Aware Multi-Provider Failover & Smart Cost Routing

<Dialogue speaker="interviewer" time="26:45">

Great call counting locally forwarded tokens on client disconnects so aborts don't leak free spend! Now handle the **provider failure scenarios**: slow TTFT / `429` before Token #1 vs. mid-stream crash at Token #200—and how **cost-quality smart routing** fits in.

</Dialogue>

<Dialogue speaker="candidate" time="27:30">

You have to treat **Pre-First-Token failures** and **Mid-Stream failures** completely differently:

**1. Pre-First-Token Failures (Invisible Automatic Failover!)**
- Before Token #1 has been flushed to the client, the Gateway holds full control!
- Set an aggressive **TTFT timeout** (say **4–6 seconds**) on the primary provider.
- If OpenAI returns `429`, `502/503`, or fails to emit the first byte within 5 seconds:
  - Immediately cancel the primary upstream socket,
  - **Fail over seamlessly** to the tenant's next priority target (e.g., Azure OpenAI in US-West or Anthropic Claude via Bedrock!),
  - Stream the response back—the end user never sees an error, just a slightly longer TTFT!
- **Active Health Scoring (Circuit Breaker + EWMA)**: Each Gateway tracks exponentially weighted moving averages (EWMA) of **error rate (`429/5xx`) and `p95 TTFT`** per `(provider, model, region)`. If `openai-us-east` hits >10% errors over 15 seconds, the router proactively shifts 90% of traffic to healthy endpoints while sending 10% canary probes to detect recovery!

**2. Mid-Stream Failures (After Token #200 Has Already Been Sent)**
- Once 200 tokens are already rendered on the user's screen, you **cannot silently restart from Token #1 on a different model** (that would produce garbled half-Claude, half-GPT text!).
- Emit a structured SSE error event (`event: error, data: {"code": "upstream_interrupted", "partial_tokens": 200, "retryable": true}`), reconcile exact partial tokens used so far, and let the SDK either show a clean retry button or explicitly continue using the partial prefix if configured.

**3. Cost-Quality Smart Routing (Model Cascading)**
- For tenants opting into `cost_optimized` routing: pass the prompt through a tiny **5 ms Router Classifier** (e.g., fine-tuned DeBERTa / ModernBERT trained on historical difficulty labels).
- Simple tasks (classification, basic formatting, short FAQs → ~60% of enterprise volume!) route to a **\$0.15/1M-token small model** (`gpt-4o-mini` / `haiku` / `flash`); complex reasoning/coding routes to the **\$15/1M-token frontier model**—cutting tenant LLM spend by **40–60%** with near-identical quality!

</Dialogue>

<Whiteboard
  version="Whiteboard v2"
  title="Health-Aware Multi-Provider Router, Failover & Smart Cost Cascading"
  caption="Pre-first-token failures transparently failover across providers; EWMA health scores shed degraded regions while a 5ms complexity classifier cuts LLM costs."
>

```mermaid
flowchart LR
    Req["Incoming Prompt (Pre-Reserved TPM)"] --> Mode{"Routing Policy?"}

    Mode -->|"cost_optimized"| Clf["5ms Complexity Classifier"]
    Clf -->|"Simple (60%)"| Cheap["Small Model Pool (Flash / Mini / Haiku)"]
    Clf -->|"Complex (40%)"| Router["Health-Aware Provider Router (EWMA TTFT + 429%)"]
    Mode -->|"tier:frontier"| Router

    Router -->|"Primary (Healthy)"| P1["Anthropic Direct (US-East)"]
    Router -.->|"Failover on 429 / 5s TTFT Timeout"| P2["AWS Bedrock (US-West)"]
    Router -.->|"Secondary Fallback"| P3["OpenAI / Azure OpenAI"]
```

</Whiteboard>

<CoachNote title="Distinguishing Pre-First-Token vs. Mid-Stream failover">

Saying *"just retry on another provider if the LLM fails"* is a classic streaming-proxy trap! Explicitly separating **transparent pre-first-token failover** from **graceful mid-stream error termination** shows you've actually built SSE streaming proxies.

</CoachNote>

### Deep Dive 3: Tenant-Safe Semantic Caching & Reversible PII Redaction

<Dialogue speaker="interviewer" time="33:15">

Now let's verify our security guarantees:
1. How do you build **Semantic Caching** so Tenant A's answer *never* leaks to Tenant B—and doesn't serve stale answers for dynamic prompts?
2. How does **PII Redaction** work when a user asks *"Write a polite email to Alice Smith (alice@acme.com) about invoice #992"*—without sending `alice@acme.com` to OpenAI, yet still giving the user a usable email back?

</Dialogue>

<Dialogue speaker="candidate" time="34:00">

**1. Strictly Scoped Semantic Caching**
- **Hard Partitioning**: Every cache key/namespace is strictly prefixed by **`(tenant_id, system_prompt_hash, model_alias, temperature_bucket)`**—making cross-tenant cache hits **architecturally impossible**!
- **Safe Opt-In & Bypass Rules**:
  - Automatically **bypass** semantic cache if the request contains `tools/function_calls`, `temperature > 0.2`, multi-turn history `> 1` turn, or `Cache-Control: no-store`.
  - For eligible single-turn queries (support FAQs, document classification, translation), embed with a fast 5 ms model, search the tenant's Redis/HNSW cache with a **strict cosine threshold (`>= 0.96`)**, and stream the cached response back in **< 30 ms at \$0 upstream cost**!

**2. Reversible PII Masking (Tokenization Vault) with Streaming Re-Hydration**
- **Ingress (Before Leaving Our VPC)**:
  - A fast local NER/Regex detector (~10 ms, e.g., Presidio / ONNX NER model) detects sensitive entities (`alice@acme.com`, `4111-xxxx-xxxx-1234`, SSNs) and replaces them with deterministic per-request placeholders stored strictly in the Gateway's ephemeral request RAM:
    `"Write a polite email to <PERSON_1> (<EMAIL_1>) about invoice #992"`
  - OpenAI / Anthropic **never see the real PII**!
- **Egress (Streaming Un-Masking)**:
  - As SSE tokens stream back from the provider, the Gateway runs a tiny **sliding lookahead buffer (~15 characters)** whenever it sees `<`!
  - As soon as `<EMAIL_1>` finishes arriving across 3–4 tokens (`"<"`, `"EMAIL"`, `"_1"`, `">"`), the Gateway swaps it cleanly back to `alice@acme.com` before flushing to the client—adding **< 2 ms** while keeping streaming silky smooth!
- **Prompt Injection Defense**: Run a fast 20 ms injection classifier (e.g., DeBERTa/Llama-Guard) on ingress for high-security tenants, blocking/logging jailbreak attempts before upstream dispatch.

</Dialogue>

<Whiteboard
  version="Whiteboard v3"
  title="Zero-Leakage Semantic Cache, Reversible PII Vault & Async FinOps"
  caption="Reversible PII masking keeps secrets inside the VPC with a 15-char streaming re-hydration buffer; tenant-partitioned semantic caching and async Kafka FinOps complete the gateway."
>

```mermaid
flowchart TB
    Client["Tenant App"] --> Ingress["Gateway Ingress: Auth + Local Tokenizer + Redis Pre-Reserve"]
    Ingress --> Guard["Parallel Guardrails: Injection Check + Reversible PII Masker"]
    Guard -->|"Masked Prompt + Ephemeral Map"| CacheCheck{"Tenant-Scoped Semantic Cache (>=0.96)?"}

    CacheCheck -->|"Hit (<30ms, $0)"| Unmask["Streaming Re-Hydration Buffer (<EMAIL_1> -> real)"]
    CacheCheck -->|"Miss"| Router["Health-Aware Multi-Provider Proxy (SSE)"]
    Router -->|"Stream Masked Deltas"| Unmask
    Unmask -->|"Clean SSE Stream"| Client

    Router -.->|"On End / Abort: Reconcile Redis TPM + Emit Usage"| Kafka[["Kafka: llm_usage_events"]]
    Kafka --> FinOps[("ClickHouse Dashboards & Billing Ledger")]
```

</Whiteboard>

<CoachNote title="Why the '15-Character Lookahead Buffer' for streaming PII un-masking is genius">

LLM tokenizers split `<EMAIL_1>` across multiple arbitrary chunks (`"<EM"`, `"AIL_"`, `"1>"`). Naively doing string `.replace()` on each individual SSE chunk fails! Mentioning a tiny **buffer triggered only on `<`** until `>` closes proves you've thought through real streaming token boundaries.

</CoachNote>

---

## Phase 6: Wrap-up & Production Readiness (40–45 min)

<Dialogue speaker="interviewer" time="40:15">

With a few minutes left, what operational metrics, billing integrity safeguards, and multi-region considerations would you prioritize?

</Dialogue>

<Dialogue speaker="candidate" time="40:45">

Four critical operational practices:

1. **Key Gateway & Provider Metrics**:
   - **Gateway-added latency overhead (`p95/p99 < 30 ms`)** isolated from upstream provider TTFT!
   - **Per-provider error rates (`429`, `5xx`, timeouts)**, failover trigger counts, and **mid-stream abort rates**.
   - **Semantic cache hit ratio** and **estimated dollar savings** per tenant.
   - **Token reconciliation drift** (ratio of `actual_output / reserved_output` to continuously tune our Pre-Reserve estimator!).
2. **Exact Billing Integrity**:
   - Emit every usage record with a unique `request_id` into Kafka and deduplicate in our Billing Pipeline (similar to a double-entry ledger!) so Kafka retries never double-bill a tenant. Store optional **prompt/response audit payloads** encrypted in tenant-isolated S3 buckets (with zero-retention opt-out for strict HIPAA/GDPR enterprises!).
3. **Data Residency & Multi-Region**:
   - EU tenants (GDPR) require prompts never leave Europe—enforce **region-pinned routing policies** (`eu-central` gateways → EU Bedrock/Azure endpoints only) right in the tenant policy engine!
4. **Provider Key Vault Rotation**:
   - Store upstream vendor API keys encrypted in KMS/Vault with support for **BYOK (Bring Your Own Key)** so large enterprises can route through our gateway while billing their own committed OpenAI/Bedrock enterprise discounts!

</Dialogue>

<Dialogue speaker="interviewer" time="43:40">

Calling out EU data residency pinning, BYOK enterprise keys, and tracking reservation-vs-actual token drift is super thoughtful. Awesome interview!

</Dialogue>

---

## Summary

### 1. Final Architecture Overview

A multi-tenant LLM API Gateway acts as a **non-blocking, sub-30ms control plane** across heterogeneous LLM providers:

- **Streaming Proxy Core**: Built on an async non-blocking runtime (Rust/Go/Envoy) handling **500K+ concurrent SSE streams**, translating OpenAI-compatible requests across OpenAI, Anthropic, Gemini, Bedrock, and internal vLLM using **Virtual Model Aliases**.
- **Token-Aware Governance**: Atomic **Redis Lua Pre-Reserve & Reconcile** enforces both RPM and TPM limits (counting forwarded tokens locally on mid-stream aborts) alongside monthly dollar caps.
- **Resilience & Cost Optimization**: **EWMA health-scored routing** performs **transparent pre-first-token failover** on `429`/5s TTFT timeouts, optional **5 ms complexity classifiers** cascade simple prompts to cheap small models, and **strictly tenant-partitioned Semantic Caching** cuts repeat spend.
- **Privacy & FinOps**: **Reversible PII masking** (with a tiny `<`-triggered streaming re-hydration buffer) keeps secrets inside the VPC, while **Kafka → ClickHouse/Billing** tracks exact token spend asynchronously.

### 2. Key Trade-offs Matrix

| Decision | Options Considered | Chosen Approach | Why |
| :--- | :--- | :--- | :--- |
| **TPM Rate Limiting** | RPM only vs. Reserve `max_tokens` vs. Pre-Reserve & Reconcile | **Pre-Reserve (`min(max_tokens, p75)`) + Reconcile on End** | Prevents massive token abuse without artificially starving bursts when clients pass huge `max_tokens` caps. |
| **Provider Failover** | Fail fast vs. Transparent Pre-Token Failover + Mid-Stream Error | **Auto-Failover Before Token #1; Clean Error Mid-Stream** | Hides upstream `429`/outages invisibly while avoiding corrupted half-GPT/half-Claude outputs mid-stream. |
| **Semantic Cache Isolation** | Global cache vs. Strictly Tenant + System-Prompt Partitioned | **Tenant + System-Prompt + Model Partitioned (Opt-In, Temp ≤ 0.2)** | Guarantees zero cross-tenant data leakage and avoids stale hits on dynamic/tool-calling prompts. |
| **PII Protection** | Hard block vs. Permanent redact vs. Reversible Streaming Mask | **Reversible PII Masking + 15-Char Stream Buffer** | Prevents PII from ever leaving the VPC to external vendors while preserving full usability of streamed answers. |
| **Proxy Runtime** | Thread-per-request vs. Async Non-Blocking Event Loop | **Async Non-Blocking (Rust / Go / Envoy)** | Effortlessly sustains 1M total open client+upstream sockets for 10s+ LLM streams with minimal RAM. |

### 3. Reusable Design Patterns

1. **Two-Phase Quota Accounting (Pre-Reserve & Reconcile)**: Applicable wherever true resource consumption (tokens, compute seconds, egress bytes) is only known *after* execution finishes.
2. **Pre-First-Byte Transparent Failover**: In streaming proxies (LLMs, video, gRPC streams), retry freely across upstreams until the first byte commits to the wire.
3. **Sliding-Window Token Re-Hydration Buffer**: Safely applies entity replacement or moderation across arbitrary streaming token chunk boundaries.
4. **Virtual Model Aliasing + Complexity Cascading**: Decouples product code from vendor lock-in and unlocks 40–60% FinOps savings centrally.

### 4. Common Pitfalls & Interview Red Flags

- **Rate limiting LLMs solely by RPM**: Lets a single tenant send 120K-token prompts that wipe out your entire upstream TPM quota.
- **Forgetting mid-stream client aborts**: If a client cancels after 500 tokens and you only bill on final vendor usage chunks, users get free unbilled tokens!
- **Failing over mid-stream and concatenating two different models' outputs**: Produces broken, incoherent text.
- **Using a global semantic cache across tenants**: Catastrophic enterprise data leak!
- **Doing synchronous billing DB writes on the SSE hot path**: Adds tail latency and ties gateway availability to your billing database.

### 5. Useful English Phrases from This Interview

- *"At 50,000 RPS with 10-second streams, the gateway holds 1 million open sockets—so we need an async non-blocking runtime with zero full-body buffering."*
- *"Because output tokens aren't known upfront, we atomically pre-reserve an estimated token budget in Redis Lua and reconcile the exact delta once the stream finishes or aborts."*
- *"Before Token #1 hits the wire, we can transparently fail over to Bedrock on a `429` or 5-second TTFT timeout; once tokens are streaming, we emit a structured partial-error event instead."*
- *"Partitioning the semantic cache strictly by `(tenant_id, system_prompt_hash, model)` makes cross-tenant data leakage architecturally impossible."*
- *"Because LLM tokenizers split `<EMAIL_1>` across multiple SSE chunks, we use a tiny lookahead buffer triggered only on `<` to re-hydrate PII seamlessly on egress."*
