import type { AckReceipt, CollabDelta } from '../types/index.js';
import { TobiAdapterError } from '../types/index.js';

export const DEFAULT_MAX_ACK_REMINDERS = 2;

/**
 * Explicit read-only tool allowlist (fail-closed for all unknown or mutating tools).
 * Covers file readers, search, read-only `tobi-sandbox` / `tobifs` / `tobi-collab` /
 * `tobi-verify` queries, and `collab_ack` itself so parallel tool turns never deadlock.
 */
export const DEFAULT_READ_ONLY_TOOLS = new Set([
  'collab_ack',
  'read_file',
  'read',
  'view_file',
  'glob',
  'grep',
  'search',
  'find',
  'list_dir',
  'ls',
  'stat',
  'cat',
  'head',
  'tail',
  'tool_search',
  'batch_read',
  'fs.read',
  'fs.batchRead',
  'fs.diff',
  'fs.stat',
  'fs.list',
  'metrics.get',
  'exec.bg_list',
  'tobifs.status',
  'tobifs.diff',
  'verify.readBundle',
  'collab.read_map',
  'collab.query_decisions',
  'collab.ready_work',
  'read_map',
  'query_decisions',
  'ready_work',
]);

export interface PendingAckItem {
  readonly deltaId: string;
  readonly contractId: string;
  readonly version: number;
  readonly kind: CollabDelta['kind'];
  readonly summary: string;
}

export interface AckGatePreToolDecision {
  readonly allowed: boolean;
  readonly action: 'allow' | 'prompt_ack' | 'compact_restart';
  readonly reminderCount: number;
  readonly maxReminders: number;
  readonly pending: readonly PendingAckItem[];
  readonly message?: string;
}

export interface AckGateOptions {
  readonly maxReminders?: number;
  readonly isMutatingTool?: (toolName: string) => boolean;
  readonly readOnlyTools?: readonly string[];
  readonly now?: () => string;
}

function keyFor(contractId: string, version: number): string {
  return `${contractId}@${version}`;
}

/**
 * Deadlock-free `collab_ack(contract_id, version)` PreToolUse gate.
 *
 * - Fails closed: locks all mutating and unknown tools (including `fs.writeBegin`,
 *   `fs.writeChunk`, `fs.unlink`, `fs.mkdir`, `fs.rename`, `run_code`,
 *   `playwright.run_script`, `computer_batch`, `terminal`, `pty`, `replace_in_file`)
 *   when breaking contract / reversion deltas are unacknowledged.
 * - Always allows `collab_ack` and explicitly allowlisted read-only tools so
 *   parallel tool turns never deadlock.
 * - Caps blocking reminders at `maxReminders` (default 2) before auto-triggering `COMPACT_RESTART`.
 * - Rejects fabricated `acknowledge` versions higher than any recorded/pending version.
 */
export class CollabAckGate {
  private readonly maxReminders: number;
  private readonly isMutatingTool: (toolName: string) => boolean;
  private readonly now: () => string;
  private readonly pending = new Map<string, PendingAckItem>();
  private readonly maxKnownVersion = new Map<string, number>();
  private readonly receipts: AckReceipt[] = [];
  private reminderCount = 0;

