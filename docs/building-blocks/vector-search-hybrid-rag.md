# Vector Search & Hybrid RAG

Retrieval-Augmented Generation (RAG) grounds an LLM in fresh, private, or domain-specific knowledge without retraining model weights. Production RAG is essentially a **two-stage search engine** feeding a bounded prompt window.

## Dense Vector ANN Indexes: HNSW vs. IVF-PQ

Exact nearest-neighbor scan across 100M vectors is `O(N × D)` (seconds). Approximate Nearest Neighbor (ANN) indexes trade ~1–3% recall for **5–20 ms** queries:

| Index | How It Works | Query Latency | Memory Footprint | Dynamic Inserts | Best Fit |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **HNSW (Hierarchical Navigable Small World)** | Multi-layer proximity graph | **Ultra-fast (5–15 ms)**, high recall (>95%) | **High** (vectors + graph edges in RAM, ~1.5x raw size) | Good | Low-latency enterprise search up to ~100M–500M vectors |
| **IVF-PQ (Inverted File + Product Quantization)** | K-means Voronoi clusters + compressed quantized sub-vectors | Moderate (15–50 ms) | **Very low** (8x–16x compression!) | Needs periodic re-clustering | Billion-scale corpora where RAM cost dominates |
| **DiskANN (Vamana Graph on NVMe)** | SSD-optimized proximity graph + compressed RAM routing | Fast (10–30 ms) | **Low RAM** (vectors live on NVMe SSD) | Good | Large corpora balancing cost and high recall |

## Why Hybrid Search + Reranking Beats Pure Vector Search

Pure dense vector embeddings excel at **semantic paraphrases** (*"car" ↔ "automobile"*), *but* fail badly on **exact identifiers** (error codes like `ERR_5042`, SKU numbers, person names, or SQL column names)!

**Production 2-Stage Retrieval Pipeline**:
1. **Stage 1 — Parallel Hybrid Recall (Top 100)**:
   - **Lexical (BM25 / Elasticsearch)**: Exact keyword & acronym hits.
   - **Semantic (HNSW Vector DB)**: Conceptual/paraphrase matches.
   - Fuse both ranked lists cleanly using **Reciprocal Rank Fusion (RRF)**: `score(d) = Σ 1 / (60 + rank_i(d))` (scale-invariant, needs zero score calibration!).
2. **Stage 2 — Cross-Encoder Reranker (Top 100 → Top 8)**:
   - Bi-encoder embeddings encode query and document *independently*. A **Cross-Encoder Reranker** scores `(query, chunk)` jointly through full cross-attention—dramatically improving precision on the final 5–10 chunks passed into the LLM prompt (adding ~40–60 ms)!

## Document-Level ACL Filtering (Critical Security Invariant!)

In enterprise RAG (Slack, Google Drive, Confluence), a user must **never** see answers synthesized from documents they lack permission to read:

- **Post-Filtering** *(Retrieve Top-K, then drop unauthorized chunks)*: **Dangerous UX bug!** If 100% of the Top-20 matches belong to an HR/Executive folder the user can't access, post-filtering returns **0 results** even when valid public docs existed at rank #25!
- **Pre-Filtering / Single-Stage Filtered ANN** *(Recommended)*: Pass the user's `allowed_principals` (`user_id` + `group_ids` expanded from Identity Provider) directly into the search index filter (inverted bitmap / HNSW filtered traversal) so Top-K only ever considers **authorized chunks**!
