import type {
  CollabDelta,
  ExternalRespawnReason,
  GlassBoxEvent,
  WorkerCapabilities,
} from '../types/index.js';
import {
  extractProgressSummary,
  reapProcessGroup,
  truncateToTokenBudget,
  type ProcessKillDeps,
} from './base-external.js';

export const BREAKING_DELTA_RESPAWN_TOKEN_THRESHOLD = 15_000;
export const DEFAULT_RESPAWN_MAX_ACK_STEPS = 2;
export const DEFAULT_RESPAWN_CANCEL_GRACE_MS = 5_000;
export const MAX_RESPAWN_PROGRESS_SUMMARY_TOKENS = 500;

export type DeltaPolicyAction =
  | 'noop'
  | 'queue_for_batch'
  | 'soft_gate_lock'
  | 'checkpointed_respawn';

export interface DeltaPolicyEvaluation {
  readonly action: DeltaPolicyAction;
  readonly deltaTokens: number;
  readonly hasBreaking: boolean;
  readonly hasReversionCascade: boolean;
  readonly reason?: ExternalRespawnReason;
  readonly maxAckReminderSteps: number;
}

export interface DeltaPolicyOptions {
  readonly unackedReminderSteps?: number;
  readonly maxAckReminderSteps?: number;
  readonly tokenThreshold?: number;
}

export interface RespawnStepRecord {
  readonly step:
    | 'graceful_cancel'
    | 'pgid_reap'
    | 'cow_rollback'
    | 'summary_extract'
    | 'respawn';
  readonly ok: boolean;
  readonly durationMs: number;
  readonly detail?: string;
}

export interface CheckpointedRespawnParams {
  readonly workerId?: string;
  readonly reason: ExternalRespawnReason;
  readonly pid?: number;
  readonly graceMs?: number;
  readonly events?: readonly GlassBoxEvent[];
  readonly finalText?: string;
  readonly changedPaths?: readonly string[];
  readonly updatedDeltas: readonly CollabDelta[];
  readonly summaryOverride?: string;
  readonly cancelFn: (reason: string, graceMs: number) => Promise<void>;
  readonly reapFn?: (pid: number | undefined, graceMs: number) => Promise<{ signaled: boolean; escalatedToSigkill: boolean }>;
  readonly rollbackFn: () => Promise<void>;
  readonly respawnFn: (payload: {
    readonly reason: ExternalRespawnReason;
    readonly progressSummary: string;
    readonly updatedDeltas: readonly CollabDelta[];
  }) => Promise<{ readonly sessionId?: string } | void>;
  readonly killDeps?: ProcessKillDeps;
}

export interface CheckpointedRespawnResult {
  readonly reason: ExternalRespawnReason;
  readonly steps: readonly RespawnStepRecord[];
  readonly cancelTimedOut: boolean;
  readonly reaped: boolean;
  readonly escalatedToSigkill: boolean;
  readonly rolledBack: boolean;
  readonly aborted?: boolean;
  readonly abortReason?: string;
  readonly progressSummary: string;
  readonly summaryTokens: number;
  readonly respawnedSessionId?: string;
}

/**
 * External CLI breaking-contract policy controller (`docs/DESIGN.md` §6):
 * - Additive / non-breaking deltas queue for `PostToolBatch` / turn boundary (zero interruption).
 * - Breaking contract jumps (`breaking: true`) or `REVERSION_CASCADE`:
 *   - If `supportsPreToolUseLock && deltaTokens < 15_000` and within 2 ack reminder steps:
 *     activates HTTP `PreToolUse` write lock + `<collab_delta>` injection + 2-step `collab_ack` countdown.
 *   - If unacknowledged past 2 steps, OR `deltaTokens >= 15_000`, OR hookless (`OpenCodeAcpAdapter` / `DSHAdapter`):
 *     executes Checkpointed Respawn: graceful cancel (`<= 5s` grace) -> `-pgid` reap (ESRCH-safe) ->
 *     `tobifs` CoW rollback of dirty writes -> `<= 500`-token progress summary -> clean respawn.
 */
export class RespawnController {
  private readonly tokenThreshold: number;
  private readonly maxAckReminderSteps: number;
  private readonly defaultGraceMs: number;
  private readonly activeRespawns = new Set<string>();

