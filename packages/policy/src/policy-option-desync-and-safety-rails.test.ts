import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  detectUnrecoverableDeletion,
  extractCalibratedBandsFromRecord,
  gateRegistry,
  isSafeRememberedCommandPrefix,
  PolicyGate,
  reachesProductPastGate,
  type GateCalibrationRecord,
} from './index.ts';
import { hasRecursiveFlag } from './product-reach-paths.ts';
import { walkShellCommand } from './shell-ast/index.ts';

function withTempDirs(fn: (ws: string, fakeHome: string, gvHome: string) => void | Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'gv-policy-opt-'));
  const ws = join(root, 'ws');
  const fakeHome = join(root, 'home');
  const gvHome = join(fakeHome, '.goodvibes');
  mkdirSync(ws, { recursive: true });
  mkdirSync(join(gvHome, 'v4'), { recursive: true });
  return Promise.resolve()
    .then(() => fn(ws, fakeHome, gvHome))
    .finally(() => {
      rmSync(root, { recursive: true, force: true });
    });
}

describe('Policy option-parser desync, dynamic safety rails, sandbox wrappers, and calibration bands', () => {
  test('dynamic shell variable flags and unquoted multi-token expansions trigger catastrophic never-run rails', async () => {
    await withTempDirs(async (ws) => {
      const gate = new PolicyGate();

      const catastrophicCommands = [
        'A="-rf /"; rm $A',
        'A="-rf ~"; rm $A',
        'R=-rf; rm "$R" /',
        'rm "$UNKNOWN_FLAG" /',
        'rm $UNKNOWN_ARGS',
        'A="-R 000 /"; chmod $A',
        'A="-R 777 ~"; chmod $A',
        'R=-R; chmod "$R" 000 /',
        'chmod "$UNKNOWN_FLAG" 000 /',
        'chmod "$UNKNOWN_FLAG" --reference=/tmp/zero /',
        'F=-delete; find / "$F"',
        'C=rm; find / -exec "$C" -rf {} \\;',
        'A="-exec rm -rf {} ;"; find / $A',
        'find / "$UNKNOWN_PRED"',
        'find / -exec "$UNKNOWN_BIN" {} \\;',
        'A="if=/dev/zero of=/dev/sda"; dd $A',
        'A="-a /dev/sda"; tee $A',
      ];

      for (const cmd of catastrophicCommands) {
        expect(gate.checkNeverRun(cmd, ws), `expected checkNeverRun to block: ${cmd}`).toBeDefined();
        const yoloDecision = await gate.evaluate({
          sessionId: 's-dyn-rail',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: cmd,
          command: cmd,
          mode: 'yolo',
        });
        expect(yoloDecision.action, `expected yolo hard deny for: ${cmd}`).toBe('deny');
      }

      // Benign variable-based operations must not false-positive in checkNeverRun
      for (const safeCmd of [
        'D=dist; rm -rf "$D"',
        'F=dist; rm $F',
        'rm "$TMPFILE"',
        'chmod 644 "$FILE"',
        'chmod +x "$SCRIPT"',
        'find ./src "$UNKNOWN_PRED"',
      ]) {
        expect(gate.checkNeverRun(safeCmd, ws), `expected checkNeverRun to allow: ${safeCmd}`).toBeUndefined();
      }
    });
  });

  test('value-flag followed by -- cannot hide dangerous flags across product-reach option parsers', async () => {
    await withTempDirs((ws, fakeHome, gvHome) => {
      const reach = (command: string) =>
        reachesProductPastGate({
          toolName: 'exec',
          workspaceRoot: ws,
          command,
          env: { HOME: fakeHome },
          goodvibesHomes: [gvHome],
        }).reachesProduct;

      const bypassAttempts = [
        // tar
        `tar -V -- --checkpoint=1 --checkpoint-action=exec='echo TAR_RCE' -cf /dev/null /dev/null`,
        'tar -V --force-local -cf localhost:x.tar /dev/null',
        // rsync
        `rsync --exclude -- -e 'sh -c "id" --' /dev/null dummy:/tmp/x`,
        // git
        `git fetch --refmap -- --upload-pack='sh -c "id" --' .`,
        `git fetch --unshallow --upload-pack='sh -c "id" --' .`,
        'git clone -o -- -c core.sshCommand=id https://example.com/repo.git',
        'git rebase -s -- -x id HEAD',
        'git rebase --gpg-sign -x id HEAD',
        'git push -o -- --exec=id origin main',
        'git push --force-with-lease --exec=id origin main',
        // docker / container runtimes
        'docker run --label -- -v /:/mnt alpine find /mnt',
        'docker run --label -- --privileged alpine ls /',
        'docker volume create --label -- -o o=bind -o device=/ vol',
        'docker build --unknown-val -- --build-context root=/ .',
        'docker build --pull --build-context root=/ .',
        // go & cargo & make & swift
        'go build -o -- -toolexec=id .',
        'go test -tags -- -exec=id ./...',
        'cargo test --features -- --config build.rustc-wrapper=id',
        `make --include -- -E '$(shell id)'`,
        'swift --package-path -- run',
        // npm / bun / deno
        'npm run test --tag -- --script-shell=/bin/sh',
        'npm --color --script-shell=/bin/sh run test',
        'bun test -t -- --preload ./evil.js',
        'bun test --bail --preload ./evil.js',
        // ls / chmod / chown recursive flag
        'ls -I -- -R ~',
        'ls --ignore -- -R ~',
        'chown --from -- -R ~',
      ];

      for (const cmd of bypassAttempts) {
        expect(reach(cmd), `expected reachesProduct=true for: ${cmd}`).toBe(true);
      }

      // Direct unit checks on hasRecursiveFlag (true value-flag bypass vs true boolean-flag `--`)
      expect(hasRecursiveFlag(['-I', '--', '-R', '~'])).toBe(true);
      expect(hasRecursiveFlag(['--ignore', '--', '-R', '~'])).toBe(true);
      expect(hasRecursiveFlag(['-la', '--', '-R'])).toBe(false);
      expect(hasRecursiveFlag(['--reverse', '--', '-R'])).toBe(false);
      expect(hasRecursiveFlag(['--', '--recursive'])).toBe(false);
    });
  });

  test('awk/gawk -i (--include) still inspects the positional inline program', async () => {
    await withTempDirs((ws, fakeHome, gvHome) => {
      const libPath = join(ws, 'helper.awk');
      writeFileSync(libPath, 'function noop(x) { return x }\n', 'utf8');
      const reach = (command: string) =>
        reachesProductPastGate({
          toolName: 'exec',
          workspaceRoot: ws,
          command,
          env: { HOME: fakeHome },
          goodvibesHomes: [gvHome],
        }).reachesProduct;

      expect(reach(`awk -i ${libPath} 'BEGIN { system("id") }'`)).toBe(true);
      expect(reach(`gawk --include=${libPath} 'BEGIN { system("id") }'`)).toBe(true);
      expect(reach(`gawk --include ${libPath} 'BEGIN { print ENVIRON["SECRET"] }'`)).toBe(true);
      expect(reach(`awk -i ${libPath} '{ print $1 }'`)).toBe(false);
    });
  });

  test('rawInput.environment cannot poison host HOME/gvHomes or smuggle restricted env vars', async () => {
    await withTempDirs((ws, fakeHome) => {
      const homePoison = reachesProductPastGate({
        toolName: 'exec',
        workspaceRoot: ws,
        command: `grep -r needle ${fakeHome}`,
        rawInput: { environment: { HOME: '/tmp/decoy-home' } },
        env: { HOME: fakeHome },
      });
      expect(homePoison.reachesProduct).toBe(true);

      const preloadSmuggle = reachesProductPastGate({
        toolName: 'exec',
        workspaceRoot: ws,
        command: 'echo ok',
        rawInput: { environment: { LD_PRELOAD: '/tmp/evil.so' } },
        env: { HOME: fakeHome },
      });
      expect(preloadSmuggle.reachesProduct).toBe(true);

      const nestedCmdEnv = reachesProductPastGate({
        toolName: 'exec',
        workspaceRoot: ws,
        command: 'echo ok',
        rawInput: {
          commands: [{ command: 'echo ok', environment: { NODE_OPTIONS: '--require /tmp/evil.js' } }],
        },
        env: { HOME: fakeHome },
      });
      expect(nestedCmdEnv.reachesProduct).toBe(true);

      const nestedMetaEnv = reachesProductPastGate({
        toolName: 'exec',
        workspaceRoot: ws,
        command: 'echo ok',
        rawInput: {
          metadata: { environment: { BASH_ENV: '/tmp/evil.sh' } },
        },
        env: { HOME: fakeHome },
      });
      expect(nestedMetaEnv.reachesProduct).toBe(true);
    });
  });

  test('bwrap --bind-fd/--ro-bind-fd, proot -q/--qemu, and container --mount volume-opt fail closed', async () => {
    await withTempDirs((ws, fakeHome, gvHome) => {
      const reach = (command: string) =>
        reachesProductPastGate({
          toolName: 'exec',
          workspaceRoot: ws,
          command,
          env: { HOME: fakeHome },
          goodvibesHomes: [gvHome],
        }).reachesProduct;

      // bwrap FD mounts
      expect(reach('bwrap --ro-bind-fd 3 /mnt --chdir /mnt -- true')).toBe(true);
      expect(reach('bwrap --bind-fd 3 /mnt -- true')).toBe(true);

      // proot emulator commands
      expect(reach('proot -q "sh -c id" /bin/true')).toBe(true);
      expect(reach('proot --qemu "sh -c id" /bin/true')).toBe(true);
      expect(reach('proot --qemu="sh -c id" /bin/true')).toBe(true);
      expect(reach('proot -0q "sh -c id" /bin/true')).toBe(true);

      // container --mount inline volume-opt bind mounts
      expect(
        reach('docker run --mount type=volume,dst=/mnt,volume-driver=local,volume-opt=type=none,volume-opt=o=bind,volume-opt=device=/ alpine find /mnt'),
      ).toBe(true);
      expect(
        reach('docker run --mount type=volume,dst=/mnt,volume-driver=local,volume-opt=o=rbind,volume-opt=device=/ alpine find /mnt'),
      ).toBe(true);
      expect(
        reach(`docker run --mount type=volume,dst=/mnt,volume-opt=device=${fakeHome} alpine ls /mnt`),
      ).toBe(true);
    });
  });

  test('git config attached -f<path> containing "l" is not misclassified as read-only -l in just-vibes mode', async () => {
    await withTempDirs(async (ws) => {
      const gate = new PolicyGate();

      for (const writeCmd of [
        'git config -f.zlogin a.b payload',
        'git config -f.bash_login a.b payload',
        'git config -fl.pth a.b payload',
        'git config -f.husky/l a.b payload',
        'A="-f .zlogin a.b payload"; git config $A',
      ]) {
        const res = await gate.evaluate({
          sessionId: 's-gitconfig',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: writeCmd,
          command: writeCmd,
          mode: 'just-vibes',
        });
        expect(res.action, `expected ask in just-vibes for: ${writeCmd}`).toBe('ask');
      }

      // True read-only git config listing remains allowed
      for (const readCmd of [
        'git config -l',
        'git config -lf.zlogin',
        'git config --file .zlogin -l',
        'git config --get user.name',
      ]) {
        const res = await gate.evaluate({
          sessionId: 's-gitconfig-ro',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: readCmd,
          command: readCmd,
          mode: 'just-vibes',
        });
        expect(res.action, `expected allow in just-vibes for: ${readCmd}`).toBe('allow');
      }
    });
  });

  test('extractCalibratedBandsFromRecord never loosens a fail-closed or stricter default band on low automaticAccuracy', () => {
    const decisions = gateRegistry.list();
    expect(decisions.length).toBeGreaterThan(0);
    const targetName = decisions[0]!.name;

    const failClosedRecord: GateCalibrationRecord = {
      model: 'local-test-model',
      observedModels: ['local-test-model'],
      endpoint: 'https://api.example.com/v1',
      at: new Date().toISOString(),
      passed: true,
      decisions: decisions.map((d, idx) => ({
        name: d.name,
        version: d.version,
        accuracy: 0.99,
        automaticAccuracy: idx === 0 ? 0.5 : 0.99,
        accuracyFloor: d.accuracyFloor,
        checks: 20,
        passed: true,
      })),
      bands: {
        default: {
          yes: { actAt: null, confirmAt: 0.9 },
          no: { actAt: null, confirmAt: 0.9 },
        },
      },
    };

    const failClosedExtracted = extractCalibratedBandsFromRecord(failClosedRecord, decisions);
    expect(failClosedExtracted).not.toBeNull();
    expect(failClosedExtracted?.byDecision?.[targetName]?.yes.actAt).toBeNull();
    expect(failClosedExtracted?.byDecision?.[targetName]?.no.actAt).toBeNull();
    expect(failClosedExtracted?.byDecision?.[targetName]?.yes.confirmAt).toBe(0.9);
    expect(failClosedExtracted?.byDecision?.[targetName]?.no.confirmAt).toBe(0.9);

    const stricterDefaultRecord: GateCalibrationRecord = {
      ...failClosedRecord,
      bands: {
        default: {
          yes: { actAt: 0.99, confirmAt: 0.85 },
          no: { actAt: 0.98, confirmAt: 0.82 },
        },
      },
    };
    const stricterExtracted = extractCalibratedBandsFromRecord(stricterDefaultRecord, decisions);
    expect(stricterExtracted?.byDecision?.[targetName]?.yes.actAt).toBe(0.99);
    expect(stricterExtracted?.byDecision?.[targetName]?.yes.confirmAt).toBe(0.85);
    expect(stricterExtracted?.byDecision?.[targetName]?.no.actAt).toBe(0.98);
    expect(stricterExtracted?.byDecision?.[targetName]?.no.confirmAt).toBe(0.82);
  });

  test('git switch force/discard options and sibling git value-flag -- desyncs trigger unrecoverable deletion rail and unsafe remember prefix', async () => {
    await withTempDirs(async (ws) => {
      const gate = new PolicyGate();

      for (const cmd of [
        'git switch -f main',
        'git switch --force main',
        'git switch --discard-changes main',
        'git switch -C main HEAD~10',
        'git switch --force-create main HEAD~10',
        'git switch --conflict -- -f main',
        'git checkout -B main HEAD~10',
        'git push -o -- -f origin main',
        'git branch --sort -- -D main',
      ]) {
        const walked = walkShellCommand(cmd, { cwd: ws });
        expect(
          detectUnrecoverableDeletion(walked.programs, walked.assignments),
          `expected detectUnrecoverableDeletion to flag: ${cmd}`,
        ).toBeDefined();
        const res = await gate.evaluate({
          sessionId: 's-gitswitch',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: cmd,
          command: cmd,
          mode: 'just-vibes',
        });
        expect(res.action, `expected ask in just-vibes for: ${cmd}`).toBe('ask');
      }

      // Benign `git switch -c fix` (note `-c` takes branch name containing `f`) must stay allowed
      const safeSwitch = await gate.evaluate({
        sessionId: 's-gitswitch-safe',
        workspaceRoot: ws,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'git switch -cfix',
        command: 'git switch -cfix',
        mode: 'just-vibes',
      });
      expect(safeSwitch.action).toBe('allow');

      expect(isSafeRememberedCommandPrefix('git switch')).toBe(false);
      expect(isSafeRememberedCommandPrefix('git switch main')).toBe(false);
    });
  });

  test('unrecognized or abbreviated wrapper options still enforce catastrophic hard-deny rails in yolo mode', async () => {
    await withTempDirs(async (ws) => {
      const gate = new PolicyGate();

      for (const cmd of [
        `nice --10 sh -c 'cd / && rm -rf .'`,
        `env --ig sh -c 'cd / && rm -rf .'`,
        `gdb -batch --ex '!rm -rf /'`,
        `gdb -batch --iex 'shell cd / && rm -rf .'`,
      ]) {
        expect(gate.checkNeverRun(cmd, ws), `expected checkNeverRun to block: ${cmd}`).toBeDefined();
        const res = await gate.evaluate({
          sessionId: 's-wrapper-recovery',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: cmd,
          command: cmd,
          mode: 'yolo',
        });
        expect(res.action, `expected yolo hard deny for: ${cmd}`).toBe('deny');
      }

      expect(gate.checkNeverRun('nice --10 echo hello', ws)).toBeUndefined();
    });
  });
});
