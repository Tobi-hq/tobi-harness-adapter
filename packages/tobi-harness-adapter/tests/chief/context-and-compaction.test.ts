import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  estimateTokens as estimateWorkerTokens,
  hashFrozenPrefix,
} from '../../src/worker/frozen-prefix.js';
import {
  COMPACTION_SOFT_RATIO,
  DeliveryLedger,
  MAX_MAP_TOKENS,
  MAX_PINNED_ADR_TOKENS,
  assembleFrozenPrefix,
  assembleMatterBrief,
  assembleStatusBlock,
  beginSegmentCompaction,
  commitSegmentCompaction,
  createAuthoredMessage,
  estimateTokens,
  isHumanAuthored,
  readArchivedTranscript,
  recordSessionRewind,
  shouldTriggerCompaction,
  sliceWorkerReport,
} from '../../src/chief/index.js';
import type { CompactionSessionState } from '../../src/chief/index.js';

function makeBigReportWithMiddleError(): string {
  const headLines = Array.from({ length: 140 }, (_, i) => `HEAD_LOG_LINE_${i}: starting phase alpha step ${i} ok`);
  const middleNoiseBefore = Array.from({ length: 200 }, (_, i) => `MID_NOISE_A_${i}: verbose build output line ${i}`);
  const errorBlock = [
    'AssertionError [ERR_ASSERTION]: Expected token count <= 3000',
    '    at verifyEnvelope (/repo/src/chief/org-ptc-envelope.ts:88:12)',
    '    at runCheck (/repo/src/chief/runner.ts:44:7)',
    '  Expected: 3000',
    '  Received: 4120',
    'TypeError: Cannot read properties of undefined (reading "anchorRev")',
    '    at claimVerdict (/repo/src/chief/verdict-gate.ts:210:15)',
  ];
  const middleNoiseAfter = Array.from({ length: 200 }, (_, i) => `MID_NOISE_B_${i}: verbose teardown output line ${i}`);
  const tailLines = Array.from({ length: 140 }, (_, i) => `TAIL_LOG_LINE_${i}: completed summary step ${i}`);
  return [
    ...headLines,
    ...middleNoiseBefore,
    ...errorBlock,
    ...middleNoiseAfter,
    ...tailLines,
  ].join('\n');
}

describe('report-slicer', () => {
  it('aligns estimateTokens with worker UTF-8/wide-codepoint counting (R3-L3)', () => {
    for (const sample of ['', 'hello world', '你好世界', '안녕하세요', 'hi 🚀', 'ａｂｃ']) {
      assert.equal(estimateTokens(sample), estimateWorkerTokens(sample), `mismatch on ${JSON.stringify(sample)}`);
    }
    assert.equal(estimateTokens('안녕하세요'), 5);
    assert.equal(estimateTokens('hi 🚀'), 2);
  });

  it('passes reports <= 4,000 tokens intact and slices larger reports preserving head + errorFrames + tail', () => {
    const small = 'ok: tests passed\n'.repeat(20);
    const smallSlice = sliceWorkerReport(small);
    assert.equal(smallSlice.truncated, false);
    assert.equal(smallSlice.combined, small);

    const big = makeBigReportWithMiddleError();
    assert.ok(estimateTokens(big) > 4_000);

    const sliced = sliceWorkerReport(big, { archivePointer: 'archive://run-77' });
    assert.equal(sliced.truncated, true);
    assert.ok(estimateTokens(sliced.head) <= 800);
    assert.ok(estimateTokens(sliced.errorFrames) <= 400);
    assert.ok(estimateTokens(sliced.tail) <= 800);
    assert.match(sliced.errorFrames, /AssertionError/);
    assert.match(sliced.errorFrames, /TypeError/);
    assert.match(sliced.errorFrames, /org-ptc-envelope\.ts:88:12/);
    assert.match(sliced.combined, /HEAD_LOG_LINE_0/);
    assert.match(sliced.combined, /TAIL_LOG_LINE_139/);
    assert.match(sliced.combined, /archive:\/\/run-77/);
  });

  it('preserves distinct Python tracebacks and bottom exception line (R1-L6)', () => {
    const head = Array.from({ length: 140 }, (_, i) => `HEAD_LINE_${i}: starting phase alpha build step ${i} ok`);
    const midBefore = Array.from({ length: 200 }, (_, i) => `NOISE_A_${i}: verbose intermediate build output line ${i}`);
    const pyTrace1 = [
      'Traceback (most recent call last):',
      ...Array.from({ length: 20 }, (_, i) => `  File "/app/mod_${i}.py", line ${i + 1}, in fn_${i}`),
      'KeyError: "session_token"',
    ];
    const pyTrace2 = [
      'Traceback (most recent call last):',
      '  File "/app/db.py", line 42, in connect',
      'TimeoutError: connection timed out',
    ];
    const midAfter = Array.from({ length: 200 }, (_, i) => `NOISE_B_${i}: verbose intermediate teardown output line ${i}`);
    const tail = Array.from({ length: 140 }, (_, i) => `TAIL_LINE_${i}: completed summary report step ${i} ok`);
    const report = [...head, ...midBefore, ...pyTrace1, ...pyTrace2, ...midAfter, ...tail].join('\n');

    const sliced = sliceWorkerReport(report, { archivePointer: 'archive://py-1' });
    assert.equal(sliced.truncated, true);
    assert.match(sliced.errorFrames, /KeyError: "session_token"/);
    assert.match(sliced.errorFrames, /TimeoutError: connection timed out/);
  });
});

