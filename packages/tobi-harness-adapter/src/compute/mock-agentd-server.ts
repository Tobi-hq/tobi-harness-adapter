import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
} from 'node:fs/promises';
import * as net from 'node:net';
import * as path from 'node:path';
import {
  AGENTD_CONSTANTS,
  AGENTD_EXEC_STREAM_TAGS,
  AGENTD_FRAME_TYPES,
  type AgentdFrame,
  type AgentdRpcRequest,
} from '../types/compute.js';
import { SANDBOX_RPC_ERROR_CODES, TobiAdapterError } from '../types/errors.js';
import {
  AgentdFrameDecoder,
  AgentdPriorityScheduler,
  chunkPayload,
  CREDIT_REFILL_THRESHOLD,
  decodeCreditPayload,
  decodeJsonPayload,
  encodeCreditPayload,
  encodeExecDataPayload,
  encodeFrame,
  encodeJsonPayload,
  INITIAL_CREDIT_WINDOW,
  isKnownFrameType,
  MAX_PAYLOAD_SIZE,
} from './agentd-protocol.js';
import { assertWithinWorkspace, isExcludedMetadataPath } from './path-guard.js';

export interface MockAgentdServerOptions {
  readonly socketPath: string;
  readonly workspaceRoot: string;
  readonly initialSendCredit?: number;
  readonly creditRefillThreshold?: number;
  readonly onFrameReceived?: (frame: AgentdFrame) => void;
  readonly onRpcRequest?: (req: AgentdRpcRequest, streamId: number) => void;
}

interface ActiveExecJob {
  readonly jobId: string;
  readonly streamId: number;
  readonly child: ChildProcess;
  cancelled: boolean;
  timedOut: boolean;
}

interface StreamFlushWaiter {
  remaining: number;
  onDrained?: () => void;
}

interface ConnectionState {
  readonly socket: net.Socket;
  readonly decoder: AgentdFrameDecoder;
  readonly scheduler: AgentdPriorityScheduler;
  readonly activeJobs: Map<string, ActiveExecJob>;
  readonly jobsByStream: Map<number, ActiveExecJob>;
  readonly streamWaiters: Map<number, StreamFlushWaiter>;
  readonly cancelledStreams: Set<number>;
  recvConsumedBytes: number;
  waitingForDrain: boolean;
  draining: boolean;
  closed: boolean;
}

