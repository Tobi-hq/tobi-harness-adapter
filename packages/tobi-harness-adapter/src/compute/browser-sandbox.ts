import type { BrowserSandboxPolicy } from '../types/compute.js';
import { SANDBOX_RPC_ERROR_CODES, TobiAdapterError } from '../types/errors.js';

export const DEFAULT_MIN_PLAYWRIGHT_VERSION = '0.0.40';

export const DEFAULT_BROWSER_SANDBOX_POLICY: BrowserSandboxPolicy = {
  enabled: true,
  isolatedContainer: true,
  stripHostCredentials: true,
  enforceOriginCheck: true,
  minPlaywrightVersion: DEFAULT_MIN_PLAYWRIGHT_VERSION,
  blockLoopback: true,
  blockMetadataEndpoints: true,
  allowedOrigins: [],
  allowlistedLoopbackPorts: [],
  maxNavigationTimeoutMs: 30000,
};

const SAFE_BROWSER_ENV_KEYS = new Set([
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TZ',
  'TMPDIR',
  'TEMP',
  'TMP',
  'NODE_ENV',
  'PLAYWRIGHT_BROWSERS_PATH',
  'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD',
  'DISPLAY',
  'WAYLAND_DISPLAY',
]);

const SENSITIVE_ENV_KEY_PATTERN =
  /(?:API_KEY|AUTH|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|COOKIE|SESSION_KEY|AWS_|GCP_|GOOGLE_|AZURE_|OPENAI_|ANTHROPIC_|GEMINI_|DEEPSEEK_|MINIMAX_|GH_TOKEN|GITHUB_|GITLAB_|NPM_TOKEN|HF_TOKEN|SLACK_|DISCORD_|TELEGRAM_|STRIPE_|DATABASE_URL|SSH_AUTH_SOCK|CLAUDE_CONFIG_DIR|CODEX_HOME)/i;

/**
 * Strips host credentials from an environment map before passing it to an
 * isolated browser container/process. Uses a strict safe-key allowlist plus
 * explicit sensitive-pattern rejection.
 */
export function stripHostCredentials(
  hostEnv: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(hostEnv)) {
    if (value === undefined) continue;
    if (SENSITIVE_ENV_KEY_PATTERN.test(key)) continue;
    if (!SAFE_BROWSER_ENV_KEYS.has(key)) continue;
    sanitized[key] = value;
  }
  return sanitized;
}

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease?: string;
}

const SEMVER_PATTERN =
  /^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parseSemver(version: string): ParsedSemver | null {
  const match = SEMVER_PATTERN.exec(version.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    ...(match[4] !== undefined ? { prerelease: match[4] } : {}),
  };
}

export function assertPlaywrightVersion(
  actualVersion: string,
  minVersion: string = DEFAULT_MIN_PLAYWRIGHT_VERSION,
): void {
  const actual = parseSemver(actualVersion);
  const minimum = parseSemver(minVersion);
  if (!actual || !minimum) {
    throw new TobiAdapterError(
      'SANDBOX_POLICY_DENIED',
      `Invalid Playwright version string: actual="${actualVersion}", min="${minVersion}"`,
      { rpcCode: SANDBOX_RPC_ERROR_CODES.POLICY_DENIED },
    );
  }
  const actualTuple: [number, number, number] = [actual.major, actual.minor, actual.patch];
  const minTuple: [number, number, number] = [minimum.major, minimum.minor, minimum.patch];
  for (let i = 0; i < 3; i += 1) {
    if (actualTuple[i] > minTuple[i]) return;
    if (actualTuple[i] < minTuple[i]) {
      throw new TobiAdapterError(
        'SANDBOX_POLICY_DENIED',
        `Playwright version ${actualVersion} is below minimum ${minVersion} (CVE-2025-9611 mitigation)`,
        {
          rpcCode: SANDBOX_RPC_ERROR_CODES.POLICY_DENIED,
          details: { actualVersion, minVersion },
        },
      );
    }
  }
  // Equal major.minor.patch: prerelease versions (e.g. 0.0.40-alpha.1) sort BELOW release floor (0.0.40).
  if (actual.prerelease !== undefined && minimum.prerelease === undefined) {
    throw new TobiAdapterError(
      'SANDBOX_POLICY_DENIED',
      `Playwright prerelease version ${actualVersion} is below release floor ${minVersion} (CVE-2025-9611 mitigation)`,
      {
        rpcCode: SANDBOX_RPC_ERROR_CODES.POLICY_DENIED,
        details: { actualVersion, minVersion },
      },
    );
  }
}

