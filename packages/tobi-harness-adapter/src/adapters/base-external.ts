import { spawn, type ChildProcess } from 'node:child_process';
import type {
  AuthMode,
  CollabDelta,
  ExternalRespawnReason,
  GlassBoxEvent,
  GlassBoxEventKind,
  SubscriptionAuthDisclosure,
  TobiWorkerRuntime,
  WorkerAdapterId,
  WorkerCapabilities,
  WorkerHealthStatus,
  WorkerLaunchConfig,
  WorkerTurnInput,
  WorkerTurnResult,
} from '../types/index.js';
import { TobiAdapterError } from '../types/index.js';

export const POOL2_AGENT_SDK_DISCLOSURE_DATE = 'June 15, 2026';

export const POOL2_DEFAULT_WARNING =
  'Subscription OAuth Pool 2 billing applies: effective June 15, 2026, headless Agent SDK / `claude -p` runs consume the Pool 2 monthly credit allocation rather than unlimited interactive chat quota. Use BYOK API keys for predictable per-token billing.';

export function createExternalCapabilities(
  overrides: {
    supportsEndOfBatchDelta: boolean;
    supportsPreToolUseLock: boolean;
    supportsGracefulCancel: boolean;
    supportsStepGlassboxEvents: boolean;
    authMode?: AuthMode;
  },
): WorkerCapabilities {
  return {
    tier: 'basic_external',
    supportsEndOfBatchDelta: overrides.supportsEndOfBatchDelta,
    supportsPreToolUseLock: overrides.supportsPreToolUseLock,
    supportsGracefulCancel: overrides.supportsGracefulCancel,
    supportsCompactRestart: false,
    supportsInlineSandboxCompute: false,
    supportsStepGlassboxEvents: overrides.supportsStepGlassboxEvents,
    supportsPtc: false,
    authMode: overrides.authMode ?? 'unknown',
  };
}

/**
 * Enforces non-root UID inside `tobi-sandbox` OCI containers.
 * Whenever `sandboxContainerId` is set, `containerUid` MUST be explicitly provided as a positive integer.
 */
export function assertNonRootContainerUid(config: WorkerLaunchConfig): void {
  if (config.sandboxContainerId === undefined) {
    return;
  }
  if (
    typeof config.containerUid !== 'number' ||
    !Number.isInteger(config.containerUid) ||
    config.containerUid <= 0
  ) {
    throw new TobiAdapterError(
      'SANDBOX_POLICY_DENIED',
      `Refusing to launch external worker "${config.workerId}" inside OCI container "${config.sandboxContainerId}" without an explicit positive non-root containerUid (got ${String(config.containerUid)}).`,
      {
        details: {
          workerId: config.workerId,
          sandboxContainerId: config.sandboxContainerId,
          containerUid: config.containerUid,
        },
      },
    );
  }
}

/**
 * Enforces inner kernel sandbox bypass (`bwrap`/Landlock/Seatbelt) inside OCI containers
 * to prevent nested user-namespace `EPERM` failures.
 */
export function assertInnerSandboxDisabledInOci(config: WorkerLaunchConfig): void {
  if (config.sandboxContainerId !== undefined && !config.disableInnerKernelSandbox) {
    throw new TobiAdapterError(
      'SANDBOX_POLICY_DENIED',
      `Inner kernel sandbox must be disabled (disableInnerKernelSandbox: true) when running "${config.workerId}" inside OCI container "${config.sandboxContainerId}".`,
      {
        details: {
          workerId: config.workerId,
          sandboxContainerId: config.sandboxContainerId,
        },
      },
    );
  }
}

/**
 * Enriches subscription auth disclosure with explicit June 15, 2026 Pool 2 warning when needed.
 */
