import path from 'node:path';
import type { PromotionTrigger } from '../types/index.js';

export const PROMOTION_DISJOINT_SUBTREE_THRESHOLD = 3;
export const PROMOTION_TOKEN_THRESHOLD = 50_000;
export const PROMOTION_MIN_PARALLEL_SLICES = 2;

export interface SoloSessionState {
  readonly sessionId: string;
  readonly mode: 'solo' | 'swarm';
  readonly touchedPaths: readonly string[];
  readonly plannedPaths: readonly string[];
  readonly estimatedTokens: number;
  readonly parallelizableSlices: number;
  readonly userVerbatimPrompt: string;
}

export interface TobifsCheckpoint {
  readonly workspaceId: string;
  readonly rev: string;
  readonly dirtyPaths: readonly string[];
  readonly snapshotRef: string;
}

export interface SwarmHandoffPayload {
  readonly fromSessionId: string;
  readonly mode: 'swarm';
  readonly trigger: PromotionTrigger;
  readonly checkpoint: TobifsCheckpoint;
  readonly userVerbatimPrompt: string;
  readonly moduleSubtrees: readonly string[];
  readonly estimatedTokens: number;
  readonly parallelizableSlices: number;
  readonly promotedAt: string;
}

/**
 * Extracts disjoint module subtree identifiers from a list of file paths.
 *
 * Examples:
 *  - `packages/auth/src/login.ts` -> `packages/auth`
 *  - `src/billing/invoice.ts` -> `src/billing`
 *  - `docs/guide.md` -> `docs`
 *  - `README.md` -> `README.md`
 */
export function extractModuleSubtrees(paths: readonly string[]): string[] {
  const subtrees = new Set<string>();
  for (const raw of paths) {
    const slashes = raw.replace(/\\/g, '/').trim();
    if (slashes.length === 0) continue;
    const normalized = path.posix
      .normalize(slashes)
      .replace(/^(?:\.\/)+/, '')
      .replace(/^\/+/, '');
    if (
      normalized.length === 0 ||
      normalized === '.' ||
      normalized === '..' ||
      normalized.startsWith('../')
    ) {
      continue;
    }
    const segments = normalized.split('/').filter((s) => s.length > 0 && s !== '.');
    if (segments.length >= 2) {
      subtrees.add(`${segments[0]}/${segments[1]}`);
    } else if (segments.length === 1) {
      subtrees.add(segments[0]);
    }
  }
  return [...subtrees].sort((a, b) => a.localeCompare(b));
}

/**
 * Evaluates whether a `K=1` frontier solo session should promote to a swarm.
 *
 * Promotes when:
 *  - `>= 3` disjoint module subtrees are touched/planned, OR
 *  - `>= 50,000` estimated tokens AND `>= 2` parallelizable slices.
 */
export function evaluateSoloPromotion(state: SoloSessionState): PromotionTrigger {
  const allPaths = [...state.touchedPaths, ...state.plannedPaths];
  const moduleSubtrees = extractModuleSubtrees(allPaths);

  if (moduleSubtrees.length >= PROMOTION_DISJOINT_SUBTREE_THRESHOLD) {
    return {
      shouldPromote: true,
      reason: 'disjoint_subtrees',
      moduleSubtrees,
      estimatedTokens: state.estimatedTokens,
      parallelizableSlices: state.parallelizableSlices,
    };
  }

  if (
    state.estimatedTokens >= PROMOTION_TOKEN_THRESHOLD &&
    state.parallelizableSlices >= PROMOTION_MIN_PARALLEL_SLICES
  ) {
    return {
      shouldPromote: true,
      reason: 'context_parallel_slices',
      moduleSubtrees,
      estimatedTokens: state.estimatedTokens,
      parallelizableSlices: state.parallelizableSlices,
    };
  }

  return {
    shouldPromote: false,
    moduleSubtrees,
    estimatedTokens: state.estimatedTokens,
    parallelizableSlices: state.parallelizableSlices,
  };
}

/**
 * Executes `promote_to_swarm`: checkpoints `tobifs` workspace state and builds
 * the `tobi-collab` handoff payload for Chief of Staff orchestration.
 */
export async function promoteToSwarm(
  state: SoloSessionState,
  checkpointWorkspace: (sessionId: string) => Promise<TobifsCheckpoint>,
  now: () => string = () => new Date().toISOString(),
): Promise<SwarmHandoffPayload | null> {
  const trigger = evaluateSoloPromotion(state);
  if (!trigger.shouldPromote) {
    return null;
  }

  const checkpoint = await checkpointWorkspace(state.sessionId);

  return {
    fromSessionId: state.sessionId,
    mode: 'swarm',
    trigger,
    checkpoint,
    userVerbatimPrompt: state.userVerbatimPrompt,
    moduleSubtrees: trigger.moduleSubtrees,
    estimatedTokens: state.estimatedTokens,
    parallelizableSlices: state.parallelizableSlices,
    promotedAt: now(),
  };
}

export class SoloBypassController {
  private mode: 'solo' | 'swarm' = 'solo';
  private lastHandoff: SwarmHandoffPayload | undefined;

  get currentMode(): 'solo' | 'swarm' {
    return this.mode;
  }

  get handoff(): SwarmHandoffPayload | undefined {
    return this.lastHandoff;
  }

  evaluate(state: Omit<SoloSessionState, 'mode'>): PromotionTrigger {
    return evaluateSoloPromotion({ ...state, mode: this.mode });
  }

  async checkAndPromote(
    state: Omit<SoloSessionState, 'mode'>,
    checkpointWorkspace: (sessionId: string) => Promise<TobifsCheckpoint>,
    now?: () => string,
  ): Promise<SwarmHandoffPayload | null> {
    if (this.mode === 'swarm') {
      return this.lastHandoff ?? null;
    }
    const payload = await promoteToSwarm(
      { ...state, mode: this.mode },
      checkpointWorkspace,
      now,
    );
    if (payload) {
      this.mode = 'swarm';
      this.lastHandoff = payload;
    }
    return payload;
  }
}
