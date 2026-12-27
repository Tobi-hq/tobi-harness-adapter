import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import * as path from 'node:path';
import type {
  HistoryProjection,
  RewindJournalEntry,
  RewindJournalPhase,
} from '../types/collab.js';
import { TobiAdapterError } from '../types/errors.js';
import {
  planFork,
  planRewind,
  type ForkPlan,
  type RewindPlan,
} from './projection.js';

export interface HistoryStoreAdapter {
  getProjection(sessionId: string): HistoryProjection | undefined | Promise<HistoryProjection | undefined>;
  commitRewind(txId: string, sessionId: string, plan: RewindPlan): Promise<HistoryProjection>;
  rollbackRewind(txId: string, sessionId: string, snapshot?: HistoryProjection): Promise<void>;
  commitFork(txId: string, newSessionId: string, plan: ForkPlan): Promise<HistoryProjection>;
  rollbackFork(txId: string, newSessionId: string): Promise<void>;
}

export interface TobifsUndoResult {
  readonly opId: string;
  readonly restoredRev: string;
}

export interface TobifsSpawnResult {
  readonly opId: string;
  readonly workspacePath: string;
  readonly headRev?: string;
}

export interface TobifsJournalAdapter {
  undo(txId: string, sourceRev: string, targetRev?: string): Promise<TobifsUndoResult>;
  compensateUndo(txId: string, opId: string, sourceRev: string): Promise<void>;
  spawn(txId: string, sourceRev: string, forkSessionId: string): Promise<TobifsSpawnResult>;
  compensateSpawn(txId: string, opId: string): Promise<void>;
}

export interface RewindJournalOptions {
  readonly journalPath: string;
  readonly historyStore: HistoryStoreAdapter;
  readonly tobifs: TobifsJournalAdapter;
}

export interface ExecuteRewindInput {
  readonly sessionId: string;
  readonly targetMessageId: string;
  readonly sourceRev: string;
  readonly targetRev?: string;
  readonly allowBeforeCompaction?: boolean;
  readonly inclusive?: boolean;
  readonly txId?: string;
}

export interface ExecuteRewindOutput {
  readonly txId: string;
  readonly entry: RewindJournalEntry;
  readonly projection: HistoryProjection;
  readonly undo: TobifsUndoResult;
}

export interface ExecuteForkInput {
  readonly sourceSessionId: string;
  readonly newSessionId: string;
  readonly targetMessageId: string;
  readonly sourceRev: string;
  readonly inclusive?: boolean;
  readonly txId?: string;
}

export interface ExecuteForkOutput {
  readonly txId: string;
  readonly entry: RewindJournalEntry;
  readonly forkedProjection: HistoryProjection;
  readonly spawn: TobifsSpawnResult;
}

export interface RecoveryReport {
  readonly recovered: readonly RewindJournalEntry[];
  readonly committed: readonly string[];
  readonly compensated: readonly string[];
  readonly failed: readonly string[];
}

const TERMINAL_PHASES = new Set<RewindJournalPhase>(['committed', 'compensated', 'failed']);

interface StoredJournalRecord extends RewindJournalEntry {
  readonly preRewindSnapshot?: HistoryProjection;
  readonly forkSessionId?: string;
}

/**
 * Durable Two-Phase Rewind/Fork Journal coordinating session message history
 * (`rewind` / `fork`) with `tobifs undo` / `tobifs spawn`.
 *
 * State machine:
 *   PREPARED -> HISTORY_COMMITTED -> FS_COMMITTED -> COMMITTED
 *   Any pre-FS failure or crash -> COMPENSATING -> COMPENSATED
 *
 * Persisted as atomic fsynced JSONL records so history and CoW disk never
 * diverge across partial failures or process crashes.
 */
