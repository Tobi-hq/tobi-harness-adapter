import { TobiAdapterError } from '../types/errors.js';
import type {
  ClaimVerdictResult,
  OrdinalEvidenceLevel,
  RoutingDecision,
  VerdictState,
  VerifyBundle,
  VerifyTier,
  VerifyVerdict,
} from '../types/verify.js';

const VALID_TIERS = new Set<VerifyTier>(['fast', 'standard', 'milestone']);
const VALID_VERDICTS = new Set<VerifyVerdict>([
  'passed',
  'failed',
  'tamper_detected',
  'disputed_spec',
  'error',
]);
const VALID_EVIDENCE_LEVELS = new Set<OrdinalEvidenceLevel>([
  'L0_UNVERIFIED_GREEN',
  'L1_WITNESS_VERIFIED',
  'L2_CRITIC_CLEAN',
  'L3_FALSIFICATION_CLEAN',
  'L3_FALSIFICATION_EXECUTED',
]);
const VALID_ROUTING = new Set<RoutingDecision>([
  'auto_promote',
  'human_spot_check',
  'human_required',
  'disputed_spec',
]);

export interface VerdictRecheckOption {
  readonly userAskedRecheck?: boolean;
  readonly user_asked_recheck?: boolean;
}

export interface VerdictGateRecord {
  readonly workId: string;
  readonly state: VerdictState;
  readonly dispatchCount: number;
  readonly lastDispatchedAt?: string;
  readonly lastError?: string;
  readonly lockedByHumanAbort: boolean;
  readonly abortedAt?: string;
  readonly abortReason?: string;
  readonly claimedEvId?: string;
  readonly claimedAt?: string;
  readonly verdict?: VerifyVerdict;
  readonly routing?: RoutingDecision;
  readonly evidenceLevel?: OrdinalEvidenceLevel;
  readonly disposition?: 'promote' | 'revise' | 'park_for_human';
}

export interface VerdictGatePersistence {
  load(): Readonly<Record<string, VerdictGateRecord>>;
  save(records: Readonly<Record<string, VerdictGateRecord>>): void;
}

export interface BundleValidationOptions {
  readonly expectedEvId?: string;
  readonly expectedWorkId?: string;
}

function isUserRecheckRequested(options?: VerdictRecheckOption): boolean {
  return options?.userAskedRecheck === true || options?.user_asked_recheck === true;
}

function readField<T = unknown>(
  obj: Record<string, unknown>,
  camel: string,
  snake: string,
): T | undefined {
  if (obj[camel] !== undefined) return obj[camel] as T;
  if (obj[snake] !== undefined) return obj[snake] as T;
  return undefined;
}

function requireNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TobiAdapterError(
      'VERIFICATION_CONCLUSION_NOT_RECORDED',
      `Invalid tobi-verify bundle: "${fieldName}" must be a non-empty string`,
      { details: { field: fieldName } },
    );
  }
  return value;
}

function requireBoolean(value: unknown, fieldName: string): boolean {
  if (typeof value !== 'boolean') {
    throw new TobiAdapterError(
      'VERIFICATION_CONCLUSION_NOT_RECORDED',
      `Invalid tobi-verify bundle: "${fieldName}" must be a boolean`,
      { details: { field: fieldName } },
    );
  }
  return value;
}

/**
 * Validates and normalizes a `tobi-verify` v2 evidence bundle (accepting either
 * camelCase `VerifyBundle` or snake_case wire format per ecosystem protocol #4).
 */
