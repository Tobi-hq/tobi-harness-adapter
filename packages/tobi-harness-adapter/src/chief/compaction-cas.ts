import type { CollabDelta, HistoryMessage } from '../types/collab.js';
import type {
  CompactionCommitResult,
  CompactionSnapshot,
  CompactionWatermark,
  DecisionCard,
  DeliveryRecord,
  OriginChannel,
  ProducerAuthorship,
} from '../types/context.js';
import { estimateTokens } from './report-slicer.js';

export const COMPACTION_SOFT_RATIO = 0.6;

export function shouldTriggerCompaction(usedTokens: number, maxTokens: number): boolean {
  if (maxTokens <= 0) return false;
  return usedTokens >= COMPACTION_SOFT_RATIO * maxTokens;
}

export function isHumanAuthored(
  record: Pick<HistoryMessage, 'authorship' | 'metadata'>,
): boolean {
  if (record.metadata?.['autoSelected'] === true) return false;
  if (record.metadata?.['auto_selected'] === true) return false;
  return (
    record.authorship === 'typed' || record.authorship === 'questionnaire_answer'
  );
}

export function isCollabLedgerRecord(message: HistoryMessage): boolean {
  // R1-H3: strictly check structured metadata fields, never prose substrings.
  if (
    typeof message.customType === 'string' &&
    /^(?:tobi-collab|collab_delta)/i.test(message.customType)
  ) {
    return true;
  }
  if (message.metadata?.['collabLedger'] === true) {
    return true;
  }
  const sourcePath = message.metadata?.['sourcePath'] ?? message.metadata?.['path'];
  if (
    typeof sourcePath === 'string' &&
    (sourcePath.startsWith('.tobi-collab/') || sourcePath.startsWith('./.tobi-collab/'))
  ) {
    return true;
  }
  return false;
}

export function isCompactionMetaRecord(message: HistoryMessage): boolean {
  return (
    message.customType === 'frozen_prefix' ||
    message.customType === 'segment_summary'
  );
}

