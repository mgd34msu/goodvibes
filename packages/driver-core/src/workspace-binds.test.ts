import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { partitionWorkspaceBinds } from './index.ts';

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

    // Read-only session (e.g. plan mode or non-owner): ALL attached roots go to roRoots ONLY!
    const readOnlySess = partitionWorkspaceBinds(primary, [repoRw, repoRo], [repoRo], true);
    expect(readOnlySess.rwRoots).toEqual([]);
    expect(readOnlySess.roRoots).toEqual([repoRw, repoRo]);

    // Primary root marked read-only
    const primaryRo = partitionWorkspaceBinds(primary, [repoRw], [primary], false);
    expect(primaryRo.primaryReadOnly).toBe(true);
    expect(primaryRo.roRoots).toContain(primary);
    expect(primaryRo.rwRoots).toEqual([repoRw]);

    // Flag injection / NUL byte rejection
    expect(() => partitionWorkspaceBinds(primary, [], ['--evil'])).toThrow(/must not start with "-"/);
    expect(() => partitionWorkspaceBinds(primary, [], ['bad\0path'])).toThrow(/NUL byte/);
  });
});
