import { randomUUID } from 'node:crypto';
import type {
  CollabDelta,
  GlassBoxEvent,
  HistoryMessage,
  SkillEntry,
  TobiWorkerRuntime,
  ToolSchemaEntry,
  WorkerCapabilities,
  WorkerHealthStatus,
  WorkerLaunchConfig,
  WorkerTurnInput,
  WorkerTurnResult,
} from '../types/index.js';
import { TobiAdapterError } from '../types/index.js';
import { verifyUpstreamCollabDeltaHookOrderFromFile } from '../upstream/wire-fidelity.js';
import { CollabAckGate } from './ack-gate.js';
import { CompactRestartController, HotCacheContinuationHandler } from './compact-restart.js';
import { EscalationTriggerMonitor } from './escalation-triggers.js';
import { FrozenPrefixManager } from './frozen-prefix.js';
import {
  CollabDeltaProvider,
  assertCollabDeltaHookOrder,
  type PiBeforeLlmCallHookOutput,
  type RegisteredBeforeLlmHook,
} from './hot-delta-hook.js';
import { WorkerModelRouter } from './model-router.js';
import { SoloBypassController, extractModuleSubtrees } from './solo-promotion.js';
import { buildWorkDispatch, verifyVerbatimPreserved } from './work-dispatch.js';

export const TOBI_HARNESS_CAPABILITIES: WorkerCapabilities = Object.freeze({
  tier: 'native_seams',
  supportsEndOfBatchDelta: true,
  supportsPreToolUseLock: true,
  supportsGracefulCancel: true,
  supportsCompactRestart: true,
  supportsInlineSandboxCompute: true,
  supportsStepGlassboxEvents: true,
  supportsPtc: true,
  authMode: 'byok_api',
});

export interface AdapterTurnExecutionContext {
  readonly config: WorkerLaunchConfig;
  readonly sessionId: string;
  readonly input: WorkerTurnInput;
  readonly dispatchedUserMessage: string;
  readonly frozenPrefixHash: string;
  readonly isMultiModule: boolean;
  /** Hot delta message drained at turn start (if `deferDeltaDrain` is false). */
  readonly injectedDeltaMessage?: PiBeforeLlmCallHookOutput['appendMessage'];
  readonly ackGate: CollabAckGate;
  readonly deltaProvider: CollabDeltaProvider;
  readonly escalationMonitor: EscalationTriggerMonitor;
  readonly compactRestart: CompactRestartController;
  readonly continuation: HotCacheContinuationHandler;
  readonly emitGlassBox: (event: Omit<GlassBoxEvent, 'id' | 'sessionId' | 'timestampMs'>) => void;
}

export interface AdapterTurnExecutionOutput {
  readonly finalText: string;
  readonly changedPaths: readonly string[];
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly reasoningTokens?: number;
  readonly costUsd?: number;
  readonly stopReason?: string;
  readonly contextTokens?: number;
  readonly remainingTurns?: number;
}

export type AdapterTurnExecutor = (
  ctx: AdapterTurnExecutionContext,
) => Promise<AdapterTurnExecutionOutput>;

export interface TobiHarnessAdapterOptions {
  readonly router?: WorkerModelRouter;
  readonly prefixManager?: FrozenPrefixManager;
  readonly ackGate?: CollabAckGate;
  readonly deltaProvider?: CollabDeltaProvider;
  readonly escalationMonitor?: EscalationTriggerMonitor;
  readonly compactRestart?: CompactRestartController;
  readonly continuation?: HotCacheContinuationHandler;
  readonly soloController?: SoloBypassController;
  readonly tools?: readonly ToolSchemaEntry[];
  readonly skills?: readonly SkillEntry[];
  readonly contextWindow?: number;
  /** Caller-supplied hook pipeline validated during `start()`. */
  readonly hookPipeline?: readonly RegisteredBeforeLlmHook[];
  /** Path to patched upstream `executor.ts` for static hook-order verification in `start()`. */
  readonly upstreamExecutorPath?: string;
  /** Explicit multi-module flag used for Flash-to-Frontier router tightening. */
  readonly isMultiModule?: boolean;
  /** Initial scoped paths (used to infer `isMultiModule` when `isMultiModule` is omitted). */
  readonly scopedPaths?: readonly string[];
  /** Estimated max turns for `COMPACT_RESTART` remaining-turn accounting. */
  readonly maxTurns?: number;
  /** Initial context token estimate before first turn completes. */
  readonly initialContextTokens?: number;
  /** If true, leaves queued deltas inside `deltaProvider` for `turnExecutor` to drain post-batch. */
  readonly deferDeltaDrain?: boolean;
  readonly turnExecutor?: AdapterTurnExecutor;
  readonly now?: () => number;
}

