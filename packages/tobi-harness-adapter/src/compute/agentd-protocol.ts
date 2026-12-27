import {
  AGENTD_CONSTANTS,
  AGENTD_EXEC_STREAM_TAGS,
  AGENTD_FRAME_TYPES,
  AGENTD_PROTOCOL_VERSION,
  type AgentdExecStreamTag,
  type AgentdFrame,
  type AgentdFrameType,
  type AgentdLane,
} from '../types/compute.js';
import {
  SANDBOX_RPC_ERROR_CODES,
  TobiAdapterError,
  type TobiAdapterErrorCode,
} from '../types/errors.js';

export {
  AGENTD_CONSTANTS,
  AGENTD_EXEC_STREAM_TAGS,
  AGENTD_FRAME_TYPES,
  AGENTD_PROTOCOL_VERSION,
  SANDBOX_RPC_ERROR_CODES,
};

export const AGENTD_FRAME_HEADER_SIZE = AGENTD_CONSTANTS.HEADER_SIZE;
export const MAX_PAYLOAD_SIZE = AGENTD_CONSTANTS.MAX_PAYLOAD_SIZE;
export const INITIAL_CREDIT_WINDOW = AGENTD_CONSTANTS.INITIAL_CREDIT_WINDOW;
export const CREDIT_REFILL_THRESHOLD = AGENTD_CONSTANTS.CREDIT_REFILL_THRESHOLD;

const LANE_BIT_MASK = 0x80;
const TYPE_BIT_MASK = 0x7f;
const MAX_UINT32 = 0xffffffff;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export function isValidClientStreamId(streamId: number): boolean {
  return Number.isInteger(streamId) && streamId > 0 && streamId <= MAX_UINT32 && streamId % 2 === 1;
}

export function isValidServerStreamId(streamId: number): boolean {
  return Number.isInteger(streamId) && streamId > 0 && streamId <= MAX_UINT32 && streamId % 2 === 0;
}

export function encodeFrame(frame: AgentdFrame): Buffer {
  if (frame.lane !== 0 && frame.lane !== 1) {
    throw new TobiAdapterError('SANDBOX_RPC_ERROR', `Invalid agentd/2 lane: ${String(frame.lane)}`, {
      rpcCode: SANDBOX_RPC_ERROR_CODES.INVALID_REQUEST,
    });
  }
  if (!Number.isInteger(frame.type) || frame.type < 0 || frame.type > TYPE_BIT_MASK) {
    throw new TobiAdapterError(
      'SANDBOX_RPC_ERROR',
      `Invalid agentd/2 frame type: ${String(frame.type)}`,
      { rpcCode: SANDBOX_RPC_ERROR_CODES.INVALID_REQUEST },
    );
  }
  if (!Number.isInteger(frame.streamId) || frame.streamId < 0 || frame.streamId > MAX_UINT32) {
    throw new TobiAdapterError(
      'SANDBOX_RPC_ERROR',
      `Invalid agentd/2 stream_id: ${String(frame.streamId)}`,
      { rpcCode: SANDBOX_RPC_ERROR_CODES.INVALID_REQUEST },
    );
  }
  const payloadLen = frame.payload.byteLength;
  if (payloadLen > MAX_PAYLOAD_SIZE) {
    throw new TobiAdapterError(
      'SANDBOX_RPC_ERROR',
      `agentd/2 payload length ${payloadLen} exceeds MAX_PAYLOAD_SIZE (${MAX_PAYLOAD_SIZE})`,
      { rpcCode: SANDBOX_RPC_ERROR_CODES.INVALID_REQUEST },
    );
  }

  const out = Buffer.allocUnsafe(AGENTD_FRAME_HEADER_SIZE + payloadLen);
  out.writeUInt32BE(payloadLen, 0);
  out.writeUInt8((frame.lane === 1 ? LANE_BIT_MASK : 0x00) | (frame.type & TYPE_BIT_MASK), 4);
  out.writeUInt32BE(frame.streamId, 5);
  if (payloadLen > 0) {
    out.set(frame.payload, AGENTD_FRAME_HEADER_SIZE);
  }
  return out;
}