describe('compaction-cas', () => {
  it('uses L_soft = 0.6 * L_max, tracks producer authorship, excludes .tobi-collab/ records, and commits live tail + new deltas', async () => {
    assert.equal(COMPACTION_SOFT_RATIO, 0.6);
    assert.equal(shouldTriggerCompaction(59_999, 100_000), false);
    assert.equal(shouldTriggerCompaction(60_000, 100_000), true);

    const session: CompactionSessionState = {
      sessionId: 'sess-cas-1',
      historyRev: 3,
      rewindCount: 0,
      lastRewindAtMs: null,
      frozenPrefix: 'FROZEN_PREFIX_V1',
      messages: [
        createAuthoredMessage({ id: 'm1', role: 'user', content: 'Require strict CAS and inspect .tobi-collab/ layout', authorship: 'typed', turnId: 't1', timestampMs: 1 }),
        createAuthoredMessage({ id: 'm2', role: 'custom', content: 'delta seq=1', authorship: 'system', customType: 'collab_delta', timestampMs: 2 }),
        createAuthoredMessage({ id: 'm3', role: 'user', content: 'auto picked', authorship: 'questionnaire_answer', metadata: { autoSelected: true }, timestampMs: 3 }),
        createAuthoredMessage({ id: 'm4', role: 'assistant', content: 'worker report summary', authorship: 'report', timestampMs: 4 }),
        createAuthoredMessage({ id: 'm-meta', role: 'custom', content: 'OLD_FROZEN', authorship: 'system', customType: 'frozen_prefix', timestampMs: 0 }),
      ],
      collabLedger: [
        {
          id: 'd1',
          seq: 1,
          kind: 'CONTRACT_UPDATE',
          breaking: false,
          trust: 'harness',
          summary: 'old contract',
          payload: {},
          estimatedTokens: 10,
          requiresAck: false,
          createdAt: '2026-12-27T06:00:00Z',
        },
      ],
    };

    assert.equal(isHumanAuthored(session.messages[0]!), true);
    assert.equal(isHumanAuthored(session.messages[2]!), false); // autoSelected excluded
    assert.equal(isHumanAuthored(session.messages[3]!), false);

    const begin = beginSegmentCompaction(session, { cutIndex: 5, nowMs: 100 });
    assert.equal(begin.excludedCollabCount, 1);
    assert.equal(begin.excludedMetaCount, 1);
    assert.deepEqual(begin.watermark, {
      baseHistoryRev: 3,
      cutIndex: 5,
      collabLedgerWatermark: 1,
      createdAtMs: 100,
      rewindCountAtStart: 0,
    });
    // R1-H3: typed message merely mentioning .tobi-collab/ stays in humanRequirementIds.
    assert.deepEqual(begin.humanRequirementIds, ['m1']);
    assert.ok(begin.nonHumanRecordIds.includes('m3'));
    assert.ok(begin.nonHumanRecordIds.includes('m4'));

    // Append live tail turn AND new .tobi-collab/ delta while background compaction runs.
    session.messages.push(
      createAuthoredMessage({ id: 'm5', role: 'user', content: 'Live tail note', authorship: 'typed', turnId: 't2', timestampMs: 150 }),
    );
    session.collabLedger.push({
      id: 'd2',
      seq: 2,
      kind: 'ESCALATE_HUMAN',
      breaking: true,
      trust: 'harness',
      summary: 'Need approval on API break',
      payload: {},
      estimatedTokens: 15,
      requiresAck: true,
      createdAt: '2026-12-27T06:01:00Z',
    });

    const result = await commitSegmentCompaction(
      session,
      {
        snapshotId: 'snap-1',
        sessionId: session.sessionId,
        watermark: begin.watermark,
        summaryText: 'Summary of turns 0..4',
        discussedItems: ['maybe rename API'],
        decidedItems: ['keep CAS atomic'],
        openQuestions: ['choose timeout?'],
        pinnedRulesTokens: 20,
        openQuestionsTokens: 10,
      },
      { rewindCountAtStart: begin.rewindCountAtStart, nowMs: 200 },
    );

    assert.equal(result.committed, true);
    assert.equal(result.newHistoryRev, 4);
    assert.equal(result.retainedTailCount, 1);
    assert.equal(result.injectedDeltaCount, 1);
    assert.equal(session.messages[0]?.customType, 'frozen_prefix');
    assert.equal(session.messages[1]?.customType, 'segment_summary');
    assert.equal(session.messages[2]?.id, 'm5');
    assert.equal(session.messages[3]?.customType, 'collab_delta_block');
    assert.match(session.messages[3]?.content ?? '', /Need approval on API break/);
  });

  it('discards stale background summaries on rewind or baseHistoryRev mismatch', async () => {
    const session: CompactionSessionState = {
      sessionId: 'sess-cas-2',
      historyRev: 5,
      rewindCount: 0,
      lastRewindAtMs: null,
      frozenPrefix: 'PREFIX',
      messages: [
        createAuthoredMessage({ id: 'm1', role: 'user', content: 'one', authorship: 'typed', timestampMs: 1 }),
        createAuthoredMessage({ id: 'm2', role: 'user', content: 'two', authorship: 'typed', timestampMs: 2 }),
      ],
      collabLedger: [],
    };

    const begin = beginSegmentCompaction(session, { cutIndex: 2, nowMs: 100 });
    recordSessionRewind(session, [session.messages[0]!], 100); // same ms tie-break!

    // R1-M5(a): no options.rewindCountAtStart needed — carried directly on watermark.
    const res = await commitSegmentCompaction(
      session,
      {
        snapshotId: 'snap-stale',
        sessionId: session.sessionId,
        watermark: begin.watermark,
        summaryText: 'stale',
        discussedItems: [],
        decidedItems: [],
        openQuestions: [],
        pinnedRulesTokens: 0,
        openQuestionsTokens: 0,
      },
      { nowMs: 110 },
    );
    assert.equal(res.committed, false);
    assert.equal(res.reason, 'rewind_occurred');
  });

  it('enforces monotonic delivery_id idempotency (deliveredAt === null) for Decision Cards / Morning Briefs', () => {
    const ledger = new DeliveryLedger();
    const r1 = ledger.register({ cardId: 'card-1', kind: 'decision_card' });
    const r2 = ledger.register({ cardId: 'card-2', kind: 'morning_brief' });
    assert.ok(r1.deliveryId < r2.deliveryId);
    assert.equal(ledger.getUndelivered().length, 2);

    const firstMark = ledger.markDelivered(r1.deliveryId, '2026-12-27T07:00:00Z');
    const secondMark = ledger.markDelivered(r1.deliveryId, '2026-12-27T08:00:00Z');
    assert.equal(firstMark?.deliveredAt, '2026-12-27T07:00:00Z');
    assert.equal(secondMark?.deliveredAt, '2026-12-27T07:00:00Z');

    assert.deepEqual(
      ledger.getUndelivered().map((r) => r.deliveryId),
      [r2.deliveryId],
    );

    // R1-M5(c): explicit numeric ID advances nextSeq and toJSON/fromJSON round-trips.
    const explicit = ledger.register({ deliveryId: 'dlv-000010', cardId: 'card-10', kind: 'decision_card' });
    assert.equal(explicit.deliveryId, 'dlv-000010');
    assert.equal(ledger.allocateDeliveryId(), 'dlv-000011');

    const restored = DeliveryLedger.fromJSON(ledger.toJSON());
    assert.equal(restored.allocateDeliveryId(), 'dlv-000012');
    assert.equal(restored.getRecord(r1.deliveryId)?.deliveredAt, '2026-12-27T07:00:00Z');
  });

  it('pulls surrounding +-neighborWindow logical turnId turns when reading archived transcripts (R1-L7)', () => {
    const transcript = [
      createAuthoredMessage({ id: 't0a', role: 'user', content: 'Context setup A', authorship: 'typed', turnId: 'turn-0' }),
      createAuthoredMessage({ id: 't0b', role: 'assistant', content: 'Context setup B', authorship: 'system', turnId: 'turn-0' }),
      createAuthoredMessage({ id: 't1', role: 'assistant', content: 'Proposal: use REST polling', authorship: 'system', turnId: 'turn-1' }),
      createAuthoredMessage({ id: 't2a', role: 'user', content: 'REVERSAL: actually use WebSockets instead', authorship: 'typed', turnId: 'turn-2' }),
      createAuthoredMessage({ id: 't2b', role: 'assistant', content: 'Acknowledged reversal', authorship: 'system', turnId: 'turn-2' }),
      createAuthoredMessage({ id: 't3', role: 'assistant', content: 'Confirmed WebSockets', authorship: 'system', turnId: 'turn-3' }),
    ];

    const slice = readArchivedTranscript(transcript, { query: 'REST polling', neighborWindow: 1 });
    assert.deepEqual(slice.anchorIndices, [2]);
    assert.deepEqual(
      slice.messages.map((m) => m.id),
      ['t0a', 't0b', 't1', 't2a', 't2b'],
    );
  });
});