function sha256Hex(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

function toRpcError(err: unknown): { code: number; message: string; data?: unknown } {
  if (err instanceof TobiAdapterError) {
    return {
      code: err.rpcCode ?? SANDBOX_RPC_ERROR_CODES.INTERNAL_ERROR,
      message: err.message,
      ...(err.details ? { data: err.details } : {}),
    };
  }
  const nodeErr = err as NodeJS.ErrnoException;
  if (nodeErr?.code === 'ENOENT') {
    return { code: SANDBOX_RPC_ERROR_CODES.NOT_FOUND, message: nodeErr.message };
  }
  if (nodeErr?.code === 'EACCES' || nodeErr?.code === 'EPERM') {
    return { code: SANDBOX_RPC_ERROR_CODES.POLICY_DENIED, message: nodeErr.message };
  }
  return {
    code: SANDBOX_RPC_ERROR_CODES.INTERNAL_ERROR,
    message: err instanceof Error ? err.message : String(err),
  };
}

function matchesSimpleGlob(relPath: string, pattern: string): boolean {
  const normPath = relPath.replace(/\\/g, '/');
  const normPat = pattern.replace(/\\/g, '/');
  if (normPat.endsWith('/**')) {
    const prefix = normPat.slice(0, -3);
    return normPath === prefix || normPath.startsWith(prefix + '/');
  }
  const escaped = normPat
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE_STAR::')
    .replace(/\*/g, '[^/]*')
    .replace(/::DOUBLE_STAR::/g, '.*');
  return new RegExp(`^${escaped}$`).test(normPath);
}

/**
 * Real Unix Domain Socket `agentd/2` server implementing:
 * - `fs.read` (Lane 1 DATA streaming with credit window + RES + END)
 * - `fs.batchRead` (single-RTT multi-file read)
 * - `fs.writeCAS` (single-critical-section per-path mutex: SHA-256 verify -> temp -> fsync -> rename)
 * - `fs.diff` (excludes `.tobifs/`, `.tobi-collab/`, `.tobi-verify/`)
 * - `exec.start` / `exec.cancel` (tagged 0x01 stdout / 0x02 stderr Lane 1 streaming + Lane 0 CANCEL)
 * - `metrics.get`
 * - `PING`/`PONG` heartbeat & `CREDIT` flow control
 */
export class MockAgentdServer {
  private readonly socketPath: string;
  private readonly workspaceRoot: string;
  private readonly initialSendCredit: number;
  private readonly creditRefillThreshold: number;
  private readonly onFrameReceived?: (frame: AgentdFrame) => void;
  private readonly onRpcRequest?: (req: AgentdRpcRequest, streamId: number) => void;

  private server: net.Server | null = null;
  private readonly connections = new Set<ConnectionState>();
  private readonly pathLocks = new Map<string, Promise<void>>();
  private readonly idempotencyKeys = new Map<string, string>();
  private static readonly MAX_IDEMPOTENCY_KEYS = 1024;
  private readonly startTimeMs = Date.now();
  private baselineManifest: Map<string, string> = new Map();
  private totalRpcCount = 0;

  constructor(options: MockAgentdServerOptions) {
    this.socketPath = options.socketPath;
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.initialSendCredit = options.initialSendCredit ?? INITIAL_CREDIT_WINDOW;
    this.creditRefillThreshold = options.creditRefillThreshold ?? CREDIT_REFILL_THRESHOLD;
    this.onFrameReceived = options.onFrameReceived;
    this.onRpcRequest = options.onRpcRequest;
  }

  get rpcCount(): number {
    return this.totalRpcCount;
  }

  resetRpcCount(): void {
    this.totalRpcCount = 0;
  }

  private get isWindowsNamedPipe(): boolean {
    return /^\\\\\.\\pipe\\/i.test(this.socketPath);
  }

  async start(): Promise<void> {
    if (!this.isWindowsNamedPipe) {
      await mkdir(path.dirname(this.socketPath), { recursive: true });
      await rm(this.socketPath, { force: true });
    }
    this.baselineManifest = await this.scanWorkspaceHashes();

    await new Promise<void>((resolve, reject) => {
      const server = net.createServer((socket) => {
        this.handleConnection(socket);
      });
      server.once('error', reject);
      server.listen(this.socketPath, () => {
        server.removeListener('error', reject);
        this.server = server;
        resolve();
      });
    });
  }

  private async withPathLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.pathLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => gate);
    this.pathLocks.set(key, chained);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.pathLocks.get(key) === chained) {
        this.pathLocks.delete(key);
      }
    }
  }

  private handleConnection(socket: net.Socket): void {
    const conn: ConnectionState = {
      socket,
      decoder: new AgentdFrameDecoder(),
      scheduler: new AgentdPriorityScheduler(this.initialSendCredit),
      activeJobs: new Map(),
      jobsByStream: new Map(),
      streamWaiters: new Map(),
      cancelledStreams: new Set(),
      recvConsumedBytes: 0,
      waitingForDrain: false,
      draining: false,
      closed: false,
    };
    this.connections.add(conn);

    socket.on('data', (chunk: Buffer) => {
      if (conn.closed) return;
      let frames: AgentdFrame[];
      try {
        frames = conn.decoder.push(chunk);
      } catch (err) {
        conn.closed = true;
        conn.scheduler.clear();
        const rpcErr = toRpcError(err);
        try {
          conn.socket.write(
            encodeFrame({
              lane: 0,
              type: AGENTD_FRAME_TYPES.ERR,
              streamId: 0,
              payload: encodeJsonPayload({ id: null, error: rpcErr }),
            }),
          );
        } catch {
          // Ignore write error while tearing down overflowing socket.
        }
        socket.end();
        return;
      }

      for (const frame of frames) {
        this.onFrameReceived?.(frame);
        this.handleFrame(conn, frame);
      }
    });

    socket.on('drain', () => {
      conn.waitingForDrain = false;
      this.flush(conn);
    });

    const cleanup = () => {
      if (conn.closed) return;
      conn.closed = true;
      conn.scheduler.clear();
      for (const [, job] of conn.activeJobs) {
        job.cancelled = true;
        try {
          job.child.kill('SIGKILL');
        } catch {
          // Process already exited.
        }
      }
      conn.activeJobs.clear();
      conn.jobsByStream.clear();
      conn.streamWaiters.clear();
      conn.cancelledStreams.clear();
      this.connections.delete(conn);
    };

    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  private enqueueBulkData(conn: ConnectionState, streamId: number, payload: Uint8Array): void {
    if (conn.closed || conn.cancelledStreams.has(streamId)) return;
    let waiter = conn.streamWaiters.get(streamId);
    if (!waiter) {
      waiter = { remaining: 0 };
      conn.streamWaiters.set(streamId, waiter);
    }
    waiter.remaining += 1;
    this.enqueue(conn, {
      lane: 1,
      type: AGENTD_FRAME_TYPES.DATA,
      streamId,
      payload,
    });
  }

  private afterStreamDataDrained(conn: ConnectionState, streamId: number, fn: () => void): void {
    const waiter = conn.streamWaiters.get(streamId);
    if (!waiter || waiter.remaining === 0) {
      fn();
      return;
    }
    waiter.onDrained = fn;
    this.flush(conn);
  }

  private enqueue(conn: ConnectionState, frame: AgentdFrame): void {
    if (conn.closed) return;
    conn.scheduler.enqueue(frame);
    this.flush(conn);
  }

  private flush(conn: ConnectionState): void {
    if (conn.draining || conn.waitingForDrain || conn.closed) return;
    conn.draining = true;
    try {
      while (!conn.closed && !conn.waitingForDrain) {
        const next = conn.scheduler.drainNext();
        if (!next) break;
        const ok = conn.socket.write(encodeFrame(next));
        if (next.lane === 1 && next.type === AGENTD_FRAME_TYPES.DATA) {
          const waiter = conn.streamWaiters.get(next.streamId);
          if (waiter) {
            waiter.remaining -= 1;
            if (waiter.remaining <= 0) {
              conn.streamWaiters.delete(next.streamId);
              const cb = waiter.onDrained;
              if (cb) {
                cb();
              }
            }
          }
        }
        if (!ok) {
          conn.waitingForDrain = true;
          break;
        }
      }
    } finally {
      conn.draining = false;
    }
  }

  private sendRes(conn: ConnectionState, streamId: number, id: string | number, result: unknown): void {
    this.enqueue(conn, {
      lane: 0,
      type: AGENTD_FRAME_TYPES.RES,
      streamId,
      payload: encodeJsonPayload({ id, result }),
    });
  }

  private sendErr(
    conn: ConnectionState,
    streamId: number,
    id: string | number | null,
    error: { code: number; message: string; data?: unknown },
  ): void {
    this.enqueue(conn, {
      lane: 0,
      type: AGENTD_FRAME_TYPES.ERR,
      streamId,
      payload: encodeJsonPayload({ id, error }),
    });
  }

  private sendEnd(conn: ConnectionState, streamId: number): void {
    this.enqueue(conn, {
      lane: 0,
      type: AGENTD_FRAME_TYPES.END,
      streamId,
      payload: new Uint8Array(0),
    });
  }

  private handleFrame(conn: ConnectionState, frame: AgentdFrame): void {
    if (!isKnownFrameType(frame.type)) {
      if (frame.streamId !== 0) {
        this.sendErr(conn, frame.streamId, null, {
          code: SANDBOX_RPC_ERROR_CODES.INVALID_REQUEST,
          message: `Unknown frame type: ${frame.type}`,
        });
      }
      return;
    }

    switch (frame.type) {
      case AGENTD_FRAME_TYPES.PING: {
        this.enqueue(conn, {
          lane: 0,
          type: AGENTD_FRAME_TYPES.PONG,
          streamId: 0,
          payload: frame.payload,
        });
        return;
      }

      case AGENTD_FRAME_TYPES.PONG:
        return;

      case AGENTD_FRAME_TYPES.CREDIT: {
        try {
          const delta = decodeCreditPayload(frame.payload);
          conn.scheduler.addCredit(delta);
          this.flush(conn);
        } catch (err) {
          this.sendErr(conn, 0, null, toRpcError(err));
        }
        return;
      }

      case AGENTD_FRAME_TYPES.DATA: {
        conn.recvConsumedBytes += frame.payload.byteLength;
        if (conn.recvConsumedBytes >= this.creditRefillThreshold) {
          const grant = conn.recvConsumedBytes;
          conn.recvConsumedBytes = 0;
          this.enqueue(conn, {
            lane: 0,
            type: AGENTD_FRAME_TYPES.CREDIT,
            streamId: 0,
            payload: encodeCreditPayload(grant),
          });
        }
        return;
      }

      case AGENTD_FRAME_TYPES.CANCEL: {
        // R2-M2: Track cancelled streams, purge queued Lane 1 DATA/waiters immediately,
        // and kill any matching exec job so no trailing frames leak after CANCEL.
        conn.cancelledStreams.add(frame.streamId);
        conn.scheduler.purgeStream(frame.streamId);
        conn.streamWaiters.delete(frame.streamId);
        const job = conn.jobsByStream.get(frame.streamId);
        if (job) {
          job.cancelled = true;
          try {
            job.child.kill('SIGTERM');
          } catch {
            // Already gone.
          }
          const killTimer = setTimeout(() => {
            try {
              job.child.kill('SIGKILL');
            } catch {
              // Already gone.
            }
          }, 500);
          killTimer.unref?.();
        }
        return;
      }

      case AGENTD_FRAME_TYPES.REQ: {
        let req: AgentdRpcRequest;
        try {
          req = decodeJsonPayload<AgentdRpcRequest>(frame.payload);
        } catch (err) {
          this.sendErr(conn, frame.streamId, null, toRpcError(err));
          return;
        }
        this.totalRpcCount += 1;
        this.onRpcRequest?.(req, frame.streamId);
        void this.dispatchRpc(conn, frame.streamId, req);
        return;
      }

      default:
        return;
    }
  }

  private async dispatchRpc(
    conn: ConnectionState,
    streamId: number,
    req: AgentdRpcRequest,
  ): Promise<void> {
    if (typeof req.idempotency_key === 'string' && req.idempotency_key.length > 0) {
      const priorMethod = this.idempotencyKeys.get(req.idempotency_key);
      if (priorMethod !== undefined && priorMethod !== req.method) {
        this.sendErr(conn, streamId, req.id, {
          code: SANDBOX_RPC_ERROR_CODES.CONFLICT,
          message: `idempotency_key "${req.idempotency_key}" was already used with method "${priorMethod}"`,
          data: { idempotency_key: req.idempotency_key, prior_method: priorMethod, method: req.method },
        });
        return;
      }
      if (priorMethod === undefined) {
        if (this.idempotencyKeys.size >= MockAgentdServer.MAX_IDEMPOTENCY_KEYS) {
          const oldestKey = this.idempotencyKeys.keys().next().value;
          if (oldestKey !== undefined) {
            this.idempotencyKeys.delete(oldestKey);
          }
        }
        this.idempotencyKeys.set(req.idempotency_key, req.method);
      }
    }

    const params = (req.params ?? {}) as Record<string, unknown>;
    try {
      switch (req.method) {
        case 'fs.read':
          await this.handleFsRead(conn, streamId, req.id, params);
          return;
        case 'fs.batchRead':
          await this.handleFsBatchRead(conn, streamId, req.id, params);
          return;
        case 'fs.writeCAS':
          await this.handleFsWriteCAS(conn, streamId, req.id, params);
          return;
        case 'fs.diff':
          await this.handleFsDiff(conn, streamId, req.id, params);
          return;
        case 'exec.start':
          await this.handleExecStart(conn, streamId, req.id, params);
          return;
        case 'exec.cancel':
          await this.handleExecCancel(conn, streamId, req.id, params);
          return;
        case 'metrics.get':
          this.handleMetricsGet(conn, streamId, req.id);
          return;
        default:
          this.sendErr(conn, streamId, req.id, {
            code: SANDBOX_RPC_ERROR_CODES.METHOD_NOT_FOUND,
            message: `Unknown method: ${req.method}`,
          });
          return;
      }
    } catch (err) {
      this.sendErr(conn, streamId, req.id, toRpcError(err));
    }
  }

  private async handleFsRead(
    conn: ConnectionState,
    streamId: number,
    id: string | number,
    params: Record<string, unknown>,
  ): Promise<void> {
    const rawPath = params.path;
    if (typeof rawPath !== 'string') {
      throw new TobiAdapterError('SANDBOX_RPC_ERROR', 'fs.read requires string "path"', {
        rpcCode: SANDBOX_RPC_ERROR_CODES.INVALID_PARAMS,
      });
    }
    const offset = typeof params.offset === 'number' ? Math.max(0, params.offset) : 0;
    const maxBytes = typeof params.max_bytes === 'number' ? params.max_bytes : undefined;

    const { relativePath, resolvedPath } = await assertWithinWorkspace(this.workspaceRoot, rawPath);
    const fullData = await readFile(resolvedPath);
    const fileStat = await stat(resolvedPath);
    if (conn.cancelledStreams.has(streamId)) {
      return;
    }
    const sliced =
      maxBytes !== undefined
        ? fullData.subarray(offset, Math.min(offset + maxBytes, fullData.length))
        : fullData.subarray(offset);
    const truncated = offset + sliced.length < fullData.length;

    const readChunkSize = Math.max(1, Math.min(MAX_PAYLOAD_SIZE, this.initialSendCredit));
    for (const chunk of chunkPayload(sliced, readChunkSize)) {
      this.enqueueBulkData(conn, streamId, chunk);
    }

    this.afterStreamDataDrained(conn, streamId, () => {
      if (conn.cancelledStreams.has(streamId)) {
        return;
      }
      this.sendRes(conn, streamId, id, {
        path: relativePath,
        size: fullData.length,
        sha256: sha256Hex(fullData),
        mode: fileStat.mode & 0o777,
        truncated,
      });
      this.sendEnd(conn, streamId);
    });
  }

  private async handleFsBatchRead(
    conn: ConnectionState,
    streamId: number,
    id: string | number,
    params: Record<string, unknown>,
  ): Promise<void> {
    const rawPaths = params.paths;
    if (!Array.isArray(rawPaths) || !rawPaths.every((p) => typeof p === 'string')) {
      throw new TobiAdapterError('SANDBOX_RPC_ERROR', 'fs.batchRead requires string[] "paths"', {
        rpcCode: SANDBOX_RPC_ERROR_CODES.INVALID_PARAMS,
      });
    }
    const maxBytes =
      typeof params.max_bytes_per_file === 'number' ? params.max_bytes_per_file : undefined;

    const files = await Promise.all(
      rawPaths.map(async (rawPath: string) => {
        try {
          const { relativePath, resolvedPath } = await assertWithinWorkspace(
            this.workspaceRoot,
            rawPath,
          );
          const fullData = await readFile(resolvedPath);
          const fileStat = await stat(resolvedPath);
          const sliced =
            maxBytes !== undefined ? fullData.subarray(0, Math.min(maxBytes, fullData.length)) : fullData;
          return {
            path: relativePath,
            ok: true,
            size: fullData.length,
            sha256: sha256Hex(fullData),
            mode: fileStat.mode & 0o777,
            content_b64: Buffer.from(sliced).toString('base64'),
            truncated: sliced.length < fullData.length,
          };
        } catch (err) {
          const rpcErr = toRpcError(err);
          return {
            path: rawPath,
            ok: false,
            error: {
              code: rpcErr.code,
              message: rpcErr.message,
            },
          };
        }
      }),
    );

    this.sendRes(conn, streamId, id, { files });
  }

  private async handleFsWriteCAS(
    conn: ConnectionState,
    streamId: number,
    id: string | number,
    params: Record<string, unknown>,
  ): Promise<void> {
    const rawPath = params.path;
    const contentB64 = params.content_b64;
    if (typeof rawPath !== 'string' || typeof contentB64 !== 'string') {
      throw new TobiAdapterError(
        'SANDBOX_RPC_ERROR',
        'fs.writeCAS requires string "path" and "content_b64"',
        { rpcCode: SANDBOX_RPC_ERROR_CODES.INVALID_PARAMS },
      );
    }

    const content = Buffer.from(contentB64, 'base64');
    if (content.byteLength > AGENTD_CONSTANTS.MAX_INLINE_WRITE_BYTES) {
      throw new TobiAdapterError(
        'SANDBOX_RPC_ERROR',
        `Inline write exceeds MAX_INLINE_WRITE_BYTES (${AGENTD_CONSTANTS.MAX_INLINE_WRITE_BYTES})`,
        { rpcCode: SANDBOX_RPC_ERROR_CODES.INVALID_PARAMS },
      );
    }

    const ifMatchSha256 =
      typeof params.if_match_sha256 === 'string' ? params.if_match_sha256 : undefined;
    const mode = typeof params.mode === 'number' ? params.mode : 0o644;
    const mkdirParents = params.mkdir_parents !== false;

    // Pre-validate path before acquiring lock; re-validate inside lock against TOCTOU races.
    const initial = await assertWithinWorkspace(this.workspaceRoot, rawPath, {
      allowNonExistentLeaf: true,
    });
    const lockKey =
      process.platform === 'darwin' || process.platform === 'win32'
        ? initial.relativePath.toLowerCase()
        : initial.relativePath;

    const result = await this.withPathLock(lockKey, async () => {
      const { relativePath, resolvedPath } = await assertWithinWorkspace(
        this.workspaceRoot,
        rawPath,
        { allowNonExistentLeaf: true },
      );

      let exists = false;
      let currentSha256: string | null = null;
      try {
        const existing = await readFile(resolvedPath);
        exists = true;
        currentSha256 = sha256Hex(existing);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err;
        }
      }

      if (ifMatchSha256 !== undefined) {
        if (ifMatchSha256 === '') {
          if (exists) {
            throw new TobiAdapterError(
              'SANDBOX_PRECONDITION_FAILED',
              `CAS create failed: "${relativePath}" already exists`,
              {
                rpcCode: SANDBOX_RPC_ERROR_CODES.PRECONDITION_FAILED,
                details: { path: relativePath, expectedSha256: '', actualSha256: currentSha256 },
              },
            );
          }
        } else if (!exists || currentSha256 !== ifMatchSha256) {
          throw new TobiAdapterError(
            'SANDBOX_PRECONDITION_FAILED',
            `CAS mismatch for "${relativePath}": expected ${ifMatchSha256}, actual ${currentSha256 ?? '<missing>'}`,
            {
              rpcCode: SANDBOX_RPC_ERROR_CODES.PRECONDITION_FAILED,
              details: {
                path: relativePath,
                expectedSha256: ifMatchSha256,
                actualSha256: currentSha256,
              },
            },
          );
        }
      }

      const dir = path.dirname(resolvedPath);
      if (mkdirParents) {
        await mkdir(dir, { recursive: true });
      }
      // Re-verify no symlink was introduced when creating parents.
      await assertWithinWorkspace(this.workspaceRoot, relativePath, {
        allowNonExistentLeaf: true,
      });

      const tmpPath = path.join(dir, `.tobi-tmp-${randomBytes(8).toString('hex')}`);
      const fh = await open(tmpPath, 'w', mode);
      let fhClosed = false;
      let renamed = false;
      try {
        await fh.writeFile(content);
        await fh.sync();
        await fh.close();
        fhClosed = true;
        await rename(tmpPath, resolvedPath);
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
      // Best-effort parent directory fsync for POSIX rename durability.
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

      return {
        path: relativePath,
        size: content.byteLength,
        sha256: sha256Hex(content),
        created: !exists,
      };
    });

    this.sendRes(conn, streamId, id, result);
  }

  private async scanWorkspaceHashes(
    excludeGlobs: readonly string[] = [],
  ): Promise<Map<string, string>> {
    const result = new Map<string, string>();

    const walk = async (absDir: string, relPrefix: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (isExcludedMetadataPath(rel)) continue;
        if (excludeGlobs.some((g) => matchesSimpleGlob(rel, g))) continue;
        if (entry.isSymbolicLink()) continue;

        const full = path.join(absDir, entry.name);
        if (entry.isDirectory()) {
          await walk(full, rel);
        } else if (entry.isFile()) {
          const data = await readFile(full);
          result.set(rel, sha256Hex(data));
        }
      }
    };

    await walk(this.workspaceRoot, '');
    return result;
  }

  private async handleFsDiff(
    conn: ConnectionState,
    streamId: number,
    id: string | number,
    params: Record<string, unknown>,
  ): Promise<void> {
    const excludeGlobs = Array.isArray(params.exclude_globs)
      ? params.exclude_globs.filter((g): g is string => typeof g === 'string')
      : [];
    const includePaths = Array.isArray(params.include_paths)
      ? new Set(params.include_paths.filter((p): p is string => typeof p === 'string'))
      : null;

    const baseManifest =
      params.manifest && typeof params.manifest === 'object'
        ? new Map(Object.entries(params.manifest as Record<string, string>))
        : this.baselineManifest;

    const current = await this.scanWorkspaceHashes(excludeGlobs);

    const added: string[] = [];
    const modified: string[] = [];
    const deleted: string[] = [];
    let unchangedCount = 0;

    for (const [rel, hash] of current) {
      if (includePaths && !includePaths.has(rel)) continue;
      const baseHash = baseManifest.get(rel);
      if (baseHash === undefined) {
        added.push(rel);
      } else if (baseHash !== hash) {
        modified.push(rel);
      } else {
        unchangedCount += 1;
      }
    }

    for (const [rel] of baseManifest) {
      if (isExcludedMetadataPath(rel)) continue;
      if (excludeGlobs.some((g) => matchesSimpleGlob(rel, g))) continue;
      if (includePaths && !includePaths.has(rel)) continue;
      if (!current.has(rel)) {
        deleted.push(rel);
      }
    }

    added.sort();
    modified.sort();
    deleted.sort();

    this.sendRes(conn, streamId, id, {
      added,
      modified,
      deleted,
      unchanged_count: unchangedCount,
    });
  }

  private async handleExecStart(
    conn: ConnectionState,
    streamId: number,
    id: string | number,
    params: Record<string, unknown>,
  ): Promise<void> {
    const argv = params.argv;
    if (!Array.isArray(argv) || argv.length === 0 || !argv.every((a) => typeof a === 'string')) {
      throw new TobiAdapterError('SANDBOX_RPC_ERROR', 'exec.start requires non-empty string[] "argv"', {
        rpcCode: SANDBOX_RPC_ERROR_CODES.INVALID_PARAMS,
      });
    }

    let cwd = this.workspaceRoot;
    if (typeof params.cwd === 'string') {
      const checked = await assertWithinWorkspace(this.workspaceRoot, params.cwd, {
        allowRoot: true,
      });
      cwd = checked.resolvedPath;
    }

    const env =
      params.env && typeof params.env === 'object'
        ? { ...process.env, ...(params.env as Record<string, string>) }
        : process.env;
    const timeoutMs = typeof params.timeout_ms === 'number' ? params.timeout_ms : 30000;
    const stdinB64 = typeof params.stdin_b64 === 'string' ? params.stdin_b64 : undefined;
    const jobId = `job-${randomBytes(6).toString('hex')}`;
    const startedAt = Date.now();

    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env,
      stdio: 'pipe',
    });

    const job: ActiveExecJob = {
      jobId,
      streamId,
      child,
      cancelled: false,
      timedOut: false,
    };
    conn.activeJobs.set(jobId, job);
    conn.jobsByStream.set(streamId, job);

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            job.timedOut = true;
            try {
              child.kill('SIGTERM');
            } catch {
              // Already exited.
            }
            const killTimer = setTimeout(() => {
              try {
                child.kill('SIGKILL');
              } catch {
                // Already exited.
              }
            }, 500);
            killTimer.unref?.();
          }, timeoutMs)
        : undefined;
    timer?.unref?.();

    const execChunkSize = Math.max(1, Math.min(MAX_PAYLOAD_SIZE - 1, this.initialSendCredit - 1));
    const streamChunk = (tag: 0x01 | 0x02, data: Buffer) => {
      if (conn.cancelledStreams.has(streamId)) return;
      for (const slice of chunkPayload(data, execChunkSize)) {
        this.enqueueBulkData(conn, streamId, encodeExecDataPayload(tag, slice));
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      streamChunk(AGENTD_EXEC_STREAM_TAGS.STDOUT, chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      streamChunk(AGENTD_EXEC_STREAM_TAGS.STDERR, chunk);
    });

    if (stdinB64 !== undefined && child.stdin) {
      child.stdin.write(Buffer.from(stdinB64, 'base64'));
    }
    child.stdin?.end();

    child.once('error', (err) => {
      if (timer) clearTimeout(timer);
      conn.activeJobs.delete(jobId);
      conn.jobsByStream.delete(streamId);
      this.sendErr(conn, streamId, id, {
        code: SANDBOX_RPC_ERROR_CODES.INTERNAL_ERROR,
        message: `exec.start spawn error: ${err.message}`,
      });
    });

    child.once('close', (exitCode, signal) => {
      if (timer) clearTimeout(timer);
      conn.activeJobs.delete(jobId);
      conn.jobsByStream.delete(streamId);
      this.afterStreamDataDrained(conn, streamId, () => {
        this.sendRes(conn, streamId, id, {
          exit_code: exitCode,
          ...(signal ? { signal } : {}),
          timed_out: job.timedOut,
          cancelled: job.cancelled,
          job_id: jobId,
          duration_ms: Date.now() - startedAt,
        });
        this.sendEnd(conn, streamId);
      });
    });
  }

  private async handleExecCancel(
    conn: ConnectionState,
    streamId: number,
    id: string | number,
    params: Record<string, unknown>,
  ): Promise<void> {
    const jobId = typeof params.job_id === 'string' ? params.job_id : undefined;
    const targetStreamId = typeof params.stream_id === 'number' ? params.stream_id : undefined;
    const sig = (typeof params.signal === 'string' ? params.signal : 'SIGTERM') as NodeJS.Signals;

    let job: ActiveExecJob | undefined;
    if (jobId) {
      job = conn.activeJobs.get(jobId);
    } else if (targetStreamId !== undefined) {
      job = conn.jobsByStream.get(targetStreamId);
    }

    if (job) {
      job.cancelled = true;
      try {
        job.child.kill(sig);
      } catch {
        // Already exited.
      }
      this.sendRes(conn, streamId, id, { cancelled: true, job_id: job.jobId });
    } else {
      this.sendRes(conn, streamId, id, { cancelled: false });
    }
  }

  private handleMetricsGet(conn: ConnectionState, streamId: number, id: string | number): void {
    const mem = process.memoryUsage();
    let bgJobsActive = 0;
    for (const c of this.connections) {
      bgJobsActive += c.activeJobs.size;
    }
    this.sendRes(conn, streamId, id, {
      cpu_time_ms: Math.round((process.cpuUsage().user + process.cpuUsage().system) / 1000),
      mem_used_bytes: mem.rss,
      mem_limit_bytes: mem.rss + 256 * 1024 * 1024,
      bg_jobs_active: bgJobsActive,
      uptime_ms: Date.now() - this.startTimeMs,
      timestamp: new Date().toISOString(),
    });
  }

  async close(): Promise<void> {
    for (const conn of this.connections) {
      conn.closed = true;
      conn.scheduler.clear();
      for (const [, job] of conn.activeJobs) {
        job.cancelled = true;
        try {
          job.child.kill('SIGKILL');
        } catch {
          // Already exited.
        }
      }
      conn.activeJobs.clear();
      conn.jobsByStream.clear();
      conn.socket.destroy();
    }
    this.connections.clear();

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }

    if (!this.isWindowsNamedPipe) {
      await rm(this.socketPath, { force: true }).catch(() => undefined);
    }
  }
}
