import { createHash } from 'node:crypto';

export interface ArchiveStore {
  put(content: string, metadata?: Readonly<Record<string, unknown>>): Promise<string> | string;
  get?(pointer: string): Promise<string | undefined> | string | undefined;
}

export class InMemoryArchiveStore implements ArchiveStore {
  private readonly entries = new Map<string, { content: string; metadata?: Readonly<Record<string, unknown>> }>();
  private seq = 0;

  put(content: string, metadata?: Readonly<Record<string, unknown>>): string {
    this.seq += 1;
    const hash = createHash('sha256').update(content).digest('hex').slice(0, 12);
    const pointer = `ptc-archive://${hash}-${this.seq}`;
    this.entries.set(pointer, { content, metadata });
    return pointer;
  }

  get(pointer: string): string | undefined {
    return this.entries.get(pointer)?.content;
  }

  size(): number {
    return this.entries.size;
  }
}

export const ORG_PTC_RESULT_OPEN_TAG = '<org_ptc_result trust="untrusted_data">';
export const ORG_PTC_RESULT_CLOSE_TAG = '</org_ptc_result>';
export const ORG_PTC_MAX_BYTES = 12 * 1024;
export const ORG_PTC_MAX_TOKENS = 3_000;

/**
 * Deterministic CJK-aware token estimator aligned with `chief/report-slicer.ts`:
 * - CJK/fullwidth codepoints count as 1 token each.
 * - Other characters count as 0.25 tokens each (4 chars/token).
 */
export function estimateOrgPtcTokens(text: string): number {
  if (text.length === 0) return 0;
  let score = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.codePointAt(i)!;
    if (code > 0xffff) i += 1;
    if (
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      score += 1;
    } else {
      score += 0.25;
    }
  }
  return Math.ceil(score);
}

/**
 * Truncate a string cleanly on UTF-8 code-point boundaries so its encoded
 * byte length never exceeds `maxBytes`.
 */
export function capUtf8Bytes(
  input: string,
  maxBytes: number,
): { text: string; truncated: boolean; originalBytes: number } {
  const originalBytes = Buffer.byteLength(input, 'utf8');
  if (maxBytes <= 0) {
    return { text: '', truncated: originalBytes > 0, originalBytes };
  }
  if (originalBytes <= maxBytes) {
    return { text: input, truncated: false, originalBytes };
  }

  // Binary search on UTF-16 code unit index, snapping away from low surrogates.
  let lo = 0;
  let hi = input.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const slice = input.slice(0, mid);
    if (Buffer.byteLength(slice, 'utf8') <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  // Never split a UTF-16 surrogate pair.
  if (lo > 0) {
    const code = input.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      lo -= 1;
    }
  }

  return {
    text: input.slice(0, lo),
    truncated: true,
    originalBytes,
  };
}

/**
 * Escape ALL XML angle brackets and strip NUL bytes inside untrusted Chief PTC
 * output so neither `<org_ptc_result>` nor any other XML tag can break out of
 * the untrusted data fence (`MCP06:2025`).
 */
export function sanitizeOrgPtcContent(raw: string): string {
  return raw
    .replaceAll('\u0000', '')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/**
 * Sanitize and wrap Chief `run_org_code` output in an untrusted data fence,
 * enforcing BOTH total wrapped UTF-8 bytes `<= min(maxTotalBytes, 12 KiB)`
 * (including envelope tags) AND `<= 3,000` estimated tokens.
 */
export function wrapOrgPtcResult(
  raw: string,
  maxTotalBytes: number = ORG_PTC_MAX_BYTES,
  maxTotalTokens: number = ORG_PTC_MAX_TOKENS,
): {
  rawOutput: string;
  wrappedOutput: string;
  truncated: boolean;
  originalBytes: number;
  wrappedBytes: number;
  estimatedTokens: number;
} {
  const effectiveMaxBytes = Math.min(maxTotalBytes, ORG_PTC_MAX_BYTES);
  const effectiveMaxTokens = Math.min(maxTotalTokens, ORG_PTC_MAX_TOKENS);
  const originalBytes = Buffer.byteLength(raw, 'utf8');
  const sanitized = sanitizeOrgPtcContent(raw);
  const envelope = `${ORG_PTC_RESULT_OPEN_TAG}\n\n${ORG_PTC_RESULT_CLOSE_TAG}`;
  const envelopeOverhead = Buffer.byteLength(envelope, 'utf8');
  const payloadByteBudget = Math.max(0, effectiveMaxBytes - envelopeOverhead);

  let payload = capUtf8Bytes(sanitized, payloadByteBudget).text;
  let wrappedOutput = `${ORG_PTC_RESULT_OPEN_TAG}\n${payload}\n${ORG_PTC_RESULT_CLOSE_TAG}`;
  let estimatedTokens = estimateOrgPtcTokens(wrappedOutput);

  if (estimatedTokens > effectiveMaxTokens) {
    // Binary search for largest prefix that fits both byte and token ceilings.
    let lo = 0;
    let hi = payload.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      const candidate = `${ORG_PTC_RESULT_OPEN_TAG}\n${payload.slice(0, mid)}\n${ORG_PTC_RESULT_CLOSE_TAG}`;
      if (estimateOrgPtcTokens(candidate) <= effectiveMaxTokens) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    if (lo > 0) {
      const code = payload.charCodeAt(lo - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        lo -= 1;
      }
    }
    payload = payload.slice(0, lo);
    wrappedOutput = `${ORG_PTC_RESULT_OPEN_TAG}\n${payload}\n${ORG_PTC_RESULT_CLOSE_TAG}`;
    estimatedTokens = estimateOrgPtcTokens(wrappedOutput);
  }

  const wrappedBytes = Buffer.byteLength(wrappedOutput, 'utf8');
  const truncated = payload.length < sanitized.length;

  return {
    rawOutput: payload,
    wrappedOutput,
    truncated,
    originalBytes,
    wrappedBytes,
    estimatedTokens,
  };
}