export function validateVerifyBundle(
  raw: unknown,
  options: BundleValidationOptions = {},
): VerifyBundle {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new TobiAdapterError(
      'VERIFICATION_CONCLUSION_NOT_RECORDED',
      'Invalid tobi-verify bundle: expected object',
    );
  }
  const obj = raw as Record<string, unknown>;

  const schemaVersion = readField<number>(obj, 'schemaVersion', 'schema_version');
  if (schemaVersion !== 2) {
    throw new TobiAdapterError(
      'VERIFICATION_CONCLUSION_NOT_RECORDED',
      `Invalid tobi-verify bundle: expected schemaVersion 2, got ${String(schemaVersion)}`,
    );
  }

  const id = requireNonEmptyString(obj['id'], 'id');
  const workId = requireNonEmptyString(readField(obj, 'workId', 'work_id'), 'workId');
  const baseRev = requireNonEmptyString(readField(obj, 'baseRev', 'base_rev'), 'baseRev');
  const anchorRev = requireNonEmptyString(
    readField(obj, 'anchorRev', 'anchor_rev'),
    'anchorRev',
  );
  const sandboxDriver = requireNonEmptyString(
    readField(obj, 'sandboxDriver', 'sandbox_driver'),
    'sandboxDriver',
  );
  const createdAt = requireNonEmptyString(
    readField(obj, 'createdAt', 'created_at'),
    'createdAt',
  );

  const tier = obj['tier'] as VerifyTier;
  if (!VALID_TIERS.has(tier)) {
    throw new TobiAdapterError(
      'VERIFICATION_CONCLUSION_NOT_RECORDED',
      `Invalid tobi-verify bundle: unsupported tier "${String(tier)}"`,
    );
  }

  const verdict = obj['verdict'] as VerifyVerdict;
  if (!VALID_VERDICTS.has(verdict)) {
    throw new TobiAdapterError(
      'VERIFICATION_CONCLUSION_NOT_RECORDED',
      `Invalid tobi-verify bundle: unsupported verdict "${String(verdict)}"`,
    );
  }

  const evidenceLevel = readField<OrdinalEvidenceLevel>(
    obj,
    'evidenceLevel',
    'evidence_level',
  );
  if (!evidenceLevel || !VALID_EVIDENCE_LEVELS.has(evidenceLevel)) {
    throw new TobiAdapterError(
      'VERIFICATION_CONCLUSION_NOT_RECORDED',
      `Invalid tobi-verify bundle: unsupported evidenceLevel "${String(evidenceLevel)}"`,
    );
  }

  const calibratedProbability = readField<number>(
    obj,
    'calibratedProbability',
    'calibrated_probability',
  );
  if (
    typeof calibratedProbability !== 'number' ||
    !Number.isFinite(calibratedProbability) ||
    calibratedProbability < 0 ||
    calibratedProbability > 1
  ) {
    throw new TobiAdapterError(
      'VERIFICATION_CONCLUSION_NOT_RECORDED',
      `Invalid tobi-verify bundle: calibratedProbability must be a finite number in [0, 1]`,
    );
  }

  const routing = obj['routing'] as RoutingDecision;
  if (!VALID_ROUTING.has(routing)) {
    throw new TobiAdapterError(
      'VERIFICATION_CONCLUSION_NOT_RECORDED',
      `Invalid tobi-verify bundle: unsupported routing "${String(routing)}"`,
    );
  }

  const rawTamper = readField<Record<string, unknown>>(obj, 'tamperRadar', 'tamper_radar');
  if (typeof rawTamper !== 'object' || rawTamper === null) {
    throw new TobiAdapterError(
      'VERIFICATION_CONCLUSION_NOT_RECORDED',
      'Invalid tobi-verify bundle: missing tamperRadar',
    );
  }
  const tamperStatus = requireNonEmptyString(rawTamper['status'], 'tamperRadar.status');
  const diffLineCoveragePct = readField<number>(
    rawTamper,
    'diffLineCoveragePct',
    'diff_line_coverage_pct',
  );
  if (typeof diffLineCoveragePct !== 'number' || !Number.isFinite(diffLineCoveragePct)) {
    throw new TobiAdapterError(
      'VERIFICATION_CONCLUSION_NOT_RECORDED',
      'Invalid tobi-verify bundle: tamperRadar.diffLineCoveragePct must be finite number',
    );
  }
  if (!Array.isArray(rawTamper['hits'])) {
    throw new TobiAdapterError(
      'VERIFICATION_CONCLUSION_NOT_RECORDED',
      'Invalid tobi-verify bundle: tamperRadar.hits must be an array',
    );
  }

  const rawProbes = obj['probes'];
  if (!Array.isArray(rawProbes)) {
    throw new TobiAdapterError(
      'VERIFICATION_CONCLUSION_NOT_RECORDED',
      'Invalid tobi-verify bundle: probes must be an array',
    );
  }
  const probes = rawProbes.map((probe, idx) => {
    if (typeof probe !== 'object' || probe === null) {
      throw new TobiAdapterError(
        'VERIFICATION_CONCLUSION_NOT_RECORDED',
        `Invalid tobi-verify bundle: probes[${idx}] must be an object`,
      );
    }
    const p = probe as Record<string, unknown>;
    return {
      id: requireNonEmptyString(p['id'], `probes[${idx}].id`),
      passed: requireBoolean(p['passed'], `probes[${idx}].passed`),
      ...(typeof p['summary'] === 'string' ? { summary: p['summary'] } : {}),
    };
  });

  if (options.expectedEvId !== undefined && id !== options.expectedEvId) {
    throw new TobiAdapterError(
      'VERIFICATION_CONCLUSION_NOT_RECORDED',
      `tobi-verify bundle id "${id}" does not match requested ev_id "${options.expectedEvId}"`,
    );
  }
  if (options.expectedWorkId !== undefined && workId !== options.expectedWorkId) {
    throw new TobiAdapterError(
      'VERIFICATION_CONCLUSION_NOT_RECORDED',
      `tobi-verify bundle workId "${workId}" does not match expected workId "${options.expectedWorkId}"`,
    );
  }

  const rawScore = readField<number>(obj, 'rawScore', 'raw_score');
  const exemptedHits = readField<string[]>(rawTamper, 'exemptedHits', 'exempted_hits');
  const rawCritic = obj['critic'] as Record<string, unknown> | undefined;
  const rawPolicyAudit = readField<Record<string, unknown>>(
    obj,
    'policyAudit',
    'policy_audit',
  );
  const dsseSignature = readField<string>(obj, 'dsseSignature', 'dsse_signature');

  return {
    schemaVersion: 2,
    id,
    workId,
    baseRev,
    anchorRev,
    tier,
    sandboxDriver,
    verdict,
    evidenceLevel,
    calibratedProbability,
    ...(typeof rawScore === 'number' ? { rawScore } : {}),
    routing,
    tamperRadar: {
      status: tamperStatus,
      diffLineCoveragePct,
      hits: rawTamper['hits'].map(String),
      ...(Array.isArray(exemptedHits) ? { exemptedHits: exemptedHits.map(String) } : {}),
    },
    probes,
    ...(rawCritic && typeof rawCritic === 'object'
      ? {
          critic: {
            enabled: requireBoolean(rawCritic['enabled'], 'critic.enabled'),
            mode: String(rawCritic['mode'] ?? ''),
            models: Array.isArray(rawCritic['models'])
              ? rawCritic['models'].map(String)
              : [],
            diversity: Number(rawCritic['diversity'] ?? 0),
            costUsd: Number(readField(rawCritic, 'costUsd', 'cost_usd') ?? 0),
            budgetCapUsd: Number(
              readField(rawCritic, 'budgetCapUsd', 'budget_cap_usd') ?? 0,
            ),
            findings: Array.isArray(rawCritic['findings'])
              ? rawCritic['findings'].map((f) =>
                  typeof f === 'string' ? f : JSON.stringify(f),
                )
              : [],
            ...(typeof readField(rawCritic, 'completionStatus', 'completion_status') ===
            'string'
              ? {
                  completionStatus: readField<string>(
                    rawCritic,
                    'completionStatus',
                    'completion_status',
                  ),
                }
              : {}),
          },
        }
      : {}),
    ...(rawPolicyAudit && typeof rawPolicyAudit === 'object'
      ? {
          policyAudit: {
            clean: requireBoolean(rawPolicyAudit['clean'], 'policyAudit.clean'),
            violations: Array.isArray(rawPolicyAudit['violations'])
              ? rawPolicyAudit['violations'].map(String)
              : [],
          },
        }
      : {}),
    createdAt,
    ...(typeof dsseSignature === 'string' ? { dsseSignature } : {}),
  };
}