export interface AuthoredMessageInput {
  readonly id: string;
  readonly role: HistoryMessage['role'];
  readonly content: string;
  readonly authorship: ProducerAuthorship;
  readonly customType?: string;
  readonly turnId?: string;
  readonly timestampMs?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export function createAuthoredMessage(input: AuthoredMessageInput): HistoryMessage {
  return {
    id: input.id,
    role: input.role,
    content: input.content,
    authorship: input.authorship,
    ...(input.customType !== undefined ? { customType: input.customType } : {}),
    ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
    timestampMs: input.timestampMs ?? Date.now(),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
  };
}

export interface CompactionSessionState {
  readonly sessionId: string;
  historyRev: number;
  rewindCount: number;
  lastRewindAtMs: number | null;
  frozenPrefix: string;
  messages: HistoryMessage[];
  collabLedger: CollabDelta[];
  lastCompactionSnapshotId?: string;
}

export interface ExtendedCompactionWatermark extends CompactionWatermark {
  readonly rewindCountAtStart: number;
}

export interface BeginSegmentCompactionResult {
  readonly watermark: ExtendedCompactionWatermark;
  readonly rewindCountAtStart: number;
  readonly summarizableRecords: readonly HistoryMessage[];
  readonly excludedCollabCount: number;
  readonly excludedMetaCount: number;
  readonly humanRequirementIds: readonly string[];
  readonly nonHumanRecordIds: readonly string[];
}

/**
 * Snapshots `{ baseHistoryRev, cutIndex: N, collabLedgerWatermark: W_0 }` and filters
 * `.tobi-collab/` records out of prose summarization. Also separates human-authored
 * records (`typed` | `questionnaire_answer`) from `system` / `report` / auto-selected.
 */
export function beginSegmentCompaction(
  session: CompactionSessionState,
  options?: { readonly cutIndex?: number; readonly nowMs?: number },
): BeginSegmentCompactionResult {
  const cutIndex = options?.cutIndex ?? session.messages.length;
  if (!Number.isInteger(cutIndex) || cutIndex < 0 || cutIndex > session.messages.length) {
    throw new RangeError(
      `cutIndex ${cutIndex} out of bounds for session message length ${session.messages.length}`,
    );
  }

  const latestSeq = session.collabLedger.reduce(
    (max, delta) => (delta.seq > max ? delta.seq : max),
    0,
  );

  const segment = session.messages.slice(0, cutIndex);
  const summarizableRecords: HistoryMessage[] = [];
  const humanRequirementIds: string[] = [];
  const nonHumanRecordIds: string[] = [];
  let excludedCollabCount = 0;
  let excludedMetaCount = 0;

  for (const msg of segment) {
    if (isCollabLedgerRecord(msg)) {
      excludedCollabCount += 1;
      continue;
    }
    // R1-M5(b): never re-summarize prior frozen_prefix or segment_summary records.
    if (isCompactionMetaRecord(msg)) {
      excludedMetaCount += 1;
      continue;
    }
    summarizableRecords.push(msg);
    if (isHumanAuthored(msg)) {
      humanRequirementIds.push(msg.id);
    } else {
      nonHumanRecordIds.push(msg.id);
    }
  }

  const watermark: ExtendedCompactionWatermark = {
    baseHistoryRev: session.historyRev,
    cutIndex,
    collabLedgerWatermark: latestSeq,
    createdAtMs: options?.nowMs ?? Date.now(),
    rewindCountAtStart: session.rewindCount,
  };

  return {
    watermark,
    rewindCountAtStart: session.rewindCount,
    summarizableRecords,
    excludedCollabCount,
    excludedMetaCount,
    humanRequirementIds,
    nonHumanRecordIds,
  };
}

/**
 * Records a session rewind, incrementing `rewindCount` and `historyRev` so any
 * in-flight background compaction snapshot is deterministically discarded on commit.
 */
export function recordSessionRewind(
  session: CompactionSessionState,
  newMessages: readonly HistoryMessage[],
  nowMs: number = Date.now(),
): void {
  session.messages = [...newMessages];
  session.historyRev += 1;
  session.rewindCount += 1;
  session.lastRewindAtMs = nowMs;
}

class SessionLockManager {
  private readonly tails = new Map<string, Promise<void>>();

  async withLock<T>(sessionId: string, fn: () => Promise<T> | T): Promise<T> {
    const prev = this.tails.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this.tails.set(sessionId, chained);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(sessionId) === chained) {
        this.tails.delete(sessionId);
      }
    }
  }
}

const sessionLocks = new SessionLockManager();

export interface CommitSegmentCompactionOptions {
  readonly rewindCountAtStart?: number;
  readonly nowMs?: number;
}

export interface ExtendedCompactionCommitResult extends CompactionCommitResult {
  readonly committedMessages?: readonly HistoryMessage[];
  readonly deltaBlock?: readonly CollabDelta[];
}

/**
 * Atomically commits `[frozen_prefix, summary(0..N), live_tail(N..end), delta_block(W_0..W_now)]`
 * under a per-session lock. Discards stale summaries if `rewind` or a `baseHistoryRev`
 * mismatch invalidated `cutIndex`.
 */
