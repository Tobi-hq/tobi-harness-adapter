import { parentPort, workerData } from 'node:worker_threads';
import { getQuickJS } from 'quickjs-emscripten';
import type {
  QuickJSContext,
  QuickJSDeferredPromise,
  QuickJSHandle,
  QuickJSRuntime,
} from 'quickjs-emscripten';

export interface IsolateWorkerInit {
  readonly code: string;
  readonly role: 'worker' | 'chief';
  readonly memoryLimitBytes: number;
  readonly maxStackSizeBytes: number;
  readonly maxBytecodeOps: number;
  readonly activeBudgetMs: number;
  readonly maxConcurrentToolCalls?: number;
  readonly maxTotalToolCalls?: number;
  readonly input?: unknown;
}

export type HostToWorkerMessage =
  | {
      readonly type: 'tool_result';
      readonly callId: number;
      readonly ok: boolean;
      readonly value?: unknown;
      readonly error?: { readonly code: string; readonly message: string };
    }
  | { readonly type: 'clock_pause' }
  | { readonly type: 'clock_resume'; readonly pausedDeltaMs?: number }
  | { readonly type: 'abort'; readonly code: string; readonly message: string };

export type WorkerToHostMessage =
  | {
      readonly type: 'tool_call';
      readonly callId: number;
      readonly name: string;
      readonly args: Record<string, unknown>;
    }
  | {
      readonly type: 'done';
      readonly ok: true;
      readonly value: string;
      readonly logs: string[];
      readonly isJsonString: boolean;
      readonly opsCount: number;
    }
  | {
      readonly type: 'done';
      readonly ok: false;
      readonly error: { readonly code: string; readonly message: string };
      readonly logs: string[];
      readonly opsCount: number;
    };

const MAX_LOG_ENTRIES = 256;
const MAX_LOG_BYTES = 128 * 1024;
const MAX_JOB_PUMP_ITERATIONS = 100_000;
const DEFAULT_MAX_CONCURRENT_TOOL_CALLS = 64;
const DEFAULT_MAX_TOTAL_TOOL_CALLS = 512;

function post(msg: WorkerToHostMessage): void {
  parentPort?.postMessage(msg);
}

function classifyQuickJsError(
  rawMessage: string,
  interruptReason: { code: string; message: string } | undefined,
  isCompilePhase: boolean,
): { code: string; message: string } {
  if (interruptReason) {
    return interruptReason;
  }

  const lower = rawMessage.toLowerCase();
  if (
    lower.includes('out of memory') ||
    lower.includes('memory limit') ||
    lower.includes('allocation failed')
  ) {
    return {
      code: 'PTC_MEMORY_LIMIT_EXCEEDED',
      message: rawMessage,
    };
  }

  if (lower.includes('stack overflow')) {
    return {
      code: 'PTC_MEMORY_LIMIT_EXCEEDED',
      message: rawMessage,
    };
  }

  if (lower.includes('interrupted')) {
    return {
      code: 'PTC_CPU_BUDGET_EXCEEDED',
      message: rawMessage,
    };
  }

  // Preserve structured adapter error codes propagated from host tool dispatch.
  const structuredMatch = rawMessage.match(/\[([A-Z][A-Z0-9_]{3,})\]\s*([\s\S]*)/);
  if (structuredMatch) {
    return {
      code: structuredMatch[1]!,
      message: structuredMatch[2] || rawMessage,
    };
  }

  if (isCompilePhase && lower.includes('syntaxerror')) {
    return {
      code: 'PTC_INVALID_CODE',
      message: rawMessage,
    };
  }

  return {
    code: isCompilePhase ? 'PTC_INVALID_CODE' : 'INTERNAL_ERROR',
    message: rawMessage,
  };
}

function dumpErrorMessage(context: QuickJSContext, handle: QuickJSHandle): string {
  try {
    const dumped = context.dump(handle);
    if (dumped instanceof Error) {
      return `${dumped.name}: ${dumped.message}`;
    }
    if (typeof dumped === 'object' && dumped !== null) {
      const rec = dumped as Record<string, unknown>;
      if (typeof rec.code === 'string' && typeof rec.message === 'string') {
        return `[${rec.code}] ${rec.message}`;
      }
      if (typeof rec.name === 'string' && typeof rec.message === 'string') {
        return `${rec.name}: ${rec.message}`;
      }
      if (typeof rec.message === 'string') {
        return rec.message;
      }
      return JSON.stringify(dumped);
    }
    return String(dumped);
  } catch {
    return 'Unknown QuickJS error';
  }
}

