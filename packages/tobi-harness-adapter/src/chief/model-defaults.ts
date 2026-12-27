import type { ModelPreset, ReasoningEffort } from '../types/context.js';

export const VALID_REASONING_EFFORTS: readonly ReasoningEffort[] = [
  'low',
  'medium',
  'high',
  'xhigh',
] as const;

export const DEFAULT_ROLE_EFFORT_ORDER: Readonly<
  Record<ModelPreset['role'], readonly ReasoningEffort[]>
> = {
  chief: ['medium', 'low', 'high', 'xhigh'],
  worker: ['high', 'xhigh', 'medium', 'low'],
  scout: ['medium', 'low', 'high', 'xhigh'],
  verifier: ['high', 'xhigh', 'medium', 'low'],
};

export interface ModelCatalogEntry {
  readonly id: string;
  readonly provider: string;
  readonly model: string;
  readonly tier: 'frontier' | 'flash';
  readonly supportedEfforts: readonly ReasoningEffort[];
  readonly supportedContextWindows: readonly number[];
  readonly defaultEffort?: ReasoningEffort;
  readonly defaultContextWindow?: number;
  readonly maxOutputTokens: number;
}

export interface ResolveModelPresetInput {
  readonly id?: string;
  readonly role: ModelPreset['role'];
  readonly catalogEntry: ModelCatalogEntry;
  readonly requestedEffort?: string;
  readonly requestedContextWindow?: number;
  readonly maxOutputTokens?: number;
}

export interface EffortValidationResult {
  readonly valid: boolean;
  readonly effort?: ReasoningEffort;
  readonly reason?: string;
}

export interface ContextWindowValidationResult {
  readonly valid: boolean;
  readonly contextWindow?: number;
  readonly reason?: string;
}

const VALID_EFFORT_SET = new Set<string>(VALID_REASONING_EFFORTS);

/**
 * Explicitly rejects `"default"` as an invalid non-level, along with any value
 * not declared in the model's supported reasoning efforts.
 */
export function isInvalidEffortLiteral(value: unknown): boolean {
  if (typeof value !== 'string') return true;
  const normalized = value.trim().toLowerCase();
  if (normalized.length === 0 || normalized === 'default') return true;
  return !VALID_EFFORT_SET.has(normalized);
}

export function validateReasoningEffort(
  requestedEffort: string | undefined,
  supportedEfforts: readonly ReasoningEffort[],
): EffortValidationResult {
  if (requestedEffort === undefined) {
    return { valid: false, reason: 'effort_not_specified' };
  }
  const normalized = requestedEffort.trim().toLowerCase();
  if (normalized === 'default') {
    return {
      valid: false,
      reason: 'effort_"default"_is_not_a_valid_reasoning_level',
    };
  }
  if (!VALID_EFFORT_SET.has(normalized)) {
    return {
      valid: false,
      reason: `effort_"${requestedEffort}"_is_unknown`,
    };
  }
  const typed = normalized as ReasoningEffort;
  if (!supportedEfforts.includes(typed)) {
    return {
      valid: false,
      reason: `effort_"${typed}"_not_supported_by_model`,
    };
  }
  return { valid: true, effort: typed };
}

export function validateContextWindow(
  requestedContextWindow: number | undefined,
  supportedContextWindows: readonly number[],
): ContextWindowValidationResult {
  if (requestedContextWindow === undefined) {
    return { valid: false, reason: 'context_window_not_specified' };
  }
  if (!Number.isInteger(requestedContextWindow) || requestedContextWindow <= 0) {
    return {
      valid: false,
      reason: `context_window_${String(requestedContextWindow)}_is_invalid`,
    };
  }
  if (!supportedContextWindows.includes(requestedContextWindow)) {
    return {
      valid: false,
      reason: `context_window_${requestedContextWindow}_not_supported_by_model`,
    };
  }
  return { valid: true, contextWindow: requestedContextWindow };
}

function pickFallbackEffort(
  role: ModelPreset['role'],
  entry: ModelCatalogEntry,
): ReasoningEffort {
  const validSupported = entry.supportedEfforts.filter((e) => VALID_EFFORT_SET.has(e));
  if (validSupported.length === 0) {
    // Hard deterministic floor when catalog omits supportedEfforts.
    return role === 'chief' || role === 'scout' ? 'medium' : 'high';
  }
  const preferredOrder = DEFAULT_ROLE_EFFORT_ORDER[role];
  // R1-L1: honor entry.defaultEffort when valid, supported, and aligned with role tier.
  if (
    entry.defaultEffort !== undefined &&
    validSupported.includes(entry.defaultEffort) &&
    preferredOrder.slice(0, 2).includes(entry.defaultEffort)
  ) {
    return entry.defaultEffort;
  }
  for (const candidate of preferredOrder) {
    if (validSupported.includes(candidate)) {
      return candidate;
    }
  }
  return validSupported[0]!;
}