export function enrichAuthDisclosure(
  disclosure: SubscriptionAuthDisclosure,
  configDirEnvVar: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME',
): SubscriptionAuthDisclosure {
  if (disclosure.authMode === 'subscription_oauth_pool2') {
    return {
      ...disclosure,
      poolLabel: disclosure.poolLabel ?? 'Pool 2 Agent SDK monthly credit allocation',
      configDirEnvVar: disclosure.optInConfigMount ? configDirEnvVar : undefined,
      poolWarning: disclosure.poolWarning ?? POOL2_DEFAULT_WARNING,
    };
  }
  return {
    ...disclosure,
    configDirEnvVar: disclosure.optInConfigMount ? configDirEnvVar : undefined,
  };
}

const SENSITIVE_EXTERNAL_ENV_KEY_PATTERN =
  /(?:API_KEY|AUTH|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|COOKIE|SESSION_KEY|AWS_|GCP_|GOOGLE_|AZURE_|OPENAI_|ANTHROPIC_|GEMINI_|DEEPSEEK_|MINIMAX_|GH_TOKEN|GITHUB_|GITLAB_|NPM_TOKEN|HF_TOKEN|SLACK_|DISCORD_|TELEGRAM_|STRIPE_|DATABASE_URL|SSH_AUTH_SOCK)/i;

const CONFIG_DIR_ENV_VARS = new Set(['CLAUDE_CONFIG_DIR', 'CODEX_HOME']);

/**
 * Builds child environment, unconditionally stripping BOTH `CLAUDE_CONFIG_DIR` and `CODEX_HOME`
 * (case-insensitive) unless explicitly opted in for the matching `optInEnvVar`, AND stripping
 * sensitive host credential/API-key patterns matching `browser-sandbox.ts`.
 */
export function buildSanitizedEnv(
  baseEnv: Readonly<Record<string, string>> | undefined,
  optInEnvVar: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME',
  optInConfigMount: boolean,
  extraEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const result: Record<string, string> = {};
  const shouldInclude = (key: string, fromExtra: boolean): boolean => {
    const upper = key.toUpperCase();
    if (CONFIG_DIR_ENV_VARS.has(upper)) {
      return optInConfigMount && upper === optInEnvVar;
    }
    if (!fromExtra && SENSITIVE_EXTERNAL_ENV_KEY_PATTERN.test(key)) {
      return false;
    }
    return true;
  };

  if (baseEnv) {
    for (const [k, v] of Object.entries(baseEnv)) {
      if (shouldInclude(k, false)) {
        result[k] = v;
      }
    }
  }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (shouldInclude(k, true)) {
        result[k] = v;
      }
    }
  }
  return result;
}

const CJK_TOKEN_REGEX = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g;

/**
 * Deterministic CJK-aware token estimator aligned with `chief` and `worker`.
 * Counts each CJK/Hangul/Fullwidth character as 1 token and remaining UTF-8 bytes at ~4 bytes/token.
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  const cjkMatches = text.match(CJK_TOKEN_REGEX);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkText = cjkCount > 0 ? text.replace(CJK_TOKEN_REGEX, '') : text;
  const nonCjkBytes = Buffer.byteLength(nonCjkText, 'utf8');
  return cjkCount + Math.ceil(nonCjkBytes / 4);
}

export function truncateToTokenBudget(
  text: string,
  maxTokens: number,
): { text: string; truncated: boolean; originalTokens: number; tokens: number } {
  const originalTokens = estimateTokens(text);
  const maxChars = Math.max(0, maxTokens * 4);
  if (text.length <= maxChars) {
    return { text, truncated: false, originalTokens, tokens: originalTokens };
  }
  const suffix = '\n...[truncated]';
  const keep = Math.max(0, maxChars - suffix.length);
  const truncatedText = maxChars <= suffix.length ? text.slice(0, maxChars) : `${text.slice(0, keep)}${suffix}`;
  return {
    text: truncatedText,
    truncated: true,
    originalTokens,
    tokens: estimateTokens(truncatedText),
  };
}

/**
 * Computes per-turn incremental USD cost by diffing cumulative `total_cost_usd`
 * reported across `--resume` invocations.
 */
