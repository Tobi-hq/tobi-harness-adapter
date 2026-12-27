import { createHash } from 'node:crypto';
import path from 'node:path';
import type { AgentPluginManifest, PluginApprovalStatus, PluginScanResult } from '../types/index.js';
import { TobiAdapterError } from '../types/index.js';

/**
 * Allowed execution targets for agent self-authored plugins.
 * Host Node.js (`'host-node'`) is strictly forbidden.
 * Accepts both `'zero-cap-wasm'` (design spec wording) and `'wasm-zero-cap'`
 * (`AgentPluginManifest` type alias).
 */
export type AllowedPluginExecutionTarget = 'tobi-sandbox' | 'zero-cap-wasm' | 'wasm-zero-cap';

export interface PluginGateManifestInput {
  readonly name: string;
  readonly version: string;
  readonly entrypoint: string;
  readonly manifestSha256?: string;
  readonly codeSha256: string;
  readonly executionTarget: string;
  readonly requestedCapabilities: readonly string[];
  readonly description: string;
  readonly authorWorkerId?: string;
}

export type PluginApprovalDecision = 'APPROVED' | 'REJECTED' | 'REVOKED';

export interface PluginRevocationEvent {
  readonly decision: 'REVOKED' | 'REJECTED';
  readonly pinnedDigest: string;
  readonly recordedAtMs: number;
}

export interface PluginRegistrationRecord {
  readonly name: string;
  readonly manifest: PluginGateManifestInput;
  readonly codeSha256: string;
  readonly canonicalManifestSha256: string;
  readonly pinnedDigest: string;
  readonly executionTarget: AllowedPluginExecutionTarget;
  readonly status: PluginApprovalStatus;
  readonly scanResult?: PluginScanResult;
  readonly approvalDecision?: PluginApprovalDecision;
  readonly previouslyRevoked: boolean;
  readonly revocationHistory: readonly PluginRevocationEvent[];
  readonly registeredAtMs: number;
  readonly activatedAtMs?: number;
}

export type StaticScanCallback = (
  manifest: AgentPluginManifest,
  code: string,
) => Promise<PluginScanResult> | PluginScanResult;

export interface PluginGateOptions {
  readonly reservedNames?: readonly string[];
  readonly staticScan: StaticScanCallback;
  readonly now?: () => number;
}

const DEFAULT_RESERVED_PLUGIN_NAMES = [
  'fs',
  'exec',
  'shell',
  'bash',
  'tobi_collab',
  'tobi_verify',
  'tobifs',
  'repo',
  'collab',
  'verify',
  'run_code',
  'run_org_code',
] as const;