function pickFallbackContextWindow(
  requested: number | undefined,
  entry: ModelCatalogEntry,
): number {
  const sorted = [...entry.supportedContextWindows]
    .filter((w) => Number.isInteger(w) && w > 0)
    .sort((a, b) => a - b);

  if (sorted.length === 0) {
    return 128_000;
  }

  if (requested !== undefined && Number.isFinite(requested) && requested > 0) {
    // Prefer the largest supported window <= requested; otherwise smallest >= requested.
    let bestLower: number | undefined;
    for (const w of sorted) {
      if (w <= requested) bestLower = w;
    }
    if (bestLower !== undefined) return bestLower;
    return sorted[0]!;
  }

  if (
    entry.defaultContextWindow !== undefined &&
    sorted.includes(entry.defaultContextWindow)
  ) {
    return entry.defaultContextWindow;
  }

  return sorted[sorted.length - 1]!;
}

/**
 * Resolves a validated `ModelPreset` with role-opposite defaults:
 * - Frontier Chief defaults to Balanced/Lower effort (`medium` / `low`).
 * - Workers/Verifiers default to High effort (`high`).
 * Invalid `effort` (including `"default"`) or unsupported `contextWindow` values
 * fall back deterministically instead of throwing dispatch failures.
 */
export function resolveModelPreset(input: ResolveModelPresetInput): ModelPreset {
  const { role, catalogEntry, requestedEffort, requestedContextWindow } = input;
  const fallbackReasons: string[] = [];
  let fellBackEffort: string | undefined;
  let fellBackContextWindow: number | undefined;

  let resolvedEffort: ReasoningEffort;
  if (requestedEffort !== undefined) {
    const check = validateReasoningEffort(requestedEffort, catalogEntry.supportedEfforts);
    if (check.valid && check.effort !== undefined) {
      resolvedEffort = check.effort;
    } else {
      resolvedEffort = pickFallbackEffort(role, catalogEntry);
      fellBackEffort = requestedEffort;
      fallbackReasons.push(check.reason ?? 'invalid_effort');
    }
  } else {
    resolvedEffort = pickFallbackEffort(role, catalogEntry);
  }

  let resolvedContextWindow: number;
  if (requestedContextWindow !== undefined) {
    const check = validateContextWindow(
      requestedContextWindow,
      catalogEntry.supportedContextWindows,
    );
    if (check.valid && check.contextWindow !== undefined) {
      resolvedContextWindow = check.contextWindow;
    } else {
      resolvedContextWindow = pickFallbackContextWindow(requestedContextWindow, catalogEntry);
      fellBackContextWindow = requestedContextWindow;
      fallbackReasons.push(check.reason ?? 'invalid_context_window');
    }
  } else {
    resolvedContextWindow = pickFallbackContextWindow(undefined, catalogEntry);
  }

  const maxOutputTokens =
    input.maxOutputTokens !== undefined &&
    Number.isInteger(input.maxOutputTokens) &&
    input.maxOutputTokens > 0
      ? Math.min(input.maxOutputTokens, catalogEntry.maxOutputTokens)
      : catalogEntry.maxOutputTokens;

  return {
    id: input.id ?? `${role}:${catalogEntry.provider}/${catalogEntry.model}`,
    provider: catalogEntry.provider,
    model: catalogEntry.model,
    role,
    effort: resolvedEffort,
    contextWindow: resolvedContextWindow,
    maxOutputTokens,
    supportedEfforts: [...catalogEntry.supportedEfforts],
    supportedContextWindows: [...catalogEntry.supportedContextWindows],
    ...(fallbackReasons.length > 0
      ? {
          fellBackFrom: {
            ...(fellBackEffort !== undefined ? { effort: fellBackEffort } : {}),
            ...(fellBackContextWindow !== undefined
              ? { contextWindow: fellBackContextWindow }
              : {}),
            reason: fallbackReasons.join('; '),
          },
        }
      : {}),
  };
}

export const BUILTIN_MODEL_CATALOG: Readonly<Record<string, ModelCatalogEntry>> = {
  'minimax-m4': {
    id: 'minimax-m4',
    provider: 'minimax',
    model: 'MiniMax-M4',
    tier: 'frontier',
    supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    supportedContextWindows: [128_000, 200_000],
    defaultEffort: 'medium',
    defaultContextWindow: 200_000,
    maxOutputTokens: 16_384,
  },
  'claude-frontier': {
    id: 'claude-frontier',
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    tier: 'frontier',
    supportedEfforts: ['low', 'medium', 'high'],
    supportedContextWindows: [200_000, 1_000_000],
    defaultEffort: 'medium',
    defaultContextWindow: 200_000,
    maxOutputTokens: 16_384,
  },
  'deepseek-v4-flash': {
    id: 'deepseek-v4-flash',
    provider: 'deepseek',
    model: 'DeepSeek-V4.1-Flash-1017',
    tier: 'flash',
    supportedEfforts: ['low', 'medium', 'high'],
    supportedContextWindows: [128_000],
    defaultEffort: 'high',
    defaultContextWindow: 128_000,
    maxOutputTokens: 8_192,
  },
  'minimax-m3-flash': {
    id: 'minimax-m3-flash',
    provider: 'minimax',
    model: 'MiniMax-M3.1-Flash',
    tier: 'flash',
    supportedEfforts: ['low', 'medium', 'high'],
    supportedContextWindows: [128_000],
    defaultEffort: 'high',
    defaultContextWindow: 128_000,
    maxOutputTokens: 8_192,
  },
};
