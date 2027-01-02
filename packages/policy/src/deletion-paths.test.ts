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
symlinkSync(homedir(), join(project, 'to\\home'));

const judge = (gate: PolicyGate, command: string, mode: PermissionMode) => gate.evaluate({
  sessionId: 's', workspaceRoot: project, toolName: 'exec', riskClass: 'exec', summary: command, command, rawInput: { command }, mode, turnInputParty: { party: 'owner' },
});

describe('a deletion names the actual path', () => {
  test('goes back to the agent at every level when it does not, even after a kept answer', async () => {
    const gate = new PolicyGate();
    gate.remember({ scope: 'always', toolName: 'exec', action: 'allow' });
    for (const command of [
      'rm *.log', 'rm -rf build/{a,b}', 'rm -rf "$OUT"', 'rm -rf "$(cat list)"', 'for f in a b; do rm "$f"; done', "git rm '*.txt'",
      'find . -name "*.log" -delete', 'find . -name x -exec rm {} \\;', 'ls | xargs rm', 'cd "$X" && rm -rf dist', "ssh host 'rm -rf *'",
      'git clean -fdx', 'git clean -fd .', 'git -C "$X" rm a.log', 'git --work-tree="$X" clean -fd dist', 'python3 -c "import shutil, sys; shutil.rmtree(sys.argv[1])" dist',
      `python3 - <<'EOF'\nimport glob, os\nfor p in glob.glob('*.log'): os.remove(p)\nEOF`, "echo 'import os; os.remove(x)' | python3",
      `python3 -c "from pathlib import Path; (Path('a') / b).unlink()"`, `python3 -c "import os; os.system('rm -rf ' + d)"`,
      `node -e "require('fs').rmSync(process.env.D, { recursive: true })"`, `bun -e 'await Bun.file("a" + b).delete()'`,
      // Nobody can tell which function that is.
      'clean() { rm *.log; }; "$DO"', 'trap \'cd "$Y"; rm a.log\' EXIT; cd "$X"; ls',
      "perl -e 'unlink glob(\"*.log\")'", "ruby -e 'Dir[\"*.log\"].each { |f| File.delete(f) }'", "bash <<'EOF'\nrm *.log\nEOF",
      // A shell carries out the lines before a quote that is never closed, and all of a long command.
      'rm -rf *\necho "it is', `${'echo a\n'.repeat(5_000)}rm -rf *`, `python3 -c "import os\n${'os.remove(\'a\')\n'.repeat(1_200)}os.remove(x)"`,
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
    const many = Array.from({ length: 1_000 }, (_, i) => `${i}.log`);
    for (const [command, paths] of [
      ['rm -rf dist', [join(project, 'dist')]],
      ['rm -rf ~/x', [join(realpathSync(homedir()), 'x')]],
      [`rm "~/x" '$HOME/x'`, [join(project, '~/x'), join(project, '$HOME/x')]],
      ['git -C ~/x rm a.log; git --work-tree=app clean -fd dist', [join(realpathSync(homedir()), 'x/a.log'), join(project, 'app/dist')]],
      ['cd app; rm "a b.txt" ../c.txt', [join(project, 'app/a b.txt'), join(project, 'c.txt')]],
      ["rm 'app/[id].tsx'", [join(project, 'app/[id].tsx')]],
      ['rm link/file', [join(project, 'real/file')]],
      ['rm link', [join(project, 'link')]],
      ["ssh host 'cd /srv && rm -rf dist'", ['host:/srv/dist']],
      ['git clean -fdx dist', [join(project, 'dist')]],
      ['git worktree remove app', [join(project, 'app')]],
      [`cd app && python3 - <<'EOF'\nimport os\nos.remove('a.log')  # not os.remove(x)\nEOF`, [join(project, 'app/a.log')]],
      [`node -e "const { rmSync } = require('fs'); rmSync('a'); new Map().delete(k)"`, [join(project, 'a')]],
      [`node -pe "require('fs').rmSync('a')"; node -p -e "require('fs').rmSync('b')"`, [join(project, 'a'), join(project, 'b')]],
      ["trap 'rm a.log' EXIT; cd app; echo done", [join(project, 'app/a.log')]],
      ['clean() { rm a.log; }; cd app; clean', [join(project, 'app/a.log')]],
      [many.map((name) => `rm ${name}`).join('\n'), many.map((name) => join(project, name))],
    ] as const) {
      const decision = await judge(gate, command, 'just-vibes');
      expect(decision, command).toMatchObject({ action: 'allow', deletes: paths });
    }
    // A clean-up runs in the folder of the end. Where nobody can name that, no path is shown, not one in another folder.
    for (const command of ['trap "rm a.log" EXIT; cd "$X"; ls', "cd \"$X\"; bash <<'EOF'\nrm a.log\nEOF", 'ls *', 'clean() { rm *.log; }; echo done', 'cp dist/* out/', 'bun run clean', 'git rm --cached *.txt', 'git clean -ndx', 'git worktree remove --force "$WT"', 'git worktree remove -f wt-1', 'git commit -m "drop rm -rf $X"']) {
      const decision = await judge(gate, command, 'just-vibes');
      expect(decision.action, command).toBe('allow');
      expect(decision).not.toHaveProperty('deletes');
    }
  });

  test('code never starts a deletion of the whole system or the home folder', async () => {
    const gate = new PolicyGate();
    const python = (code: string): string => `python3 - <<'EOF'\nimport os, subprocess\n${code}\nEOF`;
    for (const code of [
      'subprocess.run("rm -rf /", shell=True)', 'subprocess.call(["rm", "-rf", "/"])', 'subprocess.Popen(["rm", "-rf", os.path.expanduser("~")])',
      'command = [\n  "rm", "-rf",\n  "/",\n]\nsubprocess.check_output(command)',
    ]) expect((await judge(gate, python(code), 'yolo')).reason, code).toStartWith('This is never run');
    for (const code of [
      'subprocess.run(["echo", "rm -rf /"])', '# subprocess.run(["rm", "-rf", "/"])\nsubprocess.run(["rm", "-rf", "/tmp/x"])', 'subprocess.run(["grep", "-rn", "rm -rf /", "."])',
    ]) expect((await judge(gate, python(code), 'yolo')).action, code).toBe('allow');
  });

  test('a link with a backslash in its name leads where it leads', async () => {
    const gate = new PolicyGate();
    expect(await judge(gate, "rm -rf 'to\\home/'", 'yolo')).toMatchObject({ action: 'deny' });
    expect(await judge(gate, "rm 'to\\home/x'", 'just-vibes')).toMatchObject({ action: 'allow', deletes: [join(realpathSync(homedir()), 'x')] });
  });
});
