export type WireProvider =
  | 'anthropic'
  | 'minimax'
  | 'openai-responses'
  | 'deepseek'
  | 'gemini';

export type WireRole = 'system' | 'user' | 'assistant' | 'tool';

export type WireContentBlock =
  | {
      readonly type: 'text';
      readonly text: string;
      readonly thoughtSignature?: string;
    }
  | {
      readonly type: 'thinking';
      readonly thinking: string;
      readonly signature?: string;
      readonly redacted?: boolean;
      readonly thinkingSignature?: string;
    }
  | {
      readonly type: 'reasoning_item';
      readonly id?: string;
      readonly encryptedContent?: string;
      readonly summary?: readonly string[];
      readonly raw: Readonly<Record<string, unknown>>;
    }
  | {
      readonly type: 'tool_call';
      readonly id: string;
      readonly name: string;
      readonly arguments: Readonly<Record<string, unknown>>;
      readonly thoughtSignature?: string;
    }
  | {
      readonly type: 'tool_result';
      readonly toolCallId: string;
      readonly toolName: string;
      readonly content: string;
      readonly isError?: boolean;
    };

export interface WireMessage {
  readonly role: WireRole;
  readonly provider?: WireProvider;
  readonly model?: string;
  readonly content: readonly WireContentBlock[];
  /** DeepSeek / OpenAI-compatible reasoning_content echoed on assistant/tool turns. */
  readonly reasoningContent?: string;
}

export interface WireTransportOptions {
  readonly provider: WireProvider;
  readonly model: string;
  readonly strictThoughtSignature: boolean;
  readonly enforceDeepSeekReasoningContent: boolean;
  readonly includeEncryptedReasoning: boolean;
}

export interface ToolSchemaEntry {
  readonly id: string;
  readonly serverGroup: string;
  readonly zhAliases: readonly string[];
  readonly enKeywords: readonly string[];
  readonly summary: string;
  readonly description?: string;
  readonly inputSchema?: Readonly<Record<string, unknown>>;
  readonly readOnly?: boolean;
  readonly requiresApproval?: boolean;
  readonly directOnly?: boolean;
}

export interface ToolSearchQuery {
  readonly query: string;
  readonly topK?: number;
  readonly serverGroup?: string;
  readonly readOnlyOnly?: boolean;
}

export interface ToolSearchResult {
  readonly tool: ToolSchemaEntry;
  readonly score: number;
  readonly matchedFields: readonly ('tool_id' | 'zh_aliases' | 'en_keywords' | 'server_group' | 'description')[];
}

export type PtcRole = 'worker' | 'chief';

export type PtcLockMode = 'read' | 'write' | 'exclusive';

export const PTC_DIRECT_ONLY_TOOLS = [
  'escalate',
  'spawn',
  'plugin',
  'tool_search',
  'collab_ack',
  'promote_to_swarm',
  'send_decision_cards',
  'claim_verdict',
] as const;

export type PtcDirectOnlyTool = (typeof PTC_DIRECT_ONLY_TOOLS)[number];

export interface PtcClockState {
  readonly perCallActiveBudgetMs: number;
  readonly batchActiveCpuBudgetMs: number;
  readonly activeElapsedMs: number;
  readonly approvalHoldTtlMs: number;
  readonly pausedElapsedMs: number;
  readonly isPausedForApproval: boolean;
  readonly pausedStartedAtMs?: number;
}

export interface PtcExecutionRequest {
  readonly code: string;
  readonly role: PtcRole;
  readonly recursionDepth: number;
  readonly memoryLimitBytes?: number;
  readonly maxStackSizeBytes?: number;
  readonly maxBytecodeOps?: number;
  readonly perCallActiveBudgetMs?: number;
  readonly batchActiveCpuBudgetMs?: number;
  readonly approvalHoldTtlMs?: number;
  readonly outputCapBytes?: number;
  readonly signal?: AbortSignal;
}

export interface PtcExecutionResult {
  readonly ok: boolean;
  readonly role: PtcRole;
  readonly rawOutput: string;
  /** Wrapped in `<org_ptc_result trust="untrusted_data">` when `role === 'chief'`. */
  readonly wrappedOutput: string;
  readonly truncated: boolean;
  readonly archivePointer?: string;
  readonly toolCallsExecuted: number;
  readonly clock: PtcClockState;
  readonly error?: {
    readonly code: string;
    readonly message: string;
  };
}
