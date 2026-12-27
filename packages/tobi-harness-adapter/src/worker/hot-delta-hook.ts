import type { CollabDelta } from '../types/index.js';
import { TobiAdapterError } from '../types/index.js';

export type BeforeLlmCallHookKind =
  | 'pre_compaction'
  | 'compaction'
  | 'after_compaction'
  | 'execution_reminder'
  | 'product'
  | 'collab_delta';

export interface PiBeforeLlmCallHookInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly toolTurnCount: number;
  readonly pendingToolCalls: number;
  readonly taskGoal?: string;
  readonly acceptanceCriteria?: readonly string[];
  readonly activeFiles?: readonly string[];
}

export interface PiBeforeLlmCallHookOutput {
  readonly appendMessage?: {
    readonly role: 'user' | 'custom';
    readonly content: string;
    readonly customType?: string;
  };
}

export type PiBeforeLlmCallHook = (
  input: PiBeforeLlmCallHookInput,
) => Promise<PiBeforeLlmCallHookOutput | undefined> | PiBeforeLlmCallHookOutput | undefined;

export interface RegisteredBeforeLlmHook {
  readonly id: string;
  readonly kind: BeforeLlmCallHookKind;
  readonly hook: PiBeforeLlmCallHook;
}

const RESERVED_TAG_PATTERN =
  /<\s*\/?\s*(?:collab_delta|peer_discovery|task_recitation|user_verbatim_prompt|chief_decomposition|org_ptc_result)(?:_[a-f0-9]+)?\b[^>]*(?:>|$)/gi;

/**
 * Escapes untrusted XML/HTML delimiters so peer discoveries cannot break out
 * of `<peer_discovery trust="untrusted">` or spoof `<collab_delta trust="harness">`.
 */
