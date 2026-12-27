import { getSynonymsForTerm } from './synonyms.js';

const CJK_RUN_RE = /[\u4e00-\u9fff\u3400-\u4dbf]+/g;
const ASCII_TOKEN_RE = /[a-zA-Z0-9]+/g;
const SEGMENT_RE = /[\u4e00-\u9fff\u3400-\u4dbf]+|[a-zA-Z0-9]+/g;

const EN_STOPWORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'for',
  'from',
  'in',
  'into',
  'is',
  'it',
  'of',
  'on',
  'or',
  'that',
  'the',
  'this',
  'to',
  'with',
]);

const CJK_FILLER_CHARS = new Set([
  '的',
  '了',
  '吗',
  '呢',
  '吧',
  '啊',
  '请',
  '帮',
  '我',
  '你',
  '他',
  '它',
  '们',
  '这',
  '那',
  '个',
  '下',
  '一',
  '把',
  '给',
  '在',
  '并',
  '和',
  '与',
  '或',
]);

export interface TokenizeOptions {
  readonly expandSynonyms?: boolean;
  readonly dropStopwords?: boolean;
}

export interface WeightedTokens {
  readonly primary: readonly string[];
  readonly expanded: readonly string[];
}

/**
 * Split an ASCII identifier into lowercase sub-tokens across `snake_case`,
 * `camelCase`, `PascalCase`, `kebab-case`, dots, slashes, and colons.
 */
export function splitAsciiIdentifier(text: string): string[] {
  const tokens: string[] = [];
  const rawChunks = text.match(ASCII_TOKEN_RE) ?? [];

  for (const chunk of rawChunks) {
    const splitCamel = chunk
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
    const parts = splitCamel.split(/\s+/);
    for (const part of parts) {
      const lower = part.toLowerCase();
      if (lower.length > 0) {
        tokens.push(lower);
      }
    }
    // Keep joined lowercase compound if it was camelCase (helps exact ID matching).
    const fullLower = chunk.toLowerCase();
    if (parts.length > 1 && fullLower.length <= 32) {
      tokens.push(fullLower);
    }
  }

  return tokens;
}

/**
 * Generate overlapping character bigrams from CJK runs.
 * Example: `合并请求 -> ['合并', '并请', '请求']`.
 * Single-character CJK runs emit the unigram.
 */
export function cjkBigrams(text: string): string[] {
  const tokens: string[] = [];
  const runs = text.match(CJK_RUN_RE) ?? [];

  for (const run of runs) {
    if (run.length === 1) {
      if (!CJK_FILLER_CHARS.has(run)) {
        tokens.push(run);
      }
      continue;
    }

    for (let i = 0; i < run.length - 1; i += 1) {
      tokens.push(run.slice(i, i + 2));
    }
  }

  return tokens;
}

function isCjkSegment(seg: string): boolean {
  const code = seg.charCodeAt(0);
  return (code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf);
}

/**
 * Emit tokens from a synonym phrase (handles multi-word English phrases like
 * `"pull request"` and CJK phrases like `"合并请求"`).
 */
function expandPhraseToTokens(phrase: string): string[] {
  const out: string[] = [];
  const segments = phrase.match(SEGMENT_RE) ?? [];
  for (const seg of segments) {
    if (isCjkSegment(seg)) {
      if (seg.length === 1) {
        out.push(seg);
      } else {
        for (let i = 0; i < seg.length - 1; i += 1) {
          out.push(seg.slice(i, i + 2));
        }
        if (seg.length >= 2 && seg.length <= 4) {
          out.push(seg);
        }
      }
    } else {
      for (const part of splitAsciiIdentifier(seg)) {
        if (!EN_STOPWORDS.has(part)) {
          out.push(part);
        }
      }
    }
  }
  return out;
}

/**
 * Dual-script tokenizer producing:
 * - `primary`: ASCII identifier sub-tokens + CJK overlapping bigrams + short CJK
 *   exact phrases + cross-script boundary tokens (`创建PR -> 创建, pr, 建pr`).
 * - `expanded`: deterministic bilingual synonym tokens derived from the static
 *   dictionary (including 1..4 char CJK substring matches inside longer clauses).
 */
