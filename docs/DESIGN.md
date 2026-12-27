# `tobi-harness-adapter` Design Document (v2.1) — Swarm-Native `WorkerAdapter`, MiniMax Code Soft-Fork Seams, Dual Chief/Worker Context Assembly & Fused PTC

> **Status:** v2.1 Hardened Specification (Post-Adversarial Review + Open-Source MiniMax Bunny Audit)  
> **Target Repo:** `tobi-harness-adapter` (TypeScript / Node.js `>=22.19 <23 || >=24.2 <27`, `pnpm@9.12.0`, ESM)  
> **Upstream Base:** `MiniMax-AI/minimax-code` (`@minimax-ai/code v0.8.5` pinned by exact commit SHA, MIT License; vendoring `third_party/pi-mono` MIT & `third_party/sandbox-runtime` `v0.0.74` Apache-2.0 with bundled `LICENSE`, `MODIFICATION_NOTICE`, and `release/dependency-licenses.json`)  
> **Ecosystem Role:** Component 5 of Tobi 1.0 — the pluggable execution layer sitting beneath the Tobi Organization Core (`tobifs` v2 + `tobi-collab` v2 + `tobi-verify` v2 + `tobi-sandbox` + Chief of Staff). Delivers both **Hook-Bridged External Harness Compatibility** (Claude Code / OpenAI Codex CLI / OpenCode ACP / DeepSeek Harness) and **Native Full-Power Execution** via 3 thin seams over `minimax-code`.

## 1. Motivation & Empirical Grounding

Tobi 1.0 separates the **Organization Control Plane** (`tobifs`, `tobi-collab`, `tobi-verify`, `tobi-sandbox`, Chief of Staff) from the **Single-Agent Execution Harness**. Rather than writing a single-agent loop from scratch—or regressing into a multi-terminal ADE split-screen wrapper—Component 5 delivers a two-tier pluggable runtime:

