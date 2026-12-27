export const AGENTD_PROTOCOL_VERSION = 'agentd/2' as const;

export const AGENTD_CONSTANTS = {
  HEADER_SIZE: 9,
  MAX_PAYLOAD_SIZE: 65536,
  INITIAL_CREDIT_WINDOW: 262144,
  CREDIT_REFILL_THRESHOLD: 65536,
  HEARTBEAT_INTERVAL_MS: 15000,
  HEARTBEAT_TIMEOUT_MS: 45000,
  MAX_INLINE_WRITE_BYTES: 1048576,
  MAX_BG_JOBS: 8,
  BG_RING_BUFFER_BYTES: 8388608,
} as const;

/** 0 = Control/Immediate (bypasses credit), 1 = Bulk (credit flow-controlled). */
export type AgentdLane = 0 | 1;

export const AGENTD_FRAME_TYPES = {
  REQ: 1,
  RES: 2,
  ERR: 3,
  DATA: 4,
  END: 5,
  CANCEL: 6,
  PING: 7,
  PONG: 8,
  CREDIT: 9,
} as const;

export type AgentdFrameType = (typeof AGENTD_FRAME_TYPES)[keyof typeof AGENTD_FRAME_TYPES];

export const AGENTD_EXEC_STREAM_TAGS = {
  STDOUT: 0x01,
  STDERR: 0x02,
} as const;

export type AgentdExecStreamTag =
  (typeof AGENTD_EXEC_STREAM_TAGS)[keyof typeof AGENTD_EXEC_STREAM_TAGS];

export interface AgentdFrame {
  readonly lane: AgentdLane;
  readonly type: AgentdFrameType;
  readonly streamId: number;
  readonly payload: Uint8Array;
}

export interface AgentdRpcRequest {
  readonly id: string | number;
  readonly method: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly idempotency_key?: string;
}

export interface AgentdRpcResponse<T = unknown> {
  readonly id: string | number;
  readonly result: T;
}

export interface AgentdRpcError {
  readonly id: string | number | null;
  readonly error: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

export interface ReadFileOptions {
  readonly offset?: number;
  readonly maxBytes?: number;
}

export interface ReadFileResult {
  readonly path: string;
  readonly content: Uint8Array;
  readonly size: number;
  readonly sha256: string;
  readonly mode: number;
  readonly truncated: boolean;
}

export interface WriteFileCasOptions {
  /**
   * Expected current SHA-256 hex digest.
   * Empty string `""` asserts that the file must not exist yet.
   * Omit for unconditional atomic write.
   */
  readonly ifMatchSha256?: string;
  readonly mode?: number;
  readonly mkdirParents?: boolean;
}

export interface WriteFileCasResult {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly created: boolean;
}

export interface BatchReadOkEntry {
  readonly path: string;
  readonly ok: true;
  readonly size: number;
  readonly sha256: string;
  readonly mode: number;
  readonly contentBase64: string;
  readonly truncated: boolean;
}

export interface BatchReadErrEntry {
  readonly path: string;
  readonly ok: false;
  readonly error: {
    readonly code: number;
    readonly message: string;
  };
}

export type BatchReadEntry = BatchReadOkEntry | BatchReadErrEntry;

export interface BatchReadResult {
  readonly files: readonly BatchReadEntry[];
}

export interface FileDiffOptions {
  readonly manifest?: Readonly<Record<string, string>>;
  readonly includePaths?: readonly string[];
  readonly excludeGlobs?: readonly string[];
}

export interface FileDiffResult {
  readonly added: readonly string[];
  readonly modified: readonly string[];
  readonly deleted: readonly string[];
  readonly unchangedCount: number;
}

export interface ExecOptions {
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly stdin?: Uint8Array;
  readonly background?: boolean;
  readonly idleTtlMs?: number;
  readonly signal?: AbortSignal;
}

export interface ExecResult {
  readonly exitCode: number | null;
  readonly signal?: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly jobId?: string;
  readonly durationMs: number;
}

export interface BrowserSandboxPolicy {
  readonly enabled: boolean;
  readonly isolatedContainer: boolean;
  readonly stripHostCredentials: boolean;
  readonly enforceOriginCheck: boolean;
  readonly minPlaywrightVersion: string;
  readonly blockLoopback: boolean;
  readonly blockMetadataEndpoints: boolean;
  readonly allowedOrigins: readonly string[];
  readonly allowlistedLoopbackPorts: readonly number[];
  readonly maxNavigationTimeoutMs: number;
}

export interface SandboxMetrics {
  readonly cpuTimeMs: number;
  readonly memUsedBytes: number;
  readonly memLimitBytes: number;
  readonly shmUsedBytes?: number;
  readonly pidsCurrent?: number;
  readonly pidsLimit?: number;
  readonly netRxBytes?: number;
  readonly netTxBytes?: number;
  readonly bgJobsActive: number;
  readonly uptimeMs: number;
  readonly timestamp: string;
}

export interface ComputeEnvironment {
  readonly workspaceRoot: string;
  readonly transportKind: 'agentd-uds' | 'agentd-vsock' | 'agentd-ws' | 'local-fs';
  readFile(path: string, options?: ReadFileOptions): Promise<ReadFileResult>;
  batchRead(paths: readonly string[], maxBytesPerFile?: number): Promise<BatchReadResult>;
  writeFile(
    path: string,
    content: Uint8Array | string,
    options?: WriteFileCasOptions,
  ): Promise<WriteFileCasResult>;
  diff(options?: FileDiffOptions): Promise<FileDiffResult>;
  exec(options: ExecOptions): Promise<ExecResult>;
  cancelExec?(jobId?: string, streamId?: number, signal?: string): Promise<void>;
  getMetrics?(): Promise<SandboxMetrics>;
  close(): Promise<void>;
}