/**
 * Native Full-Power `TobiHarnessAdapter` (`tier: 'native_seams'`).
 *
 * Ties together Profile B worker context assembly (verbatim dispatch, model
 * router, frozen prefix, post-compaction hot-delta hook, deadlock-free ACK gate,
 * deterministic escalation triggers, COMPACT_RESTART + hot-cache continuation)
 * and Profile C solo promotion.
 */
export class TobiHarnessAdapter implements TobiWorkerRuntime {
  readonly id = 'tobi-harness' as const;
  readonly capabilities: WorkerCapabilities = TOBI_HARNESS_CAPABILITIES;

  readonly router: WorkerModelRouter;
  readonly prefixManager: FrozenPrefixManager;
  readonly ackGate: CollabAckGate;
  readonly deltaProvider: CollabDeltaProvider;
  readonly escalationMonitor: EscalationTriggerMonitor;
  readonly compactRestart: CompactRestartController;
  readonly continuation: HotCacheContinuationHandler;
  readonly soloController: SoloBypassController;

  private readonly tools: readonly ToolSchemaEntry[];
  private readonly skills: readonly SkillEntry[];
  private readonly contextWindow: number;
  private readonly hookPipeline?: readonly RegisteredBeforeLlmHook[];
  private readonly upstreamExecutorPath?: string;
  private readonly explicitIsMultiModule?: boolean;
  private readonly scopedPaths: readonly string[];
  private readonly maxTurns: number;
  private readonly deferDeltaDrain: boolean;
  private readonly turnExecutor?: AdapterTurnExecutor;
  private readonly now: () => number;

  private config: WorkerLaunchConfig | undefined;
  private sessionId = '';
  private alive = false;
  private lastHeartbeatMs = 0;
  private cumulativeCostUsd = 0;
  private toolTurnCount = 0;
  private currentContextTokens: number;
  private remainingTurns: number;
  private readonly history: HistoryMessage[] = [];
  private readonly activeAbortControllers = new Set<AbortController>();

  constructor(options: TobiHarnessAdapterOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.router = options.router ?? new WorkerModelRouter({ now: this.now });
    this.prefixManager = options.prefixManager ?? new FrozenPrefixManager(this.now);
    this.ackGate = options.ackGate ?? new CollabAckGate();
    this.deltaProvider = options.deltaProvider ?? new CollabDeltaProvider();
    this.escalationMonitor = options.escalationMonitor ?? new EscalationTriggerMonitor();
    this.compactRestart = options.compactRestart ?? new CompactRestartController();
    this.continuation = options.continuation ?? new HotCacheContinuationHandler();
    this.soloController = options.soloController ?? new SoloBypassController();
    this.tools = options.tools ?? [];
    this.skills = options.skills ?? [];
    this.contextWindow = options.contextWindow ?? 200_000;
    this.hookPipeline = options.hookPipeline;
    this.upstreamExecutorPath = options.upstreamExecutorPath;
    this.explicitIsMultiModule = options.isMultiModule;
    this.scopedPaths = options.scopedPaths ?? [];
    this.maxTurns = options.maxTurns ?? 20;
    this.currentContextTokens = options.initialContextTokens ?? 0;
    this.remainingTurns = this.maxTurns;
    this.deferDeltaDrain = options.deferDeltaDrain ?? false;
    this.turnExecutor = options.turnExecutor;
  }

  private resolveIsMultiModule(): boolean {
    if (this.explicitIsMultiModule !== undefined) {
      return this.explicitIsMultiModule;
    }
    return extractModuleSubtrees(this.scopedPaths).length >= 2;
  }

  async start(config: WorkerLaunchConfig): Promise<void> {
    this.config = config;
    this.sessionId = config.resumeSessionId ?? `tobi-sess-${randomUUID()}`;
    this.alive = true;
    this.lastHeartbeatMs = this.now();

    // Verify real caller-supplied hook pipeline ordering when provided.
    if (this.hookPipeline) {
      assertCollabDeltaHookOrder(this.hookPipeline);
    }

    // Verify real patched upstream executor.ts hook order when configured.
    if (this.upstreamExecutorPath) {
      const check = verifyUpstreamCollabDeltaHookOrderFromFile(this.upstreamExecutorPath);
      if (!check.valid) {
        throw new TobiAdapterError(
          'HOOK_ORDER_VIOLATION',
          `Upstream executor hook order verification failed: ${check.violations.join('; ')}`,
          { details: { executorPath: this.upstreamExecutorPath, violations: check.violations } },
        );
      }
    }

    // Freeze the window prefix for this session and initialize history fence baseline.
    this.prefixManager.freeze({
      windowId: this.sessionId,
      contextWindow: this.contextWindow,
      tools: this.tools,
      skills: this.skills,
      nowMs: this.lastHeartbeatMs,
    });
    this.compactRestart.bindInitialHistory([...this.history]);
  }

