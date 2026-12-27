import type { BatchReadEntry, BatchReadResult } from '../types/compute.js';
import { SANDBOX_RPC_ERROR_CODES, TobiAdapterError } from '../types/errors.js';
import { mapRpcErrorToAdapterCode } from './agentd-protocol.js';
import { attachOpenat2Flags, normalizeWorkspaceRelativePath } from './path-guard.js';

export interface RpcRoundTripTransport {
  sendRpc<T = unknown>(method: string, params: Record<string, unknown>): Promise<T>;
  close(): Promise<void>;
}

export interface RawBatchReadResponse {
  readonly files: readonly RawBatchReadEntry[];
}

export type RawBatchReadEntry =
  | {
      readonly path: string;
      readonly ok: true;
      readonly size: number;
      readonly sha256: string;
      readonly mode: number;
      readonly content_b64: string;
      readonly truncated: boolean;
    }
  | {
      readonly path: string;
      readonly ok: false;
      readonly error: {
        readonly code: number;
        readonly message: string;
      };
    };

export function mapRawBatchReadResponse(raw: RawBatchReadResponse): BatchReadResult {
  const files: BatchReadEntry[] = raw.files.map((entry) => {
    if (entry.ok) {
      return {
        path: entry.path,
        ok: true,
        size: entry.size,
        sha256: entry.sha256,
        mode: entry.mode,
        contentBase64: entry.content_b64,
        truncated: entry.truncated,
      };
    }
    return {
      path: entry.path,
      ok: false,
      error: {
        code: entry.error.code,
        message: entry.error.message,
      },
    };
  });
  return { files };
}

interface PendingCoalescedRead {
  readonly path: string;
  readonly maxBytes?: number;
  readonly resolve: (entry: BatchReadEntry) => void;
  readonly reject: (err: unknown) => void;
}

/**
 * Remote batch / WebSocket-compatible RPC transport adapter.
 * Collapses parallel `fs.batchRead(paths[])` calls into 1 RTT and supports
 * microtask-coalesced `readCoalesced(path)` calls.
 */
export class BatchRpcTransport {
  private readonly transport: RpcRoundTripTransport;
  private rpcCalls = 0;
  private collapsedReads = 0;
  private pendingCoalesced: PendingCoalescedRead[] = [];
  private flushScheduled = false;

  constructor(transport: RpcRoundTripTransport) {
    this.transport = transport;
  }

  get rpcCallCount(): number {
    return this.rpcCalls;
  }

  get collapsedReadCount(): number {
    return this.collapsedReads;
  }

  resetStats(): void {
    this.rpcCalls = 0;
    this.collapsedReads = 0;
  }

  async sendRpc<T = unknown>(method: string, params: Record<string, unknown>): Promise<T> {
    this.rpcCalls += 1;
    return this.transport.sendRpc<T>(method, params);
  }

  async batchRead(paths: readonly string[], maxBytesPerFile?: number): Promise<BatchReadResult> {
    if (paths.length === 0) {
      return { files: [] };
    }
    const normalizedPaths = paths.map((p) => normalizeWorkspaceRelativePath(p));
    const params = attachOpenat2Flags({
      paths: normalizedPaths,
      ...(maxBytesPerFile !== undefined ? { max_bytes_per_file: maxBytesPerFile } : {}),
    });

    this.rpcCalls += 1;
    this.collapsedReads += normalizedPaths.length;

    const raw = await this.transport.sendRpc<RawBatchReadResponse>('fs.batchRead', params);
    return mapRawBatchReadResponse(raw);
  }

  /**
   * Queues a single-file read and coalesces all reads issued in the same
   * microtask turn into a single `fs.batchRead` RPC round-trip (1 RTT).
   */
  readCoalesced(filePath: string, maxBytesPerFile?: number): Promise<BatchReadEntry> {
    const normalized = normalizeWorkspaceRelativePath(filePath);
    return new Promise<BatchReadEntry>((resolve, reject) => {
      this.pendingCoalesced.push({ path: normalized, maxBytes: maxBytesPerFile, resolve, reject });
      if (!this.flushScheduled) {
        this.flushScheduled = true;
        queueMicrotask(() => {
          void this.flushCoalesced();
        });
      }
    });
  }