  constructor(options?: {
    readonly tokenThreshold?: number;
    readonly maxAckReminderSteps?: number;
    readonly defaultGraceMs?: number;
  }) {
    this.tokenThreshold = options?.tokenThreshold ?? BREAKING_DELTA_RESPAWN_TOKEN_THRESHOLD;
    this.maxAckReminderSteps = options?.maxAckReminderSteps ?? DEFAULT_RESPAWN_MAX_ACK_STEPS;
    this.defaultGraceMs = options?.defaultGraceMs ?? DEFAULT_RESPAWN_CANCEL_GRACE_MS;
  }

  evaluateDeltas(
    deltas: readonly CollabDelta[],
    capabilities: WorkerCapabilities,
    options: DeltaPolicyOptions = {},
  ): DeltaPolicyEvaluation {
    const maxAckSteps = options.maxAckReminderSteps ?? this.maxAckReminderSteps;
    const threshold = options.tokenThreshold ?? this.tokenThreshold;
    const unackedSteps = options.unackedReminderSteps ?? 0;

    if (deltas.length === 0) {
      return {
        action: 'noop',
        deltaTokens: 0,
        hasBreaking: false,
        hasReversionCascade: false,
        maxAckReminderSteps: maxAckSteps,
      };
    }

    const hasReversionCascade = deltas.some((d) => d.kind === 'REVERSION_CASCADE');
    const hasBreaking = hasReversionCascade || deltas.some((d) => d.breaking);
    const deltaTokens = deltas.reduce((sum, d) => sum + Math.max(0, d.estimatedTokens), 0);

    if (!hasBreaking) {
      return {
        action: 'queue_for_batch',
        deltaTokens,
        hasBreaking: false,
        hasReversionCascade: false,
        maxAckReminderSteps: maxAckSteps,
      };
    }

    const baseReason: ExternalRespawnReason = hasReversionCascade
      ? 'reversion_cascade'
      : 'breaking_contract_shift';

    // Hookless adapters (OpenCode ACP, DSH) cannot enforce PreToolUse write locks -> immediate respawn.
    if (!capabilities.supportsPreToolUseLock) {
      return {
        action: 'checkpointed_respawn',
        deltaTokens,
        hasBreaking: true,
        hasReversionCascade,
        reason: baseReason,
        maxAckReminderSteps: maxAckSteps,
      };
    }

    // Large breaking shifts (>= 15,000 tokens) always respawn cleanly.
    if (deltaTokens >= threshold) {
      return {
        action: 'checkpointed_respawn',
        deltaTokens,
        hasBreaking: true,
        hasReversionCascade,
        reason: 'delta_exceeds_15k',
        maxAckReminderSteps: maxAckSteps,
      };
    }

    // Unacknowledged past 2 reminder steps escalates to Checkpointed Respawn.
    if (unackedSteps > maxAckSteps) {
      return {
        action: 'checkpointed_respawn',
        deltaTokens,
        hasBreaking: true,
        hasReversionCascade,
        reason: 'ack_timeout',
        maxAckReminderSteps: maxAckSteps,
      };
    }

    return {
      action: 'soft_gate_lock',
      deltaTokens,
      hasBreaking: true,
      hasReversionCascade,
      maxAckReminderSteps: maxAckSteps,
    };
  }

  async executeCheckpointedRespawn(
    params: CheckpointedRespawnParams,
  ): Promise<CheckpointedRespawnResult> {
    const lockKey = params.workerId ?? '__default__';
    if (this.activeRespawns.has(lockKey)) {
      throw new Error(`Checkpointed respawn already in flight for "${lockKey}"`);
    }
    this.activeRespawns.add(lockKey);
    try {
      return await this.runCheckpointedRespawn(params);
    } finally {
      this.activeRespawns.delete(lockKey);
    }
  }

