import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  MCP_PROTOCOL_VERSION,
  SharedMcpHttpServer,
  type PostToolBatchHookResponse,
  type PreToolUseHookResponse,
} from '../../src/mcp-server/index.js';
import type { CollabDelta, GlassBoxEvent, PolicyProfile } from '../../src/types/index.js';

function createBreakingDelta(overrides: Partial<CollabDelta> = {}): CollabDelta {
  return {
    id: 'delta-brk-1',
    seq: 10,
    kind: 'CONTRACT_UPDATE',
    contractId: 'api-auth',
    version: 3,
    breaking: true,
    trust: 'harness',
    summary: 'Auth token format changed to JWT v3',
    payload: {},
    estimatedTokens: 400,
    requiresAck: true,
    createdAt: '2026-12-27T00:00:00.000Z',
    ...overrides,
  };
}

function createPolicy(): PolicyProfile {
  return {
    schemaVersion: 2,
    precedence: 'DENY > ASK > ALLOW',
    protectedPaths: ['.tobi-verify/**'],
    secretFiles: ['.env'],
    forbiddenEgress: ['169.254.169.254'],
    rules: [
      { action: 'ASK', target: 'tool', pattern: 'shell_exec', reason: 'Needs approval' },
    ],
    generatedAt: '2026-12-27T00:00:00.000Z',
  };
}

