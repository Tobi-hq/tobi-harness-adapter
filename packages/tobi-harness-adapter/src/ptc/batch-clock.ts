import { TobiAdapterError } from '../types/errors.js';
import type { PtcClockState } from '../types/wire.js';

export const PTC_DEFAULT_PER_CALL_BUDGET_MS = 30_000;
export const PTC_DEFAULT_BATCH_CPU_BUDGET_MS = 60_000;
export const PTC_DEFAULT_APPROVAL_HOLD_TTL_MS = 30 * 60 * 1000;

export interface PtcBatchClockOptions {
  readonly perCallActiveBudgetMs?: number;
  readonly batchActiveCpuBudgetMs?: number;
  readonly approvalHoldTtlMs?: number;
  readonly now?: () => number;
  readonly onPauseChange?: (paused: boolean, state: PtcClockState) => void;
  readonly onApprovalTimeout?: (error: TobiAdapterError) => void;
}

export interface PtcCallClockToken {
  readonly requiresApproval: boolean;
  readonly startedAtMs: number;
  enterApprovalWait(): void;
  exitApprovalWait(): void;
  end(): void;
}

/**
 * Split PTC clock separating:
 * - Active Execution Budget (`30s`/tool call, `60s` cumulative active batch)
 * - Paused Approval Hold TTL (`30m` max while awaiting human ASK approval)
 *
 * Also enforces isolation of approval-gated calls: mixing an approval-gated
 * call inside `Promise.all` with sibling active calls is rejected with
 * `PTC_CONCURRENT_APPROVAL_FORBIDDEN`.
 */
export class PtcBatchClock {
  readonly perCallActiveBudgetMs: number;
  readonly batchActiveCpuBudgetMs: number;
  readonly approvalHoldTtlMs: number;

  private readonly now: () => number;
  private readonly onPauseChange?: (paused: boolean, state: PtcClockState) => void;
  private readonly onApprovalTimeout?: (error: TobiAdapterError) => void;

  private activeSegmentStartMs: number;
  private activeAccumulatedMs = 0;
  private pausedAccumulatedMs = 0;
  private pausedStartedAtMs: number | undefined;
  private inFlightCalls = 0;
  private approvalInFlight = false;
  private approvalHoldTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(options: PtcBatchClockOptions = {}) {
    this.perCallActiveBudgetMs = options.perCallActiveBudgetMs ?? PTC_DEFAULT_PER_CALL_BUDGET_MS;
    this.batchActiveCpuBudgetMs = options.batchActiveCpuBudgetMs ?? PTC_DEFAULT_BATCH_CPU_BUDGET_MS;
    this.approvalHoldTtlMs = options.approvalHoldTtlMs ?? PTC_DEFAULT_APPROVAL_HOLD_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    this.onPauseChange = options.onPauseChange;
    this.onApprovalTimeout = options.onApprovalTimeout;
    this.activeSegmentStartMs = this.now();
  }

  getActiveElapsedMs(): number {
    if (this.pausedStartedAtMs !== undefined || this.disposed) {
      return this.activeAccumulatedMs;
    }
    const delta = Math.max(0, this.now() - this.activeSegmentStartMs);
    return this.activeAccumulatedMs + delta;
  }

  getPausedElapsedMs(): number {
    if (this.pausedStartedAtMs === undefined) {
      return this.pausedAccumulatedMs;
    }
    const delta = Math.max(0, this.now() - this.pausedStartedAtMs);
    return this.pausedAccumulatedMs + delta;
  }

  getRemainingActiveMs(): number {
    return Math.max(0, this.batchActiveCpuBudgetMs - this.getActiveElapsedMs());
  }

  getRemainingApprovalHoldMs(): number {
    return Math.max(0, this.approvalHoldTtlMs - this.getPausedElapsedMs());
  }

  isPausedForApproval(): boolean {
    return this.pausedStartedAtMs !== undefined;
  }

  assertActiveBudgetAvailable(): void {
    const active = this.getActiveElapsedMs();
    if (active >= this.batchActiveCpuBudgetMs) {
      throw new TobiAdapterError(
        'PTC_CPU_BUDGET_EXCEEDED',
        `PTC batch active budget exceeded (${active}ms >= ${this.batchActiveCpuBudgetMs}ms)`,
        {
          details: {
            activeElapsedMs: active,
            batchActiveCpuBudgetMs: this.batchActiveCpuBudgetMs,
          },
        },
      );
    }
  }

