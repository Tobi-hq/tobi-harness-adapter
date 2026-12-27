import type {
  ExternalRespawnReason,
  GlassBoxEvent,
  WorkerLaunchConfig,
  WorkerTurnInput,
  WorkerTurnResult,
} from '../types/index.js';
import {
  BaseExternalAdapter,
  type BaseExternalAdapterOptions,
  buildGlassBoxEvent,
  buildSanitizedEnv,
  createExternalCapabilities,
  extractProgressSummary,
  formatWorkerPrompt,
} from './base-external.js';

export interface DshMcpServerConfig {
  readonly type: 'http';
  readonly url: string;
  readonly http: true;
  readonly sse: false;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface ParsedDshEvent {
  readonly kind: 'tool_start' | 'tool_end' | 'message' | 'file_change' | 'usage' | 'done' | 'error';
  readonly toolName?: string;
  readonly text?: string;
  readonly path?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly costUsd?: number;
  readonly error?: string;
}

export function parseDshJsonLine(line: string): ParsedDshEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  let obj: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    obj = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const rawKind = String(obj['event'] ?? obj['type'] ?? '');
  switch (rawKind) {
    case 'tool_start':
    case 'tool_call_start':
      return { kind: 'tool_start', toolName: String(obj['tool'] ?? obj['name'] ?? 'tool') };
    case 'tool_end':
    case 'tool_call_end':
      return {
        kind: 'tool_end',
        toolName: String(obj['tool'] ?? obj['name'] ?? 'tool'),
        path: typeof obj['path'] === 'string' ? obj['path'] : undefined,
      };
    case 'message':
    case 'assistant':
      return { kind: 'message', text: typeof obj['text'] === 'string' ? obj['text'] : '' };
    case 'file_change':
      return { kind: 'file_change', path: typeof obj['path'] === 'string' ? obj['path'] : undefined };
    case 'usage':
      return {
        kind: 'usage',
        inputTokens: typeof obj['input_tokens'] === 'number' ? obj['input_tokens'] : undefined,
        outputTokens: typeof obj['output_tokens'] === 'number' ? obj['output_tokens'] : undefined,
        costUsd: typeof obj['cost_usd'] === 'number' ? obj['cost_usd'] : undefined,
      };
    case 'done':
      return { kind: 'done', text: typeof obj['text'] === 'string' ? obj['text'] : undefined };
    case 'error':
      return { kind: 'error', error: typeof obj['message'] === 'string' ? obj['message'] : 'dsh error' };
    default:
      return null;
  }
}

export interface DshAdapterOptions extends BaseExternalAdapterOptions {
  readonly bearerToken?: string;
}

/**
 * DeepSeek Harness (`v0.1.x`) external adapter (`basic_external`).
 * - Stdout JSON event wrapper + shared Streamable-HTTP MCP (`sse: false`).
 * - No `--resume` support in `v0.1.1-rc.2` -> clean turn-boundary delta or CoW Checkpointed Respawn.
 * - Hookless (`supportsPreToolUseLock: false`, `supportsEndOfBatchDelta: false`).
 */
export class DSHAdapter extends BaseExternalAdapter {
  readonly id = 'dsh' as const;
  readonly supportsResume = false;
  readonly dshVersionNote = 'v0.1.1-rc.2 (no --resume support)';

  private readonly bearerToken?: string;
  private mcpServerConfig?: DshMcpServerConfig;
  private completedTurns = 0;

  constructor(options: DshAdapterOptions = {}) {
    super(
      createExternalCapabilities({
        supportsEndOfBatchDelta: false,
        supportsPreToolUseLock: false,
        supportsGracefulCancel: true,
        supportsStepGlassboxEvents: true,
      }),
      options,
    );
    this.bearerToken = options.bearerToken;
  }

  getMcpServerConfig(): DshMcpServerConfig | undefined {
    return this.mcpServerConfig;
  }

  override async start(config: WorkerLaunchConfig): Promise<void> {
    await super.start(config);
    this.mcpServerConfig = {
      type: 'http',
      url: config.mcpEndpointUrl,
      http: true,
      sse: false,
      ...(this.bearerToken ? { headers: { Authorization: `Bearer ${this.bearerToken}` } } : {}),
    };
    this.completedTurns = 0;
  }

  /**
   * Builds DSH CLI args — explicitly NEVER emits `--resume` because `v0.1.1-rc.2` lacks it.
   */
  buildCommandArgs(input: WorkerTurnInput): string[] {
    const config = this.requireConfig();
    const prompt = formatWorkerPrompt(input, this.deltaQueue);
    const args = ['run', '--json-events'];
    if (config.model) {
      args.push('--model', config.model);
    }
    if (this.mcpServerConfig) {
      args.push('--mcp-http-url', this.mcpServerConfig.url);
    }
    args.push('--prompt', prompt);
    return args;
  }

