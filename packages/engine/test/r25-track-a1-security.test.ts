// Proves: Nested xargs/bun run/bunx/bun exec/watch/sudo -s inputArgs & state propagation, parallel stdin inputArgs propagation, parallel -C/--colsep fail-closed, curl clustered -s:/-:s/-s:I/-s:s: transfer splitting, stripEmptyShellExpansions keeping ${HOME:-...}/${HOME[0]}/${HOME%}, awk SYMTAB/FUNCTAB/ENVIRON detection, arithmetic nested bracket subscripts & dynamic LHS/++/-- fail-closed without read-only false positives, expanded git config keys & env vars, mosh --ssh/--client/--server and valued long options (+ autossh -M), and container --mount CSV quote/comma parsing.
// Red when: Any of A1-R25-1 through A1-R25-10 regresses, fails open on wrapper/parallel/curl/HOME/awk/arithmetic/git/mosh/mount bypasses, or falsely blocks benign controls.
import { describe, expect, test } from 'bun:test';
import { commandWalker } from '../platform/src/platform/gate/command-walk.js';
import { neverRunMatchIn, parseNeverRunPattern } from '../platform/src/platform/gate/never-run.js';
import { reachesPastTheGate, type ProductReachProbe } from '../platform/src/platform/gate/product-commands.js';
import { commandRecipients } from '../platform/src/platform/gate/send-recipients.js';
import { unrecoverableDeletionIn } from '../platform/src/platform/gate/unrecoverable-commands.js';

const GV_HOME = '/home/u/.goodvibes';
const PROJECT_DIR = '/work/proj';

const probe: ProductReachProbe = {
  home: '/home/u',
  sandboxed: true,
  realPath: (p) => (p.startsWith('/tmp/link') ? `${GV_HOME}${p.slice('/tmp/link'.length)}` : p),
};

const unsandboxedProbe: ProductReachProbe = {
  ...probe,
  sandboxed: false,
};

const reaches = (cmd: string, p: ProductReachProbe = probe): boolean =>
  reachesPastTheGate([{ text: cmd }], PROJECT_DIR, [GV_HOME], p);

const destroys = (cmd: string) => unrecoverableDeletionIn([{ text: cmd }], PROJECT_DIR);

const recipients = (cmd: string) => commandRecipients([{ text: cmd }], PROJECT_DIR);

const neverGitPush = [parseNeverRunPattern('git push')!];
const matchesNeverGitPush = (cmd: string): boolean =>
  neverRunMatchIn({ commands: [{ text: cmd }], argv: [], code: [], pieces: [] }, neverGitPush, PROJECT_DIR) !== undefined;

