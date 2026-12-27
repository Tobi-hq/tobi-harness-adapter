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
  createExternalCapabilities,
  enrichAuthDisclosure,
  estimateTokens,
  formatWorkerPrompt,
  truncateToTokenBudget,
} from './base-external.js';

export const CODEX_MAX_ADDITIONAL_CONTEXT_TOKENS = 2_500;
export const CODEX_BYPASS_FLAG = '--dangerously-bypass-approvals-and-sandbox';
export const CODEX_BYPASS_ISSUE_REF = '#15696';
export const CODEX_MANAGED_HOOKS_PATH = '/etc/codex/hooks.json';

export interface ManagedCodexHooksJson {
  readonly schemaVersion: 1;
  readonly failOpenCaveat: true;
  readonly verificationGateRequired: true;
  readonly maxAdditionalContextTokens: typeof CODEX_MAX_ADDITIONAL_CONTEXT_TOKENS;
  readonly hooks: {
    readonly PreToolUse: readonly {
      readonly type: 'http';
      readonly url: string;
      readonly failOpenCaveat: true;
      readonly headers?: Readonly<Record<string, string>>;
    }[];
    readonly PostToolUse: readonly {
      readonly type: 'http';
      readonly url: string;
      readonly maxAdditionalContextTokens: typeof CODEX_MAX_ADDITIONAL_CONTEXT_TOKENS;
      readonly headers?: Readonly<Record<string, string>>;
    }[];
    readonly PreModelRequest: readonly {
      readonly type: 'http';
      readonly url: string;
      readonly phase: 'pre';
      readonly headers?: Readonly<Record<string, string>>;
    }[];
    readonly PostModelRequest: readonly {
      readonly type: 'http';
      readonly url: string;
      readonly phase: 'post';
      readonly headers?: Readonly<Record<string, string>>;
    }[];
  };
}

/**
 * Generates managed `/etc/codex/hooks.json` with explicit `failOpenCaveat: true` metadata
 * and `<= 2,500`-token `PostToolUse` `additionalContext` cap.
 */
export function generateManagedCodexHooksJson(
  hookEndpointUrl: string,
  bearerToken?: string,
): ManagedCodexHooksJson {
  const base = hookEndpointUrl.replace(/\/+$/, '');
  const headers = bearerToken ? { Authorization: `Bearer ${bearerToken}` } : undefined;
  return {
    schemaVersion: 1,
    failOpenCaveat: true,
    verificationGateRequired: true,
    maxAdditionalContextTokens: CODEX_MAX_ADDITIONAL_CONTEXT_TOKENS,
    hooks: {
      PreToolUse: [
        {
          type: 'http',
          url: `${base}/pre-tool-use`,
          failOpenCaveat: true,
          ...(headers ? { headers } : {}),
        },
      ],
      PostToolUse: [
        {
          type: 'http',
          url: `${base}/post-tool-use`,
          maxAdditionalContextTokens: CODEX_MAX_ADDITIONAL_CONTEXT_TOKENS,
          ...(headers ? { headers } : {}),
        },
      ],
      PreModelRequest: [
        {
          type: 'http',
          url: `${base}/model-request`,
          phase: 'pre',
          ...(headers ? { headers } : {}),
        },
      ],
      PostModelRequest: [
        {
          type: 'http',
          url: `${base}/model-request`,
          phase: 'post',
          ...(headers ? { headers } : {}),
        },
      ],
    },
  };
}

export function capCodexAdditionalContext(text: string): {
  readonly text: string;
  readonly truncated: boolean;
  readonly tokens: number;
  readonly originalTokens: number;
} {
  const capped = truncateToTokenBudget(text, CODEX_MAX_ADDITIONAL_CONTEXT_TOKENS);
  return {
    text: capped.text,
    truncated: capped.truncated,
    tokens: capped.tokens,
    originalTokens: capped.originalTokens,
  };
}

export interface ParsedCodexEvent {
  readonly threadId?: string;
  readonly itemKind?: string;
  readonly itemPhase?: 'started' | 'completed';
  readonly toolName?: string;
  readonly messageText?: string;
  readonly changedPaths?: readonly string[];
  readonly modelRequestPhase?: 'pre' | 'post';
  readonly model?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly reasoningTokens?: number;
  readonly isTurnCompleted?: boolean;
  readonly error?: string;
}