export function computeIncrementalCostUsd(
  previousCumulative: number | undefined,
  currentCumulative: number | undefined,
): { cumulative: number | undefined; delta: number | undefined } {
  if (currentCumulative === undefined || !Number.isFinite(currentCumulative)) {
    return { cumulative: previousCumulative, delta: undefined };
  }
  const normalizedCurrent = Math.max(0, Number(currentCumulative.toFixed(10)));
  if (previousCumulative === undefined || !Number.isFinite(previousCumulative)) {
    return { cumulative: normalizedCurrent, delta: normalizedCurrent };
  }
  if (normalizedCurrent < previousCumulative) {
    // New session reset (cumulative dropped below previous baseline).
    return { cumulative: normalizedCurrent, delta: normalizedCurrent };
  }
  const delta = Math.max(0, Number((normalizedCurrent - previousCumulative).toFixed(10)));
  return { cumulative: normalizedCurrent, delta };
}

/**
 * Parses newline-delimited JSON chunks while preserving an incomplete trailing line.
 */
export function parseJsonLines(chunk: string): {
  events: Record<string, unknown>[];
  remainder: string;
} {
  const events: Record<string, unknown>[] = [];
  const lines = chunk.split(/\r?\n/);
  const remainder = lines.pop() ?? '';

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        events.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Skip non-JSON diagnostic lines.
    }
  }
  return { events, remainder };
}

export interface ProcessKillDeps {
  readonly killFn?: (pid: number, signal: NodeJS.Signals | 0) => void;
  readonly sleepFn?: (ms: number) => Promise<void>;
  readonly platform?: NodeJS.Platform;
  readonly pollIntervalMs?: number;
}

function isEsrchError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 'ESRCH'
  );
}

/**
 * Safely signals a POSIX process group (`-pgid`) with ESRCH tolerance.
 * Returns `true` if a live process group was signaled, `false` if already gone (ESRCH) or invalid pid.
 */
export function killProcessGroup(
  pid: number | undefined,
  signal: NodeJS.Signals | 0 = 'SIGTERM',
  deps: Pick<ProcessKillDeps, 'killFn' | 'platform'> = {},
): boolean {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  const killFn = deps.killFn ?? process.kill.bind(process);
  const platform = deps.platform ?? process.platform;
  const target = platform === 'win32' ? pid : -pid;

  try {
    killFn(target, signal);
    return true;
  } catch (err) {
    if (isEsrchError(err)) {
      return false;
    }
    throw err;
  }
}

/**
 * Sends SIGTERM to `-pgid`, waits up to `graceMs` for clean exit, then escalates to SIGKILL.
 * Completely ESRCH-safe so reaping already-exited workers never throws.
 */
export async function reapProcessGroup(
  pid: number | undefined,
  graceMs = 5_000,
  deps: ProcessKillDeps = {},
): Promise<{ signaled: boolean; escalatedToSigkill: boolean }> {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
    return { signaled: false, escalatedToSigkill: false };
  }
  const sleepFn =
    deps.sleepFn ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pollIntervalMs = Math.max(10, Math.min(100, deps.pollIntervalMs ?? 50));

  const termSent = killProcessGroup(pid, 'SIGTERM', deps);
  if (!termSent) {
    return { signaled: false, escalatedToSigkill: false };
  }

  let waited = 0;
  while (waited < graceMs) {
    const alive = killProcessGroup(pid, 0, deps);
    if (!alive) {
      return { signaled: true, escalatedToSigkill: false };
    }
    const step = Math.min(pollIntervalMs, graceMs - waited);
    await sleepFn(step);
    waited += step;
  }

  const stillAlive = killProcessGroup(pid, 0, deps);
  if (!stillAlive) {
    return { signaled: true, escalatedToSigkill: false };
  }

  const killed = killProcessGroup(pid, 'SIGKILL', deps);
  return { signaled: true, escalatedToSigkill: killed };
}

