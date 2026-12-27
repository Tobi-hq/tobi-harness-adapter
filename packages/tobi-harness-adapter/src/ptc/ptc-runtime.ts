import { Worker } from 'node:worker_threads';
import { TobiAdapterError } from '../types/errors.js';
import { PTC_DIRECT_ONLY_TOOLS } from '../types/wire.js';
import type {
  PtcClockState,
  PtcExecutionRequest,
  PtcExecutionResult,
  PtcLockMode,
  PtcRole,
} from '../types/wire.js';
import {
  ALLOWED_COLLAB_READ_METHODS,
  isAllowedOrgPtcReadCapability,
  wrapOrgPtcResult as wrapChiefOrgPtcEnvelope,
  type OrgPtcResultPayload,
} from '../chief/org-ptc-envelope.js';
import {
  type ArchiveStore,
  InMemoryArchiveStore,
  capUtf8Bytes,
} from './archive-store.js';
import {
  PTC_DEFAULT_APPROVAL_HOLD_TTL_MS,
  PTC_DEFAULT_BATCH_CPU_BUDGET_MS,
  PTC_DEFAULT_PER_CALL_BUDGET_MS,
  PtcBatchClock,
} from './batch-clock.js';
import { FifoRwLock, inferLockMode } from './fifo-rwlock.js';
import type {
  HostToWorkerMessage,
  IsolateWorkerInit,
  WorkerToHostMessage,
} from './isolate-worker.js';

export const PTC_DEFAULT_MEMORY_LIMIT_BYTES = 32 * 1024 * 1024;
export const PTC_DEFAULT_MAX_STACK_SIZE_BYTES = 320 * 1024;
export const PTC_DEFAULT_MAX_BYTECODE_OPS = 50_000_000;
export const PTC_DEFAULT_MAX_INPUT_BYTES = 8 * 1024 * 1024;
export const PTC_DEFAULT_MAX_CONCURRENT_TOOL_CALLS = 64;
export const PTC_DEFAULT_MAX_TOTAL_TOOL_CALLS = 512;
export const PTC_DEFAULT_WORKER_OUTPUT_CAP_BYTES = 64 * 1024;
export const PTC_DEFAULT_CHIEF_OUTPUT_CAP_BYTES = 12 * 1024;
export const PTC_WATCHDOG_GRACE_MS = 2_000;
export const PTC_MAX_RECURSION_DEPTH = 1;

/**
 * Strict default read-only allowlist enforced for Chief `run_org_code` when no
 * custom `chiefAllowlist` is provided. Derived directly from the canonical
 * Chief allowlist in `src/chief/org-ptc-envelope.ts` (`R1-C1` / `R1-H1`).
 */
export const DEFAULT_CHIEF_READ_ONLY_ALLOWLIST: ReadonlySet<string> = new Set([
  'repo.readfile',
  'repo.glob',
  'repo.grep',
  'tobifs.status',
  'tobifs.diff',
  'verify.readbundle',
  ...[...ALLOWED_COLLAB_READ_METHODS].map((method) => `collab.${method.toLowerCase()}`),
]);

function isOrgPtcResultPayload(value: unknown): value is OrgPtcResultPayload {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  if (typeof rec['ok'] !== 'boolean') return false;
  if (rec['ok'] === true) return rec['data'] !== undefined;
  return typeof rec['error'] === 'string' && rec['error'].trim().length > 0;
}

function makeEmptyChiefErrorEnvelope(code: string, message: string): string {
  try {
    return wrapChiefOrgPtcEnvelope({ ok: false, error: `[${code}] ${message}` }).wrapped;
  } catch {
    return wrapChiefOrgPtcEnvelope({ ok: false, error: code }).wrapped;
  }
}

/**
 * Tools strictly forbidden from being called inside QuickJS PTC, including
 * all `PTC_DIRECT_ONLY_TOOLS` plus recursive PTC entrypoints.
 */
export const PTC_BLOCKED_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...PTC_DIRECT_ONLY_TOOLS.map((name) => name.toLowerCase()),
  'run_code',
  'run_org_code',
]);

export interface PtcToolDispatchContext {
  readonly role: PtcRole;
  readonly toolName: string;
  readonly lockMode: PtcLockMode;
  readonly lockKey: string;
  readonly signal?: AbortSignal;
  readonly clock: PtcClockState;
  enterApprovalWait(): void;
  exitApprovalWait(): void;
}

