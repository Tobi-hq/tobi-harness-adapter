import path from 'node:path';
import { isAllowedOrgPtcReadCapability } from '../chief/org-ptc-envelope.js';
import type { PtcLockMode } from '../types/wire.js';

export const DEFAULT_MAX_CONCURRENT_READS = 4;
export const WORKSPACE_EXCLUSIVE_KEY = '__workspace__';

const EXCLUSIVE_TOOL_NAMES = new Set([
  'shell',
  'bash',
  'sh',
  'exec',
  'run_command',
  'terminal',
  'computer_batch',
  'run_script',
  'git_commit',
  'git_checkout',
  'git_merge',
  'git_rebase',
  'git_reset',
]);

const WRITE_TOOL_NAMES = new Set([
  'apply_patch',
  'write_file',
  'writefile',
  'edit_file',
  'editfile',
  'create_file',
  'delete_file',
  'remove_file',
  'rename_file',
  'move_file',
  'copy_file',
  'mkdir',
  'append_file',
  'fs.write',
  'fs.writefile',
  'fs.applypatch',
  'fs.delete',
  'fs.rename',
]);

const READ_TOOL_NAMES = new Set([
  'read_file',
  'readfile',
  'batch_read',
  'batchread',
  'glob',
  'grep',
  'search_files',
  'list_dir',
  'ls',
  'stat',
  'diff',
  'repo.readfile',
  'repo.read_file',
  'repo.glob',
  'repo.grep',
  'repo.listdir',
  'repo.stat',
  'tobifs.status',
  'tobifs.diff',
  'tobifs.log',
  'verify.readbundle',
  'verify.read_bundle',
  'verify.status',
  'collab.status',
  'collab.list',
  'collab.read',
  'collab.get',
]);

export interface LockDescriptorHint {
  readonly readOnly?: boolean;
  readonly requiresApproval?: boolean;
  readonly lockMode?: PtcLockMode;
  readonly lockKey?: string;
}

export interface LockAcquireOptions {
  readonly signal?: AbortSignal;
}

export interface FifoRwLockStats {
  readonly activeReaders: number;
  readonly activeExclusive: boolean;
  readonly queuedWaiters: number;
  readonly maxObservedConcurrentReads: number;
  readonly totalAcquired: number;
}

interface Waiter {
  readonly mode: PtcLockMode;
  readonly key: string;
  readonly grant: () => void;
  readonly reject: (err: unknown) => void;
  readonly onAbort?: () => void;
  readonly signal?: AbortSignal;
  settled: boolean;
}

/**
 * Normalize a workspace or file path into a stable lock key.
 */
export function normalizeLockKey(rawPath?: string, workspaceRoot?: string): string {
  if (!rawPath || rawPath.trim() === '' || rawPath === WORKSPACE_EXCLUSIVE_KEY) {
    return WORKSPACE_EXCLUSIVE_KEY;
  }

  const slashNormalized = rawPath.trim().replaceAll('\\', '/');
  const resolved = workspaceRoot
    ? path.posix.resolve(workspaceRoot.replaceAll('\\', '/'), slashNormalized)
    : path.posix.normalize(slashNormalized);

  if (resolved.length > 1 && resolved.endsWith('/')) {
    return resolved.slice(0, -1);
  }
  return resolved;
}

/**
 * Infer lock mode and normalized path/workspace key for a PTC tool call.
 * Fail-closed: unknown tools without an explicit readOnly hint take an exclusive barrier.
 */
export function inferLockMode(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
  hint?: LockDescriptorHint,
  workspaceRoot?: string,
): { mode: PtcLockMode; key: string } {
  const normalizedName = toolName.trim().toLowerCase();

  if (hint?.requiresApproval) {
    return { mode: 'exclusive', key: WORKSPACE_EXCLUSIVE_KEY };
  }

  if (hint?.lockMode) {
    const rawKey =
      hint.lockKey ??
      (hint.lockMode === 'exclusive' ? WORKSPACE_EXCLUSIVE_KEY : extractPathArg(args));
    return {
      mode: hint.lockMode,
      key: normalizeLockKey(rawKey, workspaceRoot),
    };
  }

  if (EXCLUSIVE_TOOL_NAMES.has(normalizedName)) {
    return { mode: 'exclusive', key: WORKSPACE_EXCLUSIVE_KEY };
  }

  if (WRITE_TOOL_NAMES.has(normalizedName)) {
    return {
      mode: 'write',
      key: normalizeLockKey(extractPathArg(args), workspaceRoot),
    };
  }

  if (
    hint?.readOnly === true ||
    READ_TOOL_NAMES.has(normalizedName) ||
    isAllowedOrgPtcReadCapability(toolName.trim())
  ) {
    return {
      mode: 'read',
      key: normalizeLockKey(extractPathArg(args), workspaceRoot),
    };
  }

  return { mode: 'exclusive', key: WORKSPACE_EXCLUSIVE_KEY };
}

function extractPathArg(args: Readonly<Record<string, unknown>>): string | undefined {
  for (const field of ['path', 'file', 'filePath', 'file_path', 'target', 'dir', 'cwd']) {
    const value = args[field];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value;
    }
  }
  return undefined;
}