/**
 * In-memory persistence adapter implementing `VerdictGatePersistence`.
 */
export class InMemoryVerdictGatePersistence implements VerdictGatePersistence {
  private snapshot: Record<string, VerdictGateRecord> = {};

  load(): Readonly<Record<string, VerdictGateRecord>> {
    return structuredClone(this.snapshot);
  }

  save(records: Readonly<Record<string, VerdictGateRecord>>): void {
    this.snapshot = structuredClone(records) as Record<string, VerdictGateRecord>;
  }
}

/**
 * Code-enforced Verdict-Claim Gate:
 * - After `verify_dispatch` runs for a deliverable/workId, blocks close/merge/promote
 *   with `VERIFICATION_CONCLUSION_NOT_RECORDED` until `claim_verdict(ev_id)` explicitly
 *   reads and records the validated `tobi-verify` bundle.
 * - Claiming a verdict does NOT auto-close (Chief chooses promote / revise / park_for_human).
 * - Human-aborted verification persists locked state across restarts and blocks BOTH
 *   silent re-verify and close unless `user_asked_recheck: true`.
 * - Transient verifier errors/timeouts allow retry without `user_asked_recheck`.
 */
export class VerdictGate {
  private readonly persistence?: VerdictGatePersistence;
  private readonly records = new Map<string, VerdictGateRecord>();

