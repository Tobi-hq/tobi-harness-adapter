import { lstat, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import { SANDBOX_RPC_ERROR_CODES, TobiAdapterError } from '../types/errors.js';

/** Exact Linux 5.6+ `openat2(2)` resolve flags from `<linux/openat2.h>`. */
export const OPENAT2_RESOLVE_FLAGS = {
  RESOLVE_NO_XDEV: 0x01,
  RESOLVE_NO_MAGICLINKS: 0x02,
  RESOLVE_NO_SYMLINKS: 0x04,
  RESOLVE_BENEATH: 0x08,
  RESOLVE_IN_ROOT: 0x10,
} as const;

export const OPENAT2_DEFAULT_MASK =
  OPENAT2_RESOLVE_FLAGS.RESOLVE_BENEATH |
  OPENAT2_RESOLVE_FLAGS.RESOLVE_NO_SYMLINKS |
  OPENAT2_RESOLVE_FLAGS.RESOLVE_NO_MAGICLINKS;

export const OPENAT2_DEFAULT_NAMES = [
  'RESOLVE_BENEATH',
  'RESOLVE_NO_SYMLINKS',
  'RESOLVE_NO_MAGICLINKS',
] as const;

export const DEFAULT_DIFF_EXCLUDED_DIRS = ['.tobifs', '.tobi-collab', '.tobi-verify'] as const;

export const DEFAULT_DIFF_EXCLUDED_GLOBS = [
  '.tobifs',
  '.tobifs/**',
  '.tobi-collab',
  '.tobi-collab/**',
  '.tobi-verify',
  '.tobi-verify/**',
] as const;

export type Openat2RpcParams = {
  readonly openat2_resolve_flags: number;
  readonly openat2_resolve_names: readonly string[];
};

export function attachOpenat2Flags<T extends Record<string, unknown>>(
  params: T,
): T & Openat2RpcParams & Record<string, unknown> {
  return {
    ...params,
    openat2_resolve_flags: OPENAT2_DEFAULT_MASK,
    openat2_resolve_names: OPENAT2_DEFAULT_NAMES,
  };
}

function escapeError(message: string, details?: Readonly<Record<string, unknown>>): TobiAdapterError {
  return new TobiAdapterError('SANDBOX_PATH_ESCAPE', message, {
    rpcCode: SANDBOX_RPC_ERROR_CODES.PATH_ESCAPE,
    details,
  });
}

function assertNoNullByte(rawPath: string): void {
  if (rawPath.includes('\0')) {
    throw escapeError('Path contains forbidden null byte', { path: rawPath });
  }
}

function isTobifsSegment(segment: string): boolean {
  return segment.toLowerCase() === '.tobifs';
}

export interface NormalizePathOptions {
  readonly allowRoot?: boolean;
}

/**
 * Validates and normalizes a workspace-relative POSIX path without touching disk.
 * Rejects null bytes, absolute paths, `..` traversal, and `.tobifs` segments.
 */
export function normalizeWorkspaceRelativePath(
  rawPath: string,
  options: NormalizePathOptions = {},
): string {
  assertNoNullByte(rawPath);

  if (rawPath.length === 0) {
    if (options.allowRoot) return '.';
    throw escapeError('Empty path is not allowed');
  }

  // Reject absolute paths (POSIX or Windows-style).
  if (path.isAbsolute(rawPath) || rawPath.startsWith('/') || rawPath.startsWith('\\')) {
    throw escapeError(`Absolute path is not allowed: ${rawPath}`, { path: rawPath });
  }
  if (/^[A-Za-z]:/.test(rawPath)) {
    throw escapeError(`Drive-prefixed path is not allowed: ${rawPath}`, { path: rawPath });
  }

  if (/%2e|%2f|%5c|%00/i.test(rawPath)) {
    throw escapeError(`Percent-encoded path metacharacter is forbidden: ${rawPath}`, {
      path: rawPath,
    });
  }

  // Normalize Windows backslashes so `..\secret` cannot sneak past traversal checks.
  const unified = rawPath.replace(/\\/g, '/');
  const rawSegments = unified.split('/');
  const cleanSegments: string[] = [];

  for (const seg of rawSegments) {
    if (seg === '' || seg === '.') {
      continue;
    }
    if (seg === '..') {
      throw escapeError(`Parent directory traversal ("..") is forbidden: ${rawPath}`, {
        path: rawPath,
      });
    }
    if (isTobifsSegment(seg)) {
      throw escapeError(`Access to .tobifs metadata path is forbidden inside child workspace: ${rawPath}`, {
        path: rawPath,
      });
    }
    cleanSegments.push(seg);
  }

  if (cleanSegments.length === 0) {
    if (options.allowRoot) return '.';
    throw escapeError(`Path resolves to workspace root, which is not allowed here: ${rawPath}`, {
      path: rawPath,
    });
  }

  return cleanSegments.join('/');
}

export interface AssertWithinWorkspaceOptions {
  readonly allowRoot?: boolean;
  readonly checkSymlinks?: boolean;
  readonly allowNonExistentLeaf?: boolean;
}

export interface ContainedPathResult {
  readonly relativePath: string;
  readonly resolvedPath: string;
  readonly workspaceRealRoot: string;
}

async function resolveWorkspaceRoot(workspaceRoot: string): Promise<string> {
  const absRoot = path.resolve(workspaceRoot);
  try {
    return await realpath(absRoot);
  } catch {
    return absRoot;
  }
}

/**
 * Enforces strict workspace containment with:
 * - null-byte rejection
 * - `..` traversal rejection
 * - prefix-collision rejection (`/tmp/ws` vs `/tmp/ws-evil`)
 * - `.tobifs/` rejection inside child workspace
 * - `lstat` walk rejecting symlinks at target OR any ancestor component beneath root
 */
export async function assertWithinWorkspace(
  workspaceRoot: string,
  rawPath: string,
  options: AssertWithinWorkspaceOptions = {},
): Promise<ContainedPathResult> {
  assertNoNullByte(workspaceRoot);
  assertNoNullByte(rawPath);

  const realRoot = await resolveWorkspaceRoot(workspaceRoot);
  const absRoot = path.resolve(workspaceRoot);

  let relInput: string;
  if (path.isAbsolute(rawPath) || rawPath.startsWith('/') || rawPath.startsWith('\\')) {
    const unified = rawPath.replace(/\\/g, '/');
    if (unified.split('/').includes('..')) {
      throw escapeError(`Parent directory traversal ("..") is forbidden: ${rawPath}`, {
        path: rawPath,
      });
    }
    const candidateAbs = path.resolve(rawPath);
    const rootWithSep = absRoot.endsWith(path.sep) ? absRoot : absRoot + path.sep;
    const realRootWithSep = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;

    if (candidateAbs === absRoot || candidateAbs === realRoot) {
      relInput = '.';
    } else if (candidateAbs.startsWith(realRootWithSep)) {
      relInput = candidateAbs.slice(realRootWithSep.length);
    } else if (candidateAbs.startsWith(rootWithSep)) {
      relInput = candidateAbs.slice(rootWithSep.length);
    } else {
      throw escapeError(`Path escapes workspace root (prefix/containment violation): ${rawPath}`, {
        path: rawPath,
        workspaceRoot: absRoot,
      });
    }
  } else {
    relInput = rawPath;
  }

  const relativePath = normalizeWorkspaceRelativePath(relInput, {
    allowRoot: options.allowRoot,
  });

  const resolvedPath =
    relativePath === '.' ? realRoot : path.resolve(realRoot, relativePath);

  // Final defense-in-depth prefix-collision check with trailing separator.
  const safePrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  if (resolvedPath !== realRoot && !resolvedPath.startsWith(safePrefix)) {
    throw escapeError(`Resolved path escapes workspace root: ${rawPath}`, {
      path: rawPath,
      resolvedPath,
      workspaceRoot: realRoot,
    });
  }

  // Walk every path component beneath workspace root using lstat to block symlinks.
  if (options.checkSymlinks !== false && relativePath !== '.') {
    const segments = relativePath.split('/');
    let current = realRoot;

    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      current = path.join(current, seg);
      let stat;
      try {
        stat = await lstat(current);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          if (options.allowNonExistentLeaf !== false) {
            // Non-existent path allowed (e.g. write target); safe against existing symlinks.
            break;
          }
          throw err;
        }
        throw err;
      }

      if (stat.isSymbolicLink()) {
        const isLeaf = i === segments.length - 1;
        throw escapeError(
          isLeaf
            ? `Symlink target is forbidden inside workspace: ${relativePath}`
            : `Symlink ancestor component "${seg}" is forbidden inside workspace: ${relativePath}`,
          { path: relativePath, component: seg, symlinkPath: current },
        );
      }
    }
  }

  return { relativePath, resolvedPath, workspaceRealRoot: realRoot };
}

