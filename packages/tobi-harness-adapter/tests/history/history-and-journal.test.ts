import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  appendHistoryMessage,
  applyForkPlan,
  applyRewindPlan,
  createHistoryProjection,
  InMemoryHistoryStore,
  planFork,
  planRewind,
} from '../../src/history/projection.js';
import {
  TwoPhaseRewindJournal,
  type TobifsJournalAdapter,
} from '../../src/history/rewind-journal.js';
import type { HistoryMessage } from '../../src/types/collab.js';
import { isTobiAdapterError } from '../../src/types/errors.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function msg(id: string, role: HistoryMessage['role'], content: string, extra: Partial<HistoryMessage> = {}): HistoryMessage {
  return {
    id,
    role,
    content,
    timestampMs: Date.now(),
    ...extra,
  };
}

function makeFakeTobifs(overrides: Partial<TobifsJournalAdapter> = {}): {
  adapter: TobifsJournalAdapter;
  calls: string[];
} {
  const calls: string[] = [];
  const adapter: TobifsJournalAdapter = {
    async undo(txId, sourceRev, targetRev) {
      calls.push(`undo:${txId}:${sourceRev}->${targetRev ?? 'auto'}`);
      if (overrides.undo) return overrides.undo(txId, sourceRev, targetRev);
      return { opId: `op-undo-${txId}`, restoredRev: targetRev ?? 'rev-1' };
    },
    async compensateUndo(txId, opId, sourceRev) {
      calls.push(`compensateUndo:${txId}:${opId}:${sourceRev}`);
      if (overrides.compensateUndo) return overrides.compensateUndo(txId, opId, sourceRev);
    },
    async spawn(txId, sourceRev, forkSessionId) {
      calls.push(`spawn:${txId}:${sourceRev}:${forkSessionId}`);
      if (overrides.spawn) return overrides.spawn(txId, sourceRev, forkSessionId);
      return { opId: `op-spawn-${txId}`, workspacePath: `/tmp/ws-${forkSessionId}`, headRev: sourceRev };
    },
    async compensateSpawn(txId, opId) {
      calls.push(`compensateSpawn:${txId}:${opId}`);
      if (overrides.compensateSpawn) return overrides.compensateSpawn(txId, opId);
    },
  };
  return { adapter, calls };
}