  /**
   * Register the start of a tool call inside the current PTC batch.
   * Rejects mixing an approval-gated call with concurrent sibling calls.
   */
  beginToolCall(requiresApproval: boolean): PtcCallClockToken {
    if (this.disposed) {
      throw new TobiAdapterError(
        'PTC_CPU_BUDGET_EXCEEDED',
        'Cannot begin tool call: PTC batch clock has already been disposed',
      );
    }

    if (this.approvalInFlight) {
      throw new TobiAdapterError(
        'PTC_CONCURRENT_APPROVAL_FORBIDDEN',
        'Cannot dispatch another tool call while an approval-gated call is active in Promise.all',
        { details: { inFlightCalls: this.inFlightCalls, requiresApproval } },
      );
    }

    if (requiresApproval && this.inFlightCalls > 0) {
      throw new TobiAdapterError(
        'PTC_CONCURRENT_APPROVAL_FORBIDDEN',
        'Cannot mix an approval-gated tool call inside Promise.all with sibling active calls',
        { details: { inFlightCalls: this.inFlightCalls, requiresApproval } },
      );
    }

    this.assertActiveBudgetAvailable();

    this.inFlightCalls += 1;
    if (requiresApproval) {
      this.approvalInFlight = true;
    }

    const startedAtMs = this.now();
    let ended = false;
    let pausedByThisToken = false;

    const enterApprovalWait = (): void => {
      if (ended || pausedByThisToken) return;
      if (!requiresApproval) {
        throw new TobiAdapterError(
          'PTC_CONCURRENT_APPROVAL_FORBIDDEN',
          'Non-approval tool call cannot enter approval hold wait',
        );
      }
      if (this.inFlightCalls > 1) {
        throw new TobiAdapterError(
          'PTC_CONCURRENT_APPROVAL_FORBIDDEN',
          'Cannot pause for approval while sibling tool calls are in flight',
          { details: { inFlightCalls: this.inFlightCalls } },
        );
      }
      pausedByThisToken = true;
      this.pauseForApproval();
    };

    const exitApprovalWait = (): void => {
      if (!pausedByThisToken) return;
      pausedByThisToken = false;
      this.resumeFromApproval();
    };

    const end = (): void => {
      if (ended) return;
      ended = true;
      if (pausedByThisToken) {
        pausedByThisToken = false;
        this.resumeFromApproval();
      }
      this.inFlightCalls = Math.max(0, this.inFlightCalls - 1);
      if (requiresApproval) {
        this.approvalInFlight = false;
      }
    };

    return {
      requiresApproval,
      startedAtMs,
      enterApprovalWait,
      exitApprovalWait,
      end,
    };
  }

  /**
   * Pause active execution accounting while awaiting human approval.
   */
  pauseForApproval(): void {
    if (this.disposed || this.pausedStartedAtMs !== undefined) return;

    const current = this.now();
    this.activeAccumulatedMs += Math.max(0, current - this.activeSegmentStartMs);
    this.pausedStartedAtMs = current;

    const remainingHoldMs = Math.max(0, this.approvalHoldTtlMs - this.pausedAccumulatedMs);
    this.clearHoldTimer();
    this.approvalHoldTimer = setTimeout(() => {
      this.approvalHoldTimer = undefined;
      const err = new TobiAdapterError(
        'PTC_CPU_BUDGET_EXCEEDED',
        `PTC approval hold TTL exceeded (${this.approvalHoldTtlMs}ms)`,
        {
          details: {
            reason: 'approval_hold_ttl_exceeded',
            approvalHoldTtlMs: this.approvalHoldTtlMs,
            pausedElapsedMs: this.getPausedElapsedMs(),
          },
        },
      );
      this.onApprovalTimeout?.(err);
    }, remainingHoldMs);
    this.approvalHoldTimer.unref?.();

    this.onPauseChange?.(true, this.getState());
  }

  /**
   * Resume active execution accounting after human approval resolves.
   */
  resumeFromApproval(): void {
    if (this.pausedStartedAtMs === undefined) return;

    this.clearHoldTimer();
    const current = this.now();
    this.pausedAccumulatedMs += Math.max(0, current - this.pausedStartedAtMs);
    this.pausedStartedAtMs = undefined;
    this.activeSegmentStartMs = current;

    this.onPauseChange?.(false, this.getState());
  }

  getState(): PtcClockState {
    return {
      perCallActiveBudgetMs: this.perCallActiveBudgetMs,
      batchActiveCpuBudgetMs: this.batchActiveCpuBudgetMs,
      activeElapsedMs: this.getActiveElapsedMs(),
      approvalHoldTtlMs: this.approvalHoldTtlMs,
      pausedElapsedMs: this.getPausedElapsedMs(),
      isPausedForApproval: this.pausedStartedAtMs !== undefined,
      ...(this.pausedStartedAtMs !== undefined ? { pausedStartedAtMs: this.pausedStartedAtMs } : {}),
    };
  }

  dispose(): void {
    if (this.disposed) return;
    const current = this.now();
    if (this.pausedStartedAtMs !== undefined) {
      this.pausedAccumulatedMs += Math.max(0, current - this.pausedStartedAtMs);
      this.pausedStartedAtMs = undefined;
    } else {
      this.activeAccumulatedMs += Math.max(0, current - this.activeSegmentStartMs);
    }
    this.clearHoldTimer();
    this.disposed = true;
  }

  private clearHoldTimer(): void {
    if (this.approvalHoldTimer !== undefined) {
      clearTimeout(this.approvalHoldTimer);
      this.approvalHoldTimer = undefined;
    }
  }
}