export type PtcToolHandler = (
  args: Readonly<Record<string, unknown>>,
  context: PtcToolDispatchContext,
) => Promise<unknown>;

export interface PtcToolRegistration {
  readonly name: string;
  readonly readOnly?: boolean;
  readonly requiresApproval?: boolean;
  readonly directOnly?: boolean;
  readonly lockMode?: PtcLockMode;
  readonly lockKey?: (args: Readonly<Record<string, unknown>>) => string;
  readonly handler: PtcToolHandler;
}

export type PtcSchemaValidationResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: string };

export interface PtcRuntimeOptions {
  readonly workspaceRoot?: string;
  readonly maxConcurrentReads?: number;
  readonly defaultMemoryLimitBytes?: number;
  readonly defaultMaxStackSizeBytes?: number;
  readonly defaultMaxBytecodeOps?: number;
  readonly defaultPerCallActiveBudgetMs?: number;
  readonly defaultBatchActiveCpuBudgetMs?: number;
  readonly defaultApprovalHoldTtlMs?: number;
  readonly defaultMaxInputBytes?: number;
  readonly maxConcurrentToolCalls?: number;
  readonly maxTotalToolCalls?: number;
  readonly workerOutputCapBytes?: number;
  readonly chiefOutputCapBytes?: number;
  readonly watchdogGraceMs?: number;
  readonly archiveStore?: ArchiveStore;
  readonly chiefAllowlist?: readonly string[];
  readonly schemaValidator?: (value: unknown) => PtcSchemaValidationResult;
  readonly tools?: readonly PtcToolRegistration[];
  readonly now?: () => number;
}

export interface PtcExecuteInput extends PtcExecutionRequest {
  /** Optional input payload (up to 8 MiB string or JSON value) exposed as `globalThis.input`. */
  readonly input?: unknown;
}

/**
 * Host coordinator for single-use QuickJS Wasm PTC execution.
 *
 * Guarantees:
 * - Spawns a fresh Node Worker thread + fresh QuickJS Wasm runtime/context per call.
 * - Enforces 32 MiB memory limit, 320 KiB stack size, bytecode op budget, active CPU
 *   deadline, and an outer `Worker.terminate()` watchdog (`activeBudget + 2000ms` grace).
 * - Dispatches every inner `tools.*` call through one strict-FIFO Async RWLock and
 *   split `PtcBatchClock`.
 * - Blocks `PTC_DIRECT_ONLY_TOOLS` + `run_code`/`run_org_code` and `recursionDepth > 1`.
 * - Enforces role-scoped output caps (`<= 64 KiB` Worker + archive spill, `<= 12 KiB`
 *   Chief schema-validated & XML-breakout-neutralized `<org_ptc_result>`).
 */
export class PtcRuntime {
  private readonly workspaceRoot?: string;
  private readonly maxConcurrentReads: number;
  private readonly defaultMemoryLimitBytes: number;
  private readonly defaultMaxStackSizeBytes: number;
  private readonly defaultMaxBytecodeOps: number;
  private readonly defaultPerCallActiveBudgetMs: number;
  private readonly defaultBatchActiveCpuBudgetMs: number;
  private readonly defaultApprovalHoldTtlMs: number;
  private readonly defaultMaxInputBytes: number;
  private readonly maxConcurrentToolCalls: number;
  private readonly maxTotalToolCalls: number;
  private readonly workerOutputCapBytes: number;
  private readonly chiefOutputCapBytes: number;
  private readonly watchdogGraceMs: number;
  private readonly archiveStore: ArchiveStore;
  private readonly chiefAllowlist: ReadonlySet<string>;
  private readonly usesCanonicalChiefAllowlist: boolean;
  private readonly schemaValidator?: (value: unknown) => PtcSchemaValidationResult;
  private readonly now?: () => number;
  private readonly tools = new Map<string, PtcToolRegistration>();

