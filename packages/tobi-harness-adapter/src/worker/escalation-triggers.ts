import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { CollabDelta, EscalationRecord, EscalationTriggerReason, OriginChannel } from '../types/index.js';

export const CONSECUTIVE_REGRESSION_THRESHOLD = 2;

export interface TestRunObservation {
  readonly passed: number;
  readonly failed: number;
  readonly regressedTests?: readonly string[];
}

export interface WorkerObservation {
  readonly workId: string;
  readonly workerId: string;
  readonly toolOutput?: string;
  readonly attemptedPaths?: readonly string[];
  readonly policyDeniedPath?: string;
  readonly missingContractImports?: readonly string[];
  readonly testRun?: TestRunObservation;
  readonly originChannel?: OriginChannel;
}

export interface EscalationTriggerResult {
  readonly triggered: boolean;
  readonly status: 'BLOCKED' | 'CONTRACT_PROPOSE' | null;
  readonly reason?: EscalationTriggerReason;
  readonly escalation?: EscalationRecord;
  readonly collabDelta?: CollabDelta;
}

export interface EscalationTriggersOptions {
  readonly protectedPaths?: readonly string[];
  readonly regressionThreshold?: number;
  readonly nextSeq?: () => number;
  readonly now?: () => string;
}

const MISSING_IMPORT_PATTERNS: readonly RegExp[] = [
  /ERR_MODULE_NOT_FOUND[^\n]*['"]([^'"]*contracts?[^'"]*)['"]/i,
  /Cannot find module\s+['"]([^'"]*contracts?[^'"]*)['"]/i,
  /error TS2307:\s*Cannot find module\s+['"]([^'"]*contracts?[^'"]*)['"]/i,
  /error TS2305:\s*Module\s+['"]([^'"]*contracts?[^'"]*)['"]\s+has no exported member\s+['"]([^'"]+)['"]/i,
];

function globToRegExp(glob: string): RegExp {
  const normalized = glob.replace(/\\/g, '/').replace(/^\.\//, '');
  let regex = '^';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 2;
        } else {
          regex += '.*';
          i += 1;
        }
      } else {
        regex += '[^/]*';
      }
    } else if (ch === '?') {
      regex += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += '$';
  return new RegExp(regex);
}

const PROTECTED_METADATA_ROOTS = new Set(['.tobi-verify', '.tobifs', '.tobi-collab']);

function normalizeForProtectedMatch(raw: string): string {
  const slashes = raw.replace(/\\/g, '/');
  const normalized = path.posix.normalize(slashes);
  return normalized.replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
}

function stripLeadingParentTraversal(normalized: string): string {
  return normalized.replace(/^(?:\.\.\/)+/, '');
}

function matchesProtectedPath(targetPath: string, patterns: readonly string[]): string | null {
  const normalized = normalizeForProtectedMatch(targetPath);
  const lowerNormalized = normalized.toLowerCase();
  const strippedLower = stripLeadingParentTraversal(lowerNormalized);

  // R2-S8: unconditionally match protected metadata dirs case-insensitively
  // including leading `../` traversal forms (e.g. `../.tobi-verify/v.json`).
  const firstSegment = strippedLower.split('/')[0];
  if (firstSegment && PROTECTED_METADATA_ROOTS.has(firstSegment)) {
    return `${firstSegment}/**`;
  }

  for (const pattern of patterns) {
    const normalizedPattern = normalizeForProtectedMatch(pattern).toLowerCase();
    const re = globToRegExp(normalizedPattern);
    if (re.test(lowerNormalized) || re.test(strippedLower)) {
      return pattern;
    }
  }
  return null;
}

function detectMissingContractImports(output: string): string[] {
  const found = new Set<string>();
  for (const pattern of MISSING_IMPORT_PATTERNS) {
    const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
    for (const match of output.matchAll(global)) {
      if (match[1]) {
        found.add(match[2] ? `${match[1]}#${match[2]}` : match[1]);
      }
    }
  }
  return [...found];
}

/**
 * Deterministic Flash escalation trigger monitor.
 *
 * Automatically emits `BLOCKED` / `CONTRACT_PROPOSE` without relying on Flash
 * self-assessment when any of the following occurs:
 *  1. Missing contract imports
 *  2. `protected_paths` failures
 *  3. 2 consecutive test regressions
 */
export class EscalationTriggerMonitor {
  private readonly protectedPaths: readonly string[];
  private readonly regressionThreshold: number;
  private readonly nextSeq: () => number;
  private readonly now: () => string;
  private consecutiveRegressions = 0;
  private seqCounter = 0;

  constructor(options: EscalationTriggersOptions = {}) {
    this.protectedPaths = options.protectedPaths ?? ['.tobi-verify/**'];
    this.regressionThreshold = options.regressionThreshold ?? CONSECUTIVE_REGRESSION_THRESHOLD;
    this.nextSeq = options.nextSeq ?? (() => ++this.seqCounter);
    this.now = options.now ?? (() => new Date().toISOString());
  }