  constructor(options?: { readonly persistence?: VerdictGatePersistence }) {
    this.persistence = options?.persistence;
    if (this.persistence) {
      const loaded = this.persistence.load();
      for (const [workId, rec] of Object.entries(loaded)) {
        this.records.set(workId, { ...rec });
      }
    }
  }

  private persist(): void {
    if (!this.persistence) return;
    const obj: Record<string, VerdictGateRecord> = {};
    for (const [workId, rec] of this.records.entries()) {
      obj[workId] = rec;
    }
    this.persistence.save(obj);
  }

  getRecord(workId: string): VerdictGateRecord {
    return (
      this.records.get(workId) ?? {
        workId,
        state: 'unverified',
        dispatchCount: 0,
        lockedByHumanAbort: false,
      }
    );
  }

  recordVerifyDispatch(
    workId: string,
    options?: VerdictRecheckOption & { readonly timestamp?: string },
  ): VerdictGateRecord {
    const existing = this.getRecord(workId);
    const recheck = isUserRecheckRequested(options);

    if (existing.lockedByHumanAbort && !recheck) {
      throw new TobiAdapterError(
        'VERIFICATION_ABORTED_BY_USER',
        `Verification for "${workId}" was explicitly aborted by a human; silent re-verify is blocked unless user_asked_recheck is true`,
        {
          details: {
            workId,
            abortedAt: existing.abortedAt,
            abortReason: existing.abortReason,
          },
          retryable: false,
        },
      );
    }

    const updated: VerdictGateRecord = {
      workId,
      state: 'pending_claim',
      dispatchCount: existing.dispatchCount + 1,
      lastDispatchedAt: options?.timestamp ?? new Date().toISOString(),
      lockedByHumanAbort: false,
    };
    this.records.set(workId, updated);
    this.persist();
    return updated;
  }

  recordTransientVerifierError(
    workId: string,
    errorMessage: string,
  ): VerdictGateRecord {
    const existing = this.getRecord(workId);
    if (existing.lockedByHumanAbort) {
      // Do not weaken an existing human abort lock with a transient error.
      return existing;
    }
    const updated: VerdictGateRecord = {
      ...existing,
      state: 'transient_error',
      lastError: errorMessage,
      lockedByHumanAbort: false,
    };
    this.records.set(workId, updated);
    this.persist();
    return updated;
  }