  /** Updates tracked context token / remaining turn telemetry for COMPACT_RESTART checks. */
  updateContextMetrics(contextTokens: number, remainingTurns?: number): void {
    this.currentContextTokens = Math.max(0, contextTokens);
    if (remainingTurns !== undefined) {
      this.remainingTurns = Math.max(0, remainingTurns);
    }
  }

  async runTurn(input: WorkerTurnInput): Promise<WorkerTurnResult> {
    if (!this.config || !this.alive) {
      throw new TobiAdapterError('INTERNAL_ERROR', 'TobiHarnessAdapter must be started before runTurn');
    }

    const startMs = this.now();
    this.lastHeartbeatMs = startMs;
    const glassBoxEvents: GlassBoxEvent[] = [];

    const emitGlassBox = (partial: Omit<GlassBoxEvent, 'id' | 'sessionId' | 'timestampMs'>): void => {
      const event: GlassBoxEvent = {
        ...partial,
        id: `gb-${randomUUID()}`,
        sessionId: this.sessionId,
        workerId: partial.workerId ?? this.config?.workerId,
        turnId: partial.turnId ?? input.turnId,
        timestampMs: this.now(),
      };
      glassBoxEvents.push(event);
      input.onGlassBoxEvent?.(event);
    };

    emitGlassBox({
      kind: 'turn_start',
      summary: `Turn ${input.turnId} started`,
    });

    if (input.pendingDeltas && input.pendingDeltas.length > 0) {
      await this.injectDeltas(input.pendingDeltas);
    }

    const isMultiModule = this.resolveIsMultiModule();
    const routeDecision = this.router.route({
      taskId: this.config.workId,
      isMultiModule,
      verificationFailures: this.router.getVerificationFailures(this.config.workId),
    });

    const dispatch = buildWorkDispatch({
      workId: this.config.workId,
      workerId: this.config.workerId,
      userVerbatimPrompt: input.userVerbatimPrompt,
      decompositionGoal: input.decompositionGoal,
      acceptanceCriteria: input.acceptanceCriteria,
      scopedPaths: this.scopedPaths,
      contractIds: [],
      modelTier: routeDecision.tier,
      ...(this.config.originChannel ? { originChannel: this.config.originChannel } : {}),
    });

    if (!verifyVerbatimPreserved(dispatch.userMessage, input.userVerbatimPrompt)) {
      throw new TobiAdapterError('INTERNAL_ERROR', 'Verbatim user prompt integrity check failed');
    }

    const frozen = this.prefixManager.get(this.sessionId);
    const frozenPrefixHash = frozen?.hash ?? '';

    this.toolTurnCount += 1;
    this.remainingTurns = Math.max(0, this.remainingTurns - 1);
    this.history.push({
      id: `msg-user-${input.turnId}`,
      role: 'user',
      content: dispatch.userMessage,
      turnId: input.turnId,
      timestampMs: startMs,
    });
    this.compactRestart.bindInitialHistory([...this.history]);
    const turnAbortController = new AbortController();
    this.activeAbortControllers.add(turnAbortController);

    try {
      let injectedDeltaMessage: PiBeforeLlmCallHookOutput['appendMessage'];
      if (!this.deferDeltaDrain) {
        const deltaResult = this.deltaProvider.evaluate({
          sessionId: this.sessionId,
          turnId: input.turnId,
          toolTurnCount: this.toolTurnCount,
          pendingToolCalls: 0,
          taskGoal: input.decompositionGoal,
          acceptanceCriteria: input.acceptanceCriteria,
        });

        if (deltaResult?.appendMessage) {
          injectedDeltaMessage = deltaResult.appendMessage;
          emitGlassBox({
            kind: 'contract_delta',
            summary: 'Injected post-compaction collab delta batch',
          });
        }
      }

      if (this.compactRestart.isYielded) {
        emitGlassBox({
          kind: 'compact_restart',
          summary: 'Turn yielded for COMPACT_RESTART',
        });
        return {
          workerId: this.config.workerId,
          turnId: input.turnId,
          sessionId: this.sessionId,
          status: 'compact_restart',
          finalText: '',
          changedPaths: [],
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            cumulativeTotalCostUsd: this.cumulativeCostUsd,
            turnDeltaCostUsd: 0,
          },
          durationMs: this.now() - startMs,
          glassBoxEvents,
        };
      }

      if (input.signal?.aborted || turnAbortController.signal.aborted) {
        return {
          workerId: this.config.workerId,
          turnId: input.turnId,
          sessionId: this.sessionId,
          status: 'cancelled',
          finalText: '',
          changedPaths: [],
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            cumulativeTotalCostUsd: this.cumulativeCostUsd,
            turnDeltaCostUsd: 0,
          },
          durationMs: this.now() - startMs,
          glassBoxEvents,
        };
      }

