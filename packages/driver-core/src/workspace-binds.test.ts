import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isPathWithinAnyBindRoot,
  partitionWorkspaceBinds,
} from './index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('partitionWorkspaceBinds', () => {
  test('splits writable vs read-only roots fail-closed and handles overlap, nesting, and read-only sessions', () => {
    const primary = makeTempDir('gv-pwb-primary-');
    const repoRw = makeTempDir('gv-pwb-rw-');
    const repoRo = makeTempDir('gv-pwb-ro-');
    const nestedRoSub = join(repoRo, 'sub');
    mkdirSync(nestedRoSub, { recursive: true });

    // Overlap: repoRo appears in BOTH additionalWorkspaceRoots & readOnlyWorkspaceRoots -> roRoots ONLY!
    const normal = partitionWorkspaceBinds(
      primary,
      [repoRw, repoRo, nestedRoSub],
      [repoRo],
      false,
    );
    expect(normal.primaryReadOnly).toBe(false);
    expect(normal.rwRoots).toEqual([repoRw]);
    expect(normal.roRoots).toContain(repoRo);
    expect(normal.roRoots).toContain(nestedRoSub);
    expect(normal.rwRoots).not.toContain(repoRo);
    expect(normal.rwRoots).not.toContain(nestedRoSub);

    // Read-only session (e.g. plan mode or non-owner): primary AND ALL attached roots go to roRoots ONLY!
    const readOnlySess = partitionWorkspaceBinds(primary, [repoRw, repoRo], [repoRo], true);
    expect(readOnlySess.primaryReadOnly).toBe(true);
    expect(readOnlySess.rwRoots).toEqual([]);
    expect(readOnlySess.roRoots).toEqual([primary, repoRw, repoRo]);

    // Read-only session with no readOnlyWorkspaceRoots still marks primaryReadOnly and includes primary in roRoots
    const readOnlyNoRoList = partitionWorkspaceBinds(primary, [repoRw], undefined, true);
    expect(readOnlyNoRoList.primaryReadOnly).toBe(true);
    expect(readOnlyNoRoList.rwRoots).toEqual([]);
    expect(readOnlyNoRoList.roRoots).toEqual([primary, repoRw]);

    // Primary root marked read-only
    const primaryRo = partitionWorkspaceBinds(primary, [repoRw], [primary], false);
    expect(primaryRo.primaryReadOnly).toBe(true);
    expect(primaryRo.roRoots).toContain(primary);
    expect(primaryRo.rwRoots).toEqual([repoRw]);

    // Flag injection / NUL byte rejection
    expect(() => partitionWorkspaceBinds(primary, [], ['--evil'])).toThrow(/must not start with "-"/);
    expect(() => partitionWorkspaceBinds(primary, [], ['bad\0path'])).toThrow(/NUL byte/);
  });

  test('canonicalizes non-existent read-only roots through symlinked ancestors and resolves relative roots against cwd', () => {
    const base = makeTempDir('gv-pwb-sym-');
    const realParent = join(base, 'real-parent');
    mkdirSync(realParent, { recursive: true });
    const symParent = join(base, 'sym-parent');
    symlinkSync(realParent, symParent, 'dir');

    // Non-existent subdirectory referenced via symlink in readOnlyWorkspaceRoots and via real path in additionalWorkspaceRoots
    const futureRoViaSym = join(symParent, 'future-ro');
    const futureRoViaReal = join(realParent, 'future-ro');
    const nestedFutureViaReal = join(realParent, 'future-ro', 'nested');

    const res = partitionWorkspaceBinds(
      base,
      [futureRoViaReal, nestedFutureViaReal],
      [futureRoViaSym],
      false,
    );
    expect(res.rwRoots).toEqual([]);
    expect(res.roRoots).toContain(futureRoViaReal);
    expect(res.roRoots).toContain(nestedFutureViaReal);

    // Non-existent primary cwd matching symlinked read-only root
    const primaryFuture = partitionWorkspaceBinds(futureRoViaReal, [], [futureRoViaSym], false);
    expect(primaryFuture.primaryReadOnly).toBe(true);
    expect(primaryFuture.roRoots).toContain(futureRoViaReal);

    // Relative read-only and additional roots resolve against cwd (not process.cwd())
    const relRes = partitionWorkspaceBinds(realParent, ['rel-ro', 'rel-ro/child'], ['rel-ro'], false);
    expect(relRes.rwRoots).toEqual([]);
    expect(relRes.roRoots).toContain(join(realParent, 'rel-ro'));
    expect(relRes.roRoots).toContain(join(realParent, 'rel-ro', 'child'));

    // isPathWithinAnyBindRoot resolves non-existent symlinked ancestors and relative paths against baseDir
    expect(isPathWithinAnyBindRoot(nestedFutureViaReal, [futureRoViaSym], base)).toBe(true);
    expect(isPathWithinAnyBindRoot('future-ro/nested', [futureRoViaSym], realParent)).toBe(true);
    expect(isPathWithinAnyBindRoot('other-dir/file.ts', [futureRoViaSym], realParent)).toBe(false);
  });
});
