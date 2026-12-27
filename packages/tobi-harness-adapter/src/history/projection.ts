import type { HistoryMessage, HistoryProjection } from '../types/collab.js';
import { TobiAdapterError } from '../types/errors.js';

export interface ProjectHistoryOptions {
  readonly rev?: number;
  readonly compactedUpToIndex?: number;
}

export interface RewindPlan {
  readonly kind: 'rewind';
  readonly sessionId: string;
  readonly baseRev: number;
  readonly targetMessageId: string;
  readonly targetIndex: number;
  readonly retainedMessages: readonly HistoryMessage[];
  readonly removedMessages: readonly HistoryMessage[];
  readonly affectedToolCallIds: readonly string[];
  readonly crossesCompactionBoundary: boolean;
  readonly nextCompactedUpToIndex: number;
}

export interface ForkPlan {
  readonly kind: 'fork';
  readonly sourceSessionId: string;
  readonly newSessionId: string;
  readonly baseRev: number;
  readonly targetMessageId: string;
  readonly targetIndex: number;
  readonly messages: readonly HistoryMessage[];
  readonly compactedUpToIndex: number;
}

function deepCloneAndFreeze<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value as object)) {
    return seen.get(value as object) as T;
  }
  if (Array.isArray(value)) {
    const arr: unknown[] = [];
    seen.set(value, arr);
    for (const item of value) {
      arr.push(deepCloneAndFreeze(item, seen));
    }
    return Object.freeze(arr) as unknown as T;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    const copy: Record<string, unknown> = proto === null ? Object.create(null) : {};
    seen.set(value as object, copy);
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      copy[k] = deepCloneAndFreeze(v, seen);
    }
    return Object.freeze(copy) as T;
  }
  return Object.freeze(value);
}

function freezeMessage(message: HistoryMessage): HistoryMessage {
  const copy: HistoryMessage = {
    ...message,
    ...(message.metadata ? { metadata: deepCloneAndFreeze(message.metadata) } : {}),
  };
  return Object.freeze(copy);
}

/**
 * Pure, immutable `HistoryProjection` builder decoupled from `packages/tui`.
 */
export function projectHistory(
  sessionId: string,
  messages: readonly HistoryMessage[],
  options: ProjectHistoryOptions = {},
): HistoryProjection {
  const frozenMessages = Object.freeze(messages.map(freezeMessage));
  const visibleMessages = Object.freeze(
    frozenMessages.filter((msg) => !msg.hidden && msg.display !== false),
  );
  const toolCallIdSet = new Set<string>();
  for (const msg of frozenMessages) {
    if (msg.toolCallId) {
      toolCallIdSet.add(msg.toolCallId);
    }
  }
  const rawCompacted = options.compactedUpToIndex ?? 0;
  const compactedUpToIndex = Math.max(0, Math.min(rawCompacted, frozenMessages.length));

  return Object.freeze({
    sessionId,
    rev: options.rev ?? 0,
    messages: frozenMessages,
    visibleMessages,
    toolCallIds: Object.freeze([...toolCallIdSet]),
    compactedUpToIndex,
  });
}

export function createHistoryProjection(
  sessionId: string,
  initialMessages: readonly HistoryMessage[] = [],
  compactedUpToIndex: number = 0,
): HistoryProjection {
  return projectHistory(sessionId, initialMessages, { rev: 0, compactedUpToIndex });
}

export function appendHistoryMessage(
  projection: HistoryProjection,
  message: HistoryMessage,
): HistoryProjection {
  return projectHistory(projection.sessionId, [...projection.messages, message], {
    rev: projection.rev + 1,
    compactedUpToIndex: projection.compactedUpToIndex,
  });
}

export function planRewind(
  projection: HistoryProjection,
  targetMessageId: string,
  options: { readonly allowBeforeCompaction?: boolean; readonly inclusive?: boolean } = {},
): RewindPlan {
  const targetIndex = projection.messages.findIndex((m) => m.id === targetMessageId);
  if (targetIndex === -1) {
    throw new TobiAdapterError(
      'REWIND_JOURNAL_CONFLICT',
      `Cannot rewind session "${projection.sessionId}": target message "${targetMessageId}" not found`,
      { details: { sessionId: projection.sessionId, targetMessageId } },
    );
  }

  const inclusive = options.inclusive ?? true;
  const cutLength = inclusive ? targetIndex + 1 : targetIndex;
  const crossesCompactionBoundary = cutLength < projection.compactedUpToIndex;

  if (crossesCompactionBoundary && !options.allowBeforeCompaction) {
    throw new TobiAdapterError(
      'REWIND_JOURNAL_CONFLICT',
      `Cannot rewind session "${projection.sessionId}" before compaction boundary (${projection.compactedUpToIndex})`,
      {
        details: {
          sessionId: projection.sessionId,
          targetMessageId,
          targetIndex,
          compactedUpToIndex: projection.compactedUpToIndex,
        },
      },
    );
  }

  const retainedMessages = Object.freeze(projection.messages.slice(0, cutLength));
  const removedMessages = Object.freeze(projection.messages.slice(cutLength));
  const affectedIds = new Set<string>();
  for (const msg of removedMessages) {
    if (msg.toolCallId) affectedIds.add(msg.toolCallId);
  }

  return Object.freeze({
    kind: 'rewind' as const,
    sessionId: projection.sessionId,
    baseRev: projection.rev,
    targetMessageId,
    targetIndex,
    retainedMessages,
    removedMessages,
    affectedToolCallIds: Object.freeze([...affectedIds]),
    crossesCompactionBoundary,
    nextCompactedUpToIndex: Math.min(projection.compactedUpToIndex, cutLength),
  });
}

