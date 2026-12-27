export type TobiAdapterErrorCode =
  | 'COORDINATOR_TOOL_FORBIDDEN'
  | 'VERIFICATION_CONCLUSION_NOT_RECORDED'
  | 'VERIFICATION_ABORTED_BY_USER'
  | 'PTC_RECURSION_FORBIDDEN'
  | 'PTC_CONCURRENT_APPROVAL_FORBIDDEN'
  | 'PTC_DIRECT_ONLY_TOOL_FORBIDDEN'
  | 'PTC_MEMORY_LIMIT_EXCEEDED'
  | 'PTC_CPU_BUDGET_EXCEEDED'
  | 'PTC_OUTPUT_CAP_EXCEEDED'
  | 'PTC_INVALID_CODE'
  | 'PLUGIN_NAMESPACE_FORBIDDEN'
  | 'PLUGIN_APPROVAL_REQUIRED'
  | 'PLUGIN_HASH_MISMATCH'
  | 'SANDBOX_PATH_ESCAPE'
  | 'SANDBOX_PRECONDITION_FAILED'
  | 'SANDBOX_RPC_ERROR'
  | 'SANDBOX_UNAVAILABLE'
  | 'SANDBOX_TIMEOUT'
  | 'SANDBOX_CANCELLED'
  | 'SANDBOX_POLICY_DENIED'
  | 'CONTRACT_ACK_REQUIRED'
  | 'COMPACT_RESTART_REQUIRED'
  | 'POLICY_DENIED'
  | 'POLICY_ASK_REQUIRED'
  | 'MODEL_PRESET_INVALID'
  | 'WIRE_THOUGHT_SIGNATURE_MISSING'
  | 'WIRE_REASONING_CONTENT_MISSING'
  | 'HOOK_ORDER_VIOLATION'
  | 'REWIND_JOURNAL_CONFLICT'
  | 'CHANNEL_ROUTING_AMBIGUOUS'
  | 'ADAPTER_CAPABILITY_UNSUPPORTED'
  | 'COST_BUDGET_EXCEEDED'
  | 'INTERNAL_ERROR';

/** Exact RPC error codes shared with `tobi-sandbox` (`agentd/2`). */
export const SANDBOX_RPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  UNAVAILABLE: -32030,
  SWITCH_FORBIDDEN: -32031,
  ENV_UNTRUSTED: -32032,
  POLICY_DENIED: -32033,
  CAPABILITY_UNSUPPORTED: -32034,
  NOT_FOUND: -32035,
  CAPACITY_EXCEEDED: -32036,
  COOLDOWN: -32037,
  PATH_ESCAPE: -32038,
  PRECONDITION_FAILED: -32039,
  TIMEOUT: -32040,
  CONFLICT: -32041,
  TRANSPORT_ERROR: -32042,
  CANCELLED: -32043,
} as const;

export type SandboxRpcErrorCode =
  (typeof SANDBOX_RPC_ERROR_CODES)[keyof typeof SANDBOX_RPC_ERROR_CODES];

export interface TobiAdapterErrorOptions {
  readonly cause?: unknown;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly retryable?: boolean;
  readonly rpcCode?: number;
}

export class TobiAdapterError extends Error {
  override readonly name = 'TobiAdapterError';
  readonly code: TobiAdapterErrorCode;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly retryable: boolean;
  readonly rpcCode?: number;

  constructor(code: TobiAdapterErrorCode, message: string, options: TobiAdapterErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.code = code;
    this.details = options.details;
    this.retryable = options.retryable ?? false;
    this.rpcCode = options.rpcCode;
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.rpcCode !== undefined ? { rpcCode: this.rpcCode } : {}),
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

export function isTobiAdapterError(
  value: unknown,
  code?: TobiAdapterErrorCode,
): value is TobiAdapterError {
  if (!(value instanceof TobiAdapterError)) return false;
  return code === undefined || value.code === code;
}