  async runTurn(input: WorkerTurnInput): Promise<WorkerTurnResult> {
    const config = this.requireConfig();
    const startedAt = Date.now();
    const sessionId = this.sessionId ?? `dsh-${config.workerId}`;

    // DeepSeek Harness v0.1.1-rc.2 has no --resume; attempting a resume or mid-turn breaking delta triggers respawn.
    const hasBreakingDelta = [
      ...(input.pendingDeltas ?? []),
      ...this.deltaQueue,
    ].some((d) => d.breaking || d.kind === 'REVERSION_CASCADE');

    if (config.resumeSessionId && this.completedTurns === 0) {
      const progressSummary = extractProgressSummary(
        this.recentEvents,
        this.lastFinalText,
        [...this.changedPathsSet],
        500,
      );
      return {
        workerId: config.workerId,
        turnId: input.turnId,
        sessionId,
        status: 'respawn_required',
        finalText: '',
        changedPaths: [...this.changedPathsSet],
        usage: { inputTokens: 0, outputTokens: 0 },
        durationMs: Date.now() - startedAt,
        glassBoxEvents: [],
        respawnReason: 'no_resume_support',
        progressSummary,
      };
    }

    if (hasBreakingDelta && this.completedTurns > 0) {
      const respawnReason: ExternalRespawnReason = [
        ...(input.pendingDeltas ?? []),
        ...this.deltaQueue,
      ].some((d) => d.kind === 'REVERSION_CASCADE')
        ? 'reversion_cascade'
        : 'breaking_contract_shift';
      const progressSummary = extractProgressSummary(
        this.recentEvents,
        this.lastFinalText,
        [...this.changedPathsSet],
        500,
      );
      return {
        workerId: config.workerId,
        turnId: input.turnId,
        sessionId,
        status: 'respawn_required',
        finalText: '',
        changedPaths: [...this.changedPathsSet],
        usage: { inputTokens: 0, outputTokens: 0 },
        durationMs: Date.now() - startedAt,
        glassBoxEvents: [],
        respawnReason,
        progressSummary,
      };
    }

    const args = this.buildCommandArgs(input);
    this.deltaQueue.length = 0;

    const turnEvents: GlassBoxEvent[] = [];
    const turnChangedPaths = new Set<string>();
    let finalText = '';
    let inputTokens = 0;
    let outputTokens = 0;
    let costUsd: number | undefined;
    let streamError: string | undefined;

    const emit = (ev: GlassBoxEvent) => {
      turnEvents.push(ev);
      this.recordEvent(ev, input.onGlassBoxEvent);
    };

    emit(
      buildGlassBoxEvent('turn_start', sessionId, `DSH turn ${input.turnId} started`, {
        workerId: config.workerId,
        turnId: input.turnId,
        metadata: { supportsResume: this.supportsResume, dshVersionNote: this.dshVersionNote },
      }),
    );

    const abortController = new AbortController();
    this.activeAbortController = abortController;
    const onExternalAbort = () => abortController.abort();
    input.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const execResult = await this.runner.run({
        command: this.commandOverride ?? 'dsh',
        args,
        cwd: config.workspacePath,
        env: buildSanitizedEnv(
          config.env,
          'CODEX_HOME',
          false,
          this.bearerToken ? { TOBI_MCP_BEARER_TOKEN: this.bearerToken } : undefined,
        ),
        signal: abortController.signal,
        onSpawn: (pid) => {
          this.currentPid = pid;
        },
        onStdoutLine: (line) => {
          const parsed = parseDshJsonLine(line);
          if (!parsed) return;
          switch (parsed.kind) {
            case 'tool_start':
              emit(
                buildGlassBoxEvent('tool_call_start', sessionId, `DSH tool_start ${parsed.toolName}`, {
                  workerId: config.workerId,
                  turnId: input.turnId,
                  toolName: parsed.toolName,
                }),
              );
              break;
            case 'tool_end':
              if (parsed.path) {
                turnChangedPaths.add(parsed.path);
                this.changedPathsSet.add(parsed.path);
              }
              emit(
                buildGlassBoxEvent('tool_call_end', sessionId, `DSH tool_end ${parsed.toolName}`, {
                  workerId: config.workerId,
                  turnId: input.turnId,
                  toolName: parsed.toolName,
                }),
              );
              break;
            case 'file_change':
              if (parsed.path) {
                turnChangedPaths.add(parsed.path);
                this.changedPathsSet.add(parsed.path);
              }
              break;
            case 'message':
              if (parsed.text) {
                finalText += parsed.text;
              }
              break;
            case 'usage':
              if (parsed.inputTokens !== undefined) inputTokens = parsed.inputTokens;
              if (parsed.outputTokens !== undefined) outputTokens = parsed.outputTokens;
              if (parsed.costUsd !== undefined) costUsd = parsed.costUsd;
              break;
            case 'done':
              if (parsed.text !== undefined) {
                finalText = parsed.text;
              }
              break;
            case 'error':
              streamError = parsed.error;
              emit(
                buildGlassBoxEvent('error', sessionId, parsed.error ?? 'dsh error', {
                  workerId: config.workerId,
                  turnId: input.turnId,
                }),
              );
              break;
          }
        },
      });

      this.currentPid = undefined;
      this.completedTurns += 1;
      this.lastFinalText = finalText;
      const durationMs = Date.now() - startedAt;
      const cancelled = abortController.signal.aborted;
      const failed =
        !cancelled && (streamError !== undefined || (execResult.exitCode !== null && execResult.exitCode !== 0));
      const status = cancelled ? 'cancelled' : failed ? 'failed' : 'completed';

      emit(
        buildGlassBoxEvent('turn_end', sessionId, `DSH turn ${status}`, {
          workerId: config.workerId,
          turnId: input.turnId,
          durationMs,
          tokens: inputTokens + outputTokens,
          costUsd,
        }),
      );

      return {
        workerId: config.workerId,
        turnId: input.turnId,
        sessionId,
        status,
        finalText,
        changedPaths: [...turnChangedPaths],
        usage: {
          inputTokens,
          outputTokens,
          turnDeltaCostUsd: costUsd,
        },
        durationMs,
        glassBoxEvents: turnEvents,
        ...(failed
          ? { error: streamError ?? (execResult.stderrLines.join('\n') || `exitCode=${execResult.exitCode}`) }
          : {}),
      };
    } finally {
      this.activeAbortController = undefined;
      this.currentPid = undefined;
      input.signal?.removeEventListener('abort', onExternalAbort);
    }
  }
}