  private async runCheckpointedRespawn(
    params: CheckpointedRespawnParams,
  ): Promise<CheckpointedRespawnResult> {
    const graceMs = Math.min(params.graceMs ?? this.defaultGraceMs, DEFAULT_RESPAWN_CANCEL_GRACE_MS);
    const steps: RespawnStepRecord[] = [];
    let cancelTimedOut = false;

    // Step 1: Graceful cancel (bounded by <= 5s grace)
    const cancelStart = Date.now();
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cancelTimedOut = true;
          resolve();
        }, graceMs);
        timer.unref?.();

        Promise.resolve()
          .then(() => params.cancelFn(params.reason, graceMs))
          .then(() => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          })
          .catch((err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(err);
          });
      });
      steps.push({
        step: 'graceful_cancel',
        ok: !cancelTimedOut,
        durationMs: Date.now() - cancelStart,
        detail: cancelTimedOut ? `Timed out after ${graceMs}ms grace` : 'Cancelled gracefully',
      });
    } catch (err) {
      cancelTimedOut = true;
      steps.push({
        step: 'graceful_cancel',
        ok: false,
        durationMs: Date.now() - cancelStart,
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    // Step 2: `-pgid` process group reap (ESRCH-safe)
    const reapStart = Date.now();
    let reaped = false;
    let escalatedToSigkill = false;
    let reapError: string | undefined;
    try {
      const reapOutcome = params.reapFn
        ? await params.reapFn(params.pid, cancelTimedOut ? 0 : graceMs)
        : await reapProcessGroup(params.pid, cancelTimedOut ? 0 : graceMs, params.killDeps);
      reaped = true;
      escalatedToSigkill = reapOutcome.escalatedToSigkill;
      steps.push({
        step: 'pgid_reap',
        ok: true,
        durationMs: Date.now() - reapStart,
        detail: reapOutcome.signaled
          ? escalatedToSigkill
            ? 'Escalated to SIGKILL'
            : 'Terminated cleanly'
          : 'Already exited (ESRCH)',
      });
    } catch (err) {
      reapError = err instanceof Error ? err.message : String(err);
      steps.push({
        step: 'pgid_reap',
        ok: false,
        durationMs: Date.now() - reapStart,
        detail: reapError,
      });
    }

    // Abort BEFORE CoW rollback or respawn if the old process group was not safely reaped.
    if (!reaped) {
      return {
        reason: params.reason,
        steps,
        cancelTimedOut,
        reaped: false,
        escalatedToSigkill,
        rolledBack: false,
        aborted: true,
        abortReason: `pgid_reap failed; refusing to roll back or respawn while old process group may still run${reapError ? `: ${reapError}` : ''}`,
        progressSummary: '',
        summaryTokens: 0,
      };
    }

    // Step 3: `tobifs` CoW rollback of uncommitted dirty writes
    const rollbackStart = Date.now();
    let rolledBack = false;
    await params.rollbackFn();
    rolledBack = true;
    steps.push({
      step: 'cow_rollback',
      ok: true,
      durationMs: Date.now() - rollbackStart,
      detail: 'Uncommitted dirty writes rolled back via tobifs CoW snapshot',
    });

    // Step 4: `<= 500`-token progress summary extraction
    const summaryStart = Date.now();
    const rawSummary =
      params.summaryOverride !== undefined
        ? params.summaryOverride
        : extractProgressSummary(
            params.events ?? [],
            params.finalText ?? '',
            params.changedPaths ?? [],
            MAX_RESPAWN_PROGRESS_SUMMARY_TOKENS,
          );
    const capped = truncateToTokenBudget(rawSummary, MAX_RESPAWN_PROGRESS_SUMMARY_TOKENS);
    steps.push({
      step: 'summary_extract',
      ok: true,
      durationMs: Date.now() - summaryStart,
      detail: `Summary extracted (${capped.tokens} tok, truncated=${capped.truncated})`,
    });

    // Step 5: Clean respawn with updated frozen prefix
    const respawnStart = Date.now();
    const respawnResult = await params.respawnFn({
      reason: params.reason,
      progressSummary: capped.text,
      updatedDeltas: params.updatedDeltas,
    });
    const respawnedSessionId =
      respawnResult && typeof respawnResult === 'object' ? respawnResult.sessionId : undefined;
    steps.push({
      step: 'respawn',
      ok: true,
      durationMs: Date.now() - respawnStart,
      detail: respawnedSessionId
        ? `Respawned session ${respawnedSessionId}`
        : 'Respawned clean worker session',
    });

    return {
      reason: params.reason,
      steps,
      cancelTimedOut,
      reaped,
      escalatedToSigkill,
      rolledBack,
      progressSummary: capped.text,
      summaryTokens: capped.tokens,
      respawnedSessionId,
    };
  }
}
