import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { assertSafeWorkspaceDir, assertWithinWorkspace, useProjectPlaces } from './index.ts';

test('a project whose folder a command has exchanged with a link to a closed place is not used, one that was moved within the open places is', () => {
  const home = realpathSync(homedir());
  const root = mkdtempSync(join(home, 'gv-places-'));
  const [project, moved, closed] = [join(root, 'work/app'), join(root, 'moved'), join(home, '.ssh')];
  mkdirSync(project, { recursive: true });
  mkdirSync(closed, { recursive: true });
  let isContained = true;
  const led = new Map([[project, project]]);
  const stop = useProjectPlaces({ led, worktrees: join(root, 'worktrees'), isAgentContained: () => isContained });
  try {
    renameSync(project, moved);
    symlinkSync(moved, project);
    expect(assertWithinWorkspace(project, 'a.txt')).toBe(join(moved, 'a.txt'));

    unlinkSync(project);
    symlinkSync(closed, project);
    for (const use of [() => assertSafeWorkspaceDir(project), () => assertWithinWorkspace(project, 'a.txt')]) {
      expect(use).toThrow(`"${project}" leads to "${closed}" now`);
    }
    // Commands without a sandbox can write there as well.
    isContained = false;
    expect(assertWithinWorkspace(project, 'a.txt')).toBe(join(closed, 'a.txt'));
    // Added again by the user.
    isContained = true;
    led.set(project, closed);
    expect(assertWithinWorkspace(project, 'a.txt')).toBe(join(closed, 'a.txt'));
  } finally {
    stop();
    rmSync(root, { recursive: true, force: true });
  }
});
