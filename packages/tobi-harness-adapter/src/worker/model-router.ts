export const FLASH_MODELS = [
  'DeepSeek-V4.1-Flash',
  'M3.1-Flash',
  'Gemini Flash',
] as const;

export type FlashModelId = (typeof FLASH_MODELS)[number];

export const DEFAULT_FRONTIER_MODEL = 'M4' as const;

export const FLASH_FAILURE_PROMOTION_THRESHOLD = 2;
export const FLASH_MULTI_MODULE_ESCALATION_RATE_THRESHOLD = 0.3;
export const DEFAULT_MIN_SAMPLE_SIZE = 3;
export const UPSTREAM_SOFT_FORK_LOC_THRESHOLD = 250;

const FLASH_MODEL_SET = new Set<string>(FLASH_MODELS);

export type RevisitTriggerKind =
  | 'flash_to_frontier_auto_tighten'
  | 'soft_fork_decoupling';

export interface RevisitTriggerAlert {
  readonly kind: RevisitTriggerKind;
  readonly severity: 'warning' | 'critical';
  readonly metric: string;
  readonly observedValue: number;
  readonly threshold: number;
  readonly message: string;
  readonly triggeredAtMs: number;
}

export interface RouteRequest {
  readonly taskId: string;
  readonly isMultiModule: boolean;
  readonly verificationFailures: number;
  readonly preferredFlashModel?: FlashModelId;
  readonly requireFrontier?: boolean;
}

export interface RouteDecision {
  readonly taskId: string;
  readonly tier: 'flash' | 'frontier';
  readonly model: string;
  readonly promoted: boolean;
  readonly reason:
    | 'flash_default'
    | 'explicit_frontier'
    | 'verification_failure_promotion'
    | 'revisit_trigger_auto_tightened';
}

export interface MultiModuleTaskOutcome {
  readonly taskId: string;
  readonly model: string;
  readonly tier?: 'flash' | 'frontier';
  readonly isMultiModule: boolean;
  readonly firstPassVerifyRejected: boolean;
  readonly triggerEscalated: boolean;
}

export interface RouterMetrics {
  readonly multiModuleTotal: number;
  readonly multiModuleRejectedOrEscalated: number;
  readonly multiModuleFailureRate: number;
  readonly autoTightened: boolean;
  readonly lastUpstreamPatchLoc: number;
  readonly alerts: readonly RevisitTriggerAlert[];
}

export interface WorkerModelRouterOptions {
  readonly defaultFlashModel?: FlashModelId;
  readonly frontierModel?: string;
  readonly failurePromotionThreshold?: number;
  readonly escalationRateThreshold?: number;
  readonly minSampleSize?: number;
  readonly softForkLocThreshold?: number;
  readonly now?: () => number;
}

function isFlashOutcome(outcome: MultiModuleTaskOutcome): boolean {
  if (outcome.tier !== undefined) {
    return outcome.tier === 'flash';
  }
  return FLASH_MODEL_SET.has(outcome.model);
}

/**
 * Flash-first Worker model router with automatic frontier promotion and
 * Quantitative Revisit Trigger monitors:
 *  (a) Multi-module Flash first-pass rejection / trigger-escalation rate > 30%
 *      (once at least `minSampleSize` Flash multi-module outcomes are recorded)
 *      auto-tightens routing so cross-module nodes go straight to frontier.
 *  (b) Upstream patch LOC > 250 emits a deduplicated soft-fork decoupling alert.
 */
export class WorkerModelRouter {
  private readonly defaultFlashModel: FlashModelId;
  private readonly frontierModel: string;
  private readonly failurePromotionThreshold: number;
  private readonly escalationRateThreshold: number;
  private readonly minSampleSize: number;
  private readonly softForkLocThreshold: number;
  private readonly now: () => number;

  private readonly taskFailures = new Map<string, number>();
  private readonly multiModuleOutcomes: MultiModuleTaskOutcome[] = [];
  private readonly alerts: RevisitTriggerAlert[] = [];
  private autoTightened = false;
  private softForkAlertActive = false;
  private lastUpstreamPatchLoc = 0;

  constructor(options: WorkerModelRouterOptions = {}) {
    this.defaultFlashModel = options.defaultFlashModel ?? 'DeepSeek-V4.1-Flash';
    this.frontierModel = options.frontierModel ?? DEFAULT_FRONTIER_MODEL;
    this.failurePromotionThreshold =
      options.failurePromotionThreshold ?? FLASH_FAILURE_PROMOTION_THRESHOLD;
    this.escalationRateThreshold =
      options.escalationRateThreshold ?? FLASH_MULTI_MODULE_ESCALATION_RATE_THRESHOLD;
    this.minSampleSize = options.minSampleSize ?? DEFAULT_MIN_SAMPLE_SIZE;
    this.softForkLocThreshold = options.softForkLocThreshold ?? UPSTREAM_SOFT_FORK_LOC_THRESHOLD;
    this.now = options.now ?? (() => Date.now());
  }

