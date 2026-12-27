import { createHash } from 'node:crypto';
import type {
  FrozenPrefix,
  StatusBlock,
  StatusBlockItem,
} from '../types/context.js';
import { estimateTokens, sliceWorkerReport } from './report-slicer.js';

export const MAX_MAP_TOKENS = 800;
export const MAX_PINNED_ADR_TOKENS = 800;
export const DEFAULT_MATTER_BRIEF_TOKENS = 1_000;
export const RULES_WINDOW_SHARE = 0.7;
export const OPEN_QUESTIONS_WINDOW_SHARE = 0.3;
export const COMPLETION_BATCH_INTERVAL_MS = 60_000;

function truncateToTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || text.length === 0) return '';
  if (estimateTokens(text) <= maxTokens) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(text.slice(0, mid)) <= maxTokens) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return text.slice(0, lo).trimEnd();
}

function packItemsToTokenBudget(
  items: readonly string[],
  maxTokens: number,
  prefix = '- ',
): { rendered: string; usedTokens: number; includedCount: number } {
  if (maxTokens <= 0 || items.length === 0) {
    return { rendered: '', usedTokens: 0, includedCount: 0 };
  }
  const lines: string[] = [];
  let used = 0;
  for (const item of items) {
    const line = `${prefix}${item.trim()}`;
    const needed = estimateTokens(lines.length > 0 ? `\n${line}` : line);
    if (used + needed <= maxTokens) {
      lines.push(line);
      used += needed;
    } else if (lines.length === 0) {
      const clipped = truncateToTokens(line, maxTokens);
      if (clipped.length > 0) {
        lines.push(clipped);
        used = estimateTokens(clipped);
      }
      break;
    } else {
      break;
    }
  }
  return {
    rendered: lines.join('\n'),
    usedTokens: used,
    includedCount: lines.length,
  };
}

export interface MatterBriefInput {
  readonly discussedItems?: readonly string[];
  readonly decidedRules?: readonly string[];
  readonly openQuestions?: readonly string[];
  readonly budgetTokens?: number;
}

export interface AssembledMatterBrief {
  readonly rendered: string;
  readonly rulesTokens: number;
  readonly rulesCapTokens: number;
  readonly openQuestionsTokens: number;
  readonly openQuestionsFloorTokens: number;
  readonly discussedTokens: number;
  readonly includedDecidedCount: number;
  readonly includedOpenQuestionCount: number;
}

/**
 * Separates **Discussed (non-binding)** vs. **Decided (binding rules)** and enforces
 * the guaranteed **70% rules / 30% open-questions** floor so accumulated rules never
 * crowd out pending human decisions.
 */
export function assembleMatterBrief(input: MatterBriefInput): AssembledMatterBrief {
  const budget = Math.max(10, input.budgetTokens ?? DEFAULT_MATTER_BRIEF_TOKENS);
  const rulesCapTokens = Math.floor(budget * RULES_WINDOW_SHARE);
  const openQuestionsFloorTokens = budget - rulesCapTokens; // >= 30%

  const decided = packItemsToTokenBudget(input.decidedRules ?? [], rulesCapTokens);
  const openQs = packItemsToTokenBudget(
    input.openQuestions ?? [],
    openQuestionsFloorTokens,
  );

  // Discussed (non-binding exploration) only gets leftover slack if neither
  // decided rules nor open questions need it, and is labeled strictly non-binding.
  const remainingSlack = Math.max(0, budget - decided.usedTokens - openQs.usedTokens);
  const discussed = packItemsToTokenBudget(
    input.discussedItems ?? [],
    remainingSlack,
  );

  const sections: string[] = [];
  if (decided.rendered.length > 0) {
    sections.push(`## Decided (Binding Rules)\n${decided.rendered}`);
  }
  if (openQs.rendered.length > 0) {
    sections.push(`## Open Questions (Pending Human Decision)\n${openQs.rendered}`);
  }
  if (discussed.rendered.length > 0) {
    sections.push(`## Discussed (Non-Binding Exploration)\n${discussed.rendered}`);
  }

  return {
    rendered: sections.join('\n\n'),
    rulesTokens: decided.usedTokens,
    rulesCapTokens,
    openQuestionsTokens: openQs.usedTokens,
    openQuestionsFloorTokens,
    discussedTokens: discussed.usedTokens,
    includedDecidedCount: decided.includedCount,
    includedOpenQuestionCount: openQs.includedCount,
  };
}

