import { TobiAdapterError } from '../types/errors.js';
import { estimateTokens } from './report-slicer.js';

export const ORG_PTC_MAX_BYTES = 12 * 1024; // 12 KiB UTF-8 (total wrapped envelope)
export const ORG_PTC_MAX_TOKENS = 3_000;
export const ORG_PTC_OPEN_TAG = '<org_ptc_result trust="untrusted_data">';
export const ORG_PTC_CLOSE_TAG = '</org_ptc_result>';

const ALLOWED_REPO_METHODS: ReadonlySet<string> = new Set([
  'readFile',
  'glob',
  'grep',
]);

const ALLOWED_TOBIFS_METHODS: ReadonlySet<string> = new Set([
  'status',
  'diff',
]);

const ALLOWED_VERIFY_METHODS: ReadonlySet<string> = new Set([
  'readBundle',
]);

/**
 * Explicit read-only allowlist for `collab.*` capabilities (R1-H1).
 * Matches `tobi-collab` MCP read tools (`#4`) and read-only org state accessors.
 * Prototype keys, unknown names, all-caps mutating verbs, and unlisted methods
 * are rejected by default.
 */
export const ALLOWED_COLLAB_READ_METHODS: ReadonlySet<string> = new Set([
  'read_map',
  'readMap',
  'query_decisions',
  'queryDecisions',
  'ready_work',
  'readyWork',
  'list_workers',
  'listWorkers',
  'list_deltas',
  'listDeltas',
  'list_escalations',
  'listEscalations',
  'list_contracts',
  'listContracts',
  'get_status',
  'getStatus',
  'get_decision',
  'getDecision',
  'get_contract',
  'getContract',
  'get_escalation',
  'getEscalation',
  'read_ledger',
  'readLedger',
  'read_delta',
  'readDelta',
  'status',
  'diff',
  'summary',
]);

export interface OrgPtcCallRecord {
  readonly capability: string;
  readonly ok: boolean;
}

export interface OrgPtcResultPayload {
  readonly ok: boolean;
  readonly data?: unknown;
  readonly error?: string;
  readonly calls?: readonly OrgPtcCallRecord[];
}

export interface OrgPtcEnvelope {
  readonly wrapped: string;
  readonly serializedPayload: string;
  /** Total UTF-8 byte length of `wrapped` (including opening/closing tags). */
  readonly byteLength: number;
  /** UTF-8 byte length of `serializedPayload` alone. */
  readonly payloadByteLength: number;
  /** Estimated token count of `wrapped`. */
  readonly estimatedTokens: number;
  readonly trust: 'untrusted_data';
}

/**
 * Validates that a sub-capability invoked inside `run_org_code` is strictly read-only
 * via explicit allowlists for every namespace:
 * - `repo.{readFile,glob,grep}`
 * - `collab.*` (strict `ALLOWED_COLLAB_READ_METHODS` allowlist)
 * - `tobifs.{status,diff}`
 * - `verify.readBundle`
 */
export function isAllowedOrgPtcReadCapability(capability: string): boolean {
  if (typeof capability !== 'string') return false;
  const dotIdx = capability.indexOf('.');
  if (dotIdx <= 0 || dotIdx === capability.length - 1) return false;
  if (capability.indexOf('.', dotIdx + 1) !== -1) return false;

  const ns = capability.slice(0, dotIdx);
  const method = capability.slice(dotIdx + 1);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(method)) return false;

  if (ns === 'repo') return ALLOWED_REPO_METHODS.has(method);
  if (ns === 'tobifs') return ALLOWED_TOBIFS_METHODS.has(method);
  if (ns === 'verify') return ALLOWED_VERIFY_METHODS.has(method);
  if (ns === 'collab') return ALLOWED_COLLAB_READ_METHODS.has(method);
  return false;
}

export function assertOrgPtcReadCapability(capability: string): void {
  if (!isAllowedOrgPtcReadCapability(capability)) {
    throw new TobiAdapterError(
      'COORDINATOR_TOOL_FORBIDDEN',
      `run_org_code capability "${capability}" is not a permitted read-only org/repo capability`,
      {
        details: {
          toolName: capability,
          source: 'run_org_code',
          allowedNamespaces: [
            'repo.{readFile,glob,grep}',
            'collab.{read_map,query_decisions,ready_work,...}',
            'tobifs.{status,diff}',
            'verify.readBundle',
          ],
        },
        retryable: false,
      },
    );
  }
}

/**
 * Neutralizes XML `<org_ptc_result>` / `</org_ptc_result>` breakout sequences
 * AND truncated partial prefixes (e.g. `</org_ptc_resul`), case-insensitive and
 * whitespace-tolerant, inside plain text.
 */
export function neutralizeOrgPtcTagBreakout(text: string): string {
  // R2-S10: strip NUL bytes before matching and widen truncated prefix match (e.g. `</org_pt`, `</org_p`).
  // Stop attribute scan at `<` so a truncated tag never swallows a subsequent tag.
  return text
    .replace(/\u0000/g, '')
    .replace(
      /<\s*(\/?)\s*(org_p[a-z0-9_]*)([^<>]*>?)/gi,
      (_match, slash: string, tagPrefix: string, rest: string) =>
        `&lt;${slash}${tagPrefix}${rest.replace(/>/g, '&gt;')}`,
    );
}

/**
 * Escapes `<` and `>` inside serialized JSON as valid JSON unicode escapes
 * (`\u003c` / `\u003e`), which round-trips identically under `JSON.parse` while
 * making any XML tag breakout sequence (case, whitespace, attributes, comments,
 * partial tags) structurally impossible.
 */