  constructor(options: AckGateOptions = {}) {
    this.maxReminders = options.maxReminders ?? DEFAULT_MAX_ACK_REMINDERS;
    const readOnlySet = new Set(DEFAULT_READ_ONLY_TOOLS);
    if (options.readOnlyTools) {
      for (const tool of options.readOnlyTools) {
        readOnlySet.add(tool);
      }
    }
    this.isMutatingTool =
      options.isMutatingTool ?? ((toolName: string) => !readOnlySet.has(toolName));
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /**
   * Registers any breaking or ACK-requiring deltas.
   * Returns true if at least one new ACK requirement was recorded.
   */
  recordDeltas(deltas: readonly CollabDelta[]): boolean {
    let added = false;
    for (const delta of deltas) {
      const needsAck =
        delta.requiresAck || delta.breaking || delta.kind === 'REVERSION_CASCADE';
      if (!needsAck) continue;
      const contractId = delta.contractId ?? delta.id;
      const version = delta.version ?? delta.seq;
      const prevMax = this.maxKnownVersion.get(contractId);
      if (prevMax === undefined || version > prevMax) {
        this.maxKnownVersion.set(contractId, version);
      }
      const key = keyFor(contractId, version);
      if (!this.pending.has(key)) {
        this.pending.set(key, {
          deltaId: delta.id,
          contractId,
          version,
          kind: delta.kind,
          summary: delta.summary,
        });
        added = true;
      }
    }
    return added;
  }

  get hasPendingAcks(): boolean {
    return this.pending.size > 0;
  }

  getPending(): readonly PendingAckItem[] {
    return [...this.pending.values()];
  }

  getReceipts(): readonly AckReceipt[] {
    return [...this.receipts];
  }

  getReminderCount(): number {
    return this.reminderCount;
  }

  /**
   * Evaluates a `PreToolUse` invocation.
   */
  evaluatePreToolUse(toolName: string): AckGatePreToolDecision {
    if (!this.hasPendingAcks || toolName === 'collab_ack' || !this.isMutatingTool(toolName)) {
      return {
        allowed: true,
        action: 'allow',
        reminderCount: this.reminderCount,
        maxReminders: this.maxReminders,
        pending: this.getPending(),
      };
    }

    const pendingList = this.getPending();
    const contractRefs = pendingList
      .map((item) => `${item.contractId}@v${item.version}`)
      .join(', ');

    if (this.reminderCount >= this.maxReminders) {
      return {
        allowed: false,
        action: 'compact_restart',
        reminderCount: this.reminderCount,
        maxReminders: this.maxReminders,
        pending: pendingList,
        message: `Unacknowledged breaking delta(s) [${contractRefs}] exceeded ${this.maxReminders} reminders; auto-triggering COMPACT_RESTART.`,
      };
    }

    this.reminderCount += 1;
    return {
      allowed: false,
      action: 'prompt_ack',
      reminderCount: this.reminderCount,
      maxReminders: this.maxReminders,
      pending: pendingList,
      message: `Tool '${toolName}' is locked pending acknowledgement (${this.reminderCount}/${this.maxReminders}). Call collab_ack(contract_id, version) for: ${contractRefs}.`,
    };
  }

  /**
   * Records a `collab_ack(contract_id, version)` call and unlocks file-mutating
   * tools once all pending breaking deltas have been acknowledged.
   *
   * Rejects fabricated versions higher than the highest known/pending version
   * recorded for `contractId`.
   */
  acknowledge(contractId: string, version: number, workerId: string): AckReceipt {
    if (!Number.isFinite(version) || !Number.isInteger(version) || version < 1) {
      throw new TobiAdapterError(
        'CONTRACT_ACK_REQUIRED',
        `Invalid collab_ack version '${version}' for contract '${contractId}'; version must be a positive integer >= 1.`,
        { details: { contractId, version } },
      );
    }

    const knownMax = this.maxKnownVersion.get(contractId);
    if (knownMax !== undefined && version > knownMax) {
      throw new TobiAdapterError(
        'CONTRACT_ACK_REQUIRED',
        `Rejected fabricated collab_ack for '${contractId}@v${version}': highest known version is v${knownMax}.`,
        { details: { contractId, version, maxKnownVersion: knownMax } },
      );
    }

    if (knownMax === undefined) {
      throw new TobiAdapterError(
        'CONTRACT_ACK_REQUIRED',
        `Cannot acknowledge unknown contract '${contractId}@v${version}' with no recorded delta.`,
        { details: { contractId, version } },
      );
    }

    const matchingKeys: string[] = [];
    for (const [key, item] of this.pending.entries()) {
      if (item.contractId === contractId && item.version <= version) {
        matchingKeys.push(key);
      }
    }

    if (matchingKeys.length === 0) {
      throw new TobiAdapterError(
        'CONTRACT_ACK_REQUIRED',
        `No pending lock matches collab_ack('${contractId}', ${version}).`,
        { details: { contractId, version } },
      );
    }

    for (const key of matchingKeys) {
      this.pending.delete(key);
    }

    if (this.pending.size === 0) {
      this.reminderCount = 0;
    }

    const receipt: AckReceipt = {
      contractId,
      version,
      workerId,
      acknowledgedAt: this.now(),
    };
    this.receipts.push(receipt);
    return receipt;
  }

  reset(): void {
    this.pending.clear();
    this.maxKnownVersion.clear();
    this.reminderCount = 0;
  }
}