export class AgentdFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Uint8Array): AgentdFrame[] {
    if (chunk.byteLength === 0) {
      return [];
    }
    const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunkBuf) : Buffer.concat([this.buffer, chunkBuf]);

    const frames: AgentdFrame[] = [];
    let offset = 0;

    while (this.buffer.length - offset >= AGENTD_FRAME_HEADER_SIZE) {
      const payloadLen = this.buffer.readUInt32BE(offset);
      if (payloadLen > MAX_PAYLOAD_SIZE) {
        this.buffer = Buffer.alloc(0);
        throw new TobiAdapterError(
          'SANDBOX_RPC_ERROR',
          `Fatal agentd/2 frame overflow: payload_len=${payloadLen} > ${MAX_PAYLOAD_SIZE}`,
          { rpcCode: SANDBOX_RPC_ERROR_CODES.INVALID_REQUEST },
        );
      }

      const totalLen = AGENTD_FRAME_HEADER_SIZE + payloadLen;
      if (this.buffer.length - offset < totalLen) {
        break;
      }

      const priorityAndType = this.buffer.readUInt8(offset + 4);
      const lane: AgentdLane = (priorityAndType & LANE_BIT_MASK) !== 0 ? 1 : 0;
      const type = (priorityAndType & TYPE_BIT_MASK) as AgentdFrameType;
      const streamId = this.buffer.readUInt32BE(offset + 5);

      const payload = Buffer.allocUnsafe(payloadLen);
      if (payloadLen > 0) {
        this.buffer.copy(payload, 0, offset + AGENTD_FRAME_HEADER_SIZE, offset + totalLen);
      }

      frames.push({ lane, type, streamId, payload });
      offset += totalLen;
    }

    if (offset > 0) {
      this.buffer = offset === this.buffer.length ? Buffer.alloc(0) : Buffer.from(this.buffer.subarray(offset));
    }

    return frames;
  }

  get bufferedBytes(): number {
    return this.buffer.length;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }
}

export function encodeJsonPayload(value: unknown): Uint8Array {
  return textEncoder.encode(JSON.stringify(value));
}

export function decodeJsonPayload<T = unknown>(payload: Uint8Array): T {
  try {
    const text = textDecoder.decode(payload);
    return JSON.parse(text) as T;
  } catch (cause) {
    throw new TobiAdapterError('SANDBOX_RPC_ERROR', 'Failed to decode agentd/2 JSON payload', {
      cause,
      rpcCode: SANDBOX_RPC_ERROR_CODES.PARSE_ERROR,
    });
  }
}

export function encodeCreditPayload(windowDelta: number): Uint8Array {
  if (!Number.isInteger(windowDelta) || windowDelta <= 0 || windowDelta > MAX_UINT32) {
    throw new TobiAdapterError(
      'SANDBOX_RPC_ERROR',
      `Invalid CREDIT window_delta: ${String(windowDelta)}`,
      { rpcCode: SANDBOX_RPC_ERROR_CODES.INVALID_PARAMS },
    );
  }
  const buf = Buffer.allocUnsafe(4);
  buf.writeUInt32BE(windowDelta, 0);
  return buf;
}

