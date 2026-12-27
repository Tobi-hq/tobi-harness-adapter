import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  InMemoryOriginChannelStore,
  InMemoryVerdictGatePersistence,
  SteerTimingController,
  VerdictGate,
  evaluateTurnLifecycle,
  formatApprovalCardDestination,
  resolveBatchReplyChannel,
  resolveOriginChannel,
  shouldSuppressNotification,
} from '../../src/chief/index.js';
import { isTobiAdapterError } from '../../src/types/errors.js';

function makeSnakeCaseVerifyBundle(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: 2,
    id: 'ev-101',
    work_id: 'work-1',
    base_rev: 'rev-base',
    anchor_rev: 'rev-anchor',
    tier: 'standard',
    sandbox_driver: 'apple-container',
    verdict: 'passed',
    evidence_level: 'L2_CRITIC_CLEAN',
    calibrated_probability: 0.91,
    routing: 'auto_promote',
    tamper_radar: {
      status: 'clean',
      diff_line_coverage_pct: 94.5,
      hits: [],
    },
    probes: [{ id: 'unit-tests', passed: true, summary: 'all passed' }],
    created_at: '2026-12-27T06:00:00.000Z',
    ...overrides,
  };
}

describe('verdict-gate', () => {
  it('blocks close/merge/promote until claim_verdict(ev_id) records the bundle, without auto-closing', async () => {
    const gate = new VerdictGate();
    gate.recordVerifyDispatch('work-1');

    assert.throws(
      () => gate.assertCanCloseOrPromote('work-1', 'merge'),
      (err) => isTobiAdapterError(err, 'VERIFICATION_CONCLUSION_NOT_RECORDED'),
    );

    const claim = await gate.claimVerdict('ev-101', () => makeSnakeCaseVerifyBundle());
    assert.equal(claim.evId, 'ev-101');
    assert.equal(claim.workId, 'work-1');
    assert.equal(claim.autoClosed, false);
    assert.deepEqual(claim.availableActions, ['promote', 'revise', 'park_for_human']);

    // Still no disposition automatically recorded until Chief chooses.
    assert.equal(gate.getRecord('work-1').disposition, undefined);
    gate.assertCanCloseOrPromote('work-1', 'promote');
    const finalRec = gate.recordDisposition('work-1', 'revise');
    assert.equal(finalRec.disposition, 'revise');
  });

  it('persists human-aborted lock across restarts and blocks silent re-verify and close unless user_asked_recheck', async () => {
    const persistence = new InMemoryVerdictGatePersistence();
    const gate1 = new VerdictGate({ persistence });
    gate1.recordVerifyDispatch('work-abort');
    gate1.recordHumanAbort('work-abort', 'human pressed stop');

    // Simulate process restart loading persisted state.
    const gate2 = new VerdictGate({ persistence });
    assert.equal(gate2.getRecord('work-abort').lockedByHumanAbort, true);

    assert.throws(
      () => gate2.recordVerifyDispatch('work-abort'),
      (err) => isTobiAdapterError(err, 'VERIFICATION_ABORTED_BY_USER'),
    );
    assert.throws(
      () => gate2.assertCanCloseOrPromote('work-abort', 'close'),
      (err) => isTobiAdapterError(err, 'VERIFICATION_ABORTED_BY_USER'),
    );
    await assert.rejects(
      () => gate2.claimVerdict('ev-202', () => makeSnakeCaseVerifyBundle({ id: 'ev-202', work_id: 'work-abort' })),
      (err) => isTobiAdapterError(err, 'VERIFICATION_ABORTED_BY_USER'),
    );

    // Explicit user recheck unlocks re-verify or close, NOT promote/merge (R1-H2).
    assert.throws(
      () => gate2.assertCanCloseOrPromote('work-abort', 'promote', { user_asked_recheck: true }),
      (err) => isTobiAdapterError(err, 'VERIFICATION_CONCLUSION_NOT_RECORDED'),
    );
    assert.throws(
      () => gate2.assertCanCloseOrPromote('work-abort', 'merge', { user_asked_recheck: true }),
      (err) => isTobiAdapterError(err, 'VERIFICATION_CONCLUSION_NOT_RECORDED'),
    );
    assert.doesNotThrow(
      () => gate2.assertCanCloseOrPromote('work-abort', 'close', { user_asked_recheck: true }),
    );

    const unlocked = gate2.recordVerifyDispatch('work-abort', { user_asked_recheck: true });
    assert.equal(unlocked.state, 'pending_claim');
    assert.equal(unlocked.lockedByHumanAbort, false);
  });

  it('blocks promote/merge when claimed verdict !== "passed" and strictly validates booleans (R1-H2, R1-L4)', async () => {
    const gate = new VerdictGate();
    for (const badVerdict of ['failed', 'tamper_detected', 'disputed_spec', 'error'] as const) {
      const workId = `work-${badVerdict}`;
      const evId = `ev-${badVerdict}`;
      gate.recordVerifyDispatch(workId);
      await gate.claimVerdict(evId, () => makeSnakeCaseVerifyBundle({ id: evId, work_id: workId, verdict: badVerdict }));

      assert.throws(
        () => gate.assertCanCloseOrPromote(workId, 'promote'),
        (err) => isTobiAdapterError(err, 'VERIFICATION_CONCLUSION_NOT_RECORDED'),
      );
      assert.throws(
        () => gate.assertCanCloseOrPromote(workId, 'merge'),
        (err) => isTobiAdapterError(err, 'VERIFICATION_CONCLUSION_NOT_RECORDED'),
      );
      // revise / park_for_human are still permitted.
      assert.doesNotThrow(() => gate.recordDisposition(workId, 'revise'));
      assert.doesNotThrow(() => gate.recordDisposition(workId, 'park_for_human'));
    }

    // String "false" must NOT coerce to true via Boolean("false").
    gate.recordVerifyDispatch('work-bad-bool');
    await assert.rejects(
      () => gate.claimVerdict('ev-bad-bool', () => makeSnakeCaseVerifyBundle({
        id: 'ev-bad-bool',
        work_id: 'work-bad-bool',
        probes: [{ id: 'p1', passed: 'false' }],
      })),
      (err) => isTobiAdapterError(err, 'VERIFICATION_CONCLUSION_NOT_RECORDED'),
    );

    // VerdictGate.fromJSON hydrates from persistence.load() first.
    const persistence = new InMemoryVerdictGatePersistence();
    const baseGate = new VerdictGate({ persistence });
    baseGate.recordVerifyDispatch('work-persisted');
    baseGate.recordHumanAbort('work-persisted', 'stop');
    const hydrated = VerdictGate.fromJSON({}, persistence);
    assert.equal(hydrated.getRecord('work-persisted').lockedByHumanAbort, true);
  });

  it('allows retry on transient verifier errors without user_asked_recheck', () => {
    const gate = new VerdictGate();
    gate.recordVerifyDispatch('work-flaky');
    gate.recordTransientVerifierError('work-flaky', 'container timeout');

    // Still cannot close until verified & claimed.
    assert.throws(
      () => gate.assertCanCloseOrPromote('work-flaky', 'close'),
      (err) => isTobiAdapterError(err, 'VERIFICATION_CONCLUSION_NOT_RECORDED'),
    );

    // Retry is allowed without user_asked_recheck.
    const retried = gate.recordVerifyDispatch('work-flaky');
    assert.equal(retried.dispatchCount, 2);
    assert.equal(retried.state, 'pending_claim');
  });

  it('rejects stale claimVerdict after concurrent verify_dispatch and clears stale disposition/lastError (R2-M8)', async () => {
    const gate = new VerdictGate();
    gate.recordVerifyDispatch('work-race');
    gate.recordTransientVerifierError('work-race', 'old timeout');

    let resolveRead!: (value: unknown) => void;
    const inflight = gate.claimVerdict(
      'ev-stale',
      () => new Promise((resolve) => {
        resolveRead = resolve;
      }),
    );

    // Supersede the dispatch while readBundle is in flight.
    gate.recordVerifyDispatch('work-race');
    resolveRead(makeSnakeCaseVerifyBundle({ id: 'ev-stale', work_id: 'work-race' }));

    await assert.rejects(
      () => inflight,
      (err) => isTobiAdapterError(err, 'VERIFICATION_CONCLUSION_NOT_RECORDED'),
    );
    assert.equal(gate.getRecord('work-race').state, 'pending_claim');

    // Fresh claim clears stale lastError and disposition.
    gate.recordTransientVerifierError('work-clear', 'transient boom');
    await gate.claimVerdict('ev-ok-1', () => makeSnakeCaseVerifyBundle({ id: 'ev-ok-1', work_id: 'work-clear' }));
    gate.recordDisposition('work-clear', 'revise');
    assert.equal(gate.getRecord('work-clear').disposition, 'revise');

    gate.recordVerifyDispatch('work-clear');
    gate.recordTransientVerifierError('work-clear', 'transient boom 2');
    await gate.claimVerdict('ev-ok-2', () => makeSnakeCaseVerifyBundle({ id: 'ev-ok-2', work_id: 'work-clear' }));
    const cleared = gate.getRecord('work-clear');
    assert.equal(cleared.state, 'claimed');
    assert.equal(cleared.lastError, undefined);
    assert.equal(cleared.disposition, undefined);
  });
});

