import type {
  ProducerAuthorship,
  TurnLifecycleEvent,
  TurnWakeKind,
} from '../types/context.js';

/** Wake kinds eligible to complete with `silent: true` when no user input or text occurs. */
export const SYSTEM_SILENT_ELIGIBLE_WAKES: ReadonlySet<TurnWakeKind> =
  new Set<TurnWakeKind>([
    'task_report',
    'ingest',
    'cron',
    'background_task',
  ]);

/** Wake kinds that satisfy `importantUpdate === true` for outbound notifications. */
export const IMPORTANT_UPDATE_WAKES: ReadonlySet<TurnWakeKind> =
  new Set<TurnWakeKind>([
    'task_report',
    'cron',
    'self_reminder',
    'background_task',
    'tamper_detected',
    'escalate_human',
    'ask_user_timeout',
  ]);

export interface EvaluateTurnLifecycleInput {
  readonly turnId: string;
  readonly sessionId: string;
  readonly wake: TurnWakeKind;
  readonly authorship: ProducerAuthorship;
  readonly consumedUserInput: boolean;
  /** True when an `ask_user` deadline auto-pick (`auto_selected: true`) triggered this turn. */
  readonly autoSelectedTimeout?: boolean;
  readonly visibleAssistantText: string;
  /** Optional explicit escalation/tamper override for `importantUpdate`. */
  readonly importantUpdateOverride?: boolean;
  readonly originChannel?: TurnLifecycleEvent['originChannel'];
  readonly timestampMs?: number;
}

export function isSystemSilentEligibleWake(wake: TurnWakeKind): boolean {
  return SYSTEM_SILENT_ELIGIBLE_WAKES.has(wake);
}

export function isImportantUpdateWake(wake: TurnWakeKind): boolean {
  return IMPORTANT_UPDATE_WAKES.has(wake);
}

/**
 * Evaluates Chief turn silence and outbound notification policy:
 * - System-woken turns (`task_report`, `ingest`, `cron`, `background_task`) with
 *   no user input (explicitly NOT silent when `ask_user` deadline `auto_selected: true`
 *   fired!) and zero visible assistant text complete with `silent: true`.
 * - Outbound notifications fire ONLY when `importantUpdate` is true (`task_report`,
 *   `cron`, `self_reminder`, `background_task`, `tamper_detected`, `ESCALATE_HUMAN`)
 *   AND visible assistant text is non-empty.
 */
export function evaluateTurnLifecycle(
  input: EvaluateTurnLifecycleInput,
): TurnLifecycleEvent {
  const autoSelectedTimeout = input.autoSelectedTimeout === true;
  const hasVisibleText = input.visibleAssistantText.trim().length > 0;
  const importantUpdate =
    input.importantUpdateOverride === true || isImportantUpdateWake(input.wake);

  const isSystemWoken = isSystemSilentEligibleWake(input.wake);
  const silent =
    isSystemWoken &&
    !input.consumedUserInput &&
    !autoSelectedTimeout &&
    !hasVisibleText;

  const shouldNotify = importantUpdate && hasVisibleText;

  return {
    turnId: input.turnId,
    sessionId: input.sessionId,
    wake: input.wake,
    authorship: input.authorship,
    consumedUserInput: input.consumedUserInput,
    autoSelectedTimeout,
    visibleAssistantText: input.visibleAssistantText,
    importantUpdate,
    silent,
    shouldNotify,
    ...(input.originChannel !== undefined
      ? { originChannel: input.originChannel }
      : {}),
    timestampMs: input.timestampMs ?? Date.now(),
  };
}

export function shouldSuppressNotification(event: TurnLifecycleEvent): boolean {
  return event.silent || !event.shouldNotify;
}