export interface AssembleFrozenPrefixInput {
  readonly windowId: string;
  readonly personaPrompt: string;
  readonly mapJson: string | Readonly<Record<string, unknown>>;
  readonly pinnedAdrs: string | readonly string[];
  readonly matterBrief?: MatterBriefInput;
  readonly toolCatalogBlock?: string;
  readonly skillsBlock?: string;
  readonly frozenAtMs?: number;
}

export interface AssembledFrozenPrefixResult {
  readonly prefix: FrozenPrefix;
  readonly matterBrief: AssembledMatterBrief;
  readonly mapTokens: number;
  readonly pinnedAdrTokens: number;
}

/**
 * Assembles Chief's byte-frozen static prefix:
 * `persona` + `map.json (<= 800 tok)` + `human_pinned ADR ledger (<= 800 tok)` +
 * Discussed vs. Decided matter brief (70% rules / 30% open-questions floor).
 */
function truncateLinesToTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || text.length === 0) return '';
  if (estimateTokens(text) <= maxTokens) return text;
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const needed = estimateTokens(kept.length > 0 ? `\n${line}` : line);
    if (used + needed <= maxTokens) {
      kept.push(line);
      used += needed;
    } else {
      break;
    }
  }
  if (kept.length > 0) {
    return kept.join('\n');
  }
  // Single line exceeds entire budget: clip safely.
  return truncateToTokens(lines[0]!, maxTokens);
}

/**
 * R1-H4: Structurally truncates `map.json` at entry boundaries so the emitted
 * string is always valid JSON fitting within `maxTokens`.
 */
function truncateMapJsonStructurally(
  mapJson: string | Readonly<Record<string, unknown>>,
  maxTokens: number,
): string {
  let parsed: unknown;
  if (typeof mapJson === 'string') {
    const raw = mapJson;
    if (estimateTokens(raw) <= maxTokens) return raw;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return truncateLinesToTokens(raw, maxTokens);
    }
  } else {
    parsed = mapJson;
    const full = JSON.stringify(parsed);
    if (estimateTokens(full) <= maxTokens) return full;
  }

  if (Array.isArray(parsed)) {
    const kept: unknown[] = [];
    for (const item of parsed) {
      const candidate = JSON.stringify({
        items: [...kept, item],
        truncated: true,
        omittedEntries: parsed.length - kept.length - 1,
      });
      if (estimateTokens(candidate) <= maxTokens) {
        kept.push(item);
      } else {
        break;
      }
    }
    return JSON.stringify({
      items: kept,
      truncated: true,
      omittedEntries: parsed.length - kept.length,
    });
  }

  if (typeof parsed === 'object' && parsed !== null) {
    const entries = Object.entries(parsed as Record<string, unknown>);
    const result: Record<string, unknown> = {};
    let omitted = 0;

    for (let i = 0; i < entries.length; i += 1) {
      const [key, value] = entries[i]!;
      const remainingKeys = entries.length - i - 1;

      if (Array.isArray(value)) {
        const keptItems: unknown[] = [];
        let trimmedArray = false;
        for (let j = 0; j < value.length; j += 1) {
          const item = value[j];
          const arrayOmitted = value.length - keptItems.length - 1;
          const trial = JSON.stringify({
            ...result,
            [key]: [...keptItems, item],
            truncated: true,
            omittedEntries: omitted + remainingKeys + arrayOmitted,
          });
          if (estimateTokens(trial) <= maxTokens) {
            keptItems.push(item);
          } else {
            omitted += value.length - keptItems.length;
            trimmedArray = true;
            break;
          }
        }
        if (keptItems.length > 0 || !trimmedArray) {
          result[key] = keptItems;
        }
        if (trimmedArray) {
          omitted += remainingKeys;
          break;
        }
        continue;
      }

      const trial = JSON.stringify({
        ...result,
        [key]: value,
        truncated: true,
        omittedEntries: omitted + remainingKeys,
      });
      if (estimateTokens(trial) <= maxTokens) {
        result[key] = value;
      } else {
        omitted += 1;
      }
    }

    const finalObj = {
      ...result,
      truncated: true,
      omittedEntries: omitted,
    };
    const finalJson = JSON.stringify(finalObj);
    if (estimateTokens(finalJson) <= maxTokens) {
      return finalJson;
    }
    return JSON.stringify({ truncated: true, omittedEntries: entries.length });
  }

  return JSON.stringify({ truncated: true });
}