  constructor(options: PtcRuntimeOptions = {}) {
    this.workspaceRoot = options.workspaceRoot;
    this.maxConcurrentReads = options.maxConcurrentReads ?? 4;
    this.defaultMemoryLimitBytes = options.defaultMemoryLimitBytes ?? PTC_DEFAULT_MEMORY_LIMIT_BYTES;
    this.defaultMaxStackSizeBytes = options.defaultMaxStackSizeBytes ?? PTC_DEFAULT_MAX_STACK_SIZE_BYTES;
    this.defaultMaxBytecodeOps = options.defaultMaxBytecodeOps ?? PTC_DEFAULT_MAX_BYTECODE_OPS;
    this.defaultPerCallActiveBudgetMs = options.defaultPerCallActiveBudgetMs ?? PTC_DEFAULT_PER_CALL_BUDGET_MS;
    this.defaultBatchActiveCpuBudgetMs = options.defaultBatchActiveCpuBudgetMs ?? PTC_DEFAULT_BATCH_CPU_BUDGET_MS;
    this.defaultApprovalHoldTtlMs = options.defaultApprovalHoldTtlMs ?? PTC_DEFAULT_APPROVAL_HOLD_TTL_MS;
    this.defaultMaxInputBytes = options.defaultMaxInputBytes ?? PTC_DEFAULT_MAX_INPUT_BYTES;
    this.maxConcurrentToolCalls = options.maxConcurrentToolCalls ?? PTC_DEFAULT_MAX_CONCURRENT_TOOL_CALLS;
    this.maxTotalToolCalls = options.maxTotalToolCalls ?? PTC_DEFAULT_MAX_TOTAL_TOOL_CALLS;
    this.workerOutputCapBytes = options.workerOutputCapBytes ?? PTC_DEFAULT_WORKER_OUTPUT_CAP_BYTES;
    this.chiefOutputCapBytes = Math.min(
      options.chiefOutputCapBytes ?? PTC_DEFAULT_CHIEF_OUTPUT_CAP_BYTES,
      PTC_DEFAULT_CHIEF_OUTPUT_CAP_BYTES,
    );
    this.watchdogGraceMs = options.watchdogGraceMs ?? PTC_WATCHDOG_GRACE_MS;
    this.archiveStore = options.archiveStore ?? new InMemoryArchiveStore();
    this.usesCanonicalChiefAllowlist = options.chiefAllowlist === undefined;
    this.chiefAllowlist = options.chiefAllowlist
      ? new Set(options.chiefAllowlist.map((name) => name.trim().toLowerCase()))
      : DEFAULT_CHIEF_READ_ONLY_ALLOWLIST;
    this.schemaValidator = options.schemaValidator;
    this.now = options.now;

    if (options.tools) {
      for (const tool of options.tools) {
        this.registerTool(tool);
      }
    }
  }

  registerTool(registration: PtcToolRegistration): void {
    const key = registration.name.trim().toLowerCase();
    this.tools.set(key, registration);
  }

  getArchiveStore(): ArchiveStore {
    return this.archiveStore;
  }

  runCode(request: Omit<PtcExecuteInput, 'role'>): Promise<PtcExecutionResult> {
    return this.execute({ ...request, role: 'worker' });
  }

  runOrgCode(request: Omit<PtcExecuteInput, 'role'>): Promise<PtcExecutionResult> {
    return this.execute({ ...request, role: 'chief' });
  }

