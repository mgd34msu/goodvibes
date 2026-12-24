import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import type { PermissionMode } from '@goodvibes/contracts';
import { PolicyGate } from './index.ts';

const project = realpathSync(mkdtempSync(join(tmpdir(), 'gv-deletions-')));
mkdirSync(join(project, 'app'));
mkdirSync(join(project, 'real'));
symlinkSync(join(project, 'real'), join(project, 'link'));

const judge = (gate: PolicyGate, command: string, mode: PermissionMode) => gate.evaluate({
  sessionId: 's', workspaceRoot: project, toolName: 'exec', riskClass: 'exec', summary: command, command, rawInput: { command }, mode, ownerPresent: true,
});

describe('a deletion names the actual path', () => {
  test('goes back to the agent at every level when it does not, even after a kept answer', async () => {
    const gate = new PolicyGate();
    gate.remember({ scope: 'always', toolName: 'exec', action: 'allow' });
    for (const command of [
      'rm *.log', 'rm -rf build/{a,b}', 'rm -rf "$OUT"', 'rm -rf "$(cat list)"', 'for f in a b; do rm "$f"; done', "git rm '*.txt'",
      'find . -name "*.log" -delete', 'find . -name x -exec rm {} \\;', 'ls | xargs rm', 'cd "$X" && rm -rf dist', "ssh host 'rm -rf *'",
      'python3 -c "import shutil, sys; shutil.rmtree(sys.argv[1])" dist',
    ]) {
      for (const mode of ['ask', 'jev-decides', 'just-vibes', 'yolo'] as const) {
        const decision = await judge(gate, command, mode);
        expect(decision.action, `${mode}: ${command}`).toBe('deny');
        expect(decision.reason).toStartWith('Not run: a deletion has to name the actual path.');
      }
    }
  });

  test('runs and shows the full path when it does', async () => {
    const gate = new PolicyGate();
    for (const [command, paths] of [
      ['rm -rf dist', [join(project, 'dist')]],
      ['rm -rf ~/x', [join(homedir(), 'x')]],
      ['cd app; rm "a b.txt" ../c.txt', [join(project, 'app/a b.txt'), join(project, 'c.txt')]],
      ["rm 'app/[id].tsx'", [join(project, 'app/[id].tsx')]],
      ['rm link/file', [join(project, 'real/file')]],
      ['rm link', [join(project, 'link')]],
      ["ssh host 'cd /srv && rm -rf dist'", ['host:/srv/dist']],
    ] as const) {
      const decision = await judge(gate, command, 'just-vibes');
      expect(decision, command).toMatchObject({ action: 'allow', deletes: paths });
    }
    for (const command of ['ls *', 'cp dist/* out/', 'bun run clean', 'git rm --cached *.txt', 'git commit -m "drop rm -rf $X"']) {
      const decision = await judge(gate, command, 'just-vibes');
      expect(decision.action, command).toBe('allow');
      expect(decision).not.toHaveProperty('deletes');
    }
  });
});