export function assembleFrozenPrefix(
  input: AssembleFrozenPrefixInput,
): AssembledFrozenPrefixResult {
  const mapSummary = truncateMapJsonStructurally(input.mapJson, MAX_MAP_TOKENS);
  const mapTokens = estimateTokens(mapSummary);

  const rawAdrs =
    typeof input.pinnedAdrs === 'string'
      ? input.pinnedAdrs
      : input.pinnedAdrs.map((line) => `- ${line}`).join('\n');
  const pinnedAdrs = truncateLinesToTokens(rawAdrs, MAX_PINNED_ADR_TOKENS);
  const pinnedAdrTokens = estimateTokens(pinnedAdrs);

  const matterBrief = assembleMatterBrief(input.matterBrief ?? {});
  const toolCatalogBlock = input.toolCatalogBlock ?? '';
  const skillsBlock = input.skillsBlock ?? '';

  const personaWithBrief =
    matterBrief.rendered.length > 0
      ? `${input.personaPrompt}\n\n${matterBrief.rendered}`
      : input.personaPrompt;

  // R1-M2: match `src/worker/frozen-prefix.ts` `hashFrozenPrefix` byte-for-byte
  // (includes windowId and joins with `\0`).
  const canonical = [
    input.windowId,
    personaWithBrief,
    mapSummary,
    pinnedAdrs,
    toolCatalogBlock,
    skillsBlock,
  ].join('\0');

  const hash = createHash('sha256').update(canonical, 'utf8').digest('hex');
  const estimatedTokens =
    estimateTokens(personaWithBrief) +
    mapTokens +
    pinnedAdrTokens +
    estimateTokens(toolCatalogBlock) +
    estimateTokens(skillsBlock);

  return {
    prefix: {
      windowId: input.windowId,
      hash,
      personaPrompt: personaWithBrief,
      mapSummary,
      pinnedAdrs,
      toolCatalogBlock,
      skillsBlock,
      estimatedTokens,
      frozenAtMs: input.frozenAtMs ?? Date.now(),
    },
    matterBrief,
    mapTokens,
    pinnedAdrTokens,
  };
}

export interface Priority1AlertInput {
  readonly kind: 'escalate_human' | 'tamper_detected' | 'proven_failure' | 'contract_propose';
  readonly id: string;
  readonly summary: string;
  readonly delivered?: boolean;
  readonly archivePointer?: string;
}

export interface WorkerCompletionInput {
  readonly workId: string;
  readonly workerId: string;
  readonly rawReport: string;
  readonly archivePointer?: string;
  readonly completedAtMs: number;
}

export interface PassiveWorkerCounters {
  readonly running: number;
  readonly stalled: number;
  readonly queued?: number;
}

export interface AssembleStatusBlockInput {
  readonly nowMs?: number;
  readonly priority1Alerts?: readonly Priority1AlertInput[];
  readonly completions?: readonly WorkerCompletionInput[];
  readonly lastCompletionBatchAtMs?: number | null;
  readonly forceFlushCompletions?: boolean;
  readonly completionBatchIntervalMs?: number;
  readonly counters?: PassiveWorkerCounters;
}

