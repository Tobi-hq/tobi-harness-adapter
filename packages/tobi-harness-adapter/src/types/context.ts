export type ProducerAuthorship =
  | 'typed'
  | 'questionnaire_answer'
  | 'system'
  | 'report';

export type SteerOutcome =
  | 'preempted'
  | 'merged'
  | 'waited'
  | 'preempt_failed'
  | 'handed_back'
  | 'turn_ended';

export interface SteerRecord {
  readonly id: string;
  readonly outcome: SteerOutcome;
  readonly text: string;
  readonly receivedAtMs: number;
  readonly pickedUpAtMs?: number;
  readonly pickupLatencyMs?: number;
  readonly authorship: ProducerAuthorship;
}

export interface OriginChannel {
  readonly kind: 'desktop' | 'im';
  readonly provider?: string;
  readonly chatId?: string;
  readonly threadId?: string;
  readonly sourceMessageId?: string;
  readonly taskTitle?: string;
  readonly continuedFromTurnId?: string;
}

export interface ChannelRoutingResult {
  readonly destination: 'desktop' | 'im';
  readonly chatId?: string;
  readonly threadId?: string;
  readonly quoteSourceMessageId?: string;
  readonly failedClosedToDesktop: boolean;
  readonly reason: string;
}

export type TurnWakeKind =
  | 'user'
  | 'task_report'
  | 'ingest'
  | 'cron'
  | 'self_reminder'
  | 'background_task'
  | 'tamper_detected'
  | 'escalate_human'
  | 'ask_user_timeout';

export interface TurnLifecycleEvent {
  readonly turnId: string;
  readonly sessionId: string;
  readonly wake: TurnWakeKind;
  readonly authorship: ProducerAuthorship;
  readonly consumedUserInput: boolean;
  readonly autoSelectedTimeout: boolean;
  readonly visibleAssistantText: string;
  readonly importantUpdate: boolean;
  readonly silent: boolean;
  readonly shouldNotify: boolean;
  readonly originChannel?: OriginChannel;
  readonly timestampMs: number;
}

export interface CompactionWatermark {
  readonly baseHistoryRev: number;
  readonly cutIndex: number;
  readonly collabLedgerWatermark: number;
  readonly createdAtMs: number;
}

export interface CompactionSnapshot {
  readonly snapshotId: string;
  readonly sessionId: string;
  readonly watermark: CompactionWatermark;
  readonly summaryText: string;
  readonly discussedItems: readonly string[];
  readonly decidedItems: readonly string[];
  readonly openQuestions: readonly string[];
  readonly pinnedRulesTokens: number;
  readonly openQuestionsTokens: number;
}

export interface CompactionCommitResult {
  readonly committed: boolean;
  readonly reason?: 'rev_conflict' | 'cut_invalidated' | 'rewind_occurred';
  readonly newHistoryRev?: number;
  readonly retainedTailCount: number;
  readonly injectedDeltaCount: number;
}

export interface DeliveryRecord {
  readonly deliveryId: string;
  readonly cardId: string;
  readonly kind: 'decision_card' | 'morning_brief' | 'escalation';
  readonly createdAt: string;
  readonly deliveredAt: string | null;
  readonly channel?: OriginChannel;
}

export interface DecisionCard {
  readonly id: string;
  readonly deliveryId: string;
  readonly title: string;
  readonly summary: string;
  readonly options: readonly {
    readonly id: string;
    readonly label: string;
    readonly consequence: string;
  }[];
  readonly status: 'open' | 'answered' | 'dismissed' | 'expired';
  readonly autoSelected?: boolean;
  readonly selectedOptionId?: string;
  readonly deadlineAt?: string;
  readonly createdAt: string;
  readonly deliveredAt: string | null;
  readonly originChannel?: OriginChannel;
}

export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh';

export interface ModelPreset {
  readonly id: string;
  readonly provider: string;
  readonly model: string;
  readonly role: 'chief' | 'worker' | 'scout' | 'verifier';
  readonly effort: ReasoningEffort;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly supportedEfforts: readonly ReasoningEffort[];
  readonly supportedContextWindows: readonly number[];
  readonly fellBackFrom?: {
    readonly effort?: string;
    readonly contextWindow?: number;
    readonly reason: string;
  };
}

export interface SkillEntry {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly path: string;
  readonly lastUsedAtMs?: number;
  readonly usageCount30d: number;
  readonly decayedScore: number;
  readonly estimatedTokens: number;
}

export interface FrozenPrefix {
  readonly windowId: string;
  readonly hash: string;
  readonly personaPrompt: string;
  readonly mapSummary: string;
  readonly pinnedAdrs: string;
  readonly toolCatalogBlock: string;
  readonly skillsBlock: string;
  readonly estimatedTokens: number;
  readonly frozenAtMs: number;
}

export type StatusBlockPriority = 1 | 2 | 3;

export interface StatusBlockItem {
  readonly priority: StatusBlockPriority;
  readonly kind:
    | 'escalate_human'
    | 'tamper_detected'
    | 'proven_failure'
    | 'contract_propose'
    | 'worker_completion'
    | 'running_counter';
  readonly id: string;
  readonly summary: string;
  readonly estimatedTokens: number;
  readonly archivePointer?: string;
}

export interface StatusBlock {
  readonly generatedAtMs: number;
  readonly items: readonly StatusBlockItem[];
  readonly rendered: string;
  readonly totalTokens: number;
  readonly throttledCount: number;
}

export interface ReportSlice {
  readonly truncated: boolean;
  readonly originalTokens: number;
  readonly slicedTokens: number;
  readonly head: string;
  readonly errorFrames: string;
  readonly tail: string;
  readonly combined: string;
  readonly archivePointer?: string;
}
