import type { OriginChannel } from './context.js';
import type { CollabDelta } from './collab.js';
import type { GlassBoxEvent } from './verify.js';

export type AdapterTier = 'native_seams' | 'basic_external';

export type AuthMode = 'byok_api' | 'subscription_oauth_pool2' | 'unknown';

export type WorkerAdapterId =
  | 'tobi-harness'
  | 'claude-code'
  | 'codex'
  | 'opencode-acp'
  | 'dsh';

export interface WorkerCapabilities {
  readonly tier: AdapterTier;
  readonly supportsEndOfBatchDelta: boolean;
  readonly supportsPreToolUseLock: boolean;
  readonly supportsGracefulCancel: boolean;
  readonly supportsCompactRestart: boolean;
  readonly supportsInlineSandboxCompute: boolean;
  readonly supportsStepGlassboxEvents: boolean;
  readonly supportsPtc: boolean;
  readonly authMode: AuthMode;
}

export interface SubscriptionAuthDisclosure {
  readonly authMode: AuthMode;
  readonly poolLabel?: string;
  readonly optInConfigMount: boolean;
  readonly configDirEnvVar?: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME';
  readonly poolWarning?: string;
}

export interface WorkerLaunchConfig {
  readonly workerId: string;
  readonly workId: string;
  readonly workspacePath: string;
  readonly sandboxContainerId?: string;
  readonly containerUid?: number;
  readonly disableInnerKernelSandbox: boolean;
  readonly model: string;
  readonly reasoningEffort?: string;
  readonly mcpEndpointUrl: string;
  readonly hookEndpointUrl?: string;
  readonly resumeSessionId?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly authDisclosure: SubscriptionAuthDisclosure;
  readonly originChannel?: OriginChannel;
  readonly timeoutMs?: number;
  readonly maxTokens?: number;
  readonly maxCostUsd?: number;
}

export interface WorkerTurnInput {
  readonly turnId: string;
  readonly userVerbatimPrompt: string;
  readonly decompositionGoal: string;
  readonly acceptanceCriteria: readonly string[];
  readonly pendingDeltas?: readonly CollabDelta[];
  readonly signal?: AbortSignal;
  readonly onGlassBoxEvent?: (event: GlassBoxEvent) => void;
}

export type WorkerTurnStatus =
  | 'completed'
  | 'compact_restart'
  | 'yielded'
  | 'cancelled'
  | 'respawn_required'
  | 'failed';

export interface WorkerTurnUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly reasoningTokens?: number;
  readonly cumulativeTotalCostUsd?: number;
  readonly turnDeltaCostUsd?: number;
}

export interface WorkerTurnResult {
  readonly workerId: string;
  readonly turnId: string;
  readonly sessionId: string;
  readonly status: WorkerTurnStatus;
  readonly finalText: string;
  readonly changedPaths: readonly string[];
  readonly usage: WorkerTurnUsage;
  readonly durationMs: number;
  readonly glassBoxEvents: readonly GlassBoxEvent[];
  readonly respawnReason?: ExternalRespawnReason;
  readonly progressSummary?: string;
  readonly error?: string;
}

export type ExternalRespawnReason =
  | 'breaking_contract_shift'
  | 'reversion_cascade'
  | 'ack_timeout'
  | 'delta_exceeds_15k'
  | 'no_resume_support'
  | 'cancel_timeout';

export interface WorkerHealthStatus {
  readonly alive: boolean;
  readonly sessionId?: string;
  readonly lastHeartbeatMs?: number;
  readonly pid?: number;
}

export interface TobiWorkerRuntime {
  readonly id: WorkerAdapterId;
  readonly capabilities: WorkerCapabilities;
  start(config: WorkerLaunchConfig): Promise<void>;
  runTurn(input: WorkerTurnInput): Promise<WorkerTurnResult>;
  injectDeltas(deltas: readonly CollabDelta[]): Promise<'queued' | 'injected' | 'respawn_required'>;
  cancel(reason: string, graceMs?: number): Promise<void>;
  checkpointAndRespawn?(reason: ExternalRespawnReason): Promise<{ readonly progressSummary: string }>;
  health(): Promise<WorkerHealthStatus>;
  dispose(): Promise<void>;
}
