import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const EXPECTED_UPSTREAM_SHA = 'bafeb38276f881d152fbb17848f81f3b063cdc9a';
const EXPECTED_UPSTREAM_TAG = 'v0.8.5';
const EXPECTED_WORKSPACE_ENTRIES = 33;
const EXPECTED_EXCLUDED_PACKAGES = [
  'packages/local-runtime-v2',
  'packages/oauth-core',
  'packages/mcode-tools-host',
  'packages/tui',
] as const;

const MAX_HARNESS_LOC = 100;
const MAX_PI_MONO_LOC = 50;
const MAX_TOTAL_UPSTREAM_LOC = 150;

function findRepoRoot(): string {
  let current = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    if (
      fs.existsSync(path.join(current, 'MODIFICATION_NOTICE')) &&
      fs.existsSync(path.join(current, 'upstream', 'minimax-code'))
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error('Could not locate tobi-harness-adapter repository root');
}

const REPO_ROOT = findRepoRoot();
const UPSTREAM_DIR = path.join(REPO_ROOT, 'upstream', 'minimax-code');

test('upstream/minimax-code is pinned to exact v0.8.5 commit SHA', () => {
  const head = execFileSync('git', ['-C', UPSTREAM_DIR, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  const describe = execFileSync('git', ['-C', UPSTREAM_DIR, 'describe', '--tags', '--exact-match'], {
    encoding: 'utf8',
  }).trim();

  assert.equal(head, EXPECTED_UPSTREAM_SHA);
  assert.equal(describe, EXPECTED_UPSTREAM_TAG);
});

test('pnpm-workspace.yaml keeps all 33 entries and excluded packages remain on disk', () => {
  const workspaceYaml = fs.readFileSync(path.join(UPSTREAM_DIR, 'pnpm-workspace.yaml'), 'utf8');
  const entries = workspaceYaml
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- '));

  assert.equal(
    entries.length,
    EXPECTED_WORKSPACE_ENTRIES,
    `Expected ${EXPECTED_WORKSPACE_ENTRIES} pnpm-workspace.yaml entries, got ${entries.length}`,
  );

  for (const pkg of EXPECTED_EXCLUDED_PACKAGES) {
    const fullPath = path.join(UPSTREAM_DIR, pkg);
    assert.ok(fs.existsSync(fullPath), `Entrypoint-excluded package must stay on disk: ${pkg}`);
  }
});

test('all pinned paths in upstream release/public-source.json exist on disk', () => {
  const manifestPath = path.join(UPSTREAM_DIR, 'release', 'public-source.json');
  const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
    schemaVersion?: number;
    files?: string[];
  };
  assert.ok(Array.isArray(raw.files), 'public-source.json must contain a files array');
  assert.ok(
    raw.files.length >= 5739,
    `Expected at least 5739 pinned paths in public-source.json, got ${raw.files.length}`,
  );

  const missing: string[] = [];
  for (const relPath of raw.files) {
    if (!fs.existsSync(path.join(UPSTREAM_DIR, relPath))) {
      missing.push(relPath);
    }
  }
  assert.deepEqual(missing, [], `Missing upstream public-source.json paths: ${missing.slice(0, 5).join(', ')}`);
});

test('upstream soft-fork diff stays strictly within LOC budgets with zero deletions or stray edits', () => {
  const statusOut = execFileSync(
    'git',
    ['-C', UPSTREAM_DIR, 'diff', '--name-status', EXPECTED_UPSTREAM_TAG],
    { encoding: 'utf8' },
  ).trim();

  if (statusOut.length > 0) {
    for (const line of statusOut.split(/\r?\n/)) {
      const [status, filePath] = line.split('\t');
      assert.notEqual(status, 'D', `Upstream file must never be deleted: ${filePath}`);
      assert.ok(
        filePath.startsWith('packages/harness/') || filePath.startsWith('third_party/pi-mono/'),
        `Disallowed upstream edit outside packages/harness or third_party/pi-mono: ${filePath}`,
      );
    }
  }

  const numstatOut = execFileSync(
    'git',
    ['-C', UPSTREAM_DIR, 'diff', '--numstat', EXPECTED_UPSTREAM_TAG],
    { encoding: 'utf8' },
  ).trim();

  let harnessLoc = 0;
  let piMonoLoc = 0;
  let totalLoc = 0;

  if (numstatOut.length > 0) {
    for (const line of numstatOut.split(/\r?\n/)) {
      const [addedStr, deletedStr, filePath] = line.split('\t');
      const added = Number.parseInt(addedStr, 10);
      const deleted = Number.parseInt(deletedStr, 10);
      assert.ok(Number.isFinite(added) && Number.isFinite(deleted), `Non-numeric diff for ${filePath}`);
      const loc = added + deleted;
      totalLoc += loc;
      if (filePath.startsWith('packages/harness/')) harnessLoc += loc;
      if (filePath.startsWith('third_party/pi-mono/')) piMonoLoc += loc;
    }
  }

  assert.ok(
    harnessLoc <= MAX_HARNESS_LOC,
    `packages/harness LOC (${harnessLoc}) exceeds budget (${MAX_HARNESS_LOC})`,
  );
  assert.ok(
    piMonoLoc <= MAX_PI_MONO_LOC,
    `third_party/pi-mono LOC (${piMonoLoc}) exceeds budget (${MAX_PI_MONO_LOC})`,
  );
  assert.ok(
    totalLoc <= MAX_TOTAL_UPSTREAM_LOC,
    `Total upstream LOC (${totalLoc}) exceeds budget (${MAX_TOTAL_UPSTREAM_LOC})`,
  );
});

test('Apache-2.0 and MIT compliance artifacts exist and are valid', () => {
  const licensePath = path.join(REPO_ROOT, 'LICENSE');
  const modNoticePath = path.join(REPO_ROOT, 'MODIFICATION_NOTICE');
  const sandboxLicensePath = path.join(REPO_ROOT, 'release', 'sandbox-runtime.LICENSE');
  const depLicensesPath = path.join(REPO_ROOT, 'release', 'dependency-licenses.json');

  assert.ok(fs.existsSync(licensePath), 'Root LICENSE missing');
  assert.ok(fs.readFileSync(licensePath, 'utf8').includes('Apache License'));

  assert.ok(fs.existsSync(modNoticePath), 'MODIFICATION_NOTICE missing');
  const modNotice = fs.readFileSync(modNoticePath, 'utf8');
  assert.ok(modNotice.includes(EXPECTED_UPSTREAM_SHA), 'MODIFICATION_NOTICE must pin upstream SHA');
  assert.ok(modNotice.includes('skip_thought_signature_validator'));
  assert.ok(modNotice.includes('reasoning_content'));
  assert.ok(modNotice.includes('collabDeltaProvider'));

  assert.ok(fs.existsSync(sandboxLicensePath), 'release/sandbox-runtime.LICENSE missing');
  const origSandboxLicense = fs.readFileSync(
    path.join(UPSTREAM_DIR, 'third_party', 'sandbox-runtime', 'LICENSE'),
    'utf8',
  );
  const bundledSandboxLicense = fs.readFileSync(sandboxLicensePath, 'utf8');
  assert.equal(bundledSandboxLicense, origSandboxLicense, 'Bundled Apache-2.0 license must match upstream byte-for-byte');

  assert.ok(fs.existsSync(depLicensesPath), 'release/dependency-licenses.json missing');
  const depLicenses = JSON.parse(fs.readFileSync(depLicensesPath, 'utf8')) as {
    schemaVersion?: number;
    upstreamPin?: { commit?: string; tag?: string };
    dependencies?: Array<{ name: string; version: string; license: string }>;
  };
  assert.equal(depLicenses.schemaVersion, 1);
  assert.equal(depLicenses.upstreamPin?.commit, EXPECTED_UPSTREAM_SHA);
  assert.equal(depLicenses.upstreamPin?.tag, EXPECTED_UPSTREAM_TAG);
  assert.ok(Array.isArray(depLicenses.dependencies));
  assert.ok(
    depLicenses.dependencies.some(
      (d) => d.name === '@minimax/mcode-sandbox-runtime' && d.license === 'Apache-2.0',
    ),
  );
});

test('upstream wire patches enforce strict thoughtSignature and DeepSeek reasoning_content', () => {
  const googleShared = fs.readFileSync(
    path.join(UPSTREAM_DIR, 'third_party', 'pi-mono', 'packages', 'ai', 'src', 'providers', 'google-shared.ts'),
    'utf8',
  );
  assert.ok(
    !googleShared.includes('const SKIP_THOUGHT_SIGNATURE_VALIDATOR'),
    'skip_thought_signature_validator constant must be removed',
  );
  assert.ok(
    !googleShared.includes('firstCall.thoughtSignature = SKIP_THOUGHT_SIGNATURE_VALIDATOR'),
    'skip_thought_signature_validator fallback assignment must be removed',
  );
  assert.ok(
    googleShared.includes('!isValidThoughtSignature(firstCall.thoughtSignature)'),
    'Gemini strict check must validate thoughtSignature format via isValidThoughtSignature',
  );

  const openaiCompletions = fs.readFileSync(
    path.join(UPSTREAM_DIR, 'third_party', 'pi-mono', 'packages', 'ai', 'src', 'providers', 'openai-completions.ts'),
    'utf8',
  );
  assert.ok(
    openaiCompletions.includes('compat.thinkingFormat === "deepseek"'),
    'DeepSeek reasoning_content enforcement must check thinkingFormat === "deepseek"',
  );

  const harnessExecutor = fs.readFileSync(
    path.join(UPSTREAM_DIR, 'packages', 'harness', 'src', 'agent-host', 'execution', 'executor.ts'),
    'utf8',
  );
  const compactionHookIdx = harnessExecutor.indexOf('input.contextCompactionHook');
  const collabDeltaIdx = harnessExecutor.indexOf('this.options.collabDeltaProvider');
  assert.ok(compactionHookIdx > 0 && collabDeltaIdx > compactionHookIdx, 'collabDeltaProvider must run strictly after compaction hooks');
});