export function applyRewindPlan(
  projection: HistoryProjection,
  plan: RewindPlan,
): HistoryProjection {
  if (projection.sessionId !== plan.sessionId) {
    throw new TobiAdapterError(
      'REWIND_JOURNAL_CONFLICT',
      `Rewind plan session mismatch: expected "${plan.sessionId}", got "${projection.sessionId}"`,
    );
  }
  if (projection.rev !== plan.baseRev) {
    throw new TobiAdapterError(
      'REWIND_JOURNAL_CONFLICT',
      `Rewind plan revision conflict: expected rev ${plan.baseRev}, got ${projection.rev}`,
      { details: { expectedRev: plan.baseRev, actualRev: projection.rev } },
    );
  }
  return projectHistory(projection.sessionId, plan.retainedMessages, {
    rev: projection.rev + 1,
    compactedUpToIndex: plan.nextCompactedUpToIndex,
  });
}

export function planFork(
  projection: HistoryProjection,
  targetMessageId: string,
  newSessionId: string,
  options: { readonly inclusive?: boolean } = {},
): ForkPlan {
  if (!newSessionId || newSessionId === projection.sessionId) {
    throw new TobiAdapterError(
      'REWIND_JOURNAL_CONFLICT',
      `Fork requires a distinct non-empty newSessionId (source="${projection.sessionId}", target="${newSessionId}")`,
    );
  }
  const targetIndex = projection.messages.findIndex((m) => m.id === targetMessageId);
  if (targetIndex === -1) {
    throw new TobiAdapterError(
      'REWIND_JOURNAL_CONFLICT',
      `Cannot fork session "${projection.sessionId}": target message "${targetMessageId}" not found`,
      { details: { sessionId: projection.sessionId, targetMessageId } },
    );
  }

  const inclusive = options.inclusive ?? true;
  const cutLength = inclusive ? targetIndex + 1 : targetIndex;
  const messages = Object.freeze(projection.messages.slice(0, cutLength).map(freezeMessage));

  return Object.freeze({
    kind: 'fork' as const,
    sourceSessionId: projection.sessionId,
    newSessionId,
    baseRev: projection.rev,
    targetMessageId,
    targetIndex,
    messages,
    compactedUpToIndex: Math.min(projection.compactedUpToIndex, cutLength),
  });
}

export function applyForkPlan(plan: ForkPlan): HistoryProjection {
  return projectHistory(plan.newSessionId, plan.messages, {
    rev: 0,
    compactedUpToIndex: plan.compactedUpToIndex,
  });
}

/**
 * In-memory `HistoryStoreAdapter` helper implementing snapshot-safe rewind/fork.
 */
export class InMemoryHistoryStore {
  private readonly sessions = new Map<string, HistoryProjection>();

  setProjection(projection: HistoryProjection): void {
    this.sessions.set(projection.sessionId, projection);
  }

  getProjection(sessionId: string): HistoryProjection | undefined {
    return this.sessions.get(sessionId);
  }

  async commitRewind(
    _txId: string,
    sessionId: string,
    plan: RewindPlan,
  ): Promise<HistoryProjection> {
    const current = this.sessions.get(sessionId);
    if (!current) {
      throw new TobiAdapterError('REWIND_JOURNAL_CONFLICT', `Session not found: ${sessionId}`);
    }
    const next = applyRewindPlan(current, plan);
    this.sessions.set(sessionId, next);
    return next;
  }

  async rollbackRewind(
    _txId: string,
    sessionId: string,
    snapshot: HistoryProjection,
  ): Promise<void> {
    this.sessions.set(sessionId, snapshot);
  }

  async commitFork(_txId: string, newSessionId: string, plan: ForkPlan): Promise<HistoryProjection> {
    if (this.sessions.has(newSessionId)) {
      throw new TobiAdapterError(
        'REWIND_JOURNAL_CONFLICT',
        `Fork destination session already exists: ${newSessionId}`,
      );
    }
    const forked = applyForkPlan(plan);
    this.sessions.set(newSessionId, forked);
    return forked;
  }

  async rollbackFork(_txId: string, newSessionId: string): Promise<void> {
    this.sessions.delete(newSessionId);
  }
}
