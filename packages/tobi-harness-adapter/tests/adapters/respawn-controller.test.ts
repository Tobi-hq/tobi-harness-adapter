import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BREAKING_DELTA_RESPAWN_TOKEN_THRESHOLD,
  MAX_RESPAWN_PROGRESS_SUMMARY_TOKENS,
  RespawnController,
  createExternalCapabilities,
  estimateTokens,
} from '../../src/adapters/index.js';
import type { CollabDelta } from '../../src/types/index.js';

function makeDelta(overrides: Partial<CollabDelta> = {}): CollabDelta {
  return {
    id: 'd-1',
    seq: 1,
    kind: 'CONTRACT_UPDATE',
    contractId: 'c-auth',
    version: 2,
    breaking: false,
    trust: 'harness',
    summary: 'Additive field added',
    payload: {},
    estimatedTokens: 300,
    requiresAck: false,
    createdAt: '2026-12-27T00:00:00.000Z',
    ...overrides,
  };
}

describe('RespawnController', () => {
  const hookableCaps = createExternalCapabilities({
    supportsEndOfBatchDelta: true,
    supportsPreToolUseLock: true,
    supportsGracefulCancel: true,
    supportsStepGlassboxEvents: true,
  });

  const hooklessCaps = createExternalCapabilities({
    supportsEndOfBatchDelta: false,
    supportsPreToolUseLock: false,
    supportsGracefulCancel: true,
    supportsStepGlassboxEvents: true,
  });

  it('queues additive deltas for PostToolBatch with zero interruption', () => {
    const controller = new RespawnController();
    assert.equal(controller.evaluateDeltas([], hookableCaps).action, 'noop');

    const evalRes = controller.evaluateDeltas([makeDelta({ breaking: false })], hookableCaps);
    assert.equal(evalRes.action, 'queue_for_batch');
    assert.equal(evalRes.hasBreaking, false);
  });

  it('uses soft-gate lock for breaking deltas < 15k tok on hookable adapters within 2 reminder steps', () => {
    const controller = new RespawnController();
    const breaking = makeDelta({ breaking: true, requiresAck: true, estimatedTokens: 2_000 });

    const step0 = controller.evaluateDeltas([breaking], hookableCaps, { unackedReminderSteps: 0 });
    assert.equal(step0.action, 'soft_gate_lock');

    const step2 = controller.evaluateDeltas([breaking], hookableCaps, { unackedReminderSteps: 2 });
    assert.equal(step2.action, 'soft_gate_lock');

    // Past 2 steps -> ack_timeout respawn
    const step3 = controller.evaluateDeltas([breaking], hookableCaps, { unackedReminderSteps: 3 });
    assert.equal(step3.action, 'checkpointed_respawn');
    assert.equal(step3.reason, 'ack_timeout');
  });

  it('triggers Checkpointed Respawn for >= 15k tok deltas and hookless adapters', () => {
    const controller = new RespawnController();

    const large = controller.evaluateDeltas(
      [makeDelta({ breaking: true, estimatedTokens: BREAKING_DELTA_RESPAWN_TOKEN_THRESHOLD })],
      hookableCaps,
    );
    assert.equal(large.action, 'checkpointed_respawn');
    assert.equal(large.reason, 'delta_exceeds_15k');

    const hooklessBreak = controller.evaluateDeltas(
      [makeDelta({ breaking: true, estimatedTokens: 200 })],
      hooklessCaps,
    );
    assert.equal(hooklessBreak.action, 'checkpointed_respawn');
    assert.equal(hooklessBreak.reason, 'breaking_contract_shift');

    const cascade = controller.evaluateDeltas(
      [makeDelta({ kind: 'REVERSION_CASCADE', breaking: false, estimatedTokens: 100 })],
      hooklessCaps,
    );
    assert.equal(cascade.action, 'checkpointed_respawn');
    assert.equal(cascade.reason, 'reversion_cascade');
  });

  it('executes Checkpointed Respawn in exact 5-step order with <= 500-token summary cap', async () => {
    const controller = new RespawnController();
    const order: string[] = [];

    const result = await controller.executeCheckpointedRespawn({
      reason: 'delta_exceeds_15k',
      pid: 7777,
      graceMs: 2_000,
      changedPaths: ['src/a.ts', 'src/b.ts'],
      finalText: 'Z'.repeat(5_000),
      updatedDeltas: [makeDelta({ breaking: true, estimatedTokens: 16_000 })],
      cancelFn: async () => {
        order.push('cancel');
      },
      reapFn: async (pid) => {
        order.push(`reap:${pid}`);
        return { signaled: true, escalatedToSigkill: false };
      },
      rollbackFn: async () => {
        order.push('rollback');
      },
      respawnFn: async ({ progressSummary }) => {
        order.push(`respawn:${estimateTokens(progressSummary) <= MAX_RESPAWN_PROGRESS_SUMMARY_TOKENS}`);
        return { sessionId: 'new-sess-42' };
      },
    });

    assert.deepEqual(order, ['cancel', 'reap:7777', 'rollback', 'respawn:true']);
    assert.equal(result.cancelTimedOut, false);
    assert.equal(result.reaped, true);
    assert.equal(result.rolledBack, true);
    assert.equal(result.respawnedSessionId, 'new-sess-42');
    assert.ok(result.summaryTokens <= MAX_RESPAWN_PROGRESS_SUMMARY_TOKENS);
    assert.deepEqual(
      result.steps.map((s) => s.step),
      ['graceful_cancel', 'pgid_reap', 'cow_rollback', 'summary_extract', 'respawn'],
    );
  });

  it('bounds hung graceful cancel and proceeds to immediate reap + rollback + respawn', async () => {
    const controller = new RespawnController();
    const order: string[] = [];

    const result = await controller.executeCheckpointedRespawn({
      reason: 'ack_timeout',
      pid: 8888,
      graceMs: 25,
      updatedDeltas: [],
      cancelFn: async () => {
        order.push('cancel_start');
        await new Promise((resolve) => setTimeout(resolve, 200));
      },
      reapFn: async (_pid, graceMs) => {
        order.push(`reap_grace:${graceMs}`);
        return { signaled: true, escalatedToSigkill: true };
      },
      rollbackFn: async () => {
        order.push('rollback');
      },
      respawnFn: async () => {
        order.push('respawn');
      },
    });

    assert.equal(result.cancelTimedOut, true);
    assert.equal(result.escalatedToSigkill, true);
    assert.deepEqual(order, ['cancel_start', 'reap_grace:0', 'rollback', 'respawn']);
  });

  it('R1-R5: aborts before CoW rollback and respawn if pgid_reap throws', async () => {
    const controller = new RespawnController();
    const order: string[] = [];

    const result = await controller.executeCheckpointedRespawn({
      reason: 'delta_exceeds_15k',
      pid: 9999,
      updatedDeltas: [],
      cancelFn: async () => {
        order.push('cancel');
      },
      reapFn: async () => {
        order.push('reap_throw');
        throw new Error('EPERM killing process group');
      },
      rollbackFn: async () => {
        order.push('rollback_MUST_NOT_RUN');
      },
      respawnFn: async () => {
        order.push('respawn_MUST_NOT_RUN');
      },
    });

    assert.equal(result.reaped, false);
    assert.equal(result.rolledBack, false);
    assert.equal(result.aborted, true);
    assert.ok(result.abortReason?.includes('EPERM'));
    assert.deepEqual(order, ['cancel', 'reap_throw']);
  });

  it('R2-M7: rejects overlapping executeCheckpointedRespawn calls for the same worker', async () => {
    const controller = new RespawnController();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const first = controller.executeCheckpointedRespawn({
      workerId: 'w-overlap',
      reason: 'delta_exceeds_15k',
      updatedDeltas: [],
      cancelFn: async () => {
        await firstGate;
      },
      reapFn: async () => ({ signaled: true, escalatedToSigkill: false }),
      rollbackFn: async () => {},
      respawnFn: async () => ({ sessionId: 's-1' }),
    });

    await assert.rejects(
      () =>
        controller.executeCheckpointedRespawn({
          workerId: 'w-overlap',
          reason: 'ack_timeout',
          updatedDeltas: [],
          cancelFn: async () => {},
          reapFn: async () => ({ signaled: true, escalatedToSigkill: false }),
          rollbackFn: async () => {},
          respawnFn: async () => ({ sessionId: 's-2' }),
        }),
      /already in flight/,
    );

    releaseFirst();
    const res = await first;
    assert.equal(res.respawnedSessionId, 's-1');
  });
});
