import {
  AGENTD_CONSTANTS,
  AGENTD_EXEC_STREAM_TAGS,
  type BatchReadResult,
  type ComputeEnvironment,
  type ExecOptions,
  type ExecResult,
  type FileDiffOptions,
  type FileDiffResult,
  type ReadFileOptions,
  type ReadFileResult,
  type SandboxMetrics,
  type WriteFileCasOptions,
  type WriteFileCasResult,
} from '../types/compute.js';
import { SANDBOX_RPC_ERROR_CODES, TobiAdapterError } from '../types/errors.js';
import { AgentdClient, type AgentdClientOptions } from './agentd-client.js';
import { BatchRpcTransport, type RpcRoundTripTransport } from './batch-transport.js';
import {
  assertWithinWorkspace,
  assertWorkspaceHasNoTobifsDir,
  attachOpenat2Flags,
  mergeExcludedGlobs,
  normalizeWorkspaceRelativePath,
} from './path-guard.js';

export interface TobiSandboxComputeOptions {
  readonly workspaceRoot: string;
  readonly transportKind?: 'agentd-uds' | 'agentd-vsock' | 'agentd-ws';
  readonly client?: AgentdClient;
  readonly clientOptions?: AgentdClientOptions;
  readonly batchTransport?: BatchRpcTransport;
  readonly wsTransport?: RpcRoundTripTransport;
  /** Skip local `.tobifs/` check only when running against a purely remote workspace. */
  readonly skipLocalTobifsCheck?: boolean;
}

interface RawFsReadResult {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly mode: number;
  readonly truncated: boolean;
}

interface RawFsWriteCasResult {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly created: boolean;
}

interface RawFsDiffResult {
  readonly added: readonly string[];
  readonly modified: readonly string[];
  readonly deleted: readonly string[];
  readonly unchanged_count: number;
}

interface RawExecResult {
  readonly exit_code: number | null;
  readonly signal?: string;
  readonly timed_out: boolean;
  readonly cancelled: boolean;
  readonly job_id?: string;
  readonly duration_ms: number;
}

interface RawMetricsResult {
  readonly cpu_time_ms: number;
  readonly mem_used_bytes: number;
  readonly mem_limit_bytes: number;
  readonly shm_used_bytes?: number;
  readonly pids_current?: number;
  readonly pids_limit?: number;
  readonly net_rx_bytes?: number;
  readonly net_tx_bytes?: number;
  readonly bg_jobs_active: number;
  readonly uptime_ms: number;
  readonly timestamp: string;
}

/**
 * Seam 1 implementation of `ComputeEnvironment` backed by a persistent multiplexed
 * `tobi-agentd` stream (`agentd-uds` / `agentd-vsock` / `agentd-ws`) over a `tobifs` v2
 * CoW child workspace.
 *
 * Guarantees:
 * - Asserts `.tobifs/` is absent inside child workspace on initialization.
 * - Attaches Linux 5.6+ `openat2(RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS)`
 *   flags to all file RPCs alongside local `lstat` symlink/traversal defense.
 * - Atomic single-critical-section `writeFileCAS` and 1-RTT `batchRead`.
 */
export class TobiSandboxCompute implements ComputeEnvironment {
  readonly workspaceRoot: string;
  readonly transportKind: 'agentd-uds' | 'agentd-vsock' | 'agentd-ws' | 'local-fs';

  private readonly client: AgentdClient | null;
  private readonly batchTransport: BatchRpcTransport;
  private readonly skipLocalTobifsCheck: boolean;
  private initialized = false;
  private closed = false;

  constructor(options: TobiSandboxComputeOptions) {
    this.workspaceRoot = options.workspaceRoot;
    this.transportKind = options.transportKind ?? (options.wsTransport || options.batchTransport ? 'agentd-ws' : 'agentd-uds');
    this.skipLocalTobifsCheck = options.skipLocalTobifsCheck ?? this.transportKind === 'agentd-ws';

    if (options.batchTransport) {
      this.client = options.client ?? null;
      this.batchTransport = options.batchTransport;
    } else if (options.wsTransport) {
      this.client = null;
      this.batchTransport = new BatchRpcTransport(options.wsTransport);
    } else {
      const client = options.client ?? new AgentdClient(options.clientOptions ?? {});
      this.client = client;
      this.batchTransport = new BatchRpcTransport(client);
    }
  }

  static async create(options: TobiSandboxComputeOptions): Promise<TobiSandboxCompute> {
    const compute = new TobiSandboxCompute(options);
    await compute.initialize();
    return compute;
  }

  get agentdClient(): AgentdClient | null {
    return this.client;
  }

  get batchRpcTransport(): BatchRpcTransport {
    return this.batchTransport;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (!this.skipLocalTobifsCheck) {
      await assertWorkspaceHasNoTobifsDir(this.workspaceRoot);
    }
    if (this.client) {
      await this.client.connect();
    }
    this.initialized = true;
  }