export function sanitizeUntrustedXml(raw: string): string {
  return raw
    .replaceAll('\u0000', '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/**
 * Neutralizes structural reserved tags (including truncated tags without `>`
 * and null-byte smuggling) inside harness-formatted summaries without mangling
 * ordinary punctuation or prose.
 */
export function sanitizeReservedTags(raw: string): string {
  const noNulls = raw.replaceAll('\u0000', '');
  return noNulls.replace(RESERVED_TAG_PATTERN, (match) =>
    match.replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
  );
}

/**
 * Verifies that `collab_delta` hook(s) are registered strictly AFTER all
 * compaction, post-compaction, execution-reminder, and product hooks so
 * `appendMessage` can never precede compaction `replaceMessages`.
 */
export function assertCollabDeltaHookOrder(hooks: readonly RegisteredBeforeLlmHook[]): void {
  const collabIndices: number[] = [];
  let lastRequiredPredecessorIdx = -1;
  let lastRequiredPredecessorId = '';

  for (let i = 0; i < hooks.length; i++) {
    const entry = hooks[i];
    if (entry.kind === 'collab_delta') {
      collabIndices.push(i);
    } else if (
      entry.kind === 'pre_compaction' ||
      entry.kind === 'compaction' ||
      entry.kind === 'after_compaction' ||
      entry.kind === 'execution_reminder' ||
      entry.kind === 'product'
    ) {
      lastRequiredPredecessorIdx = i;
      lastRequiredPredecessorId = `${entry.kind}:${entry.id}`;
    }
  }

  for (const idx of collabIndices) {
    if (idx <= lastRequiredPredecessorIdx) {
      throw new TobiAdapterError(
        'HOOK_ORDER_VIOLATION',
        `collabDeltaProvider (${hooks[idx].id} at index ${idx}) must be registered strictly after ${lastRequiredPredecessorId} (index ${lastRequiredPredecessorIdx})`,
        {
          details: {
            collabIndex: idx,
            lastPredecessorIndex: lastRequiredPredecessorIdx,
            lastPredecessor: lastRequiredPredecessorId,
          },
        },
      );
    }
  }
}

export interface HotDeltaHookOptions {
  /** Inject `<task_recitation>` every K tool turns (default 10). */
  readonly recitationInterval?: number;
}

export class CollabDeltaProvider {
  private readonly recitationInterval: number;
  private readonly queue: CollabDelta[] = [];

  constructor(options: HotDeltaHookOptions = {}) {
    this.recitationInterval = options.recitationInterval ?? 10;
  }

  enqueue(deltas: readonly CollabDelta[]): void {
    this.queue.push(...deltas);
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  peek(): readonly CollabDelta[] {
    return [...this.queue];
  }

  clear(): void {
    this.queue.length = 0;
  }

  /**
   * Returns a `PiBeforeLlmCallHook` registered as `collab_delta`.
   * Fires strictly after all parallel tool calls settle (`pendingToolCalls === 0`).
   */
  asHook(): PiBeforeLlmCallHook {
    return (input) => this.evaluate(input);
  }

  evaluate(input: PiBeforeLlmCallHookInput): PiBeforeLlmCallHookOutput | undefined {
    // Strictly wait until the parallel tool batch has settled.
    if (input.pendingToolCalls > 0) {
      return undefined;
    }

    const blocks: string[] = [];

    if (this.queue.length > 0) {
      const drained = this.queue.splice(0, this.queue.length);
      const harnessDeltas: CollabDelta[] = [];
      const untrustedDeltas: CollabDelta[] = [];

      for (const delta of drained) {
        if (delta.kind === 'PEER_DISCOVERY' || delta.trust === 'untrusted') {
          untrustedDeltas.push(delta);
        } else {
          harnessDeltas.push(delta);
        }
      }

      if (harnessDeltas.length > 0) {
        const lines = harnessDeltas.map((d) => {
          const meta = [
            `seq=${d.seq}`,
            `kind=${d.kind}`,
            ...(d.contractId ? [`contract=${sanitizeReservedTags(d.contractId)}`] : []),
            ...(d.version !== undefined ? [`v=${d.version}`] : []),
            `breaking=${d.breaking}`,
            `requires_ack=${d.requiresAck}`,
          ].join(' ');
          return `[${meta}] ${sanitizeReservedTags(d.summary)}`;
        });
        blocks.push(['<collab_delta trust="harness">', ...lines, '</collab_delta>'].join('\n'));
      }

      if (untrustedDeltas.length > 0) {
        const lines = untrustedDeltas.map((d) => {
          const safeId = sanitizeUntrustedXml(d.id);
          const safeSummary = sanitizeUntrustedXml(d.summary);
          return `[id=${safeId}] ${safeSummary}`;
        });
        blocks.push(
          ['<peer_discovery trust="untrusted">', ...lines, '</peer_discovery>'].join('\n'),
        );
      }
    }

    if (
      this.recitationInterval > 0 &&
      input.toolTurnCount > 0 &&
      input.toolTurnCount % this.recitationInterval === 0
    ) {
      const lines: string[] = [`Tool turn: ${input.toolTurnCount}`];
      if (input.taskGoal) {
        lines.push(`Goal: ${sanitizeReservedTags(input.taskGoal)}`);
      }
      if (input.acceptanceCriteria && input.acceptanceCriteria.length > 0) {
        lines.push(
          `Criteria: ${input.acceptanceCriteria.map((c) => sanitizeReservedTags(c)).join(' | ')}`,
        );
      }
      if (input.activeFiles && input.activeFiles.length > 0) {
        lines.push(`Active files: ${input.activeFiles.map((f) => sanitizeReservedTags(f)).join(', ')}`);
      }
      blocks.push(['<task_recitation>', ...lines, '</task_recitation>'].join('\n'));
    }

    if (blocks.length === 0) {
      return undefined;
    }

    return {
      appendMessage: {
        role: 'custom',
        customType: 'collab_delta',
        content: blocks.join('\n\n'),
      },
    };
  }
}
