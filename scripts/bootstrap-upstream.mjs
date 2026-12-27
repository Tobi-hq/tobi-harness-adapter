#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UPSTREAM_REPO = 'https://github.com/MiniMax-AI/minimax-code.git';
const UPSTREAM_TAG = 'v0.8.5';
const UPSTREAM_SHA = 'bafeb38276f881d152fbb17848f81f3b063cdc9a';
const PATCHES = [
  'release/patches/0001-harness-seams.patch',
  'release/patches/0002-pi-mono-wire-fidelity.patch',
];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const upstreamDir = path.join(root, 'upstream', 'minimax-code');

function run(cmd, args, cwd = root) {
  console.log(`$ ${cmd} ${args.join(' ')}`);
  execFileSync(cmd, args, { cwd, stdio: 'inherit' });
}

if (fs.existsSync(upstreamDir)) {
  const isGitRepo = fs.existsSync(path.join(upstreamDir, '.git', 'HEAD'));
  if (!isGitRepo) {
    console.log(`Removing incomplete directory ${upstreamDir}...`);
    fs.rmSync(upstreamDir, { recursive: true, force: true });
  }
}

if (!fs.existsSync(upstreamDir)) {
  fs.mkdirSync(path.dirname(upstreamDir), { recursive: true });
  run('git', ['clone', '--depth', '1', '--branch', UPSTREAM_TAG, UPSTREAM_REPO, upstreamDir]);
} else {
  run('git', ['-C', upstreamDir, 'checkout', '--', '.']);
  run('git', ['-C', upstreamDir, 'clean', '-fd']);
}

const head = execFileSync('git', ['-C', upstreamDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (head !== UPSTREAM_SHA) {
  console.error(`Upstream HEAD mismatch: expected ${UPSTREAM_SHA}, got ${head}`);
  process.exit(1);
}

for (const relPatch of PATCHES) {
  const absPatch = path.join(root, relPatch);
  run('git', ['-C', upstreamDir, 'apply', '--check', absPatch]);
  run('git', ['-C', upstreamDir, 'apply', absPatch]);
}

console.log(`Bootstrapped upstream/minimax-code@${UPSTREAM_TAG} (${UPSTREAM_SHA}) with ${PATCHES.length} patches.`);
