import type {
  ExternalRespawnReason,
  GlassBoxEvent,
  SubscriptionAuthDisclosure,
  WorkerLaunchConfig,
  WorkerTurnInput,
  WorkerTurnResult,
} from '../types/index.js';
import {
  BaseExternalAdapter,
  type BaseExternalAdapterOptions,
  buildGlassBoxEvent,
  buildSanitizedEnv,
  computeIncrementalCostUsd,
  createExternalCapabilities,
  enrichAuthDisclosure,
  formatWorkerPrompt,
} from './base-external.js';

export interface ClaudeHookConfig {
  readonly hooks: {
    readonly PreToolUse: readonly {
      readonly matcher: string;
      readonly hooks: readonly {
        readonly type: 'http';
        readonly url: string;
        readonly headers?: Readonly<Record<string, string>>;
      }[];
    }[];
    readonly PostToolBatch: readonly {
      readonly matcher: string;
      readonly hooks: readonly {
        readonly type: 'http';
        readonly url: string;
        readonly headers?: Readonly<Record<string, string>>;
      }[];
    }[];
    readonly PostToolUse: readonly {
      readonly matcher: string;
      readonly hooks: readonly {
        readonly type: 'http';
        readonly url: string;
        readonly headers?: Readonly<Record<string, string>>;
      }[];
    }[];
  };
}

export interface ClaudeToolUseBlock {
  readonly id?: string;
  readonly name: string;
  readonly input?: Record<string, unknown>;
}

export interface ParsedClaudeEvent {
  readonly sessionId?: string;
  readonly assistantText?: string;
  readonly toolUse?: ClaudeToolUseBlock;
  readonly toolUses?: readonly ClaudeToolUseBlock[];
  readonly toolResult?: { readonly toolUseId?: string; readonly isError?: boolean; readonly changedPath?: string };
  readonly isFinalResult?: boolean;
  readonly finalResultText?: string;
  readonly isError?: boolean;
  readonly cumulativeTotalCostUsd?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
}

export function parseClaudeStreamJsonLine(line: string): ParsedClaudeEvent | null {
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

  const type = obj['type'];
  const sessionId = typeof obj['session_id'] === 'string' ? obj['session_id'] : undefined;

  if (type === 'system' && obj['subtype'] === 'init') {
    return { sessionId };
  }

  if (type === 'assistant') {
    const message = obj['message'] as Record<string, unknown> | undefined;
    const content = Array.isArray(message?.['content']) ? (message['content'] as Record<string, unknown>[]) : [];
    let assistantText = '';
    const toolUses: ClaudeToolUseBlock[] = [];

    for (const block of content) {
      if (block['type'] === 'text' && typeof block['text'] === 'string') {
        assistantText += block['text'];
      } else if (block['type'] === 'tool_use' && typeof block['name'] === 'string') {
        toolUses.push({
          id: typeof block['id'] === 'string' ? block['id'] : undefined,
          name: block['name'],
          input:
            block['input'] && typeof block['input'] === 'object'
              ? (block['input'] as Record<string, unknown>)
              : undefined,
        });
      }
    }
    return {
      sessionId,
      assistantText: assistantText || undefined,
      toolUse: toolUses[0],
      toolUses: toolUses.length > 0 ? toolUses : undefined,
    };
  }

  if (type === 'user') {
    const message = obj['message'] as Record<string, unknown> | undefined;
    const content = Array.isArray(message?.['content']) ? (message['content'] as Record<string, unknown>[]) : [];
    for (const block of content) {
      if (block['type'] === 'tool_result') {
        const changedPath =
          typeof block['file_path'] === 'string'
            ? block['file_path']
            : typeof obj['file_path'] === 'string'
              ? obj['file_path']
              : undefined;
        return {
          sessionId,
          toolResult: {
            toolUseId: typeof block['tool_use_id'] === 'string' ? block['tool_use_id'] : undefined,
            isError: Boolean(block['is_error']),
            changedPath,
          },
        };
      }
    }
    return { sessionId };
  }

  if (type === 'result') {
    const usage = obj['usage'] as Record<string, unknown> | undefined;
    const inputTokens = typeof usage?.['input_tokens'] === 'number' ? usage['input_tokens'] : undefined;
    const outputTokens = typeof usage?.['output_tokens'] === 'number' ? usage['output_tokens'] : undefined;
    const cachedInputTokens =
      typeof usage?.['cache_read_input_tokens'] === 'number'
        ? usage['cache_read_input_tokens']
        : undefined;
    const cost = typeof obj['total_cost_usd'] === 'number' ? obj['total_cost_usd'] : undefined;

    return {
      sessionId,
      isFinalResult: true,
      finalResultText: typeof obj['result'] === 'string' ? obj['result'] : undefined,
      isError: Boolean(obj['is_error']),
      cumulativeTotalCostUsd: cost,
      inputTokens,
      outputTokens,
      cachedInputTokens,
    };
  }

  return null;
}