describe('turn-silence', () => {
  it('completes system-woken turns with no user input and empty text as silent: true', () => {
    for (const wake of ['task_report', 'ingest', 'cron', 'background_task'] as const) {
      const ev = evaluateTurnLifecycle({
        turnId: `t-${wake}`,
        sessionId: 's-1',
        wake,
        authorship: 'system',
        consumedUserInput: false,
        visibleAssistantText: '   ',
      });
      assert.equal(ev.silent, true, `${wake} should be silent`);
      assert.equal(ev.shouldNotify, false);
      assert.equal(shouldSuppressNotification(ev), true);
    }
  });

  it('marks ask_user auto_selected: true timeout turns as explicitly NOT silent', () => {
    const ev = evaluateTurnLifecycle({
      turnId: 't-timeout',
      sessionId: 's-1',
      wake: 'task_report',
      authorship: 'system',
      consumedUserInput: false,
      autoSelectedTimeout: true,
      visibleAssistantText: '',
    });
    assert.equal(ev.silent, false);
    assert.equal(ev.autoSelectedTimeout, true);
  });

  it('fires outbound notifications ONLY when importantUpdate is true AND visible text is non-empty', () => {
    const ingestText = evaluateTurnLifecycle({
      turnId: 't-ingest',
      sessionId: 's-1',
      wake: 'ingest',
      authorship: 'system',
      consumedUserInput: false,
      visibleAssistantText: 'Synced oplog entry.',
    });
    assert.equal(ingestText.importantUpdate, false);
    assert.equal(ingestText.silent, false);
    assert.equal(ingestText.shouldNotify, false);

    const importantWakes = [
      'task_report',
      'cron',
      'self_reminder',
      'background_task',
      'tamper_detected',
      'escalate_human',
      'ask_user_timeout',
    ] as const;
    for (const wake of importantWakes) {
      const ev = evaluateTurnLifecycle({
        turnId: `t-${wake}`,
        sessionId: 's-1',
        wake,
        authorship: 'system',
        consumedUserInput: false,
        visibleAssistantText: 'Important update.',
      });
      assert.equal(ev.importantUpdate, true);
      assert.equal(ev.shouldNotify, true);
    }
  });
});