export function normalizeOrigin(rawOrigin: string): string {
  const trimmed = rawOrigin.trim();
  if (!trimmed || trimmed === 'null') {
    throw new TobiAdapterError('SANDBOX_POLICY_DENIED', `Invalid Origin header: "${rawOrigin}"`, {
      rpcCode: SANDBOX_RPC_ERROR_CODES.POLICY_DENIED,
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new TobiAdapterError('SANDBOX_POLICY_DENIED', `Malformed Origin header: "${rawOrigin}"`, {
      rpcCode: SANDBOX_RPC_ERROR_CODES.POLICY_DENIED,
    });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TobiAdapterError(
      'SANDBOX_POLICY_DENIED',
      `Disallowed Origin scheme: ${parsed.protocol}`,
      { rpcCode: SANDBOX_RPC_ERROR_CODES.POLICY_DENIED },
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new TobiAdapterError(
      'SANDBOX_POLICY_DENIED',
      'Origin header must not contain credentials',
      { rpcCode: SANDBOX_RPC_ERROR_CODES.POLICY_DENIED },
    );
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  const port = parsed.port ? `:${parsed.port}` : '';
  return `${parsed.protocol}//${host}${port}`;
}

/**
 * Enforces strict `Origin` header check (CVE-2025-9611 mitigation).
 */
export function assertOriginAllowed(
  requestOrigin: string | undefined,
  expectedOrigin: string,
): void {
  if (!requestOrigin) {
    throw new TobiAdapterError(
      'SANDBOX_POLICY_DENIED',
      'Missing Origin header on browser sandbox request (CVE-2025-9611 mitigation)',
      { rpcCode: SANDBOX_RPC_ERROR_CODES.POLICY_DENIED },
    );
  }
  const actual = normalizeOrigin(requestOrigin);
  const expected = normalizeOrigin(expectedOrigin);
  if (actual !== expected) {
    throw new TobiAdapterError(
      'SANDBOX_POLICY_DENIED',
      `Origin mismatch: received "${actual}", expected "${expected}" (CVE-2025-9611 mitigation)`,
      {
        rpcCode: SANDBOX_RPC_ERROR_CODES.POLICY_DENIED,
        details: { actualOrigin: actual, expectedOrigin: expected },
      },
    );
  }
}

function parseIpv4Part(part: string): number | null {
  if (part.length === 0) return null;
  if (/^0[xX][0-9a-fA-F]+$/.test(part)) {
    return parseInt(part, 16);
  }
  if (/^0[0-7]+$/.test(part)) {
    return parseInt(part, 8);
  }
  if (/^(0|[1-9][0-9]*)$/.test(part)) {
    return parseInt(part, 10);
  }
  return null;
}

/**
 * Parses standard AND non-standard IPv4 encodings (`inet_aton` rules):
 * - dotted quad (`127.0.0.1`)
 * - octal (`0177.0.0.1`, `0177.0000.0000.0001`)
 * - hex (`0x7f000001`, `0x7f.0.0.1`)
 * - decimal integer (`2130706433`)
 * - 2-part and 3-part shorthand (`127.1`, `127.0.1`)
 */
export function parseIpv4Literal(host: string): number | null {
  const parts = host.split('.');
  if (parts.length < 1 || parts.length > 4) return null;

  const nums: number[] = [];
  for (const part of parts) {
    const val = parseIpv4Part(part);
    if (val === null || val < 0) return null;
    nums.push(val);
  }

  let result: number;
  if (nums.length === 1) {
    if (nums[0] > 0xffffffff) return null;
    result = nums[0];
  } else if (nums.length === 2) {
    if (nums[0] > 0xff || nums[1] > 0xffffff) return null;
    result = (nums[0] << 24) | nums[1];
  } else if (nums.length === 3) {
    if (nums[0] > 0xff || nums[1] > 0xff || nums[2] > 0xffff) return null;
    result = (nums[0] << 24) | (nums[1] << 16) | nums[2];
  } else {
    if (nums.some((n) => n > 0xff)) return null;
    result = (nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3];
  }
  return result >>> 0;
}

function isIpv4LoopbackOrUnspecified(ipv4: number): boolean {
  const firstOctet = (ipv4 >>> 24) & 0xff;
  // 127.0.0.0/8 (loopback) and 0.0.0.0/8 (unspecified / "this host")
  return firstOctet === 127 || firstOctet === 0;
}

function isIpv4MetadataOrLinkLocal(ipv4: number): boolean {
  const first = (ipv4 >>> 24) & 0xff;
  const second = (ipv4 >>> 16) & 0xff;
  // 169.254.0.0/16 (link-local, AWS/GCP/Azure IMDS 169.254.169.254, ECS 169.254.170.2)
  if (first === 169 && second === 254) return true;
  // Oracle/OCI IMDS 192.0.0.192/32
  if (ipv4 === ((192 << 24) | (0 << 16) | (0 << 8) | 192) >>> 0) return true;
  // Alibaba Cloud metadata endpoint 100.100.100.200
  if (ipv4 === ((100 << 24) | (100 << 16) | (100 << 8) | 200) >>> 0) return true;
  return false;
}

function isIpv4PrivateOrCgnat(ipv4: number): boolean {
  const first = (ipv4 >>> 24) & 0xff;
  const second = (ipv4 >>> 16) & 0xff;
  // RFC1918: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
  if (first === 10) return true;
  if (first === 172 && second >= 16 && second <= 31) return true;
  if (first === 192 && second === 168) return true;
  // CGNAT RFC6598: 100.64.0.0/10
  if (first === 100 && second >= 64 && second <= 127) return true;
  return false;
}

/**
 * Parses an IPv6 literal (with or without brackets) into eight 16-bit hextets.
 */
export function parseIpv6Literal(rawHost: string): number[] | null {
  let host = rawHost.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  // Strip zone ID if present (e.g., fe80::1%eth0).
  const zoneIdx = host.indexOf('%');
  if (zoneIdx !== -1) {
    host = host.slice(0, zoneIdx);
  }
  if (!host.includes(':')) return null;

  // Handle embedded IPv4 tail (e.g., ::ffff:127.0.0.1).
  const lastColon = host.lastIndexOf(':');
  const tail = host.slice(lastColon + 1);
  let tailHextets: number[] = [];
  if (tail.includes('.')) {
    const ipv4 = parseIpv4Literal(tail);
    if (ipv4 === null) return null;
    tailHextets = [(ipv4 >>> 16) & 0xffff, ipv4 & 0xffff];
    host = host.slice(0, lastColon);
    if (host.endsWith(':')) {
      host = host + ':';
    }
  }

  const dblSplit = host.split('::');
  if (dblSplit.length > 2) return null;

  const parsePartList = (s: string): number[] | null => {
    if (s === '') return [];
    const tokens = s.split(':');
    const out: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(parseInt(tok, 16));
    }
    return out;
  };

  if (dblSplit.length === 2) {
    const left = parsePartList(dblSplit[0]);
    const right = parsePartList(dblSplit[1]);
    if (!left || !right) return null;
    const missing = 8 - left.length - right.length - tailHextets.length;
    if (missing < 0) return null;
    return [...left, ...new Array<number>(missing).fill(0), ...right, ...tailHextets];
  }

  const all = parsePartList(host);
  if (!all) return null;
  const full = [...all, ...tailHextets];
  return full.length === 8 ? full : null;
}

const METADATA_HOSTNAMES = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.internal',
  'metadata.tencentyun.com',
  'metadata.packet.net',
  'metadata.digitalocean.com',
]);

const WILDCARD_DNS_SUFFIXES = ['.nip.io', '.sslip.io', '.xip.io', '.lvh.me'] as const;

function classifyWildcardDnsHostname(
  hostNoDots: string,
): { loopback: boolean; metadata: boolean; privateNetwork: boolean } | null {
  if (hostNoDots === 'lvh.me' || hostNoDots.endsWith('.lvh.me')) {
    return { loopback: true, metadata: false, privateNetwork: false };
  }
  for (const suffix of WILDCARD_DNS_SUFFIXES) {
    if (!hostNoDots.endsWith(suffix)) continue;
    const prefix = hostNoDots.slice(0, -suffix.length);
    if (!prefix) continue;
    const labels = prefix.split('.');
    // Check dot-separated trailing 4 labels (e.g. `169.254.169.254.nip.io`) and single dashed/hex labels (e.g. `127-0-0-1.sslip.io`, `7f000001.nip.io`).
    const candidates: string[] = [];
    if (labels.length >= 4) {
      candidates.push(labels.slice(-4).join('.'));
    }
    const lastLabel = labels[labels.length - 1];
    if (lastLabel) {
      candidates.push(lastLabel);
      if (/^[0-9]+-[0-9]+-[0-9]+-[0-9]+$/.test(lastLabel)) {
        candidates.push(lastLabel.replace(/-/g, '.'));
      }
      if (/^[0-9a-f]{8}$/i.test(lastLabel)) {
        candidates.push(`0x${lastLabel}`);
      }
    }
    for (const candidate of candidates) {
      const v4 = parseIpv4Literal(candidate);
      if (v4 !== null) {
        return {
          loopback: isIpv4LoopbackOrUnspecified(v4),
          metadata: isIpv4MetadataOrLinkLocal(v4),
          privateNetwork: isIpv4PrivateOrCgnat(v4),
        };
      }
    }
  }
  return null;
}

function isMetadataHostname(hostNoDots: string): boolean {
  if (METADATA_HOSTNAMES.has(hostNoDots)) return true;
  for (const blocked of METADATA_HOSTNAMES) {
    if (blocked !== 'metadata' && hostNoDots.endsWith(`.${blocked}`)) return true;
  }
  return false;
}

function classifyIpv6(hextets: readonly number[]): {
  loopback: boolean;
  metadata: boolean;
  privateNetwork: boolean;
} {
  const allZeroPrefix6 =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0;

  // ::/128 (unspecified) or ::1/128 (loopback)
  if (allZeroPrefix6 && hextets[6] === 0 && (hextets[7] === 0 || hextets[7] === 1)) {
    return { loopback: true, metadata: false, privateNetwork: false };
  }

  const embeddedIpv4 = (((hextets[6] << 16) | hextets[7]) >>> 0);
  const classifyEmbedded = (v4: number) => ({
    loopback: isIpv4LoopbackOrUnspecified(v4),
    metadata: isIpv4MetadataOrLinkLocal(v4),
    privateNetwork: isIpv4PrivateOrCgnat(v4),
  });

  // ::/96 (deprecated IPv4-compatible IPv6, e.g. ::127.0.0.1, ::169.254.169.254)
  if (allZeroPrefix6) {
    return classifyEmbedded(embeddedIpv4);
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6, e.g. ::ffff:127.0.0.1)
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff
  ) {
    return classifyEmbedded(embeddedIpv4);
  }

  // ::ffff:0:0:0/96 (IPv4-translated IPv6: ::ffff:0:127.0.0.1 or ::ffff:0:0:127.0.0.1)
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    ((hextets[3] === 0 && hextets[4] === 0xffff && hextets[5] === 0) ||
      (hextets[3] === 0xffff && hextets[4] === 0 && hextets[5] === 0))
  ) {
    return classifyEmbedded(embeddedIpv4);
  }

  // 64:ff9b::/96 (NAT64 well-known prefix, e.g. 64:ff9b::127.0.0.1, 64:ff9b::169.254.169.254)
  if (
    hextets[0] === 0x0064 &&
    hextets[1] === 0xff9b &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0
  ) {
    return classifyEmbedded(embeddedIpv4);
  }

  // 64:ff9b:1::/48 (RFC 8215 local-use NAT64)
  if (hextets[0] === 0x0064 && hextets[1] === 0xff9b && hextets[2] === 0x0001) {
    const emb = classifyEmbedded(embeddedIpv4);
    return { loopback: emb.loopback, metadata: emb.metadata, privateNetwork: true };
  }

  // 2002::/16 (6to4 embedding IPv4 in hextets [1, 2])
  if (hextets[0] === 0x2002) {
    const sixToFourV4 = (((hextets[1] << 16) | hextets[2]) >>> 0);
    return classifyEmbedded(sixToFourV4);
  }

  // fe80::/10 (IPv6 link-local)
  if ((hextets[0] & 0xffc0) === 0xfe80) {
    return { loopback: false, metadata: true, privateNetwork: false };
  }

  // fd00:ec2::254 (AWS IPv6 Instance Metadata Service)
  if (
    hextets[0] === 0xfd00 &&
    hextets[1] === 0x0ec2 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0 &&
    hextets[6] === 0 &&
    hextets[7] === 0x0254
  ) {
    return { loopback: false, metadata: true, privateNetwork: true };
  }

  // fc00::/7 (IPv6 Unique Local Address, e.g. fd00::1)
  if ((hextets[0] & 0xfe00) === 0xfc00) {
    return { loopback: false, metadata: false, privateNetwork: true };
  }

  return { loopback: false, metadata: false, privateNetwork: false };
}

