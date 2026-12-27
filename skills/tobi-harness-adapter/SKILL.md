---
name: tobi-harness-adapter
description: 'Integrate, configure, and operate tobi-harness-adapter (Component 5 of Tobi 1.0): mount sandboxed TobiSandboxCompute over multiplexed agentd/2 IPC, assemble KV-cache-safe Profile A (Chief) and Profile B/C (Worker/Solo) contexts with two-watermark compaction CAS, enforce coordinator tool guards and VerdictGate, run hardened per-call QuickJS Wasm Programmatic Tool Calling (PTC) with FifoRwLock and split PtcBatchClock, index and search bilingual tools via BM25F, bridge external CLI workers (Claude Code, Codex, OpenCode ACP, DSH) through SharedMcpHttpServer and RespawnController, and audit the <= 150 LOC MiniMax-AI/minimax-code soft fork. Use this skill whenever wiring WorkerAdapters, Chief/Worker prompts, PTC isolates, external agent CLIs, or upstream soft-fork patches in Tobi 1.0.'
license: Apache-2.0
metadata:
  version: "2.1"
  repository: "https://github.com/Tobi-hq/tobi-harness-adapter"
---

# tobi-harness-adapter — Agent Operating Guide

Use `@tobi/harness-adapter` (`packages/tobi-harness-adapter`) as the unified swarm-native execution harness connecting Chief of Staff, sandboxed Workers, external CLI agents, QuickJS PTC, and multi-provider wire transports.

## Non-Negotiable Invariants

1. **Preserve KV-cache prefix stability.** Build Worker dispatches via `buildWorkDispatch` (verbatim SHA-256) and deliver mid-turn updates strictly as post-compaction deltas (`CollabDeltaProvider`), never by mutating the frozen prefix or mid-window tool catalog (`CatalogWindowFreeze`).
2. **Never bypass Chief safety guards.** Chief turns MUST run behind both catalog filtering and executor-level `withCoordinatorToolGuard` (`COORDINATOR_TOOL_FORBIDDEN`)—covering both direct tool calls and `run_org_code`—and MUST record `claim_verdict(ev_id)` via `VerdictGate` before declaring completion.
3. **Never weaken wire fidelity.** Keep strict Gemini `thoughtSignature` validation (`skip_thought_signature_validator` stays removed) and DeepSeek `reasoning_content` echoing on every assistant/tool-calling turn.
4. **Never exceed the soft-fork diff budget (`<= 150 LOC`).** Never edit files outside `upstream/minimax-code/packages/harness/` (`<= 100 LOC`) or `upstream/minimax-code/third_party/pi-mono/` (`<= 50 LOC`), never delete upstream files or `pnpm-workspace.yaml` entries, and never run formatters against `upstream/minimax-code/`.
5. **Respect sandbox & slot boundaries.** Never run external adapters as UID 0 with inner kernel sandboxes enabled inside OCI, never leak `CLAUDE_CONFIG_DIR` or `CODEX_HOME` without explicit opt-in, and always reject reserved host slots (`chief`, `host`, `system`) in `SharedMcpHttpServer`.

## Quick Verification Commands

```bash
# Bootstrap pinned upstream MiniMax-AI/minimax-code@v0.8.5 + apply <= 150 LOC patches
npm run bootstrap:upstream

# Strict typecheck across src and tests
npm run typecheck

# Compile library + tests and run full cross-platform test suite (154 tests / 27 suites)
npm test

# Verify upstream pin, workspace preservation, diff LOC budget, and license compliance
npm run verify:upstream
```

## Architecture & Module Map (`packages/tobi-harness-adapter/src/`)

Import from the root barrel (`@tobi/harness-adapter`) or `@tobi/harness-adapter/types`. Note explicit disambiguation aliases exported at root: `estimateExternalTokens`, `estimateChiefTokens`, `estimateWorkerTokens`, `wrapChiefOrgPtcResult`, and `wrapPtcOrgResult`.

### Seam 1 — Sandbox Compute (`src/compute/`)
- **`TobiSandboxCompute` + `AgentdClient`**: Persistent multiplexed `agentd/2` UDS / Windows Named Pipe / `vsock` transport with 2-lane priority scheduling (`CANCEL` on Lane 0), flow-control credits, `fs.batchRead` 1-RTT coalescing, and single-critical-section atomic `writeFileCAS`.
- **`path-guard.ts`**: Linux `openat2` (`RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS`) flags, `lstat` walk symlink defense, `.tobifs/` / `.tobi-collab/` / `.tobi-verify/` metadata exclusion.
- **`browser-sandbox.ts`**: Isolated Playwright/CDP browser controls and credential isolation.