/**
 * Assembles the Turn-Start Ordered Status Block:
 * - Priority 1 (never throttled): undelivered `ESCALATE_HUMAN`, `tamper_detected`,
 *   `PROVEN` verification failures, open `CONTRACT_PROPOSE`.
 * - Priority 2 (60s rate-limited): batched worker completions sliced through
 *   `report-slicer.ts` (`head 800 + errorFrames 400 + tail 800` when `> 4,000` tok).
 * - Priority 3: passive running / stalled worker counters.
 */
export function assembleStatusBlock(
  input: AssembleStatusBlockInput,
): StatusBlock {
  const nowMs = input.nowMs ?? Date.now();
  const batchIntervalMs =
    input.completionBatchIntervalMs ?? COMPLETION_BATCH_INTERVAL_MS;
  const items: StatusBlockItem[] = [];

  // Priority 1: never throttled; skip already-delivered ESCALATE_HUMAN records.
  for (const alert of input.priority1Alerts ?? []) {
    if (alert.kind === 'escalate_human' && alert.delivered === true) {
      continue;
    }
    items.push({
      priority: 1,
      kind: alert.kind,
      id: alert.id,
      summary: alert.summary,
      estimatedTokens: estimateTokens(alert.summary),
      ...(alert.archivePointer !== undefined
        ? { archivePointer: alert.archivePointer }
        : {}),
    });
  }

  // Priority 2: 60s rate-limited batched worker completions using sliceWorkerReport.
  const pendingCompletions = input.completions ?? [];
  let throttledCount = 0;
  const lastBatchAt = input.lastCompletionBatchAtMs ?? null;
  const batchDue =
    input.forceFlushCompletions === true ||
    lastBatchAt === null ||
    nowMs - lastBatchAt >= batchIntervalMs;

  if (pendingCompletions.length > 0) {
    if (batchDue) {
      for (const completion of pendingCompletions) {
        const sliced = sliceWorkerReport(completion.rawReport, {
          archivePointer: completion.archivePointer,
        });
        items.push({
          priority: 2,
          kind: 'worker_completion',
          id: completion.workId,
          summary: `[worker=${completion.workerId} work=${completion.workId}]\n${sliced.combined}`,
          estimatedTokens: sliced.slicedTokens,
          ...(sliced.archivePointer !== undefined
            ? { archivePointer: sliced.archivePointer }
            : {}),
        });
      }
    } else {
      throttledCount = pendingCompletions.length;
    }
  }

  // Priority 3: passive running/stalled counters.
  if (input.counters) {
    const queuedPart =
      input.counters.queued !== undefined ? ` queued=${input.counters.queued}` : '';
    const summary = `running=${input.counters.running} stalled=${input.counters.stalled}${queuedPart}`;
    items.push({
      priority: 3,
      kind: 'running_counter',
      id: 'worker-counters',
      summary,
      estimatedTokens: estimateTokens(summary),
    });
  }

  const p1 = items.filter((item) => item.priority === 1);
  const p2 = items.filter((item) => item.priority === 2);
  const p3 = items.filter((item) => item.priority === 3);
  const ordered = [...p1, ...p2, ...p3];

  const sections: string[] = [];
  if (p1.length > 0) {
    sections.push(
      `### [P1] Action Required\n${p1
        .map((it) => `- (${it.kind}:${it.id}) ${it.summary}`)
        .join('\n')}`,
    );
  }
  if (p2.length > 0) {
    sections.push(
      `### [P2] Worker Completions (${p2.length})\n${p2
        .map((it) => it.summary)
        .join('\n\n')}`,
    );
  } else if (throttledCount > 0) {
    sections.push(
      `### [P2] Worker Completions (batched, ${throttledCount} pending rate-limit window)`,
    );
  }
  if (p3.length > 0) {
    sections.push(
      `### [P3] Status Counters\n${p3.map((it) => it.summary).join('\n')}`,
    );
  }

  const rendered = sections.join('\n\n');
  const totalTokens = estimateTokens(rendered);

  return {
    generatedAtMs: nowMs,
    items: ordered,
    rendered,
    totalTokens,
    throttledCount,
  };
}
