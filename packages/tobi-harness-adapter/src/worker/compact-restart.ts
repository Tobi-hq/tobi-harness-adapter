import { createHash } from 'node:crypto';
import type { HistoryMessage } from '../types/index.js';
import { TobiAdapterError } from '../types/index.js';

export const BREAKING_SHIFT_TOKEN_THRESHOLD = 15_000;
export const CONTEXT_RESTART_TOKEN_THRESHOLD = 50_000;
export const CONTEXT_RESTART_MIN_REMAINING_TURNS = 5;
export const DEFAULT_MAX_CONTINUATIONS = 3;

export type AgentHostYieldReason =
  | 'drain'
  | 'memory-pressure'
  | 'compact-restart'
  | 'approval-hold'
  | 'user-input-hold';

export type ResumeBoundaryKind = 'tail' | 'pending-tool-calls';

export interface ResumeFromBoundary {
  readonly kind: ResumeBoundaryKind;
  readonly historyLength: number;
  readonly lastMessageId?: string;
}

export interface CompactRestartCheckInput {
  readonly breakingDeltaTokens: number;
  readonly contextTokens: number;
  readonly remainingTurns: number;
  readonly ackExhausted?: boolean;
}

export interface CompactRestartDecision {
  readonly shouldRestart: boolean;
  readonly yieldReason?: 'compact-restart';
  readonly trigger?: 'breaking_contract_shift' | 'context_threshold' | 'ack_exhausted';
  readonly reason: string;
}

export interface HistoryChangeEvent {
  readonly messages: readonly HistoryMessage[];
}

export interface YieldedOutcome {
  readonly status: 'yielded';
  readonly reason: AgentHostYieldReason;
  readonly resumeFrom: ResumeFromBoundary;
}

/**
 * `COMPACT_RESTART` controller aligned with upstream `TurnYieldControl` and
 * `TurnYieldHistoryFence` semantics (`'compact-restart'` yield reason).
 */
export class CompactRestartController {
  private readonly controller = new AbortController();
  private stoppedAt: ResumeFromBoundary | undefined;
  private triggerReason: CompactRestartDecision['trigger'];
  private initialLength = 0;

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get isYielded(): boolean {
    return this.stoppedAt !== undefined;
  }

  get resumeFrom(): ResumeFromBoundary | undefined {
    return this.stoppedAt;
  }

  evaluate(input: CompactRestartCheckInput): CompactRestartDecision {
    if (input.ackExhausted) {
      return {
        shouldRestart: true,
        yieldReason: 'compact-restart',
        trigger: 'ack_exhausted',
        reason: 'collab_ack reminder cap exhausted; triggering COMPACT_RESTART.',
      };
    }

    if (input.breakingDeltaTokens > BREAKING_SHIFT_TOKEN_THRESHOLD) {
      return {
        shouldRestart: true,
        yieldReason: 'compact-restart',
        trigger: 'breaking_contract_shift',
        reason: `Breaking contract/reversion shift (${input.breakingDeltaTokens} tok) exceeded ${BREAKING_SHIFT_TOKEN_THRESHOLD} tok threshold.`,
      };
    }

    if (
      input.contextTokens >= CONTEXT_RESTART_TOKEN_THRESHOLD &&
      input.remainingTurns >= CONTEXT_RESTART_MIN_REMAINING_TURNS
    ) {
      return {
        shouldRestart: true,
        yieldReason: 'compact-restart',
        trigger: 'context_threshold',
        reason: `Context size (${input.contextTokens} tok) >= ${CONTEXT_RESTART_TOKEN_THRESHOLD} tok with ${input.remainingTurns} (>= ${CONTEXT_RESTART_MIN_REMAINING_TURNS}) remaining turns.`,
      };
    }

    return {
      shouldRestart: false,
      reason: 'Below COMPACT_RESTART thresholds.',
    };
  }

  /**
   * Initializes the history fence baseline before running a turn.
   */
  bindInitialHistory(messages: readonly HistoryMessage[]): void {
    this.initialLength = messages.length;
  }

