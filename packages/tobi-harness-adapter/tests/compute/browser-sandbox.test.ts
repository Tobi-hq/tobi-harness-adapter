import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertBrowserUrlAllowed,
  assertOriginAllowed,
  assertPlaywrightVersion,
  BrowserSandboxController,
  DEFAULT_BROWSER_SANDBOX_POLICY,
  stripHostCredentials,
} from '../../src/compute/browser-sandbox.js';
import { isTobiAdapterError } from '../../src/types/errors.js';

describe('BrowserSandboxController security & SSRF guardrails', () => {
  it('strips host credentials while preserving safe runtime environment variables', () => {
    const sanitized = stripHostCredentials({
      PATH: '/usr/bin:/bin',
      LANG: 'en_US.UTF-8',
      PLAYWRIGHT_BROWSERS_PATH: '/opt/pw',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      OPENAI_API_KEY: 'sk-openai-secret',
      GEMINI_API_KEY: 'gm-secret',
      DEEPSEEK_API_KEY: 'ds-secret',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      AWS_SESSION_TOKEN: 'aws-tok',
      GITHUB_TOKEN: 'ghp_secret',
      CLAUDE_CONFIG_DIR: '/Users/me/.claude',
      CODEX_HOME: '/Users/me/.codex',
      SSH_AUTH_SOCK: '/tmp/ssh.sock',
      DATABASE_URL: 'postgres://user:pass@db/prod',
      RANDOM_CUSTOM_VAR: 'should-be-dropped',
    });

    assert.deepEqual(sanitized, {
      PATH: '/usr/bin:/bin',
      LANG: 'en_US.UTF-8',
      PLAYWRIGHT_BROWSERS_PATH: '/opt/pw',
    });
  });

  it('enforces Playwright >= 0.0.40 and strict Origin check (CVE-2025-9611)', () => {
    assertPlaywrightVersion('0.0.40');
    assertPlaywrightVersion('0.0.42');
    assertPlaywrightVersion('1.49.0');

    assert.throws(
      () => assertPlaywrightVersion('0.0.39'),
      (err) => isTobiAdapterError(err, 'SANDBOX_POLICY_DENIED'),
    );
    // R1-S4: prerelease below release floor and >3-segment versions MUST be rejected.
    assert.throws(
      () => assertPlaywrightVersion('0.0.40-alpha.1'),
      (err) => isTobiAdapterError(err, 'SANDBOX_POLICY_DENIED'),
    );
    assert.throws(
      () => assertPlaywrightVersion('0.0.40.1'),
      (err) => isTobiAdapterError(err, 'SANDBOX_POLICY_DENIED'),
    );

    assertOriginAllowed('https://app.example.com', 'https://app.example.com');
    assertOriginAllowed('https://APP.EXAMPLE.COM.', 'https://app.example.com');

    for (const badOrigin of [
      undefined,
      '',
      'null',
      'https://evil.example.com',
      'http://app.example.com',
      'https://app.example.com:8443',
      'https://user@app.example.com',
    ]) {
      assert.throws(
        () => assertOriginAllowed(badOrigin, 'https://app.example.com'),
        (err) => isTobiAdapterError(err, 'SANDBOX_POLICY_DENIED'),
        `Expected Origin rejection for: ${String(badOrigin)}`,
      );
    }
  });

  it('blocks ALL host loopback, alternative IPv4/IPv6 encodings, metadata endpoints, and URL-credential tricks', () => {
    const blockedUrls = [
      // Standard loopback & localhost variants
      'http://127.0.0.1/',
      'http://127.0.0.1:8080/api',
      'http://127.42.9.7/',
      'http://localhost:3000/',
      'http://localhost./',
      'http://sub.localhost/',
      'http://[::1]:3000/',
      'http://[0:0:0:0:0:0:0:1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:7f00:1]/',
      'http://0.0.0.0:8000/',
      'http://[::]/',
      // Alternative IPv4 encodings (decimal, hex, octal, shorthand)
      'http://2130706433/',
      'http://0x7f000001/',
      'http://0177.0.0.1/',
      'http://0177.0000.0000.0001/',
      'http://0x7f.0.0.1/',
      'http://127.1/',
      'http://127.0.1/',
      'http://0/',
      'http://0x0/',
      // Link-local & cloud metadata endpoints
      'http://169.254.169.254/latest/meta-data/',
      'http://169.254.170.2/v2/credentials',
      'http://169.254.1.2/',
      'http://2852039166/', // decimal 169.254.169.254
      'http://0xa9fea9fe/', // hex 169.254.169.254
      'http://[fd00:ec2::254]/latest/meta-data/',
      'http://[::ffff:169.254.169.254]/',
      'http://[fe80::1]/',
      'http://100.100.100.200/latest/meta-data/',
      // R1-S2: IPv4-compatible (::/96), IPv4-translated (::ffff:0:0:0/96), NAT64 (64:ff9b::/96), cloud metadata hostnames
      'http://[::127.0.0.1]/',
      'http://[::169.254.169.254]/',
      'http://[64:ff9b::127.0.0.1]/',
      'http://[64:ff9b::169.254.169.254]/',
      'http://[::ffff:0:127.0.0.1]/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://metadata.goog/computeMetadata/v1/',
      'http://metadata.azure.internal/metadata/instance',
      'http://metadata.tencentyun.com/latest/meta-data/',
      // R2-S4: OCI IMDS, short metadata alias, RFC1918/CGNAT, IPv6 ULA, 6to4, local NAT64, IPv4-translated, wildcard DNS
      'http://192.0.0.192/',
      'http://metadata/',
      'http://10.0.0.1/',
      'http://172.16.0.1/',
      'http://192.168.1.1/',
      'http://100.64.0.1/',
      'http://[fd00::1]/',
      'http://[2002:7f00:0001::]/',
      'http://[2002:a9fe:a9fe::]/',
      'http://[64:ff9b:1::169.254.169.254]/',
      'http://[::ffff:0:0:127.0.0.1]/',
      'http://[::ffff:0:0:7f00:1]/',
      'http://169.254.169.254.nip.io/',
      'http://127-0-0-1.sslip.io/',
      'http://7f000001.nip.io/',
      'http://app.lvh.me/',
      // URL credential tricks
      'http://allowed.example.com@127.0.0.1/',
      'https://allowed.example.com:443@169.254.169.254/',
      'http://user:pass@example.com/',
      // Disallowed schemes
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<h1>hi</h1>',
    ];

    for (const url of blockedUrls) {
      assert.throws(
        () => assertBrowserUrlAllowed(url, DEFAULT_BROWSER_SANDBOX_POLICY),
        (err) => isTobiAdapterError(err, 'SANDBOX_POLICY_DENIED'),
        `Expected SSRF block for URL: ${url}`,
      );
    }

    // Normal public HTTPS URL passes.
    const ok = assertBrowserUrlAllowed('https://example.com/docs', DEFAULT_BROWSER_SANDBOX_POLICY);
    assert.equal(ok.isLoopback, false);
    assert.equal(ok.isMetadata, false);
  });

  it('allows loopback ONLY when explicitly allowlisted per exact origin+port (never exposing metadata via port)', async () => {
    const controller = new BrowserSandboxController({
      allowedOrigins: ['http://127.0.0.1:5173'],
      allowlistedLoopbackPorts: [3000],
    });

    // Exact origin+port allowed
    controller.validateNavigation('http://127.0.0.1:5173/preview');
    // Different port on 127.0.0.1 still blocked
    assert.throws(
      () => controller.validateNavigation('http://127.0.0.1:8080/admin'),
      (err) => isTobiAdapterError(err, 'SANDBOX_POLICY_DENIED'),
    );
    // Explicitly allowlisted loopback port works
    controller.validateNavigation('http://localhost:3000/');
    // Metadata endpoint on an allowlisted loopback port MUST STILL BE BLOCKED
    assert.throws(
      () => controller.validateNavigation('http://169.254.169.254:3000/latest/meta-data/'),
      (err) => isTobiAdapterError(err, 'SANDBOX_POLICY_DENIED'),
    );
    // R1-S2: even explicit allowedOrigins MUST NEVER bypass blockMetadataEndpoints.
    const metaAttempt = new BrowserSandboxController({
      allowedOrigins: ['http://169.254.169.254:80', 'http://metadata.google.internal:80'],
    });
    assert.throws(
      () => metaAttempt.validateNavigation('http://169.254.169.254/latest/meta-data/'),
      (err) => isTobiAdapterError(err, 'SANDBOX_POLICY_DENIED'),
    );
    assert.throws(
      () => metaAttempt.validateNavigation('http://metadata.google.internal/computeMetadata/v1/'),
      (err) => isTobiAdapterError(err, 'SANDBOX_POLICY_DENIED'),
    );
    // R1-S4: requestOrigin supplied without expectedOrigin fails closed when enforceOriginCheck is true.
    assert.throws(
      () => controller.validateNavigation('https://example.com', 'https://example.com'),
      (err) => isTobiAdapterError(err, 'SANDBOX_POLICY_DENIED'),
    );

    // Full runScript & runComputerBatch flow
    const scriptOut = await controller.runScript(
      {
        script: 'await page.goto("http://127.0.0.1:5173/");',
        urls: ['http://127.0.0.1:5173/'],
        requestOrigin: 'http://127.0.0.1:5173',
        expectedOrigin: 'http://127.0.0.1:5173',
        playwrightVersion: '0.0.40',
        env: { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'secret' },
      },
      async (env) => env.env,
    );
    assert.equal(scriptOut.allowed, true);
    assert.deepEqual(scriptOut.result, { PATH: '/usr/bin' });

    await assert.rejects(
      () =>
        controller.runComputerBatch([
          { type: 'navigate', url: 'https://example.com' },
          { type: 'navigate', url: 'http://169.254.169.254/latest/meta-data/' },
        ]),
      (err) => isTobiAdapterError(err, 'SANDBOX_POLICY_DENIED'),
    );

    // R2-S4: Redirect validation and DNS-resolved IP validation hooks block rebinding to internal/metadata IPs.
    const dnsController = new BrowserSandboxController({
      resolveHostIps: async (host) =>
        host === 'rebind.example' ? ['169.254.169.254'] : ['93.184.216.34'],
    });
    await dnsController.validateNavigationWithDns('https://example.com/');
    await assert.rejects(
      () => dnsController.validateNavigationWithDns('https://rebind.example/'),
      (err) => isTobiAdapterError(err, 'SANDBOX_POLICY_DENIED'),
    );
    assert.throws(
      () => dnsController.validateRedirect('http://10.0.0.5/internal'),
      (err) => isTobiAdapterError(err, 'SANDBOX_POLICY_DENIED'),
    );
  });
});
