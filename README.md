# `tobi-harness-adapter`

Swarm-native `WorkerAdapter` runtime, dual Chief/Worker context assembly, hardened QuickJS Wasm Programmatic Tool Calling (PTC), deterministic bilingual BM25F tool discovery, and non-destructive `MiniMax-AI/minimax-code` soft-fork seams (Component 5 of Tobi 1.0, specification v2.1 — see [docs/DESIGN.md](docs/DESIGN.md)).

## Architecture

- **Seam 1 — Sandbox Compute (`src/compute/`, 0 upstream edits)**: `TobiSandboxCompute` over persistent multiplexed `tobi-agentd` (`agentd/2`) UDS/`vsock` RPC, single-critical-section atomic `writeFileCAS`, `fs.batchRead` 1-RTT batching, `openat2` symlink containment guards, and isolated Playwright browser sandbox controls.
- **Seam 2 — Dual Chief/Worker Context & Compaction CAS (`src/chief/`, `src/worker/`, `src/upstream/`)**:
  - **Profile A (Chief of Staff)**: Executor-level `withCoordinatorToolGuard` allowlist, code-enforced `VerdictGate`, `<= 12 KiB` `<org_ptc_result>` envelope, `0.6 L_max` two-watermark CAS segment compaction, silent system-woken turns, `handed_back` steering queue, fail-closed IM origin-channel routing, and error-frame-preserving worker report slicing (`head 800 + error 400 + tail 800`).
  - **Profile B (Workers)**: Verbatim SHA-256 `buildWorkDispatch`, `WorkerModelRouter` (Flash default + revisit triggers), window-frozen bilingual catalog & 30-day decayed `<available_skills>`, post-compaction `CollabDeltaProvider`, deadlock-free `CollabAckGate`, deterministic escalation triggers, `CompactRestartController`, and sandboxed `agent.*` plugin gate.
  - **Profile C ($K=1$ Solo Bypass)**: `SoloBypassController` promoting to swarm on `>= 3` disjoint module subtrees or `>= 50k` tok with `>= 2` parallelizable slices.
  - **5-Provider Wire Fidelity**: Lossless round-trip validation for Anthropic, MiniMax, OpenAI Responses, DeepSeek (`reasoning_content` tool-turn echo), and Gemini (strict `thoughtSignature`).
- **Seam 3 — Shared Streamable-HTTP MCP/Hooks & External Adapters (`src/mcp-server/`, `src/adapters/`, `src/history/`, 0 upstream edits)**:
  - Single persistent Streamable-HTTP MCP (`sse: false`) & lifecycle hook endpoint with CSPRNG bearer auth, slot-spoof rejection, and `DENY > ASK > ALLOW` policy enforcement.
  - External CLI matrix: `ClaudeCodeAdapter`, `CodexAdapter`, `OpenCodeAcpAdapter`, `DSHAdapter`, plus 5-step `RespawnController` (`graceful_cancel -> pgid_reap -> cow_rollback -> summary_extract -> respawn`).
  - `HistoryProjection` and fsynced `TwoPhaseRewindJournal` coordinating session rewind/fork with `tobifs` CoW rollback.
- **Hardened QuickJS PTC & Tool Search (`src/ptc/`, `src/tool-search/`)**:
  - Fresh per-call `32 MiB` QuickJS Wasm isolate inside a Node Worker thread with `320 KiB` stack, bytecode/CPU watchdogs, outer `Worker.terminate()` timer, strict-FIFO Async RWLock (4-way reads, exclusive write/`shell`/approval barriers), and split `PtcBatchClock`.
  - Window-frozen `<= 2,000`-token catalog with CJK overlapping bigrams + ASCII splitting + 1,196 bidirectional synonym entries + BM25F scoring (`< 2 ms`).

## Quickstart

Requires Node.js `>=22.19 <23 || >=24.2 <27` and npm/pnpm.

```bash
npm install               # Install dependencies (quickjs-emscripten, typescript, @types/node)
npm run bootstrap:upstream # Clone pinned MiniMax-AI/minimax-code@v0.8.5 and apply <= 150 LOC patches
npm run typecheck         # Strict TypeScript check across src and tests
npm run build             # Compile packages/tobi-harness-adapter/src -> dist
npm run build:test        # Compile src + tests -> dist-test
npm test                  # Build and run all 154 tests across 27 suites (cross-platform)
npm run verify:upstream   # Verify upstream pin, LOC budget, and license compliance
```

