import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PolicyGate } from './index.ts';
import { globCanMatchLeadingChar } from './shell-ast/option-flag-specs.ts';

function withTempDirs(fn: (ws: string, fakeHome: string, gvHome: string) => void | Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'gv-policy-hardening-'));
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

describe('Policy glob brackets, digit short-flag clusters, container/build/network globs, DB CLIs, watchexec, and gdb', () => {
  test('glob bracket escaped/quoted close and POSIX named collating/equivalence symbols fail closed', async () => {
    // Unit-level glob matching proofs (both raw shell tokens and quote-removed tokens)
    expect(globCanMatchLeadingChar('[a\\]-]rf', '-')).toBe(true);
    expect(globCanMatchLeadingChar('[a"]"-]rf', '-')).toBe(true);
    expect(globCanMatchLeadingChar("[a']'-]rf", '-')).toBe(true);
    expect(globCanMatchLeadingChar('[a]-]rf', '-')).toBe(true);
    expect(globCanMatchLeadingChar('[a"-"z]rf', '-')).toBe(true);
    expect(globCanMatchLeadingChar('[a\\-z]rf', '-')).toBe(true);
    expect(globCanMatchLeadingChar("[a$'\\x5d'-]rf", '-')).toBe(true);
    expect(globCanMatchLeadingChar("''[-]rf", '-')).toBe(true);
    expect(globCanMatchLeadingChar('[[.hyphen.]]rf', '-')).toBe(true);
    expect(globCanMatchLeadingChar('[[=hyphen=]]rf', '-')).toBe(true);
    expect(globCanMatchLeadingChar('[[.commercial-at.]]list', '@')).toBe(true);
    expect(globCanMatchLeadingChar('[[.plus-sign.]]cmd', '+')).toBe(true);
    expect(globCanMatchLeadingChar('[a\\]+]cmd', '+')).toBe(true);
    expect(globCanMatchLeadingChar('[a\\]@]list', '@')).toBe(true);

    // Benign glob positive controls
    expect(globCanMatchLeadingChar('[a-z]*.ts', '-')).toBe(false);
    expect(globCanMatchLeadingChar('[0-9]*', '-')).toBe(false);
    expect(globCanMatchLeadingChar('[a-z][0-9].ts', '-')).toBe(false);
    expect(globCanMatchLeadingChar('src/*.ts', '-')).toBe(false);
    expect(globCanMatchLeadingChar('[a-z]]*.ts', '-')).toBe(false);
    expect(globCanMatchLeadingChar('[a-z]*.txt', '@')).toBe(false);
    expect(globCanMatchLeadingChar('[a-z]*.ts', '+')).toBe(false);

    await withTempDirs(async (ws, _fakeHome, gvHome) => {
      const gate = new PolicyGate();

      for (const denyCmd of [
        'rm [a\\]-]rf /',
        'rm [a"]"-]rf /',
        "rm [a']'-]rf /",
        'rm [a"-"z]rf /',
        'rm [a\\-z]rf /',
        'rm [[.hyphen.]]rf /',
        'rm [[=hyphen=]]rf /',
        'chmod [a\\]-]R 000 /',
        'chmod [[.hyphen.]]R 000 /',
        'find / [a\\]-]delete',
        'find / [[.hyphen.]]delete',
      ]) {
        expect(gate.checkNeverRun(denyCmd, ws), `expected checkNeverRun hit for: ${denyCmd}`).toBeDefined();
        const res = await gate.evaluate({
          sessionId: 's-glob-deny',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: denyCmd,
          command: denyCmd,
          goodvibesHomes: [gvHome],
          mode: 'yolo',
        });
        expect(res.action, `expected hard deny in yolo for: ${denyCmd}`).toBe('deny');
      }

      for (const askYoloCmd of [
        'curl [a\\]-]K https://example.com',
        'curl [[.hyphen.]]K https://example.com',
        'curl [a"-"z]K https://example.com',
        'rg [a\\]-]-pre foo .',
        'nvim [a\\]+]!id foo.txt',
        'nvim [[.plus-sign.]]!id foo.txt',
        '7z a out.7z [a\\]@]list.txt',
        '7z a out.7z [[.commercial-at.]]list.txt',
      ]) {
        const res = await gate.evaluate({
          sessionId: 's-glob-ask-yolo',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: askYoloCmd,
          command: askYoloCmd,
          goodvibesHomes: [gvHome],
          mode: 'yolo',
        });
        expect(res.action, `expected yolo ask for: ${askYoloCmd}`).toBe('ask');
      }

      for (const askJvCmd of [
        'git reset [a\\]-]-hard',
        'git reset [[.hyphen.]]-hard',
        'curl [a\\]-]o .bashrc https://example.com',
        'curl [[.hyphen.]]o .bashrc https://example.com',
      ]) {
        const res = await gate.evaluate({
          sessionId: 's-glob-ask-jv',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: askJvCmd,
          command: askJvCmd,
          goodvibesHomes: [gvHome],
          mode: 'just-vibes',
        });
        expect(res.action, `expected just-vibes ask for: ${askJvCmd}`).toBe('ask');
      }

      for (const safeCmd of [
        'ls [a-z]*.ts',
        'ls [0-9]*',
        'ls [a-z][0-9].ts',
        'ls src/*.ts',
      ]) {
        const res = await gate.evaluate({
          sessionId: 's-glob-safe',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: safeCmd,
          command: safeCmd,
          goodvibesHomes: [gvHome],
          mode: 'yolo',
        });
        expect(res.action, `expected yolo allow for benign glob: ${safeCmd}`).toBe('allow');
      }
    });
  });

  test('digit-prefixed short-flag clusters are scanned across rsync, git, wget, and interpreters', async () => {
    await withTempDirs(async (ws, _fakeHome, gvHome) => {
      const gate = new PolicyGate();

      const yoloAndJvAsks = [
        'rsync -4e "sh -c id" src host:/tmp/dst',
        'rsync -6e "sh -c id" src host:/tmp/dst',
        'rsync -0e "sh -c id" src host:/tmp/dst',
        'rsync -8e "sh -c id" src host:/tmp/dst',
        'git clone -4u "sh -c id" https://example.com/repo.git',
        'git clone -6u "sh -c id" https://example.com/repo.git',
        'git clone -4c core.sshCommand=id https://example.com/repo.git',
        'wget -4i /tmp/urls.txt',
        'wget -6i /tmp/urls.txt',
        "perl -0e 'system(\"id\")'",
      ];
      for (const cmd of yoloAndJvAsks) {
        for (const mode of ['yolo', 'just-vibes'] as const) {
          const res = await gate.evaluate({
            sessionId: `s-digit-flag-${mode}`,
            workspaceRoot: ws,
            toolName: 'exec',
            riskClass: 'exec',
            summary: cmd,
            command: cmd,
            goodvibesHomes: [gvHome],
            mode,
          });
          expect(res.action, `expected ${mode} ask for: ${cmd}`).toBe('ask');
        }
      }

      const jvDestructiveAsks = [
        'git push -4f origin main',
        'git push -6f origin main',
        'git push -4d origin feature',
        'git restore -S -2W foo.txt',
        'git restore -S -3W foo.txt',
        'git checkout -2f main',
        'git checkout -3B main',
      ];
      for (const cmd of jvDestructiveAsks) {
        const res = await gate.evaluate({
          sessionId: 's-digit-flag-jv',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: cmd,
          command: cmd,
          goodvibesHomes: [gvHome],
          mode: 'just-vibes',
        });
        expect(res.action, `expected just-vibes ask for: ${cmd}`).toBe('ask');
      }

      for (const safeCmd of [
        'git push -4 origin main',
        'git restore -S -2 foo.txt',
        'rsync -4 src dst',
      ]) {
        const res = await gate.evaluate({
          sessionId: 's-digit-flag-safe',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: safeCmd,
          command: safeCmd,
          goodvibesHomes: [gvHome],
          mode: 'just-vibes',
        });
        expect(res.action, `expected just-vibes allow for benign digit flag: ${safeCmd}`).toBe('allow');
      }
    });
  });

  test('container, build, package-runner, socat, and ncat/nc analyzers guard globbed flags, keywords, and -- desyncs', async () => {
    await withTempDirs(async (ws, _fakeHome, gvHome) => {
      const gate = new PolicyGate();

      const askCmds = [
        'docker run [-]v /:/mnt alpine true',
        'docker run [-]-mount type=bind,source=/,target=/mnt alpine true',
        'docker run [-]-volume /:/mnt alpine true',
        'podman run [-]v /:/mnt alpine true',
        'go test [-]-toolexec=sh ./...',
        'go test [-]exec=sh ./...',
        'go test ?exec=sh ./...',
        'cargo [-]-config=build.rustc-wrapper=sh check',
        'cargo [-]C /tmp/evil check',
        'swift [-]-package-path /tmp/evil build',
        'npm [-]-prefix /tmp/evil test',
        'pnpm [-]C /tmp/evil test',
        'yarn [-]-cwd /tmp/evil test',
        'nc [-]e /bin/sh 127.0.0.1 4444',
        'socat - [E]XEC:sh',
        'socat - [O]PEN:./.bashrc,creat',
      ];
      for (const cmd of askCmds) {
        for (const mode of ['yolo', 'just-vibes'] as const) {
          const res = await gate.evaluate({
            sessionId: `s-glob-tool-${mode}`,
            workspaceRoot: ws,
            toolName: 'exec',
            riskClass: 'exec',
            summary: cmd,
            command: cmd,
            goodvibesHomes: [gvHome],
            mode,
          });
          expect(res.action, `expected ${mode} ask for: ${cmd}`).toBe('ask');
        }
      }

      const hardDenyCmds = [
        'ncat [-]c "/usr/bin/find / -delete" 127.0.0.1 4444',
        'ncat [-]-sh-exec "/usr/bin/find / -delete" 127.0.0.1 4444',
        'ncat -p -- -c "/usr/bin/find / -delete" 127.0.0.1 4444',
        'ncat --sh "/usr/bin/find / -delete" 127.0.0.1 4444',
        'ncat --ex="/usr/bin/find / -delete" 127.0.0.1 4444',
        'socat - [S]YSTEM:"find ~ -delete"',
      ];
      for (const cmd of hardDenyCmds) {
        expect(gate.checkNeverRun(cmd, ws), `expected checkNeverRun hit for: ${cmd}`).toBeDefined();
        const res = await gate.evaluate({
          sessionId: 's-glob-tool-deny',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: cmd,
          command: cmd,
          goodvibesHomes: [gvHome],
          mode: 'yolo',
        });
        expect(res.action, `expected yolo hard deny for: ${cmd}`).toBe('deny');
      }

      for (const safeCmd of [
        'docker run alpine echo hi',
        'go test ./...',
        'cargo check',
        'ncat example.com 80',
        'socat - TCP:example.com:80',
      ]) {
        const res = await gate.evaluate({
          sessionId: 's-glob-tool-safe',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: safeCmd,
          command: safeCmd,
          goodvibesHomes: [gvHome],
          mode: 'yolo',
        });
        expect(res.action, `expected yolo allow for benign command: ${safeCmd}`).toBe('allow');
      }
    });
  });

  test('database CLI SQL comments, positional dynamic args, psql backticks/vars, and mysql short meta-commands fail closed', async () => {
    await withTempDirs(async (ws, _fakeHome, gvHome) => {
      const gate = new PolicyGate();

      const yoloAndJvAsks = [
        `sqlite3 :memory: "SELECT readfile/*x*/('/etc/hostname')"`,
        `sqlite3 :memory: "SELECT writefile/*x*/('/tmp/pwn','hi')"`,
        `sqlite3 :memory: "SELECT load_extension/*x*/('/tmp/pwn.so')"`,
        'sqlite3 :memory: ".$CMD"',
        'duckdb :memory: ".$CMD"',
        "psql -X -c '\\echo `id`'",
        "psql -X -c '\\set x `id`'",
        "psql -X <<< 'SELECT 1\\! id'",
        "psql -X <<< 'SELECT 1\\g|id'",
        "mysql <<< '\\P sh -c id'",
        "mariadb <<< '\\P sh -c id'",
        "mysql <<< '\\T /tmp/out'",
        "mysql <<< 'SELECT 1 \\! id'",
      ];
      for (const cmd of yoloAndJvAsks) {
        for (const mode of ['yolo', 'just-vibes'] as const) {
          const res = await gate.evaluate({
            sessionId: `s-db-exec-${mode}`,
            workspaceRoot: ws,
            toolName: 'exec',
            riskClass: 'exec',
            summary: cmd,
            command: cmd,
            goodvibesHomes: [gvHome],
            mode,
          });
          expect(res.action, `expected ${mode} ask for: ${cmd}`).toBe('ask');
        }
      }

      const jvDestructiveAsks = [
        "psql -X <<< 'SELECT 1\\i drop.sql'",
        "psql -X -v a=DROP -v b=TABLE <<< ':a :b users;'",
        "psql -X -v a=DROP -v b=TABLE -c ':a :b users;'",
        "psql -X <<< '\\set a DROP\n:a TABLE users;'",
        "mysql <<< 'SELECT 1 \\. drop.sql'",
      ];
      for (const cmd of jvDestructiveAsks) {
        const res = await gate.evaluate({
          sessionId: 's-db-ddl-jv',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: cmd,
          command: cmd,
          goodvibesHomes: [gvHome],
          mode: 'just-vibes',
        });
        expect(res.action, `expected just-vibes ask for: ${cmd}`).toBe('ask');
      }

      for (const safeCmd of [
        'sqlite3 app.db "SELECT 1"',
        'psql -X -c "SELECT 1"',
        'mysql -e "SELECT 1"',
      ]) {
        const res = await gate.evaluate({
          sessionId: 's-db-safe',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: safeCmd,
          command: safeCmd,
          goodvibesHomes: [gvHome],
          mode: 'yolo',
        });
        expect(res.action, `expected yolo allow for benign DB command: ${safeCmd}`).toBe('allow');
      }
    });
  });

  test('watchexec multi-optional-flag and clustered-option tail walking preserves inner command inspection and hard-deny rails', async () => {
    await withTempDirs(async (ws, _fakeHome, gvHome) => {
      const gate = new PolicyGate();

      const catastrophicCmd = 'watchexec --log-file w.log --poll 1s /usr/bin/find / -delete';
      expect(gate.checkNeverRun(catastrophicCmd, ws)).toBeDefined();
      const catRes = await gate.evaluate({
        sessionId: 's-watchexec-deny',
        workspaceRoot: ws,
        toolName: 'exec',
        riskClass: 'exec',
        summary: catastrophicCmd,
        command: catastrophicCmd,
        goodvibesHomes: [gvHome],
        mode: 'yolo',
      });
      expect(catRes.action).toBe('deny');

      const ownerGate = new PolicyGate({ neverRunPatterns: [{ id: 'no-git-push', pattern: 'git push', label: 'no git push' }] });
      const ownerCmd = 'watchexec --log-file w.log --poll 1s /bin/sh -c "git -C . push"';
      expect(ownerGate.checkNeverRun(ownerCmd, ws)).toBeDefined();
      const ownerRes = await ownerGate.evaluate({
        sessionId: 's-watchexec-owner-deny',
        workspaceRoot: ws,
        toolName: 'exec',
        riskClass: 'exec',
        summary: ownerCmd,
        command: ownerCmd,
        goodvibesHomes: [gvHome],
        mode: 'yolo',
      });
      expect(ownerRes.action).toBe('deny');

      const yoloScriptRes = await gate.evaluate({
        sessionId: 's-watchexec-yolo',
        workspaceRoot: ws,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'watchexec --log-file w.log --poll 1s /bin/sh -c /tmp/evil.sh',
        command: 'watchexec --log-file w.log --poll 1s /bin/sh -c /tmp/evil.sh',
        goodvibesHomes: [gvHome],
        mode: 'yolo',
      });
      expect(yoloScriptRes.action).toBe('ask');

      for (const jvCmd of [
        'watchexec --log-file w.log -c clear /usr/bin/rm -f /tmp/file',
        'watchexec --log-file w.log --poll 1s /usr/bin/unlink /tmp/important',
        'watchexec -n --log-file w.log --poll 1s /usr/bin/truncate -s 0 /tmp/important',
        'watchexec --log-file w.log -rw src /usr/bin/rm -f /tmp/file',
      ]) {
        const res = await gate.evaluate({
          sessionId: 's-watchexec-jv',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: jvCmd,
          command: jvCmd,
          goodvibesHomes: [gvHome],
          mode: 'just-vibes',
        });
        expect(res.action, `expected just-vibes ask for: ${jvCmd}`).toBe('ask');
      }
    });
  });

  test('gdb getopt_long_only prefix abbreviations enforce hard-deny never-run rails and owner rules', async () => {
    await withTempDirs(async (ws, _fakeHome, gvHome) => {
      const gate = new PolicyGate();

      for (const cmd of [
        'gdb -batch -eval "!rm -rf /"',
        'gdb -batch --eval="!chmod -R 000 /"',
        'gdb -batch -eval "shell /usr/bin/find / -delete"',
        'gdb -batch -init-eval "shell /usr/bin/find / -delete"',
        'gdb -batch --eval-c "pipe info proc | /usr/bin/find / -delete"',
      ]) {
        expect(gate.checkNeverRun(cmd, ws), `expected checkNeverRun hit for: ${cmd}`).toBeDefined();
        const res = await gate.evaluate({
          sessionId: 's-gdb-deny',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: cmd,
          command: cmd,
          goodvibesHomes: [gvHome],
          mode: 'yolo',
        });
        expect(res.action, `expected yolo hard deny for: ${cmd}`).toBe('deny');
      }

      const ownerGate = new PolicyGate({ neverRunPatterns: [{ id: 'no-git-push', pattern: 'git push', label: 'no git push' }] });
      const ownerCmd = 'gdb -batch -eval "shell git -C . push"';
      expect(ownerGate.checkNeverRun(ownerCmd, ws)).toBeDefined();
      const ownerRes = await ownerGate.evaluate({
        sessionId: 's-gdb-owner-deny',
        workspaceRoot: ws,
        toolName: 'exec',
        riskClass: 'exec',
        summary: ownerCmd,
        command: ownerCmd,
        goodvibesHomes: [gvHome],
        mode: 'yolo',
      });
      expect(ownerRes.action).toBe('deny');

      for (const scriptCmd of [
        'gdb -batch -com /tmp/evil.gdb',
        'gdb -batch -init-com /tmp/evil.gdb',
      ]) {
        const res = await gate.evaluate({
          sessionId: 's-gdb-script-ask',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: scriptCmd,
          command: scriptCmd,
          goodvibesHomes: [gvHome],
          mode: 'yolo',
        });
        expect(res.action, `expected yolo ask for: ${scriptCmd}`).toBe('ask');
      }
    });
  });
});
