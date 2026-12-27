export type PolicyAction = 'DENY' | 'ASK' | 'ALLOW';

export type PolicyTarget = 'path' | 'egress' | 'secret' | 'tool';

export interface PolicyRule {
  readonly action: PolicyAction;
  readonly target: PolicyTarget;
  readonly pattern: string;
  readonly reason: string;
}

export interface PolicyProfile {
  readonly schemaVersion: 2;
  readonly precedence: 'DENY > ASK > ALLOW';
  readonly protectedPaths: readonly string[];
  readonly secretFiles: readonly string[];
  readonly forbiddenEgress: readonly string[];
  readonly rules: readonly PolicyRule[];
  readonly generatedAt: string;
}

export type VerifyTier = 'fast' | 'standard' | 'milestone';

export type VerifyVerdict =
  | 'passed'
  | 'failed'
  | 'tamper_detected'
  | 'disputed_spec'
  | 'error';

export type OrdinalEvidenceLevel =
  | 'L0_UNVERIFIED_GREEN'
  | 'L1_WITNESS_VERIFIED'
  | 'L2_CRITIC_CLEAN'
  | 'L3_FALSIFICATION_CLEAN'
  | 'L3_FALSIFICATION_EXECUTED';

export type RoutingDecision =
  | 'auto_promote'
  | 'human_spot_check'
  | 'human_required'
  | 'disputed_spec';

export interface VerifyBundle {
  readonly schemaVersion: 2;
  readonly id: string;
  readonly workId: string;
  readonly baseRev: string;
  readonly anchorRev: string;
  readonly tier: VerifyTier;
  readonly sandboxDriver: string;
  readonly verdict: VerifyVerdict;
  readonly evidenceLevel: OrdinalEvidenceLevel;
  readonly calibratedProbability: number;
  readonly rawScore?: number;
  readonly calibrationEvent?: 'pass_valid' | (string & {});
  readonly routing: RoutingDecision;
  readonly tamperRadar: {
    readonly status: string;
    readonly diffLineCoveragePct: number;
    readonly hits: readonly string[];
    readonly exemptedHits?: readonly string[];
  };
  readonly probes: readonly {
    readonly id: string;
    readonly passed: boolean;
    readonly summary?: string;
    readonly kind?: string;
    readonly durationMs?: number;
    readonly witnessPath?: string;
  }[];
  readonly critic?: {
    readonly enabled: boolean;
    readonly mode: string;
    readonly models: readonly string[];
    readonly diversity: number;
    readonly costUsd: number;
    readonly budgetCapUsd: number;
    readonly findings: readonly string[];
    readonly findingDetails?: readonly Readonly<Record<string, unknown>>[];
    readonly completionStatus?: string;
  };
  readonly holdoutBudget?: {
    readonly queriesUsed: number;
    readonly maxQueries: number;
    readonly exhausted?: boolean;
  };
  readonly policyAudit?: {
    readonly clean: boolean;
    readonly violations: readonly string[];
  };
  readonly ach?: Readonly<Record<string, unknown>>;
  readonly revisitTriggers?: readonly string[];
  readonly createdAt: string;
  readonly dsseSignature?: string;
}

export type VerdictState =
  | 'unverified'
  | 'pending_claim'
  | 'claimed'
  | 'aborted_by_user'
  | 'transient_error';

export interface ClaimVerdictResult {
  readonly evId: string;
  readonly workId: string;
  readonly state: VerdictState;
  readonly verdict: VerifyVerdict;
  readonly routing: RoutingDecision;
  readonly evidenceLevel: OrdinalEvidenceLevel;
  readonly claimedAt: string;
  readonly autoClosed: false;
  readonly availableActions: readonly ('promote' | 'revise' | 'park_for_human')[];
}

export type GlassBoxEventKind =
  | 'turn_start'
  | 'turn_end'
  | 'llm_request'
  | 'llm_response'
  | 'tool_call_start'
  | 'tool_call_end'
  | 'ptc_start'
  | 'ptc_end'
  | 'policy_decision'
  | 'contract_delta'
  | 'contract_ack'
  | 'compact_restart'
  | 'steer'
  | 'verdict_claimed'
  | 'error';

export interface GlassBoxEvent {
  readonly id: string;
  readonly kind: GlassBoxEventKind;
  readonly sessionId: string;
  readonly workerId?: string;
  readonly turnId?: string;
  readonly toolName?: string;
  readonly summary: string;
  readonly durationMs?: number;
  readonly tokens?: number;
  readonly costUsd?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly timestampMs: number;
}

export type PluginApprovalStatus =
  | 'pending_scan'
  | 'scan_failed'
  | 'awaiting_approval'
  | 'approved'
  | 'rejected'
  | 'revoked';

export interface AgentPluginManifest {
  readonly name: string;
  readonly version: string;
  readonly entrypoint: string;
  readonly manifestSha256: string;
  readonly codeSha256: string;
  readonly executionTarget: 'tobi-sandbox' | 'wasm-zero-cap';
  readonly requestedCapabilities: readonly string[];
  readonly description: string;
  readonly authorWorkerId?: string;
}

export interface PluginScanResult {
  readonly clean: boolean;
  readonly findings: readonly {
    readonly severity: 'low' | 'medium' | 'high' | 'critical';
    readonly rule: string;
    readonly message: string;
  }[];
  readonly scannedAt: string;
}