export function buildClaudeHookConfig(
  hookEndpointUrl: string,
  bearerToken?: string,
): ClaudeHookConfig {
  const base = hookEndpointUrl.replace(/\/+$/, '');
  const headers = bearerToken ? { Authorization: `Bearer ${bearerToken}` } : undefined;
  return {
    hooks: {
      PreToolUse: [
        {
          matcher: '*',
          hooks: [{ type: 'http', url: `${base}/pre-tool-use`, ...(headers ? { headers } : {}) }],
        },
      ],
      PostToolBatch: [
        {
          matcher: '*',
          hooks: [{ type: 'http', url: `${base}/post-tool-batch`, ...(headers ? { headers } : {}) }],
        },
      ],
      PostToolUse: [
        {
          matcher: '*',
          hooks: [{ type: 'http', url: `${base}/post-tool-use`, ...(headers ? { headers } : {}) }],
        },
      ],
    },
  };
}

/**
 * Claude Code external CLI adapter (`basic_external`).
 * - Supports native HTTP `PreToolUse` lock (`exitCode: 2` / `deny`) and `PostToolBatch` `additionalContext`.
 * - Parses `--output-format stream-json --verbose`.
 * - Rejects UID 0 inside OCI and disables inner `bwrap`.
 * - Distinguishes BYOK vs `subscription_oauth_pool2` (explicit June 15, 2026 Pool 2 monthly credit disclosure).
 * - Mounts `CLAUDE_CONFIG_DIR` ONLY on explicit opt-in.
 * - Computes per-turn incremental cost by diffing cumulative `total_cost_usd` across `--resume`.
 */
export interface ClaudeCodeAdapterOptions extends BaseExternalAdapterOptions {
  readonly hookConfigPath?: string;
  readonly mcpConfigPath?: string;
}

export class ClaudeCodeAdapter extends BaseExternalAdapter {
  readonly id = 'claude-code' as const;
  private authDisclosure?: SubscriptionAuthDisclosure;
  private lastEnv?: Record<string, string>;
  private hasRemoteSession = false;
  private readonly hookConfigPath?: string;
  private readonly mcpConfigPath?: string;

  constructor(options: ClaudeCodeAdapterOptions = {}) {
    super(
      createExternalCapabilities({
        supportsEndOfBatchDelta: true,
        supportsPreToolUseLock: true,
        supportsGracefulCancel: true,
        supportsStepGlassboxEvents: true,
      }),
      options,
    );
    this.hookConfigPath = options.hookConfigPath;
    this.mcpConfigPath = options.mcpConfigPath;
  }

  getAuthDisclosure(): SubscriptionAuthDisclosure | undefined {
    return this.authDisclosure;
  }

  getPreparedEnv(): Readonly<Record<string, string>> | undefined {
    return this.lastEnv;
  }

  override async start(config: WorkerLaunchConfig): Promise<void> {
    await super.start(config);
    this.authDisclosure = enrichAuthDisclosure(config.authDisclosure, 'CLAUDE_CONFIG_DIR');
    this.lastEnv = this.buildEnv(config);
    this.hasRemoteSession = Boolean(config.resumeSessionId);
  }

  buildEnv(config: WorkerLaunchConfig): Record<string, string> {
    const extra: Record<string, string> = {};
    if (config.disableInnerKernelSandbox) {
      extra['TOBI_DISABLE_INNER_BWRAP'] = '1';
      extra['DISABLE_BWRAP'] = '1';
      extra['CLAUDE_CODE_DISABLE_SANDBOX'] = '1';
      extra['SANDBOX_RUNTIME_DISABLE'] = '1';
    }
    return buildSanitizedEnv(
      config.env,
      'CLAUDE_CONFIG_DIR',
      config.authDisclosure.optInConfigMount,
      extra,
    );
  }

  buildCommandArgs(input: WorkerTurnInput, resumeSessionId?: string): string[] {
    const config = this.requireConfig();
    const prompt = formatWorkerPrompt(input, this.deltaQueue);
    const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose'];

    if (config.model) {
      args.push('--model', config.model);
    }
    if (this.hookConfigPath) {
      args.push('--settings', this.hookConfigPath);
    }
    if (this.mcpConfigPath) {
      args.push('--mcp-config', this.mcpConfigPath);
    }
    if (resumeSessionId) {
      args.push('--resume', resumeSessionId);
    }
    if (config.disableInnerKernelSandbox || config.sandboxContainerId !== undefined) {
      args.push('--dangerously-skip-permissions');
    }
    return args;
  }

  override async checkpointAndRespawn(
    reason: ExternalRespawnReason,
  ): Promise<{ readonly progressSummary: string }> {
    const res = await super.checkpointAndRespawn(reason);
    // Reset remote session flag so post-respawn turn does NOT pass --resume with a synthetic ID.
    this.hasRemoteSession = false;
    return res;
  }

