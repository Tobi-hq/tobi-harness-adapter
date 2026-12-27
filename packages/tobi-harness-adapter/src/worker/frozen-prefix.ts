import { createHash } from 'node:crypto';
import type { FrozenPrefix, SkillEntry, ToolSchemaEntry } from '../types/index.js';

export const DEFAULT_CATALOG_TOKEN_BUDGET = 2000;
export const MAX_SKILLS_TOKEN_BUDGET = 5000;
export const SKILLS_CONTEXT_WINDOW_RATIO = 0.02;
export const SKILL_DECAY_WINDOW_DAYS = 30;
export const DEFAULT_SKILL_HALF_LIFE_DAYS = 7;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function isWideTokenCodePoint(code: number): boolean {
  return (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef)
  );
}

/**
 * Deterministic CJK/Hangul/Fullwidth + UTF-8-byte-aware token estimator
 * (aligned with `chief/report-slicer.ts` and `adapters/base-external.ts`).
 * Counts CJK/Hangul/Fullwidth code points as 1 token each and remaining UTF-8
 * bytes at 4 bytes/token.
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  let wideCount = 0;
  let nonWideBytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.codePointAt(i)!;
    if (code > 0xffff) i += 1;
    if (isWideTokenCodePoint(code)) {
      wideCount += 1;
    } else {
      nonWideBytes += Buffer.byteLength(String.fromCodePoint(code), 'utf8');
    }
  }
  return wideCount + Math.ceil(nonWideBytes / 4);
}

/**
 * Computes the `<available_skills>` token budget: `min(0.02 * contextWindow, 5000)`.
 */
export function computeSkillsTokenBudget(contextWindow: number): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 0;
  return Math.floor(Math.min(contextWindow * SKILLS_CONTEXT_WINDOW_RATIO, MAX_SKILLS_TOKEN_BUDGET));
}

/**
 * 30-day exponential frequency decay score.
 * Entries unused for more than 30 days (or with zero usage / missing timestamp) decay to 0.
 */
export function computeSkillDecayedScore(
  usageCount30d: number,
  lastUsedAtMs: number | undefined,
  nowMs: number,
  halfLifeDays: number = DEFAULT_SKILL_HALF_LIFE_DAYS,
): number {
  if (usageCount30d <= 0 || lastUsedAtMs === undefined) return 0;
  const ageMs = Math.max(0, nowMs - lastUsedAtMs);
  const ageDays = ageMs / MS_PER_DAY;
  if (ageDays > SKILL_DECAY_WINDOW_DAYS) return 0;
  const decayFactor = Math.pow(0.5, ageDays / Math.max(halfLifeDays, 0.1));
  return Number((usageCount30d * decayFactor).toFixed(6));
}

/**
 * Renders the server-grouped bilingual catalog capped at `<= budgetTokens` (default 2,000).
 * Sorted deterministically by `(serverGroup, id)` so the prefix is byte-identical across calls.
 */
export function renderBilingualCatalog(
  tools: readonly ToolSchemaEntry[],
  budgetTokens: number = DEFAULT_CATALOG_TOKEN_BUDGET,
): string {
  if (tools.length === 0 || budgetTokens <= 0) return '';

  const grouped = new Map<string, ToolSchemaEntry[]>();
  for (const tool of tools) {
    const bucket = grouped.get(tool.serverGroup) ?? [];
    bucket.push(tool);
    grouped.set(tool.serverGroup, bucket);
  }

  const sortedGroups = [...grouped.keys()].sort((a, b) => a.localeCompare(b));
  const queues = new Map<string, ToolSchemaEntry[]>();
  const accepted = new Map<string, string[]>();
  for (const group of sortedGroups) {
    queues.set(group, (grouped.get(group) ?? []).slice().sort((a, b) => a.id.localeCompare(b.id)));
    accepted.set(group, []);
  }

  // Round-robin admission across server groups so one large alphabetical group
  // cannot starve other groups before the budget is filled.
  let usedTokens = 0;
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const group of sortedGroups) {
      const queue = queues.get(group)!;
      if (queue.length === 0) continue;
      const tool = queue[0];
      const bucket = accepted.get(group)!;
      const terms = [...tool.zhAliases, ...tool.enKeywords].join(',');
      const line = `${tool.id} | ${terms} | ${tool.summary}`;
      const extraHeaderTokens = bucket.length === 0 ? estimateTokens(`[${group}]\n`) : 0;
      const lineTokens = estimateTokens(line + '\n');
      if (usedTokens + extraHeaderTokens + lineTokens <= budgetTokens) {
        queue.shift();
        bucket.push(line);
        usedTokens += extraHeaderTokens + lineTokens;
        progressed = true;
      } else {
        // Stop considering further tools from this group that would overshoot.
        queue.length = 0;
      }
    }
  }

  const lines: string[] = [];
  for (const group of sortedGroups) {
    const entryLines = accepted.get(group)!;
    if (entryLines.length > 0) {
      lines.push(`[${group}]`, ...entryLines);
    }
  }

  return lines.join('\n');
}

/**
 * Scores, sorts, and renders `<available_skills>` under `min(0.02 * contextWindow, 5000)` tokens.
 */