export async function commitSegmentCompaction(
  session: CompactionSessionState,
  snapshot: CompactionSnapshot,
  options: CommitSegmentCompactionOptions = {},
): Promise<ExtendedCompactionCommitResult> {
  return sessionLocks.withLock(session.sessionId, () => {
    const { watermark } = snapshot;

    // R1-M5(a): check rewindCount stored directly on watermark (falling back to options).
    const watermarkWithRewind = watermark as Partial<ExtendedCompactionWatermark>;
    const expectedRewindCount =
      options.rewindCountAtStart ?? watermarkWithRewind.rewindCountAtStart;
    if (
      expectedRewindCount !== undefined &&
      session.rewindCount !== expectedRewindCount
    ) {
      return {
        committed: false,
        reason: 'rewind_occurred',
        retainedTailCount: session.messages.length,
        injectedDeltaCount: 0,
      };
    }

    if (
      session.lastRewindAtMs !== null &&
      session.lastRewindAtMs > watermark.createdAtMs
    ) {
      return {
        committed: false,
        reason: 'rewind_occurred',
        retainedTailCount: session.messages.length,
        injectedDeltaCount: 0,
      };
    }

    if (session.historyRev !== watermark.baseHistoryRev) {
      return {
        committed: false,
        reason: 'rev_conflict',
        retainedTailCount: session.messages.length,
        injectedDeltaCount: 0,
      };
    }

    if (
      !Number.isInteger(watermark.cutIndex) ||
      watermark.cutIndex < 0 ||
      watermark.cutIndex > session.messages.length
    ) {
      return {
        committed: false,
        reason: 'cut_invalidated',
        retainedTailCount: session.messages.length,
        injectedDeltaCount: 0,
      };
    }

    const nowMs = options.nowMs ?? Date.now();
    const liveTail = session.messages.slice(watermark.cutIndex);
    const deltaBlock = session.collabLedger
      .filter((delta) => delta.seq > watermark.collabLedgerWatermark)
      .sort((a, b) => a.seq - b.seq);

    const frozenMessage: HistoryMessage = {
      id: `frozen:${snapshot.snapshotId}`,
      role: 'custom',
      customType: 'frozen_prefix',
      authorship: 'system',
      content: session.frozenPrefix,
      timestampMs: nowMs,
      display: false,
    };

    const summaryMessage: HistoryMessage = {
      id: `summary:${snapshot.snapshotId}`,
      role: 'custom',
      customType: 'segment_summary',
      authorship: 'system',
      content: snapshot.summaryText,
      timestampMs: nowMs,
      display: false,
      metadata: {
        snapshotId: snapshot.snapshotId,
        baseHistoryRev: watermark.baseHistoryRev,
        cutIndex: watermark.cutIndex,
        collabLedgerWatermark: watermark.collabLedgerWatermark,
        discussedItems: [...snapshot.discussedItems],
        decidedItems: [...snapshot.decidedItems],
        openQuestions: [...snapshot.openQuestions],
        pinnedRulesTokens: snapshot.pinnedRulesTokens,
        openQuestionsTokens: snapshot.openQuestionsTokens,
      },
    };

    const deltaMessages: HistoryMessage[] =
      deltaBlock.length > 0
        ? [
            {
              id: `delta:${snapshot.snapshotId}:${watermark.collabLedgerWatermark}`,
              role: 'custom',
              customType: 'collab_delta_block',
              authorship: 'system',
              content: deltaBlock
                .map((d) => `[${d.kind} seq=${d.seq}] ${d.summary}`)
                .join('\n'),
              timestampMs: nowMs,
              display: true,
              metadata: {
                collabLedger: true,
                fromWatermark: watermark.collabLedgerWatermark,
                toWatermark: deltaBlock[deltaBlock.length - 1]!.seq,
                deltaIds: deltaBlock.map((d) => d.id),
              },
            },
          ]
        : [];

    const committedMessages: HistoryMessage[] = [
      frozenMessage,
      summaryMessage,
      ...liveTail,
      ...deltaMessages,
    ];

    session.messages = committedMessages;
    session.historyRev += 1;
    session.lastCompactionSnapshotId = snapshot.snapshotId;

    return {
      committed: true,
      newHistoryRev: session.historyRev,
      retainedTailCount: liveTail.length,
      injectedDeltaCount: deltaBlock.length,
      committedMessages,
      deltaBlock,
    };
  });
}

/**
 * Monotonic `delivery_id` ledger guaranteeing exactly-once surfacing of Decision Cards,
 * Morning Briefs, and escalations via strict `deliveredAt === null` filtering.
 */
export class DeliveryLedger {
  private nextSeq = 1;
  private readonly records = new Map<string, DeliveryRecord>();

  allocateDeliveryId(): string {
    const id = `dlv-${String(this.nextSeq).padStart(6, '0')}`;
    this.nextSeq += 1;
    return id;
  }

