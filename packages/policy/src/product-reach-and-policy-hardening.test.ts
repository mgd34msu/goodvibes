import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JudgmentPort } from '@goodvibes/judgment';
import { PolicyGate, reachesProductPastGate } from './index.ts';
import { codeReachesProduct } from './product-reach-interpreters.ts';
import {
  buildShellAssignedVarMap,
  SHELL_GLOB_ONLY_RE,
  shellPathCandidateReachesHomes,
} from './product-reach-paths.ts';
import { extractArgPathCandidates } from './product-reach-rules.ts';
import {
  createClassicProtectedSourceOwner,
  createProtectedSourceOwner,
  type LocalSourceScreeningAuthority,
} from './taint/index.ts';

async function withTempWorkspace(prefix: string, fn: (ws: string, homeDir: string, gvHome: string) => Promise<void> | void): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const homeDir = join(root, 'home', 'alice');
  const gvHome = join(homeDir, '.goodvibes');
  const ws = join(root, 'work', 'repo');
  mkdirSync(join(gvHome, 'v4'), { recursive: true });
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(gvHome, 'v4', 'config.json'), '{}', 'utf8');
  writeFileSync(join(gvHome, 'v4', 'secrets.enc'), 'vault', 'utf8');
  writeFileSync(join(gvHome, 'v4', 'goodvibes.db'), 'db', 'utf8');
  try {
    await fn(ws, homeDir, gvHome);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('product-reach, never-run, commandPrefix, non-owner, ReDoS & source-screening hardening', () => {
  test('extglob operators are treated as glob metacharacters in product-reach path checks', async () => {
    await withTempWorkspace('gv-extglob-', (ws, homeDir, gvHome) => {
      expect(SHELL_GLOB_ONLY_RE.test('/home/alice/.goodvibe@(s)')).toBe(true);
      expect(SHELL_GLOB_ONLY_RE.test('/home/alice/.goodvibe+(s)')).toBe(true);
      expect(SHELL_GLOB_ONLY_RE.test('/home/alice/!(foo)')).toBe(true);

      expect(
        shellPathCandidateReachesHomes(`${homeDir}/.goodvibe@(s)`, ws, [gvHome], homeDir, false, false),
      ).toBe(true);
      expect(
        shellPathCandidateReachesHomes(`${homeDir}/!(other)/v4/config.json`, ws, [gvHome], homeDir, false, false),
      ).toBe(true);
      expect(
        shellPathCandidateReachesHomes(`${ws}/!(safe)/../.goodvibes`, ws, [gvHome], homeDir, false, false),
      ).toBe(true);
      // Benign non-reaching extglob in workspace stays clear
      expect(
        shellPathCandidateReachesHomes(`${ws}/src/@(a|b).ts`, ws, [gvHome], homeDir, false, false),
      ).toBe(false);
    });
  });

  test('GNU sed option permutation after positional filename fails closed in checkSedArgs', async () => {
    await withTempWorkspace('gv-sed-perm-', (ws, homeDir, gvHome) => {
      writeFileSync(join(ws, 'sample.txt'), 'hello\n', 'utf8');
      writeFileSync(join(ws, 'evil.sed'), 's/.*/echo PWNED/e\n', 'utf8');
      writeFileSync(join(ws, 'benign.sed'), 's/hello/world/g\n', 'utf8');
      const env = { HOME: homeDir };

      for (const cmd of [
        `sed ${join(ws, 'sample.txt')} -e 's/.*/echo PWNED/e'`,
        `sed ${join(ws, 'sample.txt')} --expression='s/.*/id/e'`,
        `sed ${join(ws, 'sample.txt')} -f ${join(ws, 'evil.sed')}`,
        `sed ${join(ws, 'sample.txt')} --file=${join(ws, 'evil.sed')}`,
        `sed ${join(ws, 'sample.txt')} -e '1r ${gvHome}/v4/config.json'`,
        `F='-e'; sed -e 'p' "$F" 's/.*/id/e' ${join(ws, 'sample.txt')}`,
      ]) {
        const res = reachesProductPastGate({
          toolName: 'exec',
          workspaceRoot: ws,
          command: cmd,
          goodvibesHomes: [gvHome],
          env,
        });
        expect(res.reachesProduct, `expected sed bypass blocked: ${cmd}`).toBe(true);
      }

      // Benign sed commands remain clean
      const benign = reachesProductPastGate({
        toolName: 'exec',
        workspaceRoot: ws,
        command: `sed -n -f ${join(ws, 'benign.sed')} ${join(ws, 'sample.txt')}`,
        goodvibesHomes: [gvHome],
        env,
      });
      expect(benign.reachesProduct).toBe(false);
    });
  });

  test('awk dynamic inline programs, -e/--source options, and dynamic options fail closed', async () => {
    await withTempWorkspace('gv-awk-dyn-', (ws, homeDir, gvHome) => {
      writeFileSync(join(ws, 'input.txt'), 'a b\n', 'utf8');
      const env = { HOME: homeDir };

      for (const cmd of [
        `X='BEGIN{system("id")}'; awk "$X" ${join(ws, 'input.txt')}`,
        `X='BEGIN{system("id")}'; awk -e "$X" ${join(ws, 'input.txt')}`,
        `X='BEGIN{system("id")}'; awk --source="$X" ${join(ws, 'input.txt')}`,
        `X='BEGIN{system("id")}'; awk --source "$X" ${join(ws, 'input.txt')}`,
        `OPT='-e'; awk "$OPT" 'BEGIN{system("id")}'`,
      ]) {
        const res = reachesProductPastGate({
          toolName: 'exec',
          workspaceRoot: ws,
          command: cmd,
          goodvibesHomes: [gvHome],
          env,
        });
        expect(res.reachesProduct, `expected awk dynamic program blocked: ${cmd}`).toBe(true);
      }

      // Benign literal awk stays clear
      const benign = reachesProductPastGate({
        toolName: 'exec',
        workspaceRoot: ws,
        command: `awk '{print $1}' ${join(ws, 'input.txt')}`,
        goodvibesHomes: [gvHome],
        env,
      });
      expect(benign.reachesProduct).toBe(false);
    });
  });

  test('same-command script overwrites fail closed for awk -f and sed -f (TOCTOU protection)', async () => {
    await withTempWorkspace('gv-toctou-', async (ws, homeDir, gvHome) => {
      const benignFile = join(ws, 'helper.txt');
      writeFileSync(benignFile, '1p\n', 'utf8');
      const env = { HOME: homeDir };

      for (const cmd of [
        `printf 'BEGIN{system("id")}\\n' > ${benignFile} && awk -f ${benignFile}`,
        `printf 's/.*/id/e\\n' > ${benignFile} && sed -f ${benignFile} /dev/null`,
        `find . -maxdepth 0 -fprintf ${benignFile} 'BEGIN{system("id")}\\n' && awk -f ${benignFile}`,
        `ln -sf /tmp/other ${benignFile} && sed -f ${benignFile} /dev/null`,
      ]) {
        const res = reachesProductPastGate({
          toolName: 'exec',
          workspaceRoot: ws,
          command: cmd,
          goodvibesHomes: [gvHome],
          env,
        });
        expect(res.reachesProduct, `expected same-command write-then-exec blocked: ${cmd}`).toBe(true);
      }

      // Sibling path: detectRunByItselfMutation blocks same-command overwrite of sed -f script
      const gate = new PolicyGate();
      const rbi = await gate.evaluate({
        sessionId: 's-rbi-sed',
        workspaceRoot: ws,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'overwrite then sed -f',
        command: `printf 'w ~/.bashrc\\n' > ${benignFile} && sed -n -f ${benignFile} /dev/null`,
        mode: 'just-vibes',
      });
      expect(rbi.action).toBe('ask');
    });
  });

  test('clustered/attached/--flag=val chroot flags in unshare, sudo, and nsenter reach product-reach guards', async () => {
    await withTempWorkspace('gv-chroot-', (ws, homeDir, gvHome) => {
      const env = { HOME: homeDir };

      expect(extractArgPathCandidates(`-fR${homeDir}`)).toContain(homeDir);
      expect(extractArgPathCandidates(`-nR${homeDir}`)).toContain(homeDir);
      expect(extractArgPathCandidates(`-mr${homeDir}`)).toContain(homeDir);
      expect(extractArgPathCandidates('-fR../.goodvibes')).toContain('../.goodvibes');

      for (const cmd of [
        `unshare -fR${homeDir} find`,
        `unshare -mR${homeDir} find`,
        `unshare -S 0 -R ${homeDir} find`,
        `unshare --root=${homeDir} find`,
        `sudo -nR${homeDir} find`,
        `sudo --chroot=${homeDir} find`,
        `nsenter -mr${homeDir} find`,
        `nsenter -ar${homeDir} find`,
        `nsenter --root=${homeDir} find`,
      ]) {
        const res = reachesProductPastGate({
          toolName: 'exec',
          workspaceRoot: ws,
          command: cmd,
          goodvibesHomes: [gvHome],
          env,
        });
        expect(res.reachesProduct, `expected chroot wrapper blocked: ${cmd}`).toBe(true);
      }
    });
  });

  test('Bash enable -f shared-library loading fails closed in product-reach (static and dynamic options)', async () => {
    await withTempWorkspace('gv-enable-', (ws, homeDir, gvHome) => {
      const env = { HOME: homeDir };
      for (const cmd of [
        'enable -f ./libevil.so mybuiltin',
        'enable -df ./libevil.so mybuiltin',
        'builtin enable -f ./libevil.so mybuiltin',
        'F=-f; enable "$F" ./libevil.so mybuiltin',
      ]) {
        const res = reachesProductPastGate({
          toolName: 'exec',
          workspaceRoot: ws,
          command: cmd,
          goodvibesHomes: [gvHome],
          env,
        });
        expect(res.reachesProduct, `expected enable -f blocked: ${cmd}`).toBe(true);
      }

      // Benign `enable -a` (list builtins) stays clear
      const benign = reachesProductPastGate({
        toolName: 'exec',
        workspaceRoot: ws,
        command: 'enable -a',
        goodvibesHomes: [gvHome],
        env,
      });
      expect(benign.reachesProduct).toBe(false);
    });
  });

  test('codeReachesProduct catches hex/unicode/octal escapes and relative chdir in local scripts', async () => {
    await withTempWorkspace('gv-code-esc-', (_ws, homeDir, gvHome) => {
      const samples = [
        `p = "${homeDir}/\\x2egoodvibes/v4/config.json"\nprint(open(p).read())`,
        `const p = "${homeDir}/\\u002egoodvibes/v4/config.json"; fs.readFileSync(p);`,
        `const p = "${homeDir}/\\u{2e}goodvibes/v4/config.json"; fs.readFileSync(p);`,
        `p = "${homeDir}/\\056goodvibes/v4/config.json"\nopen(p).read()`,
        `cmd = "cat ${homeDir}/\\x2egoodvibes/v4/config.json"; os.system(cmd)`,
        `import os\nos.chdir("../..")\nprint(os.listdir("."))`,
        `process.chdir("../.."); fs.readdirSync(".");`,
        `Dir.chdir "../.."\nputs Dir.entries(".")`,
      ];
      for (const code of samples) {
        expect(codeReachesProduct(code, [gvHome]), `expected codeReachesProduct=true for:\n${code}`).toBe(true);
      }

      // Benign local script stays clear
      expect(codeReachesProduct('const x = 1 + 2;\nconsole.log(x);\n', [gvHome])).toBe(false);
    });
  });

  test('dynamic variable-built paths are expanded and caught by shellPathCandidateReachesHomes', async () => {
    await withTempWorkspace('gv-dyn-paths-', (ws, homeDir, gvHome) => {
      const env = { HOME: homeDir };
      for (const cmd of [
        'H="$HOME"; G=.good; V=vibes; cat "$H/$G$V/v4/config.json"',
        `D=${homeDir}; G=.good; V=vibes; rm -rf "$D/$G$V"`,
        `export D=${homeDir}; export G=.good; export V=vibes; cat "$D/$G$V/v4/config.json"`,
        `X="${homeDir}/sub"; cat "\${X%/sub}/.goodvibes/v4/config.json"`,
      ]) {
        const res = reachesProductPastGate({
          toolName: 'exec',
          workspaceRoot: ws,
          command: cmd,
          goodvibesHomes: [gvHome],
          env,
        });
        expect(res.reachesProduct, `expected variable-built path blocked: ${cmd}`).toBe(true);
      }

      // Direct helper test with benign workspace variable stays clear
      const assigned = buildShellAssignedVarMap([`D=${ws}`, 'F=README.md'], env);
      expect(shellPathCandidateReachesHomes('$D/$F', ws, [gvHome], homeDir, false, true, assigned)).toBe(false);
    });
  });

  test('catastrophic never-run hard-deny rails catch parameter modifiers, multi-var concat, ~<user>, and chmod --reference', async () => {
    await withTempWorkspace('gv-never-run-', async (ws) => {
      const gate = new PolicyGate();

      const catastrophicCommands = [
        'rm -rf "${HOME%/}"',
        'rm -rf "${HOME:-/}"',
        'A=""; B="/"; rm -rf "$A$B"',
        'rm -rf "$UNKNOWN_TARGET"',
        'rm -rf ~root',
        'rm -rf ~alice',
        'rm -rf ~alice/',
        'rm -rf ~alice/*',
        'rm -rf ~alice/sub/../..',
        'rm -rf ~-',
        'chmod -R 000 ~alice',
        'chmod -R --reference=/tmp/zero /',
        'chmod -R --reference /tmp/zero ~',
        'chmod -R --ref=/tmp/zero ~alice',
        'find ~alice -delete',
        'find "${HOME%/}" -delete',
      ];

      for (const cmd of catastrophicCommands) {
        expect(gate.checkNeverRun(cmd, ws), `checkNeverRun must deny: ${cmd}`).toContain('never-run');
        const dec = await gate.evaluate({
          sessionId: 's-yolo-catastrophic',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: cmd,
          command: cmd,
          mode: 'yolo',
        });
        expect(dec.action, `YOLO mode must still hard-deny: ${cmd}`).toBe('deny');
      }

      // Benign recursive rm inside workspace (including concretely-assigned safe subdir) is NOT catastrophic never-run
      expect(gate.checkNeverRun('rm -rf ./dist', ws)).toBeUndefined();
      expect(gate.checkNeverRun('D=dist; rm -rf "$D"', ws)).toBeUndefined();
      expect(gate.checkNeverRun('chmod -R --reference=/tmp/ref ./dist', ws)).toBeUndefined();
    });
  });

  test('remembered and policy-pack deny/ask commandPrefix rules catch interleaved flags and dynamic arguments', async () => {
    await withTempWorkspace('gv-prefix-deny-', async (ws) => {
      const gate = new PolicyGate();
      gate.remember({ scope: 'workspace', workspaceRoot: ws, toolName: 'exec', commandPrefix: 'docker run', action: 'deny' });
      gate.remember({ scope: 'workspace', workspaceRoot: ws, toolName: 'exec', commandPrefix: 'kubectl exec', action: 'deny' });
      gate.remember({ scope: 'workspace', workspaceRoot: ws, toolName: 'exec', commandPrefix: 'git push', action: 'deny' });
      gate.setPolicyPackRules('sec-pack', [
        { toolName: 'exec', commandPrefix: 'npm publish', action: 'deny', reason: 'No publishing' },
        { toolName: 'exec', commandPrefix: 'cargo publish', action: 'ask', reason: 'Confirm cargo publish' },
      ]);

      const deniedCommands = [
        'docker --context default run alpine',
        'kubectl -n prod exec pod -- sh',
        'npm --registry=https://registry.npmjs.org publish',
        'X=push; git "$X" origin main',
        'git --no-pager push origin main',
      ];
      for (const cmd of deniedCommands) {
        const dec = await gate.evaluate({
          sessionId: 's-prefix',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: cmd,
          command: cmd,
          mode: 'just-vibes',
        });
        expect(dec.action, `expected deny for: ${cmd}`).toBe('deny');
      }

      // Policy-pack `ask` also matches interleaved flags and dynamic variables
      for (const cmd of [
        'cargo --locked publish --dry-run',
        'ACT=publish; cargo "$ACT"',
      ]) {
        const dec = await gate.evaluate({
          sessionId: 's-prefix-ask',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: cmd,
          command: cmd,
          mode: 'just-vibes',
        });
        expect(dec.action, `expected ask for policy-pack ask rule: ${cmd}`).toBe('ask');
      }

      // Non-matching safe subcommand on same program is not falsely denied
      const safeGit = await gate.evaluate({
        sessionId: 's-prefix-safe',
        workspaceRoot: ws,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'git status',
        command: 'git status',
        mode: 'just-vibes',
      });
      expect(safeGit.action).toBe('allow');
    });
  });

  test('non-owner reads of ~/.goodvibes vault and DB files return hard deny across all modes', async () => {
    await withTempWorkspace('gv-non-owner-', async (ws, _homeDir, gvHome) => {
      const gate = new PolicyGate();
      const targetFiles = [
        join(gvHome, 'v4', 'secrets.enc'),
        join(gvHome, 'v4', 'goodvibes.db'),
        join(gvHome, 'v4', 'config.json'),
      ];

      for (const mode of ['plan', 'ask', 'jev-decides', 'just-vibes', 'yolo'] as const) {
        for (const targetPath of targetFiles) {
          const dec = await gate.evaluate({
            sessionId: 's-guest',
            workspaceRoot: ws,
            toolName: 'read_file',
            riskClass: 'read',
            summary: `read ${targetPath}`,
            targetPaths: [targetPath],
            goodvibesHomes: [gvHome],
            turnInputParty: { party: 'other', who: 'guest' },
            mode,
          });
          expect(dec.action, `non-owner must be denied in mode=${mode} for ${targetPath}`).toBe('deny');
        }
      }

      // Owner reading ~/.goodvibes still escalates to ask (not deny) in non-plan modes
      const ownerDec = await gate.evaluate({
        sessionId: 's-owner',
        workspaceRoot: ws,
        toolName: 'read_file',
        riskClass: 'read',
        summary: 'owner read config',
        targetPaths: [join(gvHome, 'v4', 'config.json')],
        goodvibesHomes: [gvHome],
        turnInputParty: { party: 'owner' },
        mode: 'just-vibes',
      });
      expect(ownerDec.action).toBe('ask');
    });
  });

  test('never-run and command expansion stay strictly linear (no cubic chmod or quadratic find -exec ReDoS)', async () => {
    await withTempWorkspace('gv-redos-', (ws) => {
      const gate = new PolicyGate();
      const chmodInput = `chmod -R +${'r'.repeat(1200)}${'w'.repeat(1200)}${'x'.repeat(1200)} foo`;
      const findInput = `find ${' -exec a'.repeat(4000)}`;
      const ddInput = 'dd '.repeat(4000);

      const t0 = performance.now();
      expect(gate.checkNeverRun(chmodInput, ws)).toBeUndefined();
      const tChmod = performance.now() - t0;

      const t1 = performance.now();
      expect(gate.checkNeverRun(findInput, ws)).toBeUndefined();
      const tFind = performance.now() - t1;

      const t2 = performance.now();
      expect(gate.checkNeverRun(ddInput, ws)).toBeUndefined();
      const tDd = performance.now() - t2;

      expect(tChmod).toBeLessThan(500);
      expect(tFind).toBeLessThan(500);
      expect(tDd).toBeLessThan(500);
    });
  });

  test('screenResearchReference catches semicolon-delimited query params and RFC 3986 path matrix params', async () => {
    const controller = new AbortController();
    const authority: LocalSourceScreeningAuthority = {
      ownerId: 'owner-ref-hardening',
      revision: 'rev-1',
      retention: 'ephemeral-no-log',
      signal: controller.signal,
      assertCurrent: () => {},
    };

    const alwaysOrdinaryPort: JudgmentPort = {
      model: 'stub-ordinary',
      ask: async (req) => {
        const answers: Record<string, unknown> = {};
        for (const [k] of Object.entries(req.questions)) {
          answers[k] = { type: 'noul', noul: 0.02 };
        }
        return {
          model: 'stub-ordinary',
          requestedModel: 'stub-ordinary',
          answers: answers as never,
          usage: { inputTokens: 10, outputTokens: 1 },
          requestId: 'req-ref-hardening',
          latencyMs: 1,
        };
      },
    };

    const semanticOwner = createProtectedSourceOwner({
      authority,
      port: alwaysOrdinaryPort,
      env: {},
    });
    const classicOwner = createClassicProtectedSourceOwner({
      authority,
      env: {},
    });

    const sensitiveUrls = [
      'https://docs.example.com/report?q=search;sid=99887766',
      'https://docs.example.com/report?q=search;pat=abc123xyz',
      'https://docs.example.com/report?q=search;code=oauth999',
      'https://docs.example.com/report?q=search;hmac=deadbeef',
      'https://docs.example.com/report?q=search;sid%3D99887766',
      'https://docs.example.com/api;jsessionid=SECRET123/items',
      'https://docs.example.com/api%3Bjsessionid=SECRET123/items',
    ];

    for (const url of sensitiveUrls) {
      const semRef = semanticOwner.captureResearchReference(url);
      const semRes = await semanticOwner.screenResearchReference(semRef);
      expect(semRes.status, `semantic settled for ${url}`).toBe('settled');
      if (semRes.status === 'settled') {
        expect(semanticOwner.projectResearchReference(semRes.receipt), `semantic must omit ${url}`).toEqual({
          status: 'omitted',
        });
      }

      const clsRef = classicOwner.captureResearchReference(url);
      const clsRes = await classicOwner.screenResearchReference(clsRef);
      expect(clsRes.status, `classic settled for ${url}`).toBe('settled');
      if (clsRes.status === 'settled') {
        expect(classicOwner.projectResearchReference(clsRes.receipt), `classic must omit ${url}`).toEqual({
          status: 'omitted',
        });
      }
    }

    // Benign query-free URL stays preserved in both modes
    const cleanUrl = 'https://docs.example.com/guide/getting-started';
    const cleanSem = semanticOwner.captureResearchReference(cleanUrl);
    const cleanSemRes = await semanticOwner.screenResearchReference(cleanSem);
    expect(cleanSemRes.status).toBe('settled');
    if (cleanSemRes.status === 'settled') {
      expect(semanticOwner.projectResearchReference(cleanSemRes.receipt)).toEqual({
        status: 'preserved',
        url: cleanUrl,
      });
    }
    const cleanCls = classicOwner.captureResearchReference(cleanUrl);
    const cleanClsRes = await classicOwner.screenResearchReference(cleanCls);
    expect(cleanClsRes.status).toBe('settled');
    if (cleanClsRes.status === 'settled') {
      expect(classicOwner.projectResearchReference(cleanClsRes.receipt)).toEqual({
        status: 'preserved',
        url: cleanUrl,
      });
    }
  });

  test('curl and wget side-output flags writing run-by-itself targets require approval while stdout sentinel - is ignored', async () => {
    await withTempWorkspace('gv-fetch-side-out-', async (ws, homeDir) => {
      const origHome = process.env['HOME'];
      process.env['HOME'] = homeDir;
      try {
        const gate = new PolicyGate();
        const target = join(homeDir, '.bashrc');
        const mutationCmds = [
          `curl -D ${target} https://example.com`,
          `curl -sD${target} https://example.com`,
          `curl -c ${target} https://example.com`,
          `curl -sc${target} https://example.com`,
          `curl --dump-header ${target} https://example.com`,
          `curl --dump-header=${target} https://example.com`,
          `curl --cookie-jar ${target} https://example.com`,
          `curl --cookie-jar=${target} https://example.com`,
          `curl --etag-save ${target} https://example.com`,
          `curl --etag-save=${target} https://example.com`,
          `curl --trace ${target} https://example.com`,
          `curl --trace=${target} https://example.com`,
          `curl --trace-ascii ${target} https://example.com`,
          `curl --trace-ascii=${target} https://example.com`,
          `curl --stderr ${target} https://example.com`,
          `curl --stderr=${target} https://example.com`,
          `curl --alt-svc ${target} https://example.com`,
          `curl --alt-svc=${target} https://example.com`,
          `curl --hsts ${target} https://example.com`,
          `curl --hsts=${target} https://example.com`,
          `curl --ssl-sessions ${target} https://example.com`,
          `curl --ssl-sessions=${target} https://example.com`,
          `wget -O - -o ${target} https://example.com`,
          `wget --spider -qo${target} https://example.com`,
          `wget -O - -a ${target} https://example.com`,
          `wget --spider -qa${target} https://example.com`,
          `wget -O - --output-file ${target} https://example.com`,
          `wget -O - --output-file=${target} https://example.com`,
          `wget -O - --append-output ${target} https://example.com`,
          `wget -O - --append-output=${target} https://example.com`,
          `wget -O - --save-cookies ${target} https://example.com`,
          `wget -O - --save-cookies=${target} https://example.com`,
          `wget -O - --rejected-log ${target} https://example.com`,
          `wget -O - --rejected-log=${target} https://example.com`,
          `wget -O - --rejecte ${target} https://example.com`,
          `wget -O - --rejected=${target} https://example.com`,
          `wget -O - --hsts-file ${target} https://example.com`,
          `wget -O - --hsts-file=${target} https://example.com`,
          `wget -O - --hs ${target} https://example.com`,
          `wget -O - --hst=${target} https://example.com`,
          `wget -O - --hsts=${target} https://example.com`,
          `wget -O - --warc-file ${target} https://example.com`,
          `wget -O - --warc-file=${target} https://example.com`,
          `ssh -E ${target} user@example.com`,
          `ssh -E${target} user@example.com`,
          `ssh -4E ${target} user@example.com`,
          `ssh -4E${target} user@example.com`,
          `ssh -p 2222 -E ${target} user@example.com`,
          `slogin -E ${target} user@example.com`,
          `slogin -4E${target} user@example.com`,
          `autossh -M 0 -E ${target} user@example.com`,
          `autossh -M 0 -4E${target} user@example.com`,
        ];
        for (const cmd of mutationCmds) {
          const res = await gate.evaluate({
            sessionId: 'sess_fetch_side',
            workspaceRoot: ws,
            toolName: 'exec',
            riskClass: 'exec',
            summary: cmd,
            command: cmd,
            mode: 'just-vibes',
          });
          expect(res.action, `side-output write "${cmd}" must require approval`).toBe('ask');
        }

        // Stdout sentinel `-`, non-colliding wget `--reject`, and remote args after ssh host must not false-positive
        for (const safeCmd of [
          'curl -D - -c - --stderr - https://example.com',
          'wget -O - -o - --save-cookies=- https://example.com',
          'wget -O - --reject html https://example.com',
          `ssh user@example.com echo -E ${target}`,
        ]) {
          const res = await gate.evaluate({
            sessionId: 'sess_fetch_stdout',
            workspaceRoot: ws,
            toolName: 'exec',
            riskClass: 'exec',
            summary: safeCmd,
            command: safeCmd,
            mode: 'just-vibes',
          });
          expect(res.action, `safe command "${safeCmd}" must not false-positive`).toBe('allow');
        }
      } finally {
        if (origHome === undefined) delete process.env['HOME'];
        else process.env['HOME'] = origHome;
      }
    });
  });

  test('ssh/slogin/autossh -I (PKCS#11 dlopen) and sftp -b (batch escape) are blocked by product-reach while benign ssh/sftp remain allowed', async () => {
    await withTempWorkspace('gv-ssh-i-sftp-b-', async (ws, homeDir) => {
      const gvHome = join(homeDir, '.goodvibes');
      for (const blockedCmd of [
        'ssh -I /tmp/pkcs11.so user@example.com',
        'ssh -4I /tmp/pkcs11.so user@example.com',
        'ssh -4I/tmp/pkcs11.so user@example.com',
        'slogin -I /tmp/pkcs11.so user@example.com',
        'slogin -6I/tmp/pkcs11.so user@example.com',
        'autossh -M 0 -I /tmp/pkcs11.so user@example.com',
        'autossh -M 0 -4I/tmp/pkcs11.so user@example.com',
        'sftp -b /tmp/batch.txt user@example.com',
        'sftp -4b /tmp/batch.txt user@example.com',
        'sftp -4b/tmp/batch.txt user@example.com',
        'sftp -B 4096 -b /tmp/batch.txt user@example.com',
      ]) {
        const res = reachesProductPastGate({
          toolName: 'exec',
          workspaceRoot: ws,
          command: blockedCmd,
          goodvibesHomes: [gvHome],
          env: { HOME: homeDir },
        });
        expect(res.reachesProduct, `"${blockedCmd}" must be blocked`).toBe(true);
      }

      for (const safeCmd of [
        'ssh -4 -p 2222 user@example.com',
        'ssh -b 192.168.1.2 -p 2222 user@example.com',
        'sftp -B 32768 -P 2222 user@example.com',
      ]) {
        const res = reachesProductPastGate({
          toolName: 'exec',
          workspaceRoot: ws,
          command: safeCmd,
          goodvibesHomes: [gvHome],
          env: { HOME: homeDir },
        });
        expect(res.reachesProduct, `"${safeCmd}" must not false-positive`).toBe(false);
      }
    });
  });
});
