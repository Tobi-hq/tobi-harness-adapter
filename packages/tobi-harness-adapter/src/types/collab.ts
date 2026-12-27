import type { OriginChannel, ProducerAuthorship } from './context.js';

export type CollabDeltaKind =
  | 'CONTRACT_UPDATE'
  | 'CONTRACT_PROPOSE'
  | 'PEER_DISCOVERY'
  | 'ESCALATE_HUMAN'
  | 'REVERSION_CASCADE'
  | 'DECISION_PINNED';

export interface CollabDelta {
  readonly id: string;
  readonly seq: number;
  readonly kind: CollabDeltaKind;
  readonly contractId?: string;
  readonly version?: number;
  readonly breaking: boolean;
  readonly trust: 'harness' | 'untrusted';
  readonly summary: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly estimatedTokens: number;
  readonly requiresAck: boolean;
  readonly createdAt: string;
}

export interface ContractUpdate {
  readonly contractId: string;
  readonly version: number;
  readonly previousVersion?: number;
  readonly breaking: boolean;
  readonly pinnedBy: 'human' | 'auto';
  readonly body: string;
  readonly affectedPaths: readonly string[];
  readonly updatedAt: string;
}

export interface AckReceipt {
  readonly contractId: string;
  readonly version: number;
  readonly workerId: string;
  readonly acknowledgedAt: string;
}

export interface PeerDiscovery {
  readonly id: string;
  readonly fromWorkerId: string;
  readonly scopePaths: readonly string[];
  readonly summary: string;
  readonly evidenceRef?: string;
  readonly trust: 'untrusted';
  readonly createdAt: string;
}

export type EscalationTriggerReason =
  | 'missing_contract_import'
  | 'protected_path_failure'
  | 'consecutive_test_regressions'
  | 'ambiguous_spec'
  | 'delta_ack_exhausted'
  | 'manual';

export interface EscalationRecord {
  readonly id: string;
  readonly workId: string;
  readonly workerId: string;
  readonly reason: EscalationTriggerReason;
  readonly summary: string;
  readonly details: Readonly<Record<string, unknown>>;
  readonly requiresHuman: boolean;
  readonly originChannel?: OriginChannel;
  readonly deliveryId?: string;
  readonly createdAt: string;
}

export interface ReversionCascade {
  readonly id: string;
  readonly rootRevs: readonly string[];
  readonly affectedWorkIds: readonly string[];
  readonly affectedContracts: readonly string[];
  readonly summary: string;
  readonly createdAt: string;
}

export interface IngestWatermark {
  readonly oplogInode: number | string;
  readonly byteOffset: number;
  readonly lastEventId: string | null;
  readonly updatedAt?: string;
}

export interface DecisionRecord {
  readonly id: string;
  readonly status: 'pending' | 'active' | 'superseded' | 'reverted';
  readonly scope: {
    readonly alwaysInject?: boolean;
    readonly paths: readonly string[];
    readonly tags: readonly string[];
  };
  readonly decision: string;
  readonly why: string;
  readonly pinnedBy: 'human' | null;
  readonly pinnedFields?: readonly string[];
  readonly anchorRev: string;
  readonly derivedFrom: readonly string[];
  readonly taint?: {
    readonly state: 'stale_dependency' | 'conflict_with_undo';
    readonly rootRevs: readonly string[];
    readonly via: readonly string[];
    readonly directRevertedRevs?: readonly string[];
  } | null;
  readonly supersedes: string | null;
  readonly supersededBy: string | null;
  readonly createdAt: string;
}

export interface WorkDispatchInput {
  readonly workId: string;
  readonly workerId: string;
  readonly userVerbatimPrompt: string;
  readonly decompositionGoal: string;
  readonly acceptanceCriteria: readonly string[];
  readonly scopedPaths: readonly string[];
  readonly contractIds: readonly string[];
  readonly modelTier: 'flash' | 'frontier';
  readonly originChannel?: OriginChannel;
  readonly maxCostUsd?: number;
}

export interface WorkReport {
  readonly workId: string;
  readonly workerId: string;
  readonly status: 'completed' | 'blocked' | 'escalated' | 'failed';
  readonly summary: string;
  readonly rawOutput: string;
  readonly changedPaths: readonly string[];
  readonly testResults?: {
    readonly passed: number;
    readonly failed: number;
    readonly consecutiveRegressions: number;
  };
  readonly escalation?: EscalationRecord;
  readonly archivePointer?: string;
  readonly createdAt: string;
}

export interface HistoryMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant' | 'toolResult' | 'custom';
  readonly content: string;
  readonly authorship?: ProducerAuthorship;
  readonly customType?: string;
  readonly display?: boolean;
  readonly turnId?: string;
  readonly toolCallId?: string;
  readonly timestampMs: number;
  readonly hidden?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface HistoryProjection {
  readonly sessionId: string;
  readonly rev: number;
  readonly messages: readonly HistoryMessage[];
  readonly visibleMessages: readonly HistoryMessage[];
  readonly toolCallIds: readonly string[];
  readonly compactedUpToIndex: number;
}

export type RewindJournalPhase =
  | 'prepared'
  | 'history_committed'
  | 'fs_committed'
  | 'committed'
  | 'compensating'
  | 'compensated'
  | 'failed';

export interface RewindJournalEntry {
  readonly txId: string;
  readonly sessionId: string;
  readonly operation: 'rewind' | 'fork';
  readonly phase: RewindJournalPhase;
  readonly targetMessageId: string;
  readonly sourceRev: string;
  readonly targetRev?: string;
  readonly tobifsOpId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly error?: string;
}

export interface PromotionTrigger {
  readonly shouldPromote: boolean;
  readonly reason?: 'disjoint_subtrees' | 'context_parallel_slices';
  readonly moduleSubtrees: readonly string[];
  readonly estimatedTokens: number;
  readonly parallelizableSlices: number;
}