export function parseCodexJsonLine(line: string): ParsedCodexEvent | null {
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

  const type = String(obj['type'] ?? '');

  if (type === 'thread.started') {
    return { threadId: typeof obj['thread_id'] === 'string' ? obj['thread_id'] : undefined };
  }

  if (type === 'item.started' || type === 'item.completed') {
    const item = obj['item'] as Record<string, unknown> | undefined;
    const itemKind = typeof item?.['type'] === 'string' ? item['type'] : undefined;
    const changedPaths: string[] = [];
    if (itemKind === 'file_change' && Array.isArray(item?.['changes'])) {
      for (const ch of item['changes'] as Record<string, unknown>[]) {
        if (typeof ch['path'] === 'string') {
          changedPaths.push(ch['path']);
        }
      }
    }
    return {
      itemKind,
      itemPhase: type === 'item.started' ? 'started' : 'completed',
      toolName:
        typeof item?.['command'] === 'string'
          ? 'command_execution'
          : typeof item?.['tool'] === 'string'
            ? item['tool']
            : itemKind,
      messageText:
        itemKind === 'agent_message' && typeof item?.['text'] === 'string'
          ? item['text']
          : undefined,
      changedPaths: changedPaths.length > 0 ? changedPaths : undefined,
    };
  }

  if (type === 'model.request' || type === 'PreModelRequest') {
    return {
      modelRequestPhase: 'pre',
      model: typeof obj['model'] === 'string' ? obj['model'] : undefined,
    };
  }

  if (type === 'model.response' || type === 'PostModelRequest') {
    const usage = obj['usage'] as Record<string, unknown> | undefined;
    return {
      modelRequestPhase: 'post',
      model: typeof obj['model'] === 'string' ? obj['model'] : undefined,
      inputTokens: typeof usage?.['input_tokens'] === 'number' ? usage['input_tokens'] : undefined,
      outputTokens: typeof usage?.['output_tokens'] === 'number' ? usage['output_tokens'] : undefined,
    };
  }

  if (type === 'turn.completed') {
    const usage = obj['usage'] as Record<string, unknown> | undefined;
    return {
      isTurnCompleted: true,
      inputTokens: typeof usage?.['input_tokens'] === 'number' ? usage['input_tokens'] : undefined,
      outputTokens: typeof usage?.['output_tokens'] === 'number' ? usage['output_tokens'] : undefined,
      cachedInputTokens:
        typeof usage?.['cached_input_tokens'] === 'number'
          ? usage['cached_input_tokens']
          : undefined,
      reasoningTokens:
        typeof usage?.['reasoning_output_tokens'] === 'number'
          ? usage['reasoning_output_tokens']
          : undefined,
    };
  }

  if (type === 'error' || type === 'turn.failed') {
    const msg =
      typeof obj['message'] === 'string'
        ? obj['message']
        : typeof (obj['error'] as Record<string, unknown> | undefined)?.['message'] === 'string'
          ? String((obj['error'] as Record<string, unknown>)['message'])
          : 'codex error';
    return { error: msg };
  }

  return null;
}

/**
 * OpenAI Codex CLI external adapter (`basic_external`).
 * - `PreToolUse` carries explicit `failOpenCaveat: true` metadata -> backed by `tobi-verify` gate.
 * - `PostToolUse` / async `additionalContext` capped strictly at `<= 2,500` tokens.
 * - Emits `PreModelRequest` / `PostModelRequest` telemetry.
 * - Parses `codex exec --json`.
 * - Passes `--dangerously-bypass-approvals-and-sandbox` (`#15696`) inside OCI.
 * - Mounts `CODEX_HOME` ONLY on explicit opt-in.
 */
export class CodexAdapter extends BaseExternalAdapter {
  readonly id = 'codex' as const;
  readonly failOpenCaveat = true;
  readonly verificationGateRequired = true;
  readonly maxAdditionalContextTokens = CODEX_MAX_ADDITIONAL_CONTEXT_TOKENS;
  readonly bypassIssueRef = CODEX_BYPASS_ISSUE_REF;

  private authDisclosure?: SubscriptionAuthDisclosure;
  private lastEnv?: Record<string, string>;
  private hasRemoteSession = false;

  constructor(options: BaseExternalAdapterOptions = {}) {
    super(
      createExternalCapabilities({
        supportsEndOfBatchDelta: true,
        supportsPreToolUseLock: true,
        supportsGracefulCancel: true,
        supportsStepGlassboxEvents: true,
      }),
      options,
    );
  }

  getAuthDisclosure(): SubscriptionAuthDisclosure | undefined {
    return this.authDisclosure;
  }

  getPreparedEnv(): Readonly<Record<string, string>> | undefined {
    return this.lastEnv;
  }

  override async start(config: WorkerLaunchConfig): Promise<void> {
    await super.start(config);
    this.authDisclosure = enrichAuthDisclosure(config.authDisclosure, 'CODEX_HOME');
    this.lastEnv = this.buildEnv(config);
    this.hasRemoteSession = Boolean(config.resumeSessionId);
  }

  override async checkpointAndRespawn(
    reason: ExternalRespawnReason,
  ): Promise<{ readonly progressSummary: string }> {
    const res = await super.checkpointAndRespawn(reason);
    this.hasRemoteSession = false;
    return res;
  }

  buildEnv(config: WorkerLaunchConfig): Record<string, string> {
    return buildSanitizedEnv(
      config.env,
      'CODEX_HOME',
      config.authDisclosure.optInConfigMount,
    );
  }

