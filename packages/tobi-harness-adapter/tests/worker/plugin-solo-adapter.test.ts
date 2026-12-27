import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { isTobiAdapterError } from '../../src/types/index.js';
import {
  AgentPluginGate,
  computeCanonicalManifestSha256,
} from '../../src/worker/plugin-gate.js';
import {
  SoloBypassController,
  evaluateSoloPromotion,
  extractModuleSubtrees,
} from '../../src/worker/solo-promotion.js';
import { TobiHarnessAdapter } from '../../src/worker/tobi-harness-adapter.js';

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

test('agent.* plugin gate enforces namespace, SHA-256 pinning, target restriction, scan, and ASK approval', async () => {
  const gate = new AgentPluginGate({
    reservedNames: ['read_file', 'tobi_collab.read_map', 'github'],
    staticScan: (_manifest, code) => ({
      clean: !code.includes('child_process'),
      findings: code.includes('child_process')
        ? [{ severity: 'critical', rule: 'no-exec', message: 'Forbidden child_process' }]
        : [],
      scannedAt: '2026-12-27T00:00:00.000Z',
    }),
  });

  const code = 'export function format(x) { return String(x).trim(); }';
  const baseManifest = {
    name: 'agent.formatter',
    version: '1.0.0',
    entrypoint: 'index.js',
    codeSha256: sha256(code),
    executionTarget: 'zero-cap-wasm',
    requestedCapabilities: [],
    description: 'Safe text formatter',
  };
  const validManifest = {
    ...baseManifest,
    manifestSha256: computeCanonicalManifestSha256(baseManifest),
  };

  // Reject invalid namespaces
  for (const badName of [
    'formatter',
    'mcp.formatter',
    'agent.__proto__',
    'agent.constructor',
    'agent.prototype',
    'agent.../escape',
    'agent.read_file',
    'agent.github',
  ]) {
    await assert.rejects(
      () => gate.submit({ ...baseManifest, name: badName, manifestSha256: undefined }, code),
      (err) => isTobiAdapterError(err, 'PLUGIN_NAMESPACE_FORBIDDEN'),
      `Expected namespace rejection for ${badName}`,
    );
  }

  // R2-S9: default reserved names block core namespaces even without caller reservedNames
  for (const reserved of ['agent.fs', 'agent.exec', 'agent.tobi_collab', 'agent.tobifs', 'agent.run_code', 'agent.run_org_code']) {
    await assert.rejects(
      () => gate.submit({ ...baseManifest, name: reserved, manifestSha256: undefined }, code),
      (err) => isTobiAdapterError(err, 'PLUGIN_NAMESPACE_FORBIDDEN'),
      `Expected default reservation block for ${reserved}`,
    );
  }

  // Reject host-node execution target
  await assert.rejects(
    () =>
      gate.submit(
        { ...baseManifest, executionTarget: 'host-node', manifestSha256: undefined },
        code,
      ),
    (err) => isTobiAdapterError(err, 'SANDBOX_POLICY_DENIED'),
  );

  // Reject hash mismatch
  await assert.rejects(
    () =>
      gate.submit(
        { ...baseManifest, codeSha256: '0'.repeat(64), manifestSha256: undefined },
        code,
      ),
    (err) => isTobiAdapterError(err, 'PLUGIN_HASH_MISMATCH'),
  );

  // Static scan failure blocks approval & activation
  const badCode = 'import cp from "node:child_process"; export default cp;';
  const badRec = await gate.submit(
    {
      ...baseManifest,
      name: 'agent.bad_exec',
      codeSha256: sha256(badCode),
      manifestSha256: undefined,
    },
    badCode,
  );
  assert.equal(badRec.status, 'scan_failed');
  assert.throws(
    () => gate.resolveApproval('agent.bad_exec', 'APPROVED'),
    (err) => isTobiAdapterError(err, 'PLUGIN_APPROVAL_REQUIRED'),
  );

  // Valid plugin waits for ASK approval before activation
  const rec = await gate.submit(validManifest, code);
  assert.equal(rec.status, 'awaiting_approval');
  assert.equal(rec.executionTarget, 'zero-cap-wasm');
  assert.throws(
    () => gate.activate('agent.formatter', validManifest, code),
    (err) => isTobiAdapterError(err, 'PLUGIN_APPROVAL_REQUIRED'),
  );

  // Approval resolves to APPROVED -> activation succeeds
  gate.resolveApproval('agent.formatter', 'APPROVED');
  const activated = gate.activate('agent.formatter', validManifest, code);
  assert.equal(activated.status, 'approved');
  assert.ok(activated.activatedAtMs);

  // R1-M9: hardened entrypoint validation (null byte, Windows drive, empty/whitespace)
  for (const badEntry of ['', '   ', 'index.js\0.png', 'C:\\evil.js', 'C:/evil.js', '../escape.js', '/abs.js']) {
    await assert.rejects(
      () => gate.submit({ ...baseManifest, entrypoint: badEntry, manifestSha256: undefined }, code),
      (err) => isTobiAdapterError(err, 'SANDBOX_PATH_ESCAPE'),
      `Expected entrypoint rejection for ${JSON.stringify(badEntry)}`,
    );
  }

  // Post-approval tamper rejected via pinned SHA-256
  assert.throws(
    () => gate.activate('agent.formatter', validManifest, `${code}\n// tampered`),
    (err) => isTobiAdapterError(err, 'PLUGIN_HASH_MISMATCH'),
  );

  // R1-M9: revocation blocks direct revoked -> approved transition and preserves history
  gate.resolveApproval('agent.formatter', 'REVOKED');
  assert.throws(
    () => gate.resolveApproval('agent.formatter', 'APPROVED'),
    (err) => isTobiAdapterError(err, 'PLUGIN_APPROVAL_REQUIRED'),
  );
  const resubmitted = await gate.submit(validManifest, code);
  assert.equal(resubmitted.previouslyRevoked, true);
  assert.equal(resubmitted.revocationHistory.length, 1);
  assert.equal(resubmitted.status, 'awaiting_approval');

  // R2-H2: slow V1 scan must NOT overwrite newer V2 or drop mid-scan revocation
  let resolveV1!: () => void;
  let callIdx = 0;
  const raceGate = new AgentPluginGate({
    staticScan: async () => {
      callIdx += 1;
      if (callIdx === 1) {
        await new Promise<void>((r) => {
          resolveV1 = r;
        });
      }
      return { clean: true, findings: [], scannedAt: '2026-12-27T00:00:00.000Z' };
    },
  });
  const v1Code = 'export const v = 1;';
  const v2Code = 'export const v = 2;';
  const v1Manifest = {
    ...baseManifest,
    name: 'agent.racy',
    version: '1.0.0',
    codeSha256: sha256(v1Code),
    manifestSha256: undefined,
  };
  const v2Manifest = {
    ...baseManifest,
    name: 'agent.racy',
    version: '2.0.0',
    codeSha256: sha256(v2Code),
    manifestSha256: undefined,
  };
  const p1 = raceGate.submit(v1Manifest, v1Code);
  const v2Rec = await raceGate.submit(v2Manifest, v2Code);
  raceGate.resolveApproval('agent.racy', 'REVOKED');
  resolveV1();
  await assert.rejects(
    () => p1,
    (err) => isTobiAdapterError(err, 'PLUGIN_APPROVAL_REQUIRED'),
  );
  const afterRace = raceGate.get('agent.racy');
  assert.equal(afterRace?.pinnedDigest, v2Rec.pinnedDigest);
  assert.equal(afterRace?.status, 'revoked');
  assert.equal(afterRace?.previouslyRevoked, true);
  assert.equal(afterRace?.revocationHistory.length, 1);

  // R2-H2: mid-scan revocation is merged when same epoch finishes
  let resolveMid!: () => void;
  let firstMid = true;
  const midGate = new AgentPluginGate({
    staticScan: async () => {
      if (!firstMid) {
        await new Promise<void>((r) => {
          resolveMid = r;
        });
      }
      firstMid = false;
      return { clean: true, findings: [], scannedAt: '2026-12-27T00:00:00.000Z' };
    },
  });
  const midManifest = {
    ...baseManifest,
    name: 'agent.midscan',
    codeSha256: sha256(v1Code),
    manifestSha256: undefined,
  };
  await midGate.submit(midManifest, v1Code);
  const pMid = midGate.submit(midManifest, v1Code);
  midGate.resolveApproval('agent.midscan', 'REVOKED');
  resolveMid();
  const midRes = await pMid;
  assert.equal(midRes.previouslyRevoked, true);
  assert.equal(midRes.revocationHistory.length, 1);
});

