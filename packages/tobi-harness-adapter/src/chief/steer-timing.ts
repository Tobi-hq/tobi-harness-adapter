import type {
  ProducerAuthorship,
  SteerOutcome,
  SteerRecord,
} from '../types/context.js';

export const ALL_STEER_OUTCOMES: readonly SteerOutcome[] = [
  'preempted',
  'merged',
  'waited',
  'preempt_failed',
  'handed_back',
  'turn_ended',
] as const;

export type ChiefTurnPhase = 'idle' | 'active' | 'exit_close' | 'ended';

export interface SteerPickupStats {
  readonly count: number;
  readonly sumMs: number;
  readonly minMs: number;
  readonly maxMs: number;
  readonly avgMs: number;
  readonly p95Ms: number;
}

export interface SteerTelemetrySnapshot {
  readonly chief_steer_total: number;
  readonly chief_steer_total_by_outcome: Readonly<Record<SteerOutcome, number>>;
  readonly chief_steer_pickup_ms: SteerPickupStats;
}

export interface SubmitSteerInput {
  readonly id: string;
  readonly text: string;
  readonly authorship?: ProducerAuthorship;
  readonly receivedAtMs?: number;
}

export interface ResolveSteerOptions {
  readonly pickedUpAtMs?: number;
}

/**
 * User-steering preemption state machine tracking all 6 explicit outcomes
 * (`preempted`, `merged`, `waited`, `preempt_failed`, `handed_back`, `turn_ended`)
 * plus `chief_steer_total` and `chief_steer_pickup_ms` telemetry counters.
 *
 * During `exit-close` teardown, `handed_back` places the user's message at the
 * FRONT of the immediate follow-up turn queue (never dropped).
 */
export class SteerTimingController {
  private phase: ChiefTurnPhase = 'idle';
  private activeTurnId: string | null = null;
  private readonly records = new Map<string, SteerRecord>();
  private readonly finalizedIds = new Set<string>();
  private readonly followUpQueue: SteerRecord[] = [];
  private handedBackFrontier = 0;

  private steerTotal = 0;
  private readonly byOutcome: Record<SteerOutcome, number> = {
    preempted: 0,
    merged: 0,
    waited: 0,
    preempt_failed: 0,
    handed_back: 0,
    turn_ended: 0,
  };
  private readonly pickupSamplesMs: number[] = [];

  getPhase(): ChiefTurnPhase {
    return this.phase;
  }

  getActiveTurnId(): string | null {
    return this.activeTurnId;
  }

  beginTurn(turnId: string): void {
    this.activeTurnId = turnId;
    this.phase = 'active';
    // R1-M3(a): preserve handedBackFrontier while undrained handed_back items remain.
    let leadingHandedBack = 0;
    for (const item of this.followUpQueue) {
      if (item.outcome === 'handed_back') leadingHandedBack += 1;
      else break;
    }
    this.handedBackFrontier = leadingHandedBack;
  }

  enterExitClose(turnId?: string): void {
    if (turnId !== undefined && this.activeTurnId !== null && turnId !== this.activeTurnId) {
      return;
    }
    this.phase = 'exit_close';
  }

  endTurn(turnId?: string): void {
    if (turnId !== undefined && this.activeTurnId !== null && turnId !== this.activeTurnId) {
      return;
    }
    this.phase = 'ended';
    this.activeTurnId = null;
  }

  /**
   * Queues a non-steering background/follow-up item at the back of the queue.
   * Handed-back user messages always stay ahead of these items.
   */
  enqueueBackgroundFollowUp(record: SteerRecord): void {
    this.followUpQueue.push(record);
  }

  /**
   * Registers an incoming user steering message.
   * - If Chief is currently in `exit_close` teardown, the message is immediately
   *   recorded with outcome `'handed_back'` and placed at the FRONT of the
   *   immediate follow-up queue (never dropped).
   * - If Chief is `'ended'` or `'idle'`, it is recorded as `'turn_ended'` and
   *   also placed in the follow-up queue so it is never lost.
   * - If Chief is `'active'`, callers resolve it to `'preempted'`, `'merged'`,
   *   `'waited'`, `'preempt_failed'`, `'handed_back'`, or `'turn_ended'`.
   */
  submitSteer(input: SubmitSteerInput): SteerRecord | null {
    const receivedAtMs = input.receivedAtMs ?? Date.now();
    const authorship = input.authorship ?? 'typed';

    if (this.phase === 'exit_close') {
      return this.enqueueDeferredOutcome(
        {
          id: input.id,
          text: input.text,
          receivedAtMs,
          authorship,
        },
        'handed_back',
      );
    }

    if (this.phase === 'ended' || this.phase === 'idle') {
      return this.enqueueDeferredOutcome(
        {
          id: input.id,
          text: input.text,
          receivedAtMs,
          authorship,
        },
        'turn_ended',
      );
    }

    // Active turn: await explicit resolution call.
    const pending: SteerRecord = {
      id: input.id,
      outcome: 'waited',
      text: input.text,
      receivedAtMs,
      authorship,
    };
    this.records.set(input.id, pending);
    return null;
  }