describe('steer-timing', () => {
  it('tracks all 6 outcomes and telemetry counters, placing handed_back at the FRONT of the follow-up queue', () => {
    const ctrl = new SteerTimingController();
    ctrl.beginTurn('turn-1');

    ctrl.enqueueBackgroundFollowUp({
      id: 'bg-1',
      outcome: 'waited',
      text: 'background item',
      receivedAtMs: 100,
      authorship: 'system',
    });

    ctrl.resolveSteer({ id: 's1', text: 'first', receivedAtMs: 1000 }, 'preempted', { pickedUpAtMs: 1020 });
    ctrl.resolveSteer({ id: 's2', text: 'second', receivedAtMs: 1100 }, 'merged', { pickedUpAtMs: 1110 });
    ctrl.resolveSteer({ id: 's3', text: 'third', receivedAtMs: 1200 }, 'waited', { pickedUpAtMs: 1250 });
    ctrl.resolveSteer({ id: 's4', text: 'fourth', receivedAtMs: 1300 }, 'preempt_failed', { pickedUpAtMs: 1340 });

    // Enter exit-close teardown: user messages become handed_back at the FRONT of queue.
    ctrl.enterExitClose('turn-1');
    const hb1 = ctrl.submitSteer({ id: 'hb-1', text: 'wait change plan', receivedAtMs: 1400 });
    const hb2 = ctrl.submitSteer({ id: 'hb-2', text: 'also skip step 2', receivedAtMs: 1410 });
    assert.equal(hb1?.outcome, 'handed_back');
    assert.equal(hb2?.outcome, 'handed_back');

    ctrl.endTurn('turn-1');
    const ended = ctrl.submitSteer({ id: 'e-1', text: 'after turn ended', receivedAtMs: 1500 });
    assert.equal(ended?.outcome, 'turn_ended');

    const queue = ctrl.drainFollowUpQueue(1600);
    assert.deepEqual(
      queue.map((item) => item.id),
      ['hb-1', 'hb-2', 'bg-1', 'e-1'],
    );
    // Deferred items get actual pickup latency measured on drain, not fake 0ms.
    assert.equal(queue[0]?.pickupLatencyMs, 200);
    assert.equal(queue[1]?.pickupLatencyMs, 190);
    assert.equal(queue[3]?.pickupLatencyMs, 100);

    const telemetry = ctrl.getTelemetry();
    assert.equal(telemetry.chief_steer_total, 7);
    assert.equal(telemetry.chief_steer_total_by_outcome.preempted, 1);
    assert.equal(telemetry.chief_steer_total_by_outcome.merged, 1);
    assert.equal(telemetry.chief_steer_total_by_outcome.waited, 1);
    assert.equal(telemetry.chief_steer_total_by_outcome.preempt_failed, 1);
    assert.equal(telemetry.chief_steer_total_by_outcome.handed_back, 2);
    assert.equal(telemetry.chief_steer_total_by_outcome.turn_ended, 1);
    assert.equal(telemetry.chief_steer_pickup_ms.count, 7);
    assert.equal(telemetry.chief_steer_pickup_ms.maxMs, 200);
  });

  it('preserves undrained handed_back order across beginTurn and prevents duplicate resolveSteer double-counting (R1-M3)', () => {
    const ctrl = new SteerTimingController();
    ctrl.beginTurn('t1');
    ctrl.enterExitClose('t1');
    const hb1 = ctrl.submitSteer({ id: 'hb-1', text: 'first', receivedAtMs: 1000 });
    assert.equal(hb1?.pickupLatencyMs, undefined);

    // Next turn begins before draining hb-1, then closes with hb-2.
    ctrl.beginTurn('t2');
    ctrl.enterExitClose('t2');
    ctrl.submitSteer({ id: 'hb-2', text: 'second', receivedAtMs: 1100 });

    const queue = ctrl.drainFollowUpQueue(1200);
    assert.deepEqual(queue.map((x) => x.id), ['hb-1', 'hb-2']);

    // Duplicate resolveSteer must not double-count.
    ctrl.beginTurn('t3');
    ctrl.resolveSteer({ id: 'dup', text: 'x', receivedAtMs: 2000 }, 'merged', { pickedUpAtMs: 2010 });
    ctrl.resolveSteer({ id: 'dup', text: 'x', receivedAtMs: 2000 }, 'preempted', { pickedUpAtMs: 2050 });
    const tel = ctrl.getTelemetry();
    assert.equal(tel.chief_steer_total, 3);
    assert.equal(tel.chief_steer_total_by_outcome.merged, 1);
    assert.equal(tel.chief_steer_total_by_outcome.preempted, 0);
  });
});