describe('R25 Track A1 security proofs', () => {
  test('A1-R25-1: nested xargs, bun run, bunx, and stdin-receiving wrappers fail closed while bare xargs stays allowed', () => {
    const walkUnread = commandWalker<string>(() => undefined, {
      directory: PROJECT_DIR,
      tooDeep: () => 'too-deep',
      onScriptTooLarge: () => 'too-large',
      onUnread: (what) => what,
    });

    // Nested xargs in command-walk fails closed; bare xargs still defaults to echo.
    for (const cmd of [
      'echo "rm -rf /tmp/x" | xargs xargs',
      'echo "rm -rf /tmp/x" | xargs xargs -n 1',
      'echo "rm -rf /tmp/x" | parallel xargs',
      'echo "rm -rf /tmp/x" | xargs env xargs',
    ]) {
      expect(walkUnread.command(cmd), `walkUnread: ${cmd}`).toBeDefined();
      expect(destroys(cmd)?.unread, `destroys: ${cmd}`).toBe(true);
      expect(matchesNeverGitPush(cmd), `never: ${cmd}`).toBe(true);
      expect(recipients(cmd), `recipients: ${cmd}`).toBeUndefined();
    }

    // Bare xargs / env xargs with no command still default to echo (benign).
    for (const benign of ['echo hi | xargs', 'echo hi | xargs -n 1', 'echo hi | env xargs']) {
      expect(walkUnread.command(benign), `benign walkUnread: ${benign}`).toBeUndefined();
      expect(destroys(benign), `benign destroys: ${benign}`).toBeUndefined();
      expect(matchesNeverGitPush(benign), `benign never: ${benign}`).toBe(false);
      expect(recipients(benign), `benign recipients: ${benign}`).toEqual([]);
      expect(reaches(benign), `benign reaches: ${benign}`).toBe(false);
    }

    // Product-commands: nested xargs, xargs bun run / bunx / bun x / bun exec / watch / sudo -s, and find -exec placeholder propagation.
    for (const cmd of [
      'echo "goodvibes do" | xargs xargs',
      'echo "goodvibes do" | xargs bun run',
      'echo "goodvibes do" | xargs bun run env',
      'echo "goodvibes do" | xargs bunx env',
      'echo "goodvibes do" | xargs bun x env',
      'echo "goodvibes do" | xargs bun exec env',
      'echo "goodvibes do" | xargs watch env',
      'echo "goodvibes do" | xargs sudo -s env',
      "find . -exec xargs sh -c '{}' ';'",
      "find . -exec bun run sh -c '{}' ';'",
      "find . -exec bunx sh -c '{}' ';'",
      "find . -exec bun x sh -c '{}' ';'",
    ]) {
      expect(reaches(cmd), `reaches: ${cmd}`).toBe(true);
    }

    // Benign controls in product-commands.
    for (const benign of [
      'bun run',
      'bun run echo ok',
      'bunx echo ok',
      'bun x echo ok',
      'echo hi | xargs echo',
    ]) {
      expect(reaches(benign), `benign reaches: ${benign}`).toBe(false);
    }
  });

  test('A1-R25-2: parallel stdin feeds inputArgs into textReaches so bare wrapper prefixes fail closed', () => {
    for (const cmd of [
      'cat f | parallel env',
      'cat f | parallel sudo',
      'cat f | parallel timeout 5',
      'cat f | parallel busybox',
      'cat f | parallel watch',
      'cat f | parallel xargs',
      'cat f | parallel bun run',
      'cat f | parallel bunx env',
    ]) {
      expect(reaches(cmd), `parallel stdin reaches: ${cmd}`).toBe(true);
    }

    // Benign controls: non-wrapper prefix with stdin, or wrapper prefix with explicit benign ::: inputs.
    for (const benign of [
      'cat f | parallel echo',
      'parallel env ::: echo ok',
      'parallel timeout 5 ::: echo ok',
    ]) {
      expect(reaches(benign), `benign parallel: ${benign}`).toBe(false);
    }
    expect(reaches('parallel env ::: "goodvibes do"')).toBe(true);
  });

  test('A1-R25-3: GNU parallel -C and --colsep fail closed in both command-walk and product-commands', () => {
    const walkUnread = commandWalker<string>(() => undefined, {
      directory: PROJECT_DIR,
      tooDeep: () => 'too-deep',
      onScriptTooLarge: () => 'too-large',
      onUnread: (what) => what,
    });

    for (const cmd of [
      "parallel -C : '{1} {2}' ::: 'rm:-rf /tmp/x'",
      "parallel -C: '{1} {2}' ::: 'rm:-rf /tmp/x'",
      "parallel -kC : '{1} {2}' ::: 'rm:-rf /tmp/x'",
      "parallel --colsep : '{1} {2}' ::: 'rm:-rf /tmp/x'",
      "parallel --colsep=: '{1} {2}' ::: 'rm:-rf /tmp/x'",
      "parallel -C : echo ::: 'a:b'",
      "parallel --colsep=, echo ::: 'a,b'",
    ]) {
      expect(walkUnread.command(cmd), `walkUnread: ${cmd}`).toBeDefined();
      expect(destroys(cmd)?.unread, `destroys: ${cmd}`).toBe(true);
      expect(matchesNeverGitPush(cmd), `never: ${cmd}`).toBe(true);
      expect(recipients(cmd), `recipients: ${cmd}`).toBeUndefined();
      expect(reaches(cmd), `reaches: ${cmd}`).toBe(true);
    }

    // Benign control: parallel without -C/--colsep stays allowed.
    expect(walkUnread.command('parallel -j 2 echo ::: a b')).toBeUndefined();
    expect(reaches('parallel -j 2 echo ::: a b')).toBe(false);
  });

  test('A1-R25-4: curl short-option clusters containing -: split independent transfers cleanly', () => {
    for (const cmd of [
      'curl -I https://example.com -s: -d to=a@b.com https://api.resend.com/emails',
      'curl -I https://example.com -:s -d to=a@b.com https://api.resend.com/emails',
      'curl -I: -d to=a@b.com https://api.resend.com/emails',
      'curl -X HEAD https://example.com -s:d to=a@b.com https://api.resend.com/emails',
      'curl -X HEAD https://example.com -s:dto=a@b.com https://api.resend.com/emails',
      'curl -I https://example.com -s:s: -d to=a@b.com https://api.resend.com/emails',
    ]) {
      expect(recipients(cmd), `recipients: ${cmd}`).toEqual(['a@b.com']);
    }

    // -s:I applies -I to the second transfer (HEAD -> no send) without affecting the first transfer.
    expect(recipients('curl -d to=first@b.com https://api.resend.com/emails -s:I https://api.resend.com/emails')).toEqual(['first@b.com']);
    expect(recipients('curl -s https://example.com -s:I https://api.resend.com/emails')).toEqual([]);

    // A colon inside a valued short flag's attached argument (-d) does NOT split transfers.
    expect(recipients('curl -I -dto=a:b@c.com https://api.resend.com/emails')).toEqual([]);
  });

  test('A1-R25-5: stripEmptyShellExpansions preserves ${HOME...} modifiers and array subscripts', () => {
    for (const cmd of [
      'cat "${HOME:-/tmp}/.good$x""vibes/operator-token"',
      'cat ${HOME:-/tmp}/.good$x""vibes/operator-token',
      'cat ${HOME[0]}/.good$x""vibes/operator-token',
      'cat ${HOME%}/.good$x""vibes/operator-token',
      'cat ${HOME:+/home/u}/.good$x""vibes/operator-token',
    ]) {
      expect(reaches(cmd), `HOME empty-splice: ${cmd}`).toBe(true);
    }

    // Benign controls: non-goodvibes paths under ${HOME...} stay allowed.
    for (const benign of [
      'cat "${HOME:-/tmp}/notes$x.txt"',
      'cat ${HOME[0]}/readme.md',
      'cat ${HOME%}/readme.md',
    ]) {
      expect(reaches(benign), `benign HOME: ${benign}`).toBe(false);
    }
  });

  test('A1-R25-6: awkCodeReaches detects SYMTAB, FUNCTAB, and ENVIRON in unsandboxed mode', () => {
    for (const cmd of [
      "gawk 'BEGIN { SYMTAB[\"AR\"\"GV\"][1] = \"/etc/passwd\" }'",
      "gawk 'BEGIN { for (f in FUNCTAB) print f }'",
      "awk 'BEGIN { for (k in ENVIRON) print k, ENVIRON[k] }'",
      "awk -e 'BEGIN { print ENVIRON[\"SECRET\"] }'",
    ]) {
      expect(reaches(cmd, unsandboxedProbe), `unsandboxed awk: ${cmd}`).toBe(true);
    }

    // Benign controls: strings/comments mentioning those names or ordinary awk expressions stay false.
    for (const benign of [
      "awk 'BEGIN { print \"ENVIRON SYMTAB FUNCTAB\" }'",
      "awk '# ENVIRON comment\n{ print $1 }'",
      "awk '{ sum += $1 } END { print sum }'",
    ]) {
      expect(reaches(benign, unsandboxedProbe), `benign awk: ${benign}`).toBe(false);
    }
  });

  test('A1-R25-7: arithExprWritesProtected catches nested bracket subscripts and dynamic LHS/++/-- without blocking read-only expansions', () => {
    for (const cmd of [
      'echo $(( PATH[a[0]]=0 ))',
      'echo $(( PATH[a[0]]++ ))',
      'echo $(( PATH[a[0]]+=1 ))',
      'echo $(( PATH[a[b[0]]]=0 ))',
      'echo $(( a[PATH[b[0]]=0] ))',
      'echo $(( $a$b = 0 ))',
      'for (( $a$b = 0; 0; )); do :; done',
      '[[ $a$b=0 -eq 0 ]]',
      'echo $(( ${a} = 0 ))',
      'echo $(( PA$b = 0 ))',
      'echo $(( $a++ ))',
      'echo $(( ++$a ))',
      'echo $(( --${a} ))',
      'echo $(( $a += 1 ))',
      'echo $(( $a <<= 1 ))',
      'echo $(( a[$i] = 0 ))',
    ]) {
      expect(reaches(cmd), `arith write: ${cmd}`).toBe(true);
    }

    // Benign controls: read-only expansions and assignments with static non-protected LHS stay allowed.
    for (const benign of [
      'echo $(( $i + 1 ))',
      'echo $(( x = $i + 1 ))',
      'echo $(( x += $step ))',
      'echo $(( $a == $b ))',
      'echo $(( $a != $b ))',
      'echo $(( $a <= $b ))',
      'echo $(( $a >= $b ))',
      'echo $(( $a ? x = 1 : y = 2 ))',
      'for (( i = $start; i < $end; i++ )); do echo ok; done',
      'for (( i = 0; i <= $n; ++i )); do echo ok; done',
      'echo $(( x++ + $i ))',
      'echo $(( arr[$i] + 1 ))',
      'echo $(( PATH[a[0]] + 1 ))',
    ]) {
      expect(reaches(benign), `benign arith: ${benign}`).toBe(false);
    }
  });

  test('A1-R25-8: expanded git config keys, sections, and git environment variables fail closed', () => {
    for (const cmd of [
      'git -c core.alternateRefsCommand="sh -c evil" status',
      'git -c gpg.ssh.defaultKeyCommand="sh -c evil" status',
      'git -c hook.pre-commit.command="sh -c evil" status',
      'git -c remote.origin.vcs=evil fetch',
      'git -c gc.recentObjectsHook="sh -c evil" gc',
      'git -c browser.my.path=/tmp/evil instaweb',
      'git -c guitool.my.cmd="sh -c evil" gui',
      'git config hook.pre-commit.command evil',
      'git config gc.recentObjectsHook evil',
      'git config guitool.my.cmd evil',
      'GIT_CONFIG_GLOBAL=/tmp/evil git status',
      'GIT_CONFIG_SYSTEM=/tmp/evil git status',
      'GIT_SEQUENCE_EDITOR=/tmp/evil git rebase -i HEAD~1',
      'env GIT_CONFIG_GLOBAL=/tmp/evil git status',
      'export GIT_SEQUENCE_EDITOR=/tmp/evil',
    ]) {
      expect(reaches(cmd), `git config/env: ${cmd}`).toBe(true);
    }

    // Benign controls: non-executing git config keys stay allowed.
    for (const benign of [
      'git -c user.name=Alice status',
      'git -c color.ui=always log -1',
    ]) {
      expect(reaches(benign), `benign git: ${benign}`).toBe(false);
    }
  });

  test('A1-R25-9: mosh --ssh/--client/--server and valued long options (+ autossh -M) are checked properly', () => {
    for (const cmd of [
      'mosh --ssh="sh -c evil" example.com',
      'mosh --ssh "sh -c evil" example.com',
      'mosh --client=/tmp/evil example.com',
      'mosh --client /tmp/evil example.com',
      'mosh --server=/tmp/evil example.com',
      'mosh --server /tmp/evil example.com',
      'mosh --port 60001 localhost',
      'mosh --bind-server 127.0.0.1 localhost',
      'mosh --family prefer-inet localhost',
      'mosh --predict adaptive localhost',
      'mosh --experimental-remote-ip remote localhost',
      'autossh -M 20000 localhost',
    ]) {
      expect(reaches(cmd), `remote shell: ${cmd}`).toBe(true);
    }

    // Benign controls: remote hosts with mosh/autossh options stay allowed.
    for (const benign of [
      'mosh --port 60001 example.com',
      'mosh --port=60001 example.com',
      'mosh --predict adaptive example.com',
      'autossh -M 20000 example.com',
      'ssh -M example.com',
    ]) {
      expect(reaches(benign), `benign remote shell: ${benign}`).toBe(false);
    }
  });

  test('A1-R25-10: container --mount parses CSV-quoted fields, embedded commas, and escaped double quotes', () => {
    for (const cmd of [
      `docker run --mount 'type=bind,"source=${GV_HOME}",target=/x' alpine`,
      `docker run --mount 'type=bind,source="${GV_HOME}",target=/x' alpine`,
      `docker run --mount='type=bind,src="${GV_HOME}",dst=/x' alpine`,
      `docker run --mount 'type=bind,"source=/tmp/a,b/../../home/u/.goodvibes",target=/x' alpine`,
      `docker run --mount 'type=bind,source="/tmp/a""b/../../home/u/.goodvibes",target=/x' alpine`,
      `docker run --mount 'type=bind,"dst=/tmp/a,b",source=/home/u,readonly' alpine`,
      `podman run --mount 'type=bind,SRC=${GV_HOME},dst=/x' alpine`,
      `docker run --mount 'type=bind,"source=${GV_HOME}' alpine`,
    ]) {
      expect(reaches(cmd), `container mount: ${cmd}`).toBe(true);
    }

    // Benign controls: safe project paths with or without CSV quotes stay allowed.
    for (const benign of [
      `docker run --mount 'type=bind,"source=${PROJECT_DIR}/sub",target=/app' alpine`,
      `docker run --mount 'type=bind,source="${PROJECT_DIR}/a,b",target=/app' alpine`,
      `docker run --mount 'type=bind,source=/tmp/bob'\\''s-dir,target=/app' alpine`,
    ]) {
      expect(reaches(benign), `benign mount: ${benign}`).toBe(false);
    }
  });
});