let glassBoxSeq = 0;
export function buildGlassBoxEvent(
  kind: GlassBoxEventKind,
  sessionId: string,
  summary: string,
  extra?: Partial<Omit<GlassBoxEvent, 'id' | 'kind' | 'sessionId' | 'summary' | 'timestampMs'>>,
): GlassBoxEvent {
  glassBoxSeq += 1;
  return {
    id: `gb-${Date.now()}-${glassBoxSeq}`,
    kind,
    sessionId,
    summary,
    workerId: extra?.workerId,
    turnId: extra?.turnId,
    toolName: extra?.toolName,
    durationMs: extra?.durationMs,
    tokens: extra?.tokens,
    costUsd: extra?.costUsd,
    metadata: extra?.metadata,
    timestampMs: Date.now(),
  };
}

function escapeXmlValue(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatWorkerPrompt(
  input: WorkerTurnInput,
  queuedDeltas: readonly CollabDelta[] = [],
  options?: { readonly maxDeltaContextTokens?: number },
): string {
  const parts: string[] = [
    input.userVerbatimPrompt.trim(),
    '',
    `## Decomposition Goal`,
    input.decompositionGoal.trim(),
  ];

  if (input.acceptanceCriteria.length > 0) {
    parts.push('', '## Acceptance Criteria');
    for (const criterion of input.acceptanceCriteria) {
      parts.push(`- ${criterion}`);
    }
  }

  const allDeltas = [...(input.pendingDeltas ?? []), ...queuedDeltas];
  if (allDeltas.length > 0) {
    const renderedDeltas = allDeltas.map((delta) => {
      const trust = delta.trust === 'untrusted' ? 'untrusted' : 'harness';
      const tag = delta.kind === 'PEER_DISCOVERY' && trust === 'untrusted'
        ? 'peer_discovery'
        : 'collab_delta';
      const attrs = [
        `trust="${trust}"`,
        `id="${escapeXmlValue(delta.id)}"`,
        ...(delta.contractId ? [`contract_id="${escapeXmlValue(delta.contractId)}"`] : []),
        ...(delta.version !== undefined ? [`version="${escapeXmlValue(String(delta.version))}"`] : []),
        ...(delta.breaking ? ['breaking="true"'] : []),
      ].join(' ');
      return `<${tag} ${attrs}>${escapeXmlValue(delta.summary)}</${tag}>`;
    });

    let deltaBlock = renderedDeltas.join('\n');
    if (options?.maxDeltaContextTokens !== undefined) {
      deltaBlock = truncateToTokenBudget(deltaBlock, options.maxDeltaContextTokens).text;
    }

    parts.push('', '## Collaboration Deltas', deltaBlock);
  }

  return parts.join('\n');
}

export function extractProgressSummary(
  events: readonly GlassBoxEvent[],
  finalText: string,
  changedPaths: readonly string[],
  maxTokens = 500,
): string {
  const lines: string[] = [];
  if (changedPaths.length > 0) {
    lines.push(`Changed files (${changedPaths.length}): ${changedPaths.slice(0, 15).join(', ')}`);
  }
  const toolEvents = events.filter((ev) => ev.kind === 'tool_call_end' || ev.kind === 'error');
  if (toolEvents.length > 0) {
    lines.push('Recent actions:');
    for (const ev of toolEvents.slice(-8)) {
      lines.push(`- ${ev.summary}`);
    }
  }
  if (finalText.trim().length > 0) {
    lines.push('Last output:');
    lines.push(finalText.trim());
  }
  const combined = lines.length > 0 ? lines.join('\n') : 'No progress recorded before respawn.';
  return truncateToTokenBudget(combined, maxTokens).text;
}

export interface SubprocessExecRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly stdinData?: string;
  readonly signal?: AbortSignal;
  readonly onStdoutLine?: (line: string) => void;
  readonly onStderrLine?: (line: string) => void;
  readonly onSpawn?: (pid: number | undefined) => void;
}