function hostValueToQuickJsHandle(
  context: QuickJSContext,
  value: unknown,
): { ok: true; handle: QuickJSHandle } | { ok: false; error: string } {
  if (value === undefined) {
    return { ok: true, handle: context.undefined };
  }
  if (value === null) {
    return { ok: true, handle: context.null };
  }
  if (typeof value === 'boolean') {
    return { ok: true, handle: value ? context.true : context.false };
  }
  if (typeof value === 'number') {
    return { ok: true, handle: context.newNumber(value) };
  }
  if (typeof value === 'string') {
    // Allocate strings directly in QuickJS Wasm heap to avoid JSON.stringify/parse 3x peak.
    return { ok: true, handle: context.newString(value) };
  }

  let json: string;
  try {
    json = JSON.stringify(value);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const jsonStrHandle = context.newString(json);
  try {
    const jsonGlobal = context.getProp(context.global, 'JSON');
    const parseFn = context.getProp(jsonGlobal, 'parse');
    const callRes = context.callFunction(parseFn, jsonGlobal, jsonStrHandle);
    parseFn.dispose();
    jsonGlobal.dispose();

    if (callRes.error) {
      const msg = dumpErrorMessage(context, callRes.error);
      callRes.error.dispose();
      return { ok: false, error: msg };
    }
    return { ok: true, handle: callRes.value };
  } finally {
    jsonStrHandle.dispose();
  }
}

function serializeResultHandle(
  context: QuickJSContext,
  handle: QuickJSHandle,
): { value: string; isJsonString: boolean } {
  const type = context.typeof(handle);
  if (type === 'undefined') {
    return { value: '', isJsonString: false };
  }
  if (type === 'string') {
    return { value: context.getString(handle), isJsonString: false };
  }

  const jsonGlobal = context.getProp(context.global, 'JSON');
  const stringifyFn = context.getProp(jsonGlobal, 'stringify');
  const callRes = context.callFunction(stringifyFn, jsonGlobal, handle);
  stringifyFn.dispose();
  jsonGlobal.dispose();

  if (callRes.error) {
    const msg = dumpErrorMessage(context, callRes.error);
    callRes.error.dispose();
    throw new Error(`Failed to serialize PTC result: ${msg}`);
  }

  const strType = context.typeof(callRes.value);
  const str = strType === 'string' ? context.getString(callRes.value) : '';
  callRes.value.dispose();
  return { value: str, isJsonString: true };
}

async function main(): Promise<void> {
  if (!parentPort) {
    throw new Error('isolate-worker must be executed inside a worker_threads Worker');
  }

  const init = workerData as IsolateWorkerInit;
  const logs: string[] = [];
  let logBytes = 0;
  let opsCount = 0;
  let activeStartMs = Date.now();
  let accumulatedPausedMs = 0;
  let pauseStartedAtMs: number | undefined;
  let interruptReason: { code: string; message: string } | undefined;
  let settled = false;
  let nextCallId = 1;
  let totalToolCallsDispatched = 0;
  const maxConcurrentToolCalls = init.maxConcurrentToolCalls ?? DEFAULT_MAX_CONCURRENT_TOOL_CALLS;
  const maxTotalToolCalls = init.maxTotalToolCalls ?? DEFAULT_MAX_TOTAL_TOOL_CALLS;

  const pendingCalls = new Map<number, QuickJSDeferredPromise>();
  let runtime: QuickJSRuntime | undefined;
  let context: QuickJSContext | undefined;
  let rootPromiseHandle: QuickJSHandle | undefined;

  const getActiveElapsedMs = (): number => {
    const now = Date.now();
    const currentPause = pauseStartedAtMs !== undefined ? Math.max(0, now - pauseStartedAtMs) : 0;
    return Math.max(0, now - activeStartMs - accumulatedPausedMs - currentPause);
  };

  const finish = (
    result:
      | { ok: true; value: string; isJsonString: boolean }
      | { ok: false; error: { code: string; message: string } },
  ): void => {
    if (settled) return;
    settled = true;

    for (const [, deferred] of pendingCalls) {
      try {
        deferred.dispose();
      } catch {
        // Ignore disposal errors during shutdown.
      }
    }
    pendingCalls.clear();

    if (rootPromiseHandle) {
      try {
        rootPromiseHandle.dispose();
      } catch {
        // Ignore disposal errors during shutdown.
      }
      rootPromiseHandle = undefined;
    }

    if (result.ok) {
      post({
        type: 'done',
        ok: true,
        value: result.value,
        isJsonString: result.isJsonString,
        logs,
        opsCount,
      });
    } else {
      post({
        type: 'done',
        ok: false,
        error: result.error,
        logs,
        opsCount,
      });
    }
  };

  const checkRootPromise = (): void => {
    if (settled || !context || !rootPromiseHandle) return;
    const state = context.getPromiseState(rootPromiseHandle);
    if (state.type === 'pending') return;

    // Catch any allocation that bypassed QuickJS malloc_limit before returning.
    try {
      const usageHandle = runtime?.computeMemoryUsage();
      if (usageHandle) {
        try {
          const usage = context.dump(usageHandle) as { memory_used_size?: number };
          const used = typeof usage?.memory_used_size === 'number' ? usage.memory_used_size : 0;
          if (used > init.memoryLimitBytes) {
            if (state.type === 'fulfilled') state.value.dispose();
            else state.error.dispose();
            finish({
              ok: false,
              error: {
                code: 'PTC_MEMORY_LIMIT_EXCEEDED',
                message: `QuickJS memory limit exceeded (${used} > ${init.memoryLimitBytes} bytes)`,
              },
            });
            return;
          }
        } finally {
          usageHandle.dispose();
        }
      }
    } catch {
      // Proceed to normal settlement handling if computeMemoryUsage fails.
    }

    if (state.type === 'fulfilled') {
      try {
        const serialized = serializeResultHandle(context, state.value);
        state.value.dispose();
        const finalValue =
          serialized.value === '' && !serialized.isJsonString && logs.length > 0
            ? logs.join('\n')
            : serialized.value;
        finish({ ok: true, value: finalValue, isJsonString: serialized.isJsonString });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        finish({ ok: false, error: classifyQuickJsError(msg, interruptReason, false) });
      }
      return;
    }

    const msg = dumpErrorMessage(context, state.error);
    state.error.dispose();
    finish({ ok: false, error: classifyQuickJsError(msg, interruptReason, false) });
  };

  const pumpJobs = (): void => {
    if (settled || !runtime || !context) return;

    for (let i = 0; i < MAX_JOB_PUMP_ITERATIONS; i += 1) {
      if (interruptReason) {
        finish({ ok: false, error: interruptReason });
        return;
      }
      if (!runtime.hasPendingJob()) {
        break;
      }
      const res = runtime.executePendingJobs(1);
      if (res.error) {
        const msg = dumpErrorMessage(context, res.error);
        res.error.dispose();
        finish({ ok: false, error: classifyQuickJsError(msg, interruptReason, false) });
        return;
      }
    }

    checkRootPromise();
  };

  const handleHostMessage = (msg: HostToWorkerMessage): void => {
    if (settled) return;

    if (msg.type === 'clock_pause') {
      if (pauseStartedAtMs === undefined) {
        pauseStartedAtMs = Date.now();
      }
      return;
    }

    if (msg.type === 'clock_resume') {
      if (pauseStartedAtMs !== undefined) {
        accumulatedPausedMs += msg.pausedDeltaMs ?? Math.max(0, Date.now() - pauseStartedAtMs);
        pauseStartedAtMs = undefined;
      } else if (msg.pausedDeltaMs) {
        accumulatedPausedMs += msg.pausedDeltaMs;
      }
      return;
    }

    if (msg.type === 'abort') {
      interruptReason = { code: msg.code, message: msg.message };
      finish({ ok: false, error: interruptReason });
      return;
    }

    if (msg.type === 'tool_result') {
      if (!context) return;
      const deferred = pendingCalls.get(msg.callId);
      if (!deferred) return;
      pendingCalls.delete(msg.callId);

      if (msg.ok) {
        const converted = hostValueToQuickJsHandle(context, msg.value);
        if (converted.ok) {
          deferred.resolve(converted.handle);
          converted.handle.dispose();
        } else {
          const errHandle = context.newError(`[INTERNAL_ERROR] ${converted.error}`);
          deferred.reject(errHandle);
          errHandle.dispose();
        }
      } else {
        const errCode = msg.error?.code ?? 'INTERNAL_ERROR';
        const errMessage = msg.error?.message ?? 'Tool call failed';
        const errHandle = context.newError(`[${errCode}] ${errMessage}`);
        const codeHandle = context.newString(errCode);
        context.setProp(errHandle, 'code', codeHandle);
        codeHandle.dispose();
        deferred.reject(errHandle);
        errHandle.dispose();
      }

      pumpJobs();
    }
  };

  const donePromise = new Promise<void>((resolveDone) => {
    const wrappedFinish = finish;
    // Wrap listener to resolve donePromise once settled.
    parentPort!.on('message', (msg: HostToWorkerMessage) => {
      handleHostMessage(msg);
      if (settled) {
        resolveDone();
      }
    });

    (async () => {
      try {
        const quickjs = await getQuickJS();
        if (settled) return;

        runtime = quickjs.newRuntime();
        runtime.setMemoryLimit(init.memoryLimitBytes);
        runtime.setMaxStackSize(init.maxStackSizeBytes);

        const checkMemoryExceeded = (): boolean => {
          if (!runtime || !context) return false;
          const usageHandle = runtime.computeMemoryUsage();
          try {
            const usage = context.dump(usageHandle) as { memory_used_size?: number };
            const used = typeof usage?.memory_used_size === 'number' ? usage.memory_used_size : 0;
            if (used > init.memoryLimitBytes) {
              interruptReason = {
                code: 'PTC_MEMORY_LIMIT_EXCEEDED',
                message: `QuickJS memory limit exceeded (${used} > ${init.memoryLimitBytes} bytes)`,
              };
              return true;
            }
            return false;
          } finally {
            usageHandle.dispose();
          }
        };

        activeStartMs = Date.now();
        runtime.setInterruptHandler(() => {
          opsCount += 1;
          if (interruptReason) {
            return true;
          }
          if (opsCount > init.maxBytecodeOps) {
            interruptReason = {
              code: 'PTC_CPU_BUDGET_EXCEEDED',
              message: `QuickJS bytecode op budget exceeded (${opsCount} > ${init.maxBytecodeOps})`,
            };
            return true;
          }
          const activeMs = getActiveElapsedMs();
          if (activeMs > init.activeBudgetMs) {
            interruptReason = {
              code: 'PTC_CPU_BUDGET_EXCEEDED',
              message: `QuickJS active CPU deadline exceeded (${activeMs}ms > ${init.activeBudgetMs}ms)`,
            };
            return true;
          }
          if (opsCount % 8 === 0 && checkMemoryExceeded()) {
            return true;
          }
          return false;
        });

        context = runtime.newContext();
        const ctx = context;

        // Wire console.log / warn / error into bounded log capture.
        const appendLog = (args: QuickJSHandle[]): void => {
          if (logs.length >= MAX_LOG_ENTRIES || logBytes >= MAX_LOG_BYTES) return;
          const parts: string[] = [];
          for (const arg of args) {
            const t = ctx.typeof(arg);
            if (t === 'string') {
              parts.push(ctx.getString(arg));
            } else {
              try {
                const dumped = ctx.dump(arg);
                parts.push(typeof dumped === 'string' ? dumped : JSON.stringify(dumped));
              } catch {
                parts.push('[unserializable]');
              }
            }
          }
          const line = parts.join(' ');
          const remaining = MAX_LOG_BYTES - logBytes;
          const trimmed = line.length > remaining ? line.slice(0, remaining) : line;
          logs.push(trimmed);
          logBytes += Buffer.byteLength(trimmed, 'utf8');
        };

        const consoleObj = ctx.newObject();
        for (const method of ['log', 'warn', 'error', 'info', 'debug']) {
          const fn = ctx.newFunction(method, (...args) => {
            appendLog(args);
          });
          ctx.setProp(consoleObj, method, fn);
          fn.dispose();
        }
        ctx.setProp(ctx.global, 'console', consoleObj);
        consoleObj.dispose();

        // Install raw host bridge temporarily and immediately capture/delete it inside bootstrap IIFE.
        const hostCallFn = ctx.newFunction('__tobiHostCall', (nameHandle, argsHandle) => {
          const name = ctx.typeof(nameHandle) === 'string' ? ctx.getString(nameHandle) : String(ctx.dump(nameHandle));
          let args: Record<string, unknown> = {};
          if (argsHandle && ctx.typeof(argsHandle) !== 'undefined') {
            try {
              const dumped = ctx.dump(argsHandle);
              if (dumped && typeof dumped === 'object' && !Array.isArray(dumped)) {
                args = dumped as Record<string, unknown>;
              }
            } catch {
              args = {};
            }
          }

          if (pendingCalls.size >= maxConcurrentToolCalls) {
            const deferred = ctx.newPromise();
            const errHandle = ctx.newError(
              `[PTC_CPU_BUDGET_EXCEEDED] Maximum concurrent PTC tool calls exceeded (${maxConcurrentToolCalls})`,
            );
            const codeHandle = ctx.newString('PTC_CPU_BUDGET_EXCEEDED');
            ctx.setProp(errHandle, 'code', codeHandle);
            codeHandle.dispose();
            deferred.reject(errHandle);
            errHandle.dispose();
            return deferred.handle;
          }

          if (totalToolCallsDispatched >= maxTotalToolCalls) {
            const deferred = ctx.newPromise();
            const errHandle = ctx.newError(
              `[PTC_CPU_BUDGET_EXCEEDED] Maximum total PTC tool calls exceeded (${maxTotalToolCalls})`,
            );
            const codeHandle = ctx.newString('PTC_CPU_BUDGET_EXCEEDED');
            ctx.setProp(errHandle, 'code', codeHandle);
            codeHandle.dispose();
            deferred.reject(errHandle);
            errHandle.dispose();
            return deferred.handle;
          }

          totalToolCallsDispatched += 1;
          const callId = nextCallId;
          nextCallId += 1;
          const deferred = ctx.newPromise();
          pendingCalls.set(callId, deferred);

          post({
            type: 'tool_call',
            callId,
            name,
            args,
          });

          return deferred.handle;
        });
        ctx.setProp(ctx.global, '__tobiHostCall', hostCallFn);
        hostCallFn.dispose();

        // Install optional input payload directly on globalThis.input (zero JSON roundtrip for strings).
        if (init.input !== undefined) {
          const converted = hostValueToQuickJsHandle(ctx, init.input);
          if (!converted.ok) {
            wrappedFinish({
              ok: false,
              error: classifyQuickJsError(converted.error, interruptReason, false),
            });
            return;
          }
          ctx.setProp(ctx.global, 'input', converted.handle);
          converted.handle.dispose();
        }

        // Bootstrap Proxy `tools`, ArrayBuffer/TypedArray memory accounting guard
        // (QuickJS 0.31 calloc bypasses setMemoryLimit for TypedArrays), and Chief
        // read-only namespace shortcuts without leaking __tobiHostCall.
        const bootstrapCode = `
          (function () {
            const callHost = globalThis.__tobiHostCall;
            delete globalThis.__tobiHostCall;

            // Monotonic cumulative binary allocation cap: JS cannot observe when
            // QuickJS's GC reclaims detached ArrayBuffers, so this intentionally
            // counts total bytes requested over the single-use isolate's lifetime
            // (closing QuickJS 0.31's calloc bypass of runtime.setMemoryLimit).
            const memLimitBytes = ${JSON.stringify(init.memoryLimitBytes)};
            let trackedBinaryBytes = 0;
            const reserveBinaryBytes = (byteLength) => {
              const n = Number(byteLength);
              if (!Number.isFinite(n) || n <= 0) return;
              if (trackedBinaryBytes + n > memLimitBytes) {
                throw new InternalError('out of memory');
              }
              trackedBinaryBytes += n;
            };

            // R2-S6: Single-pass primitive coercion & snapshotting so valueOf() /
            // .length getter TOCTOU attacks cannot report a small value to
            // reserveBinaryBytes() and a huge value to the native constructor.
            const toIntOrInf = (value) => {
              const num = Number(value);
              if (Number.isNaN(num) || num === 0) return 0;
              if (!Number.isFinite(num)) return num;
              return Math.trunc(num);
            };
            const toSafeIndex = (value) => {
              const idx = toIntOrInf(value);
              if (idx <= 0) return 0;
              if (!Number.isFinite(idx)) return Number.MAX_SAFE_INTEGER;
              return idx;
            };
            const snapshotArrayLike = (source, bpe) => {
              const len = toSafeIndex(source.length);
              reserveBinaryBytes(len * bpe);
              const snap = new Array(len);
              for (let i = 0; i < len; i += 1) {
                snap[i] = source[i];
              }
              return snap;
            };
            const snapshotIterable = (source, bpe) => {
              const out = [];
              for (const item of source) {
                reserveBinaryBytes(bpe);
                out.push(item);
              }
              return out;
            };

            const NativeArrayBuffer = globalThis.ArrayBuffer;
            const nativeAbSlice = NativeArrayBuffer.prototype.slice;
            const nativeAbTransfer = NativeArrayBuffer.prototype.transfer;
            const nativeAbTransferFixed = NativeArrayBuffer.prototype.transferToFixedLength;

            Object.defineProperty(NativeArrayBuffer.prototype, 'slice', {
              value: function slice(begin, end) {
                const len = this.byteLength;
                const b = begin === undefined ? 0 : toIntOrInf(begin);
                const e = end === undefined ? len : toIntOrInf(end);
                const start = b < 0 ? Math.max(len + b, 0) : Math.min(b, len);
                const finish = e < 0 ? Math.max(len + e, 0) : Math.min(e, len);
                reserveBinaryBytes(Math.max(0, finish - start));
                return nativeAbSlice.call(this, start, finish);
              },
              writable: false,
              configurable: false,
            });

            if (typeof nativeAbTransfer === 'function') {
              Object.defineProperty(NativeArrayBuffer.prototype, 'transfer', {
                value: function transfer(newByteLength) {
                  const oldLen = this.byteLength;
                  if (newByteLength === undefined) {
                    return nativeAbTransfer.call(this);
                  }
                  const targetLen = toSafeIndex(newByteLength);
                  if (targetLen > oldLen) {
                    reserveBinaryBytes(targetLen - oldLen);
                  }
                  return nativeAbTransfer.call(this, targetLen);
                },
                writable: false,
                configurable: false,
              });
            }

            if (typeof nativeAbTransferFixed === 'function') {
              Object.defineProperty(NativeArrayBuffer.prototype, 'transferToFixedLength', {
                value: function transferToFixedLength(newByteLength) {
                  const oldLen = this.byteLength;
                  if (newByteLength === undefined) {
                    return nativeAbTransferFixed.call(this);
                  }
                  const targetLen = toSafeIndex(newByteLength);
                  if (targetLen > oldLen) {
                    reserveBinaryBytes(targetLen - oldLen);
                  }
                  return nativeAbTransferFixed.call(this, targetLen);
                },
                writable: false,
                configurable: false,
              });
            }

            const GuardedArrayBuffer = new Proxy(NativeArrayBuffer, {
              construct(target, args, newTarget) {
                if (args.length === 0) {
                  return Reflect.construct(target, [], newTarget);
                }
                const byteLen = toSafeIndex(args[0]);
                reserveBinaryBytes(byteLen);
                return Reflect.construct(target, [byteLen], newTarget);
              }
            });
            Object.defineProperty(globalThis, 'ArrayBuffer', {
              value: GuardedArrayBuffer,
              writable: false,
              configurable: false,
            });
            Object.defineProperty(NativeArrayBuffer.prototype, 'constructor', {
              value: GuardedArrayBuffer,
              writable: false,
              configurable: false,
            });

            // Guard intrinsic %TypedArray%.prototype.slice and static from/of.
            const TypedArrayProto = Object.getPrototypeOf(globalThis.Uint8Array.prototype);
            const nativeTaSlice = TypedArrayProto && TypedArrayProto.slice;
            if (typeof nativeTaSlice === 'function') {
              Object.defineProperty(TypedArrayProto, 'slice', {
                value: function slice(start, end) {
                  const len = this.length;
                  const bpe = this.BYTES_PER_ELEMENT || 1;
                  const s = start === undefined ? 0 : toIntOrInf(start);
                  const e = end === undefined ? len : toIntOrInf(end);
                  const from = s < 0 ? Math.max(len + s, 0) : Math.min(s, len);
                  const to = e < 0 ? Math.max(len + e, 0) : Math.min(e, len);
                  reserveBinaryBytes(Math.max(0, (to - from) * bpe));
                  return nativeTaSlice.call(this, from, to);
                },
                writable: false,
                configurable: false,
              });
            }

            const typedArrayNames = [
              ['Int8Array', 1],
              ['Uint8Array', 1],
              ['Uint8ClampedArray', 1],
              ['Int16Array', 2],
              ['Uint16Array', 2],
              ['Int32Array', 4],
              ['Uint32Array', 4],
              ['Float32Array', 4],
              ['Float64Array', 8],
              ['BigInt64Array', 8],
              ['BigUint64Array', 8],
            ];
            for (const [name, bpe] of typedArrayNames) {
              const NativeTA = globalThis[name];
              if (typeof NativeTA !== 'function') continue;
              const GuardedTA = new Proxy(NativeTA, {
                construct(target, args, newTarget) {
                  if (args.length === 0) {
                    return Reflect.construct(target, [], newTarget);
                  }
                  const first = args[0];
                  if (first instanceof NativeArrayBuffer) {
                    const coercedArgs = [first];
                    if (args.length >= 2 && args[1] !== undefined) {
                      coercedArgs.push(toSafeIndex(args[1]));
                    }
                    if (args.length >= 3 && args[2] !== undefined) {
                      if (coercedArgs.length < 2) coercedArgs.push(0);
                      coercedArgs.push(toSafeIndex(args[2]));
                    }
                    return Reflect.construct(target, coercedArgs, newTarget);
                  }
                  if (first && typeof first === 'object') {
                    // Snapshot array-like/iterable into a fresh array so getters fire once.
                    if (ArrayBuffer.isView(first)) {
                      const viewLen = first.length;
                      if (typeof viewLen === 'number') {
                        reserveBinaryBytes(viewLen * bpe);
                      }
                      return Reflect.construct(target, [first], newTarget);
                    }
                    const iterMethod = first[Symbol.iterator];
                    if (typeof iterMethod === 'function') {
                      const snap = snapshotIterable(first, bpe);
                      return Reflect.construct(target, [snap], newTarget);
                    }
                    const snap = snapshotArrayLike(first, bpe);
                    return Reflect.construct(target, [snap], newTarget);
                  }
                  const elemLen = toSafeIndex(first);
                  reserveBinaryBytes(elemLen * bpe);
                  return Reflect.construct(target, [elemLen], newTarget);
                },
                get(target, prop, receiver) {
                  if (prop === 'from') {
                    return (source, mapFn, thisArg) => {
                      if (source && typeof source === 'object') {
                        if (ArrayBuffer.isView(source)) {
                          const viewLen = source.length;
                          if (typeof viewLen === 'number') {
                            reserveBinaryBytes(viewLen * bpe);
                          }
                          return target.from(source, mapFn, thisArg);
                        }
                        if (typeof source[Symbol.iterator] === 'function') {
                          const snap = snapshotIterable(source, bpe);
                          return target.from(snap, mapFn, thisArg);
                        }
                        const snap = snapshotArrayLike(source, bpe);
                        return target.from(snap, mapFn, thisArg);
                      }
                      return target.from(source, mapFn, thisArg);
                    };
                  }
                  if (prop === 'of') {
                    return (...items) => {
                      reserveBinaryBytes(items.length * bpe);
                      return target.of(...items);
                    };
                  }
                  return Reflect.get(target, prop, receiver);
                },
              });
              Object.defineProperty(globalThis, name, {
                value: GuardedTA,
                writable: false,
                configurable: false,
              });
              Object.defineProperty(NativeTA.prototype, 'constructor', {
                value: GuardedTA,
                writable: false,
                configurable: false,
              });
            }

            // Guard intrinsic %TypedArray%.prototype.constructor, .from, and .of as well.
            const TypedArrayCtor = Object.getPrototypeOf(globalThis.Uint8Array);
            if (typeof TypedArrayCtor === 'function') {
              const origTaFrom = TypedArrayCtor.from;
              const origTaOf = TypedArrayCtor.of;
              Object.defineProperty(TypedArrayCtor, 'from', {
                value: function from(source, mapFn, thisArg) {
                  const bpe = this && this.BYTES_PER_ELEMENT ? this.BYTES_PER_ELEMENT : 8;
                  if (source && typeof source === 'object') {
                    if (typeof source[Symbol.iterator] === 'function' && !ArrayBuffer.isView(source)) {
                      const snap = snapshotIterable(source, bpe);
                      return origTaFrom.call(this, snap, mapFn, thisArg);
                    }
                    const snap = snapshotArrayLike(source, bpe);
                    return origTaFrom.call(this, snap, mapFn, thisArg);
                  }
                  return origTaFrom.call(this, source, mapFn, thisArg);
                },
                writable: false,
                configurable: false,
              });
              Object.defineProperty(TypedArrayCtor, 'of', {
                value: function of(...items) {
                  const bpe = this && this.BYTES_PER_ELEMENT ? this.BYTES_PER_ELEMENT : 8;
                  reserveBinaryBytes(items.length * bpe);
                  return origTaOf.apply(this, items);
                },
                writable: false,
                configurable: false,
              });
              if (TypedArrayProto) {
                const GuardedBaseTA = new Proxy(TypedArrayCtor, {
                  construct(target, args, newTarget) {
                    if (args.length === 0) {
                      return Reflect.construct(target, [], newTarget);
                    }
                    const elemLen = toSafeIndex(args[0]);
                    reserveBinaryBytes(elemLen * 8);
                    return Reflect.construct(target, [elemLen], newTarget);
                  }
                });
                Object.defineProperty(TypedArrayProto, 'constructor', {
                  value: GuardedBaseTA,
                  writable: false,
                  configurable: false,
                });
              }
            }

            const makeNamespaceProxy = (prefix) => new Proxy(Object.create(null), {
              get(_target, prop) {
                if (typeof prop !== 'string') return undefined;
                if (prop === 'then' || prop === 'toJSON' || prop === 'inspect') return undefined;
                if (!prefix && prop === 'call') {
                  return (name, args) => callHost(String(name), args === undefined ? {} : args);
                }
                const fullName = prefix ? prefix + '.' + prop : prop;
                return (args) => callHost(fullName, args === undefined ? {} : args);
              }
            });

            const toolsProxy = makeNamespaceProxy('');
            Object.defineProperty(globalThis, 'tools', {
              value: toolsProxy,
              writable: false,
              configurable: false,
              enumerable: true,
            });

            if (${JSON.stringify(init.role)} === 'chief') {
              for (const ns of ['repo', 'collab', 'tobifs', 'verify']) {
                if (!(ns in globalThis)) {
                  Object.defineProperty(globalThis, ns, {
                    value: makeNamespaceProxy(ns),
                    writable: false,
                    configurable: false,
                    enumerable: true,
                  });
                }
              }
            }
          })();
        `;
        const bootRes = ctx.evalCode(bootstrapCode, 'ptc-bootstrap.js');
        if (bootRes.error) {
          const msg = dumpErrorMessage(ctx, bootRes.error);
          bootRes.error.dispose();
          wrappedFinish({
            ok: false,
            error: classifyQuickJsError(msg, interruptReason, true),
          });
          return;
        }
        bootRes.value.dispose();

        // Execute user script inside an async IIFE so top-level await & return work cleanly.
        const wrappedUserCode = `(async () => {\n${init.code}\n})()`;
        const evalRes = ctx.evalCode(wrappedUserCode, 'ptc-script.js');
        if (evalRes.error) {
          const msg = dumpErrorMessage(ctx, evalRes.error);
          evalRes.error.dispose();
          wrappedFinish({
            ok: false,
            error: classifyQuickJsError(msg, interruptReason, true),
          });
          return;
        }

        rootPromiseHandle = evalRes.value;
        pumpJobs();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        wrappedFinish({
          ok: false,
          error: classifyQuickJsError(msg, interruptReason, false),
        });
      } finally {
        if (settled) {
          resolveDone();
        }
      }
    })();
  });

  try {
    await donePromise;
  } finally {
    if (context) {
      try {
        context.dispose();
      } catch {
        // Ignore disposal error.
      }
    }
    if (runtime) {
      try {
        runtime.dispose();
      } catch {
        // Ignore disposal error.
      }
    }
    parentPort?.removeAllListeners('message');
  }
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  post({
    type: 'done',
    ok: false,
    error: { code: 'INTERNAL_ERROR', message },
    logs: [],
    opsCount: 0,
  });
});