export function tokenizeWithWeights(
  text: string,
  options: TokenizeOptions = {},
): WeightedTokens {
  const doExpand = options.expandSynonyms ?? true;
  const dropStopwords = options.dropStopwords ?? true;

  const primary: string[] = [];
  const expandedSet = new Set<string>();
  const primarySet = new Set<string>();

  const pushPrimary = (tok: string): void => {
    if (tok.length === 0) return;
    primary.push(tok);
    primarySet.add(tok);
  };

  const addSynonymsFor = (key: string): void => {
    if (!doExpand) return;
    const peers = getSynonymsForTerm(key);
    if (peers.length === 0) return;
    for (const peer of peers) {
      for (const tok of expandPhraseToTokens(peer)) {
        expandedSet.add(tok);
      }
    }
  };

  const matches = [...text.matchAll(SEGMENT_RE)];
  for (let i = 0; i < matches.length; i += 1) {
    const cur = matches[i]!;
    const seg = cur[0];
    const segStart = cur.index ?? 0;
    const segEnd = segStart + seg.length;

    if (isCjkSegment(seg)) {
      // Exact short CJK phrase boosts multi-character terms (e.g., 合并请求).
      if (seg.length >= 2 && seg.length <= 4) {
        pushPrimary(seg);
        addSynonymsFor(seg);
      }

      if (seg.length === 1) {
        if (!CJK_FILLER_CHARS.has(seg)) {
          pushPrimary(seg);
          addSynonymsFor(seg);
        }
      } else {
        for (let j = 0; j < seg.length - 1; j += 1) {
          const bg = seg.slice(j, j + 2);
          pushPrimary(bg);
          addSynonymsFor(bg);
        }

        // Scan 3- and 4-char CJK substrings for dictionary entries inside long clauses.
        if (doExpand) {
          for (let len = 3; len <= 4 && len <= seg.length; len += 1) {
            for (let j = 0; j <= seg.length - len; j += 1) {
              addSynonymsFor(seg.slice(j, j + len));
            }
          }
          // Single-char action verbs when not filler (e.g. 读, 写, 删, 搜, 建, 改).
          for (let j = 0; j < seg.length; j += 1) {
            const ch = seg[j]!;
            if (!CJK_FILLER_CHARS.has(ch)) {
              addSynonymsFor(ch);
            }
          }
        }
      }
    } else {
      const asciiParts = splitAsciiIdentifier(seg);
      for (const part of asciiParts) {
        if (dropStopwords && EN_STOPWORDS.has(part)) continue;
        pushPrimary(part);
        addSynonymsFor(part);
      }
    }

    // Cross-script boundary tokens when adjacent segments touch with no whitespace.
    if (i + 1 < matches.length) {
      const next = matches[i + 1]!;
      const nextStart = next.index ?? 0;
      const nextSeg = next[0];
      if (nextStart === segEnd && isCjkSegment(seg) !== isCjkSegment(nextSeg)) {
        const left = isCjkSegment(seg) ? seg.slice(-1) : seg.toLowerCase();
        const right = isCjkSegment(nextSeg) ? nextSeg.slice(0, 1) : nextSeg.toLowerCase();
        if (left.length <= 16 && right.length <= 16) {
          const boundary = `${left}_${right}`;
          pushPrimary(boundary);
        }
      }
    }
  }

  // Also check full lowercase trimmed phrase for exact multi-word English synonyms like "pull request".
  if (doExpand) {
    const trimmed = text.trim().toLowerCase();
    addSynonymsFor(trimmed);
    const spaceChunks = trimmed.split(/[\s,;|/]+/).filter((c) => c.length > 0);
    for (let i = 0; i < spaceChunks.length - 1; i += 1) {
      addSynonymsFor(`${spaceChunks[i]} ${spaceChunks[i + 1]}`);
    }
  }

  const expanded: string[] = [];
  for (const tok of expandedSet) {
    if (!primarySet.has(tok)) {
      expanded.push(tok);
    }
  }

  return { primary, expanded };
}

/**
 * Convenience tokenizer returning a flat token array (`primary` followed by `expanded`).
 */
export function tokenizeText(text: string, options: TokenizeOptions = {}): string[] {
  const { primary, expanded } = tokenizeWithWeights(text, options);
  return [...primary, ...expanded];
}
