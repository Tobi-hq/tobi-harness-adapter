import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  AckReceipt,
  CollabDelta,
  ExternalRespawnReason,
  GlassBoxEvent,
  PolicyProfile,
} from '../types/index.js';
import { TobiAdapterError } from '../types/index.js';
import {
  PolicyEnforcer,
  createAllowAllPolicyProfile,
  type PolicyEvaluationResult,
} from './policy-enforcer.js';

export const MCP_PROTOCOL_VERSION = '2024-11-05';
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_MAX_ACK_REMINDER_STEPS = 2;

const RESERVED_HOST_SLOTS = new Set([
  'host',
  'host-ingest',
  'host-coordinator',
  'host-watchdog',
]);

const HARNESS_ONLY_SIGNAL_TYPES = new Set([
  'CONTRACT_UPDATE',
  'ESCALATE_HUMAN',
  'REVERSION_CASCADE',
  'COMPACT_RESTART',
]);

const READ_ONLY_TOOL_NAMES = new Set([
  'read_file',
  'readfile',
  'read',
  'glob',
  'grep',
  'ls',
  'list_dir',
  'listdir',
  'search',
  'read_map',
  'query_decisions',
  'ready_work',
  'poll_context',
  'collab_ack',
  'verify_read_bundle',
  'tobifs_status',
  'tobifs_diff',
]);

export const CODEX_HOOK_DEFAULT_MAX_CONTEXT_TOKENS = 2_500;

export interface WorkerTokenBinding {
  readonly workerId: string;
  readonly slotId: string;
  readonly wsId: string;
  readonly sessionId: string;
  readonly workspaceRoot?: string;
  readonly maxAdditionalContextTokens?: number;
  readonly issuedAtMs: number;
}

export interface IssuedWorkerToken {
  readonly token: string;
  readonly binding: WorkerTokenBinding;
}

export interface IssueWorkerTokenInput {
  readonly workerId: string;
  readonly slotId: string;
  readonly wsId: string;
  readonly sessionId?: string;
  readonly workspaceRoot?: string;
  readonly adapterId?: string;
  readonly maxAdditionalContextTokens?: number;
  readonly replaceExisting?: boolean;
}

export interface PendingWriteLock {
  readonly deltaId: string;
  readonly kind: CollabDelta['kind'];
  readonly contractId?: string;
  readonly version?: number;
  readonly reversionId?: string;
  readonly summary: string;
  readonly estimatedTokens: number;
  readonly createdAtMs: number;
  injected: boolean;
  acked: boolean;
}

export interface WorkerLockSnapshot {
  readonly slotId: string;
  readonly locked: boolean;
  readonly pendingLocks: readonly PendingWriteLock[];
  readonly reminderSteps: number;
  readonly maxReminderSteps: number;
  readonly respawnRequired: boolean;
  readonly respawnReason?: ExternalRespawnReason;
}

export interface McpToolCallContext {
  readonly binding: WorkerTokenBinding;
  readonly rawArgs: Record<string, unknown>;
}

export interface McpToolHandlers {
  readonly read_map?: (args: Record<string, unknown>, ctx: McpToolCallContext) => Promise<unknown> | unknown;
  readonly query_decisions?: (args: Record<string, unknown>, ctx: McpToolCallContext) => Promise<unknown> | unknown;
  readonly ready_work?: (args: Record<string, unknown>, ctx: McpToolCallContext) => Promise<unknown> | unknown;
  readonly emit_signal?: (args: Record<string, unknown>, ctx: McpToolCallContext) => Promise<unknown> | unknown;
  readonly poll_context?: (args: Record<string, unknown>, ctx: McpToolCallContext) => Promise<unknown> | unknown;
  readonly collab_ack?: (receipt: AckReceipt, ctx: McpToolCallContext) => Promise<unknown> | unknown;
}

export interface McpHttpServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly socketPath?: string;
  readonly policyProfile?: PolicyProfile;
  readonly maxBodyBytes?: number;
  readonly maxAckReminderSteps?: number;
  readonly toolHandlers?: McpToolHandlers;
  readonly onGlassBoxEvent?: (event: GlassBoxEvent) => void;
  readonly onRespawnRequired?: (event: {
    readonly slotId: string;
    readonly workerId: string;
    readonly wsId: string;
    readonly reason: ExternalRespawnReason;
    readonly reminderSteps: number;
  }) => void;
}

export interface PreToolUseHookResponse {
  readonly decision: 'allow' | 'ask' | 'deny';
  readonly exitCode: 0 | 2;
  readonly permissionDecision: 'allow' | 'ask' | 'deny';
  readonly reason: string;
  readonly additionalContext?: string;
  readonly ackRequired?: boolean;
  readonly reminderStep?: number;
  readonly maxReminderSteps?: number;
  readonly respawnRequired?: boolean;
  readonly respawnReason?: ExternalRespawnReason;
  readonly policyEvent?: GlassBoxEvent;
}

export interface PostToolBatchHookResponse {
  readonly additionalContext: string;
  readonly injectedDeltaIds: readonly string[];
  readonly deferredDeltaIds: readonly string[];
  readonly ackRequired: boolean;
  readonly pendingLocks: readonly PendingWriteLock[];
  readonly respawnRequired: boolean;
  readonly respawnReason?: ExternalRespawnReason;
  readonly truncated: boolean;
}

interface InternalWorkerState {
  queuedDeltas: CollabDelta[];
  pendingLocks: PendingWriteLock[];
  reminderSteps: number;
  respawnRequired: boolean;
  respawnReason?: ExternalRespawnReason;
}

interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