  /**
   * Requests a `'compact-restart'` yield and freezes the resume boundary.
   */
  requestYield(
    messages: readonly HistoryMessage[],
    boundaryKind: ResumeBoundaryKind = 'tail',
    trigger?: CompactRestartDecision['trigger'],
  ): YieldedOutcome {
    if (!this.stoppedAt) {
      const last = messages.length > 0 ? messages[messages.length - 1] : undefined;
      this.stoppedAt = Object.freeze({
        kind: boundaryKind,
        historyLength: messages.length,
        ...(last ? { lastMessageId: last.id } : {}),
      });
      this.triggerReason = trigger;
      if (!this.controller.signal.aborted) {
        this.controller.abort('compact-restart');
      }
    }
    return Object.freeze({
      status: 'yielded',
      reason: 'compact-restart',
      resumeFrom: this.stoppedAt,
    });
  }

  /**
   * `TurnYieldHistoryFence`-compatible admission check: after yield stops the
   * run, any history mutations extending past the fenced boundary are rejected
   * (trimmed to the frozen prefix or dropped).
   */
  admitHistoryChange(change: HistoryChangeEvent): HistoryChangeEvent | undefined {
    const boundary = this.stoppedAt;
    if (!boundary) {
      return change;
    }

    if (change.messages.length > boundary.historyLength) {
      // Fence off post-stop writes while allowing prefix truncation/sync.
      return undefined;
    }

    if (
      change.messages.length === boundary.historyLength &&
      boundary.lastMessageId !== undefined &&
      change.messages.length > 0
    ) {
      const candidateLastId = change.messages[change.messages.length - 1]?.id;
      if (candidateLastId !== boundary.lastMessageId) {
        return undefined;
      }
    }

    if (boundary.kind === 'pending-tool-calls' && change.messages.length < this.initialLength) {
      return undefined;
    }

    return change;
  }

  getYieldOutcome(): YieldedOutcome | undefined {
    if (!this.stoppedAt) return undefined;
    return Object.freeze({
      status: 'yielded',
      reason: 'compact-restart',
      resumeFrom: this.stoppedAt,
    });
  }

  getTrigger(): CompactRestartDecision['trigger'] {
    return this.triggerReason;
  }
}

export interface ContinuationRequest {
  readonly prefix: string;
  readonly stopReason: string;
  readonly partialOutput: string;
  readonly continuationCount: number;
  readonly maxContinuations?: number;
}

export interface ContinuationPlan {
  readonly shouldContinue: boolean;
  readonly reusedPrefix: string;
  readonly reusedPrefixHash: string;
  readonly continuationPrompt?: string;
  readonly nextContinuationCount: number;
  readonly exhausted: boolean;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * In-turn Hot-Cache Truncation Continuation handler.
 *
 * When a Worker response hits `max_tokens` truncation, issues an in-turn
 * continuation reusing the exact warm KV prefix byte-for-byte before
 * falling back to verification/retry.
 */
export class HotCacheContinuationHandler {
  private readonly maxContinuations: number;

  constructor(maxContinuations: number = DEFAULT_MAX_CONTINUATIONS) {
    this.maxContinuations = maxContinuations;
  }

  plan(req: ContinuationRequest): ContinuationPlan {
    if (
      !Number.isFinite(req.continuationCount) ||
      !Number.isInteger(req.continuationCount) ||
      req.continuationCount < 0
    ) {
      throw new TobiAdapterError(
        'INTERNAL_ERROR',
        `Invalid continuationCount '${req.continuationCount}'; must be a non-negative integer.`,
      );
    }
    const maxAllowed = req.maxContinuations ?? this.maxContinuations;
    const prefixHash = sha256(req.prefix);
    const isTruncated = req.stopReason === 'max_tokens' || req.stopReason === 'length';

    if (!isTruncated) {
      return {
        shouldContinue: false,
        reusedPrefix: req.prefix,
        reusedPrefixHash: prefixHash,
        nextContinuationCount: req.continuationCount,
        exhausted: false,
      };
    }

    if (req.continuationCount >= maxAllowed) {
      return {
        shouldContinue: false,
        reusedPrefix: req.prefix,
        reusedPrefixHash: prefixHash,
        nextContinuationCount: req.continuationCount,
        exhausted: true,
      };
    }

    return {
      shouldContinue: true,
      // Keep prefix byte-identical to guarantee warm KV-cache reuse.
      reusedPrefix: req.prefix,
      reusedPrefixHash: prefixHash,
      continuationPrompt:
        'Continue seamlessly from the exact point where your previous output was truncated due to max_tokens. Do not repeat prior content.',
      nextContinuationCount: req.continuationCount + 1,
      exhausted: false,
    };
  }
}
