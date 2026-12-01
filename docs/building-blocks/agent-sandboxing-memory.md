# Agent Loops, Context Memory & Sandboxing

Unlike single-turn chatbots (1 prompt → 1 answer), **autonomous AI agents** run multi-step **Reason → Act (Tool Call) → Observe** loops that can last minutes, execute untrusted code, and spend real money.

## Durable Execution State Machine

An agent run spanning 25 steps over 10 minutes **cannot** live purely in one stateless HTTP handler's RAM—if a pod deploys or an external API times out at Step 19, losing 18 steps of LLM spend is unacceptable!

**Pattern: Event-Sourced Checkpointed State Machine (Temporal / Durable Execution)**
- Every step transition (`LLM_TURN_COMPLETED`, `TOOL_CALL_DISPATCHED`, `TOOL_RESULT_RECORDED`, `AWAITING_HUMAN_APPROVAL`) is persisted durably to a **Run Event Log / Checkpoint DB**.
- If a worker crashes at Step 19, another worker reloads the checkpoint from Step 18 and resumes seamlessly—with **idempotency keys** on side-effecting tool calls (like `create_pull_request` or `send_email`)!

## Sandboxed Execution: Containers vs. MicroVMs

Letting an LLM write and run arbitrary Python/Bash code inside shared Kubernetes containers invites container escapes, cryptomining, and lateral VPC attacks.

| Isolation Tier | Technology | Boot Latency | Security Isolation | Best Fit |
| :--- | :--- | :--- | :--- | :--- |
| **Standard Container** | Docker / containerd | ~50–200 ms | Shared host Linux kernel (**weak against untrusted code**) | Trusted internal microservices only |
| **User-Space Kernel** | gVisor (`runsc`) | ~100–300 ms | Intercepts syscalls in user space (**strong**) | Lightweight code interpreters, untrusted scripts |
| **Lightweight MicroVM** | **AWS Firecracker / Cloud Hypervisor** | **~125 ms** (or **< 20 ms** from snapshot!) | **Hardware-virtualized dedicated guest kernel (strongest)** | Autonomous coding agents, full bash/git/Docker toolboxes |

**Warm Pool + Egress Firewall**: Pre-boot a pool of idle Firecracker MicroVMs (from memory snapshots!) with **zero access to internal VPC metadata/IPs** (`169.254.169.254` blocked), strict CPU/RAM/disk cgroups, and allowlisted egress proxies!

## Context Compaction & Budget Guardrails

1. **Context Window Compaction**: Raw terminal logs and 50 tool calls quickly blow past 128K tokens (spiking cost and degrading attention—"lost in the middle"). Offload verbose stdout to files, summarize older trajectory turns into a compact **working memory state**, and persist cross-session preferences in a separate **long-term episodic memory store**.
2. **Hard Loop & Spend Guardrails**: Always enforce per-run caps—**`max_steps`** (e.g., 40), **`max_tokens / max_usd`**, **wall-clock timeout**, **stuck-loop detector** (abort or escalate if the agent repeats the same failing tool call 3 times), and **Human-in-the-Loop (HITL)** pauses before destructive actions (`git push --force`, production DB writes).
