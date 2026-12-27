import type {
  GlassBoxEvent,
  WorkerLaunchConfig,
  WorkerTurnInput,
  WorkerTurnResult,
} from '../types/index.js';
import type { PolicyEnforcer } from '../mcp-server/policy-enforcer.js';
import {
  BaseExternalAdapter,
  type BaseExternalAdapterOptions,
  buildGlassBoxEvent,
  buildSanitizedEnv,
  createExternalCapabilities,
  formatWorkerPrompt,
} from './base-external.js';

export interface AcpMcpServerConfig {
  readonly type: 'http';
  readonly name: string;
  readonly url: string;
  readonly http: true;
  readonly sse: false;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface AcpJsonRpcMessage {
  readonly jsonrpc: '2.0';
  readonly id?: string | number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

export interface AcpPermissionDecision {
  readonly allowed: boolean;
  readonly optionId: 'allow_once' | 'reject_once';
  readonly reason: string;
  readonly cooperative: true;
}

export interface AcpTransport {
  sendRequest(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>>;
  sendNotification(method: string, params: Record<string, unknown>): Promise<void>;
  onNotification(handler: (method: string, params: Record<string, unknown>) => void): void;
  onServerRequest(
    handler: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>,
  ): void;
  close(): Promise<void>;
}

export interface OpenCodeAcpAdapterOptions extends BaseExternalAdapterOptions {
  readonly transport?: AcpTransport;
  readonly bearerToken?: string;
  readonly policyEnforcer?: PolicyEnforcer;
  readonly onPermissionRequest?: (params: {
    readonly toolName: string;
    readonly args: Record<string, unknown>;
  }) => Promise<boolean> | boolean;
}

/**
 * Builds the OpenCode ACP MCP server declaration strictly enforcing
 * Streamable-HTTP (`http: true, sse: false`).
 */
export function buildOpenCodeMcpConfig(
  mcpEndpointUrl: string,
  bearerToken?: string,
  name = 'tobi-collab',
): AcpMcpServerConfig {
  return {
    type: 'http',
    name,
    url: mcpEndpointUrl,
    http: true,
    sse: false,
    ...(bearerToken ? { headers: { Authorization: `Bearer ${bearerToken}` } } : {}),
  };
}

/**
 * OpenCode ACP external adapter (`basic_external`).
 * - Speaks JSON-RPC 2.0 ACP: `session/new`, `session/prompt`, `session/update`
 *   (`tool_call`, `usage_update`), cooperative `session/request_permission`, `session/cancel`.
 * - Mounts shared Streamable-HTTP MCP with `{ http: true, sse: false }`.
 * - Hookless (`supportsPreToolUseLock: false`, `supportsEndOfBatchDelta: false`).
 */
export class OpenCodeAcpAdapter extends BaseExternalAdapter {
  readonly id = 'opencode-acp' as const;
  private readonly transport?: AcpTransport;
  private readonly bearerToken?: string;
  private readonly policyEnforcer?: PolicyEnforcer;
  private readonly onPermissionRequest?: OpenCodeAcpAdapterOptions['onPermissionRequest'];
  private mcpServerConfig?: AcpMcpServerConfig;
  private acpSessionId?: string;
  private activeTurnEvents: GlassBoxEvent[] = [];
  private activeTurnChangedPaths = new Set<string>();
  private activeTurnText = '';
  private activeTurnUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    costUsd: undefined as number | undefined,
  };
  private activeOnEvent?: (ev: GlassBoxEvent) => void;
  private activeTurnId?: string;

  constructor(options: OpenCodeAcpAdapterOptions = {}) {
    super(
      createExternalCapabilities({
        supportsEndOfBatchDelta: false,
        supportsPreToolUseLock: false,
        supportsGracefulCancel: true,
        supportsStepGlassboxEvents: true,
      }),
      options,
    );
    this.transport = options.transport;
    this.bearerToken = options.bearerToken;
    this.policyEnforcer = options.policyEnforcer;
    this.onPermissionRequest = options.onPermissionRequest;
  }

  getMcpServerConfig(): AcpMcpServerConfig | undefined {
    return this.mcpServerConfig;
  }

  override async start(config: WorkerLaunchConfig): Promise<void> {
    await super.start(config);
    this.mcpServerConfig = buildOpenCodeMcpConfig(config.mcpEndpointUrl, this.bearerToken);

    if (this.transport) {
      this.transport.onNotification((method, params) => {
        if (method === 'session/update') {
          this.handleSessionUpdate(params);
        }
      });

      this.transport.onServerRequest(async (method, params) => {
        if (method === 'session/request_permission') {
          const decision = await this.handlePermissionRequest(params);
          return {
            outcome: {
              outcome: decision.allowed ? 'selected' : 'cancelled',
              optionId: decision.optionId,
            },
            cooperative: decision.cooperative,
            reason: decision.reason,
          };
        }
        return {};
      });

      const created = await this.transport.sendRequest('session/new', {
        cwd: config.workspacePath,
        model: config.model,
        mcpServers: [this.mcpServerConfig],
      });
      const returnedSessionId =
        typeof created['sessionId'] === 'string' ? created['sessionId'] : undefined;
      if (returnedSessionId) {
        this.acpSessionId = returnedSessionId;
        this.sessionId = returnedSessionId;
      }
    }
  }

  async handlePermissionRequest(
    params: Record<string, unknown>,
  ): Promise<AcpPermissionDecision> {
    const toolCall = params['toolCall'] as Record<string, unknown> | undefined;
    const toolName = String(
      params['toolName'] ?? toolCall?.['title'] ?? toolCall?.['name'] ?? 'unknown',
    );
    const args =
      (params['args'] ?? toolCall?.['rawInput'] ?? {}) as Record<string, unknown>;

    if (this.policyEnforcer) {
      const config = this.requireConfig();
      const evaluated = this.policyEnforcer.evaluateToolUse({
        toolName,
        toolArgs: args,
        sessionId: this.sessionId ?? config.workerId,
        workerId: config.workerId,
        turnId: this.activeTurnId,
        workspaceRoot: config.workspacePath,
      });
      if (evaluated.action === 'ASK') {
        if (this.onPermissionRequest) {
          const allowed = await this.onPermissionRequest({ toolName, args });
          return {
            allowed,
            optionId: allowed ? 'allow_once' : 'reject_once',
            reason: allowed ? `Approved ASK cooperatively: ${evaluated.reason}` : `Denied ASK cooperatively: ${evaluated.reason}`,
            cooperative: true,
          };
        }
        return {
          allowed: false,
          optionId: 'reject_once',
          reason: `Fail-closed deny for ASK without approval handler: ${evaluated.reason}`,
          cooperative: true,
        };
      }
      const allowed = evaluated.action === 'ALLOW';
      return {
        allowed,
        optionId: allowed ? 'allow_once' : 'reject_once',
        reason: evaluated.reason,
        cooperative: true,
      };
    }

    if (this.onPermissionRequest) {
      const allowed = await this.onPermissionRequest({ toolName, args });
      return {
        allowed,
        optionId: allowed ? 'allow_once' : 'reject_once',
        reason: allowed ? 'Approved cooperatively' : 'Denied cooperatively',
        cooperative: true,
      };
    }

    return {
      allowed: false,
      optionId: 'reject_once',
      reason: 'Fail-closed deny: no policy enforcer or approval handler attached',
      cooperative: true,
    };
  }

  handleSessionUpdate(params: Record<string, unknown>): void {
    const update = (params['update'] ?? params) as Record<string, unknown>;
    const updateType = String(update['sessionUpdate'] ?? update['type'] ?? '');
    const sessionId =
      typeof params['sessionId'] === 'string'
        ? params['sessionId']
        : this.sessionId ?? 'opencode-acp';
    const workerId = this.config?.workerId;

    if (updateType === 'tool_call' || updateType === 'tool_call_update') {
      const status = String(update['status'] ?? 'in_progress');
      const title = String(update['title'] ?? update['name'] ?? 'tool');
      const isDone = status === 'completed' || status === 'failed';
      const rawInput = update['rawInput'] as Record<string, unknown> | undefined;
      const pathArg = rawInput?.['path'] ?? rawInput?.['file_path'];
      if (typeof pathArg === 'string' && /(write|edit|patch)/i.test(title)) {
        this.activeTurnChangedPaths.add(pathArg);
        this.changedPathsSet.add(pathArg);
      }

      const ev = buildGlassBoxEvent(
        isDone ? 'tool_call_end' : 'tool_call_start',
        sessionId,
        `ACP ${updateType}: ${title} (${status})`,
        {
          workerId,
          turnId: this.activeTurnId,
          toolName: title,
          metadata: { status, toolCallId: update['toolCallId'] },
        },
      );
      this.activeTurnEvents.push(ev);
      this.recordEvent(ev, this.activeOnEvent);
      return;
    }

    if (updateType === 'usage_update') {
      const used = typeof update['used'] === 'number' ? update['used'] : undefined;
      const inputTokens =
        typeof update['inputTokens'] === 'number' ? update['inputTokens'] : used;
      const outputTokens =
        typeof update['outputTokens'] === 'number' ? update['outputTokens'] : undefined;
      const cached =
        typeof update['cachedInputTokens'] === 'number' ? update['cachedInputTokens'] : undefined;
      const costObj = update['cost'] as Record<string, unknown> | undefined;
      const costAmount =
        typeof costObj?.['amount'] === 'number'
          ? costObj['amount']
          : typeof update['costUsd'] === 'number'
            ? update['costUsd']
            : undefined;

      if (inputTokens !== undefined) this.activeTurnUsage.inputTokens = inputTokens;
      if (outputTokens !== undefined) this.activeTurnUsage.outputTokens = outputTokens;
      if (cached !== undefined) this.activeTurnUsage.cachedInputTokens = cached;
      if (costAmount !== undefined) this.activeTurnUsage.costUsd = costAmount;

      const ev = buildGlassBoxEvent('llm_response', sessionId, 'ACP usage_update', {
        workerId,
        turnId: this.activeTurnId,
        tokens:
          this.activeTurnUsage.inputTokens + this.activeTurnUsage.outputTokens,
        costUsd: costAmount,
        metadata: { ...this.activeTurnUsage },
      });
      this.activeTurnEvents.push(ev);
      this.recordEvent(ev, this.activeOnEvent);
      return;
    }

    if (updateType === 'agent_message_chunk') {
      const content = update['content'] as Record<string, unknown> | undefined;
      const text = typeof content?.['text'] === 'string' ? content['text'] : undefined;
      if (text) {
        this.activeTurnText += text;
      }
    }
  }

  async runTurn(input: WorkerTurnInput): Promise<WorkerTurnResult> {
    const config = this.requireConfig();
    const startedAt = Date.now();
    const sessionId = this.acpSessionId ?? this.sessionId ?? `opencode-acp-${config.workerId}`;

    this.activeTurnEvents = [];
    this.activeTurnChangedPaths = new Set<string>();
    this.activeTurnText = '';
    this.activeTurnUsage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: undefined };
    this.activeOnEvent = input.onGlassBoxEvent;
    this.activeTurnId = input.turnId;

    const prompt = formatWorkerPrompt(input, this.deltaQueue);
    this.deltaQueue.length = 0;

    const startEv = buildGlassBoxEvent('turn_start', sessionId, `ACP turn ${input.turnId} started`, {
      workerId: config.workerId,
      turnId: input.turnId,
      metadata: { mcp: this.mcpServerConfig },
    });
    this.activeTurnEvents.push(startEv);
    this.recordEvent(startEv, input.onGlassBoxEvent);

    const abortController = new AbortController();
    this.activeAbortController = abortController;
    const onAbort = () => {
      abortController.abort();
      void this.cancel('turn_signal_aborted');
    };
    input.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      let status: WorkerTurnResult['status'] = 'completed';
      let errorMsg: string | undefined;

      if (this.transport) {
        const res = await this.transport.sendRequest('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: prompt }],
        });
        const stopReason = typeof res['stopReason'] === 'string' ? res['stopReason'] : 'end_turn';
        if (stopReason === 'cancelled') {
          status = 'cancelled';
        }
        if (typeof res['text'] === 'string' && !this.activeTurnText) {
          this.activeTurnText = res['text'];
        }
      } else {
        const sanitizedEnv = buildSanitizedEnv(
          buildSanitizedEnv(config.env, 'CLAUDE_CONFIG_DIR', config.authDisclosure.optInConfigMount),
          'CODEX_HOME',
          config.authDisclosure.optInConfigMount,
        );
        const execResult = await this.runner.run({
          command: this.commandOverride ?? 'opencode',
          args: ['acp', '--cwd', config.workspacePath],
          cwd: config.workspacePath,
          env: sanitizedEnv,
          signal: abortController.signal,
          stdinData:
            JSON.stringify({
              jsonrpc: '2.0',
              id: input.turnId,
              method: 'session/prompt',
              params: {
                sessionId,
                mcpServers: this.mcpServerConfig ? [this.mcpServerConfig] : [],
                prompt: [{ type: 'text', text: prompt }],
              },
            }) + '\n',
          onSpawn: (pid) => {
            this.currentPid = pid;
          },
          onStdoutLine: (line) => {
            try {
              const msg = JSON.parse(line) as AcpJsonRpcMessage;
              if (msg.method === 'session/update' && msg.params) {
                this.handleSessionUpdate(msg.params);
              }
            } catch {
              // ignore non-JSON stdout lines
            }
          },
        });
        this.currentPid = undefined;
        if (abortController.signal.aborted) {
          status = 'cancelled';
        } else if (execResult.exitCode !== null && execResult.exitCode !== 0) {
          status = 'failed';
          errorMsg = execResult.stderrLines.join('\n') || `exitCode=${execResult.exitCode}`;
        }
      }

      this.lastFinalText = this.activeTurnText;
      const durationMs = Date.now() - startedAt;
      const endEv = buildGlassBoxEvent('turn_end', sessionId, `ACP turn ${status}`, {
        workerId: config.workerId,
        turnId: input.turnId,
        durationMs,
        tokens: this.activeTurnUsage.inputTokens + this.activeTurnUsage.outputTokens,
        costUsd: this.activeTurnUsage.costUsd,
      });
      this.activeTurnEvents.push(endEv);
      this.recordEvent(endEv, input.onGlassBoxEvent);

      return {
        workerId: config.workerId,
        turnId: input.turnId,
        sessionId,
        status,
        finalText: this.activeTurnText,
        changedPaths: [...this.activeTurnChangedPaths],
        usage: {
          inputTokens: this.activeTurnUsage.inputTokens,
          outputTokens: this.activeTurnUsage.outputTokens,
          cachedInputTokens: this.activeTurnUsage.cachedInputTokens || undefined,
          turnDeltaCostUsd: this.activeTurnUsage.costUsd,
        },
        durationMs,
        glassBoxEvents: [...this.activeTurnEvents],
        ...(errorMsg ? { error: errorMsg } : {}),
      };
    } finally {
      this.activeAbortController = undefined;
      input.signal?.removeEventListener('abort', onAbort);
      this.activeOnEvent = undefined;
      this.activeTurnId = undefined;
    }
  }

  override async cancel(reason: string, graceMs = 5_000): Promise<void> {
    try {
      if (this.transport && this.acpSessionId) {
        await this.transport.sendNotification('session/cancel', {
          sessionId: this.acpSessionId,
          reason,
        });
      }
    } finally {
      await super.cancel(reason, graceMs);
    }
  }

  override async dispose(): Promise<void> {
    if (this.transport) {
      await this.transport.close();
    }
    await super.dispose();
  }
}