function getEffectivePort(parsed: URL): number {
  if (parsed.port) return Number(parsed.port);
  return parsed.protocol === 'https:' ? 443 : 80;
}

function buildCanonicalOrigin(parsed: URL): string {
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  const port = getEffectivePort(parsed);
  return `${parsed.protocol}//${host}:${port}`;
}

export interface HostClassification {
  readonly url: string;
  readonly hostname: string;
  readonly port: number;
  readonly canonicalOrigin: string;
  readonly isLoopback: boolean;
  readonly isMetadata: boolean;
  readonly isPrivateNetwork: boolean;
}

function extractRawAuthorityHost(rawUrl: string): string | null {
  const match = /^https?:\/\/([^/?#]+)/i.exec(rawUrl.trim());
  if (!match) return null;
  let authority = match[1];
  const atIdx = authority.lastIndexOf('@');
  if (atIdx !== -1) {
    authority = authority.slice(atIdx + 1);
  }
  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']');
    return closeIdx === -1 ? null : authority.slice(0, closeIdx + 1);
  }
  const colonIdx = authority.lastIndexOf(':');
  return colonIdx === -1 ? authority : authority.slice(0, colonIdx);
}

export function classifyTargetUrl(rawUrl: string): HostClassification {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new TobiAdapterError('SANDBOX_POLICY_DENIED', `Invalid browser URL: ${rawUrl}`, {
      rpcCode: SANDBOX_RPC_ERROR_CODES.POLICY_DENIED,
    });
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TobiAdapterError(
      'SANDBOX_POLICY_DENIED',
      `Blocked disallowed URL scheme "${parsed.protocol}" in ${rawUrl}`,
      { rpcCode: SANDBOX_RPC_ERROR_CODES.POLICY_DENIED },
    );
  }

  // Block URL credential tricks like `http://allowed.example@127.0.0.1/`.
  if (parsed.username !== '' || parsed.password !== '' || rawUrl.includes('@') && /^https?:\/\/[^/?#]*@/.test(rawUrl.trim())) {
    throw new TobiAdapterError(
      'SANDBOX_POLICY_DENIED',
      `URL credentials (@ trick) are forbidden in browser sandbox: ${rawUrl}`,
      { rpcCode: SANDBOX_RPC_ERROR_CODES.POLICY_DENIED },
    );
  }

  const rawAuthorityHost = extractRawAuthorityHost(rawUrl) ?? parsed.hostname;
  const rawHostNoDots = rawAuthorityHost.toLowerCase().replace(/\.+$/, '');
  const normalizedHost = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  const port = getEffectivePort(parsed);
  const canonicalOrigin = buildCanonicalOrigin(parsed);

  let isLoopback = false;
  let isMetadata = false;
  let isPrivateNetwork = false;

  if (
    rawHostNoDots === 'localhost' ||
    rawHostNoDots.endsWith('.localhost') ||
    normalizedHost === 'localhost' ||
    normalizedHost.endsWith('.localhost')
  ) {
    isLoopback = true;
  } else if (isMetadataHostname(rawHostNoDots) || isMetadataHostname(normalizedHost)) {
    isMetadata = true;
  } else {
    const wildcardCls =
      classifyWildcardDnsHostname(rawHostNoDots) ?? classifyWildcardDnsHostname(normalizedHost);
    if (wildcardCls) {
      isLoopback = wildcardCls.loopback;
      isMetadata = wildcardCls.metadata;
      isPrivateNetwork = wildcardCls.privateNetwork;
    } else {
      // Check IPv6 first (against both raw authority and WHATWG-normalized host).
      const v6 = parseIpv6Literal(rawHostNoDots) ?? parseIpv6Literal(normalizedHost);
      if (v6) {
        const cls = classifyIpv6(v6);
        isLoopback = cls.loopback;
        isMetadata = cls.metadata;
        isPrivateNetwork = cls.privateNetwork;
      } else {
        // Check IPv4 including octal/hex/decimal/shorthand encodings on raw authority.
        const v4 = parseIpv4Literal(rawHostNoDots) ?? parseIpv4Literal(normalizedHost);
        if (v4 !== null) {
          isLoopback = isIpv4LoopbackOrUnspecified(v4);
          isMetadata = isIpv4MetadataOrLinkLocal(v4);
          isPrivateNetwork = isIpv4PrivateOrCgnat(v4);
        }
      }
    }
  }

  return {
    url: rawUrl,
    hostname: normalizedHost,
    port,
    canonicalOrigin,
    isLoopback,
    isMetadata,
    isPrivateNetwork,
  };
}

