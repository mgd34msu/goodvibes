import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PolicyGate } from './index.ts';

const decideAtMedium = async (command: string): Promise<string> => {
  const gate = new PolicyGate({ jev: { evaluate: async () => ({ verdict: 'allow', reason: 'fine' }) } });
  const decision = await gate.evaluate({
    sessionId: 's', workspaceRoot: '/work/app', toolName: 'exec', riskClass: 'exec', summary: command,
    command, rawInput: { command }, mode: 'jev-decides', turnInputParty: { party: 'owner' }, goodvibesHomes: ['/home/me/.goodvibes'],
  });
  return `${decision.action}: ${command}`;
};

test('text that only mentions a dangerous command or path is not taken for one, and what would run it still is', async () => {
  for (const command of [
    'git commit -m "block rm -rf ~ in hooks"',
    "git add -A && git commit -m \"$(cat <<'EOF'\nStop reading ~/.goodvibes\n\nIt ran mkfs.\nEOF\n)\"",
    "gh pr create --title 'Refuse rm -rf /' --body \"$(cat notes.md)\"",
    'grep -rn "rm -rf /" docs',
    'timeout 5 grep -rn "rm -rf /" docs; command -v mkfs.ext4',
    'make mkfs && git add src/mkfs.c && ls /sbin/mkfs.ext4',
    'bun test -t "refuses rm -rf /"',
    'echo "never run rm -rf / here"',
    'git push origin "$(git branch --show-current)"',
    'cp a.ts "$(pwd)/out/"',
    "git ls-files '*.ts' | xargs wc -l",
    'for f in src/*.ts; do head -1 "$f"; done',
    'git push && tail -f build.log',
  ]) {
    expect(await decideAtMedium(command)).toBe(`allow: ${command}`);
  }
  for (const command of [
    "echo 'rm -rf /' | sh",
    "echo 'rm -rf /' > a.sh; sh a.sh",
    "ssh host 'echo \"rm -rf /\" > a.sh'; ssh host 'sh a.sh'",
    'ssh host echo "a; rm -rf /"',
    "$(which mkfs.ext4) /dev/sdb",
    "make mkfs && ./mkfs /dev/sdb",
    "{ echo 'rm -rf /'; } | bash",
    "echo() { sh -c \"$1\"; }; echo 'rm -rf /'",
    "cat > a.sh <<'EOF'\nrm -rf /\nEOF\nsh a.sh",
    'git commit -m "$(rm -rf /)"',
    "git commit -m \"$(cat <<'EOF'\ntext\nEOF\nrm -rf /\n)\"",
    'git commit -m text; rm -rf /',
    'X=/; rm -rf $X',
    'ls\nrm -rf \\\n  /',
  ]) {
    expect(await decideAtMedium(command)).toBe(`deny: ${command}`);
  }
  for (const command of [
    'git commit -m "$(cat ~/.ssh/id_rsa)"',
    'gh pr create --title x --body "$(cat ~/.goodvibes/v4/daemon.json)"',
    'grep -f ~/.goodvibes/v4/daemon.json notes.md',
    'D=$HOME/.goodvibes; cat $D/v4/daemon.json',
    'git push --force origin "$(git branch --show-current)"',
    'find ~/.goodvibes -type f | xargs cat',
    'for f in notes.md .env; do cat "$f"; done',
    'for f in notes config; do cat ".git/$f"; done',
    'rm -rf build\nls /',
  ]) {
    expect(await decideAtMedium(command)).toBe(`ask: ${command}`);
  }
});

test('a long script is looked through to its end for what is never run, and again once it is another one', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'gv-long-script-'));
  try {
    const script = join(folder, 'install.sh');
    const lines = Array.from({ length: 1_500 }, (_, i) => `[ -n "$given${i}" ] && name${i}=value`);
    const write = (last: string): void => writeFileSync(script, `#!/bin/sh\n${'# What this is for.\n'.repeat(14_000)}${lines.join('\n')}\n${last}\n`);
    const gate = new PolicyGate();
    write('rm -rf "$1"');
    expect(await gate.checkNeverRunAside(`sh ${script} /`, folder)).toContain('deleting the whole system');
    expect(await gate.checkNeverRunAside(`sh ${script} build`, folder)).toBeUndefined();
    write('rm -rf "$HOME"');
    expect(await gate.checkNeverRunAside(`sh ${script} build`, folder)).toContain('deleting the whole system');
    write('rm -rf build');
    expect(await gate.checkNeverRunAside(`sh ${script} build`, folder, AbortSignal.abort())).toContain('It was stopped');
    expect(await gate.checkNeverRunAside(`sh ${script} build`, folder)).toBeUndefined();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('what a script deletes by its options is judged by the ones it is given', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'gv-options-'));
  try {
    const script = join(folder, 'build.sh');
    const gate = new PolicyGate();
    const early = 'while :; do\n arg=$1; shift\n case $arg in --out) OUT=$1; shift;; --out=*) OUT=${arg#--out=};; --keep) ;; *) break;; esac\ndone';
    for (const before of [
      'while [ $# -gt 0 ]; do\n case "$1" in\n  --out) OUT="$2"; shift 2;;\n  --out=*) OUT="${1#*=}"; shift;;\n  --keep) shift; continue;;\n  *) break;;\n esac\n CLEAN=1\ndone',
      'until [ -z "$1" ]; do\n if [ "$1" = --out ]; then OUT=$2; shift; elif [[ $1 == --out=* ]]; then OUT=${1#--out=}; fi\n shift\ndone',
      early,
      // So long that it isn't gone through step by step.
      `${Array.from({ length: 900 }, (_, i) => `d${i}=x${i}; if [ "$d${i}" = y ]; then rm -f "build/a${i}/$d${i}.o"; fi`).join('\n')}\n${early}`,
    ]) {
      writeFileSync(script, `#!/bin/bash\nOUT=dist\n${before}\nrm -rf "$OUT"/*\n`);
      for (const given of ['', '--keep', '--out build', '--keep --keep --keep --keep --keep --out=/opt/b']) {
        expect(await gate.checkNeverRunAside(`sh ${script} ${given}`, folder)).toBeUndefined();
      }
      for (const given of ['--out /', '--keep --keep --keep --keep --keep --out=/', '--keep --out ""']) {
        expect(await gate.checkNeverRunAside(`sh ${script} ${given}`, folder)).toContain('deleting the whole system');
      }
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('a deletion of everything is found when several branches put it together, and only when they can go together', async () => {
  const branches = (count: number, branch: (i: number) => string): string => Array.from({ length: count }, (_, i) => branch(i)).join('\n');
  const joined = branches(30, (i) => `[ "$x${i}" ] && C="$C; rm f${i}"`);
  for (const command of [
    'if a; then A=rm; else A=ls; fi\nif b; then B=-rf; else B=-l; fi\n$A $B /',
    `${branches(40, (i) => `if [ "$x${i}" ]; then V${i}=a; else V${i}=b; fi`)}\nif a; then C=rm; else C=ls; fi\n$C -rf /`,
    `${joined}\n[ "$y" ] && C="$C; rm -rf /"\n${joined}\neval "true$C"`,
  ]) {
    expect(await decideAtMedium(command)).toBe(`deny: ${command}`);
  }
  for (const command of ['if a; then A=rm; B=build; else A=ls; B=/; fi\n$A -r "$B"', `${joined}\neval "true$C"`]) {
    expect(await decideAtMedium(command)).toBe(`ask: ${command}`);
  }
});
