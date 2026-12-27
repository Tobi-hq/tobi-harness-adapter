import { randomBytes } from 'node:crypto';
import * as net from 'node:net';
import type { Duplex } from 'node:stream';
import {
  AGENTD_CONSTANTS,
  AGENTD_FRAME_TYPES,
  type AgentdExecStreamTag,
  type AgentdFrame,
  type AgentdRpcError,
  type AgentdRpcRequest,
  type AgentdRpcResponse,
} from '../types/compute.js';
import { SANDBOX_RPC_ERROR_CODES, TobiAdapterError } from '../types/errors.js';
import {
  AgentdFrameDecoder,
  AgentdPriorityScheduler,
  chunkPayload,
  CREDIT_REFILL_THRESHOLD,
  decodeCreditPayload,
  decodeExecDataPayload,
  decodeJsonPayload,
  encodeCreditPayload,
  encodeFrame,
  encodeJsonPayload,
  INITIAL_CREDIT_WINDOW,
  mapRpcErrorToAdapterCode,
} from './agentd-protocol.js';
import type { RpcRoundTripTransport } from './batch-transport.js';

export interface AgentdClientOptions {
  readonly socketPath?: string;
  readonly streamFactory?: () => Duplex | Promise<Duplex>;
  readonly heartbeatIntervalMs?: number;
  readonly heartbeatTimeoutMs?: number;
  readonly initialCreditWindow?: number;
  readonly creditRefillThreshold?: number;
  readonly requestTimeoutMs?: number;
  readonly autoReconnect?: boolean;
  readonly maxReconnectAttempts?: number;
}

export interface AgentdCallOptions {
  readonly idempotencyKey?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Wait for both RES and END frames before resolving (used by fs.read, exec.start). */
  readonly expectEnd?: boolean;
  /** Treat Lane 1 DATA frames as tagged exec stdout/stderr chunks (0x01 / 0x02). */
  readonly execStream?: boolean;
  readonly onData?: (chunk: Buffer) => void;
  readonly onExecChunk?: (tag: AgentdExecStreamTag, data: Buffer) => void;
  readonly onStreamCreated?: (streamId: number) => void;
}

export interface AgentdCallResult<T = unknown> {
  readonly streamId: number;
  readonly result: T;
  readonly dataChunks: Buffer[];
  readonly execChunks: Array<{ readonly tag: AgentdExecStreamTag; readonly data: Buffer }>;
}

interface PendingStream {
  readonly streamId: number;
  readonly rpcId: string | number;
  readonly method: string;
  readonly expectEnd: boolean;
  readonly execStream: boolean;
  readonly onData?: (chunk: Buffer) => void;
  readonly onExecChunk?: (tag: AgentdExecStreamTag, data: Buffer) => void;
  readonly dataChunks: Buffer[];
  readonly execChunks: Array<{ readonly tag: AgentdExecStreamTag; readonly data: Buffer }>;
  readonly resolve: (value: AgentdCallResult<unknown>) => void;
  readonly reject: (err: unknown) => void;
  readonly timer?: ReturnType<typeof setTimeout>;
  readonly abortCleanup?: () => void;
  gotRes: boolean;
  gotEnd: boolean;
  resValue: unknown;
}