1. **External Compatible Tier (`basic_external`)**: Wraps user-owned CLIs (Claude Code, Codex CLI, OpenCode ACP, DeepSeek Harness) via headless JSON-RPC / `stream-json`, shared Streamable-HTTP MCP, and native lifecycle hooks (`PreToolUse` / `PostToolBatch` where supported) so developers adopt Tobi's Swarm VCS, Blackboard, Cleanroom Verification, and Decision Cards with **zero migration friction**.
2. **Native Full-Power Tier (`native_seams`)**: Soft-forks `MiniMax-AI/minimax-code` (MIT) with non-destructive build-entrypoint isolation to inherit its Pareto-frontier efficiency (**−57.1% tokens vs. Claude Code at statistical parity**: `20.68M` vs. `48.23M` tok/task, `57.59%` vs. `58.18%` across 230 tasks using the M4 checkpoint, *MiniMax Code Technical Report*, [arXiv:2612.13801v1](https://arxiv.org/html/2612.13801v1)) while unlocking deep Swarm-native capabilities (persistent muxed `tobi-agentd` sandbox compute, post-compaction End-of-Batch hot contract injection, `COMPACT_RESTART`, and step-level Glass-Box telemetry).

### Empirical Lessons Incorporated from *MiniMax Code (arXiv:2612.13801v1)*, *DeepSeek Super-Agent* & Production Audits

1. **The 90/10 Role Asymmetry Law & Flash Escalation Guardrails (MiniMax §4.4, 111 tasks; Cognition Apr 2026)**: Workers consume ~90% of delegated tokens while Chief consumes ~10% yet governs intent fidelity and human interruption. Pairing a frontier Chief (M4 / Claude / GPT) with Flash workers (`DeepSeek-V4.1-Flash-1017` / `M3.1-Flash`) cuts price-weighted cost **55%–77% (`0.23x–0.45x`)**, whereas reversing roles (`G7`) inflates cost to `1.08x` and drops quality to `0.654`. However, because weaker Flash models systematically under-escalate on ambiguous specs ([Cognition, Apr 2026](https://cognition.ai/blog/multi-agents-working)), Chief retains **read-only codebase visibility** (`read_file`/`glob`/`grep` inside `run_org_code` or Frontier Scout) and enforces **deterministic trigger-based escalation rules** on Flash workers.
2. **Cold-Start Prefix Inflation, $K=1$ Solo Bypass & Mid-Flight Promotion (MiniMax §4.3 Table 9)**: Spawning isolated workers inflates raw solver tokens **2.00x–2.27x** due to per-worker static prefixes. Tobi 1.0 routes tightly coupled single tasks directly through a **$K=1$ Solo Bypass** (frontier solo session), while adding a **$K=1 \to K>1$ Mid-Flight Promotion** gate if initial exploration uncovers `>= 3` independent file subtrees.
3. **Chief vs. Worker Mutation Isolation, Error-Frame Extraction & Net Compaction Math (MiniMax §3.5/§4.1)**: Chief holds **zero** shell, file-write, browser, or GUI mutation tools, truncates worker reports past **4,000 tokens** using an **error-frame-preserving slicer** (`head 800 + root_cause_error_frames 400 + tail 800 + archive pointer`), and runs **`0.6 L_max` background segment compaction** (`segment-turn.ts`) + on-demand retrieval (`0.47 -> 0.65` retrieval lift; **`-23%` / `0.77x` net combined cost** after accounting for the `11%–12%` background compaction API calls). Shared-session multi-task batching (`G8`, `2.055x` human first-read token bloat at $K=3$) is strictly banned.
4. **Bilingual CJK-Bigram + BM25F Tool Discovery (MiniMax §3.2)**: Deferring 162 MCP tools (`46,168` inline tokens) cuts input tokens by **46.4%** (`285 -> ~12–18 tok/tool`), **but** unsegmented Chinese queries against English tool schemas yield only **0.111 BM25 Recall@5**. Retaining a window-frozen `<= 2,000`-token server-grouped catalog indexed with **static `zh_aliases` + CJK overlapping bigrams + BM25F field weights** eliminates the cross-language recall drop without vector-DB dependencies.
5. **Hardened Single-Use QuickJS Wasm PTC & FIFO Async RWLock (MiniMax §3.3 vs. Tobi 0.x)**: QuickJS PTC cuts tokens **23%–44%** and requests **28%–36%**, but requires (a) **fresh per-invocation `32 MiB` Wasm isolates** (since Wasm linear memory never shrinks after GC), (b) **`setInterruptHandler` bytecode op budgets** + outer worker-thread kill timers against synchronous `while(true){}` loops, (c) a **single FIFO Async Readers-Writer Lock (RWLock)** preserving read-after-write order, and (d) a **split `PtcBatchClock`** separating active CPU/tool execution budgets from paused human-approval wait TTLs.
6. **Durable Context-Tax Primitives Over Ephemeral Model Shims (MiniMax §6.4 Table 14)**: Lossless argument-repair shims helped older models (`M3.1-Flash 3.15% -> 0.46%`) but are statistical noise on `DeepSeek-V4.1-Flash-1017` and `M4` (`~0.4%`). Only structural primitives—**window prefix freeze (−95.9% uncached input), Tool Search, PTC, and compact DOM/GUI diffs**—compound across model generations.

## 2. Hard Invariants

1. **Non-Destructive Build-Entrypoint Soft Fork (`<= 150 LOC` Upstream Touch & Apache-2.0 Compliance)**:
   - `upstream/minimax-code` keeps `pnpm-workspace.yaml` (33 workspace entries), `pnpm-lock.yaml`, and `release/public-source.json` (**5,739 pinned file paths**) intact. Unused upstream packages (`local-runtime-v2`, `oauth-core`, `mcode-tools-host`, interactive `tui`) are **excluded at build/import entrypoints, never physically deleted**, keeping upstream `git merge` frictionless.
   - All Tobi logic resides in `packages/tobi-harness-adapter/`, touching `<= 150 LOC` across `packages/harness/` and `third_party/pi-mono/`. Every release bundles `third_party/sandbox-runtime/LICENSE` (Apache-2.0), an explicit `MODIFICATION_NOTICE`, and `release/dependency-licenses.json`.
2. **Strict Chief vs. Worker Mutation, Executor Guard & Verdict-Claim Separation**:
   - Chief of Staff **never** receives shell, file-write, browser, or GUI mutation tools. In addition to catalog hiding, every registered tool passes through an **executor-level coordinator allowlist guard** (modeled on MiniMax Bunny's `local-coordinator-tool-guard.ts` / `local-coordinator-tool-refusal.ts`, MIT) shared identically by direct calls and `run_org_code`, rejecting any disallowed invocation *before* it reaches an adapter with a structured `COORDINATOR_TOOL_FORBIDDEN` refusal.
   - Chief accesses read-only repository inspection (`read_file`/`glob`/`grep`) and read-only `collab`/`tobifs`/`verify` state through **`run_org_code`**, whose output is hard-capped at **`<= 12 KiB` (`<= 3,000` tokens)**, schema-validated, and wrapped in `<org_ptc_result trust="untrusted_data">` to defeat cross-worker prompt-injection aggregation (`MCP06:2025`).
   - **Code-Enforced Verdict-Claim Gate** (modeled on Bunny's `verdict-discipline.md`): Once `verify_dispatch` runs for a deliverable, Chief is blocked in code (`VERIFICATION_CONCLUSION_NOT_RECORDED`) from closing or promoting the work until Chief explicitly reads and claims the `tobi-verify` bundle via `claim_verdict(ev_id)`. Claiming a verdict does not auto-close the matter (Chief may promote, bounce back for revision, or park for human review). If a **human explicitly aborts verification**, the gate stays locked (unlike transient verifier errors/timeouts) and Chief may neither silently re-verify nor close unless the user explicitly asks to recheck (`user_asked_recheck: true`).
   - Workers never inherit Chief conversation history; `tobi-verify` reads goals, contracts, and `tobifs` diffs directly from persisted storage—never paraphrased by Chief.
3. **Granular Capability-Driven `WorkerAdapter` & Single Outer Sandbox Boundary**:
   - Every runtime (`TobiHarnessAdapter`, `ClaudeCodeAdapter`, `CodexAdapter`, `OpenCodeAcpAdapter`, `DSHAdapter`) implements `TobiWorkerRuntime` with explicit capability flags rather than assuming all external CLIs are hookless black boxes.
   - When executing inside a `tobi-sandbox` OCI container, **inner CLI kernel sandboxes (`bwrap`/Landlock/Seatbelt) are explicitly bypassed** under non-root container UIDs to prevent nested namespace `EPERM` crashes.
4. **Window-Frozen Prefixes, Bilingual BM25F Catalog & Sandboxed `agent.*` Plugin Gate**:
   - Tool declarations, bilingual grouped catalogs (`<= 2,000` tok), and 30-day frequency-decayed `<available_skills>` (`<= min(2% window, 5,000)` tok) remain byte-identical within each compaction window.
   - **Agent self-authored plugins** are quarantined under the non-shadowing `agent.*` namespace, pinned by SHA-256 `(manifest + code)`, scanned statically by `tobi-verify`, restricted to execute **inside `tobi-sandbox` or zero-capability Wasm** (never host Node.js), and gated by human/policy `ASK` approval before activation (`MCP02/MCP03:2025`).
5. **Host QuickJS Single-Use Isolate, FIFO RWLock & Split `PtcBatchClock`**:
   - QuickJS runs on the **Host** in a **fresh Wasm isolate per `run_code` call** (`setMemoryLimit(32 MiB)`, `setMaxStackSize(320 KiB)`, `setInterruptHandler` op budget + outer Worker `terminate()` timer), proxying workspace operations over a persistent multiplexed **`tobi-agentd`** UDS/`vsock` stream (never per-call `docker exec`).
   - Tool dispatch inside `run_code` passes through a **single FIFO Async RWLock** (up to 4 concurrent contiguous reads; `apply_patch`/`shell`/approval calls take exclusive barriers). Approval-gated calls cannot share `Promise.all` with background compute, and active execution budgets (`30s`/call, `60s` cumulative JS CPU) track independently from paused approval wait TTL (`30m`).
6. **Post-Compaction Hook Ordering & Verified 5-Provider Wire Fidelity**:
   - `collabDeltaProvider` registers **strictly after** all compaction hooks in `PiBeforeLlmCallHook` so an `appendMessage` delta never precedes a compaction `replaceMessages` (which triggers a hard request abort at `pi-turn-runner/hooks.ts:145`).
   - `pi-mono` transport patches + CI contract tests enforce lossless multi-turn preservation of Anthropic/MiniMax `thinking` + `signature`, OpenAI Responses `reasoning` items, DeepSeek `reasoning_content` on every tool-calling assistant message, and strict Gemini `thoughtSignature` validation (`skip_thought_signature_validator` fallback disabled).
7. **Two-Watermark CAS Compaction Swap & Two-Phase VCS Rewind Journal**:
   - Background segment compaction (`segment-turn.ts`) swaps history via a **two-watermark CAS commit** (`cutIndex`, `collabLedgerWatermark`) preserving live tail turns and undelivered escalations; Decision Cards carry monotonic `delivery_id` records in `.tobi-collab/` to guarantee exactly-once Morning Brief surfacing.
   - Session `rewind`/`fork` (`engine/history/rewind-plan.ts`, decoupled from `packages/tui`) coordinates with `tobifs undo`/`spawn` through a two-phase compensating transaction log.
8. **Headless Subscription Pool 2 Disclosure & Incremental Cost Diffing**:
   - External CLI adapters explicitly distinguish BYOK API keys from headless subscription pools (e.g., Anthropic's June 15, 2026 Pool 2 Agent SDK monthly credit allocation for `claude -p`), mount `CLAUDE_CONFIG_DIR` / `CODEX_HOME` only on explicit opt-in, and compute per-turn cost by diffing cumulative `total_cost_usd` across `--resume` invocations.

## 3. Upstream Inventory: Reuse vs. Entrypoint-Exclude (`MiniMax-AI/minimax-code v0.8.5`)

| Upstream Path (`@minimax-ai/code`) | Disposition | Role & Soft-Fork Rules in Tobi 1.0 |
| :--- | :--- | :--- |
| `packages/harness` | **Reuse + `<= 100 LOC` Hook** | `createHarness()`, `ComputeEnvironment`, post-compaction `PiBeforeLlmCallHook`, `segment-turn.ts`, `rewind-plan.ts`/`fork-plan.ts`, `turn-yield/` |
| `packages/agent-tools` | **Reuse + Wrap** | QuickJS Wasm PTC (`run_code`) wrapped with single-use `32 MiB` isolate, FIFO RWLock & split `PtcBatchClock`; isolated Playwright `run_script` + `computer_batch` |
| `packages/agent-modules` | **Reuse + Enhance `tool_search`** | `context-manager`, `runaway-guard`, `mcp`, `skills`, `plugin-hooks` (`PreToolUse`/`PostToolUse`), `system-reminder`, CJK-bigram BM25F `tool_search` |
| `third_party/pi-mono` | **Reuse + `<= 50 LOC` Wire Patch** | BYOK multi-provider transport patched for strict DeepSeek `reasoning_content` tool-turn echo & strict Gemini `thoughtSignature` enforcement |
| `third_party/sandbox-runtime` | **Reuse (Apache-2.0 Compliant)** | Pinned `v0.0.74`; distribute `LICENSE` + `MODIFICATION_NOTICE` + `dependency-licenses.json` |
| `packages/local-runtime-v2` (Bunny / SQLite) | **Entrypoint-Exclude (Keep on Disk)** | Unimported by `tobi-harness-adapter`; kept in repo so `pnpm-workspace.yaml` & `public-source.json` (5,739 paths) merge cleanly |
| `packages/oauth-core`, `mcode-tools-host` | **Entrypoint-Exclude (Keep on Disk)** | Proprietary MiniMax cloud lease/account modules bypassed cleanly |
| `packages/tui` | **Entrypoint-Exclude UI** | Replaced by Tobi Desktop; pure `HistoryProjection` state helpers re-implemented in `packages/tobi-harness-adapter/src/history/` |

## 4. The 3 Thin Seams into `packages/harness`

### Seam 1: Sandbox Compute & Persistent `tobi-agentd` Multiplexing (`ComputeEnvironment` — 0 Upstream Edits)

`TobiSandboxCompute` (`packages/tobi-harness-adapter/src/compute/`) implements `ComputeEnvironment` against a `tobifs` v2 CoW child workspace (containing **no `.tobifs/`** metadata):

- **Persistent Muxed `tobi-agentd` Transport (Eliminating `docker exec` Latency)**:
  - Spawning `docker exec` per tool call adds `47.7–89 ms` per call (`~1.0–1.8s` for 20 reads). Instead, `tobi-sandbox` boots a tiny static binary **`tobi-agentd`** inside the OCI container (Apple `container` / Docker / Podman) listening on a single multiplexed Unix Domain Socket / `vsock` msgpack-RPC stream (`~2–10 ms` for 20 calls; WebSocket/gRPC with `fs.batchRead(paths[])` for remote cloud sandboxes, collapsing parallel reads into `1` RTT).
- **Single-Critical-Section Atomic CAS & Symlink Defense**:
  - `writeFile({ ifMatchSha256 })` executes `sha256` verification -> temp file write -> `fsync` -> atomic `rename` **inside one `tobi-agentd` path-locked RPC** (eliminating split `stat` + `writeFile` TOCTOU races), enforcing `openat2(RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS)` on Linux 5.6+ (`lstat` non-symlink containment on macOS/Windows).
- **Isolated Browser Sandbox for Playwright `run_script`**:
  - Browser automation runs inside a dedicated network-restricted browser container/process with zero host credentials, strict `Origin` checks (`>= 0.0.40` CVE-2025-9611 mitigation), and host loopback (`127.0.0.1` / `169.254.169.254`) egress blocked unless explicitly allowlisted for local app testing.

### Seam 2: Dual Chief/Worker Context Assembly, Compaction CAS & Hot Deltas (`<= 100 LOC` Upstream Hook)

#### Profile A — Chief of Staff Context Assembly (Long-Lived Frontier Coordinator)
- **Model Binding & Role-Opposite Effort Validation**: Frontier model in **Balanced / Lower Reasoning Effort** (`均衡/低推理档`, e.g., M4 Med, Claude balanced, GPT med — empirical MiniMax Bunny 59-task benchmark shows **−43.1% tokens at zero score drop** vs. max-effort reasoning; whereas Workers default to higher reasoning effort on coding tasks). Model presets MUST validate both `effort` (rejecting `"default"` as a non-level) and `contextWindow` against the model's declared catalog options, falling back cleanly rather than failing dispatch (`bunny-model-defaults.ts`).
- **Tool Surface (Catalog + Executor Guard)**: **Zero shell, zero file-write, zero GUI/browser mutation tools**, enforced both in catalog visibility and via the shared executor-level `withCoordinatorToolGuard`. Exposes only:
  1. Orchestration tools (`work_dispatch`, `work_cancel`, `contract_approve`, `tobifs_merge`, `verify_dispatch`, `claim_verdict`, `send_decision_cards`, `spawn_frontier_scout`);
  2. **Read-Only Org & Codebase PTC (`run_org_code`)**: Host QuickJS Wasm exposing read-only `repo.readFile/glob/grep` (so Chief checks real interface signatures before writing specs) + read-only `collab.*`, `tobifs.status/diff`, `verify.readBundle`. Output is schema-validated, capped at **`<= 12 KiB` (`<= 3,000` tok)**, and wrapped in `<org_ptc_result trust="untrusted_data">`;
  3. On-demand archived transcript reader.
- **Attention-Safe Turn Lifecycle (Silent Turns, Steering Handoff & Fail-Closed Channel Routing)** *(adapted from MiniMax Bunny MIT runtime primitives)*:
  1. **System-Woken Silent Turns (`bunny-turn-silence.ts`)**: A Chief turn woken solely by system events (`task_report`, `ingest`, `cron`, `background_task`) that consumes no user input (explicitly excluding `ask_user` deadline `auto_selected: true` timeouts) and emits zero visible assistant text completes with `silent: true` — suppressing desktop toasts, IM pings, and unread badges. Outbound notifications fire only when `importantUpdate` is true (`task_report`, `cron`, `self_reminder`, `background_task`, `tamper_detected`, `ESCALATE_HUMAN`) AND visible text was emitted.
  2. **User-Steering Preemption & `handed_back` Queueing (`bunny-steer-timing.ts`)**: Messages typed by the human while Chief is mid-turn track 6 explicit outcomes (`preempted`, `merged`, `waited`, `preempt_failed`, `handed_back`, `turn_ended`) with `chief_steer_total` / `chief_steer_pickup_ms` telemetry. If Chief is already in `exit-close` teardown, the user's message is never dropped — it is `handed_back` to the **front** of the immediate follow-up turn.
  3. **Origin-Channel Resolution & Cross-Chat Fail-Closed Boundary (`bunny-permission-ask-origin.ts`, `bunny-task-ask-channel.ts`, `bunny-background-reply-channel.ts`)**: When a background Worker or system-woken Chief turn raises `ask_user` or `PendingApproval`, the runtime resolves its persisted `originChannel` (following `continuedFromTurnId` across retries) so Slack/IM-originated tasks render approval cards back in their originating chat (labeled with `taskTitle`). For batched background completions, replies route to an IM chat **only if every task in the batch originated from the exact same chat** (mixed chats, desktop+IM mixes, or incomplete addresses fail closed to Desktop to prevent cross-chat leakage); `sourceMessageId` quoting survives only when all tasks share the same triggering message.
- **Prompt Layout, Producer Authorship & Two-Watermark Background Segment Compaction (`segment-turn.ts`, `bunny-compaction-features.ts`)**:
  1. **Frozen Static Prefix**: Chief persona + `map.json` (`<= 800` tok) + persistent **`human_pinned` ADR ledger** (`<= 800` tok) + **Discussed vs. Decided** separation in matter briefs (preventing casual exploration from being compacted into hard constraints) with a guaranteed **70% rules / 30% open-questions** window floor so accumulated rules never crowd out pending human decisions.
  2. **Producer-Based Authorship Classification**: Every turn record carries explicit producer authorship (`typed` | `questionnaire_answer` | `system` | `report`) so background compaction never mistakes cron wakes, worker reports, or deadline auto-picks for verbatim human requirements.
  3. **Two-Watermark CAS Async Compaction (`L_soft = 0.6 L_max`)**: Launching `endSegmentTurn()` snapshots `{ baseHistoryRev, cutIndex: N, collabLedgerWatermark: W_0 }`. `.tobi-collab/` records never enter prose summarization. At swap time, under the session commit lock, Chief atomically commits `[frozen_prefix, summary(0..N), live_tail(N..end), delta_block(W_0..W_now)]` (discarding the summary if `rewind` invalidated `cutIndex`). Decision Cards / Morning Briefs filter strictly by `delivered_at === null` on persistent `delivery_id`s. Archived transcript lookups MUST pull surrounding neighboring turns (preventing retrieval of an initial proposal without the immediate next-turn reversal).
  4. **Turn-Start Ordered Status Block**:
     - Priority 1: Undelivered `ESCALATE_HUMAN` digests, `tamper_detected`, `PROVEN` verification failures, open `CONTRACT_PROPOSE`;
     - Priority 2: Batched worker completions (60s rate-limited; reports `> 4,000` tok sliced to **`head 800 + extracted_error_frames 400 + tail 800`** + archive pointer so middle root-cause stack traces are never lost);
     - Priority 3: Passive running / stalled worker counters.

#### Profile B — Worker Context Assembly (Ephemeral Scoped Executor)
- **Model Binding**: High-throughput Flash model (`DeepSeek-V4.1-Flash`, `M3.1-Flash`, `Gemini Flash`) — ~90% of Swarm tokens (promoting to frontier model if task fails verification twice).
- **Deterministic Verbatim Dispatch & Hot-Cache Truncation Continuation**:
  - `work_dispatch` MUST concatenate the user's raw original wording (`user_verbatim_prompt`) into the Worker's initial user message in deterministic harness code (Chief writes only decomposition goals and acceptance criteria — eliminating the 30% multi-hop paraphrasing degradation observed in CooperBench).
  - When a Worker response hits `max_tokens` truncation, the runtime automatically issues an in-turn continuation reusing the warm KV prefix (cutting truncation-induced retries by ~83% before triggering verification).
- **Tool Surface**: `TobiSandboxCompute` tools + **Fused Worker PTC** + **`collab_ack(contract_id, version)`** + **CJK-Bigram BM25F `tool_search`** (`<= 2,000`-token bilingual grouped catalog) + 30-day decayed `<available_skills>`.
- **Post-Compaction End-of-Batch Hot Delta Injection (`PiBeforeLlmCallHook`)**:
  - Registered **after** all compaction hooks (`execution-reminders.ts:37`) and fires strictly after all parallel tool calls settle.
  - Injects `<collab_delta trust="harness">`, `<peer_discovery trust="untrusted">`, and `<task_recitation>` (every `K = 10` tool turns) into the verified 5-provider wire slot.
- **Deadlock-Free `ACK` Gate, Trigger-Based Escalation & `COMPACT_RESTART`**:
  - Pending breaking contract/reversion deltas lock file-mutating tools in `PreToolUse` with a clear directive to call **`collab_ack(contract_id, version)`** (preventing deadlocks on empty-text parallel tool turns; capped at 2 reminders before auto-triggering `COMPACT_RESTART`).
  - **Deterministic Flash Escalation Triggers**: Workers automatically emit `BLOCKED` / `CONTRACT_PROPOSE` on missing contract imports, `protected_paths` failures, or `2` consecutive test regressions without relying on Flash self-assessment.
  - **`COMPACT_RESTART`**: Triggered via `turn-yield` (`TurnYieldHistoryFence`) on breaking contract/reversion shifts past `15k` tok or context `>= 50k` tok with `>= 5` turns remaining.

#### Profile C — $K=1$ Solo Bypass with Mid-Flight Swarm Promotion
- Single-node sequential tasks run directly in a frontier solo session (zero Chief prefix tax). If the solo session modifies or plans across `>= 3` disjoint module subtrees (or crosses `50k` tok with `>= 2` parallelizable slices), `promote_to_swarm` checkpoints the `tobifs` workspace into `tobi-collab` and hands orchestration to Chief.

### Seam 3: Shared HTTP Policy/MCP Endpoint, Glass-Box Telemetry & Two-Phase Rewind (0 Upstream Edits)

- **Shared Host Streamable-HTTP MCP & Hook Server**: Runs **one** persistent localhost/Unix-socket HTTP endpoint serving `tobi-collab` MCP + `PreToolUse`/`PostToolBatch` hooks across all workers (eliminating the `30–75s` per-worker stdio MCP cold-start penalty and matching OpenCode ACP's `http: true, sse: false` requirement).
- **Runtime Policy Enforcement**: Compiles `tobi-verify policy export` rules into `plugin-hook-tool-lifecycle.ts` (`DENY > ASK > ALLOW`).
- **Two-Phase Rewind/Fork Journal**: Wraps `rewind-plan.ts` / `fork-plan.ts` and `tobifs undo` / `spawn` in an atomic two-phase journal (`prepare -> commit/compensate`) so session message history and CoW disk state never diverge.

## 5. Hardened Fused PTC & Bilingual Tool Discovery

### 5.1 Fused QuickJS Wasm Runtime Guardrails

| Subsystem | Hardened Tobi 1.0 Specification |
| :--- | :--- |
| **Per-Call Fresh QuickJS Isolate** | New Wasm instance per `run_code` / `run_org_code` call inside a dedicated Node Worker thread (`setMemoryLimit(32 MiB)`, `setMaxStackSize(320 KiB)`); destroyed on return so Wasm linear-memory high-water marks never leak. |
| **Bytecode + Thread Watchdogs** | `runtime.setInterruptHandler` enforces bytecode op budget & active-CPU deadline (`60s` cumulative JS CPU), backed by an outer `Worker.terminate()` timer (`+2s` grace) against native regex/host hangs. |
| **Single FIFO Async RWLock** | All inner `tools.*` calls enter one FIFO queue keyed by normalized path/workspace: contiguous read-only calls run up to `4`-way parallel; any queued write (`apply_patch`) or `shell` (workspace-exclusive) drains prior reads and blocks subsequent reads in strict program order. |
| **Split `PtcBatchClock`** | Separates **Active Execution Budget** (`30s`/tool call, `60s` active batch) from **Paused Approval Hold TTL** (`30m` max). Mixing approval-gated calls inside a `Promise.all` with sibling calls is rejected at dispatch to prevent sibling CPU/I/O burn during human waits. |
| **Role-Scoped Output Caps** | Worker `run_code`: `8 MiB` streamed/filtered inside -> `<= 64 KiB` outside + `ArchiveStore` spill. Chief `run_org_code`: `<= 12 KiB` (`<= 3,000` tok) schema-validated + `<org_ptc_result trust="untrusted_data">` fence. |
| **Top-Level Control Isolation** | `PTC_DIRECT_ONLY_TOOLS` (`escalate`, `spawn`, `plugin`, `tool_search`, `collab_ack`, `promote_to_swarm`) blocked inside QuickJS; recursion depth `<= 1`. |

### 5.2 Deterministic Bilingual Tool Search (`<= 2,000` Tokens, Zero Vector DB)
- **Frozen Grouped Catalog Entry (`~14–18 tok/tool`, fits ~120–140 tools in `<= 2,000` tok)**:
  `gh.pr_create | 创建PR,合并请求,pull request | open PR` (`zh_aliases` generated once at build/install time and byte-frozen per window).
- **Dual-Script BM25F Index (`< 2 ms` in-memory)**:
  1. **Tokenizer**: ASCII identifier splitting (`snake_case`, `camelCase`) + **overlapping CJK character bigrams** (`合并请求 -> 合并, 并请, 请求`) + cross-script boundary trigrams + ~150-entry static bilingual action-verb synonym table (`读取 <-> read/get`, `搜索 <-> search/grep`).
  2. **BM25F Field Weights**: `tool_id (3.5x) > zh_aliases/en_keywords (2.5x) > server_group (1.5x) > description (1.0x)`.

## 6. Capability-Driven `WorkerAdapter` Contract & External CLI Matrix

```ts
export type WorkerCapabilities = {
  readonly tier: 'native_seams' | 'basic_external';
  readonly supportsEndOfBatchDelta: boolean;
  readonly supportsPreToolUseLock: boolean;
  readonly supportsGracefulCancel: boolean;
  readonly supportsCompactRestart: boolean;
  readonly supportsInlineSandboxCompute: boolean;
  readonly supportsStepGlassboxEvents: boolean;
  readonly supportsPtc: boolean;
  readonly authMode: 'byok_api' | 'subscription_oauth_pool2' | 'unknown';
};
```

| Adapter | PreToolUse Lock | Hot Delta Slot | Step Glass-Box Stream | Container & Auth Rules Inside `tobi-sandbox` |
| :--- | :--- | :--- | :--- | :--- |
| **`TobiHarnessAdapter`** | Native (`plugin-hooks`) | `PiBeforeLlmCallHook` (post-compaction) | Native (`PostToolUse` + PTC trace) | Native `tobi-agentd` UDS/`vsock`; 5-provider BYOK |
| **`ClaudeCodeAdapter`** | Native (`PreToolUse` HTTP hook `exit 2` / `deny`) | Native **`PostToolBatch`** `additionalContext` | `--output-format stream-json --verbose` (diff `total_cost_usd` on `--resume`) | Non-root container UID required; disable inner `bwrap`; surface June 2026 Pool 2 SDK credit vs BYOK |
| **`CodexAdapter`** | Native (`PreToolUse`, fail-open caveat -> verify gate) | `PostToolUse` / async `additionalContext` (`<= 2.5k` tok) | `codex exec --json` + `Pre/PostModelRequest` | Pass `--dangerously-bypass-approvals-and-sandbox` (`#15696`) + managed `/etc/codex/hooks.json` |
| **`OpenCodeAcpAdapter`** | Cooperative only (`session/request_permission`) | Turn-boundary (`session/prompt`) | ACP `session/update` (`tool_call`, `usage_update`) | Mount shared Streamable-HTTP MCP (`sse: false`) |
| **`DSHAdapter`** | None (`v0.1.x`) | Turn-boundary / Respawn | Stdout JSON event wrapper | Shared HTTP MCP; full CoW respawn (no `--resume` in `v0.1.1-rc.2`) |

### External Adapter Breaking-Contract Policy (Hook-Bridged Soft Gate + Checkpointed Respawn)
1. **Additive / Non-Breaking Deltas**: Queued for `PostToolBatch` or next turn boundary; zero process interruption.
2. **Breaking Contract Jump (`breaking: true`) or `REVERSION_CASCADE`**:
   - If `supportsPreToolUseLock && delta < 15k tok`: HTTP `PreToolUse` blocks file writes and `PostToolBatch`/`PostToolUse` injects `<collab_delta>` + instruction to invoke `collab_ack` within `2` steps; unacknowledged shifts escalate to Checkpointed Respawn.
   - Otherwise (or for `OpenCodeAcpAdapter` / `DSHAdapter`): Send graceful cancel (`session/cancel` / stdin EOF, `<= 5s` grace), reap entire process group (`pgid` / Windows Job Object), roll back dirty uncommitted writes via `tobifs` CoW snapshot, extract `<= 500`-tok progress summary, and respawn with the updated frozen prefix.

## 7. Phased Implementation Plan & Revisit Triggers

### Milestone 1 (M1) — `WorkerAdapter` Surface, Shared HTTP MCP/Hooks & Non-Destructive Upstream Pin
- Pin `MiniMax-AI/minimax-code v0.8.5` (`@minimax-ai/code`) under `upstream/minimax-code` with entrypoint-exclusion build config (0 deleted workspace packages; `public-source.json` check green) and Apache-2.0 `sandbox-runtime` license bundle.
- Ship shared host **Streamable-HTTP `tobi-collab` MCP & Hook server** plus `ClaudeCodeAdapter`, `CodexAdapter`, `OpenCodeAcpAdapter`, and `DSHAdapter` (with non-root OCI passthrough flags, Pool 2 auth UI disclosure, incremental `--resume` cost diffing, and CoW Checkpointed Respawn).

### Milestone 2 (M2) — `TobiHarnessAdapter` 3 Seams, 5-Provider Wire Patch & Compaction CAS
- Ship `TobiSandboxCompute` + in-container `tobi-agentd` UDS/`vsock` muxed daemon (atomic `writeFileCAS`, `fs.batchRead`, `openat2` symlink guard).
- Apply `<= 150 LOC` upstream patches: post-compaction `collabDeltaProvider` + `COMPACT_RESTART` yield in `packages/harness`, and DeepSeek `reasoning_content` / strict Gemini `thoughtSignature` wire patches in `third_party/pi-mono` (verified by a 5-provider multi-turn CI contract suite).
- Ship **Chief Profile A** (`segment-turn.ts` two-watermark CAS swap with producer-authorship classification, `withCoordinatorToolGuard` executor allowlist, `claim_verdict` gate with user-aborted lock, silent system-woken turns, `handed_back` steering queue, fail-closed IM origin-channel routing, `delivery_id` idempotency, `<= 12 KiB` `<org_ptc_result>` with read-only repo inspection, `400`-tok error-frame slicer), **Worker Profile B** (`collab_ack` tool, CJK-bigram BM25F `tool_search`, deterministic Flash escalation triggers, sandboxed `agent.*` plugin gate), **Profile C** ($K=1 \to K>1$ promotion), and two-phase `rewind` <-> `tobifs undo` journal.

### Milestone 3 (M3) — Hardened Fused QuickJS PTC & Net-Cost Efficiency Gate
- Ship per-call `32 MiB` QuickJS isolate wrapper (`setInterruptHandler` + thread watchdog), **FIFO Async RWLock**, split `PtcBatchClock`, and isolated Playwright browser sandbox.
- Pass 20-task paired benchmark ($K=1$ solo, $K=1 \to K>1$ promotion, $K=4$ `Frontier Chief + Flash Workers`, mid-turn `CONTRACT_UPDATE`, and approval-paused PTC) measuring **combined main + background compaction net cost** (targeting `<= 0.77x` single-session compaction baseline and `55%+` swarm cost savings) and `Recall@5 >= 0.85` on a 50-query Chinese-to-English tool-search suite.

### Explicit Quantitative Revisit Triggers
1. **Soft-Fork Decoupling Trigger**: If upstream `minimax-code` refactors `packages/harness` internals such that Tobi's patch surface exceeds **250 LOC** or breaks across two consecutive minor releases, decouple `TobiHarnessAdapter` onto standalone `pi-mono` + Tobi's own lightweight Turn Runner.
2. **Flash-to-Frontier Auto-Promotion Trigger**: If Flash workers exhibit **> 30%** first-pass `tobi-verify` rejection or trigger-escalation rates on multi-module tasks, automatically tighten the router to assign cross-module nodes to frontier workers.

## 8. Summary of Resolved Review Questions (v1 -> v2)

| Review Question | v2.0 Architectural Resolution |
| :--- | :--- |
| **1. `PiBeforeLlmCallHook` Mid-Batch Safety** | Safe from mid-tool preemption (`user-steering-preemption.ts` never interrupts running tools and disables on child sessions), **provided** `collabDeltaProvider` registers **strictly after** all compaction hooks so `appendMessage` never precedes `replaceMessages` (`hooks.ts:145` abort rule). Added `collab_ack` tool to prevent empty-text tool-turn deadlocks. |
| **2. QuickJS Wasm Placement & OCI RPC** | **Host QuickJS (fresh `32 MiB` Wasm isolate per call + bytecode interrupt + thread watchdog)** talking over a persistent muxed UDS/`vsock` stream to **`tobi-agentd`** inside `tobi-sandbox` (`~2–10 ms` for 20 reads vs `~1.0–1.8s` via `docker exec`), scheduled by a **single FIFO Async RWLock**. |
| **3. Chief `0.6 L_max` Compaction Races** | Hooked to `segment-turn.ts` (`endSegmentTurn`) using a **two-watermark CAS swap** (`cutIndex`, `collabLedgerWatermark`) that splices live tail turns + new `.tobi-collab/` deltas atomically, paired with persistent `delivery_id` filtering (`delivered_at === null`) to prevent dropped escalations or duplicate Morning Briefs. |
| **4. External CLI Stale-Binding Policy** | **Hook-Bridged Soft Gate + CoW Checkpointed Respawn**: Uses native `PreToolUse` + `PostToolBatch` HTTP hooks on Claude Code / Codex (`< 15k` tok deltas), and graceful cancel (`<= 5s`) + `pgid` reap + `tobifs` CoW rollback + clean respawn on hookless CLIs (`OpenCode ACP`, `DSH`) or `>= 15k` tok shifts. |
| **5. Bilingual Catalog & Agent Plugins** | Frozen `<= 2,000`-tok catalog (`id \| zh_aliases,en_keywords \| summary`) indexed in-memory (`< 2 ms`) with **overlapping CJK bigrams + ASCII identifiers + ~150 static action synonyms + BM25F weights (`3.5x/2.5x/1.5x/1.0x`)**. Agent-authored plugins quarantined in `agent.*` namespace inside `tobi-sandbox`/Wasm with SHA-256 pinning and `ASK` approval. |
