import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PolicyGate } from './index.ts';

describe("the user's own never-run entries", () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'gv-never-run-')));
  afterAll(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(join(project, 'build.sh'), '#!/bin/bash\nmkdir -p out # no sudo\necho "sudo is not needed"\n');
  writeFileSync(join(project, 'install.sh'), '#!/bin/bash\necho "sudo comes now"\nsudo ls\n');
  writeFileSync(join(project, 'build.py'), '# no sudo\nprint("sudo is not needed")\n');
  const isRefused = async (entry: string, command: string): Promise<boolean> => {
    const gate = new PolicyGate({ neverRunPatterns: [{ id: 'n1', pattern: entry, label: entry }] });
    const { action } = await gate.evaluate({
      sessionId: 's1', workspaceRoot: project, toolName: 'exec', riskClass: 'exec', summary: 'x', mode: 'just-vibes', turnInputParty: { party: 'owner' }, command, rawInput: { command },
    });
    return action === 'deny';
  };

  test.each([
    ['sudo', 'echo "sudo is not needed"'],
    ['sudo', 'make || { echo "failed without sudo" >&2; exit 1; } # no sudo'],
    ['sudo', 'bash build.sh'],
    ['sudo', 'python3 build.py 2>&1 | tail -5'],
    ['npm publish', 'git commit -m "Say how npm publish works"'],
    ['npm publish', 'grep -rn "npm publish" docs'],
  ])('%s: lets %j run', async (entry, command) => {
    expect(await isRefused(entry, command)).toBe(false);
  });

  test.each([
    ['sudo', 'echo "sudo is needed"; sudo ls'],
    ['sudo', 'echo "sudo ls" | bash'],
    ['sudo', 'echo "sudo ls" > run.txt; bash run.txt'],
    ['sudo', 'bash install.sh'],
    ['sudo', 'python3 build.py | sh'],
    ['sudo', 'python3 build.py > run.sh'],
    ['prod', `curl -d '{"env":"prod"}' https://example.com/deploy`],
    ['prod', 'echo prod | tee env.txt'],
    ['drop database', 'echo "drop database x" | psql'],
    ['git commit -m WIP', 'git commit -m WIP'],
  ])('%s: refuses %j', async (entry, command) => {
    expect(await isRefused(entry, command)).toBe(true);
  });
});
