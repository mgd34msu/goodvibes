import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PolicyGate } from './index.ts';

describe('a rule that refuses a folder', () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'gv-refused-folder-')));
  afterAll(() => rmSync(project, { recursive: true, force: true }));
  mkdirSync(join(project, 'data/keep'), { recursive: true });
  mkdirSync(join(project, 'src'));
  writeFileSync(join(project, 'read.py'), 'import os\nBASE = os.path.dirname(os.path.abspath(__file__))\nprint(open(os.path.join(BASE, "data", "keep", "a.txt")).read())\n');
  writeFileSync(join(project, 'skip.py'), 'import os\nfor d, _, files in os.walk("src"):\n    if not d.startswith("data/keep"): print(files)\n');
  const gate = new PolicyGate({
    ruleStore: { load: () => [{ id: 'r1', scope: 'always', toolName: '*', pathPrefix: join(project, 'data/keep'), action: 'deny', createdAt: 1 }], save: () => {} },
  });
  const answerTo = async (call: { readonly command: string } | { readonly code: string }): Promise<string> => (await gate.evaluate({
    sessionId: 's1', workspaceRoot: project, toolName: 'code' in call ? 'python_ptc' : 'exec', riskClass: 'exec', summary: 'x', mode: 'just-vibes', turnInputParty: { party: 'owner' }, rawInput: call,
    ...('command' in call ? { command: call.command } : {}),
  })).action;

  test.each([
    { command: 'cat data/keep/a.txt' },
    { command: 'mv data old' },
    { command: 'python3 read.py' },
    { command: `node -e "require('fs').cpSync('data', '/tmp/x', { recursive: true })"` },
    { code: 'print(open("data/keep/a.txt").read())' },
    { code: 'print(open(f"data/keep/{input()}").read())' },
    { code: 'from pathlib import Path\nDATA = Path("data")\nprint((DATA / "keep" / "a.txt").read_text())' },
    { code: 'import shutil\nshutil.move("data", "old")' },
    { code: 'import subprocess\nsubprocess.run(["cat", "data/keep/a.txt"])' },
  ])('refuses %j', async (call) => {
    expect(await answerTo(call)).toBe('deny');
  });

  test.each([
    { command: 'ls data' },
    { command: 'rsync -a --exclude keep data/ /tmp/x' },
    { command: 'python3 skip.py' },
    { code: 'print("data".replace("data", "x"), "data/keep/a.txt")' },
    { code: 'import shutil\nshutil.move("src", "old")' },
  ])('says nothing of %j', async (call) => {
    expect(await answerTo(call)).toBe('allow');
  });
});