function escapeJsonAngleBrackets(json: string): string {
  return json.replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

function validatePayloadSchema(raw: unknown): OrgPtcResultPayload {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new TobiAdapterError(
      'PTC_INVALID_CODE',
      'run_org_code result must be a JSON object matching OrgPtcResultPayload',
    );
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj['ok'] !== 'boolean') {
    throw new TobiAdapterError(
      'PTC_INVALID_CODE',
      'run_org_code result field "ok" must be a boolean',
    );
  }
  if (obj['error'] !== undefined && typeof obj['error'] !== 'string') {
    throw new TobiAdapterError(
      'PTC_INVALID_CODE',
      'run_org_code result field "error" must be a string when present',
    );
  }
  if (obj['calls'] !== undefined) {
    if (!Array.isArray(obj['calls'])) {
      throw new TobiAdapterError(
        'PTC_INVALID_CODE',
        'run_org_code result field "calls" must be an array when present',
      );
    }
    for (const entry of obj['calls']) {
      if (typeof entry !== 'object' || entry === null) {
        throw new TobiAdapterError(
          'PTC_INVALID_CODE',
          'run_org_code call record must be an object',
        );
      }
      const rec = entry as Record<string, unknown>;
      if (typeof rec['capability'] !== 'string' || typeof rec['ok'] !== 'boolean') {
        throw new TobiAdapterError(
          'PTC_INVALID_CODE',
          'run_org_code call record requires string "capability" and boolean "ok"',
        );
      }
      assertOrgPtcReadCapability(rec['capability']);
    }
  }

  // Enforce required data/error based on ok (R1-L3).
  if (obj['ok'] === true) {
    if (obj['data'] === undefined) {
      throw new TobiAdapterError(
        'PTC_INVALID_CODE',
        'run_org_code result with ok: true must include a "data" field',
      );
    }
  } else {
    if (typeof obj['error'] !== 'string' || obj['error'].trim().length === 0) {
      throw new TobiAdapterError(
        'PTC_INVALID_CODE',
        'run_org_code result with ok: false must include a non-empty "error" string',
      );
    }
  }

  return obj as unknown as OrgPtcResultPayload;
}

/**
 * Canonical `run_org_code` output validator & envelope wrapper (R1-C1).
 * - Validates JSON & `OrgPtcResultPayload` schema (`calls` checked against explicit
 *   read-only allowlists; `ok: true` requires `data`, `ok: false` requires non-empty `error`).
 * - Escapes `<` and `>` as `\u003c` / `\u003e` inside JSON so XML tag breakouts are
 *   structurally impossible while preserving lossless `JSON.parse` round-trip.
 * - Enforces hard `<= 12 KiB` (`12,288`) UTF-8 byte cap AND `<= 3,000` token cap
 *   on the **total wrapped envelope** (including opening/closing tags).
 * - Wraps output inside `<org_ptc_result trust="untrusted_data">...</org_ptc_result>`.
 */
export function wrapOrgPtcResult(
  input: OrgPtcResultPayload | string,
): OrgPtcEnvelope {
  let parsed: unknown;
  if (typeof input === 'string') {
    try {
      parsed = JSON.parse(input);
    } catch (cause) {
      throw new TobiAdapterError(
        'PTC_INVALID_CODE',
        'run_org_code output is not valid JSON',
        { cause },
      );
    }
  } else {
    parsed = input;
  }

  const validated = validatePayloadSchema(parsed);

  let serialized: string;
  try {
    serialized = JSON.stringify(validated);
  } catch (cause) {
    throw new TobiAdapterError(
      'PTC_INVALID_CODE',
      'run_org_code result is not JSON-serializable',
      { cause },
    );
  }
  if (serialized === undefined) {
    throw new TobiAdapterError(
      'PTC_INVALID_CODE',
      'run_org_code result serialized to undefined',
    );
  }

  // Escape angle brackets as valid JSON unicode escapes to defeat all tag breakouts.
  const safeJson = escapeJsonAngleBrackets(serialized);
  const wrapped = `${ORG_PTC_OPEN_TAG}\n${safeJson}\n${ORG_PTC_CLOSE_TAG}`;
  const payloadByteLength = Buffer.byteLength(safeJson, 'utf8');
  const byteLength = Buffer.byteLength(wrapped, 'utf8');

  if (byteLength > ORG_PTC_MAX_BYTES) {
    throw new TobiAdapterError(
      'PTC_OUTPUT_CAP_EXCEEDED',
      `run_org_code wrapped envelope (${byteLength} UTF-8 bytes) exceeds hard cap of ${ORG_PTC_MAX_BYTES} bytes (12 KiB)`,
      {
        details: { byteLength, payloadByteLength, maxBytes: ORG_PTC_MAX_BYTES },
      },
    );
  }

  const estimatedTokens = estimateTokens(wrapped);
  if (estimatedTokens > ORG_PTC_MAX_TOKENS) {
    throw new TobiAdapterError(
      'PTC_OUTPUT_CAP_EXCEEDED',
      `run_org_code wrapped envelope (${estimatedTokens} est. tokens) exceeds hard cap of ${ORG_PTC_MAX_TOKENS} tokens`,
      {
        details: {
          estimatedTokens,
          maxTokens: ORG_PTC_MAX_TOKENS,
          byteLength,
          payloadByteLength,
        },
      },
    );
  }

  return {
    wrapped,
    serializedPayload: safeJson,
    byteLength,
    payloadByteLength,
    estimatedTokens,
    trust: 'untrusted_data',
  };
}