  buildCommandArgs(input: WorkerTurnInput, resumeSessionId?: string): string[] {
    const config = this.requireConfig();
    const prompt = formatWorkerPrompt(input, this.deltaQueue, {
      maxDeltaContextTokens: CODEX_MAX_ADDITIONAL_CONTEXT_TOKENS,
    });
    const args = resumeSessionId ? ['exec', 'resume', resumeSessionId, '--json'] : ['exec', '--json'];

    if (config.disableInnerKernelSandbox || config.sandboxContainerId !== undefined) {
      args.push(CODEX_BYPASS_FLAG);
    }
    if (config.model) {
      args.push('--model', config.model);
    }
    args.push(prompt);
    return args;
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
    this.deltaQueue.length = 0;

    let sessionId = this.sessionId ?? `codex-${config.workerId}`;
    let finalText = '';
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedInputTokens = 0;
    let reasoningTokens = 0;
    let streamError: string | undefined;

    const emit = (ev: GlassBoxEvent) => {
      turnEvents.push(ev);
      this.recordEvent(ev, input.onGlassBoxEvent);
    };

    emit(
      buildGlassBoxEvent('turn_start', sessionId, `Codex turn ${input.turnId} started`, {
        workerId: config.workerId,
        turnId: input.turnId,
        metadata: {
          failOpenCaveat: this.failOpenCaveat,
          verificationGateRequired: this.verificationGateRequired,
          maxAdditionalContextTokens: this.maxAdditionalContextTokens,
        },
      }),
    );

    const abortController = new AbortController();
    this.activeAbortController = abortController;
    const onExternalAbort = () => abortController.abort();
    input.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const execResult = await this.runner.run({
        command: this.commandOverride ?? 'codex',
        args,
        cwd: config.workspacePath,
        env,
        signal: abortController.signal,
        onSpawn: (pid) => {
          this.currentPid = pid;
        },
        onStdoutLine: (line) => {
          const parsed = parseCodexJsonLine(line);
          if (!parsed) return;
          if (parsed.threadId) {
            sessionId = parsed.threadId;
            this.sessionId = parsed.threadId;
            this.hasRemoteSession = true;
          }
          if (parsed.changedPaths) {
            for (const p of parsed.changedPaths) {
              turnChangedPaths.add(p);
              this.changedPathsSet.add(p);
            }
          }
          if (parsed.messageText) {
            finalText += (finalText ? '\n' : '') + parsed.messageText;
          }
          if (parsed.itemPhase && parsed.itemKind) {
            emit(
              buildGlassBoxEvent(
                parsed.itemPhase === 'started' ? 'tool_call_start' : 'tool_call_end',
                sessionId,
                `${parsed.itemKind} ${parsed.itemPhase}`,
                {
                  workerId: config.workerId,
                  turnId: input.turnId,
                  toolName: parsed.toolName,
                },
              ),
            );
          }
          if (parsed.modelRequestPhase) {
            if (parsed.inputTokens !== undefined) inputTokens += parsed.inputTokens;
            if (parsed.outputTokens !== undefined) outputTokens += parsed.outputTokens;
            emit(
              buildGlassBoxEvent(
                parsed.modelRequestPhase === 'pre' ? 'llm_request' : 'llm_response',
                sessionId,
                parsed.modelRequestPhase === 'pre' ? 'PreModelRequest' : 'PostModelRequest',
                {
                  workerId: config.workerId,
                  turnId: input.turnId,
                  metadata: {
                    phase: parsed.modelRequestPhase,
                    model: parsed.model ?? config.model,
                    failOpenCaveat: this.failOpenCaveat,
                  },
                },
              ),
            );
          }
          if (parsed.isTurnCompleted) {
            if (parsed.inputTokens !== undefined) inputTokens = parsed.inputTokens;
            if (parsed.outputTokens !== undefined) outputTokens = parsed.outputTokens;
            if (parsed.cachedInputTokens !== undefined) cachedInputTokens = parsed.cachedInputTokens;
            if (parsed.reasoningTokens !== undefined) reasoningTokens = parsed.reasoningTokens;
          }
          if (parsed.error) {
            streamError = parsed.error;
            emit(
              buildGlassBoxEvent('error', sessionId, parsed.error, {
                workerId: config.workerId,
                turnId: input.turnId,
              }),
            );
          }
        },
      });

      this.currentPid = undefined;
      this.lastFinalText = finalText;
      const durationMs = Date.now() - startedAt;
      const cancelled = abortController.signal.aborted;
      const failed =
        !cancelled && (streamError !== undefined || (execResult.exitCode !== null && execResult.exitCode !== 0));
      const status = cancelled ? 'cancelled' : failed ? 'failed' : 'completed';

      emit(
        buildGlassBoxEvent('turn_end', sessionId, `Codex turn ${status}`, {
          workerId: config.workerId,
          turnId: input.turnId,
          durationMs,
          tokens: inputTokens + outputTokens || estimateTokens(finalText),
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
          reasoningTokens: reasoningTokens || undefined,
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