export const MCP_TOOL_DEFINITIONS = [
  {
    name: 'read_map',
    description: 'Read the workspace collaboration map.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        pinId: { type: 'string' },
      },
    },
  },
  {
    name: 'query_decisions',
    description: 'Query recorded collaboration decisions.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { type: 'string', enum: ['active', 'superseded', 'reverted'] },
        scopePaths: { type: 'array', items: { type: 'string' } },
        tags: { type: 'array', items: { type: 'string' } },
        alwaysInject: { type: 'boolean' },
      },
    },
  },
  {
    name: 'ready_work',
    description: 'List ready work items scoped by path or tag.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        scopePath: { type: 'string' },
        tag: { type: 'string' },
      },
    },
  },
  {
    name: 'emit_signal',
    description: 'Emit an untrusted peer collaboration signal.',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      required: ['type'],
      properties: {
        slotId: { type: 'string' },
        slot_id: { type: 'string' },
        type: {
          type: 'string',
          enum: ['DISCOVERY', 'CONTRACT_PROPOSE', 'HANDOFF', 'BLOCKED'],
        },
        targetId: { type: 'string' },
        target_id: { type: 'string' },
        causedByRev: { type: 'string' },
        caused_by_rev: { type: 'string' },
        payload: { type: 'object' },
      },
    },
  },
  {
    name: 'poll_context',
    description: 'Assemble pending collaboration context for the bound workspace.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        wsId: { type: 'string' },
        ws_id: { type: 'string' },
        provider: {
          type: 'string',
          enum: ['anthropic', 'openai', 'gemini', 'deepseek', 'minimax'],
        },
        workId: { type: 'string' },
        turnCount: { type: 'number' },
        accumulatedTokens: { type: 'number' },
        estimatedTurnsRemaining: { type: 'number' },
        batchComplete: { type: 'boolean' },
        pendingToolCalls: { type: 'number' },
        commitCursor: { type: 'boolean' },
      },
    },
  },
  {
    name: 'collab_ack',
    description: 'Acknowledge a breaking contract update or reversion cascade.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        contractId: { type: 'string' },
        contract_id: { type: 'string' },
        version: { type: 'number' },
        reversionId: { type: 'string' },
        reversion_id: { type: 'string' },
        slotId: { type: 'string' },
        slot_id: { type: 'string' },
        wsId: { type: 'string' },
        ws_id: { type: 'string' },
      },
    },
  },
] as const;