export interface SubprocessExecResponse {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdoutLines: readonly string[];
  readonly stderrLines: readonly string[];
  readonly pid?: number;
}

export interface SubprocessRunner {
  run(request: SubprocessExecRequest): Promise<SubprocessExecResponse>;
}

/**
 * Default Node.js subprocess runner launching children in a detached process group
 * so `-pgid` termination reaps the full process tree cleanly.
 */
export const nodeSubprocessRunner: SubprocessRunner = {
  run(request: SubprocessExecRequest): Promise<SubprocessExecResponse> {
    return new Promise((resolve, reject) => {
      const child: ChildProcess = spawn(request.command, [...request.args], {
        cwd: request.cwd,
        env: { ...request.env },
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });

      const stdoutLines: string[] = [];
      const stderrLines: string[] = [];
      let stdoutRem = '';
      let stderrRem = '';

      request.onSpawn?.(child.pid);

      const onAbort = () => {
        killProcessGroup(child.pid, 'SIGTERM');
      };
      request.signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout?.on('data', (chunk: Buffer | string) => {
        const text = stdoutRem + chunk.toString('utf8');
        const parts = text.split(/\r?\n/);
        stdoutRem = parts.pop() ?? '';
        for (const line of parts) {
          stdoutLines.push(line);
          request.onStdoutLine?.(line);
        }
      });

      child.stderr?.on('data', (chunk: Buffer | string) => {
        const text = stderrRem + chunk.toString('utf8');
        const parts = text.split(/\r?\n/);
        stderrRem = parts.pop() ?? '';
        for (const line of parts) {
          stderrLines.push(line);
          request.onStderrLine?.(line);
        }
      });

      if (request.stdinData !== undefined) {
        child.stdin?.write(request.stdinData);
      }
      child.stdin?.end();

      child.once('error', (err) => {
        request.signal?.removeEventListener('abort', onAbort);
        reject(err);
      });

      child.once('close', (exitCode, signal) => {
        request.signal?.removeEventListener('abort', onAbort);
        if (stdoutRem.trim()) {
          stdoutLines.push(stdoutRem);
          request.onStdoutLine?.(stdoutRem);
        }
        if (stderrRem.trim()) {
          stderrLines.push(stderrRem);
          request.onStderrLine?.(stderrRem);
        }
        resolve({
          exitCode,
          signal,
          stdoutLines,
          stderrLines,
          pid: child.pid,
        });
      });
    });
  },
};

export interface BaseExternalAdapterOptions {
  readonly runner?: SubprocessRunner;
  readonly killDeps?: ProcessKillDeps;
  readonly command?: string;
}

export abstract class BaseExternalAdapter implements TobiWorkerRuntime {
  abstract readonly id: WorkerAdapterId;
  protected _capabilities: WorkerCapabilities;
  protected config?: WorkerLaunchConfig;
  protected sessionId?: string;
  protected currentPid?: number;
  protected alive = false;
  protected lastHeartbeatMs?: number;
  protected lastCumulativeCostUsd?: number;
  protected readonly deltaQueue: CollabDelta[] = [];
  protected readonly recentEvents: GlassBoxEvent[] = [];
  protected readonly changedPathsSet = new Set<string>();
  protected lastFinalText = '';
  protected readonly runner: SubprocessRunner;
  protected readonly killDeps: ProcessKillDeps;
  protected readonly commandOverride?: string;
  protected activeAbortController?: AbortController;

  constructor(
    capabilities: WorkerCapabilities,
    options: BaseExternalAdapterOptions = {},
  ) {
    this._capabilities = capabilities;
    this.runner = options.runner ?? nodeSubprocessRunner;
    this.killDeps = options.killDeps ?? {};
    this.commandOverride = options.command;
  }