export function decodeCreditPayload(payload: Uint8Array): number {
  if (payload.byteLength !== 4) {
    throw new TobiAdapterError(
      'SANDBOX_RPC_ERROR',
      `Invalid CREDIT frame payload length: expected 4, got ${payload.byteLength}`,
      { rpcCode: SANDBOX_RPC_ERROR_CODES.INVALID_REQUEST },
    );
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return view.getUint32(0, false);
}

export function encodeExecDataPayload(tag: AgentdExecStreamTag, chunk: Uint8Array): Uint8Array {
  if (tag !== AGENTD_EXEC_STREAM_TAGS.STDOUT && tag !== AGENTD_EXEC_STREAM_TAGS.STDERR) {
    throw new TobiAdapterError('SANDBOX_RPC_ERROR', `Invalid exec stream tag: ${String(tag)}`, {
      rpcCode: SANDBOX_RPC_ERROR_CODES.INVALID_REQUEST,
    });
  }
  if (chunk.byteLength > MAX_PAYLOAD_SIZE - 1) {
    throw new TobiAdapterError(
      'SANDBOX_RPC_ERROR',
      `Exec DATA chunk length ${chunk.byteLength} exceeds max ${MAX_PAYLOAD_SIZE - 1}`,
      { rpcCode: SANDBOX_RPC_ERROR_CODES.INVALID_REQUEST },
    );
  }
  const out = Buffer.allocUnsafe(1 + chunk.byteLength);
  out.writeUInt8(tag, 0);
  if (chunk.byteLength > 0) {
    out.set(chunk, 1);
  }
  return out;
}

export function decodeExecDataPayload(payload: Uint8Array): {
  readonly tag: AgentdExecStreamTag;
  readonly data: Buffer;
} {
  if (payload.byteLength < 1) {
    throw new TobiAdapterError('SANDBOX_RPC_ERROR', 'Empty exec DATA frame payload', {
      rpcCode: SANDBOX_RPC_ERROR_CODES.INVALID_REQUEST,
    });
  }
  const rawTag = payload[0];
  if (rawTag !== AGENTD_EXEC_STREAM_TAGS.STDOUT && rawTag !== AGENTD_EXEC_STREAM_TAGS.STDERR) {
    throw new TobiAdapterError('SANDBOX_RPC_ERROR', `Unknown exec stream tag: 0x${rawTag.toString(16)}`, {
      rpcCode: SANDBOX_RPC_ERROR_CODES.INVALID_REQUEST,
    });
  }
  const data = Buffer.from(payload.subarray(1));
  return { tag: rawTag, data };
}

export function mapRpcErrorToAdapterCode(rpcCode: number): TobiAdapterErrorCode {
  switch (rpcCode) {
    case SANDBOX_RPC_ERROR_CODES.PATH_ESCAPE:
      return 'SANDBOX_PATH_ESCAPE';
    case SANDBOX_RPC_ERROR_CODES.PRECONDITION_FAILED:
      return 'SANDBOX_PRECONDITION_FAILED';
    case SANDBOX_RPC_ERROR_CODES.TIMEOUT:
      return 'SANDBOX_TIMEOUT';
    case SANDBOX_RPC_ERROR_CODES.CANCELLED:
      return 'SANDBOX_CANCELLED';
    case SANDBOX_RPC_ERROR_CODES.POLICY_DENIED:
    case SANDBOX_RPC_ERROR_CODES.SWITCH_FORBIDDEN:
    case SANDBOX_RPC_ERROR_CODES.ENV_UNTRUSTED:
      return 'SANDBOX_POLICY_DENIED';
    case SANDBOX_RPC_ERROR_CODES.UNAVAILABLE:
    case SANDBOX_RPC_ERROR_CODES.TRANSPORT_ERROR:
    case SANDBOX_RPC_ERROR_CODES.COOLDOWN:
      return 'SANDBOX_UNAVAILABLE';
    case SANDBOX_RPC_ERROR_CODES.CAPABILITY_UNSUPPORTED:
      return 'ADAPTER_CAPABILITY_UNSUPPORTED';
    default:
      return 'SANDBOX_RPC_ERROR';
  }
}

export function chunkPayload(data: Uint8Array, maxChunkSize: number = MAX_PAYLOAD_SIZE): Uint8Array[] {
  if (maxChunkSize <= 0 || maxChunkSize > MAX_PAYLOAD_SIZE) {
    throw new RangeError(`maxChunkSize must be in 1..${MAX_PAYLOAD_SIZE}`);
  }
  if (data.byteLength === 0) {
    return [];
  }
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < data.byteLength; offset += maxChunkSize) {
    chunks.push(data.subarray(offset, Math.min(offset + maxChunkSize, data.byteLength)));
  }
  return chunks;
}

/**
 * Dual-lane priority scheduler enforcing agentd/2 invariants:
 * - Lane 0 (control/immediate) strictly preempts Lane 1 (bulk) and bypasses credit.
 * - Lane 1 (bulk) consumes connection credit window on DATA frames.
 */