  async runTurn(input: WorkerTurnInput): Promise<WorkerTurnResult> {
    const config = this.requireConfig();
    const startedAt = Date.now();
    const turnEvents: GlassBoxEvent[] = [];
    const turnChangedPaths = new Set<string>();
    const resumeId = this.hasRemoteSession ? this.sessionId : undefined;
    const args = this.buildCommandArgs(input, resumeId);
    const env = this.buildEnv(config);
    this.lastEnv = env;

    // Drain queued deltas into this turn prompt.
    this.deltaQueue.length = 0;

    let sessionId = this.sessionId ?? `claude-${config.workerId}`;
    let finalText = '';
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedInputTokens = 0;
    let observedCumulativeCost: number | undefined;
    let streamError = false;

    const emit = (ev: GlassBoxEvent) => {
      turnEvents.push(ev);
      this.recordEvent(ev, input.onGlassBoxEvent);
    };

    emit(
      buildGlassBoxEvent('turn_start', sessionId, `Claude Code turn ${input.turnId} started`, {
        workerId: config.workerId,
        turnId: input.turnId,
        metadata: {
          authMode: this.authDisclosure?.authMode ?? config.authDisclosure.authMode,
          ...(this.authDisclosure?.poolWarning
            ? { poolWarning: this.authDisclosure.poolWarning }
            : {}),
        },
      }),
    );

    const abortController = new AbortController();
    this.activeAbortController = abortController;
    const onExternalAbort = () => abortController.abort();
    input.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const execResult = await this.runner.run({
        command: this.commandOverride ?? 'claude',
        args,
        cwd: config.workspacePath,
        env,
        signal: abortController.signal,
        onSpawn: (pid) => {
          this.currentPid = pid;
        },
        onStdoutLine: (line) => {
          const parsed = parseClaudeStreamJsonLine(line);
          if (!parsed) return;
          if (parsed.sessionId) {
            sessionId = parsed.sessionId;
            this.sessionId = parsed.sessionId;
            this.hasRemoteSession = true;
          }
          if (parsed.assistantText) {
            finalText += parsed.assistantText;
          }
          const toolUses = parsed.toolUses ?? (parsed.toolUse ? [parsed.toolUse] : []);
          for (const toolUse of toolUses) {
            const pathArg = toolUse.input?.['file_path'] ?? toolUse.input?.['path'];
            if (
              typeof pathArg === 'string' &&
              /(write|edit|patch)/i.test(toolUse.name)
            ) {
              turnChangedPaths.add(pathArg);
              this.changedPathsSet.add(pathArg);
            }
            emit(
              buildGlassBoxEvent('tool_call_start', sessionId, `tool_use ${toolUse.name}`, {
                workerId: config.workerId,
                turnId: input.turnId,
                toolName: toolUse.name,
                metadata: toolUse.input,
              }),
            );
          }
          if (parsed.toolResult) {
            if (parsed.toolResult.changedPath) {
              turnChangedPaths.add(parsed.toolResult.changedPath);
              this.changedPathsSet.add(parsed.toolResult.changedPath);
            }
            emit(
              buildGlassBoxEvent(
                'tool_call_end',
                sessionId,
                `tool_result ${parsed.toolResult.isError ? 'error' : 'ok'}`,
                {
                  workerId: config.workerId,
                  turnId: input.turnId,
                  metadata: { toolUseId: parsed.toolResult.toolUseId, isError: parsed.toolResult.isError },
                },
              ),
            );
          }
          if (parsed.isFinalResult) {
            if (parsed.finalResultText !== undefined) {
              finalText = parsed.finalResultText;
            }
            if (parsed.isError) streamError = true;
            if (parsed.inputTokens !== undefined) inputTokens = parsed.inputTokens;
            if (parsed.outputTokens !== undefined) outputTokens = parsed.outputTokens;
            if (parsed.cachedInputTokens !== undefined) cachedInputTokens = parsed.cachedInputTokens;
            if (parsed.cumulativeTotalCostUsd !== undefined) {
              observedCumulativeCost = parsed.cumulativeTotalCostUsd;
            }
          }
        },
      });

      this.currentPid = undefined;
      const costDiff = computeIncrementalCostUsd(this.lastCumulativeCostUsd, observedCumulativeCost);
      this.lastCumulativeCostUsd = costDiff.cumulative;
      this.lastFinalText = finalText;

      const durationMs = Date.now() - startedAt;
      const cancelled = abortController.signal.aborted;
      const failed = !cancelled && (streamError || (execResult.exitCode !== null && execResult.exitCode !== 0));
      const status = cancelled ? 'cancelled' : failed ? 'failed' : 'completed';

      emit(
        buildGlassBoxEvent('turn_end', sessionId, `Claude Code turn ${status}`, {
          workerId: config.workerId,
          turnId: input.turnId,
          durationMs,
          tokens: inputTokens + outputTokens,
          costUsd: costDiff.delta,
          metadata: {
            cumulativeTotalCostUsd: costDiff.cumulative,
            turnDeltaCostUsd: costDiff.delta,
          },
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
          cachedInputTokens: cachedInputTokens || undefined,
          cumulativeTotalCostUsd: costDiff.cumulative,
          turnDeltaCostUsd: costDiff.delta,
        },
        durationMs,
        glassBoxEvents: turnEvents,
        ...(failed ? { error: execResult.stderrLines.join('\n') || `exitCode=${execResult.exitCode}` } : {}),
      };
    } finally {
      this.activeAbortController = undefined;
      this.currentPid = undefined;
      input.signal?.removeEventListener('abort', onExternalAbort);
    }
  }
}
