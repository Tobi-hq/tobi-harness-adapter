import type { ReportSlice } from '../types/context.js';

export const REPORT_FULL_LIMIT_TOKENS = 4_000;
export const REPORT_HEAD_TOKENS = 800;
export const REPORT_ERROR_FRAMES_TOKENS = 400;
export const REPORT_TAIL_TOKENS = 800;

/**
 * Deterministic CJK/Hangul/Fullwidth + UTF-8-byte-aware token estimator
 * (aligned with `worker/frozen-prefix.ts` and `adapters/base-external.ts`).
 * - CJK/Hangul/Fullwidth codepoints count as 1 token each.
 * - Remaining UTF-8 bytes count at 4 bytes/token.
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  let wideCount = 0;
  let nonWideBytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.codePointAt(i)!;
    if (code > 0xffff) i += 1;
    if (
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      wideCount += 1;
    } else {
      nonWideBytes += Buffer.byteLength(String.fromCodePoint(code), 'utf8');
    }
  }
  return wideCount + Math.ceil(nonWideBytes / 4);
}

const ERROR_HEADER_PATTERN =
  /(?:AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|AggregateError|UnhandledPromiseRejection|Traceback \(most recent call last\)|^\s*FATAL\b|^\s*PANIC\b|^\s*panic:|^\s*ERR!\s|^\s*FAIL(?:ED)?\b|^\s*error TS\d+:|\b[A-Za-z_]*Error:|^\s*[A-Za-z_]*Exception:|Caused by:)/i;

const STACK_OR_ASSERT_CONTINUATION_PATTERN =
  /(?:^\s+at\s+\S+|^\s+File ".*", line \d+|^\s+(?:actual|expected|code|errno|syscall|path|operator):|^\s*(?:Expected|Received|Assertion):|^\s+[+-]\s{1,}|^\s*\.\.\.\s*\d+\s*more)/i;

function takePrefixByTokens(
  lines: readonly string[],
  maxTokens: number,
): { text: string; endLineIndex: number } {
  if (maxTokens <= 0 || lines.length === 0) {
    return { text: '', endLineIndex: 0 };
  }
  const out: string[] = [];
  let used = 0;
  let idx = 0;
  while (idx < lines.length) {
    const line = lines[idx]!;
    const lineTokens = estimateTokens(out.length > 0 ? `\n${line}` : line);
    if (used + lineTokens <= maxTokens) {
      out.push(line);
      used += lineTokens;
      idx += 1;
      continue;
    }
    if (out.length === 0) {
      out.push(sliceCharsToTokenBudget(line, maxTokens));
      idx = 1;
    }
    break;
  }
  return { text: out.join('\n'), endLineIndex: idx };
}

function takeSuffixByTokens(
  lines: readonly string[],
  maxTokens: number,
  minLineIndex: number,
): { text: string; startLineIndex: number } {
  if (maxTokens <= 0 || lines.length <= minLineIndex) {
    return { text: '', startLineIndex: lines.length };
  }
  const out: string[] = [];
  let used = 0;
  let idx = lines.length - 1;
  while (idx >= minLineIndex) {
    const line = lines[idx]!;
    const lineTokens = estimateTokens(out.length > 0 ? `\n${line}` : line);
    if (used + lineTokens <= maxTokens) {
      out.unshift(line);
      used += lineTokens;
      idx -= 1;
      continue;
    }
    if (out.length === 0) {
      out.unshift(sliceCharsFromEndToTokenBudget(line, maxTokens));
      idx -= 1;
    }
    break;
  }
  return { text: out.join('\n'), startLineIndex: idx + 1 };
}

function sliceCharsToTokenBudget(text: string, maxTokens: number): string {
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
  return text.slice(0, lo);
}

function sliceCharsFromEndToTokenBudget(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || text.length === 0) return '';
  if (estimateTokens(text) <= maxTokens) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(text.slice(text.length - mid)) <= maxTokens) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return text.slice(text.length - lo);
}

function extractErrorFramesFromMiddle(
  middleLines: readonly string[],
  maxTokens: number,
): string {
  if (maxTokens <= 0 || middleLines.length === 0) return '';

  const blocks: string[][] = [];
  let i = 0;
  while (i < middleLines.length) {
    const line = middleLines[i]!;
    if (ERROR_HEADER_PATTERN.test(line)) {
      const isPythonTraceback = /Traceback \(most recent call last\)/i.test(line);
      const maxBlockLines = isPythonTraceback ? 48 : 16;
      const block: string[] = [line];
      let j = i + 1;
      while (j < middleLines.length && block.length < maxBlockLines) {
        const nextLine = middleLines[j]!;
        if (
          STACK_OR_ASSERT_CONTINUATION_PATTERN.test(nextLine) ||
          ERROR_HEADER_PATTERN.test(nextLine) ||
          (isPythonTraceback && /^\s+/.test(nextLine))
        ) {
          block.push(nextLine);
          j += 1;
          // Stop after the exception summary line at the bottom of a Python traceback.
          if (isPythonTraceback && /^[A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception):/.test(nextLine)) {
            break;
          }
        } else {
          break;
        }
      }
      // If a Python traceback hit maxBlockLines before its bottom exception line,
      // look ahead briefly for the exception line and preserve it (R1-L6).
      if (isPythonTraceback && block.length === maxBlockLines) {
        for (let k = j; k < Math.min(middleLines.length, j + 40); k += 1) {
          const candidate = middleLines[k]!;
          if (/^[A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception):/.test(candidate)) {
            block[block.length - 1] = candidate;
            j = k + 1;
            break;
          }
        }
      }
      blocks.push(block);
      i = j;
      continue;
    }
    i += 1;
  }

  if (blocks.length === 0) {
    return '';
  }

  const seen = new Set<string>();
  const selectedLines: string[] = [];
  let used = 0;

  for (const block of blocks) {
    // R1-L6: dedupe on header + tail signature so distinct tracebacks/FAIL blocks survive.
    const signature =
      block.length > 1
        ? `${block[0]!.trim()}\u0000${block[block.length - 1]!.trim()}`
        : block[0]!.trim();
    if (seen.has(signature)) continue;
    seen.add(signature);

    // For multi-line Python tracebacks, prioritize header + bottom exception line
    // if the full block would exceed remaining budget.
    const isTraceback =
      block.length > 2 && /Traceback \(most recent call last\)/i.test(block[0]!);
    const orderedBlock = isTraceback
      ? [block[0]!, block[block.length - 1]!, ...block.slice(1, -1)]
      : block;

    const fullBlockText = block.join('\n');
    const fitsFully = used + estimateTokens((selectedLines.length > 0 ? '\n' : '') + fullBlockText) <= maxTokens;
    const linesToEmit = fitsFully ? block : orderedBlock;

    for (const rawLine of linesToEmit) {
      const separator = selectedLines.length > 0 ? '\n' : '';
      const needed = estimateTokens(separator + rawLine);
      if (used + needed <= maxTokens) {
        selectedLines.push(rawLine);
        used += needed;
      } else if (selectedLines.length === 0) {
        const clipped = sliceCharsToTokenBudget(rawLine, maxTokens);
        if (clipped.length > 0) {
          selectedLines.push(clipped);
          used = estimateTokens(clipped);
        }
        return selectedLines.join('\n');
      } else {
        return selectedLines.join('\n');
      }
    }
  }

  return selectedLines.join('\n');
}

export interface SliceWorkerReportOptions {
  readonly archivePointer?: string;
  readonly fullLimitTokens?: number;
  readonly headTokens?: number;
  readonly errorFramesTokens?: number;
  readonly tailTokens?: number;
}

/**
 * Error-frame-preserving worker report slicer.
 * - Reports `<= 4,000` tokens pass intact.
 * - Reports `> 4,000` tokens slice to `head 800 + extracted_error_frames 400 + tail 800`
 *   plus an archive pointer so middle stack traces / AssertionError / TypeError / Error
 *   frames are never lost.
 */
