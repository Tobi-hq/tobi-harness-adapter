#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distTestDir = path.join(root, 'packages', 'tobi-harness-adapter', 'dist-test', 'tests');

function collectTests(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectTests(full, out);
    else if (entry.isFile() && entry.name.endsWith('.test.js')) out.push(full);
  }
  return out;
}

const args = process.argv.slice(2);
const testFiles = args.length > 0 ? args.map((a) => path.resolve(root, a)) : collectTests(distTestDir).sort();

if (testFiles.length === 0) {
  console.error(`No compiled *.test.js files found under ${distTestDir}`);
  process.exit(1);
}

const res = spawnSync(process.execPath, ['--test', ...testFiles], {
  cwd: root,
  stdio: 'inherit',
});
process.exit(res.status ?? 1);