export class AgentdPriorityScheduler {
  private readonly lane0Queue: AgentdFrame[] = [];
  private readonly lane1Queue: AgentdFrame[] = [];
  private readonly initialCredit: number;
  private sendCredit: number;

  constructor(initialCredit: number = INITIAL_CREDIT_WINDOW) {
    this.initialCredit = Math.max(0, initialCredit);
    this.sendCredit = this.initialCredit;
  }

  get availableCredit(): number {
    return this.sendCredit;
  }

  get pendingLane0Count(): number {
    return this.lane0Queue.length;
  }

  get pendingLane1Count(): number {
    return this.lane1Queue.length;
  }

  enqueue(frame: AgentdFrame): void {
    if (frame.lane === 0) {
      this.lane0Queue.push(frame);
    } else {
      this.lane1Queue.push(frame);
    }
  }

  addCredit(windowDelta: number): void {
    if (windowDelta > 0) {
      this.sendCredit += windowDelta;
    }
  }

  drainNext(): AgentdFrame | null {
    // Lane 0 always preempts Lane 1 and never consumes credit.
    if (this.lane0Queue.length > 0) {
      return this.lane0Queue.shift() ?? null;
    }
    if (this.lane1Queue.length === 0) {
      return null;
    }
    const nextBulk = this.lane1Queue[0];
    const cost = nextBulk.type === AGENTD_FRAME_TYPES.DATA ? nextBulk.payload.byteLength : 0;
    if (cost > 0 && this.sendCredit < cost) {
      // R2-M3: Prevent deadlock when the connection's credit window is smaller than a queued
      // Lane 1 DATA frame by dynamically splitting it to fit available credit.
      if (this.sendCredit > 0 && cost > this.initialCredit) {
        const splitLen = Math.min(this.sendCredit, MAX_PAYLOAD_SIZE);
        const headPayload = nextBulk.payload.subarray(0, splitLen);
        const tailPayload = nextBulk.payload.subarray(splitLen);
        this.lane1Queue[0] = {
          ...nextBulk,
          payload: tailPayload,
        };
        this.sendCredit -= splitLen;
        return {
          ...nextBulk,
          payload: headPayload,
        };
      }
      return null;
    }
    this.lane1Queue.shift();
    this.sendCredit -= cost;
    return nextBulk;
  }

  /**
   * Removes all queued Lane 0 and Lane 1 frames belonging to `streamId`.
   * Returns the number of dropped Lane 1 DATA frames.
   */
  purgeStream(streamId: number): number {
    for (let i = this.lane0Queue.length - 1; i >= 0; i -= 1) {
      if (this.lane0Queue[i].streamId === streamId) {
        this.lane0Queue.splice(i, 1);
      }
    }
    let droppedData = 0;
    for (let i = this.lane1Queue.length - 1; i >= 0; i -= 1) {
      if (this.lane1Queue[i].streamId === streamId) {
        if (this.lane1Queue[i].type === AGENTD_FRAME_TYPES.DATA) {
          droppedData += 1;
        }
        this.lane1Queue.splice(i, 1);
      }
    }
    return droppedData;
  }

  drainAll(): AgentdFrame[] {
    const out: AgentdFrame[] = [];
    for (;;) {
      const next = this.drainNext();
      if (next === null) break;
      out.push(next);
    }
    return out;
  }

  clear(): void {
    this.lane0Queue.length = 0;
    this.lane1Queue.length = 0;
  }
}

export function isKnownFrameType(type: number): type is AgentdFrameType {
  return (
    type === AGENTD_FRAME_TYPES.REQ ||
    type === AGENTD_FRAME_TYPES.RES ||
    type === AGENTD_FRAME_TYPES.ERR ||
    type === AGENTD_FRAME_TYPES.DATA ||
    type === AGENTD_FRAME_TYPES.END ||
    type === AGENTD_FRAME_TYPES.CANCEL ||
    type === AGENTD_FRAME_TYPES.PING ||
    type === AGENTD_FRAME_TYPES.PONG ||
    type === AGENTD_FRAME_TYPES.CREDIT
  );
}
