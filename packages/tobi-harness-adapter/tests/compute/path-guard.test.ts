import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  assertWithinWorkspace,
  assertWorkspaceHasNoTobifsDir,
  attachOpenat2Flags,
  isExcludedMetadataPath,
  normalizeWorkspaceRelativePath,
  OPENAT2_DEFAULT_MASK,
  OPENAT2_RESOLVE_FLAGS,
} from '../../src/compute/path-guard.js';
import { isTobiAdapterError } from '../../src/types/errors.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeWorkspace(): Promise<{ base: string; ws: string; evilSibling: string }> {
  const base = await mkdtemp(path.join(os.tmpdir(), 'tobi-pg-'));
  tempDirs.push(base);
  const ws = path.join(base, 'ws');
  const evilSibling = path.join(base, 'ws-evil');
  await mkdir(ws, { recursive: true });
  await mkdir(evilSibling, { recursive: true });
  await writeFile(path.join(evilSibling, 'secret.txt'), 'secret');
  return { base, ws, evilSibling };
}

describe('path-guard workspace containment & symlink defense', () => {
  it('attaches Linux 5.6+ openat2 RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS flags', () => {
    assert.equal(OPENAT2_RESOLVE_FLAGS.RESOLVE_NO_MAGICLINKS, 0x02);
    assert.equal(OPENAT2_RESOLVE_FLAGS.RESOLVE_NO_SYMLINKS, 0x04);
    assert.equal(OPENAT2_RESOLVE_FLAGS.RESOLVE_BENEATH, 0x08);
    assert.equal(OPENAT2_DEFAULT_MASK, 0x0e);

    const decorated = attachOpenat2Flags({ path: 'src/index.ts' });
    assert.equal(decorated.path, 'src/index.ts');
    assert.equal(decorated.openat2_resolve_flags, 0x0e);
    assert.deepEqual(decorated.openat2_resolve_names, [
      'RESOLVE_BENEATH',
      'RESOLVE_NO_SYMLINKS',
      'RESOLVE_NO_MAGICLINKS',
    ]);
  });

  it('rejects null bytes, .. traversal, backslash traversal, and .tobifs/ paths', () => {
    for (const bad of [
      'src/a\0b.ts',
      '../secret.txt',
      'src/../../etc/passwd',
      '..\\secret.txt',
      'src\\..\\..\\etc\\passwd',
      '/etc/passwd',
      'C:\\Windows\\System32\\config',
      '.tobifs',
      '.tobifs/head.json',
      'sub/.tobifs/objects/aa',
      '.TOBIFS/hub.json',
    ]) {
      assert.throws(
        () => normalizeWorkspaceRelativePath(bad),
        (err) => isTobiAdapterError(err, 'SANDBOX_PATH_ESCAPE'),
        `Expected SANDBOX_PATH_ESCAPE for: ${bad}`,
      );
    }

    assert.equal(normalizeWorkspaceRelativePath('./src//foo.ts'), 'src/foo.ts');
  });

  it('rejects prefix-collision paths (/tmp/.../ws vs /tmp/.../ws-evil)', async () => {
    const { ws, evilSibling } = await makeWorkspace();
    const evilFile = path.join(evilSibling, 'secret.txt');

    await assert.rejects(
      () => assertWithinWorkspace(ws, evilFile),
      (err) => isTobiAdapterError(err, 'SANDBOX_PATH_ESCAPE'),
    );
    await assert.rejects(
      () => assertWithinWorkspace(ws, '../ws-evil/secret.txt'),
      (err) => isTobiAdapterError(err, 'SANDBOX_PATH_ESCAPE'),
    );
  });

  it('rejects symlinks at target leaf AND any ancestor directory component via lstat walk', async () => {
    const { ws, evilSibling } = await makeWorkspace();
    await mkdir(path.join(ws, 'real'), { recursive: true });
    await writeFile(path.join(ws, 'real/ok.txt'), 'ok');

    // Target leaf symlink (even pointing outside workspace).
    // On non-admin Windows without Developer Mode, file symlinks raise EPERM;
    // directory junctions still work unprivileged and exercise the exact lstat walk below.
    let canCreateFileSymlink = true;
    try {
      await symlink(path.join(evilSibling, 'secret.txt'), path.join(ws, 'leaf-link.txt'));
    } catch (err) {
      if (process.platform === 'win32' && (err as NodeJS.ErrnoException).code === 'EPERM') {
        canCreateFileSymlink = false;
      } else {
        throw err;
      }
    }
    if (canCreateFileSymlink) {
      await assert.rejects(
        () => assertWithinWorkspace(ws, 'leaf-link.txt'),
        (err) => isTobiAdapterError(err, 'SANDBOX_PATH_ESCAPE'),
      );

      // Target leaf symlink pointing INSIDE workspace is still blocked!
      await symlink(path.join(ws, 'real/ok.txt'), path.join(ws, 'internal-link.txt'));
      await assert.rejects(
        () => assertWithinWorkspace(ws, 'internal-link.txt'),
        (err) => isTobiAdapterError(err, 'SANDBOX_PATH_ESCAPE'),
      );
    }

    // Ancestor directory symlink (or Windows junction) pointing outside workspace.
    await symlink(evilSibling, path.join(ws, 'dir-link'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(
      () => assertWithinWorkspace(ws, 'dir-link/secret.txt'),
      (err) => isTobiAdapterError(err, 'SANDBOX_PATH_ESCAPE'),
    );
    await assert.rejects(
      () => assertWithinWorkspace(ws, 'dir-link/nested/new-file.txt', { allowNonExistentLeaf: true }),
      (err) => isTobiAdapterError(err, 'SANDBOX_PATH_ESCAPE'),
    );

    // Valid regular file succeeds.
    const ok = await assertWithinWorkspace(ws, 'real/ok.txt');
    assert.equal(ok.relativePath, 'real/ok.txt');
  });

  it('detects and forbids .tobifs/ directory or symlink at child workspace root', async () => {
    const { ws, evilSibling } = await makeWorkspace();
    await assertWorkspaceHasNoTobifsDir(ws);

    await symlink(evilSibling, path.join(ws, '.tobifs'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(
      () => assertWorkspaceHasNoTobifsDir(ws),
      (err) => isTobiAdapterError(err, 'SANDBOX_POLICY_DENIED'),
    );
  });

  it('excludes .tobifs/.tobi-collab/.tobi-verify across leading ./, mixed case, and nested segments (R1-S5)', () => {
    for (const excluded of [
      '.tobifs/head.json',
      './.tobifs/head.json',
      '.TOBIFS/hub.json',
      'sub/.tobifs/x',
      './pkg/.tobi-verify/ev.json',
      'a/b/.TOBI-COLLAB/ledger.json',
    ]) {
      assert.equal(isExcludedMetadataPath(excluded), true, `Expected excluded: ${excluded}`);
    }
    assert.equal(isExcludedMetadataPath('src/index.ts'), false);
    assert.equal(isExcludedMetadataPath('./src/utils.ts'), false);
  });

  it('handles ENOENT consistently when allowNonExistentLeaf is false (R1-S13)', async () => {
    const { ws } = await makeWorkspace();
    await assert.rejects(
      () => assertWithinWorkspace(ws, 'missing.txt', { allowNonExistentLeaf: false }),
      (err) => (err as NodeJS.ErrnoException).code === 'ENOENT',
    );
    const allowed = await assertWithinWorkspace(ws, 'missing/new.txt', { allowNonExistentLeaf: true });
    assert.equal(allowed.relativePath, 'missing/new.txt');
  });

  it('rejects percent-encoded traversal and separators (R2-S12)', () => {
    for (const encoded of [
      '%2e%2e/ws-evil/secret.txt',
      '%2E%2E/secret.txt',
      'src%2findex.ts',
      'src%5cindex.ts',
      'src/a%00b.ts',
    ]) {
      assert.throws(
        () => normalizeWorkspaceRelativePath(encoded),
        (err) => isTobiAdapterError(err, 'SANDBOX_PATH_ESCAPE'),
        `Expected SANDBOX_PATH_ESCAPE for: ${encoded}`,
      );
    }
  });
});