describe('HistoryProjection & TwoPhaseRewindJournal', () => {
  it('maintains immutable HistoryProjection snapshots with visibility and compaction guards', () => {
    const initial = createHistoryProjection(
      'sess-1',
      [
        msg('m1', 'user', 'hello', { authorship: 'typed' }),
        msg('m2', 'custom', 'hidden-meta', { hidden: true }),
        msg('m3', 'assistant', 'calling tool', { toolCallId: 'tc-1' }),
        msg('m4', 'toolResult', 'done', { toolCallId: 'tc-1' }),
      ],
      2,
    );

    assert.equal(Object.isFrozen(initial), true);
    assert.equal(Object.isFrozen(initial.messages), true);
    assert.equal(initial.visibleMessages.length, 3);
    assert.deepEqual(initial.toolCallIds, ['tc-1']);

    const extended = appendHistoryMessage(initial, msg('m5', 'assistant', 'final'));
    assert.equal(initial.messages.length, 4);
    assert.equal(extended.messages.length, 5);
    assert.equal(extended.rev, 1);

    // Rewinding before compaction boundary requires explicit opt-in.
    assert.throws(
      () => planRewind(extended, 'm1'),
      (err) => isTobiAdapterError(err, 'REWIND_JOURNAL_CONFLICT'),
    );

    const rewindPlan = planRewind(extended, 'm3');
    assert.equal(rewindPlan.removedMessages.length, 2);
    assert.deepEqual(rewindPlan.affectedToolCallIds, ['tc-1']);

    const rewound = applyRewindPlan(extended, rewindPlan);
    assert.equal(rewound.messages.length, 3);
    assert.equal(rewound.rev, 2);

    // Stale baseRev rejected.
    assert.throws(
      () => applyRewindPlan(rewound, rewindPlan),
      (err) => isTobiAdapterError(err, 'REWIND_JOURNAL_CONFLICT'),
    );

    const forkPlan = planFork(extended, 'm3', 'sess-fork');
    const forked = applyForkPlan(forkPlan);
    assert.equal(forked.sessionId, 'sess-fork');
    assert.equal(forked.rev, 0);
    assert.equal(forked.messages.length, 3);
  });

  it('commits two-phase rewind & fork cleanly and persists journal entries', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tobi-journal-'));
    tempDirs.push(dir);
    const journalPath = path.join(dir, 'rewind-journal.jsonl');

    const store = new InMemoryHistoryStore();
    store.setProjection(
      createHistoryProjection('s1', [
        msg('m1', 'user', 'step 1'),
        msg('m2', 'assistant', 'step 2'),
        msg('m3', 'user', 'step 3'),
      ]),
    );
    const { adapter: tobifs, calls } = makeFakeTobifs();
    const journal = new TwoPhaseRewindJournal({ journalPath, historyStore: store, tobifs });

    const rw = await journal.executeRewind({
      sessionId: 's1',
      targetMessageId: 'm2',
      sourceRev: 'rev-3',
      targetRev: 'rev-2',
      txId: 'tx-rw-1',
    });
    assert.equal(rw.entry.phase, 'committed');
    assert.equal(store.getProjection('s1')?.messages.length, 2);
    assert.equal(rw.undo.restoredRev, 'rev-2');

    const fk = await journal.executeFork({
      sourceSessionId: 's1',
      newSessionId: 's1-branch',
      targetMessageId: 'm1',
      sourceRev: 'rev-2',
      txId: 'tx-fk-1',
    });
    assert.equal(fk.entry.phase, 'committed');
    assert.equal(store.getProjection('s1-branch')?.messages.length, 1);
    assert.equal(calls.length, 2);

    const entries = await journal.loadEntries();
    assert.equal(entries.length, 2);
    assert.equal(entries.every((e) => e.phase === 'committed'), true);

    await journal.compact();
    const compactedRaw = (await readFile(journalPath, 'utf8')).trim().split('\n');
    assert.equal(compactedRaw.length, 2);
  });

  it('compensates history when tobifs.undo or tobifs.spawn fails (zero divergence)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tobi-journal-fail-'));
    tempDirs.push(dir);
    const journalPath = path.join(dir, 'rewind-journal.jsonl');

    const store = new InMemoryHistoryStore();
    const orig = createHistoryProjection('s1', [
      msg('m1', 'user', 'a'),
      msg('m2', 'assistant', 'b'),
      msg('m3', 'user', 'c'),
    ]);
    store.setProjection(orig);

    const { adapter: failingTobifs } = makeFakeTobifs({
      async undo() {
        throw new Error('tobifs disk full');
      },
      async spawn() {
        throw new Error('tobifs spawn failed');
      },
    });
    const journal = new TwoPhaseRewindJournal({
      journalPath,
      historyStore: store,
      tobifs: failingTobifs,
    });

    await assert.rejects(
      () =>
        journal.executeRewind({
          sessionId: 's1',
          targetMessageId: 'm1',
          sourceRev: 'rev-3',
          txId: 'tx-rw-fail',
        }),
      /tobifs disk full/,
    );
    // History MUST be restored to exact pre-rewind state.
    assert.deepEqual(store.getProjection('s1'), orig);

    await assert.rejects(
      () =>
        journal.executeFork({
          sourceSessionId: 's1',
          newSessionId: 's1-ghost',
          targetMessageId: 'm2',
          sourceRev: 'rev-3',
          txId: 'tx-fk-fail',
        }),
      /tobifs spawn failed/,
    );
    // Forked session MUST be rolled back/deleted.
    assert.equal(store.getProjection('s1-ghost'), undefined);

    const entries = await journal.loadEntries();
    assert.equal(entries.find((e) => e.txId === 'tx-rw-fail')?.phase, 'compensated');
    assert.equal(entries.find((e) => e.txId === 'tx-fk-fail')?.phase, 'compensated');
  });

  it('recovers pending crashed entries (prepared, history_committed, fs_committed, compensating, torn line)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tobi-journal-crash-'));
    tempDirs.push(dir);
    const journalPath = path.join(dir, 'rewind-journal.jsonl');

    const preSnapshot = createHistoryProjection('s-crash', [
      msg('m1', 'user', 'keep-1'),
      msg('m2', 'assistant', 'keep-2'),
    ]);
    const store = new InMemoryHistoryStore();
    // Simulate post-history_committed state where rewind already truncated history before crash.
    store.setProjection(createHistoryProjection('s-crash', [msg('m1', 'user', 'keep-1')]));
    // Simulate orphaned fork history created before crash.
    store.setProjection(createHistoryProjection('s-fork-orphan', [msg('m1', 'user', 'keep-1')]));

    const now = new Date().toISOString();
    const lines = [
      JSON.stringify({
        txId: 'tx-prep',
        sessionId: 's-other',
        operation: 'rewind',
        phase: 'prepared',
        targetMessageId: 'm1',
        sourceRev: 'r1',
        createdAt: now,
        updatedAt: now,
      }),
      JSON.stringify({
        txId: 'tx-hist',
        sessionId: 's-crash',
        operation: 'rewind',
        phase: 'history_committed',
        targetMessageId: 'm1',
        sourceRev: 'r2',
        createdAt: now,
        updatedAt: now,
        preRewindSnapshot: preSnapshot,
      }),
      JSON.stringify({
        txId: 'tx-fs',
        sessionId: 's-done',
        operation: 'rewind',
        phase: 'fs_committed',
        targetMessageId: 'm1',
        sourceRev: 'r3',
        targetRev: 'r2',
        tobifsOpId: 'op-3',
        createdAt: now,
        updatedAt: now,
      }),
      JSON.stringify({
        txId: 'tx-comp',
        sessionId: 's-src',
        operation: 'fork',
        phase: 'compensating',
        targetMessageId: 'm1',
        sourceRev: 'r4',
        tobifsOpId: 'op-spawn-4',
        forkSessionId: 's-fork-orphan',
        createdAt: now,
        updatedAt: now,
      }),
      // Torn trailing line from abrupt power loss
      '{"txId":"tx-torn","phase":"prepa',
    ];
    await writeFile(journalPath, lines.join('\n') + '\n', 'utf8');

    const { adapter: tobifs, calls } = makeFakeTobifs();
    const journal = new TwoPhaseRewindJournal({ journalPath, historyStore: store, tobifs });

    const report = await journal.recoverPending();
    assert.deepEqual(report.failed, []);
    assert.deepEqual(report.committed, ['tx-fs']);
    assert.deepEqual([...report.compensated].sort(), ['tx-comp', 'tx-hist', 'tx-prep']);

    // s-crash restored to preSnapshot; s-fork-orphan removed; tobifs spawn compensated.
    assert.equal(store.getProjection('s-crash')?.messages.length, 2);
    assert.equal(store.getProjection('s-fork-orphan'), undefined);
    assert.ok(calls.includes('compensateSpawn:tx-comp:op-spawn-4'));

    // Re-running recovery is a no-op.
    const secondRun = await journal.recoverPending();
    assert.equal(secondRun.recovered.length, 0);
  });

  it('compensates tobifs.undo and tobifs.spawn when persisting fs_committed fails after FS mutation (R1-S1)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tobi-journal-fsfail-'));
    tempDirs.push(dir);
    const journalPath = path.join(dir, 'rewind-journal.jsonl');

    const store = new InMemoryHistoryStore();
    const orig = createHistoryProjection('s1', [
      msg('m1', 'user', 'a'),
      msg('m2', 'assistant', 'b'),
    ]);
    store.setProjection(orig);

    const { adapter: tobifs, calls } = makeFakeTobifs();
    const journal = new TwoPhaseRewindJournal({ journalPath, historyStore: store, tobifs });

    // Monkey-patch transition to simulate disk-full / fsync failure specifically on `fs_committed`.
    const jInternal = journal as unknown as {
      transition: (prev: unknown, phase: string, patch?: Record<string, unknown>) => Promise<unknown>;
    };
    const origTransition = jInternal.transition.bind(journal);
    jInternal.transition = async (
      prev: unknown,
      phase: string,
      patch?: Record<string, unknown>,
    ) => {
      if (phase === 'fs_committed') {
        throw new Error('ENOSPC writing fs_committed');
      }
      return origTransition(prev, phase, patch);
    };

    await assert.rejects(
      () =>
        journal.executeRewind({
          sessionId: 's1',
          targetMessageId: 'm1',
          sourceRev: 'rev-2',
          txId: 'tx-rw-fsfail',
        }),
      /ENOSPC writing fs_committed/,
    );
    assert.deepEqual(store.getProjection('s1'), orig);
    assert.ok(calls.includes('compensateUndo:tx-rw-fsfail:op-undo-tx-rw-fsfail:rev-2'));

    await assert.rejects(
      () =>
        journal.executeFork({
          sourceSessionId: 's1',
          newSessionId: 's1-fork-fail',
          targetMessageId: 'm1',
          sourceRev: 'rev-2',
          txId: 'tx-fk-fsfail',
        }),
      /ENOSPC writing fs_committed/,
    );
    assert.equal(store.getProjection('s1-fork-fail'), undefined);
    assert.ok(calls.includes('compensateSpawn:tx-fk-fsfail:op-spawn-tx-fk-fsfail'));

    const entries = await journal.loadEntries();
    assert.equal(entries.find((e) => e.txId === 'tx-rw-fsfail')?.phase, 'compensated');
    assert.equal(entries.find((e) => e.txId === 'tx-rw-fsfail')?.tobifsOpId, 'op-undo-tx-rw-fsfail');
    assert.equal(entries.find((e) => e.txId === 'tx-fk-fsfail')?.phase, 'compensated');
    assert.equal(entries.find((e) => e.txId === 'tx-fk-fsfail')?.tobifsOpId, 'op-spawn-tx-fk-fsfail');
  });

  it('rejects mid-file JSONL corruption instead of silently rolling back committed txs (R1-S8)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tobi-journal-corrupt-'));
    tempDirs.push(dir);
    const journalPath = path.join(dir, 'rewind-journal.jsonl');
    const now = new Date().toISOString();

    const lines = [
      JSON.stringify({
        txId: 'tx-1',
        sessionId: 's1',
        operation: 'rewind',
        phase: 'history_committed',
        targetMessageId: 'm1',
        sourceRev: 'r1',
        createdAt: now,
        updatedAt: now,
      }),
      '{"txId":"tx-1","phase":"commit-CORRUPTED',
      JSON.stringify({
        txId: 'tx-2',
        sessionId: 's2',
        operation: 'rewind',
        phase: 'committed',
        targetMessageId: 'm2',
        sourceRev: 'r2',
        createdAt: now,
        updatedAt: now,
      }),
    ];
    await writeFile(journalPath, lines.join('\n') + '\n', 'utf8');

    const { adapter: tobifs } = makeFakeTobifs();
    const journal = new TwoPhaseRewindJournal({
      journalPath,
      historyStore: new InMemoryHistoryStore(),
      tobifs,
    });
    await assert.rejects(
      () => journal.recoverPending(),
      (err) => isTobiAdapterError(err, 'REWIND_JOURNAL_CONFLICT'),
    );
  });

  it('deep-freezes nested message metadata in HistoryProjection (R1-S12)', () => {
    const inputMeta: Record<string, unknown> = { nested: { tags: ['a', 'b'] } };
    const proj = createHistoryProjection('s-deep', [
      msg('m1', 'user', 'hello', { metadata: inputMeta }),
    ]);
    // Mutating caller object does not mutate projection.
    ((inputMeta.nested as { tags: string[] }).tags).push('mutated');
    const storedTags = (proj.messages[0].metadata as { nested: { tags: string[] } }).nested.tags;
    assert.deepEqual(storedTags, ['a', 'b']);
    assert.equal(Object.isFrozen(proj.messages[0].metadata), true);
    assert.equal(Object.isFrozen((proj.messages[0].metadata as { nested: object }).nested), true);
    assert.equal(Object.isFrozen(storedTags), true);
  });

  it('rolls back history when persisting history_committed fails in Phase 1b (R2-C1)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tobi-journal-hcfail-'));
    tempDirs.push(dir);
    const journalPath = path.join(dir, 'rewind-journal.jsonl');

    const store = new InMemoryHistoryStore();
    const orig = createHistoryProjection('s1', [
      msg('m1', 'user', 'a'),
      msg('m2', 'assistant', 'b'),
    ]);
    store.setProjection(orig);

    const { adapter: tobifs } = makeFakeTobifs();
    const journal = new TwoPhaseRewindJournal({ journalPath, historyStore: store, tobifs });

    const jInternal = journal as unknown as {
      transition: (prev: unknown, phase: string, patch?: Record<string, unknown>) => Promise<unknown>;
    };
    const origTransition = jInternal.transition.bind(journal);
    jInternal.transition = async (
      prev: unknown,
      phase: string,
      patch?: Record<string, unknown>,
    ) => {
      if (phase === 'history_committed') {
        throw new Error('DISK_IO_ON_HISTORY_COMMITTED');
      }
      return origTransition(prev, phase, patch);
    };

    await assert.rejects(
      () =>
        journal.executeRewind({
          sessionId: 's1',
          targetMessageId: 'm1',
          sourceRev: 'rev-2',
          txId: 'tx-rw-hcfail',
        }),
      /DISK_IO_ON_HISTORY_COMMITTED/,
    );
    assert.deepEqual(store.getProjection('s1'), orig);

    await assert.rejects(
      () =>
        journal.executeFork({
          sourceSessionId: 's1',
          newSessionId: 's1-fork-hc',
          targetMessageId: 'm1',
          sourceRev: 'rev-2',
          txId: 'tx-fk-hcfail',
        }),
      /DISK_IO_ON_HISTORY_COMMITTED/,
    );
    assert.equal(store.getProjection('s1-fork-hc'), undefined);
  });

  it('defers active in-flight sessions during recoverPending() and cleans torn tail before executeRewind() (R2-M1/R2-M9/R2-M10)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tobi-journal-race-'));
    tempDirs.push(dir);
    const journalPath = path.join(dir, 'rewind-journal.jsonl');

    // R2-M9: torn trailing line exists BEFORE executeRewind() without prior recoverPending().
    await writeFile(journalPath, '{"txId":"tx-torn","phase":"prepa\n', 'utf8');

    const store = new InMemoryHistoryStore();
    const orig = createHistoryProjection('s-live', [
      msg('m1', 'user', 'one'),
      msg('m2', 'assistant', 'two'),
    ]);
    store.setProjection(orig);

    let releaseUndo!: () => void;
    const undoGate = new Promise<void>((resolve) => {
      releaseUndo = resolve;
    });
    const { adapter: tobifs } = makeFakeTobifs({
      async undo(txId) {
        await undoGate;
        return { opId: `op-${txId}`, restoredRev: 'rev-1' };
      },
    });
    const journal = new TwoPhaseRewindJournal({ journalPath, historyStore: store, tobifs });

    const rewindPromise = journal.executeRewind({
      sessionId: 's-live',
      targetMessageId: 'm1',
      sourceRev: 'rev-2',
      txId: 'tx-inflight',
    });

    // Wait briefly so tx-inflight enters Phase 2 (`history_committed`, awaiting `tobifs.undo`).
    await new Promise((resolve) => setTimeout(resolve, 25));

    // R2-M1: Concurrent recoverPending() MUST NOT roll back tx-inflight!
    const midRecovery = await journal.recoverPending();
    assert.equal(midRecovery.recovered.length, 0);
    assert.equal(store.getProjection('s-live')?.messages.length, 1);

    releaseUndo();
    const rwResult = await rewindPromise;
    assert.equal(rwResult.entry.phase, 'committed');
    assert.equal(store.getProjection('s-live')?.messages.length, 1);

    // Journal remains clean and parseable with no mid-file torn line.
    const entries = await journal.loadEntries();
    assert.equal(entries.find((e) => e.txId === 'tx-inflight')?.phase, 'committed');

    // R2-M10: Even if persisting `compensating` fails after tobifs.undo throws, rollbackRewind still runs.
    const orig2 = createHistoryProjection('s-m10', [
      msg('a1', 'user', 'one'),
      msg('a2', 'assistant', 'two'),
    ]);
    store.setProjection(orig2);
    const { adapter: failUndo } = makeFakeTobifs({
      async undo() {
        throw new Error('UNDO_FAILED');
      },
    });
    const j2 = new TwoPhaseRewindJournal({
      journalPath: path.join(dir, 'm10.jsonl'),
      historyStore: store,
      tobifs: failUndo,
    });
    const j2Internal = j2 as unknown as {
      transition: (prev: unknown, phase: string, patch?: Record<string, unknown>) => Promise<unknown>;
    };
    const origJ2Transition = j2Internal.transition.bind(j2);
    j2Internal.transition = async (
      prev: unknown,
      phase: string,
      patch?: Record<string, unknown>,
    ) => {
      if (phase === 'compensating') {
        throw new Error('JOURNAL_WRITE_FAIL_ON_COMPENSATING');
      }
      return origJ2Transition(prev, phase, patch);
    };
    await assert.rejects(
      () =>
        j2.executeRewind({
          sessionId: 's-m10',
          targetMessageId: 'a1',
          sourceRev: 'rev-2',
          txId: 'tx-m10',
        }),
      /UNDO_FAILED/,
    );
    assert.deepEqual(store.getProjection('s-m10'), orig2);
  });
});