## Module Map (`packages/tobi-harness-adapter/src/`)

| Module | Purpose |
| :--- | :--- |
| `types/` | Shared error codes, capability, compute, context, collab, verify, and wire contracts |
| `compute/` | `agentd/2` muxed framing/client, `TobiSandboxCompute`, `BatchRpcTransport`, path guard, browser sandbox |
| `history/` | `HistoryProjection`, rewind/fork planners, fsynced `TwoPhaseRewindJournal` |
| `mcp-server/` | `PolicyEnforcer` (`DENY > ASK > ALLOW`) and `SharedMcpHttpServer` |
| `adapters/` | `BaseExternalAdapter`, Claude Code, Codex, OpenCode ACP, DSH, `RespawnController` |
| `chief/` | Profile A model defaults, coordinator guard, verdict gate, compaction CAS, prompt/status assembly |
| `worker/` | Profile B/C dispatch, router, frozen prefix, hot-delta hook, ACK gate, escalation, compact-restart, plugin gate, solo promotion, `TobiHarnessAdapter` |
| `upstream/` | 5-provider multi-turn wire-fidelity validator and static hook-order verifier |
| `ptc/` | `FifoRwLock`, `PtcBatchClock`, `InMemoryArchiveStore`, `isolate-worker`, `PtcRuntime` |
| `tool-search/` | Bilingual synonym table, CJK-bigram tokenizer, `CatalogWindowFreeze`, `BilingualToolSearchIndex` |
| `index.ts` | Unified root barrel (colliding helpers aliased explicitly: `estimateExternalTokens`, `estimateChiefTokens`, `estimateWorkerTokens`, `wrapChiefOrgPtcResult`, `wrapPtcOrgResult`) |

## Upstream Soft-Fork Compliance

- **Upstream pin**: `MiniMax-AI/minimax-code` tag `v0.8.5` (`bafeb38276f881d152fbb17848f81f3b063cdc9a`), 33 `pnpm-workspace.yaml` entries and 5,740 pinned paths preserved intact (0 deletions).
- **Diff budget**: **`<= 150 LOC` total**, actual **`38 LOC`** (+26 / -12 across 6 files):
  - `packages/harness`: **10 LOC** (+8 / -2, budget `<= 100`) — `release/patches/0001-harness-seams.patch`
  - `third_party/pi-mono`: **28 LOC** (+18 / -10, budget `<= 50`) — `release/patches/0002-pi-mono-wire-fidelity.patch`
- **License artifacts**: [`LICENSE`](LICENSE) (Apache-2.0), [`NOTICE`](NOTICE), [`CREDITS.md`](CREDITS.md), [`MODIFICATION_NOTICE`](MODIFICATION_NOTICE), [`release/sandbox-runtime.LICENSE`](release/sandbox-runtime.LICENSE), and [`release/dependency-licenses.json`](release/dependency-licenses.json).
- **Agent Skill**: [`skills/tobi-harness-adapter/SKILL.md`](skills/tobi-harness-adapter/SKILL.md) provides operating instructions for coding agents integrating this runtime.

## Benchmark Gates (`tests/benchmarks/paired-20-task.test.ts`)

| Gate | Target | Type |
| :--- | :--- | :--- |
| 20-Task Paired Suite (Scenarios A–E, 4 each) | 20/20 pass | Measured (runtime) |
| Combined main + `0.6 L_max` compaction net cost (incl. `11.5%` bg API overhead) | `<= 0.77x` uncompacted baseline | Modeled (DESIGN.md params; CAS swap measured) |
| `Frontier Chief + Flash Workers` vs all-frontier ($K=4$) | `<= 0.45x` (`>= 55%` savings) | Modeled (price-weighted token assumptions; runtime exercised) |
| 50-Query ZH->EN `BilingualToolSearchIndex` (170 tools) | `Recall@5 >= 0.85`, catalog `<= 2,000` tok, avg `< 2 ms` | Measured (runtime) |

## License

Licensed under the **Apache License 2.0** ([`LICENSE`](LICENSE), [`NOTICE`](NOTICE)). Upstream soft-fork attributions for MIT-licensed `MiniMax-AI/minimax-code` and `pi-mono` and Apache-2.0-licensed `third_party/sandbox-runtime` are preserved in [`MODIFICATION_NOTICE`](MODIFICATION_NOTICE), [`CREDITS.md`](CREDITS.md), and [`release/sandbox-runtime.LICENSE`](release/sandbox-runtime.LICENSE).
