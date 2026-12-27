import { createHash } from 'node:crypto';
import type { ToolSchemaEntry } from '../types/wire.js';

export const DEFAULT_CATALOG_MAX_TOKENS = 2_000;

export interface FrozenCatalogOptions {
  readonly windowId: string;
  readonly maxTokens?: number;
  readonly estimateTokens?: (text: string) => number;
  readonly maxAliasesPerTool?: number;
  readonly maxKeywordsPerTool?: number;
  readonly maxSummaryChars?: number;
  readonly frozenAtMs?: number;
}

export interface FrozenCatalog {
  readonly windowId: string;
  readonly rendered: string;
  readonly hash: string;
  readonly toolCount: number;
  readonly includedToolCount: number;
  readonly omittedToolCount: number;
  readonly serverGroups: readonly string[];
  readonly estimatedTokens: number;
  readonly maxTokens: number;
  readonly frozenAtMs: number;
}

/**
 * Conservative CJK-aware token estimator (`ceil(ascii/4) + ceil(cjk*1.1)`).
 * Keeps rendered catalogs safely under the `<= 2,000` token window cap across
 * common BPE tokenizers.
 */
export function defaultEstimateTokens(text: string): number {
  let cjkChars = 0;
  let otherChars = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkChars += 1;
    } else {
      otherChars += 1;
    }
  }
  return Math.ceil(otherChars / 4) + Math.ceil(cjkChars * 1.1);
}

/**
 * Format a single tool entry compactly:
 * `server.tool | zh_aliases,en_keywords | summary`
 */