  resolveSteer(
    input: SubmitSteerInput | string,
    outcome: SteerOutcome,
    options: ResolveSteerOptions = {},
  ): SteerRecord {
    const id = typeof input === 'string' ? input : input.id;
    // R1-M3(c): guard against duplicate finalization double-counting.
    if (this.finalizedIds.has(id)) {
      return this.records.get(id)!;
    }

    const knownRecord = typeof input === 'string' ? this.records.get(input) : undefined;
    const hasKnownReceivedAt = typeof input !== 'string' || knownRecord !== undefined;

    const base =
      typeof input === 'string'
        ? knownRecord ?? {
            id: input,
            text: '',
            receivedAtMs: options.pickedUpAtMs ?? Date.now(),
            authorship: 'typed' as ProducerAuthorship,
          }
        : {
            id: input.id,
            text: input.text,
            receivedAtMs: input.receivedAtMs ?? Date.now(),
            authorship: input.authorship ?? ('typed' as ProducerAuthorship),
          };

    return this.recordOutcomeInternal(
      base,
      outcome,
      options.pickedUpAtMs,
      hasKnownReceivedAt,
    );
  }

  private enqueueDeferredOutcome(
    base: {
      readonly id: string;
      readonly text: string;
      readonly receivedAtMs: number;
      readonly authorship: ProducerAuthorship;
    },
    outcome: 'handed_back' | 'turn_ended',
  ): SteerRecord {
    if (this.finalizedIds.has(base.id)) {
      return this.records.get(base.id)!;
    }
    // R1-M3(b): do NOT record fake 0ms pickupLatencyMs before the next turn actually drains it.
    const record: SteerRecord = {
      id: base.id,
      outcome,
      text: base.text,
      receivedAtMs: base.receivedAtMs,
      authorship: base.authorship,
    };
    this.records.set(record.id, record);
    this.finalizedIds.add(record.id);
    this.steerTotal += 1;
    this.byOutcome[outcome] += 1;

    if (outcome === 'handed_back') {
      this.followUpQueue.splice(this.handedBackFrontier, 0, record);
      this.handedBackFrontier += 1;
    } else {
      this.followUpQueue.push(record);
    }
    return record;
  }

  private recordOutcomeInternal(
    base: {
      readonly id: string;
      readonly text: string;
      readonly receivedAtMs: number;
      readonly authorship: ProducerAuthorship;
    },
    outcome: SteerOutcome,
    pickedUpAtMs?: number,
    recordLatencySample: boolean = true,
  ): SteerRecord {
    const effectivePickupMs = pickedUpAtMs ?? Date.now();
    const pickupLatencyMs = Math.max(0, effectivePickupMs - base.receivedAtMs);

    const record: SteerRecord = {
      id: base.id,
      outcome,
      text: base.text,
      receivedAtMs: base.receivedAtMs,
      ...(recordLatencySample
        ? { pickedUpAtMs: effectivePickupMs, pickupLatencyMs }
        : {}),
      authorship: base.authorship,
    };

    this.records.set(record.id, record);
    this.finalizedIds.add(record.id);
    this.steerTotal += 1;
    this.byOutcome[outcome] += 1;
    if (recordLatencySample) {
      this.pickupSamplesMs.push(pickupLatencyMs);
    }

    if (outcome === 'handed_back') {
      this.followUpQueue.splice(this.handedBackFrontier, 0, record);
      this.handedBackFrontier += 1;
    } else if (outcome === 'turn_ended') {
      this.followUpQueue.push(record);
    }

    return record;
  }

  getRecord(id: string): SteerRecord | undefined {
    return this.records.get(id);
  }

  peekFollowUpQueue(): readonly SteerRecord[] {
    return [...this.followUpQueue];
  }

  drainFollowUpQueue(pickedUpAtMs: number = Date.now()): readonly SteerRecord[] {
    const drained = this.followUpQueue.splice(0, this.followUpQueue.length);
    this.handedBackFrontier = 0;
    return drained.map((item) => {
      if (item.pickupLatencyMs !== undefined || !this.finalizedIds.has(item.id)) {
        return item;
      }
      const latency = Math.max(0, pickedUpAtMs - item.receivedAtMs);
      const updated: SteerRecord = {
        ...item,
        pickedUpAtMs,
        pickupLatencyMs: latency,
      };
      this.records.set(updated.id, updated);
      this.pickupSamplesMs.push(latency);
      return updated;
    });
  }

  getTelemetry(): SteerTelemetrySnapshot {
    const count = this.pickupSamplesMs.length;
    if (count === 0) {
      return {
        chief_steer_total: this.steerTotal,
        chief_steer_total_by_outcome: { ...this.byOutcome },
        chief_steer_pickup_ms: {
          count: 0,
          sumMs: 0,
          minMs: 0,
          maxMs: 0,
          avgMs: 0,
          p95Ms: 0,
        },
      };
    }

    const sorted = [...this.pickupSamplesMs].sort((a, b) => a - b);
    const sumMs = sorted.reduce((acc, v) => acc + v, 0);
    const p95Index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);

    return {
      chief_steer_total: this.steerTotal,
      chief_steer_total_by_outcome: { ...this.byOutcome },
      chief_steer_pickup_ms: {
        count,
        sumMs,
        minMs: sorted[0]!,
        maxMs: sorted[sorted.length - 1]!,
        avgMs: sumMs / count,
        p95Ms: sorted[p95Index]!,
      },
    };
  }
}