export function sliceWorkerReport(
  rawReport: string,
  options: SliceWorkerReportOptions = {},
): ReportSlice {
  const fullLimit = options.fullLimitTokens ?? REPORT_FULL_LIMIT_TOKENS;
  const headBudget = options.headTokens ?? REPORT_HEAD_TOKENS;
  const errorBudget = options.errorFramesTokens ?? REPORT_ERROR_FRAMES_TOKENS;
  const tailBudget = options.tailTokens ?? REPORT_TAIL_TOKENS;

  const originalTokens = estimateTokens(rawReport);
  if (originalTokens <= fullLimit) {
    return {
      truncated: false,
      originalTokens,
      slicedTokens: originalTokens,
      head: rawReport,
      errorFrames: '',
      tail: '',
      combined: rawReport,
      ...(options.archivePointer !== undefined
        ? { archivePointer: options.archivePointer }
        : {}),
    };
  }

  const lines = rawReport.split(/\r?\n/);
  const { text: head, endLineIndex } = takePrefixByTokens(lines, headBudget);
  const { text: tail, startLineIndex } = takeSuffixByTokens(
    lines,
    tailBudget,
    endLineIndex,
  );
  const middleLines = lines.slice(endLineIndex, startLineIndex);
  const errorFrames = extractErrorFramesFromMiddle(middleLines, errorBudget);
  const archivePointer = options.archivePointer ?? 'archive://unspecified';

  const sections: string[] = [head];
  if (errorFrames.length > 0) {
    sections.push(
      `--- [extracted_error_frames] ---\n${errorFrames}`,
    );
  } else {
    sections.push(
      `--- [middle truncated: ${originalTokens} tok total] ---`,
    );
  }
  if (tail.length > 0) {
    sections.push(`--- [tail] ---\n${tail}`);
  }
  sections.push(`[archive: ${archivePointer}]`);

  const combined = sections.join('\n');
  const slicedTokens = estimateTokens(combined);

  return {
    truncated: true,
    originalTokens,
    slicedTokens,
    head,
    errorFrames,
    tail,
    combined,
    archivePointer,
  };
}