  route(request: RouteRequest): RouteDecision {
    const recordedFailures = this.taskFailures.get(request.taskId) ?? 0;
    const failures = Math.max(request.verificationFailures, recordedFailures);

    if (request.requireFrontier) {
      return {
        taskId: request.taskId,
        tier: 'frontier',
        model: this.frontierModel,
        promoted: false,
        reason: 'explicit_frontier',
      };
    }

    if (failures >= this.failurePromotionThreshold) {
      return {
        taskId: request.taskId,
        tier: 'frontier',
        model: this.frontierModel,
        promoted: true,
        reason: 'verification_failure_promotion',
      };
    }

    if (request.isMultiModule && this.autoTightened) {
      return {
        taskId: request.taskId,
        tier: 'frontier',
        model: this.frontierModel,
        promoted: true,
        reason: 'revisit_trigger_auto_tightened',
      };
    }

    const flashModel = request.preferredFlashModel ?? this.defaultFlashModel;
    return {
      taskId: request.taskId,
      tier: 'flash',
      model: flashModel,
      promoted: false,
      reason: 'flash_default',
    };
  }

  recordVerificationFailure(taskId: string): number {
    const next = (this.taskFailures.get(taskId) ?? 0) + 1;
    this.taskFailures.set(taskId, next);
    return next;
  }

  getVerificationFailures(taskId: string): number {
    return this.taskFailures.get(taskId) ?? 0;
  }

  /**
   * Records a Flash task outcome for the Quantitative Revisit Trigger monitor.
   * Ignores frontier-tier outcomes so frontier failures never falsely tighten Flash routing.
   * Requires at least `minSampleSize` (default 3) multi-module Flash outcomes before flipping.
   */
  recordOutcome(outcome: MultiModuleTaskOutcome): RevisitTriggerAlert | null {
    if (!outcome.isMultiModule || !isFlashOutcome(outcome)) {
      return null;
    }
    this.multiModuleOutcomes.push(outcome);

    const total = this.multiModuleOutcomes.length;
    if (total < this.minSampleSize) {
      return null;
    }

    const bad = this.multiModuleOutcomes.filter(
      (o) => o.firstPassVerifyRejected || o.triggerEscalated,
    ).length;
    const rate = total > 0 ? bad / total : 0;

    if (rate > this.escalationRateThreshold && !this.autoTightened) {
      this.autoTightened = true;
      const alert: RevisitTriggerAlert = {
        kind: 'flash_to_frontier_auto_tighten',
        severity: 'warning',
        metric: 'flash_multi_module_rejection_or_escalation_rate',
        observedValue: rate,
        threshold: this.escalationRateThreshold,
        message: `Flash multi-module rejection/escalation rate ${(rate * 100).toFixed(1)}% exceeded ${(this.escalationRateThreshold * 100).toFixed(0)}% (n=${total}); auto-tightened router to assign cross-module nodes to frontier model ${this.frontierModel}.`,
        triggeredAtMs: this.now(),
      };
      this.alerts.push(alert);
      return alert;
    }
    return null;
  }

  /**
   * Checks upstream patch LOC against the 250 LOC soft-fork decoupling threshold.
   * Deduplicates alerts while LOC remains continuously above threshold; resets if LOC drops <= threshold.
   */
  checkUpstreamPatchBudget(patchLoc: number): RevisitTriggerAlert | null {
    this.lastUpstreamPatchLoc = patchLoc;
    if (patchLoc <= this.softForkLocThreshold) {
      this.softForkAlertActive = false;
      return null;
    }

    if (this.softForkAlertActive) {
      return null;
    }

    this.softForkAlertActive = true;
    const alert: RevisitTriggerAlert = {
      kind: 'soft_fork_decoupling',
      severity: 'critical',
      metric: 'upstream_patch_loc',
      observedValue: patchLoc,
      threshold: this.softForkLocThreshold,
      message: `Upstream patch LOC (${patchLoc}) exceeded soft-fork decoupling threshold (${this.softForkLocThreshold}); consider decoupling TobiHarnessAdapter onto standalone pi-mono + Tobi Turn Runner.`,
      triggeredAtMs: this.now(),
    };
    this.alerts.push(alert);
    return alert;
  }

  get isAutoTightened(): boolean {
    return this.autoTightened;
  }

  getMetrics(): RouterMetrics {
    const total = this.multiModuleOutcomes.length;
    const bad = this.multiModuleOutcomes.filter(
      (o) => o.firstPassVerifyRejected || o.triggerEscalated,
    ).length;
    return {
      multiModuleTotal: total,
      multiModuleRejectedOrEscalated: bad,
      multiModuleFailureRate: total > 0 ? bad / total : 0,
      autoTightened: this.autoTightened,
      lastUpstreamPatchLoc: this.lastUpstreamPatchLoc,
      alerts: [...this.alerts],
    };
  }
}