  getConsecutiveRegressions(): number {
    return this.consecutiveRegressions;
  }

  resetRegressions(): void {
    this.consecutiveRegressions = 0;
  }

  evaluate(obs: WorkerObservation): EscalationTriggerResult {
    // 1. Protected path failure -> immediate BLOCKED / ESCALATE_HUMAN
    const deniedCandidate = obs.policyDeniedPath;
    if (deniedCandidate) {
      const matched = matchesProtectedPath(deniedCandidate, this.protectedPaths) ?? deniedCandidate;
      return this.emit(obs, 'BLOCKED', 'protected_path_failure', {
        summary: `Protected path failure on '${deniedCandidate}' (rule: ${matched})`,
        details: { path: deniedCandidate, matchedPattern: matched },
        requiresHuman: true,
        deltaKind: 'ESCALATE_HUMAN',
      });
    }

    if (obs.attemptedPaths && obs.attemptedPaths.length > 0) {
      for (const candidate of obs.attemptedPaths) {
        const matched = matchesProtectedPath(candidate, this.protectedPaths);
        if (matched) {
          return this.emit(obs, 'BLOCKED', 'protected_path_failure', {
            summary: `Attempted access to protected path '${candidate}' (rule: ${matched})`,
            details: { path: candidate, matchedPattern: matched },
            requiresHuman: true,
            deltaKind: 'ESCALATE_HUMAN',
          });
        }
      }
    }

    // 2. Missing contract import -> CONTRACT_PROPOSE
    const explicitMissing = obs.missingContractImports ?? [];
    const scannedMissing = obs.toolOutput ? detectMissingContractImports(obs.toolOutput) : [];
    const allMissing = [...new Set([...explicitMissing, ...scannedMissing])];
    if (allMissing.length > 0) {
      return this.emit(obs, 'CONTRACT_PROPOSE', 'missing_contract_import', {
        summary: `Missing contract import(s): ${allMissing.join(', ')}`,
        details: { missingImports: allMissing },
        requiresHuman: false,
        deltaKind: 'CONTRACT_PROPOSE',
      });
    }

    // 3. Consecutive test regressions (threshold = 2) -> BLOCKED / ESCALATE_HUMAN
    if (obs.testRun) {
      const hasRegression =
        obs.testRun.failed > 0 ||
        (obs.testRun.regressedTests !== undefined && obs.testRun.regressedTests.length > 0);
      if (hasRegression) {
        this.consecutiveRegressions += 1;
        if (this.consecutiveRegressions >= this.regressionThreshold) {
          return this.emit(obs, 'BLOCKED', 'consecutive_test_regressions', {
            summary: `Reached ${this.consecutiveRegressions} consecutive test regressions (failed=${obs.testRun.failed})`,
            details: {
              consecutiveRegressions: this.consecutiveRegressions,
              failed: obs.testRun.failed,
              passed: obs.testRun.passed,
              regressedTests: obs.testRun.regressedTests ?? [],
            },
            requiresHuman: false,
            deltaKind: 'ESCALATE_HUMAN',
          });
        }
      } else {
        this.consecutiveRegressions = 0;
      }
    }

    return { triggered: false, status: null };
  }

  private emit(
    obs: WorkerObservation,
    status: 'BLOCKED' | 'CONTRACT_PROPOSE',
    reason: EscalationTriggerReason,
    spec: {
      summary: string;
      details: Readonly<Record<string, unknown>>;
      requiresHuman: boolean;
      deltaKind: 'ESCALATE_HUMAN' | 'CONTRACT_PROPOSE';
    },
  ): EscalationTriggerResult {
    const createdAt = this.now();
    const id = `esc-${randomUUID()}`;
    const escalation: EscalationRecord = {
      id,
      workId: obs.workId,
      workerId: obs.workerId,
      reason,
      summary: spec.summary,
      details: spec.details,
      requiresHuman: spec.requiresHuman,
      ...(obs.originChannel ? { originChannel: obs.originChannel } : {}),
      createdAt,
    };
    const collabDelta: CollabDelta = {
      id: `delta-${id}`,
      seq: this.nextSeq(),
      kind: spec.deltaKind,
      breaking: false,
      trust: 'harness',
      summary: `[${status}] ${spec.summary}`,
      payload: {
        escalationId: id,
        workId: obs.workId,
        workerId: obs.workerId,
        reason,
        ...spec.details,
      },
      estimatedTokens: Math.ceil(spec.summary.length / 4) + 32,
      requiresAck: false,
      createdAt,
    };
    return {
      triggered: true,
      status,
      reason,
      escalation,
      collabDelta,
    };
  }
}