function isOriginAllowlisted(
  canonicalOrigin: string,
  allowedOrigins: readonly string[],
): boolean {
  for (const entry of allowedOrigins) {
    try {
      const parsed = new URL(entry);
      if (parsed.username !== '' || parsed.password !== '') continue;
      if (buildCanonicalOrigin(parsed) === canonicalOrigin) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

export function assertResolvedIpsAllowed(
  ips: readonly string[],
  policy: BrowserSandboxPolicy,
  options: { readonly blockPrivateNetworks?: boolean; readonly canonicalOrigin?: string } = {},
): void {
  const blockPrivate = options.blockPrivateNetworks ?? true;
  const originAllowlisted =
    options.canonicalOrigin !== undefined &&
    isOriginAllowlisted(options.canonicalOrigin, policy.allowedOrigins);

  for (const rawIp of ips) {
    const ip = rawIp.trim().toLowerCase();
    const v6 = parseIpv6Literal(ip);
    let isLoopback = false;
    let isMetadata = false;
    let isPrivateNetwork = false;
    if (v6) {
      const cls = classifyIpv6(v6);
      isLoopback = cls.loopback;
      isMetadata = cls.metadata;
      isPrivateNetwork = cls.privateNetwork;
    } else {
      const v4 = parseIpv4Literal(ip);
      if (v4 !== null) {
        isLoopback = isIpv4LoopbackOrUnspecified(v4);
        isMetadata = isIpv4MetadataOrLinkLocal(v4);
        isPrivateNetwork = isIpv4PrivateOrCgnat(v4);
      }
    }

    if (isMetadata && policy.blockMetadataEndpoints) {
      throw new TobiAdapterError(
        'SANDBOX_POLICY_DENIED',
        `Blocked DNS resolution to metadata/link-local IP: ${rawIp}`,
        { rpcCode: SANDBOX_RPC_ERROR_CODES.POLICY_DENIED, details: { ip: rawIp } },
      );
    }
    if (isLoopback && policy.blockLoopback && !originAllowlisted) {
      throw new TobiAdapterError(
        'SANDBOX_POLICY_DENIED',
        `Blocked DNS resolution to loopback IP: ${rawIp}`,
        { rpcCode: SANDBOX_RPC_ERROR_CODES.POLICY_DENIED, details: { ip: rawIp } },
      );
    }
    if (isPrivateNetwork && blockPrivate && !originAllowlisted) {
      throw new TobiAdapterError(
        'SANDBOX_POLICY_DENIED',
        `Blocked DNS resolution to private/ULA/CGNAT IP: ${rawIp}`,
        { rpcCode: SANDBOX_RPC_ERROR_CODES.POLICY_DENIED, details: { ip: rawIp } },
      );
    }
  }
}

export function assertBrowserUrlAllowed(
  rawUrl: string,
  policy: BrowserSandboxPolicy,
  options: { readonly blockPrivateNetworks?: boolean } = {},
): HostClassification {
  const blockPrivateNetworks = options.blockPrivateNetworks ?? true;
  const cls = classifyTargetUrl(rawUrl);
  const explicitOriginAllowed = isOriginAllowlisted(cls.canonicalOrigin, policy.allowedOrigins);

  // Metadata endpoints can NEVER be bypassed by allowedOrigins or allowlistedLoopbackPorts.
  if (cls.isMetadata && policy.blockMetadataEndpoints) {
    throw new TobiAdapterError(
      'SANDBOX_POLICY_DENIED',
      `Blocked link-local / cloud metadata endpoint: ${rawUrl}`,
      {
        rpcCode: SANDBOX_RPC_ERROR_CODES.POLICY_DENIED,
        details: { url: rawUrl, canonicalOrigin: cls.canonicalOrigin },
      },
    );
  }

  if (cls.isPrivateNetwork && blockPrivateNetworks && !explicitOriginAllowed) {
    throw new TobiAdapterError(
      'SANDBOX_POLICY_DENIED',
      `Blocked private/ULA/CGNAT network navigation: ${rawUrl}`,
      {
        rpcCode: SANDBOX_RPC_ERROR_CODES.POLICY_DENIED,
        details: { url: rawUrl, canonicalOrigin: cls.canonicalOrigin },
      },
    );
  }

  if (cls.isLoopback && policy.blockLoopback) {
    const portAllowed = policy.allowlistedLoopbackPorts.includes(cls.port);
    if (!explicitOriginAllowed && !portAllowed) {
      throw new TobiAdapterError(
        'SANDBOX_POLICY_DENIED',
        `Blocked host loopback navigation: ${rawUrl}`,
        {
          rpcCode: SANDBOX_RPC_ERROR_CODES.POLICY_DENIED,
          details: { url: rawUrl, canonicalOrigin: cls.canonicalOrigin, port: cls.port },
        },
      );
    }
  }

  return cls;
}

export interface BrowserRunScriptRequest {
  readonly script: string;
  readonly urls?: readonly string[];
  readonly requestOrigin?: string;
  readonly expectedOrigin?: string;
  readonly playwrightVersion?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
}

export interface BrowserComputerAction {
  readonly type: 'navigate' | 'click' | 'type' | 'screenshot' | 'scroll' | 'wait';
  readonly url?: string;
  readonly selector?: string;
  readonly text?: string;
  readonly x?: number;
  readonly y?: number;
}

export interface BrowserExecutionEnvelope<T = unknown> {
  readonly allowed: true;
  readonly env: Readonly<Record<string, string>>;
  readonly validatedUrls: readonly string[];
  readonly timeoutMs: number;
  readonly result?: T;
}

export interface BrowserSandboxControllerOptions extends Partial<BrowserSandboxPolicy> {
  /** Block RFC1918, CGNAT, IPv6 ULA (`fc00::/7`), and local NAT64 (`64:ff9b:1::/48`). Defaults to `true`. */
  readonly blockPrivateNetworks?: boolean;
  /** Optional async DNS resolver hook to block DNS rebinding / wildcard DNS resolving to internal IPs. */
  readonly resolveHostIps?: (hostname: string) => Promise<readonly string[]>;
  /** Optional redirect re-validation hook invoked on redirect hops. */
  readonly onRedirectValidate?: (nextUrl: string, cls: HostClassification) => void;
}

/**
 * Isolated Playwright `run_script` & `computer_batch` sandbox controller.
 * Enforces credential stripping, strict `Origin` checking (CVE-2025-9611),
 * Playwright version floor, and SSRF defense against loopback, private networks,
 * cloud metadata, wildcard DNS, redirects, and DNS-resolved IPs.
 */
export class BrowserSandboxController {
  readonly policy: BrowserSandboxPolicy;
  readonly blockPrivateNetworks: boolean;
  private readonly resolveHostIps?: (hostname: string) => Promise<readonly string[]>;
  private readonly onRedirectValidate?: (nextUrl: string, cls: HostClassification) => void;

  constructor(options: BrowserSandboxControllerOptions = {}) {
    const { blockPrivateNetworks, resolveHostIps, onRedirectValidate, ...policy } = options;
    this.blockPrivateNetworks = blockPrivateNetworks ?? true;
    this.resolveHostIps = resolveHostIps;
    this.onRedirectValidate = onRedirectValidate;
    this.policy = {
      ...DEFAULT_BROWSER_SANDBOX_POLICY,
      ...policy,
      allowedOrigins: [...(policy.allowedOrigins ?? DEFAULT_BROWSER_SANDBOX_POLICY.allowedOrigins)],
      allowlistedLoopbackPorts: [
        ...(policy.allowlistedLoopbackPorts ??
          DEFAULT_BROWSER_SANDBOX_POLICY.allowlistedLoopbackPorts),
      ],
    };
  }

  buildIsolatedEnv(
    hostEnv: Readonly<Record<string, string | undefined>> = process.env,
  ): Record<string, string> {
    if (!this.policy.stripHostCredentials) {
      const copy: Record<string, string> = {};
      for (const [k, v] of Object.entries(hostEnv)) {
        if (v !== undefined) copy[k] = v;
      }
      return copy;
    }
    return stripHostCredentials(hostEnv);
  }

  private enforceOriginIfConfigured(requestOrigin?: string, expectedOrigin?: string): void {
    if (!this.policy.enforceOriginCheck) return;
    if (expectedOrigin !== undefined) {
      assertOriginAllowed(requestOrigin, expectedOrigin);
    } else if (requestOrigin !== undefined) {
      throw new TobiAdapterError(
        'SANDBOX_POLICY_DENIED',
        'Origin check failed closed: requestOrigin supplied without expectedOrigin (CVE-2025-9611 mitigation)',
        { rpcCode: SANDBOX_RPC_ERROR_CODES.POLICY_DENIED },
      );
    }
  }

  validateNavigation(url: string, requestOrigin?: string, expectedOrigin?: string): HostClassification {
    if (!this.policy.enabled) {
      throw new TobiAdapterError('SANDBOX_POLICY_DENIED', 'Browser sandbox is disabled', {
        rpcCode: SANDBOX_RPC_ERROR_CODES.POLICY_DENIED,
      });
    }
    this.enforceOriginIfConfigured(requestOrigin, expectedOrigin);
    return assertBrowserUrlAllowed(url, this.policy, {
      blockPrivateNetworks: this.blockPrivateNetworks,
    });
  }

  validateRedirect(nextUrl: string): HostClassification {
    const cls = this.validateNavigation(nextUrl);
    this.onRedirectValidate?.(nextUrl, cls);
    return cls;
  }

  async validateNavigationWithDns(
    url: string,
    requestOrigin?: string,
    expectedOrigin?: string,
  ): Promise<HostClassification> {
    const cls = this.validateNavigation(url, requestOrigin, expectedOrigin);
    if (this.resolveHostIps) {
      const ips = await this.resolveHostIps(cls.hostname);
      assertResolvedIpsAllowed(ips, this.policy, {
        blockPrivateNetworks: this.blockPrivateNetworks,
        canonicalOrigin: cls.canonicalOrigin,
      });
    }
    return cls;
  }

  async runScript<T = unknown>(
    request: BrowserRunScriptRequest,
    executor?: (envelope: BrowserExecutionEnvelope<never>) => Promise<T>,
  ): Promise<BrowserExecutionEnvelope<T>> {
    if (!this.policy.enabled) {
      throw new TobiAdapterError('SANDBOX_POLICY_DENIED', 'Browser sandbox is disabled', {
        rpcCode: SANDBOX_RPC_ERROR_CODES.POLICY_DENIED,
      });
    }
    if (request.playwrightVersion !== undefined) {
      assertPlaywrightVersion(request.playwrightVersion, this.policy.minPlaywrightVersion);
    }
    this.enforceOriginIfConfigured(request.requestOrigin, request.expectedOrigin);

    const validatedUrls: string[] = [];
    for (const url of request.urls ?? []) {
      await this.validateNavigationWithDns(url);
      validatedUrls.push(url);
    }

    const env = this.buildIsolatedEnv(request.env ?? process.env);
    const timeoutMs = Math.min(
      request.timeoutMs ?? this.policy.maxNavigationTimeoutMs,
      this.policy.maxNavigationTimeoutMs,
    );

    const baseEnvelope: BrowserExecutionEnvelope<never> = {
      allowed: true,
      env,
      validatedUrls,
      timeoutMs,
    };

    if (!executor) {
      return baseEnvelope;
    }
    const result = await executor(baseEnvelope);
    return { ...baseEnvelope, result };
  }

  async runComputerBatch<T = unknown>(
    actions: readonly BrowserComputerAction[],
    options: {
      readonly requestOrigin?: string;
      readonly expectedOrigin?: string;
      readonly playwrightVersion?: string;
      readonly env?: Readonly<Record<string, string | undefined>>;
    } = {},
    executor?: (
      actions: readonly BrowserComputerAction[],
      env: Readonly<Record<string, string>>,
    ) => Promise<T>,
  ): Promise<BrowserExecutionEnvelope<T>> {
    if (!this.policy.enabled) {
      throw new TobiAdapterError('SANDBOX_POLICY_DENIED', 'Browser sandbox is disabled', {
        rpcCode: SANDBOX_RPC_ERROR_CODES.POLICY_DENIED,
      });
    }
    if (options.playwrightVersion !== undefined) {
      assertPlaywrightVersion(options.playwrightVersion, this.policy.minPlaywrightVersion);
    }
    this.enforceOriginIfConfigured(options.requestOrigin, options.expectedOrigin);

    const validatedUrls: string[] = [];
    for (const action of actions) {
      if (action.type === 'navigate' && action.url !== undefined) {
        await this.validateNavigationWithDns(action.url);
        validatedUrls.push(action.url);
      }
    }

    const env = this.buildIsolatedEnv(options.env ?? process.env);
    const baseEnvelope: BrowserExecutionEnvelope<never> = {
      allowed: true,
      env,
      validatedUrls,
      timeoutMs: this.policy.maxNavigationTimeoutMs,
    };
    if (!executor) {
      return baseEnvelope;
    }
    const result = await executor(actions, env);
    return { ...baseEnvelope, result };
  }
}