interface PendingPing {
  readonly nonceHex: string;
  readonly sentAtMs: number;
  readonly resolve: (rttMs: number) => void;
  readonly reject: (err: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * Persistent multiplexed `tobi-agentd` client over Unix Domain Socket or `vsock` stream.
 * - Lane 0 (control/immediate) strictly preempts Lane 1 (bulk) and bypasses credit.
 * - Connection-level credit window flow control with automatic CREDIT replenishment.
 * - Periodic PING/PONG heartbeat with timeout disconnect.
 * - Stream cancellation (`CANCEL` frame on Lane 0) and clean close/reconnect lifecycle.
 */
export class AgentdClient implements RpcRoundTripTransport {
  private readonly socketPath?: string;
  private readonly streamFactory?: () => Duplex | Promise<Duplex>;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly initialCreditWindow: number;
  private readonly creditRefillThreshold: number;
  private readonly requestTimeoutMs: number;
  private readonly autoReconnect: boolean;
  private readonly maxReconnectAttempts: number;

  private stream: Duplex | null = null;
  private connectPromise: Promise<void> | null = null;
  private closed = false;
  private decoder = new AgentdFrameDecoder();
  private scheduler: AgentdPriorityScheduler;
  private draining = false;
  private waitingForDrain = false;

  // Client always allocates odd stream IDs: 1, 3, 5, ...
  private nextStreamId = 1;
  private nextRpcId = 1;
  private recvConsumedBytes = 0;
  private lastActivityMs = Date.now();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  private readonly pendingStreams = new Map<number, PendingStream>();
  private readonly pendingPings = new Map<string, PendingPing>();
  private lastConnError: TobiAdapterError | null = null;

  private onDataListener: ((chunk: Buffer) => void) | null = null;
  private onErrorListener: ((err: Error) => void) | null = null;
  private onCloseListener: (() => void) | null = null;
  private onDrainListener: (() => void) | null = null;

  private creditsSentCount = 0;
  private creditsReceivedCount = 0;
  private pongsReceivedCount = 0;
  private sentFrameLog: Array<{ lane: 0 | 1; type: number; streamId: number; bytes: number }> = [];

  constructor(options: AgentdClientOptions) {
    if (!options.socketPath && !options.streamFactory) {
      throw new TobiAdapterError(
        'SANDBOX_UNAVAILABLE',
        'AgentdClient requires either socketPath or streamFactory',
      );
    }
    this.socketPath = options.socketPath;
    this.streamFactory = options.streamFactory;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? AGENTD_CONSTANTS.HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? AGENTD_CONSTANTS.HEARTBEAT_TIMEOUT_MS;
    this.initialCreditWindow = options.initialCreditWindow ?? INITIAL_CREDIT_WINDOW;
    this.creditRefillThreshold = options.creditRefillThreshold ?? CREDIT_REFILL_THRESHOLD;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30000;
    this.autoReconnect = options.autoReconnect ?? false;
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? 3;
    this.scheduler = new AgentdPriorityScheduler(this.initialCreditWindow);
  }

  get isConnected(): boolean {
    return this.stream !== null && !this.closed;
  }

  get availableSendCredit(): number {
    return this.scheduler.availableCredit;
  }

  get stats(): {
    readonly creditsSent: number;
    readonly creditsReceived: number;
    readonly pongsReceived: number;
    readonly pendingStreams: number;
    readonly availableSendCredit: number;
    readonly pendingLane0: number;
    readonly pendingLane1: number;
  } {
    return {
      creditsSent: this.creditsSentCount,
      creditsReceived: this.creditsReceivedCount,
      pongsReceived: this.pongsReceivedCount,
      pendingStreams: this.pendingStreams.size,
      availableSendCredit: this.scheduler.availableCredit,
      pendingLane0: this.scheduler.pendingLane0Count,
      pendingLane1: this.scheduler.pendingLane1Count,
    };
  }

  getSentFrameHistory(): ReadonlyArray<{ lane: 0 | 1; type: number; streamId: number; bytes: number }> {
    return this.sentFrameLog;
  }

  clearSentFrameHistory(): void {
    this.sentFrameLog = [];
  }

  async connect(): Promise<void> {
    if (this.closed) {
      throw new TobiAdapterError('SANDBOX_CANCELLED', 'AgentdClient is closed');
    }
    if (this.stream) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = this.openTransport().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  private async openTransport(): Promise<void> {
    let attempt = 0;
    const maxAttempts = this.autoReconnect ? Math.max(1, this.maxReconnectAttempts) : 1;
    let lastError: unknown;

    while (attempt < maxAttempts) {
      attempt += 1;
      try {
        const duplex = this.streamFactory
          ? await this.streamFactory()
          : await this.connectUnixSocket(this.socketPath!);
        if (this.closed) {
          duplex.destroy();
          throw new TobiAdapterError('SANDBOX_CANCELLED', 'AgentdClient closed during connect');
        }
        this.attachStream(duplex);
        return;
      } catch (err) {
        lastError = err;
        if (this.closed || attempt >= maxAttempts) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(50 * attempt, 500)));
      }
    }

    throw new TobiAdapterError(
      'SANDBOX_UNAVAILABLE',
      `Failed to connect to tobi-agentd transport${this.socketPath ? ` (${this.socketPath})` : ''}`,
      { cause: lastError, rpcCode: SANDBOX_RPC_ERROR_CODES.UNAVAILABLE, retryable: true },
    );
  }

  private connectUnixSocket(socketPath: string): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ path: socketPath });
      const onError = (err: Error) => {
        socket.removeListener('connect', onConnect);
        reject(err);
      };
      const onConnect = () => {
        socket.removeListener('error', onError);
        resolve(socket);
      };
      socket.once('error', onError);
      socket.once('connect', onConnect);
    });
  }

  private attachStream(duplex: Duplex): void {
    this.stream = duplex;
    this.decoder.reset();
    this.scheduler = new AgentdPriorityScheduler(this.initialCreditWindow);
    this.recvConsumedBytes = 0;
    this.lastActivityMs = Date.now();
    this.waitingForDrain = false;
    this.lastConnError = null;

    this.onDataListener = (chunk: Buffer) => {
      this.handleRawChunk(chunk);
    };
    this.onErrorListener = (err: Error) => {
      this.handleDisconnect(
        new TobiAdapterError('SANDBOX_UNAVAILABLE', `agentd/2 transport error: ${err.message}`, {
          cause: err,
          rpcCode: SANDBOX_RPC_ERROR_CODES.TRANSPORT_ERROR,
        }),
      );
    };
    this.onCloseListener = () => {
      const err =
        this.lastConnError ??
        new TobiAdapterError('SANDBOX_UNAVAILABLE', 'agentd/2 transport closed', {
          rpcCode: SANDBOX_RPC_ERROR_CODES.TRANSPORT_ERROR,
        });
      this.lastConnError = null;
      this.handleDisconnect(err);
    };
    this.onDrainListener = () => {
      this.waitingForDrain = false;
      this.flushQueue();
    };

    duplex.on('data', this.onDataListener);
    duplex.on('error', this.onErrorListener);
    duplex.on('close', this.onCloseListener);
    duplex.on('drain', this.onDrainListener);

    this.startHeartbeat();
  }

  private detachStream(): void {
    const duplex = this.stream;
    this.stream = null;
    this.stopHeartbeat();
    if (!duplex) return;

    if (this.onDataListener) duplex.removeListener('data', this.onDataListener);
    if (this.onErrorListener) duplex.removeListener('error', this.onErrorListener);
    if (this.onCloseListener) duplex.removeListener('close', this.onCloseListener);
    if (this.onDrainListener) duplex.removeListener('drain', this.onDrainListener);
    this.onDataListener = null;
    this.onErrorListener = null;
    this.onCloseListener = null;
    this.onDrainListener = null;

    duplex.destroy();
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    if (this.heartbeatIntervalMs <= 0) return;

    this.heartbeatTimer = setInterval(() => {
      if (this.closed || !this.stream) return;
      const idleMs = Date.now() - this.lastActivityMs;
      if (this.heartbeatTimeoutMs > 0 && idleMs > this.heartbeatTimeoutMs) {
        this.handleDisconnect(
          new TobiAdapterError(
            'SANDBOX_TIMEOUT',
            `agentd/2 heartbeat timed out after ${idleMs}ms (limit ${this.heartbeatTimeoutMs}ms)`,
            { rpcCode: SANDBOX_RPC_ERROR_CODES.TIMEOUT },
          ),
        );
        return;
      }
      const nonce = randomBytes(8);
      this.enqueueFrame({
        lane: 0,
        type: AGENTD_FRAME_TYPES.PING,
        streamId: 0,
        payload: nonce,
      });
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private handleDisconnect(err: TobiAdapterError): void {
    this.detachStream();
    this.scheduler.clear();
    this.rejectAllPending(err);
  }

  private rejectAllPending(err: TobiAdapterError): void {
    for (const [, stream] of this.pendingStreams) {
      if (stream.timer) clearTimeout(stream.timer);
      stream.abortCleanup?.();
      stream.reject(err);
    }
    this.pendingStreams.clear();

    for (const [, ping] of this.pendingPings) {
      clearTimeout(ping.timer);
      ping.reject(err);
    }
    this.pendingPings.clear();
  }

  private handleRawChunk(chunk: Buffer): void {
    this.lastActivityMs = Date.now();
    let frames: AgentdFrame[];
    try {
      frames = this.decoder.push(chunk);
    } catch (err) {
      const adapterErr =
        err instanceof TobiAdapterError
          ? err
          : new TobiAdapterError('SANDBOX_RPC_ERROR', 'Frame decode failure', { cause: err });
      this.handleDisconnect(adapterErr);
      return;
    }

    for (const frame of frames) {
      this.handleFrame(frame);
    }
  }

  private handleFrame(frame: AgentdFrame): void {
    switch (frame.type) {
      case AGENTD_FRAME_TYPES.PING: {
        // Echo incoming PING nonce back as Lane 0 PONG on stream_id 0.
        this.enqueueFrame({
          lane: 0,
          type: AGENTD_FRAME_TYPES.PONG,
          streamId: 0,
          payload: frame.payload,
        });
        return;
      }

      case AGENTD_FRAME_TYPES.PONG: {
        this.pongsReceivedCount += 1;
        const nonceHex = Buffer.from(frame.payload).toString('hex');
        const pending = this.pendingPings.get(nonceHex);
        if (pending) {
          this.pendingPings.delete(nonceHex);
          clearTimeout(pending.timer);
          pending.resolve(Date.now() - pending.sentAtMs);
        }
        return;
      }

      case AGENTD_FRAME_TYPES.CREDIT: {
        try {
          const delta = decodeCreditPayload(frame.payload);
          this.creditsReceivedCount += 1;
          this.scheduler.addCredit(delta);
          this.flushQueue();
        } catch (err) {
          this.handleDisconnect(
            err instanceof TobiAdapterError
              ? err
              : new TobiAdapterError('SANDBOX_RPC_ERROR', 'Invalid CREDIT frame', { cause: err }),
          );
        }
        return;
      }

      case AGENTD_FRAME_TYPES.DATA: {
        const bytes = frame.payload.byteLength;
        this.recvConsumedBytes += bytes;
        if (this.recvConsumedBytes >= this.creditRefillThreshold) {
          const grant = this.recvConsumedBytes;
          this.recvConsumedBytes = 0;
          this.creditsSentCount += 1;
          this.enqueueFrame({
            lane: 0,
            type: AGENTD_FRAME_TYPES.CREDIT,
            streamId: 0,
            payload: encodeCreditPayload(grant),
          });
        }

        const pending = this.pendingStreams.get(frame.streamId);
        if (!pending) return;

        if (pending.execStream) {
          try {
            const decoded = decodeExecDataPayload(frame.payload);
            pending.execChunks.push(decoded);
            pending.onExecChunk?.(decoded.tag, decoded.data);
          } catch (err) {
            this.failStream(pending.streamId, err);
          }
        } else {
          const copy = Buffer.from(frame.payload);
          pending.dataChunks.push(copy);
          pending.onData?.(copy);
        }
        return;
      }

      case AGENTD_FRAME_TYPES.RES: {
        const pending = this.pendingStreams.get(frame.streamId);
        if (!pending) return;
        try {
          const rpcRes = decodeJsonPayload<AgentdRpcResponse>(frame.payload);
          pending.resValue = rpcRes.result;
          pending.gotRes = true;
          if (!pending.expectEnd || pending.gotEnd) {
            this.completeStream(pending.streamId);
          }
        } catch (err) {
          this.failStream(pending.streamId, err);
        }
        return;
      }

      case AGENTD_FRAME_TYPES.ERR: {
        if (frame.streamId === 0) {
          try {
            const rpcErr = decodeJsonPayload<AgentdRpcError>(frame.payload);
            const adapterCode = mapRpcErrorToAdapterCode(rpcErr.error.code);
            const details =
              rpcErr.error.data && typeof rpcErr.error.data === 'object'
                ? (rpcErr.error.data as Record<string, unknown>)
                : undefined;
            this.lastConnError = new TobiAdapterError(adapterCode, rpcErr.error.message, {
              rpcCode: rpcErr.error.code,
              details,
            });
          } catch (err) {
            this.lastConnError =
              err instanceof TobiAdapterError
                ? err
                : new TobiAdapterError('SANDBOX_RPC_ERROR', 'Malformed connection ERR frame', {
                    cause: err,
                  });
          }
          return;
        }
        const pending = this.pendingStreams.get(frame.streamId);
        if (!pending) return;
        try {
          const rpcErr = decodeJsonPayload<AgentdRpcError>(frame.payload);
          const adapterCode = mapRpcErrorToAdapterCode(rpcErr.error.code);
          const details =
            rpcErr.error.data && typeof rpcErr.error.data === 'object'
              ? (rpcErr.error.data as Record<string, unknown>)
              : undefined;
          this.failStream(
            pending.streamId,
            new TobiAdapterError(adapterCode, rpcErr.error.message, {
              rpcCode: rpcErr.error.code,
              details,
            }),
          );
        } catch (err) {
          this.failStream(pending.streamId, err);
        }
        return;
      }

      case AGENTD_FRAME_TYPES.END: {
        const pending = this.pendingStreams.get(frame.streamId);
        if (!pending) return;
        pending.gotEnd = true;
        if (pending.gotRes) {
          this.completeStream(pending.streamId);
        }
        return;
      }

      case AGENTD_FRAME_TYPES.CANCEL: {
        const pending = this.pendingStreams.get(frame.streamId);
        if (!pending) return;
        this.failStream(
          pending.streamId,
          new TobiAdapterError('SANDBOX_CANCELLED', `Stream ${frame.streamId} cancelled by server`, {
            rpcCode: SANDBOX_RPC_ERROR_CODES.CANCELLED,
          }),
        );
        return;
      }

      default:
        // Ignore unknown frames on stream_id 0 per agentd/2 spec; reply ERR -32600 otherwise.
        if (frame.streamId !== 0) {
          this.enqueueFrame({
            lane: 0,
            type: AGENTD_FRAME_TYPES.ERR,
            streamId: frame.streamId,
            payload: encodeJsonPayload({
              id: null,
              error: {
                code: SANDBOX_RPC_ERROR_CODES.INVALID_REQUEST,
                message: `Unknown frame type: ${frame.type}`,
              },
            }),
          });
        }
        return;
    }
  }

  private completeStream(streamId: number): void {
    const pending = this.pendingStreams.get(streamId);
    if (!pending) return;
    this.pendingStreams.delete(streamId);
    if (pending.timer) clearTimeout(pending.timer);
    pending.abortCleanup?.();
    pending.resolve({
      streamId: pending.streamId,
      result: pending.resValue,
      dataChunks: pending.dataChunks,
      execChunks: pending.execChunks,
    });
  }

  private failStream(streamId: number, err: unknown): void {
    const pending = this.pendingStreams.get(streamId);
    if (!pending) return;
    this.pendingStreams.delete(streamId);
    if (pending.timer) clearTimeout(pending.timer);
    pending.abortCleanup?.();
    pending.reject(err);
  }

  enqueueFrame(frame: AgentdFrame): void {
    this.scheduler.enqueue(frame);
    this.flushQueue();
  }

  private flushQueue(): void {
    if (this.draining || this.waitingForDrain || !this.stream || this.closed) {
      return;
    }
    this.draining = true;
    try {
      while (this.stream && !this.closed && !this.waitingForDrain) {
        const next = this.scheduler.drainNext();
        if (!next) break;
        const encoded = encodeFrame(next);
        this.sentFrameLog.push({
          lane: next.lane,
          type: next.type,
          streamId: next.streamId,
          bytes: next.payload.byteLength,
        });
        const ok = this.stream.write(encoded);
        if (!ok) {
          this.waitingForDrain = true;
          break;
        }
      }
    } finally {
      this.draining = false;
    }
  }

  private allocateStreamId(): number {
    const id = this.nextStreamId;
    this.nextStreamId = id >= 0xffffffff ? 1 : id + 2;
    return id;
  }

  async sendPing(nonce: Uint8Array = randomBytes(8), timeoutMs: number = 5000): Promise<number> {
    await this.connect();
    const nonceHex = Buffer.from(nonce).toString('hex');
    return new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingPings.delete(nonceHex);
        reject(
          new TobiAdapterError('SANDBOX_TIMEOUT', 'agentd/2 PING timed out', {
            rpcCode: SANDBOX_RPC_ERROR_CODES.TIMEOUT,
          }),
        );
      }, timeoutMs);
      timer.unref?.();

      this.pendingPings.set(nonceHex, {
        nonceHex,
        sentAtMs: Date.now(),
        resolve,
        reject,
        timer,
      });

      this.enqueueFrame({
        lane: 0,
        type: AGENTD_FRAME_TYPES.PING,
        streamId: 0,
        payload: nonce,
      });
    });
  }

  sendCancel(streamId: number, reason?: string): void {
    const payload = reason ? encodeJsonPayload({ reason }) : new Uint8Array(0);
    // Lane 0 CANCEL strictly preempts any queued Lane 1 bulk data.
    this.enqueueFrame({
      lane: 0,
      type: AGENTD_FRAME_TYPES.CANCEL,
      streamId,
      payload,
    });
  }

  sendBulkData(streamId: number, data: Uint8Array): void {
    for (const chunk of chunkPayload(data)) {
      this.enqueueFrame({
        lane: 1,
        type: AGENTD_FRAME_TYPES.DATA,
        streamId,
        payload: chunk,
      });
    }
  }

  async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    options: AgentdCallOptions = {},
  ): Promise<AgentdCallResult<T>> {
    await this.connect();

    const streamId = this.allocateStreamId();
    const rpcId = this.nextRpcId++;
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;

    const reqPayload: AgentdRpcRequest = {
      id: rpcId,
      method,
      params,
      ...(options.idempotencyKey !== undefined ? { idempotency_key: options.idempotencyKey } : {}),
    };

    options.onStreamCreated?.(streamId);

    return new Promise<AgentdCallResult<T>>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.sendCancel(streamId, 'timeout');
          this.failStream(
            streamId,
            new TobiAdapterError('SANDBOX_TIMEOUT', `agentd/2 RPC "${method}" timed out after ${timeoutMs}ms`, {
              rpcCode: SANDBOX_RPC_ERROR_CODES.TIMEOUT,
              details: { method, streamId, timeoutMs },
            }),
          );
        }, timeoutMs);
        timer.unref?.();
      }

      let abortCleanup: (() => void) | undefined;
      if (options.signal) {
        if (options.signal.aborted) {
          if (timer) clearTimeout(timer);
          reject(
            new TobiAdapterError('SANDBOX_CANCELLED', `agentd/2 RPC "${method}" aborted before send`, {
              rpcCode: SANDBOX_RPC_ERROR_CODES.CANCELLED,
            }),
          );
          return;
        }
        const onAbort = () => {
          this.sendCancel(streamId, 'aborted');
          this.failStream(
            streamId,
            new TobiAdapterError('SANDBOX_CANCELLED', `agentd/2 RPC "${method}" aborted`, {
              rpcCode: SANDBOX_RPC_ERROR_CODES.CANCELLED,
            }),
          );
        };
        options.signal.addEventListener('abort', onAbort, { once: true });
        abortCleanup = () => options.signal!.removeEventListener('abort', onAbort);
      }

      this.pendingStreams.set(streamId, {
        streamId,
        rpcId,
        method,
        expectEnd: options.expectEnd ?? false,
        execStream: options.execStream ?? false,
        onData: options.onData,
        onExecChunk: options.onExecChunk,
        dataChunks: [],
        execChunks: [],
        resolve: resolve as (value: AgentdCallResult<unknown>) => void,
        reject,
        timer,
        abortCleanup,
        gotRes: false,
        gotEnd: false,
        resValue: undefined,
      });

      this.enqueueFrame({
        lane: 0,
        type: AGENTD_FRAME_TYPES.REQ,
        streamId,
        payload: encodeJsonPayload(reqPayload),
      });
    });
  }

  async sendRpc<T = unknown>(method: string, params: Record<string, unknown>): Promise<T> {
    const res = await this.call<T>(method, params);
    return res.result;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.detachStream();
    this.scheduler.clear();
    this.rejectAllPending(
      new TobiAdapterError('SANDBOX_CANCELLED', 'AgentdClient closed', {
        rpcCode: SANDBOX_RPC_ERROR_CODES.CANCELLED,
      }),
    );
  }
}