/**
 * Single strict-FIFO Async Readers-Writer Lock for QuickJS PTC tool dispatch.
 *
 * Guarantees:
 * - Contiguous read-only calls run up to `maxConcurrentReads` (default 4) concurrently.
 * - Any queued write (`apply_patch`, `write_file`), `shell` (workspace-exclusive), or
 *   approval-gated call drains prior reads and holds an exclusive barrier blocking
 *   subsequent reads/writes in strict FIFO program order (zero writer starvation,
 *   zero read bypassing a queued write).
 * - Release is idempotent and `run()` always releases on throw/reject/timeout/abort.
 */
export class FifoRwLock {
  readonly maxConcurrentReads: number;
  private activeReaders = 0;
  private activeExclusive = false;
  private activeExclusiveKey: string | undefined;
  private readonly activeReaderKeys = new Map<string, number>();
  private readonly queue: Waiter[] = [];
  private maxObservedConcurrentReads = 0;
  private totalAcquired = 0;

  constructor(options: { maxConcurrentReads?: number } = {}) {
    const maxReads = options.maxConcurrentReads ?? DEFAULT_MAX_CONCURRENT_READS;
    if (!Number.isInteger(maxReads) || maxReads < 1) {
      throw new RangeError(`maxConcurrentReads must be a positive integer, got ${maxReads}`);
    }
    this.maxConcurrentReads = maxReads;
  }

  acquire(
    mode: PtcLockMode,
    rawKey: string = WORKSPACE_EXCLUSIVE_KEY,
    options: LockAcquireOptions = {},
  ): Promise<() => void> {
    const key = normalizeLockKey(rawKey);
    const { signal } = options;

    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal.reason));
    }

    if (this.queue.length === 0 && this.canGrant(mode)) {
      return Promise.resolve(this.enter(mode, key));
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        mode,
        key,
        settled: false,
        signal,
        grant: () => {
          if (waiter.settled) return;
          waiter.settled = true;
          this.detachAbort(waiter);
          resolve(this.enter(mode, key));
        },
        reject: (err: unknown) => {
          if (waiter.settled) return;
          waiter.settled = true;
          this.detachAbort(waiter);
          reject(err);
        },
      };

      if (signal) {
        const onAbort = () => {
          if (waiter.settled) return;
          const idx = this.queue.indexOf(waiter);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
          }
          waiter.reject(createAbortError(signal.reason));
          this.drain();
        };
        (waiter as { onAbort?: () => void }).onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.queue.push(waiter);
    });
  }

  async run<T>(
    mode: PtcLockMode,
    rawKey: string,
    fn: () => Promise<T>,
    options: LockAcquireOptions = {},
  ): Promise<T> {
    const release = await this.acquire(mode, rawKey, options);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  getStats(): FifoRwLockStats {
    return {
      activeReaders: this.activeReaders,
      activeExclusive: this.activeExclusive,
      queuedWaiters: this.queue.length,
      maxObservedConcurrentReads: this.maxObservedConcurrentReads,
      totalAcquired: this.totalAcquired,
    };
  }

  getActiveExclusiveKey(): string | undefined {
    return this.activeExclusiveKey;
  }

  getActiveReaderKeys(): readonly string[] {
    return [...this.activeReaderKeys.keys()];
  }

  private canGrant(mode: PtcLockMode): boolean {
    if (this.activeExclusive) {
      return false;
    }
    if (mode === 'read') {
      return this.activeReaders < this.maxConcurrentReads;
    }
    return this.activeReaders === 0;
  }

  private enter(mode: PtcLockMode, key: string): () => void {
    this.totalAcquired += 1;
    let released = false;

    if (mode === 'read') {
      this.activeReaders += 1;
      this.activeReaderKeys.set(key, (this.activeReaderKeys.get(key) ?? 0) + 1);
      if (this.activeReaders > this.maxObservedConcurrentReads) {
        this.maxObservedConcurrentReads = this.activeReaders;
      }

      return () => {
        if (released) return;
        released = true;
        this.activeReaders -= 1;
        const count = (this.activeReaderKeys.get(key) ?? 1) - 1;
        if (count <= 0) {
          this.activeReaderKeys.delete(key);
        } else {
          this.activeReaderKeys.set(key, count);
        }
        this.drain();
      };
    }

    this.activeExclusive = true;
    this.activeExclusiveKey = key;

    return () => {
      if (released) return;
      released = true;
      this.activeExclusive = false;
      this.activeExclusiveKey = undefined;
      this.drain();
    };
  }

  private drain(): void {
    while (this.queue.length > 0) {
      const head = this.queue[0];
      if (!head) break;
      if (head.settled) {
        this.queue.shift();
        continue;
      }
      if (!this.canGrant(head.mode)) {
        break;
      }
      this.queue.shift();
      head.grant();
      if (head.mode !== 'read') {
        break;
      }
    }
  }

  private detachAbort(waiter: Waiter): void {
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
  }
}

function createAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(reason ? String(reason) : 'Lock acquisition aborted');
  err.name = 'AbortError';
  return err;
}
