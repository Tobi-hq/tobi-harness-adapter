import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  PTC_DEFAULT_APPROVAL_HOLD_TTL_MS,
  PTC_DEFAULT_BATCH_CPU_BUDGET_MS,
  PTC_DEFAULT_PER_CALL_BUDGET_MS,
  PtcBatchClock,
} from '../../src/ptc/batch-clock.js';
import { isTobiAdapterError } from '../../src/types/errors.js';

describe('PtcBatchClock', () => {
  it('tracks active execution budget independently from paused approval hold TTL', () => {
    let nowMs = 1_000;
    const clock = new PtcBatchClock({ now: () => nowMs });

    assert.equal(clock.perCallActiveBudgetMs, PTC_DEFAULT_PER_CALL_BUDGET_MS);
    assert.equal(clock.batchActiveCpuBudgetMs, PTC_DEFAULT_BATCH_CPU_BUDGET_MS);
    assert.equal(clock.approvalHoldTtlMs, PTC_DEFAULT_APPROVAL_HOLD_TTL_MS);

    // 5 seconds of active work.
    nowMs += 5_000;
    assert.equal(clock.getActiveElapsedMs(), 5_000);
    assert.equal(clock.getPausedElapsedMs(), 0);

    // Enter human approval wait for 20 minutes.
    const token = clock.beginToolCall(true);
    token.enterApprovalWait();
    assert.equal(clock.isPausedForApproval(), true);

    nowMs += 20 * 60 * 1_000;
    assert.equal(clock.getActiveElapsedMs(), 5_000);
    assert.equal(clock.getPausedElapsedMs(), 20 * 60 * 1_000);
    assert.equal(clock.getRemainingActiveMs(), 55_000);

    // Exit approval wait and spend another 3s active.
    token.exitApprovalWait();
    token.end();
    nowMs += 3_000;

    const state = clock.getState();
    assert.equal(state.isPausedForApproval, false);
    assert.equal(state.activeElapsedMs, 8_000);
    assert.equal(state.pausedElapsedMs, 20 * 60 * 1_000);

    clock.dispose();
  });

  it('rejects mixing approval-gated calls with sibling active calls', () => {
    const clock = new PtcBatchClock();

    // Case 1: sibling read running, approval call attempted.
    const readToken = clock.beginToolCall(false);
    assert.throws(
      () => clock.beginToolCall(true),
      (err) => isTobiAdapterError(err, 'PTC_CONCURRENT_APPROVAL_FORBIDDEN'),
    );
    readToken.end();

    // Case 2: approval call running, sibling read attempted.
    const approvalToken = clock.beginToolCall(true);
    assert.throws(
      () => clock.beginToolCall(false),
      (err) => isTobiAdapterError(err, 'PTC_CONCURRENT_APPROVAL_FORBIDDEN'),
    );
    approvalToken.end();

    // Once approval ends, normal calls resume cleanly.
    const nextToken = clock.beginToolCall(false);
    nextToken.end();
    clock.dispose();
  });

  it('throws PTC_CPU_BUDGET_EXCEEDED when active batch budget is exhausted', () => {
    let nowMs = 0;
    const clock = new PtcBatchClock({
      batchActiveCpuBudgetMs: 1_000,
      now: () => nowMs,
    });

    nowMs = 1_000;
    assert.throws(
      () => clock.beginToolCall(false),
      (err) => isTobiAdapterError(err, 'PTC_CPU_BUDGET_EXCEEDED'),
    );

    clock.dispose();
  });

  it('fires onApprovalTimeout when paused hold TTL expires', async () => {
    let timeoutError: unknown;
    const done = new Promise<void>((resolve) => {
      const clock = new PtcBatchClock({
        approvalHoldTtlMs: 30,
        onApprovalTimeout: (err) => {
          timeoutError = err;
          clock.dispose();
          resolve();
        },
      });
      const token = clock.beginToolCall(true);
      token.enterApprovalWait();
    });

    await done;
    assert.ok(isTobiAdapterError(timeoutError, 'PTC_CPU_BUDGET_EXCEEDED'));
  });

  it('rejects beginToolCall after dispose() (R1-R17)', () => {
    const clock = new PtcBatchClock();
    clock.dispose();
    assert.throws(
      () => clock.beginToolCall(false),
      (err) => isTobiAdapterError(err, 'PTC_CPU_BUDGET_EXCEEDED'),
    );
  });
});
