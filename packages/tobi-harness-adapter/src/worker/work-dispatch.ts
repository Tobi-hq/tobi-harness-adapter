import { createHash, randomBytes } from 'node:crypto';
import type { WorkDispatchInput } from '../types/index.js';
import { TobiAdapterError } from '../types/index.js';

export interface BuiltWorkDispatch {
  readonly workId: string;
  readonly workerId: string;
  readonly nonce: string;
  readonly userMessage: string;
  readonly userVerbatimPrompt: string;
  readonly verbatimByteLength: number;
  readonly verbatimSha256: string;
  readonly decompositionGoal: string;
  readonly acceptanceCriteria: readonly string[];
  readonly scopedPaths: readonly string[];
  readonly contractIds: readonly string[];
  readonly modelTier: 'flash' | 'frontier';
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function escapeXmlText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function generateCollisionFreeNonce(content: string): string {
  for (let attempt = 0; attempt < 16; attempt++) {
    const nonce = randomBytes(12).toString('hex');
    if (
      !content.includes(`user_verbatim_prompt_${nonce}`) &&
      !content.includes(`chief_decomposition_${nonce}`)
    ) {
      return nonce;
    }
  }
  throw new TobiAdapterError('INTERNAL_ERROR', 'Failed to generate collision-free dispatch nonce');
}

/**
 * Deterministic `work_dispatch` builder.
 *
 * Concatenates the user's raw `userVerbatimPrompt` verbatim (byte-for-byte,
 * never trimmed, escaped, or paraphrased) inside a collision-resistant
 * nonce-tagged XML boundary with byte-length and SHA-256 metadata.
 * Chief's non-verbatim `<chief_decomposition>` attributes and body text are
 * strictly XML-escaped to prevent breakout or spoofing.
 */
export function buildWorkDispatch(input: WorkDispatchInput): BuiltWorkDispatch {
  if (!input.workId || input.workId.trim().length === 0) {
    throw new TobiAdapterError('INTERNAL_ERROR', 'work_dispatch requires a non-empty workId');
  }
  if (!input.workerId || input.workerId.trim().length === 0) {
    throw new TobiAdapterError('INTERNAL_ERROR', 'work_dispatch requires a non-empty workerId');
  }
  if (input.userVerbatimPrompt.length === 0) {
    throw new TobiAdapterError(
      'INTERNAL_ERROR',
      'work_dispatch requires a non-empty userVerbatimPrompt',
    );
  }
  if (input.decompositionGoal.trim().length === 0) {
    throw new TobiAdapterError(
      'INTERNAL_ERROR',
      'work_dispatch requires a non-empty decompositionGoal',
    );
  }

  const verbatimByteLength = Buffer.byteLength(input.userVerbatimPrompt, 'utf8');
  const verbatimSha256 = sha256Hex(input.userVerbatimPrompt);
  const nonce = generateCollisionFreeNonce(input.userVerbatimPrompt);
  const verbatimTag = `user_verbatim_prompt_${nonce}`;

  const criteriaLines =
    input.acceptanceCriteria.length > 0
      ? input.acceptanceCriteria.map((item, idx) => `${idx + 1}. ${escapeXmlText(item)}`).join('\n')
      : '(none specified)';

  const scopedLines =
    input.scopedPaths.length > 0
      ? input.scopedPaths.map((p) => `- ${escapeXmlText(p)}`).join('\n')
      : '(unscoped)';

  const contractLines =
    input.contractIds.length > 0
      ? input.contractIds.map((id) => `- ${escapeXmlText(id)}`).join('\n')
      : '(none)';

  const parts: string[] = [
    `<${verbatimTag} trust="human_original" nonce="${nonce}" bytes="${verbatimByteLength}" sha256="${verbatimSha256}">`,
    input.userVerbatimPrompt,
    `</${verbatimTag}>`,
    '',
    `<chief_decomposition work_id="${escapeXmlAttr(input.workId)}" worker_id="${escapeXmlAttr(input.workerId)}" model_tier="${escapeXmlAttr(input.modelTier)}">`,
    `Goal: ${escapeXmlText(input.decompositionGoal)}`,
    '',
    'Acceptance Criteria:',
    criteriaLines,
    '',
    'Scoped Paths:',
    scopedLines,
    '',
    'Contracts:',
    contractLines,
    '</chief_decomposition>',
  ];

  const userMessage = parts.join('\n');

  return {
    workId: input.workId,
    workerId: input.workerId,
    nonce,
    userMessage,
    userVerbatimPrompt: input.userVerbatimPrompt,
    verbatimByteLength,
    verbatimSha256,
    decompositionGoal: input.decompositionGoal,
    acceptanceCriteria: [...input.acceptanceCriteria],
    scopedPaths: [...input.scopedPaths],
    contractIds: [...input.contractIds],
    modelTier: input.modelTier,
  };
}

/**
 * Verifies that a built Worker user message contains the exact raw
 * `userVerbatimPrompt` without paraphrasing, trimming, or alteration.
 */
export function verifyVerbatimPreserved(userMessage: string, userVerbatimPrompt: string): boolean {
  if (userVerbatimPrompt.length === 0) return false;
  return userMessage.includes(userVerbatimPrompt);
}