describe('SharedMcpHttpServer', () => {
  const servers: SharedMcpHttpServer[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await s.close();
    }
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  async function startServer(options: ConstructorParameters<typeof SharedMcpHttpServer>[0] = {}) {
    const server = new SharedMcpHttpServer(options);
    servers.push(server);
    await server.start();
    return server;
  }

  it('enforces bearer auth (401), rejects reserved slots, and serves health/no-SSE', async () => {
    const server = await startServer({ policyProfile: createPolicy() });
    const base = server.getUrl();

    // Unauthenticated health ok
    const healthRes = await fetch(`${base}/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as Record<string, unknown>;
    assert.equal(health['ok'], true);
    assert.equal(health['sse'], false);
    assert.equal(health['protocolVersion'], MCP_PROTOCOL_VERSION);

    // GET /mcp rejected (sse: false)
    const sseRes = await fetch(`${base}/mcp`, { method: 'GET' });
    assert.equal(sseRes.status, 405);

    // Missing token -> 401
    const noAuth = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(noAuth.status, 401);

    // Wrong token -> 401
    const badAuth = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer wrong-token-value',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(badAuth.status, 401);

    // Reserved host slots cannot be issued tokens
    for (const badSlot of ['host', 'HOST', 'host-ingest', 'host-coordinator', 'host-watchdog', 'host-evil']) {
      assert.throws(() =>
        server.issueWorkerToken({ workerId: 'w-bad', slotId: badSlot, wsId: 'ws-1' }),
      );
    }

    // Revoked token -> 401
    const issued = server.issueWorkerToken({ workerId: 'w-rev', slotId: 'slot-rev', wsId: 'ws-1' });
    assert.equal(server.revokeWorkerToken(issued.token), true);
    const revokedRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${issued.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(revokedRes.status, 401);
  });

  it('handles MCP JSON-RPC initialize, ping, tools/list, notifications (204), and anti-spoofing', async () => {
    let observedArgs: Record<string, unknown> | undefined;
    let observedBinding: Record<string, unknown> | undefined;
    const server = await startServer({
      toolHandlers: {
        emit_signal: (args, ctx) => {
          observedArgs = args;
          observedBinding = ctx.binding as unknown as Record<string, unknown>;
          return { accepted: true, slotId: args['slotId'], trust_tier: args['trust_tier'] };
        },
      },
    });
    const issued = server.issueWorkerToken({
      workerId: 'worker-alpha',
      slotId: 'slot-alpha',
      wsId: 'ws-alpha',
    });
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${issued.token}`,
    };

    // initialize
    const initRes = await fetch(server.getMcpUrl(), {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(initRes.status, 200);
    const initJson = (await initRes.json()) as { result: Record<string, unknown> };
    assert.equal(initJson.result['protocolVersion'], MCP_PROTOCOL_VERSION);
    assert.deepEqual(initJson.result['transport'], { http: true, sse: false });

    // notification -> 204
    const notifRes = await fetch(server.getMcpUrl(), {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(notifRes.status, 204);

    // tools/list includes collab_ack
    const listRes = await fetch(server.getMcpUrl(), {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    const listJson = (await listRes.json()) as { result: { tools: { name: string }[] } };
    assert.ok(listJson.result.tools.some((t) => t.name === 'collab_ack'));
    assert.ok(listJson.result.tools.some((t) => t.name === 'emit_signal'));

    // Spoofed slotId rejected on MCP tools/call
    const spoofSlot = await fetch(server.getMcpUrl(), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'emit_signal',
          arguments: { slotId: 'slot-beta', type: 'DISCOVERY' },
        },
      }),
    });
    const spoofSlotJson = (await spoofSlot.json()) as { error?: { data?: { code?: string } } };
    assert.equal(spoofSlotJson.error?.data?.code, 'FORBIDDEN_SLOT');

    // Spoofed wsId rejected on MCP poll_context
    const spoofWs = await fetch(server.getMcpUrl(), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'poll_context',
          arguments: { wsId: 'ws-other' },
        },
      }),
    });
    const spoofWsJson = (await spoofWs.json()) as { error?: { data?: { code?: string } } };
    assert.equal(spoofWsJson.error?.data?.code, 'FORBIDDEN_WORKSPACE');

    // Harness-only signal type rejected
    const harnessSpoof = await fetch(server.getMcpUrl(), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'emit_signal',
          arguments: { type: 'CONTRACT_UPDATE' },
        },
      }),
    });
    const harnessSpoofJson = (await harnessSpoof.json()) as { error?: { data?: { code?: string } } };
    assert.equal(harnessSpoofJson.error?.data?.code, 'UNTRUSTED_HARNESS_SPOOF');

    // Valid emit_signal without slotId gets authoritative server-side binding via ctx.binding + slotId
    const validEmit = await fetch(server.getMcpUrl(), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'emit_signal',
          arguments: { type: 'DISCOVERY', payload: { found: true } },
        },
      }),
    });
    assert.equal(validEmit.status, 200);
    assert.equal(observedArgs?.['slotId'], 'slot-alpha');
    assert.equal(observedArgs?.['wsId'], undefined);
    assert.equal(observedArgs?.['workerId'], undefined);
    assert.equal(observedBinding?.['wsId'], 'ws-alpha');
    assert.equal(observedBinding?.['workerId'], 'worker-alpha');
    assert.equal(observedArgs?.['trust_tier'], 'peer_untrusted');

    // R1-R7: read_map with additionalProperties:false receives clean args (no injected slotId/wsId) and rejects extras with -32602
    const badExtra = await fetch(server.getMcpUrl(), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'read_map',
          arguments: { unexpectedField: true },
        },
      }),
    });
    const badExtraJson = (await badExtra.json()) as { error?: { code?: number } };
    assert.equal(badExtraJson.error?.code, -32602);

    // R1-R7: invalid emit_signal.type rejected with -32602
    const badSigType = await fetch(server.getMcpUrl(), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'emit_signal',
          arguments: { type: 'TOTALLY_INVALID' },
        },
      }),
    });
    const badSigTypeJson = (await badSigType.json()) as { error?: { code?: number } };
    assert.equal(badSigTypeJson.error?.code, -32602);

    // R1-R15: JSON-RPC 2.0 validation (missing jsonrpc, empty batch, non-object batch element)
    const missingVer = await fetch(server.getMcpUrl(), {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 9, method: 'ping' }),
    });
    assert.equal(((await missingVer.json()) as { error?: { code?: number } }).error?.code, -32600);

    const emptyBatch = await fetch(server.getMcpUrl(), {
      method: 'POST',
      headers,
      body: JSON.stringify([]),
    });
    assert.equal(emptyBatch.status, 400);
    assert.equal(((await emptyBatch.json()) as { error?: { code?: number } }).error?.code, -32600);

    const badBatchElem = await fetch(server.getMcpUrl(), {
      method: 'POST',
      headers,
      body: JSON.stringify(['not-an-object', { jsonrpc: '2.0', id: 10, method: 'ping' }]),
    });
    const badBatchJson = (await badBatchElem.json()) as Array<{ error?: { code?: number }; result?: unknown }>;
    assert.equal(badBatchJson[0]?.error?.code, -32600);
    assert.deepEqual(badBatchJson[1]?.result, {});

    // Spoofed slotId on hook endpoint -> 403
    const hookSpoof = await fetch(`${server.getHookBaseUrl()}/pre-tool-use`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ toolName: 'read_file', slotId: 'slot-evil' }),
    });
    assert.equal(hookSpoof.status, 403);
  });

  it('rejects oversized request bodies with HTTP 413', async () => {
    const server = await startServer({ maxBodyBytes: 1024 });
    const issued = server.issueWorkerToken({
      workerId: 'w-big',
      slotId: 'slot-big',
      wsId: 'ws-big',
    });

    const oversized = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'ping',
      params: { pad: 'x'.repeat(2048) },
    });

    const res = await fetch(server.getMcpUrl(), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${issued.token}`,
      },
      body: oversized,
    });
    assert.equal(res.status, 413);
  });

  it('enforces policy hooks, breaking write locks, 2-step ack countdown, and collab_ack unlock', async () => {
    const respawnEvents: Array<{ slotId: string; reason: string; reminderSteps: number }> = [];
    const telemetry: GlassBoxEvent[] = [];
    const server = await startServer({
      policyProfile: createPolicy(),
      onGlassBoxEvent: (ev) => telemetry.push(ev),
      onRespawnRequired: (ev) => respawnEvents.push(ev),
    });

    const issued = server.issueWorkerToken({
      workerId: 'w-1',
      slotId: 'slot-1',
      wsId: 'ws-1',
      workspaceRoot: '/tmp/ws-1',
      maxAdditionalContextTokens: 100,
    });
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${issued.token}`,
    };

    // Normal policy checks before lock
    const allowRes = (await (
      await fetch(`${server.getHookBaseUrl()}/pre-tool-use`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ toolName: 'read_file', toolArgs: { path: 'src/a.ts' } }),
      })
    ).json()) as PreToolUseHookResponse;
    assert.equal(allowRes.decision, 'allow');
    assert.equal(allowRes.exitCode, 0);

    const denyRes = (await (
      await fetch(`${server.getHookBaseUrl()}/pre-tool-use`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ toolName: 'read_file', toolArgs: { path: '.env' } }),
      })
    ).json()) as PreToolUseHookResponse;
    assert.equal(denyRes.decision, 'deny');
    assert.equal(denyRes.exitCode, 2);

    const askRes = (await (
      await fetch(`${server.getHookBaseUrl()}/pre-tool-use`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ toolName: 'shell_exec' }),
      })
    ).json()) as PreToolUseHookResponse;
    assert.equal(askRes.decision, 'ask');
    assert.equal(askRes.exitCode, 0);

    // Enqueue breaking delta -> write lock active
    server.enqueueDeltas('slot-1', [createBreakingDelta()]);

    // R1-R1: uninjected lock cannot be acknowledged
    const uninjectedAck = server.acknowledgeLock('slot-1', 'w-1', { contractId: 'api-auth', version: 3 });
    assert.equal(uninjectedAck.ok, false);
    assert.ok(uninjectedAck.reason?.includes('uninjected'));

    // Read-only allowed while locked
    const roRes = (await (
      await fetch(`${server.getHookBaseUrl()}/pre-tool-use`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ toolName: 'read_file', toolArgs: { path: 'src/a.ts' } }),
      })
    ).json()) as PreToolUseHookResponse;
    assert.equal(roRes.decision, 'allow');

    // R1-R2: fail-closed write lock blocks camelCase / unlisted tools while locked
    const camelBlocked = (await (
      await fetch(`${server.getHookBaseUrl()}/pre-tool-use`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ toolName: 'writeFile' }),
      })
    ).json()) as PreToolUseHookResponse;
    assert.equal(camelBlocked.decision, 'deny');
    assert.equal(camelBlocked.exitCode, 2);
    assert.equal(camelBlocked.reminderStep, 1);
    assert.equal(camelBlocked.respawnRequired, false);
    assert.ok(camelBlocked.additionalContext?.includes('collab_ack'));

    // Step 2 blocked mutating call (unlisted custom tool name also fails closed)
    const step2 = (await (
      await fetch(`${server.getHookBaseUrl()}/pre-tool-use`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ toolName: 'MultiEdit' }),
      })
    ).json()) as PreToolUseHookResponse;
    assert.equal(step2.reminderStep, 2);
    assert.equal(step2.respawnRequired, false);

    // Step 3 exceeds max reminder steps -> respawn flagged
    const step3 = (await (
      await fetch(`${server.getHookBaseUrl()}/pre-tool-use`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ toolName: 'runCommand' }),
      })
    ).json()) as PreToolUseHookResponse;
    assert.equal(step3.respawnRequired, true);
    assert.equal(step3.respawnReason, 'ack_timeout');
    assert.equal(respawnEvents.length, 1);

    // R1-R1: fractional / non-positive versions rejected
    const fracAck = server.acknowledgeLock('slot-1', 'w-1', { contractId: 'api-auth', version: 2.5 });
    assert.equal(fracAck.ok, false);
    const zeroAck = server.acknowledgeLock('slot-1', 'w-1', { contractId: 'api-auth', version: 0 });
    assert.equal(zeroAck.ok, false);

    // Spoofed slotId on collab_ack rejected
    const spoofAck = (await (
      await fetch(server.getMcpUrl(), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: {
            name: 'collab_ack',
            arguments: { slotId: 'slot-other', contractId: 'api-auth', version: 3 },
          },
        }),
      })
    ).json()) as { error?: { data?: { code?: string } } };
    assert.equal(spoofAck.error?.data?.code, 'FORBIDDEN_SLOT');

    // Bogus future version rejected
    const futureAck = (await (
      await fetch(server.getMcpUrl(), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: {
            name: 'collab_ack',
            arguments: { contractId: 'api-auth', version: 99 },
          },
        }),
      })
    ).json()) as { result: { isError?: boolean } };
    assert.equal(futureAck.result.isError, true);

    // Valid collab_ack unlocks mutating tools
    const okAck = (await (
      await fetch(server.getMcpUrl(), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: {
            name: 'collab_ack',
            arguments: { contractId: 'api-auth', version: 3 },
          },
        }),
      })
    ).json()) as { result: { isError?: boolean } };
    assert.notEqual(okAck.result.isError, true);
    assert.equal(server.getWorkerLockState('slot-1').locked, false);

    // Mutating tool now allowed
    const afterAck = (await (
      await fetch(`${server.getHookBaseUrl()}/pre-tool-use`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ toolName: 'apply_patch' }),
      })
    ).json()) as PreToolUseHookResponse;
    assert.equal(afterAck.decision, 'allow');

    // R1-R6: PostToolBatch prioritizes breaking deltas and leaves overflow deltas queued (not marked injected)
    server.enqueueDeltas('slot-1', [
      createBreakingDelta({
        id: 'delta-add-big',
        breaking: false,
        requiresAck: false,
        contractId: undefined,
        version: undefined,
        summary: 'X'.repeat(1200),
      }),
      createBreakingDelta({
        id: 'delta-brk-small',
        breaking: true,
        requiresAck: true,
        contractId: 'c-small',
        version: 1,
        summary: 'Small breaking',
      }),
    ]);
    const batchRes = (await (
      await fetch(`${server.getHookBaseUrl()}/post-tool-batch`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      })
    ).json()) as PostToolBatchHookResponse;
    assert.equal(batchRes.truncated, true);
    assert.deepEqual(batchRes.injectedDeltaIds, ['delta-brk-small']);
    assert.deepEqual(batchRes.deferredDeltaIds, ['delta-add-big']);
    assert.ok(batchRes.additionalContext.includes('delta-brk-small'));
    assert.ok(batchRes.additionalContext.length <= 400);

    // PostToolUse and model-request telemetry
    const ptuRes = await fetch(`${server.getHookBaseUrl()}/post-tool-use`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ toolName: 'apply_patch', durationMs: 42 }),
    });
    assert.equal(ptuRes.status, 200);

    // R1-R15: invalid model-request phase -> 400
    const badPhaseRes = await fetch(`${server.getHookBaseUrl()}/model-request`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ phase: 'bogus', model: 'gpt-5' }),
    });
    assert.equal(badPhaseRes.status, 400);

    const mrRes = await fetch(`${server.getHookBaseUrl()}/model-request`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ phase: 'post', model: 'gpt-5', tokens: 320, costUsd: 0.01 }),
    });
    assert.equal(mrRes.status, 200);

    // R1-R15: re-issuing token for same slotId rotates prior token
    const rotated = server.issueWorkerToken({ workerId: 'w-1', slotId: 'slot-1', wsId: 'ws-1' });
    const oldTokRes = await fetch(server.getMcpUrl(), {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(oldTokRes.status, 401);
    const newTokRes = await fetch(server.getMcpUrl(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${rotated.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(newTokRes.status, 200);

    // R1-R11: Codex token binding defaults maxAdditionalContextTokens to 2,500
    const codexTok = server.issueWorkerToken({
      workerId: 'w-codex',
      slotId: 'slot-codex',
      wsId: 'ws-codex',
      adapterId: 'codex',
    });
    assert.equal(codexTok.binding.maxAdditionalContextTokens, 2_500);

    assert.ok(telemetry.some((e) => e.kind === 'contract_ack'));
    assert.ok(telemetry.some((e) => e.kind === 'tool_call_end'));
    assert.ok(telemetry.some((e) => e.kind === 'llm_response'));
  });

  it('supports listening over a Unix Domain Socket and cleans it up on close', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tobi-mcp-uds-'));
    tempDirs.push(dir);
    const isWin = process.platform === 'win32';
    const socketPath = isWin
      ? `\\\\.\\pipe\\tobi-mcp-${path.basename(dir)}-${process.pid}`
      : path.join(dir, 'mcp.sock');

    const server = await startServer({ socketPath });
    if (!isWin) {
      assert.equal(fs.existsSync(socketPath), true);
    }

    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ socketPath, path: '/health', method: 'GET' }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 200);

    await server.close();
    if (!isWin) {
      assert.equal(fs.existsSync(socketPath), false);
    }
  });

  it('R2-S3, R2-H1, R2-M5, R2-M6, R2-L3: blocks dual-key spoof, clamps context budget, keeps lock on handler throw, re-validates token post-body, handles oversized breaking delta, and recovers from failed listen', async () => {
    let failAckHandler = true;
    const respawnReasons: string[] = [];
    const server = await startServer({
      toolHandlers: {
        collab_ack: async () => {
          if (failAckHandler) {
            throw new Error('upstream collab write failed');
          }
        },
      },
      onRespawnRequired: (ev) => respawnReasons.push(ev.reason),
    });

    const codexTok = server.issueWorkerToken({
      workerId: 'w-c',
      slotId: 'slot-c',
      wsId: 'ws-c',
      adapterId: 'codex',
    });
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${codexTok.token}`,
    };

    // R2-S3: dual-key spoof rejected even when camelCase matches
    const dualSpoof = (await (
      await fetch(server.getMcpUrl(), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'emit_signal',
            arguments: { type: 'DISCOVERY', slotId: 'slot-c', slot_id: 'host-coordinator' },
          },
        }),
      })
    ).json()) as { error?: { data?: { code?: string } } };
    assert.equal(dualSpoof.error?.data?.code, 'FORBIDDEN_SLOT');

    // R2-M6: single breaking delta exceeding Codex 2,500-tok cap emits bounded ack directive & flags respawn
    // Also R2-S3: caller-supplied maxAdditionalContextTokens: 999999 is clamped to binding cap (2,500)
    server.enqueueDeltas('slot-c', [
      createBreakingDelta({
        id: 'd-huge',
        contractId: 'c-huge',
        version: 4,
        summary: 'Z'.repeat(12_000),
      }),
    ]);
    const batch = (await (
      await fetch(`${server.getHookBaseUrl()}/post-tool-batch`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ maxAdditionalContextTokens: 999_999 }),
      })
    ).json()) as PostToolBatchHookResponse;
    assert.deepEqual(batch.injectedDeltaIds, ['d-huge']);
    assert.equal(batch.respawnRequired, true);
    assert.equal(batch.respawnReason, 'delta_exceeds_15k');
    assert.ok(batch.additionalContext.includes('oversized="true"'));
    assert.ok(batch.additionalContext.includes('collab_ack'));
    assert.ok(batch.additionalContext.length < 1_000);
    assert.equal(respawnReasons.includes('delta_exceeds_15k'), true);

    // R2-H1: throwing collab_ack handler leaves lock ACTIVE and does NOT ack/drop lock
    const failedAck = (await (
      await fetch(server.getMcpUrl(), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'collab_ack',
            arguments: { contractId: 'c-huge', version: 4 },
          },
        }),
      })
    ).json()) as { result?: { isError?: boolean } };
    assert.equal(failedAck.result?.isError, true);
    assert.equal(server.getWorkerLockState('slot-c').locked, true);

    // Retry once handler succeeds -> unlocks cleanly
    failAckHandler = false;
    const okAck = (await (
      await fetch(server.getMcpUrl(), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'collab_ack',
            arguments: { contractId: 'c-huge', version: 4 },
          },
        }),
      })
    ).json()) as { result?: { isError?: boolean } };
    assert.notEqual(okAck.result?.isError, true);
    assert.equal(server.getWorkerLockState('slot-c').locked, false);

    // R2-M5: token rotated while async chunked body is in flight -> HTTP 401
    const base = new URL(server.getUrl());
    const rotatedStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          hostname: base.hostname,
          port: Number(base.port),
          path: '/hooks/pre-tool-use',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${codexTok.token}`,
            'transfer-encoding': 'chunked',
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.write('{"toolName":');
      setTimeout(() => {
        server.issueWorkerToken({ workerId: 'w-c', slotId: 'slot-c', wsId: 'ws-c' });
        req.end('"read_file"}');
      }, 20);
    });
    assert.equal(rotatedStatus, 401);

    // R2-L3: failed listen clears this.server so a subsequent start() on ephemeral port succeeds
    const busyPort = Number(base.port);
    const flaky = new SharedMcpHttpServer({ port: busyPort, host: '127.0.0.1' });
    await assert.rejects(() => flaky.start());
    const recovered = new SharedMcpHttpServer({ port: 0, host: '127.0.0.1' });
    servers.push(recovered);
    const url = await recovered.start();
    assert.ok(url.startsWith('http://127.0.0.1:'));
  });
});
