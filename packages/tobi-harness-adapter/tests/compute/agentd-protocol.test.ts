import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AGENTD_CONSTANTS,
  AGENTD_EXEC_STREAM_TAGS,
  AGENTD_FRAME_HEADER_SIZE,
  AGENTD_FRAME_TYPES,
  AgentdFrameDecoder,
  AgentdPriorityScheduler,
  decodeCreditPayload,
  decodeExecDataPayload,
  decodeJsonPayload,
  encodeCreditPayload,
  encodeExecDataPayload,
  encodeFrame,
  encodeJsonPayload,
  INITIAL_CREDIT_WINDOW,
  isValidClientStreamId,
  isValidServerStreamId,
  mapRpcErrorToAdapterCode,
  MAX_PAYLOAD_SIZE,
  SANDBOX_RPC_ERROR_CODES,
} from '../../src/compute/agentd-protocol.js';
import { isTobiAdapterError } from '../../src/types/errors.js';

describe('agentd/2 protocol codec & scheduler', () => {
  it('encodes exact 9-byte big-endian frame header layout', () => {
    const payload = encodeJsonPayload({ id: 1, method: 'metrics.get', params: {} });
    const frame = encodeFrame({
      lane: 0,
      type: AGENTD_FRAME_TYPES.REQ,
      streamId: 1,
      payload,
    });

    assert.equal(AGENTD_FRAME_HEADER_SIZE, 9);
    assert.equal(frame.length, 9 + payload.byteLength);
    assert.equal(frame.readUInt32BE(0), payload.byteLength);
    assert.equal(frame.readUInt8(4), AGENTD_FRAME_TYPES.REQ); // lane 0 bit clear
    assert.equal(frame.readUInt32BE(5), 1);

    const bulkPayload = Buffer.from('hello-bulk');
    const bulkFrame = encodeFrame({
      lane: 1,
      type: AGENTD_FRAME_TYPES.DATA,
      streamId: 3,
      payload: bulkPayload,
    });
    assert.equal(bulkFrame.readUInt8(4), 0x80 | AGENTD_FRAME_TYPES.DATA);
    assert.equal(bulkFrame.readUInt32BE(5), 3);
  });

  it('decodes split headers, partial payloads, and coalesced multi-frame chunks', () => {
    const f1 = encodeFrame({
      lane: 0,
      type: AGENTD_FRAME_TYPES.PING,
      streamId: 0,
      payload: Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]),
    });
    const f2 = encodeFrame({
      lane: 1,
      type: AGENTD_FRAME_TYPES.DATA,
      streamId: 5,
      payload: Buffer.from('streaming-chunk'),
    });
    const combined = Buffer.concat([f1, f2]);
    const decoder = new AgentdFrameDecoder();
    const out = [];

    // Feed 3 bytes at a time to exercise header/payload reassembly.
    for (let i = 0; i < combined.length; i += 3) {
      out.push(...decoder.push(combined.subarray(i, Math.min(i + 3, combined.length))));
    }

    assert.equal(decoder.bufferedBytes, 0);
    assert.equal(out.length, 2);
    assert.equal(out[0].lane, 0);
    assert.equal(out[0].type, AGENTD_FRAME_TYPES.PING);
    assert.equal(out[0].streamId, 0);
    assert.deepEqual(Buffer.from(out[0].payload), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
    assert.equal(out[1].lane, 1);
    assert.equal(out[1].type, AGENTD_FRAME_TYPES.DATA);
    assert.equal(out[1].streamId, 5);
    assert.equal(Buffer.from(out[1].payload).toString('utf8'), 'streaming-chunk');
  });

  it('rejects payload sizes exceeding MAX_PAYLOAD_SIZE (65536)', () => {
    assert.equal(MAX_PAYLOAD_SIZE, 65536);
    assert.equal(INITIAL_CREDIT_WINDOW, 262144);
    assert.equal(AGENTD_CONSTANTS.MAX_PAYLOAD_SIZE, 65536);

    assert.throws(
      () =>
        encodeFrame({
          lane: 1,
          type: AGENTD_FRAME_TYPES.DATA,
          streamId: 1,
          payload: Buffer.alloc(MAX_PAYLOAD_SIZE + 1),
        }),
      (err) => isTobiAdapterError(err, 'SANDBOX_RPC_ERROR'),
    );

    const badHeader = Buffer.alloc(9);
    badHeader.writeUInt32BE(MAX_PAYLOAD_SIZE + 1, 0);
    badHeader.writeUInt8(AGENTD_FRAME_TYPES.DATA | 0x80, 4);
    badHeader.writeUInt32BE(1, 5);
    const decoder = new AgentdFrameDecoder();
    assert.throws(
      () => decoder.push(badHeader),
      (err) => isTobiAdapterError(err, 'SANDBOX_RPC_ERROR'),
    );
  });

  it('encodes/decodes CREDIT and exec stream tags (0x01 stdout / 0x02 stderr)', () => {
    const creditBuf = encodeCreditPayload(65536);
    assert.equal(creditBuf.byteLength, 4);
    assert.equal(decodeCreditPayload(creditBuf), 65536);

    const outPayload = encodeExecDataPayload(AGENTD_EXEC_STREAM_TAGS.STDOUT, Buffer.from('ok'));
    const decodedOut = decodeExecDataPayload(outPayload);
    assert.equal(decodedOut.tag, 0x01);
    assert.equal(decodedOut.data.toString('utf8'), 'ok');

    const errPayload = encodeExecDataPayload(AGENTD_EXEC_STREAM_TAGS.STDERR, Buffer.from('boom'));
    const decodedErr = decodeExecDataPayload(errPayload);
    assert.equal(decodedErr.tag, 0x02);
    assert.equal(decodedErr.data.toString('utf8'), 'boom');

    assert.throws(() => decodeJsonPayload(Buffer.from('{not-json')), (err) =>
      isTobiAdapterError(err, 'SANDBOX_RPC_ERROR'),
    );
  });

  it('enforces Lane 0 preemption over Lane 1 and credit window flow control', () => {
    const scheduler = new AgentdPriorityScheduler(100);

    scheduler.enqueue({
      lane: 1,
      type: AGENTD_FRAME_TYPES.DATA,
      streamId: 1,
      payload: Buffer.alloc(60),
    });
    scheduler.enqueue({
      lane: 1,
      type: AGENTD_FRAME_TYPES.DATA,
      streamId: 1,
      payload: Buffer.alloc(60),
    });
    scheduler.enqueue({
      lane: 0,
      type: AGENTD_FRAME_TYPES.CANCEL,
      streamId: 1,
      payload: Buffer.alloc(0),
    });
    scheduler.enqueue({
      lane: 0,
      type: AGENTD_FRAME_TYPES.PING,
      streamId: 0,
      payload: Buffer.alloc(8),
    });

    // Both Lane 0 frames MUST drain before any Lane 1 frame, consuming zero credit.
    const first = scheduler.drainNext();
    const second = scheduler.drainNext();
    assert.equal(first?.type, AGENTD_FRAME_TYPES.CANCEL);
    assert.equal(second?.type, AGENTD_FRAME_TYPES.PING);
    assert.equal(scheduler.availableCredit, 100);

    // First Lane 1 frame fits (60 <= 100).
    const third = scheduler.drainNext();
    assert.equal(third?.type, AGENTD_FRAME_TYPES.DATA);
    assert.equal(scheduler.availableCredit, 40);

    // Second Lane 1 frame stalls until CREDIT replenishment (60 > 40).
    assert.equal(scheduler.drainNext(), null);
    assert.equal(scheduler.pendingLane1Count, 1);

    // Lane 0 still bypasses exhausted credit.
    scheduler.enqueue({
      lane: 0,
      type: AGENTD_FRAME_TYPES.PONG,
      streamId: 0,
      payload: Buffer.alloc(8),
    });
    assert.equal(scheduler.drainNext()?.type, AGENTD_FRAME_TYPES.PONG);
    assert.equal(scheduler.drainNext(), null);

    // Replenish credit and drain stalled bulk frame.
    scheduler.addCredit(60);
    const fourth = scheduler.drainNext();
    assert.equal(fourth?.type, AGENTD_FRAME_TYPES.DATA);
    assert.equal(scheduler.availableCredit, 40);

    // R2-M3: When initial credit window is smaller than a queued Lane 1 DATA frame,
    // drainNext() dynamically splits the frame to prevent permanent deadlock.
    const smallScheduler = new AgentdPriorityScheduler(32768);
    smallScheduler.enqueue({
      lane: 1,
      type: AGENTD_FRAME_TYPES.DATA,
      streamId: 1,
      payload: Buffer.alloc(65536, 0x42),
    });
    const part1 = smallScheduler.drainNext();
    assert.equal(part1?.payload.byteLength, 32768);
    assert.equal(smallScheduler.availableCredit, 0);
    assert.equal(smallScheduler.drainNext(), null);
    smallScheduler.addCredit(32768);
    const part2 = smallScheduler.drainNext();
    assert.equal(part2?.payload.byteLength, 32768);
    assert.equal(smallScheduler.pendingLane1Count, 0);

    // R2-M2 helper: purgeStream removes all frames for a cancelled stream.
    smallScheduler.enqueue({ lane: 1, type: AGENTD_FRAME_TYPES.DATA, streamId: 7, payload: Buffer.alloc(16) });
    smallScheduler.enqueue({ lane: 1, type: AGENTD_FRAME_TYPES.DATA, streamId: 9, payload: Buffer.alloc(16) });
    assert.equal(smallScheduler.purgeStream(7), 1);
    assert.equal(smallScheduler.pendingLane1Count, 1);
  });

  it('validates stream ID parity and maps RPC error codes accurately', () => {
    assert.equal(isValidClientStreamId(1), true);
    assert.equal(isValidClientStreamId(3), true);
    assert.equal(isValidClientStreamId(0), false);
    assert.equal(isValidClientStreamId(2), false);

    assert.equal(isValidServerStreamId(2), true);
    assert.equal(isValidServerStreamId(4), true);
    assert.equal(isValidServerStreamId(0), false);
    assert.equal(isValidServerStreamId(1), false);

    assert.equal(mapRpcErrorToAdapterCode(SANDBOX_RPC_ERROR_CODES.PATH_ESCAPE), 'SANDBOX_PATH_ESCAPE');
    assert.equal(
      mapRpcErrorToAdapterCode(SANDBOX_RPC_ERROR_CODES.PRECONDITION_FAILED),
      'SANDBOX_PRECONDITION_FAILED',
    );
    assert.equal(mapRpcErrorToAdapterCode(SANDBOX_RPC_ERROR_CODES.TIMEOUT), 'SANDBOX_TIMEOUT');
    assert.equal(mapRpcErrorToAdapterCode(SANDBOX_RPC_ERROR_CODES.CANCELLED), 'SANDBOX_CANCELLED');
    assert.equal(
      mapRpcErrorToAdapterCode(SANDBOX_RPC_ERROR_CODES.POLICY_DENIED),
      'SANDBOX_POLICY_DENIED',
    );
    assert.equal(
      mapRpcErrorToAdapterCode(SANDBOX_RPC_ERROR_CODES.UNAVAILABLE),
      'SANDBOX_UNAVAILABLE',
    );
    assert.equal(
      mapRpcErrorToAdapterCode(SANDBOX_RPC_ERROR_CODES.CAPABILITY_UNSUPPORTED),
      'ADAPTER_CAPABILITY_UNSUPPORTED',
    );
  });
});