export function renderAvailableSkills(
  skills: readonly SkillEntry[],
  contextWindow: number,
  nowMs: number,
  halfLifeDays: number = DEFAULT_SKILL_HALF_LIFE_DAYS,
): { readonly rendered: string; readonly includedIds: readonly string[]; readonly estimatedTokens: number } {
  const budget = computeSkillsTokenBudget(contextWindow);
  if (skills.length === 0 || budget <= 0) {
    return { rendered: '', includedIds: [], estimatedTokens: 0 };
  }

  const scored = skills
    .map((skill) => ({
      skill,
      score: computeSkillDecayedScore(skill.usageCount30d, skill.lastUsedAtMs, nowMs, halfLifeDays),
    }))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.skill.id.localeCompare(b.skill.id);
    });

  const openTag = '<available_skills>';
  const closeTag = '</available_skills>';
  const wrapperTokens = estimateTokens(`${openTag}\n${closeTag}`);
  if (wrapperTokens > budget) {
    return { rendered: '', includedIds: [], estimatedTokens: 0 };
  }

  const lines: string[] = [];
  const includedIds: string[] = [];
  let usedTokens = wrapperTokens;

  for (const { skill, score } of scored) {
    if (score <= 0) continue;
    const line = `- ${skill.name} (${skill.id}): ${skill.summary} [path=${skill.path}]`;
    const lineTokens = estimateTokens(line + '\n');
    if (usedTokens + lineTokens > budget) continue;
    lines.push(line);
    includedIds.push(skill.id);
    usedTokens += lineTokens;
  }

  if (lines.length === 0) {
    return { rendered: '', includedIds: [], estimatedTokens: 0 };
  }

  const rendered = [openTag, ...lines, closeTag].join('\n');
  return {
    rendered,
    includedIds,
    estimatedTokens: estimateTokens(rendered),
  };
}

export interface FreezePrefixInput {
  readonly windowId: string;
  readonly contextWindow: number;
  readonly personaPrompt?: string;
  readonly mapSummary?: string;
  readonly pinnedAdrs?: string;
  readonly tools: readonly ToolSchemaEntry[];
  readonly toolDeclarations?: readonly string[];
  readonly skills: readonly SkillEntry[];
  readonly catalogBudgetTokens?: number;
  readonly nowMs?: number;
}

export function hashFrozenPrefix(prefix: Omit<FrozenPrefix, 'hash'>): string {
  const payload = [
    prefix.windowId,
    prefix.personaPrompt,
    prefix.mapSummary,
    prefix.pinnedAdrs,
    prefix.toolCatalogBlock,
    prefix.skillsBlock,
  ].join('\0');
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

/**
 * Window-frozen prefix manager.
 *
 * Guarantees that tool declarations, grouped bilingual catalog (<= 2,000 tok),
 * and 30-day frequency-decayed `<available_skills>` (<= min(2% window, 5,000) tok)
 * remain byte-identical across the entire compaction window.
 */
export class FrozenPrefixManager {
  private readonly windows = new Map<string, FrozenPrefix>();
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  /**
   * Freezes and stores the prefix for `windowId`.
   * If `windowId` is already frozen, returns the existing byte-identical
   * `FrozenPrefix` without mutating it.
   */
  freeze(input: FreezePrefixInput): FrozenPrefix {
    const existing = this.windows.get(input.windowId);
    if (existing) {
      return existing;
    }

    const nowMs = input.nowMs ?? this.now();
    const personaPrompt = input.personaPrompt ?? '';
    const mapSummary = input.mapSummary ?? '';
    const pinnedAdrs = input.pinnedAdrs ?? '';

    const catalogBudget = Math.min(
      input.catalogBudgetTokens ?? DEFAULT_CATALOG_TOKEN_BUDGET,
      DEFAULT_CATALOG_TOKEN_BUDGET,
    );
    const catalogBody = renderBilingualCatalog(input.tools, catalogBudget);
    const declarationBlock =
      input.toolDeclarations && input.toolDeclarations.length > 0
        ? input.toolDeclarations.slice().sort((a, b) => a.localeCompare(b)).join('\n')
        : '';

    const toolCatalogBlock = [declarationBlock, catalogBody].filter((s) => s.length > 0).join('\n\n');
    const skillsResult = renderAvailableSkills(input.skills, input.contextWindow, nowMs);
    const skillsBlock = skillsResult.rendered;

    const totalText = [personaPrompt, mapSummary, pinnedAdrs, toolCatalogBlock, skillsBlock]
      .filter((s) => s.length > 0)
      .join('\n\n');

    const base: Omit<FrozenPrefix, 'hash'> = {
      windowId: input.windowId,
      personaPrompt,
      mapSummary,
      pinnedAdrs,
      toolCatalogBlock,
      skillsBlock,
      estimatedTokens: estimateTokens(totalText),
      frozenAtMs: nowMs,
    };

    const frozen: FrozenPrefix = Object.freeze({
      ...base,
      hash: hashFrozenPrefix(base),
    });

    this.windows.set(input.windowId, frozen);
    return frozen;
  }

  get(windowId: string): FrozenPrefix | undefined {
    return this.windows.get(windowId);
  }

  has(windowId: string): boolean {
    return this.windows.has(windowId);
  }

  release(windowId: string): void {
    this.windows.delete(windowId);
  }

  verifyIntegrity(prefix: FrozenPrefix): boolean {
    const { hash, ...rest } = prefix;
    return hashFrozenPrefix(rest) === hash;
  }
}