      let finalText = '';
      let changedPaths: readonly string[] = [];
      let inputTokens = 0;
      let outputTokens = 0;
      let cachedInputTokens: number | undefined;
      let reasoningTokens: number | undefined;
      let turnCost = 0;

      if (this.turnExecutor) {
        const execOut = await this.turnExecutor({
          config: this.config,
          sessionId: this.sessionId,
          input,
          dispatchedUserMessage: dispatch.userMessage,
          frozenPrefixHash,
          isMultiModule,
          ...(injectedDeltaMessage ? { injectedDeltaMessage } : {}),
          ackGate: this.ackGate,
          deltaProvider: this.deltaProvider,
          escalationMonitor: this.escalationMonitor,
          compactRestart: this.compactRestart,
          continuation: this.continuation,
          emitGlassBox,
        });
        finalText = execOut.finalText;
        changedPaths = execOut.changedPaths;
        inputTokens = execOut.inputTokens;
        outputTokens = execOut.outputTokens;
        cachedInputTokens = execOut.cachedInputTokens;
        reasoningTokens = execOut.reasoningTokens;
        turnCost = execOut.costUsd ?? 0;

        if (execOut.contextTokens !== undefined) {
          this.currentContextTokens = execOut.contextTokens;
        } else {
          this.currentContextTokens += inputTokens + outputTokens;
        }
        if (execOut.remainingTurns !== undefined) {
          this.remainingTurns = Math.max(0, execOut.remainingTurns);
        }
      }

      this.history.push({
        id: `msg-assistant-${input.turnId}`,
        role: 'assistant',
        content: finalText,
        turnId: input.turnId,
        timestampMs: this.now(),
      });

      this.cumulativeCostUsd += turnCost;
      this.lastHeartbeatMs = this.now();

      emitGlassBox({
        kind: 'turn_end',
        summary: `Turn ${input.turnId} completed`,
        durationMs: this.lastHeartbeatMs - startMs,
        tokens: inputTokens + outputTokens,
        costUsd: turnCost,
      });

      return {
        workerId: this.config.workerId,
        turnId: input.turnId,
        sessionId: this.sessionId,
        status: this.compactRestart.isYielded ? 'compact_restart' : 'completed',
        finalText,
        changedPaths,
        usage: {
          inputTokens,
          outputTokens,
          ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
          ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
          cumulativeTotalCostUsd: this.cumulativeCostUsd,
          turnDeltaCostUsd: turnCost,
        },
        durationMs: this.lastHeartbeatMs - startMs,
        glassBoxEvents,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      emitGlassBox({
        kind: 'error',
        summary: message,
      });
      return {
        workerId: this.config.workerId,
        turnId: input.turnId,
        sessionId: this.sessionId,
        status: 'failed',
        finalText: '',
        changedPaths: [],
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cumulativeTotalCostUsd: this.cumulativeCostUsd,
          turnDeltaCostUsd: 0,
        },
        durationMs: this.now() - startMs,
        glassBoxEvents,
        error: message,
      };
    } finally {
      this.activeAbortControllers.delete(turnAbortController);
    }
  }

  async injectDeltas(
    deltas: readonly CollabDelta[],
  ): Promise<'queued' | 'injected' | 'respawn_required'> {
    if (deltas.length === 0) return 'queued';

    this.deltaProvider.enqueue(deltas);
    this.ackGate.recordDeltas(deltas);

    const breakingTokens = deltas
      .filter((d) => d.breaking || d.kind === 'REVERSION_CASCADE')
      .reduce((sum, d) => sum + d.estimatedTokens, 0);

    const decision = this.compactRestart.evaluate({
      breakingDeltaTokens: breakingTokens,
      contextTokens: this.currentContextTokens,
      remainingTurns: this.remainingTurns,
    });

    if (decision.shouldRestart) {
      this.compactRestart.requestYield([...this.history], 'tail', decision.trigger);
      return 'respawn_required';
    }

    return 'queued';
  }

  async cancel(reason: string, _graceMs?: number): Promise<void> {
    for (const controller of this.activeAbortControllers) {
      if (!controller.signal.aborted) {
        controller.abort(reason);
      }
    }
  }

  async health(): Promise<WorkerHealthStatus> {
    return {
      alive: this.alive,
      sessionId: this.sessionId || undefined,
      lastHeartbeatMs: this.lastHeartbeatMs || undefined,
    };
  }

  async dispose(): Promise<void> {
    await this.cancel('dispose');
    this.alive = false;
    this.deltaProvider.clear();
    this.history.length = 0;
    if (this.sessionId) {
      this.prefixManager.release(this.sessionId);
    }
  }
}
