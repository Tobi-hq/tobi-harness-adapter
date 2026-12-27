import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { AgentdClient } from '../../src/compute/agentd-client.js';
import { AGENTD_FRAME_TYPES } from '../../src/compute/agentd-protocol.js';
import { BatchRpcTransport, WebSocketRpcAdapter, type WebSocketLike } from '../../src/compute/batch-transport.js';
import { MockAgentdServer } from '../../src/compute/mock-agentd-server.js';
import { TobiSandboxCompute } from '../../src/compute/sandbox-compute.js';
import { isTobiAdapterError } from '../../src/types/errors.js';

interface TestEnv {
  tempDir: string;
  workspaceRoot: string;
  socketPath: string;
  server: MockAgentdServer;
  compute: TobiSandboxCompute;
}

const cleanupFns: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()!;
    await fn().catch(() => undefined);
  }
});

async function createTestEnv(
  serverOverrides: Partial<{ initialSendCredit: number; creditRefillThreshold: number }> = {},
): Promise<TestEnv> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'tobi-compute-'));
  const workspaceRoot = path.join(tempDir, 'ws');
  const socketPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\tobi-agentd-${path.basename(tempDir)}-${process.pid}`
      : path.join(tempDir, 'agentd.sock');
  await mkdir(workspaceRoot, { recursive: true });

  const server = new MockAgentdServer({
    socketPath,
    workspaceRoot,
    initialSendCredit: serverOverrides.initialSendCredit,
    creditRefillThreshold: serverOverrides.creditRefillThreshold,
  });
  await server.start();

  const client = new AgentdClient({
    socketPath,
    heartbeatIntervalMs: 0,
    creditRefillThreshold: serverOverrides.creditRefillThreshold,
  });
  const compute = await TobiSandboxCompute.create({
    workspaceRoot,
    client,
    transportKind: 'agentd-uds',
  });

  cleanupFns.push(async () => {
    await compute.close();
    await server.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  return { tempDir, workspaceRoot, socketPath, server, compute };
}

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

describe('TobiSandboxCompute + real UDS MockAgentdServer', () => {
  it('rejects initialization when .tobifs/ exists inside child workspace', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'tobi-tobifs-'));
    const ws = path.join(tempDir, 'child-ws');
    await mkdir(path.join(ws, '.tobifs'), { recursive: true });
    cleanupFns.push(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    await assert.rejects(
      () =>
        TobiSandboxCompute.create({
          workspaceRoot: ws,
          clientOptions: { socketPath: path.join(tempDir, 'unused.sock') },
        }),
      (err) => isTobiAdapterError(err, 'SANDBOX_POLICY_DENIED'),
    );
  });

  it('supports PING/PONG heartbeat round-trip over Unix Domain Socket', async () => {
    const { compute } = await createTestEnv();
    const rtt = await compute.agentdClient!.sendPing();
    assert.ok(rtt >= 0);
    assert.equal(compute.agentdClient!.stats.pongsReceived, 1);
  });

  it('streams large fs.read (>256 KiB) with credit window replenishment', async () => {
    const env = await createTestEnv({
      initialSendCredit: 65536,
      creditRefillThreshold: 32768,
    });
    const bigContent = Buffer.alloc(280 * 1024, 'A');
    await writeFile(path.join(env.workspaceRoot, 'large.bin'), bigContent);

    const res = await env.compute.readFile('large.bin');
    assert.equal(res.size, bigContent.length);
    assert.equal(res.sha256, sha256(bigContent));
    assert.equal(Buffer.from(res.content).equals(bigContent), true);
    assert.equal(res.truncated, false);
    assert.ok(
      env.compute.agentdClient!.stats.creditsSent >= 4,
      `expected >=4 CREDIT frames, got ${env.compute.agentdClient!.stats.creditsSent}`,
    );
  });

  it('collapses parallel batchRead into exactly 1 RTT (and coalesces microtask reads)', async () => {
    const env = await createTestEnv();
    await mkdir(path.join(env.workspaceRoot, 'src'), { recursive: true });
    await writeFile(path.join(env.workspaceRoot, 'src/a.ts'), 'export const a = 1;');
    await writeFile(path.join(env.workspaceRoot, 'src/b.ts'), 'export const b = 2;');
    await writeFile(path.join(env.workspaceRoot, 'src/c.ts'), 'export const c = 3;');

    env.server.resetRpcCount();
    const batch = await env.compute.batchRead(['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/missing.ts']);
    assert.equal(env.server.rpcCount, 1);
    assert.equal(batch.files.length, 4);
    assert.equal(batch.files[0].ok, true);
    assert.equal(batch.files[1].ok, true);
    assert.equal(batch.files[2].ok, true);
    assert.equal(batch.files[3].ok, false);
    if (batch.files[0].ok) {
      assert.equal(Buffer.from(batch.files[0].contentBase64, 'base64').toString('utf8'), 'export const a = 1;');
    }

    // Microtask coalescing across Promise.all -> 1 RTT
    env.server.resetRpcCount();
    const transport = new BatchRpcTransport(env.compute.agentdClient!);
    const [ra, rb, rc] = await Promise.all([
      transport.readCoalesced('src/a.ts'),
      transport.readCoalesced('src/b.ts'),
      transport.readCoalesced('src/c.ts'),
    ]);
    assert.equal(env.server.rpcCount, 1);
    assert.equal(transport.rpcCallCount, 1);
    assert.equal(transport.collapsedReadCount, 3);
    assert.equal(ra.ok && rb.ok && rc.ok, true);
  });

  it('supports WebSocket-compatible remote batch transport collapsing reads into 1 RTT', async () => {
    let sentCount = 0;
    const listeners = new Map<string, Array<(e: unknown) => void>>();
    const fakeWs: WebSocketLike = {
      send(raw: string) {
        sentCount += 1;
        const msg = JSON.parse(raw) as { id: number; method: string; params: { paths: string[]; openat2_resolve_flags: number } };
        assert.equal(msg.method, 'fs.batchRead');
        assert.equal(msg.params.openat2_resolve_flags, 0x0e);
        queueMicrotask(() => {
          const response = JSON.stringify({
            id: msg.id,
            result: {
              files: msg.params.paths.map((p) => ({
                path: p,
                ok: true,
                size: 2,
                sha256: sha256('ok'),
                mode: 0o644,
                content_b64: Buffer.from('ok').toString('base64'),
                truncated: false,
              })),
            },
          });
          for (const fn of listeners.get('message') ?? []) {
            fn({ data: response });
          }
        });
      },
      close() {},
      addEventListener(type, listener) {
        const list = listeners.get(type) ?? [];
        list.push(listener as (e: unknown) => void);
        listeners.set(type, list);
      },
    };

    const wsCompute = await TobiSandboxCompute.create({
      workspaceRoot: '/remote/ws',
      transportKind: 'agentd-ws',
      wsTransport: new WebSocketRpcAdapter(fakeWs),
    });
    cleanupFns.push(() => wsCompute.close());

    const res = await wsCompute.batchRead(['x.ts', 'y.ts', 'z.ts']);
    assert.equal(sentCount, 1);
    assert.equal(res.files.length, 3);
    assert.equal(res.files.every((f) => f.ok), true);
  });

  it('executes atomic writeFileCAS with concurrent conflict detection and no leftover tmp files', async () => {
    const env = await createTestEnv();

    // Create-only CAS (`ifMatchSha256: ""`)
    const created = await env.compute.writeFileCAS('note.txt', 'v1', { ifMatchSha256: '' });
    assert.equal(created.created, true);
    assert.equal(created.sha256, sha256('v1'));

    // Second create-only must fail with SANDBOX_PRECONDITION_FAILED
    await assert.rejects(
      () => env.compute.writeFileCAS('note.txt', 'v1-dup', { ifMatchSha256: '' }),
      (err) => isTobiAdapterError(err, 'SANDBOX_PRECONDITION_FAILED'),
    );

    // Race two concurrent updates against the exact same base SHA-256:
    // exactly one MUST succeed and the other MUST fail with SANDBOX_PRECONDITION_FAILED.
    const outcomes = await Promise.allSettled([
      env.compute.writeFileCAS('note.txt', 'winner-a', { ifMatchSha256: created.sha256 }),
      env.compute.writeFileCAS('note.txt', 'winner-b', { ifMatchSha256: created.sha256 }),
    ]);
    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter((o) => o.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    if (rejected[0].status === 'rejected') {
      assert.equal(isTobiAdapterError(rejected[0].reason, 'SANDBOX_PRECONDITION_FAILED'), true);
    }

    const diskContent = await readFile(path.join(env.workspaceRoot, 'note.txt'), 'utf8');
    assert.ok(diskContent === 'winner-a' || diskContent === 'winner-b');

    const entries = await readdir(env.workspaceRoot);
    assert.deepEqual(
      entries.filter((e) => e.startsWith('.tobi-tmp-')),
      [],
    );
  });

  it('computes fs.diff excluding .tobifs/, .tobi-collab/, and .tobi-verify/', async () => {
    const env = await createTestEnv();
    await writeFile(path.join(env.workspaceRoot, 'app.ts'), 'export const v = 1;');
    const baseManifest = { 'app.ts': sha256('export const v = 1;'), 'gone.ts': sha256('bye') };

    await writeFile(path.join(env.workspaceRoot, 'app.ts'), 'export const v = 2;');
    await writeFile(path.join(env.workspaceRoot, 'added.ts'), 'new');
    await mkdir(path.join(env.workspaceRoot, '.tobi-collab'), { recursive: true });
    await writeFile(path.join(env.workspaceRoot, '.tobi-collab/ledger.json'), '{}');
    await mkdir(path.join(env.workspaceRoot, '.tobi-verify'), { recursive: true });
    await writeFile(path.join(env.workspaceRoot, '.tobi-verify/evidence.json'), '{}');

    const diff = await env.compute.diff({ manifest: baseManifest });
    assert.deepEqual(diff.added, ['added.ts']);
    assert.deepEqual(diff.modified, ['app.ts']);
    assert.deepEqual(diff.deleted, ['gone.ts']);
    assert.equal(diff.unchangedCount, 0);
  });

  it('executes commands with tagged stdout/stderr decoding and AbortSignal cancellation', async () => {
    const env = await createTestEnv();
    const res = await env.compute.exec({
      argv: [
        process.execPath,
        '-e',
        'process.stdout.write("out-ok"); process.stderr.write("err-ok");',
      ],
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout, 'out-ok');
    assert.equal(res.stderr, 'err-ok');
    assert.equal(res.cancelled, false);
    assert.equal(res.timedOut, false);

    // Abort a long-running sleep process via AbortSignal (sends Lane 0 CANCEL frame).
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 120);
    try {
      await assert.rejects(
        () =>
          env.compute.exec({
            argv: [process.execPath, '-e', 'setTimeout(() => {}, 10000);'],
            signal: controller.signal,
            timeoutMs: 10000,
          }),
        (err) => isTobiAdapterError(err, 'SANDBOX_CANCELLED'),
      );
    } finally {
      clearTimeout(abortTimer);
    }

    // Verify CANCEL frame was sent on Lane 0.
    const cancelFrames = env.compute
      .agentdClient!.getSentFrameHistory()
      .filter((f) => f.type === AGENTD_FRAME_TYPES.CANCEL);
    assert.ok(cancelFrames.length >= 1);
    assert.equal(cancelFrames[0].lane, 0);
  });

  it('returns metrics.get and blocks symlink escapes end-to-end on the server', async () => {
    const env = await createTestEnv();
    const outsideDir = path.join(env.tempDir, 'outside');
    await mkdir(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, 'secret.txt');
    await writeFile(outsideFile, 'TOP_SECRET');

    let escapedTarget = 'link.txt';
    try {
      await symlink(outsideFile, path.join(env.workspaceRoot, 'link.txt'));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform === 'win32' && code === 'EPERM') {
        await symlink(outsideDir, path.join(env.workspaceRoot, 'link-dir'), 'junction');
        escapedTarget = 'link-dir/secret.txt';
      } else {
        throw err;
      }
    }

    const metrics = await env.compute.getMetrics();
    assert.ok(metrics.memUsedBytes > 0);
    assert.ok(metrics.uptimeMs >= 0);

    // Direct RPC bypassing client-side check must ALSO be blocked by server path-guard.
    await assert.rejects(
      () => env.compute.agentdClient!.call('fs.read', { path: escapedTarget }, { expectEnd: true }),
      (err) => isTobiAdapterError(err, 'SANDBOX_PATH_ESCAPE'),
    );
  });

  it('cleans up temp file when rename fails in writeFileCAS (R1-S3)', async () => {
    const env = await createTestEnv();
    await mkdir(path.join(env.workspaceRoot, 'target-dir'), { recursive: true });

    // Writing a regular file over an existing directory fails rename() with EISDIR/EPERM.
    await assert.rejects(() => env.compute.writeFileCAS('target-dir', 'oops'));

    const entries = await readdir(env.workspaceRoot);
    assert.deepEqual(
      entries.filter((e) => e.startsWith('.tobi-tmp-')),
      [],
    );
  });

  it('enforces idempotency_key method conflict (-32041) and slices coalesced reads per maxBytes (R1-S6/R1-S10)', async () => {
    const env = await createTestEnv();
    await writeFile(path.join(env.workspaceRoot, 'data.txt'), '0123456789ABCDEF');

    // Same idempotency_key reused with a different method -> -32041 CONFLICT.
    await env.compute.agentdClient!.call('metrics.get', {}, { idempotencyKey: 'idem-1' });
    await assert.rejects(
      () =>
        env.compute.agentdClient!.call(
          'fs.diff',
          {},
          { idempotencyKey: 'idem-1' },
        ),
      (err) => isTobiAdapterError(err) && err.rpcCode === -32041,
    );

    // Coalesced reads of the same file with different maxBytes still take 1 RTT and honor each caller's cap.
    env.server.resetRpcCount();
    const transport = new BatchRpcTransport(env.compute.agentdClient!);
    const [small, full] = await Promise.all([
      transport.readCoalesced('data.txt', 4),
      transport.readCoalesced('data.txt'),
    ]);
    assert.equal(env.server.rpcCount, 1);
    assert.equal(small.ok && full.ok, true);
    if (small.ok && full.ok) {
      assert.equal(Buffer.from(small.contentBase64, 'base64').toString('utf8'), '0123');
      assert.equal(small.truncated, true);
      assert.equal(Buffer.from(full.contentBase64, 'base64').toString('utf8'), '0123456789ABCDEF');
      assert.equal(full.truncated, false);
    }
  });

  it('propagates streamId=0 ERR (-32600) and stops parsing after oversized frame overflow (R1-S6/R1-S11)', async () => {
    const env = await createTestEnv();
    const client = env.compute.agentdClient!;
    // Queue a raw oversized header (>65536) directly on the underlying socket.
    const pending = client.call('metrics.get', {});
    const badHeader = Buffer.alloc(9);
    badHeader.writeUInt32BE(70000, 0);
    badHeader.writeUInt8(AGENTD_FRAME_TYPES.DATA | 0x80, 4);
    badHeader.writeUInt32BE(1, 5);
    // Access internal socket strictly for wire-fault injection in test.
    const sock = (client as unknown as { stream: import('node:net').Socket }).stream;
    sock.write(Buffer.concat([badHeader, Buffer.alloc(128, 0xff)]));

    await assert.rejects(
      () => pending,
      (err) => isTobiAdapterError(err) && err.rpcCode === -32600,
    );
  });

  it('completes large fs.read without deadlock when server initialSendCredit < MAX_PAYLOAD_SIZE (R2-M3)', async () => {
    const env = await createTestEnv({
      initialSendCredit: 32768,
      creditRefillThreshold: 16384,
    });
    const payload = Buffer.alloc(128 * 1024, 'Z');
    await writeFile(path.join(env.workspaceRoot, 'subwindow.bin'), payload);

    const res = await env.compute.readFile('subwindow.bin');
    assert.equal(res.size, payload.length);
    assert.equal(Buffer.from(res.content).equals(payload), true);
  });

  it('purges queued fs.read DATA and suppresses RES/END after CANCEL frame (R2-M2)', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'tobi-cancel-read-'));
    const workspaceRoot = path.join(tempDir, 'ws');
    const socketPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\tobi-cancel-${path.basename(tempDir)}-${process.pid}`
        : path.join(tempDir, 'agentd.sock');
    await mkdir(workspaceRoot, { recursive: true });
    await writeFile(path.join(workspaceRoot, 'huge.bin'), Buffer.alloc(256 * 1024, 'Q'));

    const server = new MockAgentdServer({
      socketPath,
      workspaceRoot,
      initialSendCredit: 32768,
      creditRefillThreshold: 32768,
    });
    await server.start();

    const net = await import('node:net');
    const { encodeFrame, encodeJsonPayload, AgentdFrameDecoder } = await import('../../src/compute/agentd-protocol.js');
    const socket = net.createConnection({ path: socketPath });
    cleanupFns.push(async () => {
      socket.destroy();
      await server.close();
      await rm(tempDir, { recursive: true, force: true });
    });

    await new Promise<void>((resolve) => socket.once('connect', () => resolve()));

    const decoder = new AgentdFrameDecoder();
    let cancelled = false;
    let framesAfterCancel = 0;
    let sawResAfterCancel = false;
    let sawEndAfterCancel = false;

    socket.on('data', (chunk: Buffer) => {
      for (const frame of decoder.push(chunk)) {
        if (!cancelled) {
          cancelled = true;
          socket.write(
            encodeFrame({
              lane: 0,
              type: AGENTD_FRAME_TYPES.CANCEL,
              streamId: 1,
              payload: new Uint8Array(0),
            }),
          );
        } else {
          framesAfterCancel += 1;
          if (frame.type === AGENTD_FRAME_TYPES.RES) sawResAfterCancel = true;
          if (frame.type === AGENTD_FRAME_TYPES.END) sawEndAfterCancel = true;
        }
      }
    });

    socket.write(
      encodeFrame({
        lane: 0,
        type: AGENTD_FRAME_TYPES.REQ,
        streamId: 1,
        payload: encodeJsonPayload({ id: 1, method: 'fs.read', params: { path: 'huge.bin' } }),
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(cancelled, true);
    assert.equal(framesAfterCancel, 0);
    assert.equal(sawResAfterCancel, false);
    assert.equal(sawEndAfterCancel, false);
  });
});