test('solo bypass promotes to swarm on >=3 disjoint subtrees OR (>=50k tok AND >=2 parallel slices)', async () => {
  // R2-S13: leading `../` paths are skipped in extractModuleSubtrees
  const subtrees = extractModuleSubtrees([
    '../other/a.ts',
    '../../escape/b.ts',
    'packages/auth/src/a.ts',
    'packages/auth/../billing/src/b.ts',
    'packages/billing/src/c.ts',
    'src/ui/d.ts',
  ]);
  assert.deepEqual(subtrees, ['packages/auth', 'packages/billing', 'src/ui']);

  // Stays solo with 2 subtrees & <50k tok
  assert.equal(
    evaluateSoloPromotion({
      sessionId: 'solo-1',
      mode: 'solo',
      touchedPaths: ['packages/auth/a.ts'],
      plannedPaths: ['packages/billing/b.ts'],
      estimatedTokens: 20_000,
      parallelizableSlices: 2,
      userVerbatimPrompt: 'Refactor auth and billing',
    }).shouldPromote,
    false,
  );

  // Promotes on >=3 disjoint subtrees
  const controller = new SoloBypassController();
  const handoff = await controller.checkAndPromote(
    {
      sessionId: 'solo-1',
      touchedPaths: ['packages/auth/a.ts'],
      plannedPaths: ['packages/billing/b.ts', 'packages/notify/c.ts'],
      estimatedTokens: 12_000,
      parallelizableSlices: 1,
      userVerbatimPrompt: 'Refactor three modules',
    },
    async (sid) => ({
      workspaceId: `ws-${sid}`,
      rev: 'rev-42',
      dirtyPaths: ['packages/auth/a.ts'],
      snapshotRef: 'snap-42',
    }),
    () => '2026-12-27T01:00:00.000Z',
  );
  assert.ok(handoff);
  assert.equal(handoff.mode, 'swarm');
  assert.equal(handoff.trigger.reason, 'disjoint_subtrees');
  assert.equal(handoff.checkpoint.rev, 'rev-42');
  assert.equal(controller.currentMode, 'swarm');

  // Promotes on >=50k tok AND >=2 parallelizable slices
  const tokPromo = evaluateSoloPromotion({
    sessionId: 'solo-2',
    mode: 'solo',
    touchedPaths: ['src/core/a.ts'],
    plannedPaths: ['src/core/b.ts'],
    estimatedTokens: 50_000,
    parallelizableSlices: 2,
    userVerbatimPrompt: 'Large single-module rewrite',
  });
  assert.equal(tokPromo.shouldPromote, true);
  assert.equal(tokPromo.reason, 'context_parallel_slices');
});