  recordHumanAbort(
    workId: string,
    reason?: string,
    timestamp?: string,
  ): VerdictGateRecord {
    const existing = this.getRecord(workId);
    const updated: VerdictGateRecord = {
      ...existing,
      state: 'aborted_by_user',
      lockedByHumanAbort: true,
      abortedAt: timestamp ?? new Date().toISOString(),
      ...(reason !== undefined ? { abortReason: reason } : {}),
    };
    this.records.set(workId, updated);
    this.persist();
    return updated;
  }

  async claimVerdict(
    evId: string,
    readBundle: (evId: string) => Promise<unknown> | unknown,
    options?: VerdictRecheckOption & {
      readonly expectedWorkId?: string;
      readonly timestamp?: string;
    },
  ): Promise<ClaimVerdictResult> {
    if (typeof evId !== 'string' || evId.trim().length === 0) {
      throw new TobiAdapterError(
        'VERIFICATION_CONCLUSION_NOT_RECORDED',
        'claim_verdict requires a non-empty ev_id',
      );
    }

    // R2-M8: snapshot dispatchCounts before awaiting readBundle so stale completions
    // from an earlier verify_dispatch cannot clobber a newer dispatch.
    const dispatchCountsAtStart = new Map<string, number>();
    for (const [workId, rec] of this.records.entries()) {
      dispatchCountsAtStart.set(workId, rec.dispatchCount);
    }

    const raw = await readBundle(evId);
    const bundle = validateVerifyBundle(raw, {
      expectedEvId: evId,
      expectedWorkId: options?.expectedWorkId,
    });

    const existing = this.getRecord(bundle.workId);
    const startDispatchCount = dispatchCountsAtStart.get(bundle.workId) ?? 0;
    if (existing.dispatchCount !== startDispatchCount) {
      throw new TobiAdapterError(
        'VERIFICATION_CONCLUSION_NOT_RECORDED',
        `Stale claim_verdict("${evId}") rejected for "${bundle.workId}": a newer verify_dispatch (${existing.dispatchCount}) superseded snapshot (${startDispatchCount})`,
        {
          details: {
            workId: bundle.workId,
            evId,
            startDispatchCount,
            currentDispatchCount: existing.dispatchCount,
          },
          retryable: false,
        },
      );
    }

    if (existing.lockedByHumanAbort && !isUserRecheckRequested(options)) {
      throw new TobiAdapterError(
        'VERIFICATION_ABORTED_BY_USER',
        `Verification for "${bundle.workId}" was explicitly aborted by a human; cannot claim verdict without user_asked_recheck: true`,
        {
          details: { workId: bundle.workId, evId, abortedAt: existing.abortedAt },
          retryable: false,
        },
      );
    }

    const claimedAt = options?.timestamp ?? new Date().toISOString();
    // R2-M8: explicitly clear stale `disposition` and `lastError` when recording new claim.
    const updated: VerdictGateRecord = {
      workId: bundle.workId,
      state: 'claimed',
      dispatchCount: existing.dispatchCount,
      ...(existing.lastDispatchedAt !== undefined
        ? { lastDispatchedAt: existing.lastDispatchedAt }
        : {}),
      lockedByHumanAbort: false,
      claimedEvId: bundle.id,
      claimedAt,
      verdict: bundle.verdict,
      routing: bundle.routing,
      evidenceLevel: bundle.evidenceLevel,
    };
    this.records.set(bundle.workId, updated);
    this.persist();

    return {
      evId: bundle.id,
      workId: bundle.workId,
      state: 'claimed',
      verdict: bundle.verdict,
      routing: bundle.routing,
      evidenceLevel: bundle.evidenceLevel,
      claimedAt,
      autoClosed: false,
      availableActions: ['promote', 'revise', 'park_for_human'],
    };
  }

