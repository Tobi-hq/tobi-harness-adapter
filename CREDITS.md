# Credits & Acknowledgments

**tobi-harness-adapter** (`github.com/Tobi-hq/tobi-harness-adapter`) builds on open-source runtimes, protocols, and harness engineering insights from the agentic coding community. We are grateful to the projects and maintainers below.

> **Legal Notices:** Formal Apache License 2.0 terms, upstream soft-fork provenance, and third-party attributions live in [`LICENSE`](LICENSE), [`NOTICE`](NOTICE), [`MODIFICATION_NOTICE`](MODIFICATION_NOTICE), and [`release/dependency-licenses.json`](release/dependency-licenses.json).

---

## Upstream Soft-Fork & Core Engineering Inspirations

- **[MiniMax-AI/minimax-code](https://github.com/MiniMax-AI/minimax-code)** *(MIT)* — Soft-fork base (`v0.8.5`, commit `bafeb38276f881d152fbb17848f81f3b063cdc9a`) and source of the Bunny coordinator patterns (executor-level coordinator guards, verdict gating, silent system-woken turns, user steering queues, and IM origin-channel routing).
- **[pi-mono (`@earendil-works/pi-ai`)](https://github.com/MiniMax-AI/minimax-code)** *(MIT)* — Multi-provider wire transport layer preserved with strict Gemini `thoughtSignature` and DeepSeek `reasoning_content` round-trip fidelity.
- **[`@minimax/mcode-sandbox-runtime`](release/sandbox-runtime.LICENSE)** *(Apache-2.0)* — Vendored sandbox runtime layer preserved verbatim alongside `release/sandbox-runtime.LICENSE`.
- **[quickjs-emscripten](https://github.com/justjake/quickjs-emscripten)** *(MIT)* — Deterministic Wasm QuickJS sandbox powering per-call isolated Programmatic Tool Calling (PTC).

---

## External CLI & Protocol Ecosystems

- **[Model Context Protocol (MCP)](https://modelcontextprotocol.io/)** — Streamable-HTTP (`sse: false`) tool and lifecycle hook transport exposed by `SharedMcpHttpServer`.
- **[Agent Client Protocol (ACP)](https://agentclientprotocol.com/)** — Cooperative permission and streaming event model bridged by `OpenCodeAcpAdapter`.
- **Anthropic Claude Code, OpenAI Codex CLI, OpenCode, and DSH** — External worker runtimes integrated via `src/adapters/`.
- **[Node.js](https://nodejs.org/) & [TypeScript](https://www.typescriptlang.org/)** *(Apache-2.0)* — Native ESM runtime, `node:worker_threads`, `node:test`, and strict typechecking.