export function formatCatalogEntry(
  tool: ToolSchemaEntry,
  options: {
    maxAliases?: number;
    maxKeywords?: number;
    maxSummaryChars?: number;
    includeSummary?: boolean;
  } = {},
): string {
  const maxAliases = options.maxAliases ?? 3;
  const maxKeywords = options.maxKeywords ?? 3;
  const maxSummaryChars = options.maxSummaryChars ?? 48;
  const includeSummary = options.includeSummary ?? true;

  const aliases = tool.zhAliases.slice(0, maxAliases);
  const keywords = tool.enKeywords.slice(0, maxKeywords);
  const terms = [...aliases, ...keywords]
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .join(',');

  if (!includeSummary) {
    return terms.length > 0 ? `${tool.id} | ${terms}` : tool.id;
  }

  const rawSummary = tool.summary.replace(/\s+/g, ' ').trim();
  const summary =
    rawSummary.length > maxSummaryChars
      ? `${rawSummary.slice(0, Math.max(0, maxSummaryChars - 1))}…`
      : rawSummary;

  return `${tool.id} | ${terms} | ${summary}`;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function groupToolsDeterministically(
  tools: readonly ToolSchemaEntry[],
): Map<string, ToolSchemaEntry[]> {
  const sorted = [...tools].sort((a, b) => {
    const groupCmp = a.serverGroup.localeCompare(b.serverGroup);
    if (groupCmp !== 0) return groupCmp;
    return a.id.localeCompare(b.id);
  });

  const groups = new Map<string, ToolSchemaEntry[]>();
  for (const tool of sorted) {
    let list = groups.get(tool.serverGroup);
    if (!list) {
      list = [];
      groups.set(tool.serverGroup, list);
    }
    list.push(tool);
  }
  return groups;
}

function renderGroups(
  groups: Map<string, ToolSchemaEntry[]>,
  opts: {
    maxAliases: number;
    maxKeywords: number;
    maxSummaryChars: number;
    includeSummary: boolean;
  },
): { text: string; includedCount: number } {
  const lines: string[] = ['<tool_catalog>'];
  let includedCount = 0;

  for (const [serverGroup, tools] of groups) {
    lines.push(`[${serverGroup}]`);
    for (const tool of tools) {
      lines.push(formatCatalogEntry(tool, opts));
      includedCount += 1;
    }
  }

  lines.push('</tool_catalog>');
  return { text: lines.join('\n'), includedCount };
}

/**
 * Build a deterministic server-grouped compact catalog enforcing `maxTokens`
 * (default `2,000` tokens). Progressively tightens aliases/keywords/summaries
 * if needed, and falls back to compact overflow counters if the tool list is
 * still too large to list every entry inline.
 */
export function buildFrozenCatalog(
  tools: readonly ToolSchemaEntry[],
  options: FrozenCatalogOptions,
): FrozenCatalog {
  const maxTokens = options.maxTokens ?? DEFAULT_CATALOG_MAX_TOKENS;
  const estimateTokens = options.estimateTokens ?? defaultEstimateTokens;
  const frozenAtMs = options.frozenAtMs ?? Date.now();
  const groups = groupToolsDeterministically(tools);
  const serverGroups = [...groups.keys()];

  const compressionLevels = [
    {
      maxAliases: options.maxAliasesPerTool ?? 3,
      maxKeywords: options.maxKeywordsPerTool ?? 3,
      maxSummaryChars: options.maxSummaryChars ?? 48,
      includeSummary: true,
    },
    {
      maxAliases: 2,
      maxKeywords: 2,
      maxSummaryChars: 28,
      includeSummary: true,
    },
    {
      maxAliases: 1,
      maxKeywords: 2,
      maxSummaryChars: 18,
      includeSummary: true,
    },
    {
      maxAliases: 1,
      maxKeywords: 1,
      maxSummaryChars: 0,
      includeSummary: false,
    },
    {
      maxAliases: 1,
      maxKeywords: 0,
      maxSummaryChars: 0,
      includeSummary: false,
    },
  ];

  for (const level of compressionLevels) {
    const candidate = renderGroups(groups, level);
    const est = estimateTokens(candidate.text);
    if (est <= maxTokens) {
      return {
        windowId: options.windowId,
        rendered: candidate.text,
        hash: sha256Hex(candidate.text),
        toolCount: tools.length,
        includedToolCount: candidate.includedCount,
        omittedToolCount: tools.length - candidate.includedCount,
        serverGroups,
        estimatedTokens: est,
        maxTokens,
        frozenAtMs,
      };
    }
  }

  // Budget fallback: pack as many compact entries as fit and summarize the remainder per server.
  const tightOpts = { maxAliases: 1, maxKeywords: 1, maxSummaryChars: 0, includeSummary: false };
  const includedLines: string[] = ['<tool_catalog>'];
  const omittedByServer = new Map<string, number>();
  let includedCount = 0;

  // Reserve room for closing tag and concise overflow summary line.
  const reserveTokens = Math.min(80, Math.floor(maxTokens * 0.1));
  const softLimit = Math.max(0, maxTokens - reserveTokens);

  for (const [serverGroup, groupTools] of groups) {
    const header = `[${serverGroup}]`;
    let headerEmitted = false;
    let currentTokens = estimateTokens(includedLines.join('\n'));

    for (const tool of groupTools) {
      const entry = formatCatalogEntry(tool, tightOpts);
      const addition = headerEmitted ? `\n${entry}` : `\n${header}\n${entry}`;
      const nextTokens = currentTokens + estimateTokens(addition);
      if (nextTokens <= softLimit) {
        if (!headerEmitted) {
          includedLines.push(header);
          headerEmitted = true;
        }
        includedLines.push(entry);
        currentTokens = nextTokens;
        includedCount += 1;
      } else {
        omittedByServer.set(serverGroup, (omittedByServer.get(serverGroup) ?? 0) + 1);
      }
    }
  }

  const omittedTotal = tools.length - includedCount;
  if (omittedTotal > 0) {
    const summaryParts = [...omittedByServer.entries()].map(([srv, count]) => `${srv}:+${count}`);
    const footer = `...(${omittedTotal} deferred; use tool_search: ${summaryParts.join(' ')})`;
    const candidateWithFooter = [...includedLines, footer, '</tool_catalog>'].join('\n');
    if (estimateTokens(candidateWithFooter) <= maxTokens) {
      includedLines.push(footer);
    } else {
      includedLines.push(`...(${omittedTotal} deferred; use tool_search)`);
    }
  }

  includedLines.push('</tool_catalog>');
  let rendered = includedLines.join('\n');
  let estimatedTokens = estimateTokens(rendered);

  // Hard ceiling guard if caller sets a tiny maxTokens.
  if (estimatedTokens > maxTokens) {
    const minimal = `<tool_catalog>\n(${tools.length} tools; use tool_search)\n</tool_catalog>`;
    rendered = minimal;
    estimatedTokens = estimateTokens(rendered);
    includedCount = 0;
  }

  return {
    windowId: options.windowId,
    rendered,
    hash: sha256Hex(rendered),
    toolCount: tools.length,
    includedToolCount: includedCount,
    omittedToolCount: tools.length - includedCount,
    serverGroups,
    estimatedTokens,
    maxTokens,
    frozenAtMs,
  };
}

/**
 * Window-scoped cache ensuring byte-identical catalog output throughout each
 * compaction window.
 */
export class CatalogWindowFreeze {
  private readonly snapshots = new Map<string, FrozenCatalog>();

  freeze(tools: readonly ToolSchemaEntry[], options: FrozenCatalogOptions): FrozenCatalog {
    const existing = this.snapshots.get(options.windowId);
    if (existing) {
      return existing;
    }
    const snapshot = buildFrozenCatalog(tools, options);
    this.snapshots.set(options.windowId, snapshot);
    return snapshot;
  }

  get(windowId: string): FrozenCatalog | undefined {
    return this.snapshots.get(windowId);
  }

  has(windowId: string): boolean {
    return this.snapshots.has(windowId);
  }

  clear(windowId?: string): void {
    if (windowId === undefined) {
      this.snapshots.clear();
      return;
    }
    this.snapshots.delete(windowId);
  }
}