test('TobiHarnessAdapter exposes native_seams capabilities, enforces real hook pipeline, passes injectedDeltaMessage, and uses real context metrics', async () => {
  // R1-H6: invalid caller-supplied hookPipeline fails start()
  const badAdapter = new TobiHarnessAdapter({
    hookPipeline: [
      { id: 'delta', kind: 'collab_delta', hook: () => undefined },
      { id: 'compact', kind: 'compaction', hook: () => undefined },
    ],
  });
  await assert.rejects(
    () =>
      badAdapter.start({
        workerId: 'wk-bad',
        workId: 'work-bad',
        workspacePath: '/ws/bad',
        disableInnerKernelSandbox: true,
        model: 'DeepSeek-V4.1-Flash',
        mcpEndpointUrl: 'http://127.0.0.1:4310/mcp',
        authDisclosure: { authMode: 'byok_api', optInConfigMount: false },
      }),
    (err) => isTobiAdapterError(err, 'HOOK_ORDER_VIOLATION'),
  );

  let seenDispatched = '';
  let seenDeltaContent = '';
  let seenIsMultiModule = false;
  const adapter = new TobiHarnessAdapter({
    scopedPaths: ['packages/auth/a.ts', 'packages/billing/b.ts'],
    maxTurns: 10,
    initialContextTokens: 52_000,
    turnExecutor: async (ctx) => {
      seenDispatched = ctx.dispatchedUserMessage;
      seenDeltaContent = ctx.injectedDeltaMessage?.content ?? '';
      seenIsMultiModule = ctx.isMultiModule;
      return {
        finalText: 'Completed work',
        changedPaths: ['src/index.ts'],
        inputTokens: 120,
        outputTokens: 45,
        costUsd: 0.01,
      };
    },
  });

  assert.equal(adapter.id, 'tobi-harness');
  assert.equal(adapter.capabilities.tier, 'native_seams');
  assert.equal(adapter.capabilities.authMode, 'byok_api');
  assert.equal(adapter.capabilities.supportsEndOfBatchDelta, true);
  assert.equal(adapter.capabilities.supportsPreToolUseLock, true);
  assert.equal(adapter.capabilities.supportsGracefulCancel, true);
  assert.equal(adapter.capabilities.supportsCompactRestart, true);
  assert.equal(adapter.capabilities.supportsInlineSandboxCompute, true);
  assert.equal(adapter.capabilities.supportsStepGlassboxEvents, true);
  assert.equal(adapter.capabilities.supportsPtc, true);

  await adapter.start({
    workerId: 'wk-1',
    workId: 'work-1',
    workspacePath: '/ws/work-1',
    disableInnerKernelSandbox: true,
    model: 'DeepSeek-V4.1-Flash',
    mcpEndpointUrl: 'http://127.0.0.1:4310/mcp',
    authDisclosure: { authMode: 'byok_api', optInConfigMount: false },
  });

  const health = await adapter.health();
  assert.equal(health.alive, true);

  const verbatim = 'Fix bug #42 without changing public API.';
  // R1-M10: non-breaking delta must be forwarded in ctx.injectedDeltaMessage
  await adapter.injectDeltas([
    {
      id: 'd-note',
      seq: 1,
      kind: 'DECISION_PINNED',
      breaking: false,
      trust: 'harness',
      summary: 'Keep API surface frozen',
      payload: {},
      estimatedTokens: 20,
      requiresAck: false,
      createdAt: '2026-12-27T01:00:00.000Z',
    },
  ]);

  // Wait: contextTokens=52k >= 50k and remainingTurns=10 >= 5 triggered COMPACT_RESTART!
  // Confirm that R1-H6 context-threshold check really fired (and verify history snapshot was non-empty on turn 2).
  assert.equal(adapter.compactRestart.isYielded, true);
  assert.equal(adapter.compactRestart.getTrigger(), 'context_threshold');

  // Now run a fresh adapter below 50k context to verify R1-M10 delta forwarding & R1-H6 isMultiModule
  const okAdapter = new TobiHarnessAdapter({
    scopedPaths: ['packages/auth/a.ts', 'packages/billing/b.ts'],
    maxTurns: 10,
    turnExecutor: async (ctx) => {
      seenDispatched = ctx.dispatchedUserMessage;
      seenDeltaContent = ctx.injectedDeltaMessage?.content ?? '';
      seenIsMultiModule = ctx.isMultiModule;
      return {
        finalText: 'Completed work',
        changedPaths: ['src/index.ts'],
        inputTokens: 120,
        outputTokens: 45,
        costUsd: 0.01,
      };
    },
  });
  await okAdapter.start({
    workerId: 'wk-2',
    workId: 'work-2',
    workspacePath: '/ws/work-2',
    disableInnerKernelSandbox: true,
    model: 'DeepSeek-V4.1-Flash',
    mcpEndpointUrl: 'http://127.0.0.1:4310/mcp',
    authDisclosure: { authMode: 'byok_api', optInConfigMount: false },
  });
  await okAdapter.injectDeltas([
    {
      id: 'd-note-2',
      seq: 2,
      kind: 'DECISION_PINNED',
      breaking: false,
      trust: 'harness',
      summary: 'Keep API surface frozen',
      payload: {},
      estimatedTokens: 20,
      requiresAck: false,
      createdAt: '2026-12-27T01:00:00.000Z',
    },
  ]);

  const result = await okAdapter.runTurn({
    turnId: 'turn-1',
    userVerbatimPrompt: verbatim,
    decompositionGoal: 'Locate and fix bug #42',
    acceptanceCriteria: ['Public API untouched'],
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.finalText, 'Completed work');
  assert.deepEqual(result.changedPaths, ['src/index.ts']);
  assert.equal(seenIsMultiModule, true);
  assert.ok(seenDispatched.includes(verbatim));
  assert.ok(seenDeltaContent.includes('Keep API surface frozen'));
  assert.ok(result.glassBoxEvents.some((e) => e.kind === 'turn_start'));
  assert.ok(result.glassBoxEvents.some((e) => e.kind === 'contract_delta'));
  assert.ok(result.glassBoxEvents.some((e) => e.kind === 'turn_end'));

  // Large breaking delta triggers respawn_required / compact-restart yield with real history length
  const injectStatus = await okAdapter.injectDeltas([
    {
      id: 'd-huge',
      seq: 99,
      kind: 'REVERSION_CASCADE',
      breaking: true,
      trust: 'harness',
      summary: 'Huge reversion cascade',
      payload: {},
      estimatedTokens: 20_000,
      requiresAck: true,
      createdAt: '2026-12-27T01:00:00.000Z',
    },
  ]);
  assert.equal(injectStatus, 'respawn_required');
  assert.equal(okAdapter.compactRestart.resumeFrom?.historyLength, 2);

  const yieldedTurn = await okAdapter.runTurn({
    turnId: 'turn-2',
    userVerbatimPrompt: verbatim,
    decompositionGoal: 'Resume',
    acceptanceCriteria: [],
  });
  assert.equal(yieldedTurn.status, 'compact_restart');

  await adapter.dispose();
  await okAdapter.dispose();
  assert.equal((await okAdapter.health()).alive, false);

  // R2-L5: concurrent turns each hold their own AbortController in the Set
  const concurrentAdapter = new TobiHarnessAdapter({
    turnExecutor: async () => {
      await new Promise((r) => setTimeout(r, 10));
      return {
        finalText: 'ok',
        changedPaths: [],
        inputTokens: 10,
        outputTokens: 5,
      };
    },
  });
  await concurrentAdapter.start({
    workerId: 'wk-c',
    workId: 'work-c',
    workspacePath: '/ws/c',
    disableInnerKernelSandbox: true,
    model: 'DeepSeek-V4.1-Flash',
    mcpEndpointUrl: 'http://127.0.0.1:4310/mcp',
    authDisclosure: { authMode: 'byok_api', optInConfigMount: false },
  });
  const [c1, c2] = await Promise.all([
    concurrentAdapter.runTurn({
      turnId: 'c-1',
      userVerbatimPrompt: 't1',
      decompositionGoal: 'g1',
      acceptanceCriteria: [],
    }),
    concurrentAdapter.runTurn({
      turnId: 'c-2',
      userVerbatimPrompt: 't2',
      decompositionGoal: 'g2',
      acceptanceCriteria: [],
    }),
  ]);
  assert.equal(c1.status, 'completed');
  assert.equal(c2.status, 'completed');
  await concurrentAdapter.dispose();
});