export class TwoPhaseRewindJournal {
  readonly journalPath: string;
  private readonly historyStore: HistoryStoreAdapter;
  private readonly tobifs: TobifsJournalAdapter;
  private readonly activeSessions = new Set<string>();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: RewindJournalOptions) {
    this.journalPath = path.resolve(options.journalPath);
    this.historyStore = options.historyStore;
    this.tobifs = options.tobifs;
  }

  private async withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.writeChain;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.writeChain = prev.then(() => gate);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async appendRecord(record: StoredJournalRecord): Promise<void> {
    await this.withWriteLock(async () => {
      await mkdir(path.dirname(this.journalPath), { recursive: true });
      const line = JSON.stringify(record) + '\n';
      const fh = await open(this.journalPath, 'a', 0o644);
      try {
        await fh.writeFile(line, 'utf8');
        await fh.sync();
      } finally {
        await fh.close();
      }
    });
  }

  private async readLatestRecordsInternal(): Promise<{
    latest: Map<string, StoredJournalRecord>;
    sawTornTrailingLine: boolean;
  }> {
    const latest = new Map<string, StoredJournalRecord>();
    let sawTornTrailingLine = false;
    let raw: string;
    try {
      raw = await readFile(this.journalPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { latest, sawTornTrailingLine };
      }
      throw err;
    }

    const lines = raw.split('\n');
    let lastNonEmptyIdx = -1;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (lines[i].trim().length > 0) {
        lastNonEmptyIdx = i;
        break;
      }
    }

    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      let parsed: StoredJournalRecord;
      try {
        parsed = JSON.parse(trimmed) as StoredJournalRecord;
      } catch (cause) {
        if (i === lastNonEmptyIdx) {
          // Tolerate torn final line from abrupt process termination.
          sawTornTrailingLine = true;
          continue;
        }
        throw new TobiAdapterError(
          'REWIND_JOURNAL_CONFLICT',
          `Corrupt mid-file JSONL record in rewind journal at line ${i + 1}`,
          { cause, details: { journalPath: this.journalPath, line: i + 1 } },
        );
      }

      if (!parsed || typeof parsed.txId !== 'string' || typeof parsed.phase !== 'string') {
        if (i === lastNonEmptyIdx) {
          sawTornTrailingLine = true;
          continue;
        }
        throw new TobiAdapterError(
          'REWIND_JOURNAL_CONFLICT',
          `Malformed mid-file JSONL record in rewind journal at line ${i + 1}`,
          { details: { journalPath: this.journalPath, line: i + 1 } },
        );
      }
      latest.set(parsed.txId, parsed);
    }
    return { latest, sawTornTrailingLine };
  }

  /**
   * Reads and replays the JSONL journal, returning the latest record per `txId`.
   * Tolerates a trailing torn/partial JSON line ONLY on the final non-empty line;
   * throws `REWIND_JOURNAL_CONFLICT` if any earlier line is corrupted.
   */
  async loadLatestRecords(): Promise<Map<string, StoredJournalRecord>> {
    const { latest } = await this.readLatestRecordsInternal();
    return latest;
  }

  async loadEntries(): Promise<RewindJournalEntry[]> {
    const latest = await this.loadLatestRecords();
    return [...latest.values()].map(stripInternalFields);
  }

  private async compactLocked(): Promise<void> {
    const { latest } = await this.readLatestRecordsInternal();
    const dir = path.dirname(this.journalPath);
    await mkdir(dir, { recursive: true });
    const tmpPath = path.join(dir, `.rewind-journal-${randomUUID()}.tmp`);
    const content =
      [...latest.values()].map((r) => JSON.stringify(r)).join('\n') + (latest.size > 0 ? '\n' : '');
    const fh = await open(tmpPath, 'w', 0o644);
    let fhClosed = false;
    let renamed = false;
    try {
      await fh.writeFile(content, 'utf8');
      await fh.sync();
      await fh.close();
      fhClosed = true;
      await rename(tmpPath, this.journalPath);
      renamed = true;
    } catch (err) {
      if (!fhClosed) {
        await fh.close().catch(() => undefined);
      }
      if (!renamed) {
        await unlink(tmpPath).catch(() => undefined);
      }
      throw err;
    }
    // Best-effort parent directory fsync for POSIX rename durability (R2-L7).
    try {
      const dirFh = await open(dir, 'r');
      try {
        await dirFh.sync();
      } finally {
        await dirFh.close();
      }
    } catch {
      // Ignore on filesystems that do not support fsync on directories.
    }
  }

  /**
   * Compacts the journal atomically (temp file -> fsync -> rename -> dir fsync), keeping the
   * latest record for every transaction ID.
   */
  async compact(): Promise<void> {
    await this.withWriteLock(() => this.compactLocked());
  }

  private async ensureCleanTailBeforeAppend(): Promise<void> {
    const { sawTornTrailingLine } = await this.readLatestRecordsInternal();
    if (sawTornTrailingLine) {
      await this.compact();
    }
  }

  private async transition(
    prev: StoredJournalRecord,
    phase: RewindJournalPhase,
    patch: Partial<StoredJournalRecord> = {},
  ): Promise<StoredJournalRecord> {
    const next: StoredJournalRecord = {
      ...prev,
      ...patch,
      phase,
      updatedAt: new Date().toISOString(),
    };
    await this.appendRecord(next);
    return next;
  }

  async executeRewind(input: ExecuteRewindInput): Promise<ExecuteRewindOutput> {
    if (this.activeSessions.has(input.sessionId)) {
      throw new TobiAdapterError(
        'REWIND_JOURNAL_CONFLICT',
        `Concurrent rewind/fork already active for session "${input.sessionId}"`,
        { details: { sessionId: input.sessionId } },
      );
    }

    this.activeSessions.add(input.sessionId);
    try {
      const snapshot = await this.historyStore.getProjection(input.sessionId);
      if (!snapshot) {
        throw new TobiAdapterError(
          'REWIND_JOURNAL_CONFLICT',
          `Cannot rewind unknown session "${input.sessionId}"`,
        );
      }

      const plan = planRewind(snapshot, input.targetMessageId, {
        allowBeforeCompaction: input.allowBeforeCompaction,
        inclusive: input.inclusive,
      });

      const txId = input.txId ?? `tx-rewind-${randomUUID()}`;
      const now = new Date().toISOString();

      // R2-M9: Clean any torn trailing line before appending so it is never pushed mid-file.
      await this.ensureCleanTailBeforeAppend();

      // Phase 0: Persist PREPARED before mutating history or disk.
      let record: StoredJournalRecord = {
        txId,
        sessionId: input.sessionId,
        operation: 'rewind',
        phase: 'prepared',
        targetMessageId: input.targetMessageId,
        sourceRev: input.sourceRev,
        ...(input.targetRev !== undefined ? { targetRev: input.targetRev } : {}),
        createdAt: now,
        updatedAt: now,
        preRewindSnapshot: snapshot,
      };
      await this.appendRecord(record);

      // Phase 1a: Commit history rewind (separated from persisting `history_committed`, R2-C1).
      let rewoundProjection: HistoryProjection;
      try {
        rewoundProjection = await this.historyStore.commitRewind(txId, input.sessionId, plan);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        record = await this.transition(record, 'compensating', { error: msg }).catch(() => ({
          ...record,
          error: msg,
          phase: 'compensating' as const,
          updatedAt: new Date().toISOString(),
        }));
        await this.transition(record, 'compensated', { error: msg }).catch(() => undefined);
        throw err;
      }

      // Phase 1b: Persist `history_committed`; if this fails after history mutated,
      // roll back history so journal and history never silently diverge (R2-C1).
      try {
        record = await this.transition(record, 'history_committed');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        record = await this.transition(record, 'compensating', { error: msg }).catch(() => ({
          ...record,
          error: msg,
          phase: 'compensating' as const,
          updatedAt: new Date().toISOString(),
        }));
        try {
          await this.historyStore.rollbackRewind(txId, input.sessionId, snapshot);
          await this.transition(record, 'compensated', { error: msg }).catch(() => undefined);
        } catch (compErr) {
          const compMsg = compErr instanceof Error ? compErr.message : String(compErr);
          await this.transition(record, 'failed', {
            error: `${msg}; history rollback failed: ${compMsg}`,
          }).catch(() => undefined);
        }
        throw err;
      }

      // Phase 2: Commit tobifs undo (separated from persisting `fs_committed`).
      let undoResult: TobifsUndoResult;
      try {
        undoResult = await this.tobifs.undo(txId, input.sourceRev, input.targetRev);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // R2-M10: Guard compensating write so rollbackRewind always runs even on journal write failure.
        record = await this.transition(record, 'compensating', { error: msg }).catch(() => ({
          ...record,
          error: msg,
          phase: 'compensating' as const,
          updatedAt: new Date().toISOString(),
        }));
        try {
          await this.historyStore.rollbackRewind(txId, input.sessionId, snapshot);
          await this.transition(record, 'compensated', { error: msg }).catch(() => undefined);
        } catch (compErr) {
          const compMsg = compErr instanceof Error ? compErr.message : String(compErr);
          await this.transition(record, 'failed', {
            error: `${msg}; compensation failed: ${compMsg}`,
          }).catch(() => undefined);
        }
        throw err;
      }

      // Phase 2b: Persist `fs_committed`; if this fails after `tobifs.undo` succeeded,
      // compensate BOTH history and the FS undo so they never diverge.
      try {
        record = await this.transition(record, 'fs_committed', {
          tobifsOpId: undoResult.opId,
          targetRev: undoResult.restoredRev,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const opPatch: Partial<StoredJournalRecord> = {
          error: msg,
          tobifsOpId: undoResult.opId,
          targetRev: undoResult.restoredRev,
        };
        record = await this.transition(record, 'compensating', opPatch).catch(() => ({
          ...record,
          ...opPatch,
          phase: 'compensating' as const,
          updatedAt: new Date().toISOString(),
        }));
        const compErrors: string[] = [];
        try {
          await this.historyStore.rollbackRewind(txId, input.sessionId, snapshot);
        } catch (compErr) {
          compErrors.push(
            `history rollback failed: ${compErr instanceof Error ? compErr.message : String(compErr)}`,
          );
        }
        try {
          await this.tobifs.compensateUndo(txId, undoResult.opId, input.sourceRev);
        } catch (compErr) {
          compErrors.push(
            `tobifs compensateUndo failed: ${compErr instanceof Error ? compErr.message : String(compErr)}`,
          );
        }
        if (compErrors.length === 0) {
          await this.transition(record, 'compensated', opPatch).catch(() => undefined);
        } else {
          await this.transition(record, 'failed', {
            ...opPatch,
            error: `${msg}; ${compErrors.join('; ')}`,
          }).catch(() => undefined);
        }
        throw err;
      }

      // Phase 3: Final COMMITTED marker.
      record = await this.transition(record, 'committed');
      return {
        txId,
        entry: stripInternalFields(record),
        projection: rewoundProjection,
        undo: undoResult,
      };
    } finally {
      this.activeSessions.delete(input.sessionId);
    }
  }

  async executeFork(input: ExecuteForkInput): Promise<ExecuteForkOutput> {
    if (
      this.activeSessions.has(input.sourceSessionId) ||
      this.activeSessions.has(input.newSessionId)
    ) {
      throw new TobiAdapterError(
        'REWIND_JOURNAL_CONFLICT',
        `Concurrent rewind/fork already active for session "${input.sourceSessionId}" or "${input.newSessionId}"`,
        { details: { sourceSessionId: input.sourceSessionId, newSessionId: input.newSessionId } },
      );
    }

    this.activeSessions.add(input.sourceSessionId);
    this.activeSessions.add(input.newSessionId);
    try {
      const source = await this.historyStore.getProjection(input.sourceSessionId);
      if (!source) {
        throw new TobiAdapterError(
          'REWIND_JOURNAL_CONFLICT',
          `Cannot fork unknown session "${input.sourceSessionId}"`,
        );
      }

      const plan = planFork(source, input.targetMessageId, input.newSessionId, {
        inclusive: input.inclusive,
      });

      const txId = input.txId ?? `tx-fork-${randomUUID()}`;
      const now = new Date().toISOString();

      // R2-M9: Clean any torn trailing line before appending so it is never pushed mid-file.
      await this.ensureCleanTailBeforeAppend();

      let record: StoredJournalRecord = {
        txId,
        sessionId: input.sourceSessionId,
        operation: 'fork',
        phase: 'prepared',
        targetMessageId: input.targetMessageId,
        sourceRev: input.sourceRev,
        createdAt: now,
        updatedAt: now,
        forkSessionId: input.newSessionId,
      };
      await this.appendRecord(record);

      // Phase 1a: Commit forked session history (separated from persisting `history_committed`, R2-C1).
      let forkedProjection: HistoryProjection;
      try {
        forkedProjection = await this.historyStore.commitFork(txId, input.newSessionId, plan);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        record = await this.transition(record, 'compensating', { error: msg }).catch(() => ({
          ...record,
          error: msg,
          phase: 'compensating' as const,
          updatedAt: new Date().toISOString(),
        }));
        await this.transition(record, 'compensated', { error: msg }).catch(() => undefined);
        throw err;
      }

      // Phase 1b: Persist `history_committed`; if this fails after fork history mutated,
      // roll back the fork session so journal and history never silently diverge (R2-C1).
      try {
        record = await this.transition(record, 'history_committed');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        record = await this.transition(record, 'compensating', { error: msg }).catch(() => ({
          ...record,
          error: msg,
          phase: 'compensating' as const,
          updatedAt: new Date().toISOString(),
        }));
        try {
          await this.historyStore.rollbackFork(txId, input.newSessionId);
          await this.transition(record, 'compensated', { error: msg }).catch(() => undefined);
        } catch (compErr) {
          const compMsg = compErr instanceof Error ? compErr.message : String(compErr);
          await this.transition(record, 'failed', {
            error: `${msg}; fork rollback failed: ${compMsg}`,
          }).catch(() => undefined);
        }
        throw err;
      }

      // Phase 2: Commit tobifs spawn (separated from persisting `fs_committed`).
      let spawnResult: TobifsSpawnResult;
      try {
        spawnResult = await this.tobifs.spawn(txId, input.sourceRev, input.newSessionId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // R2-M10: Guard compensating write so rollbackFork always runs even on journal write failure.
        record = await this.transition(record, 'compensating', { error: msg }).catch(() => ({
          ...record,
          error: msg,
          phase: 'compensating' as const,
          updatedAt: new Date().toISOString(),
        }));
        try {
          await this.historyStore.rollbackFork(txId, input.newSessionId);
          await this.transition(record, 'compensated', { error: msg }).catch(() => undefined);
        } catch (compErr) {
          const compMsg = compErr instanceof Error ? compErr.message : String(compErr);
          await this.transition(record, 'failed', {
            error: `${msg}; compensation failed: ${compMsg}`,
          }).catch(() => undefined);
        }
        throw err;
      }

      // Phase 2b: Persist `fs_committed`; if this fails after `tobifs.spawn` succeeded,
      // compensate BOTH forked history and the spawned workspace.
      try {
        record = await this.transition(record, 'fs_committed', {
          tobifsOpId: spawnResult.opId,
          ...(spawnResult.headRev !== undefined ? { targetRev: spawnResult.headRev } : {}),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const opPatch: Partial<StoredJournalRecord> = {
          error: msg,
          tobifsOpId: spawnResult.opId,
          ...(spawnResult.headRev !== undefined ? { targetRev: spawnResult.headRev } : {}),
        };
        record = await this.transition(record, 'compensating', opPatch).catch(() => ({
          ...record,
          ...opPatch,
          phase: 'compensating' as const,
          updatedAt: new Date().toISOString(),
        }));
        const compErrors: string[] = [];
        try {
          await this.historyStore.rollbackFork(txId, input.newSessionId);
        } catch (compErr) {
          compErrors.push(
            `fork rollback failed: ${compErr instanceof Error ? compErr.message : String(compErr)}`,
          );
        }
        try {
          await this.tobifs.compensateSpawn(txId, spawnResult.opId);
        } catch (compErr) {
          compErrors.push(
            `tobifs compensateSpawn failed: ${compErr instanceof Error ? compErr.message : String(compErr)}`,
          );
        }
        if (compErrors.length === 0) {
          await this.transition(record, 'compensated', opPatch).catch(() => undefined);
        } else {
          await this.transition(record, 'failed', {
            ...opPatch,
            error: `${msg}; ${compErrors.join('; ')}`,
          }).catch(() => undefined);
        }
        throw err;
      }

      record = await this.transition(record, 'committed');
      return {
        txId,
        entry: stripInternalFields(record),
        forkedProjection,
        spawn: spawnResult,
      };
    } finally {
      this.activeSessions.delete(input.sourceSessionId);
      this.activeSessions.delete(input.newSessionId);
    }
  }

  /**
   * Startup crash recovery scanning any non-terminal journal entries:
   * - `prepared`: nothing durably mutated -> `compensating -> compensated`
   * - `history_committed`: history moved without FS commit -> roll back history -> `compensated`
   * - `fs_committed`: both history & FS succeeded -> advance to `committed`
   * - `compensating`: re-run idempotent compensation -> `compensated`
   */
  async recoverPending(): Promise<RecoveryReport> {
    const { latest, sawTornTrailingLine } = await this.readLatestRecordsInternal();
    // Clean up any torn trailing line atomically before appending recovery transitions,
    // otherwise subsequent appends would push the torn line into the middle of the file.
    if (sawTornTrailingLine) {
      await this.compact();
    }
    const recovered: RewindJournalEntry[] = [];
    const committed: string[] = [];
    const compensated: string[] = [];
    const failed: string[] = [];

    for (const [, initial] of latest) {
      if (TERMINAL_PHASES.has(initial.phase)) {
        continue;
      }
      // R2-M1: Never roll back or modify entries belonging to an active in-flight transaction.
      if (
        this.activeSessions.has(initial.sessionId) ||
        (initial.forkSessionId !== undefined && this.activeSessions.has(initial.forkSessionId))
      ) {
        continue;
      }

      let record = initial;
      try {
        if (record.phase === 'fs_committed') {
          record = await this.transition(record, 'committed');
          committed.push(record.txId);
          recovered.push(stripInternalFields(record));
          continue;
        }

        if (record.phase === 'prepared') {
          record = await this.transition(record, 'compensating', {
            error: record.error ?? 'Recovered from crash in prepared phase',
          });
          record = await this.transition(record, 'compensated');
          compensated.push(record.txId);
          recovered.push(stripInternalFields(record));
          continue;
        }

        // `history_committed` or `compensating`: roll back history & any partial FS op.
        if (record.phase === 'history_committed') {
          record = await this.transition(record, 'compensating', {
            error: record.error ?? 'Recovered from crash in history_committed phase',
          });
        }

        if (record.operation === 'rewind') {
          await this.historyStore.rollbackRewind(
            record.txId,
            record.sessionId,
            record.preRewindSnapshot,
          );
          if (record.tobifsOpId) {
            await this.tobifs.compensateUndo(record.txId, record.tobifsOpId, record.sourceRev);
          }
        } else {
          if (record.forkSessionId) {
            await this.historyStore.rollbackFork(record.txId, record.forkSessionId);
          }
          if (record.tobifsOpId) {
            await this.tobifs.compensateSpawn(record.txId, record.tobifsOpId);
          }
        }

        record = await this.transition(record, 'compensated');
        compensated.push(record.txId);
        recovered.push(stripInternalFields(record));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        record = await this.transition(record, 'failed', {
          error: `Recovery failed: ${msg}`,
        });
        failed.push(record.txId);
        recovered.push(stripInternalFields(record));
      }
    }

    return { recovered, committed, compensated, failed };
  }
}

function stripInternalFields(record: StoredJournalRecord): RewindJournalEntry {
  return {
    txId: record.txId,
    sessionId: record.sessionId,
    operation: record.operation,
    phase: record.phase,
    targetMessageId: record.targetMessageId,
    sourceRev: record.sourceRev,
    ...(record.targetRev !== undefined ? { targetRev: record.targetRev } : {}),
    ...(record.tobifsOpId !== undefined ? { tobifsOpId: record.tobifsOpId } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.error !== undefined ? { error: record.error } : {}),
  };
}