  get capabilities(): WorkerCapabilities {
    return this._capabilities;
  }

  getLastCumulativeCostUsd(): number | undefined {
    return this.lastCumulativeCostUsd;
  }

  getQueuedDeltas(): readonly CollabDelta[] {
    return this.deltaQueue;
  }

  protected requireConfig(): WorkerLaunchConfig {
    if (!this.config) {
      throw new TobiAdapterError(
        'INTERNAL_ERROR',
        `Adapter "${this.id}" has not been started; call start(config) first.`,
      );
    }
    return this.config;
  }

  protected recordEvent(
    event: GlassBoxEvent,
    callback?: (event: GlassBoxEvent) => void,
  ): void {
    this.recentEvents.push(event);
    this.lastHeartbeatMs = event.timestampMs;
    callback?.(event);
  }

  async start(config: WorkerLaunchConfig): Promise<void> {
    assertNonRootContainerUid(config);
    assertInnerSandboxDisabledInOci(config);
    this.config = config;
    this.sessionId = config.resumeSessionId ?? `${this.id}-${config.workerId}`;
    this.alive = true;
    this.lastHeartbeatMs = Date.now();
    this._capabilities = {
      ...this._capabilities,
      authMode: config.authDisclosure.authMode,
    };
  }

  abstract runTurn(input: WorkerTurnInput): Promise<WorkerTurnResult>;

  async injectDeltas(
    deltas: readonly CollabDelta[],
  ): Promise<'queued' | 'injected' | 'respawn_required'> {
    if (deltas.length === 0) return 'queued';

    const hasBreaking = deltas.some(
      (d) => d.breaking || d.kind === 'REVERSION_CASCADE',
    );
    const totalTokens = deltas.reduce((sum, d) => sum + d.estimatedTokens, 0);

    if (hasBreaking && (!this._capabilities.supportsPreToolUseLock || totalTokens >= 15_000)) {
      this.deltaQueue.push(...deltas);
      return 'respawn_required';
    }

    this.deltaQueue.push(...deltas);
    return this._capabilities.supportsEndOfBatchDelta ? 'injected' : 'queued';
  }

  async cancel(_reason: string, graceMs = 5_000): Promise<void> {
    this.activeAbortController?.abort();
    if (this.currentPid !== undefined) {
      await reapProcessGroup(this.currentPid, graceMs, this.killDeps);
      this.currentPid = undefined;
    }
    this.alive = false;
  }

  async checkpointAndRespawn(
    _reason: ExternalRespawnReason,
  ): Promise<{ readonly progressSummary: string }> {
    const progressSummary = extractProgressSummary(
      this.recentEvents,
      this.lastFinalText,
      [...this.changedPathsSet],
      500,
    );
    if (this.currentPid !== undefined) {
      await reapProcessGroup(this.currentPid, 5_000, this.killDeps);
      this.currentPid = undefined;
    }
    this.sessionId = this.config
      ? `${this.id}-${this.config.workerId}-${Date.now()}`
      : undefined;
    this.lastCumulativeCostUsd = undefined;
    this.deltaQueue.length = 0;
    // Clear prior-generation progress state after extracting progressSummary.
    this.changedPathsSet.clear();
    this.recentEvents.length = 0;
    this.lastFinalText = '';
    this.alive = true;
    this.lastHeartbeatMs = Date.now();
    return { progressSummary };
  }

  async health(): Promise<WorkerHealthStatus> {
    return {
      alive: this.alive,
      sessionId: this.sessionId,
      lastHeartbeatMs: this.lastHeartbeatMs,
      pid: this.currentPid,
    };
  }

  async dispose(): Promise<void> {
    this.activeAbortController?.abort();
    if (this.currentPid !== undefined) {
      await reapProcessGroup(this.currentPid, 1_000, this.killDeps);
      this.currentPid = undefined;
    }
    this.alive = false;
  }
}
