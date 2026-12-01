# AI Gateways, Semantic Caching & Guardrails

An AI Gateway sits between application teams and internal/external LLM providers (OpenAI, Anthropic, Gemini, vLLM)—centralizing **token-aware rate limiting, cost routing, caching, security guardrails, and observability**.

## Token-Aware Rate Limiting (Pre-Reserve & Reconcile)

Standard API rate limiters count **Requests Per Minute (RPM)**, which fails for LLMs: one request might use **50 tokens** while the next uses **120,000 tokens** (a 2,400x compute difference!).

Production AI Gateways enforce **both RPM and TPM (Tokens Per Minute)** using a two-step **Pre-Reserve & Reconcile** flow in Redis Lua:

1. **Pre-Reserve (Before Calling LLM)**:
   - Count exact `prompt_tokens` locally (fast tokenizer) + estimate `reserved_output = min(max_tokens, default_estimate)`.
   - Atomically deduct `prompt_tokens + reserved_output` from the tenant's Redis Token Bucket. Reject immediately with `429` if exhausted.
2. **Reconcile (When SSE Stream Completes)**:
   - Read exact `actual_output_tokens` from the final usage chunk.
   - Refund `reserved_output - actual_output_tokens` back into the tenant's Redis bucket (or debit the overage if `actual > estimate`).

## Semantic Caching (and When NOT to Use It)

Exact string caching rarely hits on natural language (*"How do I reset my password?"* vs. *"Forgot password reset steps"*).

- **How Semantic Caching Works**: Embed the normalized prompt with a fast lightweight model (~5 ms), query a low-latency Redis/HNSW cache for cosine similarity `>= 0.96` (strict threshold!), and return the cached response in **< 30 ms at \$0 LLM cost**!
- **Strict Safety Boundaries**:
  - **Scope by `tenant_id` + `system_prompt_hash` + `model_version`** so Tenant A never receives Tenant B's cached private data!
  - **Bypass Semantic Cache** for personalized queries, tool/RAG calls with dynamic timestamps (*"What's my order status today?"*), high-temperature creative tasks, or low-confidence similarity scores.

## Layered Guardrails (Balancing Security & Latency)

Running a giant 70B safety LLM synchronously before and after every prompt doubles latency and cost. Use **tiered async/fast guardrails**:

| Layer | Latency | What It Catches |
| :--- | :--- | :--- |
| **1. Deterministic Rules & Regex / NER** | **< 5 ms** | Credit cards, SSNs, API keys, PII redaction/tokenization (`<EMAIL_1>`), max token caps |
| **2. Fast Specialized Classifier (DeBERTa / Llama-Guard 8B)** | **15–40 ms** | Prompt injection attempts, jailbreaks, hate/self-harm toxicity (run **in parallel** with Prefill!) |
| **3. Streaming Output Moderation** | **Async chunks** | Buffers every N tokens (e.g., sentence boundary) and aborts the SSE stream cleanly if unsafe content or leaked PII appears |