  register(input: {
    readonly cardId: string;
    readonly kind: DeliveryRecord['kind'];
    readonly createdAt?: string;
    readonly channel?: OriginChannel;
    readonly deliveryId?: string;
  }): DeliveryRecord {
    const deliveryId = input.deliveryId ?? this.allocateDeliveryId();
    // R1-M5(c): advance monotonic counter past explicit numeric `dlv-N` IDs.
    const numMatch = /^dlv-(\d+)$/.exec(deliveryId);
    if (numMatch) {
      const parsed = Number.parseInt(numMatch[1]!, 10);
      if (Number.isSafeInteger(parsed) && parsed >= this.nextSeq) {
        this.nextSeq = parsed + 1;
      }
    }
    if (this.records.has(deliveryId)) {
      return this.records.get(deliveryId)!;
    }
    const record: DeliveryRecord = {
      deliveryId,
      cardId: input.cardId,
      kind: input.kind,
      createdAt: input.createdAt ?? new Date().toISOString(),
      deliveredAt: null,
      ...(input.channel !== undefined ? { channel: input.channel } : {}),
    };
    this.records.set(deliveryId, record);
    return record;
  }

  getUndelivered(kind?: DeliveryRecord['kind']): readonly DeliveryRecord[] {
    const out: DeliveryRecord[] = [];
    for (const rec of this.records.values()) {
      if (rec.deliveredAt !== null) continue;
      if (kind !== undefined && rec.kind !== kind) continue;
      out.push(rec);
    }
    return out;
  }

  filterUndeliveredCards(cards: readonly DecisionCard[]): readonly DecisionCard[] {
    return cards.filter((card) => {
      if (card.deliveredAt !== null) return false;
      const ledgerRec = this.records.get(card.deliveryId);
      if (ledgerRec && ledgerRec.deliveredAt !== null) return false;
      return true;
    });
  }

  markDelivered(deliveryId: string, deliveredAt?: string): DeliveryRecord | undefined {
    const existing = this.records.get(deliveryId);
    if (!existing) return undefined;
    if (existing.deliveredAt !== null) {
      return existing; // Idempotent: preserve original deliveredAt timestamp.
    }
    const updated: DeliveryRecord = {
      ...existing,
      deliveredAt: deliveredAt ?? new Date().toISOString(),
    };
    this.records.set(deliveryId, updated);
    return updated;
  }

  getRecord(deliveryId: string): DeliveryRecord | undefined {
    return this.records.get(deliveryId);
  }

  toJSON(): { nextSeq: number; records: DeliveryRecord[] } {
    return {
      nextSeq: this.nextSeq,
      records: [...this.records.values()].map((r) => ({ ...r })),
    };
  }

  static fromJSON(data: {
    readonly nextSeq?: number;
    readonly records: readonly DeliveryRecord[];
  }): DeliveryLedger {
    const ledger = new DeliveryLedger();
    if (typeof data.nextSeq === 'number' && Number.isSafeInteger(data.nextSeq) && data.nextSeq >= 1) {
      ledger.nextSeq = data.nextSeq;
    }
    for (const rec of data.records) {
      ledger.records.set(rec.deliveryId, { ...rec });
      const numMatch = /^dlv-(\d+)$/.exec(rec.deliveryId);
      if (numMatch) {
        const parsed = Number.parseInt(numMatch[1]!, 10);
        if (Number.isSafeInteger(parsed) && parsed >= ledger.nextSeq) {
          ledger.nextSeq = parsed + 1;
        }
      }
    }
    return ledger;
  }
}

export interface ReadArchivedTranscriptOptions {
  readonly turnIds?: readonly string[];
  readonly messageIds?: readonly string[];
  readonly indices?: readonly number[];
  readonly query?: string;
  /** Number of surrounding turns to always include on each side (default 1). */
  readonly neighborWindow?: number;
}

export interface ArchivedTranscriptSlice {
  readonly neighborWindow: number;
  readonly anchorIndices: readonly number[];
  readonly ranges: readonly { readonly start: number; readonly end: number }[];
  readonly messages: readonly HistoryMessage[];
  readonly estimatedTokens: number;
}