  async execute(request: PtcExecuteInput): Promise<PtcExecutionResult> {
    const memoryLimitBytes = request.memoryLimitBytes ?? this.defaultMemoryLimitBytes;
    const maxStackSizeBytes = request.maxStackSizeBytes ?? this.defaultMaxStackSizeBytes;
    const maxBytecodeOps = request.maxBytecodeOps ?? this.defaultMaxBytecodeOps;
    const perCallActiveBudgetMs = request.perCallActiveBudgetMs ?? this.defaultPerCallActiveBudgetMs;
    const batchActiveCpuBudgetMs = request.batchActiveCpuBudgetMs ?? this.defaultBatchActiveCpuBudgetMs;
    const approvalHoldTtlMs = request.approvalHoldTtlMs ?? this.defaultApprovalHoldTtlMs;
    const requestedCap = request.outputCapBytes;
    const effectiveCapBytes =
      request.role === 'chief'
        ? Math.min(requestedCap ?? this.chiefOutputCapBytes, PTC_DEFAULT_CHIEF_OUTPUT_CAP_BYTES)
        : requestedCap ?? this.workerOutputCapBytes;

    const emptyClockState: PtcClockState = {
      perCallActiveBudgetMs,
      batchActiveCpuBudgetMs,
      activeElapsedMs: 0,
      approvalHoldTtlMs,
      pausedElapsedMs: 0,
      isPausedForApproval: false,
    };

    const failEarly = (code: string, message: string): PtcExecutionResult => ({
      ok: false,
      role: request.role,
      rawOutput: '',
      wrappedOutput:
        request.role === 'chief' ? makeEmptyChiefErrorEnvelope(code, message) : '',
      truncated: false,
      toolCallsExecuted: 0,
      clock: emptyClockState,
      error: { code, message },
    });

    if (!Number.isInteger(request.recursionDepth) || request.recursionDepth < 0 || request.recursionDepth > PTC_MAX_RECURSION_DEPTH) {
      return failEarly(
        'PTC_RECURSION_FORBIDDEN',
        `PTC recursion depth ${request.recursionDepth} exceeds maximum allowed (${PTC_MAX_RECURSION_DEPTH})`,
      );
    }

    if (typeof request.code !== 'string' || request.code.trim().length === 0) {
      return failEarly('PTC_INVALID_CODE', 'PTC code must be a non-empty string');
    }

    // Enforce 8 MiB Worker input ceiling before spawning isolate Worker.
    if (request.input !== undefined) {
      let inputBytes = 0;
      if (typeof request.input === 'string') {
        inputBytes = Buffer.byteLength(request.input, 'utf8');
      } else {
        try {
          inputBytes = Buffer.byteLength(JSON.stringify(request.input), 'utf8');
        } catch (err) {
          return failEarly(
            'PTC_INVALID_CODE',
            `PTC input payload is not JSON-serializable: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      if (inputBytes > this.defaultMaxInputBytes) {
        return failEarly(
          'PTC_MEMORY_LIMIT_EXCEEDED',
          `PTC input payload exceeds ${this.defaultMaxInputBytes} bytes limit (${inputBytes} bytes)`,
        );
      }
    }

    if (request.signal?.aborted) {
      return failEarly('SANDBOX_CANCELLED', 'PTC execution cancelled before start');
    }

    const lock = new FifoRwLock({ maxConcurrentReads: this.maxConcurrentReads });
    const workerUrl = new URL('./isolate-worker.js', import.meta.url);
    const workerInit: IsolateWorkerInit = {
      code: request.code,
      role: request.role,
      memoryLimitBytes,
      maxStackSizeBytes,
      maxBytecodeOps,
      activeBudgetMs: batchActiveCpuBudgetMs,
      maxConcurrentToolCalls: this.maxConcurrentToolCalls,
      maxTotalToolCalls: this.maxTotalToolCalls,
      input: request.input,
    };

    let toolCallsExecuted = 0;
    let workerSettled = false;
    let watchdogTimer: ReturnType<typeof setTimeout> | undefined;
    let worker: Worker | undefined;
    let onAbortSignal: (() => void) | undefined;
    let finalClockState: PtcClockState | undefined;
    const callAbortController = new AbortController();

    const clearWatchdog = (): void => {
      if (watchdogTimer !== undefined) {
        clearTimeout(watchdogTimer);
        watchdogTimer = undefined;
      }
    };

    const sendToWorker = (msg: HostToWorkerMessage): void => {
      if (workerSettled || !worker) return;
      try {
        worker.postMessage(msg);
      } catch {
        // Worker may already be terminating.
      }
    };

    try {
      const outcome = await new Promise<
        | { ok: true; value: string; isJsonString: boolean }
        | { ok: false; error: { code: string; message: string } }
      >((resolve) => {
        const settleOnce = (
          res:
            | { ok: true; value: string; isJsonString: boolean }
            | { ok: false; error: { code: string; message: string } },
        ): void => {
          if (workerSettled) return;
          workerSettled = true;
          clearWatchdog();
          callAbortController.abort();
          resolve(res);
        };

        // Move finishAndDisposeClock above dispatchClock so onApprovalTimeout & onAbortSignal
        // always snapshot final clock state and dispose dispatchClock (R2-L2).
        let dispatchClockRef: PtcBatchClock | undefined;
        const finishAndDisposeClock = (
          res:
            | { ok: true; value: string; isJsonString: boolean }
            | { ok: false; error: { code: string; message: string } },
        ): void => {
          if (dispatchClockRef) {
            dispatchClockRef.dispose();
            finalClockState = dispatchClockRef.getState();
          }
          settleOnce(res);
        };

        const dispatchClock = new PtcBatchClock({
          perCallActiveBudgetMs,
          batchActiveCpuBudgetMs,
          approvalHoldTtlMs,
          now: this.now,
          onPauseChange: (paused) => {
            if (paused) {
              clearWatchdog();
              sendToWorker({ type: 'clock_pause' });
            } else {
              sendToWorker({ type: 'clock_resume' });
              armWatchdog();
            }
          },
          onApprovalTimeout: (timeoutErr) => {
            void worker?.terminate();
            finishAndDisposeClock({
              ok: false,
              error: { code: timeoutErr.code, message: timeoutErr.message },
            });
          },
        });
        dispatchClockRef = dispatchClock;

        const armWatchdog = (): void => {
          clearWatchdog();
          if (workerSettled || dispatchClock.isPausedForApproval()) return;
          const remainingMs = dispatchClock.getRemainingActiveMs();
          const waitMs = Math.max(10, remainingMs + this.watchdogGraceMs);
          watchdogTimer = setTimeout(() => {
            watchdogTimer = undefined;
            if (workerSettled) return;
            const err = {
              code: 'PTC_CPU_BUDGET_EXCEEDED',
              message: `PTC worker watchdog terminated isolate after ${batchActiveCpuBudgetMs}ms active budget + ${this.watchdogGraceMs}ms grace`,
            };
            void worker?.terminate();
            finishAndDisposeClock({ ok: false, error: err });
          }, waitMs);
          watchdogTimer.unref?.();
        };

        const dispatchToolCall = async (
          callId: number,
          rawName: string,
          rawArgs: Readonly<Record<string, unknown>>,
        ): Promise<void> => {
          const normalizedName = rawName.trim().toLowerCase();

          // 1. Block direct-only & recursive PTC tools before locking/execution.
          if (PTC_BLOCKED_TOOL_NAMES.has(normalizedName)) {
            sendToWorker({
              type: 'tool_result',
              callId,
              ok: false,
              error: {
                code: 'PTC_DIRECT_ONLY_TOOL_FORBIDDEN',
                message: `Tool '${rawName}' is direct-only and cannot be invoked inside QuickJS PTC`,
              },
            });
            return;
          }

          const registration = this.tools.get(normalizedName);
          if (registration?.directOnly) {
            sendToWorker({
              type: 'tool_result',
              callId,
              ok: false,
              error: {
                code: 'PTC_DIRECT_ONLY_TOOL_FORBIDDEN',
                message: `Tool '${rawName}' is marked directOnly and cannot be invoked inside QuickJS PTC`,
              },
            });
            return;
          }

          // 2. Enforce strict Chief read-only allowlist guard (canonical R1-C1/R1-H1 allowlist by default).
          if (request.role === 'chief') {
            const trimmedName = rawName.trim();
            const allowlisted = this.usesCanonicalChiefAllowlist
              ? isAllowedOrgPtcReadCapability(trimmedName)
              : this.chiefAllowlist.has(normalizedName);
            if (!registration || registration.readOnly !== true || !allowlisted) {
              sendToWorker({
                type: 'tool_result',
                callId,
                ok: false,
                error: {
                  code: 'COORDINATOR_TOOL_FORBIDDEN',
                  message: `Chief run_org_code cannot invoke non-read-only or disallowed tool '${rawName}'`,
                },
              });
              return;
            }
          }

          if (!registration) {
            sendToWorker({
              type: 'tool_result',
              callId,
              ok: false,
              error: {
                code: 'INTERNAL_ERROR',
                message: `Unknown tool '${rawName}' in PTC runtime`,
              },
            });
            return;
          }

          const requiresApproval = registration.requiresApproval === true;
          let token;
          try {
            token = dispatchClock.beginToolCall(requiresApproval);
          } catch (err) {
            const adapterErr =
              err instanceof TobiAdapterError
                ? err
                : new TobiAdapterError('INTERNAL_ERROR', String(err));
            sendToWorker({
              type: 'tool_result',
              callId,
              ok: false,
              error: { code: adapterErr.code, message: adapterErr.message },
            });
            return;
          }

          let perCallTimer: ReturnType<typeof setTimeout> | undefined;
          const perCallAbort = new AbortController();
          let timedOut = false;
          let callEnded = false;
          const nowFn = this.now ?? (() => Date.now());
          let remainingCallActiveMs = perCallActiveBudgetMs;
          let activeSegmentStartedAtMs: number | undefined;
          let isCallPaused = false;

          const forwardAbort = () => perCallAbort.abort(callAbortController.signal.reason);

          const firePerCallTimeout = (): void => {
            if (callEnded) return;
            timedOut = true;
            activeSegmentStartedAtMs = undefined;
            perCallAbort.abort(
              new TobiAdapterError(
                'PTC_CPU_BUDGET_EXCEEDED',
                `PTC tool call '${rawName}' exceeded active budget (${perCallActiveBudgetMs}ms)`,
              ),
            );
          };

          const armPerCallTimeout = (): void => {
            if (callEnded) return;
            if (perCallTimer) {
              clearTimeout(perCallTimer);
              perCallTimer = undefined;
            }
            if (remainingCallActiveMs <= 0) {
              firePerCallTimeout();
              return;
            }
            activeSegmentStartedAtMs = nowFn();
            perCallTimer = setTimeout(() => {
              perCallTimer = undefined;
              firePerCallTimeout();
            }, Math.max(1, remainingCallActiveMs));
            perCallTimer.unref?.();
          };

          const pauseAwareEnterApproval = (): void => {
            if (callEnded || isCallPaused) return;
            isCallPaused = true;
            if (activeSegmentStartedAtMs !== undefined) {
              remainingCallActiveMs = Math.max(
                0,
                remainingCallActiveMs - Math.max(0, nowFn() - activeSegmentStartedAtMs),
              );
              activeSegmentStartedAtMs = undefined;
            }
            if (perCallTimer) {
              clearTimeout(perCallTimer);
              perCallTimer = undefined;
            }
            token.enterApprovalWait();
          };

          const pauseAwareExitApproval = (): void => {
            // R2-L1: Never re-arm perCallTimer after the call has ended/timed out.
            if (callEnded || !isCallPaused) return;
            isCallPaused = false;
            token.exitApprovalWait();
            armPerCallTimeout();
          };

          // R2-H3: Wrap everything after beginToolCall (including lockKey & inferLockMode)
          // inside try/catch/finally so token.end() always releases approvalInFlight.
          try {
            const { mode, key } = inferLockMode(
              rawName,
              rawArgs,
              {
                readOnly: registration.readOnly,
                requiresApproval: registration.requiresApproval,
                lockMode: registration.lockMode,
                lockKey: registration.lockKey ? registration.lockKey(rawArgs) : undefined,
              },
              this.workspaceRoot,
            );

            callAbortController.signal.addEventListener('abort', forwardAbort, { once: true });

            const release = await lock.acquire(mode, key, { signal: perCallAbort.signal });
            let handlerSettled = false;
            let lockTransferredToRunaway = false;
            let pendingRunawayRelease = false;

            const callPromise = Promise.resolve()
              .then(() => {
                armPerCallTimeout();
                return registration.handler(rawArgs, {
                  role: request.role,
                  toolName: rawName,
                  lockMode: mode,
                  lockKey: key,
                  signal: perCallAbort.signal,
                  clock: dispatchClock.getState(),
                  enterApprovalWait: pauseAwareEnterApproval,
                  exitApprovalWait: pauseAwareExitApproval,
                });
              })
              .finally(() => {
                handlerSettled = true;
                if (pendingRunawayRelease) {
                  release();
                }
              });
            // Prevent unhandledRejection if a runaway handler rejects after timeout wins the race.
            callPromise.catch(() => undefined);

            try {
              const timeoutPromise = new Promise<never>((_res, rej) => {
                perCallAbort.signal.addEventListener(
                  'abort',
                  () => {
                    rej(
                      perCallAbort.signal.reason instanceof Error
                        ? perCallAbort.signal.reason
                        : new TobiAdapterError('SANDBOX_CANCELLED', 'Tool call aborted'),
                    );
                  },
                  { once: true },
                );
              });

              const resultValue = await Promise.race([callPromise, timeoutPromise]);

              toolCallsExecuted += 1;
              sendToWorker({
                type: 'tool_result',
                callId,
                ok: true,
                value: resultValue,
              });
            } catch (err) {
              // R2-M4: If a write/exclusive handler timed out while still running
              // (ignoring context.signal), hold the exclusive lock until it settles
              // so no subsequent read/write can race against the runaway mutation.
              if (!handlerSettled && mode !== 'read') {
                lockTransferredToRunaway = true;
                pendingRunawayRelease = true;
              }
              throw err;
            } finally {
              if (!lockTransferredToRunaway) {
                release();
              }
            }
          } catch (err) {
            const code =
              err instanceof TobiAdapterError
                ? err.code
                : timedOut
                  ? 'PTC_CPU_BUDGET_EXCEEDED'
                  : 'INTERNAL_ERROR';
            const message = err instanceof Error ? err.message : String(err);
            sendToWorker({
              type: 'tool_result',
              callId,
              ok: false,
              error: { code, message },
            });
          } finally {
            callEnded = true;
            if (perCallTimer) {
              clearTimeout(perCallTimer);
              perCallTimer = undefined;
            }
            callAbortController.signal.removeEventListener('abort', forwardAbort);
            token.end();
          }
        };

        // Create single-use Worker thread.
        worker = new Worker(workerUrl, { workerData: workerInit });
        armWatchdog();

        if (request.signal) {
          onAbortSignal = () => {
            if (workerSettled) return;
            void worker?.terminate();
            finishAndDisposeClock({
              ok: false,
              error: { code: 'SANDBOX_CANCELLED', message: 'PTC execution aborted by signal' },
            });
          };
          request.signal.addEventListener('abort', onAbortSignal, { once: true });
        }

        worker.on('message', (msg: WorkerToHostMessage) => {
          if (msg.type === 'tool_call') {
            void dispatchToolCall(msg.callId, msg.name, msg.args ?? {});
            return;
          }
          if (msg.type === 'done') {
            if (msg.ok) {
              finishAndDisposeClock({
                ok: true,
                value: msg.value,
                isJsonString: msg.isJsonString,
              });
            } else {
              finishAndDisposeClock({
                ok: false,
                error: msg.error,
              });
            }
          }
        });

        worker.on('error', (err) => {
          finishAndDisposeClock({
            ok: false,
            error: { code: 'INTERNAL_ERROR', message: err.message },
          });
        });

        worker.on('exit', (exitCode) => {
          if (!workerSettled) {
            finishAndDisposeClock({
              ok: false,
              error: {
                code: exitCode === 0 ? 'INTERNAL_ERROR' : 'PTC_CPU_BUDGET_EXCEEDED',
                message: `PTC isolate worker exited unexpectedly with code ${exitCode}`,
              },
            });
          }
        });
      });

      const finalClock = finalClockState ?? emptyClockState;

      if (!outcome.ok) {
        const wrappedError =
          request.role === 'chief'
            ? makeEmptyChiefErrorEnvelope(outcome.error.code, outcome.error.message)
            : '';
        return {
          ok: false,
          role: request.role,
          rawOutput: '',
          wrappedOutput: wrappedError,
          truncated: false,
          toolCallsExecuted,
          clock: finalClock,
          error: outcome.error,
        };
      }

      return await this.finalizeOutput(
        request.role,
        outcome.value,
        outcome.isJsonString,
        effectiveCapBytes,
        toolCallsExecuted,
        finalClock,
      );
    } finally {
      clearWatchdog();
      if (request.signal && onAbortSignal) {
        request.signal.removeEventListener('abort', onAbortSignal);
      }
      callAbortController.abort();
      if (worker) {
        try {
          await worker.terminate();
        } catch {
          // Worker already exited.
        }
      }
    }
  }

  private async finalizeOutput(
    role: PtcRole,
    rawValue: string,
    isJsonString: boolean,
    effectiveCapBytes: number,
    toolCallsExecuted: number,
    clockState: PtcClockState,
  ): Promise<PtcExecutionResult> {
    if (role === 'chief') {
      let parsed: unknown = rawValue;
      if (isJsonString) {
        try {
          parsed = JSON.parse(rawValue);
        } catch (err) {
          const message = `Chief run_org_code output failed JSON parsing: ${err instanceof Error ? err.message : String(err)}`;
          return {
            ok: false,
            role,
            rawOutput: '',
            wrappedOutput: makeEmptyChiefErrorEnvelope('PTC_INVALID_CODE', message),
            truncated: false,
            toolCallsExecuted,
            clock: clockState,
            error: { code: 'PTC_INVALID_CODE', message },
          };
        }
      }

      if (this.schemaValidator) {
        const validation = this.schemaValidator(parsed);
        if (!validation.ok) {
          const message = `Chief run_org_code output schema validation failed: ${validation.error}`;
          return {
            ok: false,
            role,
            rawOutput: '',
            wrappedOutput: makeEmptyChiefErrorEnvelope('PTC_INVALID_CODE', message),
            truncated: false,
            toolCallsExecuted,
            clock: clockState,
            error: { code: 'PTC_INVALID_CODE', message },
          };
        }
        parsed = validation.value;
      }

      const payload: OrgPtcResultPayload = isOrgPtcResultPayload(parsed)
        ? parsed
        : { ok: true, data: parsed };

      try {
        const envelope = wrapChiefOrgPtcEnvelope(payload);
        // Honor any stricter caller cap (never raises the 12 KiB canonical cap).
        if (envelope.byteLength <= effectiveCapBytes) {
          return {
            ok: true,
            role,
            rawOutput: envelope.serializedPayload,
            wrappedOutput: envelope.wrapped,
            truncated: false,
            toolCallsExecuted,
            clock: clockState,
          };
        }
      } catch (err) {
        if (!(err instanceof TobiAdapterError) || err.code !== 'PTC_OUTPUT_CAP_EXCEEDED') {
          const code = err instanceof TobiAdapterError ? err.code : 'PTC_INVALID_CODE';
          const message = err instanceof Error ? err.message : String(err);
          return {
            ok: false,
            role,
            rawOutput: '',
            wrappedOutput: makeEmptyChiefErrorEnvelope(code, message),
            truncated: false,
            toolCallsExecuted,
            clock: clockState,
            error: { code, message },
          };
        }
      }

      // Over canonical 12 KiB / 3,000-token cap (or stricter caller cap):
      // spill full raw content to ArchiveStore and wrap bounded preview canonically.
      const spillText =
        typeof parsed === 'string' ? parsed : JSON.stringify(parsed);
      const originalBytes = Buffer.byteLength(spillText, 'utf8');
      const archivePointer = await this.archiveStore.put(spillText, {
        role: 'chief',
        originalBytes,
        capBytes: effectiveCapBytes,
      });

      const targetBytes = Math.min(effectiveCapBytes, 12 * 1024);
      let lo = 0;
      let hi = spillText.length;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        let preview = spillText.slice(0, mid);
        if (mid > 0) {
          const c = preview.charCodeAt(preview.length - 1);
          if (c >= 0xd800 && c <= 0xdbff) preview = preview.slice(0, -1);
        }
        try {
          const candidate = wrapChiefOrgPtcEnvelope({
            ok: true,
            data: { truncated: true, archivePointer, preview },
          });
          if (candidate.byteLength <= targetBytes) {
            lo = mid;
          } else {
            hi = mid - 1;
          }
        } catch {
          hi = mid - 1;
        }
      }

      let finalPreview = spillText.slice(0, lo);
      if (finalPreview.length > 0) {
        const c = finalPreview.charCodeAt(finalPreview.length - 1);
        if (c >= 0xd800 && c <= 0xdbff) finalPreview = finalPreview.slice(0, -1);
      }

      const finalEnvelope = wrapChiefOrgPtcEnvelope({
        ok: true,
        data: { truncated: true, archivePointer, preview: finalPreview },
      });

      return {
        ok: true,
        role,
        rawOutput: finalEnvelope.serializedPayload,
        wrappedOutput: finalEnvelope.wrapped,
        truncated: true,
        archivePointer,
        toolCallsExecuted,
        clock: clockState,
      };
    }

    // Worker output cap (`<= 64 KiB` default) with ArchiveStore spill pointer.
    const capped = capUtf8Bytes(rawValue, effectiveCapBytes);
    let archivePointer: string | undefined;
    if (capped.truncated) {
      archivePointer = await this.archiveStore.put(rawValue, {
        role: 'worker',
        originalBytes: capped.originalBytes,
        capBytes: effectiveCapBytes,
      });
    }

    return {
      ok: true,
      role,
      rawOutput: capped.text,
      wrappedOutput: capped.text,
      truncated: capped.truncated,
      ...(archivePointer ? { archivePointer } : {}),
      toolCallsExecuted,
      clock: clockState,
    };
  }
}