describe('origin-channel', () => {
  it('follows continuedFromTurnId chains safely even with cycles and labels IM approval cards with taskTitle', () => {
    const store = new InMemoryOriginChannelStore();
    store.setTurnOrigin('t-root', {
      kind: 'im',
      provider: 'slack',
      chatId: 'C123',
      threadId: 'th-1',
      sourceMessageId: 'msg-99',
      taskTitle: 'Fix Auth Refresh',
    });
    store.setTurnOrigin('t-retry-1', {
      kind: 'im',
      continuedFromTurnId: 't-root',
    });

    const resolved = resolveOriginChannel(
      { kind: 'im', continuedFromTurnId: 't-retry-1' },
      store,
    );
    assert.equal(resolved.cycleDetected, false);
    assert.equal(resolved.channel.chatId, 'C123');
    assert.equal(resolved.channel.taskTitle, 'Fix Auth Refresh');

    const card = formatApprovalCardDestination(
      { kind: 'im', continuedFromTurnId: 't-retry-1' },
      store,
    );
    assert.equal(card.destination, 'im');
    assert.equal(card.taskTitle, 'Fix Auth Refresh');
    assert.match(card.label, /Fix Auth Refresh/);

    // Introduce cycle: a -> b -> a
    store.setTurnOrigin('cyc-a', { kind: 'im', continuedFromTurnId: 'cyc-b' });
    store.setTurnOrigin('cyc-b', { kind: 'im', continuedFromTurnId: 'cyc-a' });
    const cyclic = resolveOriginChannel({ kind: 'im', continuedFromTurnId: 'cyc-a' }, store);
    assert.equal(cyclic.cycleDetected, true);

    const cyclicBatch = resolveBatchReplyChannel(
      [{ workId: 'w-cyc', originChannel: { kind: 'im', continuedFromTurnId: 'cyc-a' } }],
      store,
    );
    assert.equal(cyclicBatch.destination, 'desktop');
    assert.equal(cyclicBatch.failedClosedToDesktop, true);
  });

  it('routes batch replies to IM only when all tasks share the exact IM chat and preserves sourceMessageId only when identical', () => {
    const sameSource = resolveBatchReplyChannel([
      {
        workId: 'w1',
        originChannel: { kind: 'im', provider: 'slack', chatId: 'C1', threadId: 'T1', sourceMessageId: 'M1' },
      },
      {
        workId: 'w2',
        originChannel: { kind: 'im', provider: 'slack', chatId: 'C1', threadId: 'T1', sourceMessageId: 'M1' },
      },
    ]);
    assert.equal(sameSource.destination, 'im');
    assert.equal(sameSource.failedClosedToDesktop, false);
    assert.equal(sameSource.quoteSourceMessageId, 'M1');

    const diffSource = resolveBatchReplyChannel([
      {
        workId: 'w1',
        originChannel: { kind: 'im', provider: 'slack', chatId: 'C1', threadId: 'T1', sourceMessageId: 'M1' },
      },
      {
        workId: 'w2',
        originChannel: { kind: 'im', provider: 'slack', chatId: 'C1', threadId: 'T1', sourceMessageId: 'M2' },
      },
    ]);
    assert.equal(diffSource.destination, 'im');
    assert.equal(diffSource.quoteSourceMessageId, undefined);

    const mixedChats = resolveBatchReplyChannel([
      { workId: 'w1', originChannel: { kind: 'im', provider: 'slack', chatId: 'C1' } },
      { workId: 'w2', originChannel: { kind: 'im', provider: 'slack', chatId: 'C2' } },
    ]);
    assert.equal(mixedChats.destination, 'desktop');
    assert.equal(mixedChats.failedClosedToDesktop, true);

    const mixedDesktop = resolveBatchReplyChannel([
      { workId: 'w1', originChannel: { kind: 'im', provider: 'slack', chatId: 'C1' } },
      { workId: 'w2', originChannel: { kind: 'desktop' } },
    ]);
    assert.equal(mixedDesktop.destination, 'desktop');
    assert.equal(mixedDesktop.failedClosedToDesktop, true);

    const incompleteIm = resolveBatchReplyChannel([
      { workId: 'w1', originChannel: { kind: 'im', provider: 'slack' } },
    ]);
    assert.equal(incompleteIm.destination, 'desktop');
    assert.equal(incompleteIm.failedClosedToDesktop, true);

    // R1-M4: cyclic node carrying complete IM fields still fails closed to Desktop.
    const store = new InMemoryOriginChannelStore();
    store.setTurnOrigin('cyc-im-a', { kind: 'im', provider: 'slack', chatId: 'C1', continuedFromTurnId: 'cyc-im-b' });
    store.setTurnOrigin('cyc-im-b', { kind: 'im', provider: 'slack', chatId: 'C1', continuedFromTurnId: 'cyc-im-a' });
    const cycImBatch = resolveBatchReplyChannel(
      [{ workId: 'w-cyc-im', originChannel: { kind: 'im', provider: 'slack', chatId: 'C1', continuedFromTurnId: 'cyc-im-a' } }],
      store,
    );
    assert.equal(cycImBatch.destination, 'desktop');
    assert.equal(cycImBatch.failedClosedToDesktop, true);

    // R1-M4: chain exceeding MAX_ORIGIN_CHAIN_DEPTH fails closed to Desktop.
    for (let i = 0; i <= 70; i += 1) {
      store.setTurnOrigin(`deep-${i}`, {
        kind: 'im',
        provider: 'slack',
        chatId: 'C-deep',
        continuedFromTurnId: `deep-${i + 1}`,
      });
    }
    const deepBatch = resolveBatchReplyChannel(
      [{ workId: 'w-deep', originChannel: { kind: 'im', provider: 'slack', chatId: 'C-deep', continuedFromTurnId: 'deep-0' } }],
      store,
    );
    assert.equal(deepBatch.destination, 'desktop');
    assert.equal(deepBatch.failedClosedToDesktop, true);

    // R1-M4: incomplete parent must not overwrite a complete child IM origin.
    store.setTurnOrigin('incomplete-parent', { kind: 'im' });
    const preserved = resolveOriginChannel(
      { kind: 'im', provider: 'slack', chatId: 'C-child', continuedFromTurnId: 'incomplete-parent' },
      store,
    );
    assert.equal(preserved.channel.provider, 'slack');
    assert.equal(preserved.channel.chatId, 'C-child');
  });
});
