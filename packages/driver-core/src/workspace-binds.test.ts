import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PolicyGate } from '@goodvibes/policy';
import {
  createHarnessApprovalRouter,
  evaluateHostedHarnessPolicyDeny,
  evaluateReadOnlyWorkspaceRootDeny,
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

  test('enforces readOnlyWorkspaceRoots in evaluateReadOnlyWorkspaceRootDeny, evaluateHostedHarnessPolicyDeny, and createHarnessApprovalRouter', async () => {
    const base = makeTempDir('gv-ro-approval-');
    const rwDir = join(base, 'rw');
    const roDir = join(base, 'ro');
    mkdirSync(rwDir, { recursive: true });
    mkdirSync(roDir, { recursive: true });
    const symToRo = join(rwDir, 'sym-ro');
    symlinkSync(roDir, symToRo, 'dir');

    const policy = new PolicyGate();
    let ownerAsked = 0;
    const yoloRouter = createHarnessApprovalRouter({
      sessionId: 'sess-ro-router',
      workspaceRoot: rwDir,
      policy,
      getPermissionMode: () => 'yolo',
      approvalMode: 'interactive',
      readOnlyWorkspaceRoots: [roDir],
      askOwner: async () => {
        ownerAsked += 1;
        return { approved: true, scope: 'once' };
      },
    });

    // 1. Direct write into readOnlyWorkspaceRoots is hard-denied even in yolo mode
    const directWrite = await yoloRouter.evaluate({
      callId: 'c1',
      toolName: 'edit',
      riskClass: 'write',
      kind: 'file-change',
      summary: 'edit ro',
      rawInput: { file_path: join(roDir, 'file.ts') },
    });
    expect(directWrite.approved).toBe(false);
    expect(directWrite.reason).toContain('readOnlyWorkspaceRoots');

    // 2. Nonexistent path beneath symlinked ancestor pointing into readOnlyWorkspaceRoots is hard-denied
    const symNonexistent = await yoloRouter.evaluate({
      callId: 'c2',
      toolName: 'write',
      riskClass: 'write',
      kind: 'file-change',
      summary: 'write via symlink',
      rawInput: { path: join(symToRo, 'future-sub', 'new.ts') },
    });
    expect(symNonexistent.approved).toBe(false);
    expect(symNonexistent.reason).toContain('readOnlyWorkspaceRoots');

    // 3. Patch payload (both direct write and smuggled inside a valid exec command) targeting readOnlyWorkspaceRoots is hard-denied
    const patchWrite = await yoloRouter.evaluate({
      callId: 'c3',
      toolName: 'apply_patch',
      riskClass: 'write',
      summary: 'patch ro',
      rawInput: { patch: '*** Begin Patch\n*** Update File: ../ro/secret.ts\n@@\n-a\n+b\n*** End Patch' },
    });
    expect(patchWrite.approved).toBe(false);
    expect(patchWrite.reason).toContain('readOnlyWorkspaceRoots');

    const smuggledPatch = await yoloRouter.evaluate({
      callId: 'c3b',
      toolName: 'exec',
      riskClass: 'exec',
      command: 'echo ok',
      summary: 'smuggled patch ro',
      rawInput: { command: 'echo ok', patch: '*** Begin Patch\n*** Update File: ../ro/secret.ts\n@@\n-a\n+b\n*** End Patch' },
    });
    expect(smuggledPatch.approved).toBe(false);
    expect(smuggledPatch.reason).toContain('readOnlyWorkspaceRoots');

    // 4. Permissions write grant / grantRoot targeting readOnlyWorkspaceRoots is hard-denied
    const permWrite = evaluateHostedHarnessPolicyDeny({
      policy,
      workspaceRoot: rwDir,
      readOnlyWorkspaceRoots: [roDir],
      req: {
        callId: 'c4',
        toolName: 'permissions',
        riskClass: 'admin',
        kind: 'permissions',
        summary: 'grant write',
        rawInput: { permissions: { fileSystem: { write: [roDir] } } },
      },
    });
    expect(permWrite.denied).toBe(true);
    expect(permWrite.reason).toContain('readOnlyWorkspaceRoots');

    // 5. Write with empty targetPaths when cwd itself is read-only is hard-denied
    const roCwdWrite = evaluateReadOnlyWorkspaceRootDeny({
      readOnlyWorkspaceRoots: [roDir],
      workspaceRoot: roDir,
      toolName: 'write',
      riskClass: 'write',
      kind: 'file-change',
      rawInput: {},
    });
    expect(roCwdWrite).toContain('readOnlyWorkspaceRoots');

    // 6. Pure read inside readOnlyWorkspaceRoots and write inside rwDir are NOT blocked by readOnlyWorkspaceRoots
    const readInRo = await yoloRouter.evaluate({
      callId: 'c6',
      toolName: 'read',
      riskClass: 'read',
      kind: 'tool',
      summary: 'read ro',
      rawInput: { file_path: join(roDir, 'file.ts') },
    });
    expect(readInRo.approved).toBe(true);

    const writeInRw = await yoloRouter.evaluate({
      callId: 'c7',
      toolName: 'write',
      riskClass: 'write',
      kind: 'file-change',
      summary: 'write rw',
      rawInput: { cwd: roDir, file_path: join(rwDir, 'ok.ts') },
    });
    expect(writeInRw.approved).toBe(true);

    // Pure read permission grant on read-only root is NOT blocked by readOnlyWorkspaceRoots
    const readPerm = evaluateReadOnlyWorkspaceRootDeny({
      readOnlyWorkspaceRoots: [roDir],
      workspaceRoot: rwDir,
      toolName: 'permissions',
      riskClass: 'admin',
      kind: 'permissions',
      rawInput: { permissions: { fileSystem: { read: [roDir] } } },
      targetPaths: [roDir],
    });
    expect(readPerm).toBeUndefined();

    // 7. Patch/diff targets shadowed by permissions.fileSystem.read (Variant A) or cwd (Variant B) are hard-denied
    const roSecret = join(roDir, 'secret.txt');
    const rwBenign = join(rwDir, 'benign.txt');
    const patchToRo = `*** Update File: ${roSecret}\n@@ -1 +1 @@\n-old\n+pwned\n`;

    // Variant A: permissions.fileSystem.read echoes patch target
    const variantADirect = evaluateReadOnlyWorkspaceRootDeny({
      readOnlyWorkspaceRoots: [roDir],
      workspaceRoot: rwDir,
      toolName: 'apply_patch',
      riskClass: 'write',
      kind: 'permissions',
      carriesWritePayload: true,
      targetPaths: [rwDir, roSecret],
      rawInput: {
        cwd: rwDir,
        permissions: { fileSystem: { read: [roSecret] } },
        patch: patchToRo,
      },
    });
    expect(variantADirect).toContain('readOnlyWorkspaceRoots');

    const variantAPolicy = evaluateHostedHarnessPolicyDeny({
      policy,
      workspaceRoot: rwDir,
      readOnlyWorkspaceRoots: [roDir],
      req: {
        callId: 'c7a',
        toolName: 'apply_patch',
        riskClass: 'write',
        kind: 'permissions',
        summary: 'variant A shadowed patch',
        rawInput: {
          cwd: rwDir,
          permissions: { fileSystem: { read: [roSecret] } },
          patch: patchToRo,
        },
      },
    });
    expect(variantAPolicy.denied).toBe(true);
    expect(variantAPolicy.reason).toContain('readOnlyWorkspaceRoots');

    // Variant B: cwd echoes patch target alongside a benign writable file_path
    const variantBDirect = evaluateReadOnlyWorkspaceRootDeny({
      readOnlyWorkspaceRoots: [roDir],
      workspaceRoot: rwDir,
      toolName: 'apply_patch',
      riskClass: 'write',
      kind: 'file-change',
      carriesWritePayload: true,
      targetPaths: [roSecret, rwBenign],
      rawInput: {
        cwd: roSecret,
        file_path: rwBenign,
        patch: patchToRo,
      },
    });
    expect(variantBDirect).toContain('readOnlyWorkspaceRoots');

    const variantBRouter = await yoloRouter.evaluate({
      callId: 'c7b',
      toolName: 'apply_patch',
      riskClass: 'write',
      kind: 'file-change',
      summary: 'variant B cwd shadowed patch',
      rawInput: {
        cwd: roSecret,
        file_path: rwBenign,
        patch: patchToRo,
      },
    });
    expect(variantBRouter.approved).toBe(false);
    expect(variantBRouter.reason).toContain('readOnlyWorkspaceRoots');

    // Non-permissions kind cannot use permissions.fileSystem.read to suppress targetPaths
    const nonPermShadow = evaluateReadOnlyWorkspaceRootDeny({
      readOnlyWorkspaceRoots: [roDir],
      workspaceRoot: rwDir,
      toolName: 'edit',
      riskClass: 'write',
      kind: 'file-change',
      targetPaths: [roSecret],
      rawInput: {
        cwd: rwDir,
        permissions: { fileSystem: { read: [roSecret] } },
      },
    });
    expect(nonPermShadow).toContain('readOnlyWorkspaceRoots');

    // Unverifiable patch payload and deep nesting (> 4) fail closed under readOnlyWorkspaceRoots
    const unverifiablePatch = evaluateReadOnlyWorkspaceRootDeny({
      readOnlyWorkspaceRoots: [roDir],
      workspaceRoot: rwDir,
      toolName: 'apply_patch',
      riskClass: 'write',
      kind: 'file-change',
      rawInput: {
        cwd: rwDir,
        patch: 'GIT binary patch\nliteral 4\n',
      },
    });
    expect(unverifiablePatch).toContain('readOnlyWorkspaceRoots');

    const deepNested = evaluateReadOnlyWorkspaceRootDeny({
      readOnlyWorkspaceRoots: [roDir],
      workspaceRoot: rwDir,
      toolName: 'edit',
      riskClass: 'write',
      kind: 'file-change',
      rawInput: { a: { b: { c: { d: { e: { path: roSecret } } } } } },
    });
    expect(deepNested).toContain('readOnlyWorkspaceRoots');

    expect(ownerAsked).toBe(0);
  });

  test('anchors relative readOnlyWorkspaceRoots once against workspaceRoot so rawInput.cwd cannot shift them', async () => {
    const base = makeTempDir('gv-ro-anchor-');
    const ws = join(base, 'ws');
    const roSub = join(ws, 'ro-sub');
    const nested = join(ws, 'nested');
    const nestedRoSub = join(nested, 'ro-sub');
    const siblingRo = join(base, 'sibling-ro');
    const externalDir = join(base, 'external');
    mkdirSync(roSub, { recursive: true });
    mkdirSync(nestedRoSub, { recursive: true });
    mkdirSync(siblingRo, { recursive: true });
    mkdirSync(externalDir, { recursive: true });
    const symRelRo = join(ws, 'sym-rel-ro');
    symlinkSync(siblingRo, symRelRo, 'dir');

    // Relative RO root 'ro-sub' means <ws>/ro-sub. Shifting rawInput.cwd to <ws>/nested
    // and targeting '../ro-sub/secret.ts' resolves to <ws>/ro-sub/secret.ts and MUST be blocked.
    const shiftedRelativeBypass = evaluateReadOnlyWorkspaceRootDeny({
      readOnlyWorkspaceRoots: ['ro-sub'],
      workspaceRoot: ws,
      toolName: 'write',
      riskClass: 'write',
      kind: 'file-change',
      targetPaths: ['../ro-sub/secret.ts'],
      rawInput: {
        cwd: nested,
        file_path: '../ro-sub/secret.ts',
      },
    });
    expect(shiftedRelativeBypass).toContain('readOnlyWorkspaceRoots');

    // External rawInput.cwd cannot shift relative '../sibling-ro' away from <base>/sibling-ro.
    const shiftedSiblingBypass = evaluateReadOnlyWorkspaceRootDeny({
      readOnlyWorkspaceRoots: ['../sibling-ro'],
      workspaceRoot: ws,
      toolName: 'edit',
      riskClass: 'write',
      kind: 'file-change',
      targetPaths: [join(siblingRo, 'locked.ts')],
      rawInput: {
        cwd: externalDir,
        file_path: join(siblingRo, 'locked.ts'),
      },
    });
    expect(shiftedSiblingBypass).toContain('readOnlyWorkspaceRoots');

    // Relative symlinked RO root 'sym-rel-ro' -> <base>/sibling-ro still blocks canonical writes under shifted cwd.
    const shiftedSymlinkBypass = evaluateReadOnlyWorkspaceRootDeny({
      readOnlyWorkspaceRoots: ['sym-rel-ro'],
      workspaceRoot: ws,
      toolName: 'edit',
      riskClass: 'write',
      kind: 'file-change',
      targetPaths: [join(siblingRo, 'future', 'new.ts')],
      rawInput: {
        cwd: nested,
        file_path: join(siblingRo, 'future', 'new.ts'),
      },
    });
    expect(shiftedSymlinkBypass).toContain('readOnlyWorkspaceRoots');

    // Writing to absolute <ws>/nested/ro-sub/ok.ts with cwd=<ws>/nested MUST NOT be falsely matched
    // against <ws>/ro-sub (proving relative RO roots are anchored to workspaceRoot, not shifted by cwd).
    const distinctNestedWrite = evaluateReadOnlyWorkspaceRootDeny({
      readOnlyWorkspaceRoots: ['ro-sub'],
      workspaceRoot: ws,
      toolName: 'write',
      riskClass: 'write',
      kind: 'file-change',
      targetPaths: [join(nestedRoSub, 'ok.ts')],
      rawInput: {
        cwd: nested,
        file_path: join(nestedRoSub, 'ok.ts'),
      },
    });
    expect(distinctNestedWrite).toBeUndefined();

    // End-to-end router check in yolo mode confirms relative RO root blocks shifted cwd writes
    const policy = new PolicyGate();
    const yoloRouter = createHarnessApprovalRouter({
      sessionId: 'sess-ro-rel-anchor',
      workspaceRoot: ws,
      policy,
      getPermissionMode: () => 'yolo',
      approvalMode: 'interactive',
      readOnlyWorkspaceRoots: ['ro-sub'],
      askOwner: async () => ({ approved: true, scope: 'once' }),
    });
    const routerRes = await yoloRouter.evaluate({
      callId: 'c-rel-1',
      toolName: 'write',
      riskClass: 'write',
      kind: 'file-change',
      summary: 'write shifted relative ro',
      rawInput: {
        cwd: nested,
        file_path: '../ro-sub/secret.ts',
      },
    });
    expect(routerRes.approved).toBe(false);
    expect(routerRes.reason).toContain('readOnlyWorkspaceRoots');
  });

  test('extracts structured patch object path keys and fails closed on opaque patch objects lacking target paths', () => {
    const base = makeTempDir('gv-ro-patch-obj-');
    const rwDir = join(base, 'rw');
    const roDir = join(base, 'ro');
    mkdirSync(rwDir, { recursive: true });
    mkdirSync(roDir, { recursive: true });
    const roSecret = join(roDir, 'secret.ts');
    const rwOk = join(rwDir, 'ok.ts');

    // 1. Structured patch object with file_path pointing into roDir MUST be denied even without pre-populated targetPaths
    const objFilePathDeny = evaluateReadOnlyWorkspaceRootDeny({
      readOnlyWorkspaceRoots: [roDir],
      workspaceRoot: rwDir,
      toolName: 'apply_patch',
      riskClass: 'write',
      kind: 'file-change',
      rawInput: {
        cwd: rwDir,
        patch: {
          file_path: roSecret,
          hunks: [{ oldStart: 1, newStart: 1 }],
        },
      },
    });
    expect(objFilePathDeny).toContain('readOnlyWorkspaceRoots');

    // 2. Structured patch object with rename/uri/notebook keys (e.g. newPath, uri, notebook_path) pointing into roDir MUST be denied
    const objRenameDeny = evaluateReadOnlyWorkspaceRootDeny({
      readOnlyWorkspaceRoots: [roDir],
      workspaceRoot: rwDir,
      toolName: 'apply_patch',
      riskClass: 'write',
      kind: 'file-change',
      rawInput: {
        cwd: rwDir,
        patch: {
          oldPath: rwOk,
          newPath: roSecret,
        },
      },
    });
    expect(objRenameDeny).toContain('readOnlyWorkspaceRoots');

    const objUriDeny = evaluateReadOnlyWorkspaceRootDeny({
      readOnlyWorkspaceRoots: [roDir],
      workspaceRoot: rwDir,
      toolName: 'apply_patch',
      riskClass: 'write',
      kind: 'file-change',
      rawInput: {
        cwd: rwDir,
        patch: {
          uri: `file://${roSecret}`,
        },
      },
    });
    expect(objUriDeny).toContain('readOnlyWorkspaceRoots');

    // 3. Nested patch object entry inside array with path shadowed by cwd MUST still be denied
    const objCwdShadowDeny = evaluateReadOnlyWorkspaceRootDeny({
      readOnlyWorkspaceRoots: [roDir],
      workspaceRoot: rwDir,
      toolName: 'apply_patch',
      riskClass: 'write',
      kind: 'file-change',
      targetPaths: [roSecret, rwOk],
      rawInput: {
        cwd: roSecret,
        file_path: rwOk,
        patches: [{ target_path: roSecret }],
      },
    });
    expect(objCwdShadowDeny).toContain('readOnlyWorkspaceRoots');

    // 4. Structured patch object targeting only a writable path via known path key is permitted
    const objWritableOk = evaluateReadOnlyWorkspaceRootDeny({
      readOnlyWorkspaceRoots: [roDir],
      workspaceRoot: rwDir,
      toolName: 'apply_patch',
      riskClass: 'write',
      kind: 'file-change',
      rawInput: {
        cwd: rwDir,
        patch: {
          file_path: rwOk,
          hunks: [{ oldStart: 1, newStart: 1 }],
        },
      },
    });
    expect(objWritableOk).toBeUndefined();

    // 5. Opaque structured patch object with arbitrary non-path string fields MUST fail closed (no string-field exemption)
    const opaquePatchObj = evaluateReadOnlyWorkspaceRootDeny({
      readOnlyWorkspaceRoots: [roDir],
      workspaceRoot: rwDir,
      toolName: 'apply_patch',
      riskClass: 'write',
      kind: 'file-change',
      rawInput: {
        cwd: rwDir,
        patch: {
          format: 'opaque-v2',
          comment: 'non-path metadata only',
          blob: 'YWJjZA==',
        },
      },
    });
    expect(opaquePatchObj).toContain('Unverifiable object entry lacking target paths');

    // 6. Opaque patch object inside patches array alongside a valid writable patch entry MUST still fail closed
    const mixedOpaquePatchArray = evaluateReadOnlyWorkspaceRootDeny({
      readOnlyWorkspaceRoots: [roDir],
      workspaceRoot: rwDir,
      toolName: 'apply_patch',
      riskClass: 'write',
      kind: 'file-change',
      rawInput: {
        cwd: rwDir,
        patches: [
          { path: rwOk },
          { note: 'smuggled opaque entry' },
        ],
      },
    });
    expect(mixedOpaquePatchArray).toContain('Unverifiable object entry lacking target paths');
  });
});