/**
 * Retrieves archived transcript matches and ALWAYS pulls surrounding `+-neighborWindow`
 * turns so a next-turn reversal is never stripped from an initial proposal.
 */
export function readArchivedTranscript(
  transcript: readonly HistoryMessage[],
  options: ReadArchivedTranscriptOptions = {},
): ArchivedTranscriptSlice {
  const neighborWindow = Math.max(1, Math.floor(options.neighborWindow ?? 1));
  if (transcript.length === 0) {
    return {
      neighborWindow,
      anchorIndices: [],
      ranges: [],
      messages: [],
      estimatedTokens: 0,
    };
  }

  const turnIdSet = options.turnIds ? new Set(options.turnIds) : undefined;
  const messageIdSet = options.messageIds ? new Set(options.messageIds) : undefined;
  const indexSet = options.indices ? new Set(options.indices) : undefined;
  const queryLower =
    options.query !== undefined && options.query.trim().length > 0
      ? options.query.trim().toLowerCase()
      : undefined;

  const anchorIndices: number[] = [];
  for (let i = 0; i < transcript.length; i += 1) {
    const msg = transcript[i]!;
    const matchesTurn = turnIdSet !== undefined && msg.turnId !== undefined && turnIdSet.has(msg.turnId);
    const matchesId = messageIdSet !== undefined && messageIdSet.has(msg.id);
    const matchesIdx = indexSet !== undefined && indexSet.has(i);
    const matchesQuery =
      queryLower !== undefined && msg.content.toLowerCase().includes(queryLower);

    if (matchesTurn || matchesId || matchesIdx || matchesQuery) {
      anchorIndices.push(i);
    }
  }

  if (anchorIndices.length === 0) {
    return {
      neighborWindow,
      anchorIndices: [],
      ranges: [],
      messages: [],
      estimatedTokens: 0,
    };
  }

  // R1-L7: group contiguous messages sharing the same `turnId` into logical turns
  // so `+-neighborWindow` expands across logical turn boundaries when turnIds exist.
  const logicalTurns: { start: number; end: number }[] = [];
  for (let i = 0; i < transcript.length; i += 1) {
    const msg = transcript[i]!;
    const prevTurn = logicalTurns[logicalTurns.length - 1];
    if (
      prevTurn &&
      msg.turnId !== undefined &&
      transcript[prevTurn.start]!.turnId === msg.turnId
    ) {
      prevTurn.end = i;
    } else {
      logicalTurns.push({ start: i, end: i });
    }
  }

  const indexToTurn = new Array<number>(transcript.length);
  for (let t = 0; t < logicalTurns.length; t += 1) {
    const turn = logicalTurns[t]!;
    for (let i = turn.start; i <= turn.end; i += 1) {
      indexToTurn[i] = t;
    }
  }

  // Build and merge [turn - neighborWindow, turn + neighborWindow] ranges.
  const rawRanges = anchorIndices
    .map((idx) => {
      const turnIdx = indexToTurn[idx]!;
      const startTurn = Math.max(0, turnIdx - neighborWindow);
      const endTurn = Math.min(logicalTurns.length - 1, turnIdx + neighborWindow);
      return {
        start: logicalTurns[startTurn]!.start,
        end: logicalTurns[endTurn]!.end,
      };
    })
    .sort((a, b) => a.start - b.start);

  const mergedRanges: { start: number; end: number }[] = [];
  for (const r of rawRanges) {
    const prev = mergedRanges[mergedRanges.length - 1];
    if (prev && r.start <= prev.end + 1) {
      prev.end = Math.max(prev.end, r.end);
    } else {
      mergedRanges.push({ ...r });
    }
  }

  const messages: HistoryMessage[] = [];
  for (const r of mergedRanges) {
    for (let i = r.start; i <= r.end; i += 1) {
      messages.push(transcript[i]!);
    }
  }

  const estimatedTokens = messages.reduce(
    (sum, msg) => sum + estimateTokens(msg.content),
    0,
  );

  return {
    neighborWindow,
    anchorIndices,
    ranges: mergedRanges,
    messages,
    estimatedTokens,
  };
}