/**
 * Verifies that a child `tobifs` v2 CoW workspace does NOT contain `.tobifs/`.
 * Throws `TobiAdapterError('SANDBOX_POLICY_DENIED', ...)` if `.tobifs` exists
 * as a directory, file, or symlink.
 */
export async function assertWorkspaceHasNoTobifsDir(workspaceRoot: string): Promise<void> {
  const realRoot = await resolveWorkspaceRoot(workspaceRoot);
  const candidate = path.join(realRoot, '.tobifs');
  try {
    await lstat(candidate);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw err;
  }
  throw new TobiAdapterError(
    'SANDBOX_POLICY_DENIED',
    `Child workspace must not contain .tobifs/ metadata directory: ${workspaceRoot}`,
    {
      rpcCode: SANDBOX_RPC_ERROR_CODES.POLICY_DENIED,
      details: { workspaceRoot, forbiddenPath: candidate },
    },
  );
}

export function isExcludedMetadataPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  for (const rawSeg of normalized.split('/')) {
    if (rawSeg === '' || rawSeg === '.') continue;
    const seg = rawSeg.toLowerCase();
    if (seg === '.tobifs' || seg === '.tobi-collab' || seg === '.tobi-verify') {
      return true;
    }
  }
  return false;
}

export function mergeExcludedGlobs(extraGlobs?: readonly string[]): string[] {
  const set = new Set<string>(DEFAULT_DIFF_EXCLUDED_GLOBS);
  if (extraGlobs) {
    for (const glob of extraGlobs) {
      set.add(glob);
    }
  }
  return [...set];
}