  private async ensureInitialized(): Promise<void> {
    if (this.closed) {
      throw new TobiAdapterError('SANDBOX_CANCELLED', 'TobiSandboxCompute is closed');
    }
    if (!this.initialized) {
      await this.initialize();
    }
  }

  async readFile(filePath: string, options: ReadFileOptions = {}): Promise<ReadFileResult> {
    await this.ensureInitialized();
    const relPath = await this.validatePath(filePath);
    const params = attachOpenat2Flags({
      path: relPath,
      ...(options.offset !== undefined ? { offset: options.offset } : {}),
      ...(options.maxBytes !== undefined ? { max_bytes: options.maxBytes } : {}),
    });

    if (this.client) {
      const res = await this.client.call<RawFsReadResult>('fs.read', params, { expectEnd: true });
      const content =
        res.dataChunks.length === 0
          ? new Uint8Array(0)
          : res.dataChunks.length === 1
            ? new Uint8Array(res.dataChunks[0])
            : new Uint8Array(Buffer.concat(res.dataChunks));
      return {
        path: res.result.path,
        content,
        size: res.result.size,
        sha256: res.result.sha256,
        mode: res.result.mode,
        truncated: res.result.truncated,
      };
    }

    // Fallback for WebSocket/batch-only transports: use 1-RTT batchRead.
    const batch = await this.batchTransport.batchRead([relPath], options.maxBytes);
    const entry = batch.files[0];
    if (!entry || !entry.ok) {
      const code = entry && !entry.ok ? entry.error.code : SANDBOX_RPC_ERROR_CODES.NOT_FOUND;
      const msg = entry && !entry.ok ? entry.error.message : `File not found: ${relPath}`;
      throw new TobiAdapterError(
        code === SANDBOX_RPC_ERROR_CODES.PATH_ESCAPE ? 'SANDBOX_PATH_ESCAPE' : 'SANDBOX_RPC_ERROR',
        msg,
        { rpcCode: code },
      );
    }
    return {
      path: entry.path,
      content: new Uint8Array(Buffer.from(entry.contentBase64, 'base64')),
      size: entry.size,
      sha256: entry.sha256,
      mode: entry.mode,
      truncated: entry.truncated,
    };
  }

  async batchRead(paths: readonly string[], maxBytesPerFile?: number): Promise<BatchReadResult> {
    await this.ensureInitialized();
    const validated: string[] = [];
    for (const p of paths) {
      validated.push(await this.validatePath(p));
    }
    return this.batchTransport.batchRead(validated, maxBytesPerFile);
  }

  async writeFile(
    filePath: string,
    content: Uint8Array | string,
    options: WriteFileCasOptions = {},
  ): Promise<WriteFileCasResult> {
    return this.writeFileCAS(filePath, content, options);
  }

  async writeFileCAS(
    filePath: string,
    content: Uint8Array | string,
    options: WriteFileCasOptions = {},
  ): Promise<WriteFileCasResult> {
    await this.ensureInitialized();
    const relPath = await this.validatePath(filePath, { allowNonExistentLeaf: true });
    const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);

    if (bytes.byteLength > AGENTD_CONSTANTS.MAX_INLINE_WRITE_BYTES) {
      throw new TobiAdapterError(
        'SANDBOX_RPC_ERROR',
        `writeFileCAS payload ${bytes.byteLength} bytes exceeds MAX_INLINE_WRITE_BYTES (${AGENTD_CONSTANTS.MAX_INLINE_WRITE_BYTES})`,
        { rpcCode: SANDBOX_RPC_ERROR_CODES.INVALID_PARAMS },
      );
    }

    const params = attachOpenat2Flags({
      path: relPath,
      content_b64: bytes.toString('base64'),
      ...(options.ifMatchSha256 !== undefined ? { if_match_sha256: options.ifMatchSha256 } : {}),
      ...(options.mode !== undefined ? { mode: options.mode } : {}),
      ...(options.mkdirParents !== undefined ? { mkdir_parents: options.mkdirParents } : {}),
    });

    const raw = this.client
      ? (await this.client.call<RawFsWriteCasResult>('fs.writeCAS', params)).result
      : await this.batchTransport.sendRpc<RawFsWriteCasResult>('fs.writeCAS', params);