  recordDisposition(
    workId: string,
    disposition: 'promote' | 'revise' | 'park_for_human',
    options?: VerdictRecheckOption,
  ): VerdictGateRecord {
    this.assertCanCloseOrPromote(workId, disposition, options);
    const existing = this.getRecord(workId);
    const updated: VerdictGateRecord = {
      ...existing,
      disposition,
    };
    this.records.set(workId, updated);
    this.persist();
    return updated;
  }

  assertCanCloseOrPromote(
    workId: string,
    action: 'close' | 'merge' | 'promote' | 'revise' | 'park_for_human' = 'close',
    options?: VerdictRecheckOption & { readonly requireVerified?: boolean },
  ): void {
    const rec = this.getRecord(workId);
    const isPromotingOrMerging = action === 'promote' || action === 'merge';

    if (rec.lockedByHumanAbort) {
      if (!isUserRecheckRequested(options)) {
        throw new TobiAdapterError(
          'VERIFICATION_ABORTED_BY_USER',
          `Cannot ${action} "${workId}": verification was explicitly aborted by a human and remains locked unless user_asked_recheck is true`,
          {
            details: {
              workId,
              action,
              state: rec.state,
              abortedAt: rec.abortedAt,
              abortReason: rec.abortReason,
            },
            retryable: false,
          },
        );
      }
      // R1-H2: user_asked_recheck unlocks re-verify or explicit close/revise/park,
      // but MUST NOT bypass verify_dispatch + claim_verdict for promote/merge.
      if (isPromotingOrMerging) {
        throw new TobiAdapterError(
          'VERIFICATION_CONCLUSION_NOT_RECORDED',
          `Cannot ${action} "${workId}": user_asked_recheck does not bypass verification; re-run verify_dispatch and claim_verdict(ev_id) with verdict "passed" first`,
          {
            details: { workId, action, state: rec.state },
            retryable: false,
          },
        );
      }
      return;
    }

    if (rec.state === 'pending_claim' || rec.state === 'transient_error') {
      throw new TobiAdapterError(
        'VERIFICATION_CONCLUSION_NOT_RECORDED',
        `Cannot ${action} "${workId}": verify_dispatch ran (state: ${rec.state}) but claim_verdict(ev_id) has not recorded the conclusion`,
        {
          details: { workId, action, state: rec.state, lastError: rec.lastError },
          retryable: false,
        },
      );
    }

    if (rec.state === 'claimed' && isPromotingOrMerging && rec.verdict !== 'passed') {
      throw new TobiAdapterError(
        'VERIFICATION_CONCLUSION_NOT_RECORDED',
        `Cannot ${action} "${workId}": claimed verdict is "${String(rec.verdict)}", not "passed" (choose "revise" or "park_for_human")`,
        {
          details: {
            workId,
            action,
            state: rec.state,
            verdict: rec.verdict,
            claimedEvId: rec.claimedEvId,
          },
          retryable: false,
        },
      );
    }

    if (rec.state === 'unverified' && (options?.requireVerified === true)) {
      throw new TobiAdapterError(
        'VERIFICATION_CONCLUSION_NOT_RECORDED',
        `Cannot ${action} "${workId}": verification is required before closing`,
        {
          details: { workId, action, state: rec.state },
          retryable: false,
        },
      );
    }
  }

  toJSON(): Record<string, VerdictGateRecord> {
    const out: Record<string, VerdictGateRecord> = {};
    for (const [workId, rec] of this.records.entries()) {
      out[workId] = { ...rec };
    }
    return out;
  }

  static fromJSON(
    data: Readonly<Record<string, VerdictGateRecord>>,
    persistence?: VerdictGatePersistence,
  ): VerdictGate {
    // R1-L4: hydrate from persistence first (if provided), then apply explicit data overlay.
    const gate = new VerdictGate(persistence ? { persistence } : undefined);
    for (const [workId, rec] of Object.entries(data)) {
      gate.records.set(workId, { ...rec });
    }
    gate.persist();
    return gate;
  }
}