export function isReservedHostSlot(slotId: string): boolean {
  const normalized = slotId.trim().toLowerCase();
  if (RESERVED_HOST_SLOTS.has(normalized)) return true;
  if (normalized.startsWith('host-')) return true;
  return false;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function hashToken(token: string): Buffer {
  return crypto.createHash('sha256').update(token, 'utf8').digest();
}

function isMutatingTool(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase();
  if (!normalized) return true;
  // Fail closed: any tool not explicitly in the read-only allowlist is treated as mutating while locked.
  return !READ_ONLY_TOOL_NAMES.has(normalized);
}

function selectDeltasWithinBudget(
  queued: CollabDelta[],
  maxTokens: number | undefined,
): {
  readonly selected: CollabDelta[];
  readonly deferred: CollabDelta[];
  readonly additionalContext: string;
  readonly truncated: boolean;
} {
  // Prioritize breaking / ack-required deltas ahead of additive deltas.
  const ordered = [...queued].sort((a, b) => {
    const aPri = a.breaking || a.kind === 'REVERSION_CASCADE' || a.requiresAck ? 0 : 1;
    const bPri = b.breaking || b.kind === 'REVERSION_CASCADE' || b.requiresAck ? 0 : 1;
    return aPri - bPri;
  });

  if (maxTokens === undefined) {
    return {
      selected: ordered,
      deferred: [],
      additionalContext: ordered.map(formatDeltaXml).join('\n'),
      truncated: false,
    };
  }

  const maxChars = Math.max(0, maxTokens * 4);
  const selected: CollabDelta[] = [];
  const deferred: CollabDelta[] = [];
  let usedChars = 0;

  for (const delta of ordered) {
    const formatted = formatDeltaXml(delta);
    const addedChars = selected.length === 0 ? formatted.length : formatted.length + 1;
    if (usedChars + addedChars <= maxChars) {
      selected.push(delta);
      usedChars += addedChars;
    } else {
      deferred.push(delta);
    }
  }

  return {
    selected,
    deferred,
    additionalContext: selected.map(formatDeltaXml).join('\n'),
    truncated: deferred.length > 0,
  };
}

function validateToolArgsAgainstSchema(
  toolName: string,
  rawArgs: Record<string, unknown>,
): string | null {
  const def = MCP_TOOL_DEFINITIONS.find((t) => t.name === toolName);
  if (!def) return `Unknown tool: ${toolName}`;
  const schema = def.inputSchema as {
    readonly type: string;
    readonly additionalProperties?: boolean;
    readonly required?: readonly string[];
    readonly properties?: Readonly<Record<string, { readonly type?: string; readonly enum?: readonly string[] }>>;
  };
  const props = schema.properties ?? {};

  if (schema.required) {
    for (const reqKey of schema.required) {
      if (rawArgs[reqKey] === undefined) {
        return `Missing required argument "${reqKey}" for tool "${toolName}"`;
      }
    }
  }

  if (schema.additionalProperties === false) {
    for (const key of Object.keys(rawArgs)) {
      if (!Object.prototype.hasOwnProperty.call(props, key)) {
        return `Unexpected argument "${key}" for tool "${toolName}"`;
      }
    }
  }

  for (const [key, value] of Object.entries(rawArgs)) {
    if (value === undefined) continue;
    const propSchema = props[key];
    if (!propSchema) continue;
    if (propSchema.type === 'string' && typeof value !== 'string') {
      return `Argument "${key}" must be a string`;
    }
    if (propSchema.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) {
      return `Argument "${key}" must be a finite number`;
    }
    if (propSchema.type === 'boolean' && typeof value !== 'boolean') {
      return `Argument "${key}" must be a boolean`;
    }
    if (propSchema.type === 'array' && !Array.isArray(value)) {
      return `Argument "${key}" must be an array`;
    }
    if (
      propSchema.type === 'object' &&
      (value === null || typeof value !== 'object' || Array.isArray(value))
    ) {
      return `Argument "${key}" must be an object`;
    }
    if (propSchema.enum && (typeof value !== 'string' || !propSchema.enum.includes(value))) {
      return `Argument "${key}" must be one of: ${propSchema.enum.join(', ')}`;
    }
  }

  return null;
}

function formatDeltaXml(delta: CollabDelta): string {
  if (delta.trust === 'untrusted' && delta.kind === 'PEER_DISCOVERY') {
    return `<peer_discovery trust="untrusted" id="${escapeXml(delta.id)}">${escapeXml(delta.summary)}</peer_discovery>`;
  }
  const contractAttr = delta.contractId ? ` contract_id="${escapeXml(delta.contractId)}"` : '';
  const versionAttr = delta.version !== undefined ? ` version="${delta.version}"` : '';
  const breakingAttr = delta.breaking ? ' breaking="true"' : '';
  const ackDirective = delta.requiresAck
    ? delta.contractId && delta.version !== undefined
      ? ` Action required: call collab_ack(contractId="${escapeXml(delta.contractId)}", version=${delta.version}).`
      : ` Action required: call collab_ack(reversionId="${escapeXml(delta.id)}").`
    : '';
  return `<collab_delta trust="harness" id="${escapeXml(delta.id)}" kind="${escapeXml(delta.kind)}"${contractAttr}${versionAttr}${breakingAttr}>${escapeXml(delta.summary)}${ackDirective}</collab_delta>`;
}

let telemetrySeq = 0;
function nextTelemetryId(prefix: string): string {
  telemetrySeq += 1;
  return `${prefix}-${Date.now()}-${telemetrySeq}`;
}

/**
 * Shared Host Streamable-HTTP MCP & Lifecycle Hook Server (Seam 3).
 * Runs one persistent localhost/UDS endpoint for all external workers with:
 * - Streamable-HTTP JSON-RPC 2.0 MCP (`sse: false`, protocol `2024-11-05`)
 * - `/hooks/pre-tool-use`, `/hooks/post-tool-batch`, `/hooks/post-tool-use`, `/hooks/model-request`
 * - Cryptographic per-worker CSPRNG bearer token binding (`timingSafeEqual`)
 * - Strict anti-spoofing enforcement for `slotId`/`wsId`/`workerId`
 * - Request body size limit (default 1 MiB -> HTTP 413)
 * - Per-worker breaking-contract write locks & 2-step `collab_ack` countdown
 */
export class SharedMcpHttpServer {
  private readonly host: string;
  private readonly port: number;
  private readonly socketPath?: string;
  private readonly maxBodyBytes: number;
  private readonly maxAckReminderSteps: number;
  private readonly policyEnforcer: PolicyEnforcer;
  private readonly toolHandlers: McpToolHandlers;
  private readonly onGlassBoxEvent?: (event: GlassBoxEvent) => void;
  private readonly onRespawnRequired?: McpHttpServerOptions['onRespawnRequired'];

  private readonly tokenRegistry = new Map<string, { digest: Buffer; binding: WorkerTokenBinding }>();
  private readonly workerStates = new Map<string, InternalWorkerState>();
  private readonly glassBoxEvents: GlassBoxEvent[] = [];

  private server?: http.Server;
  private listeningUrl?: string;

  constructor(options: McpHttpServerOptions = {}) {
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port ?? 0;
    this.socketPath = options.socketPath;
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.maxAckReminderSteps = options.maxAckReminderSteps ?? DEFAULT_MAX_ACK_REMINDER_STEPS;
    this.toolHandlers = options.toolHandlers ?? {};
    this.onGlassBoxEvent = options.onGlassBoxEvent;
    this.onRespawnRequired = options.onRespawnRequired;
    this.policyEnforcer = new PolicyEnforcer(
      options.policyProfile ?? createAllowAllPolicyProfile(),
      { onEvent: (ev) => this.emitEvent(ev) },
    );
  }

  getPolicyEnforcer(): PolicyEnforcer {
    return this.policyEnforcer;
  }

  getUrl(): string {
    if (!this.listeningUrl) {
      throw new TobiAdapterError('INTERNAL_ERROR', 'SharedMcpHttpServer is not listening');
    }
    return this.listeningUrl;
  }

  getMcpUrl(): string {
    return `${this.getUrl()}/mcp`;
  }

  getHookBaseUrl(): string {
    return `${this.getUrl()}/hooks`;
  }

  async start(): Promise<string> {
    if (this.server) {
      return this.getUrl();
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    server.headersTimeout = 15_000;
    server.requestTimeout = 30_000;
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        this.server = undefined;
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);

      if (this.socketPath) {
        try {
          if (fs.existsSync(this.socketPath)) {
            fs.unlinkSync(this.socketPath);
          }
        } catch {
          // ignore cleanup failure before bind
        }
        server.listen(this.socketPath);
      } else {
        server.listen(this.port, this.host);
      }
    });

    if (this.socketPath) {
      this.listeningUrl = `http+unix://${encodeURIComponent(this.socketPath)}`;
    } else {
      const addr = server.address() as AddressInfo;
      this.listeningUrl = `http://${this.host}:${addr.port}`;
    }

    return this.listeningUrl;
  }

  async close(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = undefined;
    this.listeningUrl = undefined;

    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }

    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });

    if (this.socketPath) {
      try {
        if (fs.existsSync(this.socketPath)) {
          fs.unlinkSync(this.socketPath);
        }
      } catch {
        // ignore
      }
    }
  }

  issueWorkerToken(input: IssueWorkerTokenInput): IssuedWorkerToken {
    if (!input.workerId.trim()) {
      throw new TobiAdapterError('INTERNAL_ERROR', 'workerId must be non-empty');
    }
    if (!input.slotId.trim() || isReservedHostSlot(input.slotId)) {
      throw new TobiAdapterError(
        'SANDBOX_POLICY_DENIED',
        `Reserved or invalid host slot rejected: "${input.slotId}"`,
        { details: { code: 'FORBIDDEN_SLOT', slotId: input.slotId } },
      );
    }
    if (!input.wsId.trim()) {
      throw new TobiAdapterError('INTERNAL_ERROR', 'wsId must be non-empty');
    }

    if (input.replaceExisting !== false) {
      for (const [existingKey, entry] of this.tokenRegistry.entries()) {
        if (entry.binding.slotId === input.slotId) {
          this.tokenRegistry.delete(existingKey);
        }
      }
    }

    const token = crypto.randomBytes(32).toString('base64url');
    const digest = hashToken(token);
    const key = digest.toString('hex');
    const defaultMaxCtx =
      input.adapterId === 'codex' ? CODEX_HOOK_DEFAULT_MAX_CONTEXT_TOKENS : undefined;
    const binding: WorkerTokenBinding = {
      workerId: input.workerId,
      slotId: input.slotId,
      wsId: input.wsId,
      sessionId: input.sessionId ?? input.workerId,
      workspaceRoot: input.workspaceRoot,
      maxAdditionalContextTokens: input.maxAdditionalContextTokens ?? defaultMaxCtx,
      issuedAtMs: Date.now(),
    };

    this.tokenRegistry.set(key, { digest, binding });
    this.ensureWorkerState(binding.slotId);
    return { token, binding };
  }

  revokeWorkerToken(tokenOrWorkerId: string): boolean {
    const digestKey = hashToken(tokenOrWorkerId).toString('hex');
    if (this.tokenRegistry.delete(digestKey)) {
      return true;
    }
    let removed = false;
    for (const [key, entry] of this.tokenRegistry.entries()) {
      if (entry.binding.workerId === tokenOrWorkerId) {
        this.tokenRegistry.delete(key);
        removed = true;
      }
    }
    return removed;
  }

  enqueueDeltas(slotId: string, deltas: readonly CollabDelta[]): void {
    const state = this.ensureWorkerState(slotId);
    for (const delta of deltas) {
      state.queuedDeltas.push(delta);
      const isBreaking =
        delta.breaking || delta.kind === 'REVERSION_CASCADE' || delta.requiresAck;
      if (isBreaking) {
        state.pendingLocks.push({
          deltaId: delta.id,
          kind: delta.kind,
          contractId: delta.contractId,
          version: delta.version,
          reversionId: delta.kind === 'REVERSION_CASCADE' ? delta.id : undefined,
          summary: delta.summary,
          estimatedTokens: delta.estimatedTokens,
          createdAtMs: Date.now(),
          injected: false,
          acked: false,
        });
      }
    }
  }

  private validateAckLock(
    slotId: string,
    workerId: string,
    input: { contractId?: string; version?: number; reversionId?: string },
  ):
    | { ok: false; reason: string }
    | { ok: true; state: InternalWorkerState; matchedLocks: PendingWriteLock[]; receipt: AckReceipt; isReversion: boolean } {
    const state = this.workerStates.get(slotId);
    if (!state) {
      return { ok: false, reason: 'No active lock state for slot' };
    }

    if (input.reversionId) {
      const target = state.pendingLocks.find(
        (lock) =>
          !lock.acked &&
          (lock.reversionId === input.reversionId || lock.deltaId === input.reversionId),
      );
      if (!target) {
        return { ok: false, reason: `Unknown or uninjected reversionId: ${input.reversionId}` };
      }
      if (!target.injected) {
        return { ok: false, reason: `Cannot acknowledge uninjected reversionId: ${input.reversionId}` };
      }
      return {
        ok: true,
        state,
        matchedLocks: [target],
        isReversion: true,
        receipt: {
          contractId: target.reversionId ?? target.deltaId,
          version: target.version ?? 1,
          workerId,
          acknowledgedAt: new Date().toISOString(),
        },
      };
    }

    if (!input.contractId || input.version === undefined) {
      return { ok: false, reason: 'collab_ack requires contractId+version or reversionId' };
    }
    if (!Number.isInteger(input.version) || input.version < 1) {
      return { ok: false, reason: `Invalid contract version: ${String(input.version)} (must be integer >= 1)` };
    }

    const matching = state.pendingLocks.filter(
      (lock) => !lock.acked && lock.injected && lock.contractId === input.contractId,
    );
    if (matching.length === 0) {
      return { ok: false, reason: `Unknown, uninjected, or already acknowledged contractId: ${input.contractId}` };
    }

    // Reject acknowledging a future version higher than any pending injected version.
    const maxPendingVersion = Math.max(
      ...matching.map((lock) => lock.version ?? 0),
    );
    if (input.version > maxPendingVersion) {
      return {
        ok: false,
        reason: `Cannot acknowledge version ${input.version} above pending version ${maxPendingVersion}`,
      };
    }

    const covered = matching.filter((lock) => (lock.version ?? 0) <= input.version!);
    if (covered.length === 0) {
      return { ok: false, reason: `No pending lock covered by version ${input.version}` };
    }

    return {
      ok: true,
      state,
      matchedLocks: covered,
      isReversion: false,
      receipt: {
        contractId: input.contractId,
        version: input.version,
        workerId,
        acknowledgedAt: new Date().toISOString(),
      },
    };
  }

  private commitAckLock(
    slotId: string,
    workerId: string,
    plan: { state: InternalWorkerState; matchedLocks: PendingWriteLock[]; receipt: AckReceipt; isReversion: boolean },
  ): void {
    const ackedIds = new Set<string>();
    for (const lock of plan.matchedLocks) {
      lock.acked = true;
      ackedIds.add(lock.deltaId);
    }
    plan.state.queuedDeltas = plan.state.queuedDeltas.filter((d) => !ackedIds.has(d.id));
    this.resetReminderIfUnlocked(plan.state);
    this.emitEvent({
      id: nextTelemetryId('ack'),
      kind: 'contract_ack',
      sessionId: workerId,
      workerId,
      summary: plan.isReversion
        ? `Acknowledged reversion ${plan.receipt.contractId}`
        : `Acknowledged ${plan.receipt.contractId}@v${plan.receipt.version}`,
      metadata: {
        slotId,
        contractId: plan.receipt.contractId,
        version: plan.receipt.version,
      },
      timestampMs: Date.now(),
    });
  }

  acknowledgeLock(
    slotId: string,
    workerId: string,
    input: { contractId?: string; version?: number; reversionId?: string },
  ): { ok: boolean; reason?: string; receipt?: AckReceipt } {
    const plan = this.validateAckLock(slotId, workerId, input);
    if (!plan.ok) {
      return { ok: false, reason: plan.reason };
    }
    this.commitAckLock(slotId, workerId, plan);
    return { ok: true, receipt: plan.receipt };
  }

  getWorkerLockState(slotId: string): WorkerLockSnapshot {
    const state = this.workerStates.get(slotId);
    const pending = state ? state.pendingLocks.filter((l) => !l.acked) : [];
    return {
      slotId,
      locked: pending.length > 0,
      pendingLocks: pending.map((l) => ({ ...l })),
      reminderSteps: state?.reminderSteps ?? 0,
      maxReminderSteps: this.maxAckReminderSteps,
      respawnRequired: state?.respawnRequired ?? false,
      respawnReason: state?.respawnReason,
    };
  }

  clearWorkerState(slotId: string): void {
    this.workerStates.delete(slotId);
  }

  getGlassBoxEvents(filter?: { workerId?: string; kind?: GlassBoxEvent['kind'] }): readonly GlassBoxEvent[] {
    return this.glassBoxEvents.filter((ev) => {
      if (filter?.workerId && ev.workerId !== filter.workerId) return false;
      if (filter?.kind && ev.kind !== filter.kind) return false;
      return true;
    });
  }

  private ensureWorkerState(slotId: string): InternalWorkerState {
    let state = this.workerStates.get(slotId);
    if (!state) {
      state = {
        queuedDeltas: [],
        pendingLocks: [],
        reminderSteps: 0,
        respawnRequired: false,
      };
      this.workerStates.set(slotId, state);
    }
    return state;
  }

  private resetReminderIfUnlocked(state: InternalWorkerState): void {
    const stillLocked = state.pendingLocks.some((l) => !l.acked);
    if (!stillLocked) {
      state.reminderSteps = 0;
      state.respawnRequired = false;
      state.respawnReason = undefined;
    }
  }

  private emitEvent(event: GlassBoxEvent): void {
    this.glassBoxEvents.push(event);
    this.onGlassBoxEvent?.(event);
  }

  private isTokenStillValid(tokenKey: string): boolean {
    return this.tokenRegistry.has(tokenKey);
  }

  private authenticateWithKey(req: http.IncomingMessage): { key: string; binding: WorkerTokenBinding } | null {
    const authHeader = req.headers.authorization;
    if (!authHeader || typeof authHeader !== 'string') {
      return null;
    }
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (!match) {
      return null;
    }
    const candidateDigest = hashToken(match[1]!);

    let matched: { key: string; binding: WorkerTokenBinding } | null = null;
    for (const [key, entry] of this.tokenRegistry.entries()) {
      if (
        entry.digest.length === candidateDigest.length &&
        crypto.timingSafeEqual(entry.digest, candidateDigest)
      ) {
        matched = { key, binding: entry.binding };
      }
    }
    return matched;
  }

  private authenticate(req: http.IncomingMessage): WorkerTokenBinding | null {
    return this.authenticateWithKey(req)?.binding ?? null;
  }

  private async readBody(
    req: http.IncomingMessage,
  ): Promise<{ ok: true; text: string } | { ok: false; status: number; message: string; destroyAfterSend?: boolean }> {
    const clHeader = req.headers['content-length'];
    if (clHeader !== undefined) {
      const declared = Number(Array.isArray(clHeader) ? clHeader[0] : clHeader);
      if (Number.isFinite(declared) && declared > this.maxBodyBytes) {
        return {
          ok: false,
          status: 413,
          message: `Request body exceeds limit of ${this.maxBodyBytes} bytes`,
          destroyAfterSend: true,
        };
      }
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;

    return new Promise((resolve) => {
      let settled = false;
      const done = (
        result:
          | { ok: true; text: string }
          | { ok: false; status: number; message: string; destroyAfterSend?: boolean },
      ) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      req.on('data', (chunk: Buffer | string) => {
        if (settled) return;
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
        totalBytes += buf.length;
        if (totalBytes > this.maxBodyBytes) {
          done({
            ok: false,
            status: 413,
            message: `Request body exceeds limit of ${this.maxBodyBytes} bytes`,
            destroyAfterSend: true,
          });
          return;
        }
        chunks.push(buf);
      });

      req.on('end', () => {
        done({ ok: true, text: Buffer.concat(chunks).toString('utf8') });
      });

      req.on('error', (err) => {
        done({ ok: false, status: 400, message: err.message });
      });
    });
  }

  private sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body, 'utf8'),
    });
    res.end(body);
  }

  private sendNoContent(res: http.ServerResponse): void {
    res.writeHead(204);
    res.end();
  }

  private checkIdentitySpoof(
    payload: Record<string, unknown>,
    binding: WorkerTokenBinding,
  ): { ok: true } | { ok: false; code: 'FORBIDDEN_SLOT' | 'FORBIDDEN_WORKSPACE' | 'FORBIDDEN_WORKER'; message: string } {
    // Check EVERY present identity alias — never short-circuit with `??` so dual-key spoofs cannot slip through.
    for (const key of ['slotId', 'slot_id'] as const) {
      if (Object.prototype.hasOwnProperty.call(payload, key) && payload[key] !== undefined) {
        if (typeof payload[key] !== 'string' || payload[key] !== binding.slotId) {
          return {
            ok: false,
            code: 'FORBIDDEN_SLOT',
            message: `Spoofed ${key} rejected; token is bound to "${binding.slotId}"`,
          };
        }
      }
    }

    for (const key of ['wsId', 'ws_id'] as const) {
      if (Object.prototype.hasOwnProperty.call(payload, key) && payload[key] !== undefined) {
        if (typeof payload[key] !== 'string' || payload[key] !== binding.wsId) {
          return {
            ok: false,
            code: 'FORBIDDEN_WORKSPACE',
            message: `Spoofed ${key} rejected; token is bound to "${binding.wsId}"`,
          };
        }
      }
    }

    for (const key of ['workerId', 'worker_id'] as const) {
      if (Object.prototype.hasOwnProperty.call(payload, key) && payload[key] !== undefined) {
        if (typeof payload[key] !== 'string' || payload[key] !== binding.workerId) {
          return {
            ok: false,
            code: 'FORBIDDEN_WORKER',
            message: `Spoofed ${key} rejected; token is bound to "${binding.workerId}"`,
          };
        }
      }
    }

    return { ok: true };
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let pathname: string;
    try {
      const urlObj = new URL(req.url ?? '/', 'http://localhost');
      pathname = urlObj.pathname;
    } catch {
      this.sendJson(res, 400, { error: 'Malformed request URL' });
      return;
    }
    const method = (req.method ?? 'GET').toUpperCase();

    if (pathname === '/health' && method === 'GET') {
      this.sendJson(res, 200, {
        ok: true,
        protocolVersion: MCP_PROTOCOL_VERSION,
        sse: false,
      });
      return;
    }

    // OpenCode ACP / Streamable-HTTP mode disables SSE GET streams.
    if (pathname === '/mcp' && method === 'GET') {
      res.writeHead(405, {
        'content-type': 'application/json; charset=utf-8',
        allow: 'POST',
      });
      res.end(JSON.stringify({ error: 'SSE is disabled; use POST /mcp' }));
      return;
    }

    if (method !== 'POST') {
      this.sendJson(res, 405, { error: `Method ${method} not allowed` });
      return;
    }

    const auth = this.authenticateWithKey(req);
    if (!auth) {
      this.sendJson(res, 401, { error: 'Unauthorized: missing or invalid bearer token' });
      return;
    }
    const { key: tokenKey, binding } = auth;

    const bodyResult = await this.readBody(req);
    if (!bodyResult.ok) {
      const payload = JSON.stringify({ error: bodyResult.message });
      res.writeHead(bodyResult.status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(payload, 'utf8'),
        ...(bodyResult.destroyAfterSend ? { connection: 'close' } : {}),
      });
      res.end(payload, () => {
        if (bodyResult.destroyAfterSend) {
          req.destroy();
        }
      });
      return;
    }

    // R2-M5: Re-verify token validity after reading async body in case it was rotated/revoked mid-stream.
    if (!this.isTokenStillValid(tokenKey)) {
      this.sendJson(res, 401, { error: 'Unauthorized: bearer token revoked or rotated during request' });
      return;
    }

    let parsed: unknown;
    try {
      parsed = bodyResult.text.trim() === '' ? {} : JSON.parse(bodyResult.text);
    } catch {
      if (pathname === '/mcp') {
        this.sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        });
      } else {
        this.sendJson(res, 400, { error: 'Invalid JSON body' });
      }
      return;
    }

    try {
      if (pathname === '/mcp') {
        await this.handleMcp(parsed, binding, res);
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.sendJson(res, 400, { error: 'Expected JSON object body' });
        return;
      }
      const payload = parsed as Record<string, unknown>;

      // Enforce anti-spoofing on every hook endpoint.
      const spoofCheck = this.checkIdentitySpoof(payload, binding);
      if (!spoofCheck.ok) {
        this.sendJson(res, 403, { error: spoofCheck.message, code: spoofCheck.code });
        return;
      }

      switch (pathname) {
        case '/hooks/pre-tool-use':
          this.handlePreToolUse(payload, binding, res);
          return;
        case '/hooks/post-tool-batch':
          this.handlePostToolBatch(payload, binding, res);
          return;
        case '/hooks/post-tool-use':
          this.handlePostToolUse(payload, binding, res);
          return;
        case '/hooks/model-request':
          this.handleModelRequest(payload, binding, res);
          return;
        default:
          this.sendJson(res, 404, { error: `Unknown endpoint: ${pathname}` });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.sendJson(res, 500, { error: message });
    }
  }

  private async handleMcp(
    parsed: unknown,
    binding: WorkerTokenBinding,
    res: http.ServerResponse,
  ): Promise<void> {
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        this.sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request: empty batch' },
        });
        return;
      }
      const responses: JsonRpcResponse[] = [];
      for (const item of parsed) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          responses.push({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Invalid Request' },
          });
          continue;
        }
        const resp = await this.dispatchJsonRpc(item as JsonRpcRequest, binding);
        if (resp !== null) responses.push(resp);
      }
      if (responses.length === 0) {
        this.sendNoContent(res);
        return;
      }
      this.sendJson(res, 200, responses);
      return;
    }

    if (!parsed || typeof parsed !== 'object') {
      this.sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      });
      return;
    }

    const resp = await this.dispatchJsonRpc(parsed as JsonRpcRequest, binding);
    if (resp === null) {
      this.sendNoContent(res);
      return;
    }
    this.sendJson(res, 200, resp);
  }

  private async dispatchJsonRpc(
    req: JsonRpcRequest,
    binding: WorkerTokenBinding,
  ): Promise<JsonRpcResponse | null> {
    const id = req.id === undefined ? null : req.id;
    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid Request: jsonrpc must be "2.0" and method must be a string' },
      };
    }

    const isNotification =
      req.id === undefined ||
      req.method === 'notifications/initialized' ||
      req.method === 'initialized';

    if (isNotification && req.method !== 'initialize' && req.method !== 'ping' && req.method !== 'tools/list' && req.method !== 'tools/call') {
      return null;
    }
    if (req.id === undefined) {
      return null;
    }

    const method = req.method;

    switch (method) {
      case 'initialize':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: 'tobi-collab',
              version: '2.0.0',
            },
            transport: {
              http: true,
              sse: false,
            },
          },
        };

      case 'ping':
        return {
          jsonrpc: '2.0',
          id,
          result: {},
        };

      case 'tools/list':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: MCP_TOOL_DEFINITIONS,
          },
        };

      case 'tools/call':
        return this.dispatchToolCall(id, req.params ?? {}, binding);

      default:
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32601,
            message: `Method not found: ${String(method)}`,
          },
        };
    }
  }

  private async dispatchToolCall(
    id: string | number | null,
    params: Record<string, unknown>,
    binding: WorkerTokenBinding,
  ): Promise<JsonRpcResponse> {
    const toolName = typeof params['name'] === 'string' ? params['name'] : '';
    const rawArgs =
      params['arguments'] && typeof params['arguments'] === 'object' && !Array.isArray(params['arguments'])
        ? (params['arguments'] as Record<string, unknown>)
        : {};

    if (!toolName) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'Missing tool name' },
      };
    }

    // Strict cryptographic binding: reject spoofed slotId/wsId/workerId on ANY MCP tool call.
    const spoofCheck = this.checkIdentitySpoof(rawArgs, binding);
    if (!spoofCheck.ok) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32001,
          message: spoofCheck.message,
          data: { code: spoofCheck.code },
        },
      };
    }

    // Check harness-only signal spoof BEFORE generic enum validation so UNTRUSTED_HARNESS_SPOOF is preserved.
    if (toolName === 'emit_signal') {
      const sigType = String(rawArgs['type'] ?? '').toUpperCase();
      if (HARNESS_ONLY_SIGNAL_TYPES.has(sigType)) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32003,
            message: `Harness-only signal type rejected from worker: ${sigType}`,
            data: { code: 'UNTRUSTED_HARNESS_SPOOF', type: sigType },
          },
        };
      }
    }

    // Validate rawArgs against MCP_TOOL_DEFINITIONS schema (required, enum, additionalProperties: false).
    const toolDef = MCP_TOOL_DEFINITIONS.find((t) => t.name === toolName);
    if (toolDef) {
      const schemaError = validateToolArgsAgainstSchema(toolName, rawArgs);
      if (schemaError) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: schemaError },
        };
      }
    }

    // Pass authoritative identity via ctx.binding and only include declared identity keys in boundArgs.
    const declaredProps = (toolDef?.inputSchema.properties ?? {}) as Record<string, unknown>;
    const boundArgs: Record<string, unknown> = { ...rawArgs };
    if (Object.prototype.hasOwnProperty.call(declaredProps, 'slotId')) {
      boundArgs['slotId'] = binding.slotId;
    }
    if (Object.prototype.hasOwnProperty.call(declaredProps, 'wsId')) {
      boundArgs['wsId'] = binding.wsId;
    }
    if (Object.prototype.hasOwnProperty.call(declaredProps, 'workerId')) {
      boundArgs['workerId'] = binding.workerId;
    }
    const ctx: McpToolCallContext = { binding, rawArgs };

    try {
      let data: unknown;
      switch (toolName) {
        case 'read_map':
          data = this.toolHandlers.read_map
            ? await this.toolHandlers.read_map(boundArgs, ctx)
            : { map: {}, etag: 'empty', rev: '0' };
          break;

        case 'query_decisions':
          data = this.toolHandlers.query_decisions
            ? await this.toolHandlers.query_decisions(boundArgs, ctx)
            : { decisions: [] };
          break;

        case 'ready_work':
          data = this.toolHandlers.ready_work
            ? await this.toolHandlers.ready_work(boundArgs, ctx)
            : { work: [] };
          break;

        case 'emit_signal': {
          const sigType = String(rawArgs['type'] ?? '').toUpperCase();
          if (HARNESS_ONLY_SIGNAL_TYPES.has(sigType)) {
            return {
              jsonrpc: '2.0',
              id,
              error: {
                code: -32003,
                message: `Harness-only signal type rejected from worker: ${sigType}`,
                data: { code: 'UNTRUSTED_HARNESS_SPOOF', type: sigType },
              },
            };
          }
          const signalArgs = {
            ...boundArgs,
            trust_tier: 'peer_untrusted',
          };
          data = this.toolHandlers.emit_signal
            ? await this.toolHandlers.emit_signal(signalArgs, ctx)
            : { ok: true, slotId: binding.slotId, trust_tier: 'peer_untrusted', type: sigType };
          break;
        }

        case 'poll_context': {
          const state = this.ensureWorkerState(binding.slotId);
          data = this.toolHandlers.poll_context
            ? await this.toolHandlers.poll_context(boundArgs, ctx)
            : {
                wsId: binding.wsId,
                slotId: binding.slotId,
                deltas: state.queuedDeltas,
                pendingLocks: state.pendingLocks.filter((l) => !l.acked),
              };
          break;
        }

        case 'collab_ack': {
          const contractId =
            typeof (rawArgs['contractId'] ?? rawArgs['contract_id']) === 'string'
              ? String(rawArgs['contractId'] ?? rawArgs['contract_id'])
              : undefined;
          const version =
            typeof rawArgs['version'] === 'number' ? rawArgs['version'] : undefined;
          const reversionId =
            typeof (rawArgs['reversionId'] ?? rawArgs['reversion_id']) === 'string'
              ? String(rawArgs['reversionId'] ?? rawArgs['reversion_id'])
              : undefined;

          // R2-H1: Validate lock BEFORE awaiting external handler; commit ack/dequeue ONLY after handler succeeds.
          const ackPlan = this.validateAckLock(binding.slotId, binding.workerId, {
            contractId,
            version,
            reversionId,
          });
          if (!ackPlan.ok) {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({ ok: false, error: ackPlan.reason }),
                  },
                ],
              },
            };
          }

          if (this.toolHandlers.collab_ack) {
            await this.toolHandlers.collab_ack(ackPlan.receipt, ctx);
          }

          this.commitAckLock(binding.slotId, binding.workerId, ackPlan);

          data = {
            ok: true,
            receipt: ackPlan.receipt,
            lockState: this.getWorkerLockState(binding.slotId),
          };
          break;
        }

        default:
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Unknown tool: ${toolName}` },
          };
      }

      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify(data),
            },
          ],
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: message }],
        },
      };
    }
  }

  private handlePreToolUse(
    payload: Record<string, unknown>,
    binding: WorkerTokenBinding,
    res: http.ServerResponse,
  ): void {
    const toolName = String(payload['toolName'] ?? payload['tool_name'] ?? '');
    const toolArgs =
      (payload['toolArgs'] ?? payload['tool_input'] ?? payload['args']) as
        | Record<string, unknown>
        | undefined;
    const turnId = typeof payload['turnId'] === 'string' ? payload['turnId'] : undefined;

    const state = this.ensureWorkerState(binding.slotId);
    const activeLocks = state.pendingLocks.filter((l) => !l.acked);

    // Enforce breaking-contract write lock before policy evaluation.
    if (activeLocks.length > 0 && isMutatingTool(toolName)) {
      state.reminderSteps += 1;
      for (const lock of activeLocks) {
        lock.injected = true;
      }

      const respawnTriggered = state.reminderSteps > this.maxAckReminderSteps;
      if (respawnTriggered && !state.respawnRequired) {
        state.respawnRequired = true;
        state.respawnReason = 'ack_timeout';
        this.onRespawnRequired?.({
          slotId: binding.slotId,
          workerId: binding.workerId,
          wsId: binding.wsId,
          reason: 'ack_timeout',
          reminderSteps: state.reminderSteps,
        });
      }

      const directive = activeLocks
        .map((lock) =>
          lock.contractId && lock.version !== undefined
            ? `<collab_delta trust="harness" id="${escapeXml(lock.deltaId)}" contract_id="${escapeXml(lock.contractId)}" version="${lock.version}" breaking="true">${escapeXml(lock.summary)} Call collab_ack(contractId="${escapeXml(lock.contractId)}", version=${lock.version}).</collab_delta>`
            : `<collab_delta trust="harness" id="${escapeXml(lock.deltaId)}" breaking="true">${escapeXml(lock.summary)} Call collab_ack(reversionId="${escapeXml(lock.reversionId ?? lock.deltaId)}").</collab_delta>`,
        )
        .join('\n');

      const response: PreToolUseHookResponse = {
        decision: 'deny',
        exitCode: 2,
        permissionDecision: 'deny',
        reason: respawnTriggered
          ? `CONTRACT_ACK_REQUIRED: unacknowledged breaking delta exceeded ${this.maxAckReminderSteps} reminder steps; respawn required`
          : `CONTRACT_ACK_REQUIRED: mutating tool "${toolName}" locked until collab_ack is called (step ${state.reminderSteps}/${this.maxAckReminderSteps})`,
        additionalContext: directive,
        ackRequired: true,
        reminderStep: state.reminderSteps,
        maxReminderSteps: this.maxAckReminderSteps,
        respawnRequired: respawnTriggered,
        respawnReason: respawnTriggered ? 'ack_timeout' : undefined,
      };
      this.sendJson(res, 200, response);
      return;
    }

    const evaluation: PolicyEvaluationResult = this.policyEnforcer.evaluateToolUse({
      toolName,
      toolArgs,
      sessionId: binding.sessionId,
      workerId: binding.workerId,
      turnId,
      workspaceRoot: binding.workspaceRoot,
    });

    const response: PreToolUseHookResponse = {
      decision: evaluation.permissionDecision,
      exitCode: evaluation.exitCode,
      permissionDecision: evaluation.permissionDecision,
      reason: evaluation.reason,
      policyEvent: evaluation.event,
    };
    this.sendJson(res, 200, response);
  }

  private clampContextTokenBudget(
    requestedRaw: unknown,
    binding: WorkerTokenBinding,
  ): number | undefined {
    const requested =
      typeof requestedRaw === 'number' && Number.isFinite(requestedRaw) && requestedRaw > 0
        ? requestedRaw
        : undefined;
    if (binding.maxAdditionalContextTokens !== undefined && requested !== undefined) {
      return Math.min(requested, binding.maxAdditionalContextTokens);
    }
    return requested ?? binding.maxAdditionalContextTokens;
  }

  private drainDeltasWithOversizeGuard(
    state: InternalWorkerState,
    binding: WorkerTokenBinding,
    maxTokens: number | undefined,
  ): {
    readonly additionalContext: string;
    readonly injectedIds: string[];
    readonly deferredIds: string[];
    readonly truncated: boolean;
  } {
    const { selected, deferred, additionalContext, truncated } = selectDeltasWithinBudget(
      state.queuedDeltas,
      maxTokens,
    );

    // R2-M6: Prevent starvation when a single breaking delta alone exceeds maxAdditionalContextTokens.
    if (selected.length === 0 && deferred.length > 0) {
      const head = deferred[0]!;
      const isBreaking = head.breaking || head.kind === 'REVERSION_CASCADE' || head.requiresAck;
      if (isBreaking) {
        const ackDirective =
          head.contractId && head.version !== undefined
            ? `<collab_delta trust="harness" id="${escapeXml(head.id)}" contract_id="${escapeXml(head.contractId)}" version="${head.version}" breaking="true" oversized="true">Breaking delta exceeded context budget (${maxTokens} tok); respawn required. Call collab_ack(contractId="${escapeXml(head.contractId)}", version=${head.version}).</collab_delta>`
            : `<collab_delta trust="harness" id="${escapeXml(head.id)}" breaking="true" oversized="true">Breaking delta exceeded context budget (${maxTokens} tok); respawn required. Call collab_ack(reversionId="${escapeXml(head.id)}").</collab_delta>`;

        state.queuedDeltas = deferred.slice(1);
        for (const lock of state.pendingLocks) {
          if (!lock.acked && lock.deltaId === head.id) {
            lock.injected = true;
          }
        }
        if (!state.respawnRequired) {
          state.respawnRequired = true;
          state.respawnReason = 'delta_exceeds_15k';
          this.onRespawnRequired?.({
            slotId: binding.slotId,
            workerId: binding.workerId,
            wsId: binding.wsId,
            reason: 'delta_exceeds_15k',
            reminderSteps: state.reminderSteps,
          });
        }
        return {
          additionalContext: ackDirective,
          injectedIds: [head.id],
          deferredIds: deferred.slice(1).map((d) => d.id),
          truncated: true,
        };
      }
    }

    state.queuedDeltas = deferred;
    const injectedIds = selected.map((d) => d.id);
    const injectedIdSet = new Set(injectedIds);
    for (const lock of state.pendingLocks) {
      if (!lock.acked && injectedIdSet.has(lock.deltaId)) {
        lock.injected = true;
      }
    }
    return {
      additionalContext,
      injectedIds,
      deferredIds: deferred.map((d) => d.id),
      truncated,
    };
  }

  private handlePostToolBatch(
    payload: Record<string, unknown>,
    binding: WorkerTokenBinding,
    res: http.ServerResponse,
  ): void {
    const state = this.ensureWorkerState(binding.slotId);
    const maxTokens = this.clampContextTokenBudget(payload['maxAdditionalContextTokens'], binding);
    const { additionalContext, injectedIds, deferredIds, truncated } =
      this.drainDeltasWithOversizeGuard(state, binding, maxTokens);

    if (injectedIds.length > 0) {
      this.emitEvent({
        id: nextTelemetryId('delta'),
        kind: 'contract_delta',
        sessionId: binding.sessionId,
        workerId: binding.workerId,
        summary: `Injected ${injectedIds.length} delta(s) at PostToolBatch`,
        metadata: {
          slotId: binding.slotId,
          deltaIds: injectedIds,
          deferredDeltaIds: deferredIds,
          truncated,
        },
        timestampMs: Date.now(),
      });
    }

    const pendingLocks = state.pendingLocks.filter((l) => !l.acked);
    const response: PostToolBatchHookResponse = {
      additionalContext,
      injectedDeltaIds: injectedIds,
      deferredDeltaIds: deferredIds,
      ackRequired: pendingLocks.length > 0,
      pendingLocks: pendingLocks.map((l) => ({ ...l })),
      respawnRequired: state.respawnRequired,
      respawnReason: state.respawnReason,
      truncated,
    };
    this.sendJson(res, 200, response);
  }

  private handlePostToolUse(
    payload: Record<string, unknown>,
    binding: WorkerTokenBinding,
    res: http.ServerResponse,
  ): void {
    const toolName = typeof payload['toolName'] === 'string' ? payload['toolName'] : undefined;
    const durationMs = typeof payload['durationMs'] === 'number' ? payload['durationMs'] : undefined;
    const turnId = typeof payload['turnId'] === 'string' ? payload['turnId'] : undefined;
    const summary =
      typeof payload['summary'] === 'string'
        ? payload['summary']
        : `Completed tool ${toolName ?? 'unknown'}`;

    this.emitEvent({
      id: nextTelemetryId('tool'),
      kind: 'tool_call_end',
      sessionId: binding.sessionId,
      workerId: binding.workerId,
      turnId,
      toolName,
      summary,
      durationMs,
      metadata: {
        slotId: binding.slotId,
        wsId: binding.wsId,
        status: payload['status'] ?? 'ok',
      },
      timestampMs: Date.now(),
    });

    const state = this.ensureWorkerState(binding.slotId);
    const activeLocks = state.pendingLocks.filter((l) => !l.acked);
    let additionalContext = '';
    let truncated = false;
    let deferredDeltaIds: string[] = [];

    if (state.queuedDeltas.length > 0) {
      const maxTokens = this.clampContextTokenBudget(payload['maxAdditionalContextTokens'], binding);
      const result = this.drainDeltasWithOversizeGuard(state, binding, maxTokens);
      additionalContext = result.additionalContext;
      truncated = result.truncated;
      deferredDeltaIds = result.deferredIds;
    }

    this.sendJson(res, 200, {
      ok: true,
      additionalContext,
      deferredDeltaIds,
      truncated,
      ackRequired: activeLocks.length > 0,
      respawnRequired: state.respawnRequired,
      respawnReason: state.respawnReason,
    });
  }

  private handleModelRequest(
    payload: Record<string, unknown>,
    binding: WorkerTokenBinding,
    res: http.ServerResponse,
  ): void {
    const rawPhase = payload['phase'];
    if (rawPhase !== 'pre' && rawPhase !== 'post') {
      this.sendJson(res, 400, { error: 'Invalid model-request phase; expected "pre" or "post"' });
      return;
    }
    const phase = rawPhase;
    const model = typeof payload['model'] === 'string' ? payload['model'] : undefined;
    const tokens = typeof payload['tokens'] === 'number' ? payload['tokens'] : undefined;
    const costUsd = typeof payload['costUsd'] === 'number' ? payload['costUsd'] : undefined;
    const turnId = typeof payload['turnId'] === 'string' ? payload['turnId'] : undefined;
    const durationMs = typeof payload['durationMs'] === 'number' ? payload['durationMs'] : undefined;

    const event: GlassBoxEvent = {
      id: nextTelemetryId('llm'),
      kind: phase === 'post' ? 'llm_response' : 'llm_request',
      sessionId: binding.sessionId,
      workerId: binding.workerId,
      turnId,
      summary: `${phase === 'post' ? 'PostModelRequest' : 'PreModelRequest'}${model ? ` (${model})` : ''}`,
      durationMs,
      tokens,
      costUsd,
      metadata: {
        slotId: binding.slotId,
        wsId: binding.wsId,
        phase,
        model,
      },
      timestampMs: Date.now(),
    };
    this.emitEvent(event);

    this.sendJson(res, 200, { ok: true, eventId: event.id });
  }
}