### Seam 2 — Chief / Worker Context, Compaction & Wire Fidelity (`src/chief/`, `src/worker/`, `src/upstream/`)
- **Profile A (Chief — `src/chief/`)**:
  - `withCoordinatorToolGuard`: dual catalog + executor allowlist.
  - `VerdictGate`: requires `claim_verdict(ev_id)` before final completion; respects `user_asked_recheck: true` lock.
  - `CompactionCas`: two-watermark background compaction at `0.6 * L_max` with CAS swap, rewind invalidation, monotonic `delivery_id` idempotency, and `<= 12 KiB` `<org_ptc_result>` envelopes.
  - `model-defaults.ts`: frontier Chief defaults to lower/balanced effort; rejects invalid `"default"` level and validates against model options.
  - `report-slicer.ts`: preserves `head 800 + errorFrames 400 + tail 800` when slicing worker reports over 4,000 tokens.
- **Profile B/C (Worker & Solo — `src/worker/`)**:
  - `TobiHarnessAdapter`: main worker execution coordinator combining `buildWorkDispatch`, `WorkerModelRouter` (Flash default + revisit triggers), `CollabDeltaProvider` (strictly post-compaction), `CollabAckGate`, `CompactRestartController`, and sandboxed `agent.*` `PluginGate`.
  - `SoloBypassController`: runs $K=1$ solo tasks with zero swarm overhead; promotes to swarm on `>= 3` disjoint module subtrees or `>= 50k` tokens with `>= 2` parallelizable slices.
- **Wire Fidelity (`src/upstream/wire-fidelity.ts`)**:
  - Validates 5-provider multi-turn round-trip fidelity (Anthropic, MiniMax, OpenAI Responses, DeepSeek, Gemini) and statically verifies hook ordering in patched `executor.ts`.

### Seam 3 — Shared MCP/Hooks, External Adapters & Rewind (`src/mcp-server/`, `src/adapters/`, `src/history/`)
- **`SharedMcpHttpServer` & `PolicyEnforcer`**: Single persistent Streamable-HTTP (`sse: false`) MCP + hook server with CSPRNG bearer tokens, token rotation, slot-spoof rejection, and `DENY > ASK > ALLOW` policy evaluation.
- **External Adapters (`src/adapters/`)**: `ClaudeCodeAdapter`, `CodexAdapter`, `OpenCodeAcpAdapter`, `DSHAdapter`, and 5-step `RespawnController` (`graceful_cancel -> pgid_reap -> cow_rollback -> summary_extract -> respawn`).
- **History & Rewind (`src/history/`)**: `HistoryProjection` and fsynced `TwoPhaseRewindJournal` coordinating session rewind/fork with `tobifs` CoW rollbacks.

### Hardened QuickJS PTC & Bilingual Tool Search (`src/ptc/`, `src/tool-search/`)
- **`PtcRuntime`**: Fresh per-call `32 MiB` QuickJS Wasm isolate inside a Node Worker thread (`320 KiB` stack, interrupt watchdog, outer `Worker.terminate()` timer), strict-FIFO `FifoRwLock` (4-way concurrent reads, exclusive writes/shell/approval barriers), and split `PtcBatchClock` (pauses active CPU budget during human approval waits).
- **`BilingualToolSearchIndex`**: Window-frozen `<= 2,000`-token catalog with CJK overlapping bigrams, ASCII splitting, 1,196 bidirectional ZH↔EN synonym entries, and sub-2ms BM25F ranking.

## Updating Upstream Patches Safely

1. Run `npm run bootstrap:upstream` to ensure `upstream/minimax-code` is at exact tag `v0.8.5` (`bafeb38276f881d152fbb17848f81f3b063cdc9a`).
2. Keep edits strictly scoped to `packages/harness/` (`0001-harness-seams.patch`, `<= 100 LOC`) or `third_party/pi-mono/` (`0002-pi-mono-wire-fidelity.patch`, `<= 50 LOC`).
3. Re-export patches with `git -C upstream/minimax-code diff v0.8.5 -- packages/harness > release/patches/0001-harness-seams.patch` (and similarly for `third_party/pi-mono`), update `MODIFICATION_NOTICE`, and run `npm run verify:upstream`.