    return {
      path: raw.path,
      size: raw.size,
      sha256: raw.sha256,
      created: raw.created,
    };
  }

  async diff(options: FileDiffOptions = {}): Promise<FileDiffResult> {
    await this.ensureInitialized();
    const excludeGlobs = mergeExcludedGlobs(options.excludeGlobs);
    const params = attachOpenat2Flags({
      ...(options.manifest !== undefined ? { manifest: options.manifest } : {}),
      ...(options.includePaths !== undefined ? { include_paths: options.includePaths } : {}),
      exclude_globs: excludeGlobs,
    });

    const raw = this.client
      ? (await this.client.call<RawFsDiffResult>('fs.diff', params)).result
      : await this.batchTransport.sendRpc<RawFsDiffResult>('fs.diff', params);

    return {
      added: raw.added,
      modified: raw.modified,
      deleted: raw.deleted,
      unchangedCount: raw.unchanged_count,
    };
  }

  async exec(options: ExecOptions): Promise<ExecResult> {
    await this.ensureInitialized();
    if (!this.client) {
      throw new TobiAdapterError(
        'ADAPTER_CAPABILITY_UNSUPPORTED',
        'exec() requires a persistent multiplexed AgentdClient transport',
      );
    }

    let cwd: string | undefined;
    if (options.cwd !== undefined) {
      cwd = await this.validatePath(options.cwd, { allowRoot: true });
    }

    const params: Record<string, unknown> = {
      argv: options.argv,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.timeoutMs !== undefined ? { timeout_ms: options.timeoutMs } : {}),
      ...(options.stdin !== undefined ? { stdin_b64: Buffer.from(options.stdin).toString('base64') } : {}),
      ...(options.background !== undefined ? { background: options.background } : {}),
      ...(options.idleTtlMs !== undefined ? { idle_ttl_ms: options.idleTtlMs } : {}),
    };

    const callRes = await this.client.call<RawExecResult>('exec.start', params, {
      expectEnd: true,
      execStream: true,
      timeoutMs: options.timeoutMs ? options.timeoutMs + 5000 : 35000,
      signal: options.signal,
    });

    const stdoutParts: Buffer[] = [];
    const stderrParts: Buffer[] = [];
    for (const chunk of callRes.execChunks) {
      if (chunk.tag === AGENTD_EXEC_STREAM_TAGS.STDOUT) {
        stdoutParts.push(chunk.data);
      } else if (chunk.tag === AGENTD_EXEC_STREAM_TAGS.STDERR) {
        stderrParts.push(chunk.data);
      }
    }

    return {
      exitCode: callRes.result.exit_code,
      ...(callRes.result.signal !== undefined ? { signal: callRes.result.signal } : {}),
      stdout: Buffer.concat(stdoutParts).toString('utf8'),
      stderr: Buffer.concat(stderrParts).toString('utf8'),
      timedOut: callRes.result.timed_out,
      cancelled: callRes.result.cancelled,
      ...(callRes.result.job_id !== undefined ? { jobId: callRes.result.job_id } : {}),
      durationMs: callRes.result.duration_ms,
    };
  }

  async cancelExec(jobId?: string, streamId?: number, signal: string = 'SIGTERM'): Promise<void> {
    await this.ensureInitialized();
    if (!this.client) {
      throw new TobiAdapterError(
        'ADAPTER_CAPABILITY_UNSUPPORTED',
        'cancelExec() requires a persistent multiplexed AgentdClient transport',
      );
    }
    if (streamId !== undefined) {
      this.client.sendCancel(streamId, signal);
    }
    if (jobId !== undefined || streamId !== undefined) {
      await this.client.call('exec.cancel', {
        ...(jobId !== undefined ? { job_id: jobId } : {}),
        ...(streamId !== undefined ? { stream_id: streamId } : {}),
        signal,
      });
    }
  }

  async getMetrics(): Promise<SandboxMetrics> {
    await this.ensureInitialized();
    const raw = this.client
      ? (await this.client.call<RawMetricsResult>('metrics.get', {})).result
      : await this.batchTransport.sendRpc<RawMetricsResult>('metrics.get', {});
    return {
      cpuTimeMs: raw.cpu_time_ms,
      memUsedBytes: raw.mem_used_bytes,
      memLimitBytes: raw.mem_limit_bytes,
      ...(raw.shm_used_bytes !== undefined ? { shmUsedBytes: raw.shm_used_bytes } : {}),
      ...(raw.pids_current !== undefined ? { pidsCurrent: raw.pids_current } : {}),
      ...(raw.pids_limit !== undefined ? { pidsLimit: raw.pids_limit } : {}),
      ...(raw.net_rx_bytes !== undefined ? { netRxBytes: raw.net_rx_bytes } : {}),
      ...(raw.net_tx_bytes !== undefined ? { netTxBytes: raw.net_tx_bytes } : {}),
      bgJobsActive: raw.bg_jobs_active,
      uptimeMs: raw.uptime_ms,
      timestamp: raw.timestamp,
    };
  }

  private async validatePath(
    rawPath: string,
    options: { allowRoot?: boolean; allowNonExistentLeaf?: boolean } = {},
  ): Promise<string> {
    if (this.skipLocalTobifsCheck) {
      return normalizeWorkspaceRelativePath(rawPath, { allowRoot: options.allowRoot });
    }
    const contained = await assertWithinWorkspace(this.workspaceRoot, rawPath, {
      allowRoot: options.allowRoot,
      allowNonExistentLeaf: options.allowNonExistentLeaf,
      checkSymlinks: true,
    });
    return contained.relativePath;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.batchTransport.close();
    if (this.client) {
      await this.client.close();
    }
  }
}