  private async flushCoalesced(): Promise<void> {
    const batch = this.pendingCoalesced;
    this.pendingCoalesced = [];
    this.flushScheduled = false;
    if (batch.length === 0) return;

    const uniquePaths: string[] = [];
    const seen = new Set<string>();
    let hasUnbounded = false;
    let maxFinite: number | undefined;

    for (const item of batch) {
      if (!seen.has(item.path)) {
        seen.add(item.path);
        uniquePaths.push(item.path);
      }
      if (item.maxBytes === undefined) {
        hasUnbounded = true;
      } else {
        maxFinite = maxFinite === undefined ? item.maxBytes : Math.max(maxFinite, item.maxBytes);
      }
    }
    const maxBytesPerFile = hasUnbounded ? undefined : maxFinite;

    try {
      const result = await this.batchRead(uniquePaths, maxBytesPerFile);
      const byPath = new Map<string, BatchReadEntry>();
      for (const entry of result.files) {
        byPath.set(entry.path, entry);
      }
      for (const item of batch) {
        const entry = byPath.get(item.path);
        if (!entry) {
          item.reject(
            new TobiAdapterError('SANDBOX_RPC_ERROR', `Missing batchRead entry for ${item.path}`, {
              rpcCode: SANDBOX_RPC_ERROR_CODES.NOT_FOUND,
            }),
          );
          continue;
        }
        if (entry.ok && item.maxBytes !== undefined) {
          const decoded = Buffer.from(entry.contentBase64, 'base64');
          if (decoded.byteLength > item.maxBytes) {
            item.resolve({
              ...entry,
              contentBase64: decoded.subarray(0, item.maxBytes).toString('base64'),
              truncated: true,
            });
            continue;
          }
        }
        item.resolve(entry);
      }
    } catch (err) {
      for (const item of batch) {
        item.reject(err);
      }
    }
  }

  async close(): Promise<void> {
    const remaining = this.pendingCoalesced;
    this.pendingCoalesced = [];
    this.flushScheduled = false;
    const cancelErr = new TobiAdapterError('SANDBOX_CANCELLED', 'Batch transport closed');
    for (const item of remaining) {
      item.reject(cancelErr);
    }
    await this.transport.close();
  }
}

export interface WebSocketLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'close', listener: () => void): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
}

interface PendingWsRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * Wraps a WebSocket-compatible JSON-RPC 2.0 endpoint as an `RpcRoundTripTransport`
 * suitable for cloud sandboxes using `BatchRpcTransport`.
 */
export class WebSocketRpcAdapter implements RpcRoundTripTransport {
  private readonly ws: WebSocketLike;
  private readonly pending = new Map<number, PendingWsRequest>();
  private readonly requestTimeoutMs: number;
  private nextId = 1;
  private closed = false;

  constructor(ws: WebSocketLike, options: { requestTimeoutMs?: number } = {}) {
    this.ws = ws;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30000;

    ws.addEventListener('message', (event) => {
      this.handleMessage(event.data);
    });
    ws.addEventListener('close', () => {
      this.rejectAll(new TobiAdapterError('SANDBOX_UNAVAILABLE', 'WebSocket transport closed'));
    });
    ws.addEventListener('error', (err) => {
      this.rejectAll(
        new TobiAdapterError('SANDBOX_UNAVAILABLE', 'WebSocket transport error', { cause: err }),
      );
    });
  }

  private handleMessage(rawData: unknown): void {
    let parsed: {
      id?: number;
      result?: unknown;
      error?: { code: number; message: string; data?: unknown };
    };
    try {
      const text = typeof rawData === 'string' ? rawData : String(rawData);
      parsed = JSON.parse(text) as typeof parsed;
    } catch {
      return;
    }
    if (typeof parsed.id !== 'number') return;
    const req = this.pending.get(parsed.id);
    if (!req) return;
    this.pending.delete(parsed.id);
    clearTimeout(req.timer);

    if (parsed.error) {
      req.reject(
        new TobiAdapterError(mapRpcErrorToAdapterCode(parsed.error.code), parsed.error.message, {
          rpcCode: parsed.error.code,
          details:
            parsed.error.data && typeof parsed.error.data === 'object'
              ? (parsed.error.data as Record<string, unknown>)
              : undefined,
        }),
      );
    } else {
      req.resolve(parsed.result);
    }
  }

  sendRpc<T = unknown>(method: string, params: Record<string, unknown>): Promise<T> {
    if (this.closed) {
      return Promise.reject(new TobiAdapterError('SANDBOX_UNAVAILABLE', 'WebSocket adapter is closed'));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new TobiAdapterError('SANDBOX_TIMEOUT', `WebSocket RPC timed out: ${method}`));
      }, this.requestTimeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new TobiAdapterError('SANDBOX_UNAVAILABLE', `Failed to send RPC: ${method}`, { cause: err }));
      }
    });
  }

  private rejectAll(err: TobiAdapterError): void {
    this.closed = true;
    for (const [, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(err);
    }
    this.pending.clear();
  }

  async close(): Promise<void> {
    if (!this.closed) {
      this.rejectAll(new TobiAdapterError('SANDBOX_CANCELLED', 'WebSocket adapter closed'));
      this.ws.close();
    }
  }
}