const AGENT_PLUGIN_NAME_REGEX = /^agent\.[a-z][a-z0-9_-]{0,62}$/;
const WINDOWS_DRIVE_REGEX = /^[a-zA-Z]:/;
const RESERVED_SEGMENTS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'tolocalestring',
  '__definegetter__',
  '__definesetter__',
  '__lookupgetter__',
  '__lookupsetter__',
]);
const ALLOWED_TARGETS = new Set<string>(['tobi-sandbox', 'zero-cap-wasm', 'wasm-zero-cap']);

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Deterministic canonical JSON serializer (recursively sorted object keys).
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const sortedKeys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort((a, b) => a.localeCompare(b));
  const pairs = sortedKeys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`);
  return `{${pairs.join(',')}}`;
}

function manifestCore(manifest: PluginGateManifestInput): Record<string, unknown> {
  return {
    name: manifest.name,
    version: manifest.version,
    entrypoint: manifest.entrypoint,
    codeSha256: manifest.codeSha256,
    executionTarget: manifest.executionTarget,
    requestedCapabilities: [...manifest.requestedCapabilities],
    description: manifest.description,
    ...(manifest.authorWorkerId !== undefined ? { authorWorkerId: manifest.authorWorkerId } : {}),
  };
}

/**
 * Computes the canonical SHA-256 digest of a plugin manifest (excluding `manifestSha256`).
 */
export function computeCanonicalManifestSha256(manifest: PluginGateManifestInput): string {
  return sha256Hex(canonicalizeJson(manifestCore(manifest)));
}

/**
 * Computes the combined pinned SHA-256 digest over `(canonicalManifest + code)`.
 */
export function computePluginPinDigest(manifest: PluginGateManifestInput, code: string): string {
  return sha256Hex(`${canonicalizeJson(manifestCore(manifest))}\n${code}`);
}

function validateSafeEntrypoint(entrypoint: string): void {
  if (typeof entrypoint !== 'string' || entrypoint.trim().length === 0) {
    throw new TobiAdapterError(
      'SANDBOX_PATH_ESCAPE',
      'Plugin entrypoint must be a non-empty relative path.',
    );
  }
  if (
    entrypoint.includes('\0') ||
    entrypoint.includes('\\') ||
    entrypoint.startsWith('/') ||
    WINDOWS_DRIVE_REGEX.test(entrypoint)
  ) {
    throw new TobiAdapterError(
      'SANDBOX_PATH_ESCAPE',
      `Plugin entrypoint '${entrypoint}' contains forbidden null byte, drive letter, backslash, or absolute root.`,
    );
  }
  const normalized = path.posix.normalize(entrypoint.trim());
  if (
    normalized.length === 0 ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.startsWith('/') ||
    WINDOWS_DRIVE_REGEX.test(normalized)
  ) {
    throw new TobiAdapterError(
      'SANDBOX_PATH_ESCAPE',
      `Plugin entrypoint '${entrypoint}' escapes plugin sandbox root.`,
    );
  }
}

/**
 * Sandboxed `agent.*` plugin gate.
 *
 * Enforces:
 *  - Strict `agent.<safeName>` namespace (no builtin/MCP shadowing, no prototype
 *    pollution segments, no path traversal)
 *  - Hardened relative entrypoint validation (`path.posix.normalize`, no `\0`,
 *    Windows drive letters, backslashes, or empty/whitespace strings)
 *  - SHA-256 pinning over `(canonicalManifest + code)`
 *  - Execution target strictly limited to `'tobi-sandbox' | 'zero-cap-wasm'`
 *    (and type alias `'wasm-zero-cap'`), rejecting `'host-node'`
 *  - `tobi-verify` static scan callback
 *  - Human/policy `ASK` approval gate resolving to `'APPROVED'` before activation;
 *    preserves revocation history and blocks `revoked -> approved` without fresh submit + scan.
 */
export class AgentPluginGate {
  private readonly reservedNames: Set<string>;
  private readonly staticScan: StaticScanCallback;
  private readonly now: () => number;
  private readonly records = new Map<string, PluginRegistrationRecord>();
  private readonly submitEpochs = new Map<string, number>();

  constructor(options: PluginGateOptions) {
    this.reservedNames = new Set(
      [...DEFAULT_RESERVED_PLUGIN_NAMES, ...(options.reservedNames ?? [])].map((n) =>
        n.toLowerCase(),
      ),
    );
    this.staticScan = options.staticScan;
    this.now = options.now ?? (() => Date.now());
  }

  validateNamespace(name: string): void {
    if (
      typeof name !== 'string' ||
      name.includes('..') ||
      name.includes('/') ||
      name.includes('\\') ||
      name.includes('\0')
    ) {
      throw new TobiAdapterError(
        'PLUGIN_NAMESPACE_FORBIDDEN',
        `Plugin name '${String(name)}' contains forbidden path traversal or separator characters.`,
      );
    }

    if (!name.startsWith('agent.')) {
      throw new TobiAdapterError(
        'PLUGIN_NAMESPACE_FORBIDDEN',
        `Plugin name '${name}' must reside strictly under the 'agent.<safeName>' namespace.`,
      );
    }

    const suffix = name.slice('agent.'.length);
    if (RESERVED_SEGMENTS.has(suffix.toLowerCase()) || RESERVED_SEGMENTS.has(name.toLowerCase())) {
      throw new TobiAdapterError(
        'PLUGIN_NAMESPACE_FORBIDDEN',
        `Plugin name '${name}' uses a forbidden prototype/reserved segment.`,
      );
    }

    if (this.reservedNames.has(name.toLowerCase()) || this.reservedNames.has(suffix.toLowerCase())) {
      throw new TobiAdapterError(
        'PLUGIN_NAMESPACE_FORBIDDEN',
        `Plugin name '${name}' shadows an existing builtin or MCP tool name.`,
      );
    }

    if (!AGENT_PLUGIN_NAME_REGEX.test(name)) {
      throw new TobiAdapterError(
        'PLUGIN_NAMESPACE_FORBIDDEN',
        `Plugin name '${name}' does not match strict pattern 'agent.<safeName>' (${AGENT_PLUGIN_NAME_REGEX.source}).`,
      );
    }
  }

  validateExecutionTarget(target: string): AllowedPluginExecutionTarget {
    if (!ALLOWED_TARGETS.has(target)) {
      throw new TobiAdapterError(
        'SANDBOX_POLICY_DENIED',
        `Execution target '${target}' is forbidden for agent plugins. Allowed targets: tobi-sandbox, zero-cap-wasm.`,
        { details: { target, allowedTargets: ['tobi-sandbox', 'zero-cap-wasm'] } },
      );
    }
    return target as AllowedPluginExecutionTarget;
  }

  async submit(
    manifest: PluginGateManifestInput,
    code: string,
  ): Promise<PluginRegistrationRecord> {
    this.validateNamespace(manifest.name);
    const executionTarget = this.validateExecutionTarget(manifest.executionTarget);
    validateSafeEntrypoint(manifest.entrypoint);

    const actualCodeSha = sha256Hex(code);
    if (manifest.codeSha256 !== actualCodeSha) {
      throw new TobiAdapterError(
        'PLUGIN_HASH_MISMATCH',
        `Plugin '${manifest.name}' code SHA-256 mismatch (expected ${manifest.codeSha256}, actual ${actualCodeSha}).`,
      );
    }

    const canonicalManifestSha256 = computeCanonicalManifestSha256(manifest);
    if (manifest.manifestSha256 !== undefined && manifest.manifestSha256 !== canonicalManifestSha256) {
      throw new TobiAdapterError(
        'PLUGIN_HASH_MISMATCH',
        `Plugin '${manifest.name}' manifest SHA-256 mismatch (expected ${manifest.manifestSha256}, actual ${canonicalManifestSha256}).`,
      );
    }

    const pinnedDigest = computePluginPinDigest(manifest, code);
    const myEpoch = (this.submitEpochs.get(manifest.name) ?? 0) + 1;
    this.submitEpochs.set(manifest.name, myEpoch);

    const priorBeforeAwait = this.records.get(manifest.name);
    const priorHistoryBeforeAwait = priorBeforeAwait?.revocationHistory ?? [];
    const previouslyRevokedBeforeAwait =
      (priorBeforeAwait?.previouslyRevoked ?? false) || priorBeforeAwait?.status === 'revoked';

    const typedManifest: AgentPluginManifest = {
      name: manifest.name,
      version: manifest.version,
      entrypoint: manifest.entrypoint,
      manifestSha256: canonicalManifestSha256,
      codeSha256: actualCodeSha,
      executionTarget: executionTarget === 'tobi-sandbox' ? 'tobi-sandbox' : 'wasm-zero-cap',
      requestedCapabilities: [...manifest.requestedCapabilities],
      description: manifest.description,
      ...(manifest.authorWorkerId !== undefined ? { authorWorkerId: manifest.authorWorkerId } : {}),
    };

    const scanResult = await this.staticScan(typedManifest, code);

    // R2-H2: reject stale submission completions superseded while staticScan awaited.
    if (this.submitEpochs.get(manifest.name) !== myEpoch) {
      throw new TobiAdapterError(
        'PLUGIN_APPROVAL_REQUIRED',
        `Plugin '${manifest.name}' submission was superseded by a newer submit() while static scan ran.`,
        { details: { name: manifest.name, epoch: myEpoch, currentEpoch: this.submitEpochs.get(manifest.name) } },
      );
    }

    // R2-H2: re-read latest record post-await so concurrent revoke/reject state is never clobbered.
    const latest = this.records.get(manifest.name);
    const mergedHistory: PluginRevocationEvent[] = [];
    const seenEvents = new Set<string>();
    for (const evt of [...priorHistoryBeforeAwait, ...(latest?.revocationHistory ?? [])]) {
      const key = `${evt.decision}:${evt.pinnedDigest}:${evt.recordedAtMs}`;
      if (!seenEvents.has(key)) {
        seenEvents.add(key);
        mergedHistory.push(evt);
      }
    }
    const previouslyRevoked =
      previouslyRevokedBeforeAwait ||
      (latest?.previouslyRevoked ?? false) ||
      latest?.status === 'revoked';

    const record: PluginRegistrationRecord = {
      name: manifest.name,
      manifest,
      codeSha256: actualCodeSha,
      canonicalManifestSha256,
      pinnedDigest,
      executionTarget,
      status: scanResult.clean ? 'awaiting_approval' : 'scan_failed',
      scanResult,
      previouslyRevoked,
      revocationHistory: mergedHistory,
      registeredAtMs: this.now(),
    };

    this.records.set(manifest.name, record);
    return record;
  }

  /**
   * Resolves the policy/human `ASK` approval gate for a scanned plugin.
   * Forbids transitioning directly from `'revoked'` or `'rejected'` to `'approved'`
   * without a fresh `submit()` + clean static scan.
   */
  resolveApproval(name: string, decision: PluginApprovalDecision): PluginRegistrationRecord {
    const record = this.records.get(name);
    if (!record) {
      throw new TobiAdapterError('PLUGIN_APPROVAL_REQUIRED', `Unknown plugin '${name}'.`);
    }
    if (record.status === 'scan_failed') {
      throw new TobiAdapterError(
        'PLUGIN_APPROVAL_REQUIRED',
        `Plugin '${name}' failed static scan and cannot be approved.`,
      );
    }
    if (
      decision === 'APPROVED' &&
      (record.status === 'revoked' || record.status === 'rejected')
    ) {
      throw new TobiAdapterError(
        'PLUGIN_APPROVAL_REQUIRED',
        `Plugin '${name}' is '${record.status}' and cannot transition directly to APPROVED without a fresh submit() and clean static scan.`,
      );
    }

    const nextStatus: PluginApprovalStatus =
      decision === 'APPROVED'
        ? 'approved'
        : decision === 'REVOKED'
          ? 'revoked'
          : 'rejected';

    const nextHistory: PluginRevocationEvent[] = [...record.revocationHistory];
    if (decision === 'REVOKED' || decision === 'REJECTED') {
      nextHistory.push({
        decision,
        pinnedDigest: record.pinnedDigest,
        recordedAtMs: this.now(),
      });
    }

    const updated: PluginRegistrationRecord = {
      ...record,
      status: nextStatus,
      approvalDecision: decision,
      previouslyRevoked: record.previouslyRevoked || decision === 'REVOKED',
      revocationHistory: nextHistory,
    };
    this.records.set(name, updated);
    return updated;
  }

  /**
   * Activates a plugin ONLY if it passed static scan, holds `APPROVED` status,
   * and matches its pinned `(canonicalManifest + code)` SHA-256 digest.
   */
  activate(
    name: string,
    manifest: PluginGateManifestInput,
    code: string,
  ): PluginRegistrationRecord {
    const record = this.records.get(name);
    if (!record) {
      throw new TobiAdapterError(
        'PLUGIN_APPROVAL_REQUIRED',
        `Plugin '${name}' is not registered with the plugin gate.`,
      );
    }

    const currentPin = computePluginPinDigest(manifest, code);
    if (currentPin !== record.pinnedDigest) {
      throw new TobiAdapterError(
        'PLUGIN_HASH_MISMATCH',
        `Plugin '${name}' changed after pinning (expected ${record.pinnedDigest}, got ${currentPin}).`,
      );
    }

    if (record.status !== 'approved' || record.approvalDecision !== 'APPROVED') {
      throw new TobiAdapterError(
        'PLUGIN_APPROVAL_REQUIRED',
        `Plugin '${name}' cannot activate in status '${record.status}'; ASK approval must resolve to APPROVED.`,
      );
    }

    const activated: PluginRegistrationRecord = {
      ...record,
      activatedAtMs: this.now(),
    };
    this.records.set(name, activated);
    return activated;
  }

  get(name: string): PluginRegistrationRecord | undefined {
    return this.records.get(name);
  }
}
