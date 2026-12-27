import { TobiAdapterError } from '../types/errors.js';

export const COORDINATOR_TOOL_ALLOWLIST = [
  'work_dispatch',
  'work_cancel',
  'contract_approve',
  'tobifs_merge',
  'verify_dispatch',
  'claim_verdict',
  'send_decision_cards',
  'spawn_frontier_scout',
  'run_org_code',
  'read_archived_transcript',
] as const;

export type CoordinatorAllowedTool = (typeof COORDINATOR_TOOL_ALLOWLIST)[number];

const ALLOWLIST_SET: ReadonlySet<string> = new Set<string>(COORDINATOR_TOOL_ALLOWLIST);

export type CoordinatorToolInvocationSource = 'direct' | 'run_org_code';

export type ForbiddenToolCategory =
  | 'shell'
  | 'file_write'
  | 'browser'
  | 'gui'
  | 'other';

export interface CoordinatorToolCall {
  readonly toolName: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly source: CoordinatorToolInvocationSource;
}

export interface CoordinatorToolRefusal {
  readonly ok: false;
  readonly allowed: false;
  readonly code: 'COORDINATOR_TOOL_FORBIDDEN';
  readonly toolName: string;
  readonly source: CoordinatorToolInvocationSource;
  readonly category: ForbiddenToolCategory;
  readonly reason: string;
  readonly allowedTools: readonly CoordinatorAllowedTool[];
}

export interface CoordinatorToolGuardOptions {
  /**
   * `'throw'` (default) throws `TobiAdapterError('COORDINATOR_TOOL_FORBIDDEN', ...)`.
   * `'refusal'` returns a structured `CoordinatorToolRefusal` object instead.
   */
  readonly onForbidden?: 'throw' | 'refusal';
  readonly onRefusal?: (refusal: CoordinatorToolRefusal) => void;
}

const SHELL_PATTERN = /(?:^|[_.:/-])(bash|sh|zsh|shell|exec|spawn_process|cmd|powershell|terminal|pty|command)(?:$|[_.:/-])/i;
const FILE_WRITE_PATTERN = /(?:^|[_.:/-])(write|edit|patch|apply_patch|unlink|delete|remove|rm|mkdir|rmdir|rename|mv|cp|copy|chmod|chown|truncate|append|create_file|save_file|write_file|replace_in_file|writeCAS|writeBegin|writeChunk|writeCommit)(?:$|[_.:/-])/i;
const BROWSER_PATTERN = /(?:^|[_.:/-])(browser|playwright|puppeteer|chromium|navigate|click|type_text|fill_form|screenshot|dom_mutate|run_script)(?:$|[_.:/-])/i;
const GUI_PATTERN = /(?:^|[_.:/-])(gui|computer|computer_batch|mouse|keyboard|desktop|ax|accessibility|window_control|screen_click|drag|scroll)(?:$|[_.:/-])/i;

export function classifyForbiddenTool(toolName: string): ForbiddenToolCategory {
  const normalized = toolName.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  if (SHELL_PATTERN.test(normalized)) return 'shell';
  if (FILE_WRITE_PATTERN.test(normalized)) return 'file_write';
  if (BROWSER_PATTERN.test(normalized)) return 'browser';
  if (GUI_PATTERN.test(normalized)) return 'gui';
  return 'other';
}

export function isAllowedCoordinatorTool(toolName: string): toolName is CoordinatorAllowedTool {
  if (typeof toolName !== 'string') return false;
  return ALLOWLIST_SET.has(toolName);
}

export function createCoordinatorToolRefusal(
  toolName: string,
  source: CoordinatorToolInvocationSource,
): CoordinatorToolRefusal {
  const normalized = typeof toolName === 'string' ? toolName : String(toolName);
  const category = classifyForbiddenTool(normalized);
  const reason =
    normalized.length === 0
      ? `Chief of Staff rejected empty tool name via ${source}`
      : `Chief of Staff is forbidden from invoking "${normalized}" (category: ${category}, source: ${source})`;

  return {
    ok: false,
    allowed: false,
    code: 'COORDINATOR_TOOL_FORBIDDEN',
    toolName: normalized,
    source,
    category,
    reason,
    allowedTools: COORDINATOR_TOOL_ALLOWLIST,
  };
}

export function assertCoordinatorToolAllowed(
  toolName: string,
  source: CoordinatorToolInvocationSource,
  onRefusal?: (refusal: CoordinatorToolRefusal) => void,
): asserts toolName is CoordinatorAllowedTool {
  if (isAllowedCoordinatorTool(toolName)) {
    return;
  }
  const refusal = createCoordinatorToolRefusal(toolName, source);
  onRefusal?.(refusal);
  throw new TobiAdapterError('COORDINATOR_TOOL_FORBIDDEN', refusal.reason, {
    details: {
      toolName: refusal.toolName,
      source: refusal.source,
      category: refusal.category,
      allowedTools: refusal.allowedTools,
    },
    retryable: false,
  });
}

export function isCoordinatorToolRefusal(value: unknown): value is CoordinatorToolRefusal {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record['ok'] === false &&
    record['allowed'] === false &&
    record['code'] === 'COORDINATOR_TOOL_FORBIDDEN'
  );
}

/**
 * Executor-level allowlist guard shared identically by direct calls and `run_org_code`.
 * Rejects any shell, file-write, browser, GUI, or non-allowlisted tool BEFORE it
 * ever reaches the underlying adapter executor.
 */
export function withCoordinatorToolGuard<TResult>(
  executor: (call: CoordinatorToolCall) => Promise<TResult> | TResult,
  options: CoordinatorToolGuardOptions & { readonly onForbidden: 'refusal' },
): (call: CoordinatorToolCall) => Promise<TResult | CoordinatorToolRefusal>;
export function withCoordinatorToolGuard<TResult>(
  executor: (call: CoordinatorToolCall) => Promise<TResult> | TResult,
  options?: CoordinatorToolGuardOptions,
): (call: CoordinatorToolCall) => Promise<TResult>;
export function withCoordinatorToolGuard<TResult>(
  executor: (call: CoordinatorToolCall) => Promise<TResult> | TResult,
  options: CoordinatorToolGuardOptions = {},
): (call: CoordinatorToolCall) => Promise<TResult | CoordinatorToolRefusal> {
  const mode = options.onForbidden ?? 'throw';

  return async (call: CoordinatorToolCall): Promise<TResult | CoordinatorToolRefusal> => {
    if (!isAllowedCoordinatorTool(call.toolName)) {
      const refusal = createCoordinatorToolRefusal(call.toolName, call.source);
      options.onRefusal?.(refusal);
      if (mode === 'refusal') {
        return refusal;
      }
      throw new TobiAdapterError('COORDINATOR_TOOL_FORBIDDEN', refusal.reason, {
        details: {
          toolName: refusal.toolName,
          source: refusal.source,
          category: refusal.category,
          allowedTools: refusal.allowedTools,
        },
        retryable: false,
      });
    }
    return executor(call);
  };
}