describe('prompt-assembler', () => {
  it('caps map.json and human_pinned ADRs at 800 tokens each and guarantees 70% rules / 30% open-questions floor', () => {
    const hugeMap = { nodes: Array.from({ length: 400 }, (_, i) => `module_${i}_path_entry`) };
    const hugeAdrs = Array.from({ length: 300 }, (_, i) => `ADR-${i}: keep invariant number ${i} strictly enforced across packages`);

    const assembled = assembleFrozenPrefix({
      windowId: 'win-1',
      personaPrompt: 'You are Chief of Staff.',
      mapJson: hugeMap,
      pinnedAdrs: hugeAdrs,
      matterBrief: {
        budgetTokens: 400,
        decidedRules: Array.from({ length: 60 }, (_, i) => `Rule ${i}: enforce strict boundary check #${i}`),
        openQuestions: Array.from({ length: 20 }, (_, i) => `Question ${i}: approve rollout window #${i}?`),
        discussedItems: ['Explored caching alternative X'],
      },
    });

    assert.ok(assembled.mapTokens <= MAX_MAP_TOKENS);
    assert.ok(assembled.pinnedAdrTokens <= MAX_PINNED_ADR_TOKENS);
    // R1-H4: truncated map.json must remain valid JSON with truncation marker.
    const parsedMap = JSON.parse(assembled.prefix.mapSummary) as Record<string, unknown>;
    assert.equal(parsedMap['truncated'], true);
    assert.ok(Array.isArray(parsedMap['nodes']));
    assert.ok((parsedMap['omittedEntries'] as number) > 0);
    // R1-H4: truncated pinnedAdrs string must stay on whole-line boundaries.
    for (const line of assembled.prefix.pinnedAdrs.split('\n')) {
      assert.match(line, /^- ADR-\d+: keep invariant number \d+ strictly enforced across packages$/);
    }
    assert.ok(assembled.matterBrief.rulesTokens <= 280); // 70% of 400
    assert.equal(assembled.matterBrief.openQuestionsFloorTokens, 120); // 30% of 400
    assert.ok(assembled.matterBrief.includedOpenQuestionCount > 0);
    assert.match(assembled.prefix.personaPrompt, /## Decided \(Binding Rules\)/);
    assert.match(assembled.prefix.personaPrompt, /## Open Questions \(Pending Human Decision\)/);
    assert.match(assembled.prefix.hash, /^[a-f0-9]{64}$/);
    // R1-M2: hash matches Worker's hashFrozenPrefix byte-for-byte.
    assert.equal(assembled.prefix.hash, hashFrozenPrefix(assembled.prefix));

    const withSlack = assembleMatterBrief({
      budgetTokens: 300,
      decidedRules: ['Rule A'],
      openQuestions: ['Question A?'],
      discussedItems: ['Casual brainstorm'],
    });
    assert.match(withSlack.rendered, /## Discussed \(Non-Binding Exploration\)/);
  });

  it('orders Turn-Start Status Block strictly P1 -> P2 (60s rate-limited + sliced) -> P3', () => {
    const bigReport = makeBigReportWithMiddleError();

    const throttled = assembleStatusBlock({
      nowMs: 120_000,
      lastCompletionBatchAtMs: 100_000, // only 20s elapsed (< 60s)
      priority1Alerts: [
        { kind: 'escalate_human', id: 'esc-delivered', summary: 'old', delivered: true },
        { kind: 'escalate_human', id: 'esc-open', summary: 'need human choice', delivered: false },
        { kind: 'tamper_detected', id: 'tmp-1', summary: 'protected path modified' },
        { kind: 'proven_failure', id: 'pf-1', summary: 'probe failed' },
        { kind: 'contract_propose', id: 'cp-1', summary: 'new API field' },
      ],
      completions: [
        { workId: 'w-1', workerId: 'wk-1', rawReport: bigReport, archivePointer: 'archive://w1', completedAtMs: 115_000 },
      ],
      counters: { running: 3, stalled: 1, queued: 2 },
    });

    assert.equal(throttled.throttledCount, 1);
    assert.deepEqual(
      throttled.items.map((it) => `${it.priority}:${it.id}`),
      ['1:esc-open', '1:tmp-1', '1:pf-1', '1:cp-1', '3:worker-counters'],
    );

    const flushed = assembleStatusBlock({
      nowMs: 170_000,
      lastCompletionBatchAtMs: 100_000, // 70s elapsed (>= 60s)
      priority1Alerts: [
        { kind: 'tamper_detected', id: 'tmp-1', summary: 'protected path modified' },
      ],
      completions: [
        { workId: 'w-1', workerId: 'wk-1', rawReport: bigReport, archivePointer: 'archive://w1', completedAtMs: 115_000 },
      ],
      counters: { running: 2, stalled: 0 },
    });

    assert.equal(flushed.throttledCount, 0);
    assert.deepEqual(
      flushed.items.map((it) => `${it.priority}:${it.id}`),
      ['1:tmp-1', '2:w-1', '3:worker-counters'],
    );
    assert.match(flushed.rendered, /AssertionError/);
    assert.match(flushed.rendered, /archive:\/\/w1/);
  });
});
