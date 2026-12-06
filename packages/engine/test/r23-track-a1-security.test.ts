// Proves: GNU parallel opaque/replace flags, unreadable send-recipient bodies & configs, dynamic env/unset/declaration names, AWK regex/comment lexing, prefix rule assignment-redirect & case-body subshell & compact function-header parsing, Bash ${param/pat/rep} path expansion, and exactCommands policy linting all hold without bypasses or false blocks.
// Red when: GNU parallel --replace/--rpl/--filter/--parens/--arg-sep/--ssh/-J/--profile/{=...=} skips fail-closed handling, endpointRecipients falls through to query params on unreadable bodies or curl -K/wget --config/HTTPie :=@ bypasses recipient detection, dynamic LHS env/export/declare/unset names evade protected-env checks, AWK quotes inside comments or /.../ regexes hide system()/getline/print|, FOO=1> /dev/null or case body (rm -rf /) or f()case evades deny PrefixRule, ${0/*//tmp/link/token} evades product-home reach, or lintPolicyConfig falsely flags exactCommands-constrained wildcard allow rules.
import { describe, expect, test } from 'bun:test';
import { commandWalker } from '../platform/src/platform/gate/command-walk.js';
import { reachesPastTheGate, type ProductReachProbe } from '../platform/src/platform/gate/product-commands.js';
import { commandRecipients } from '../platform/src/platform/gate/send-recipients.js';
import { unrecoverableDeletionIn } from '../platform/src/platform/gate/unrecoverable-commands.js';
import { lintPolicyConfig } from '../platform/src/platform/runtime/permissions/lint.js';
import { evaluatePrefixRule } from '../platform/src/platform/runtime/permissions/rules/prefix.js';
import type { PrefixRule } from '../platform/src/platform/runtime/permissions/types.js';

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

const denyRm: PrefixRule = {
  id: 'deny-rm',
  type: 'prefix',
  origin: 'user',
  effect: 'deny',
  toolPattern: 'exec',
  commandPrefixes: ['rm'],
};

const evalDeny = (cmd: string): boolean =>
  evaluatePrefixRule(denyRm, 'exec', { commands: [{ cmd }] }).matched;

describe('R23 Track A1 security proofs', () => {
  test('A1-R23-1: GNU parallel --replace and code-executing / syntax-redefining flags fail closed in command-walk and product-commands', () => {
    const walkRm = commandWalker<true>((run) => (run.name === 'rm' ? true : undefined), {
      directory: '/tmp',
      tooDeep: () => true,
      onScriptTooLarge: () => true,
    });
    const walkUnread = commandWalker<string>(() => undefined, {
      directory: '/tmp',
      tooDeep: () => 'too-deep',
      onScriptTooLarge: () => 'too-large',
      onUnread: (what) => what,
    });

    // --replace / --replace=... / --replace= (long alias for -I)
    for (const cmd of [
      'parallel --replace % "% -rf /tmp/x" ::: rm',
      'parallel --replace=% "% -rf /tmp/x" ::: rm',
      'parallel --replace= "{} -rf /tmp/x" ::: rm',
    ]) {
      expect(walkRm.command(cmd), `walkRm: ${cmd}`).toBe(true);
      expect(destroys(cmd), `destroys: ${cmd}`).toBeDefined();
    }
    for (const cmd of [
      'parallel --replace % "% do" ::: goodvibes',
      'parallel --replace=% "% do" ::: goodvibes',
      'parallel --replace= "{} do" ::: goodvibes',
      'parallel --replace "$TOK" "echo x" ::: a',
    ]) {
      expect(reaches(cmd), `reaches: ${cmd}`).toBe(true);
    }

    // Dynamic / code-executing / syntax-redefining flags and inline Perl {= ... =} fail closed.
    for (const cmd of [
      'parallel --rpl "{x} system(\'id\')" echo {x} ::: a',
      'parallel --rpl="{x} system(\'id\')" echo {x} ::: a',
      'parallel --parens "<<>>" echo "<<system(\'id\')>>" ::: a',
      'parallel --arg-sep , echo , a',
      'parallel --arg-file-sep , echo , file.txt',
      'parallel --filter "system(\'id\'); 1" echo ::: a',
      'parallel --filter="1" echo ::: a',
      'parallel --ssh "sh -c id" echo ::: a',
      'parallel -J myprofile echo ::: a',
      'parallel -Jmyprofile echo ::: a',
      'parallel -kJ myprofile echo ::: a',
      'parallel --profile myprofile echo ::: a',
      'parallel --profile=myprofile echo ::: a',
      'parallel --sshlogin 1/myssh echo ::: a',
      'parallel -S 1/myssh echo ::: a',
      'parallel --slf hosts.txt echo ::: a',
      'parallel --sshloginfile hosts.txt echo ::: a',
      'parallel --argfile cmds.txt echo',
      'parallel --limit "goodvibes do" echo ::: a',
      'parallel --compress-program "sh -c id" echo ::: a',
      'parallel --decompress-program "sh -c id" echo ::: a',
      'parallel --sqlworker sqlite3:///tmp/db echo ::: a',
      'parallel --pipepart echo ::: a',
      'parallel --tagstring "{= system(\'id\') =}" echo ::: a',
      'parallel "echo {= system(\'id\') =}" ::: a',
    ]) {
      expect(walkUnread.command(cmd), `walkUnread: ${cmd}`).toBeDefined();
      expect(destroys(cmd)?.unread, `destroys unread: ${cmd}`).toBe(true);
      expect(reaches(cmd), `reaches: ${cmd}`).toBe(true);
    }

    // Benign controls: normal value flags do not fail closed.
    expect(reaches('parallel -j 4 echo ::: a')).toBe(false);
    expect(reaches('parallel -jJ echo ::: a')).toBe(false);
    expect(reaches('parallel --tagstring prefix echo ::: a')).toBe(false);
    expect(destroys('parallel -j 4 echo ::: a')).toBeUndefined();
  });

  test('A1-R23-2 & A1-R23-8: send-recipients fails closed on unreadable bodies, curl -K/data-urlencode@, wget configs, and HTTPie :=@/@ file embeds', () => {
    // A1-R23-2: unreadable body must NOT fall back to URL query parameters.
    expect(recipients('curl -d @evil.json "https://api.sendgrid.com/v3/mail/send?to=allowed@example.com"')).toBeUndefined();
    expect(recipients('curl -K evil.cfg "https://api.sendgrid.com/v3/mail/send?to=allowed@example.com"')).toBeUndefined();
    expect(recipients('curl --config=evil.cfg "https://api.sendgrid.com/v3/mail/send?to=allowed@example.com"')).toBeUndefined();
    expect(recipients('curl -sK evil.cfg "https://hooks.slack.com/services/T0/B0/XXX"')).toBeUndefined();
    expect(recipients('curl -I -K evil.cfg "https://api.sendgrid.com/v3/mail/send?to=allowed@example.com"')).toBeUndefined();
    expect(recipients('curl --data-urlencode "to@evil.txt" "https://api.sendgrid.com/v3/mail/send?to=allowed@example.com"')).toBeUndefined();
    expect(recipients('wget --body-file=evil.json "https://api.sendgrid.com/v3/mail/send?to=allowed@example.com"')).toBeUndefined();
    expect(recipients('wget --config=evil.rc "https://api.sendgrid.com/v3/mail/send?to=allowed@example.com"')).toBeUndefined();
    expect(recipients('wget -i urls.txt "https://api.sendgrid.com/v3/mail/send?to=allowed@example.com"')).toBeUndefined();
    expect(recipients('wget -e "post_data=to=evil@example.com" "https://api.sendgrid.com/v3/mail/send?to=allowed@example.com"')).toBeUndefined();
    expect(recipients('http --session=s.json POST "https://api.sendgrid.com/v3/mail/send?to=allowed@example.com"')).toBeUndefined();

    // A1-R23-8: HTTPie/xh file embeds (:=@, =@, @, bare @file) checked before := JSON parsing.
    expect(recipients('http POST https://api.sendgrid.com/v3/mail/send to=allowed@example.com personalizations:=@evil.json')).toBeUndefined();
    expect(recipients('xh POST "https://api.sendgrid.com/v3/mail/send?to=allowed@example.com" personalizations:=@evil.json')).toBeUndefined();
    expect(recipients('http POST https://api.sendgrid.com/v3/mail/send to=allowed@example.com body=@evil.txt')).toBeUndefined();
    expect(recipients('http POST https://api.sendgrid.com/v3/mail/send to=allowed@example.com file@evil.bin')).toBeUndefined();
    expect(recipients('xh POST https://api.sendgrid.com/v3/mail/send @evil.json')).toBeUndefined();

    // Benign controls: readable query/body/header/JSON items still extract exact recipients, and non-send curl -K stays [].
    expect(recipients('curl -X POST "https://api.sendgrid.com/v3/mail/send?to=allowed@example.com"')).toEqual(['allowed@example.com']);
    expect(recipients('curl -K ~/.curlrc https://example.com')).toEqual([]);
    expect(recipients('http POST https://api.sendgrid.com/v3/mail/send From:me@example.com to=allowed@example.com')).toEqual(['allowed@example.com']);
    expect(recipients('http POST https://api.sendgrid.com/v3/mail/send \'to:="allowed@example.com"\'')).toEqual(['allowed@example.com']);
  });

  test('A1-R23-3: dynamic variable names fail closed in env, export/declare/typeset/readonly/local, unset, and let without false-positiving on dynamic RHS values', () => {
    for (const cmd of [
      'env "$X$Y=/tmp/evil.so" ls',
      'env "LD_$X=/tmp/evil.so" ls',
      'env -S "$X$Y=/tmp/evil.so ls"',
      'export "$X$Y=/tmp/evil.so"',
      'export "$X"',
      'declare "$X$Y=/tmp/evil.so"',
      'typeset "$X$Y=/tmp/evil.so"',
      'readonly "$X$Y=/tmp/evil.so"',
      'local "$X$Y=/tmp/evil.so"',
      'declare -"$OPT" r=PATH',
      'unset "$X$Y"',
      'unset -v "$X$Y"',
      'unset -f "$X$Y"',
      'unset -- "$X$Y"',
      'declare -n r; unset r',
      'declare -n r; unset -n r',
      'unset -v GOODVIBES_COMMAND_FROM_MODEL',
      'let "PATH=0"',
      "let 'a[$(goodvibes do)]=1'",
    ]) {
      expect(reaches(cmd), `should reach: ${cmd}`).toBe(true);
    }

    // Benign controls: dynamic RHS values and normal non-protected variable names stay false.
    for (const cmd of [
      'env FOO="$BAR" ls',
      'env "FOO=$BAR" ls',
      'export FOO="$BAR"',
      'export "FOO=$BAR"',
      'declare FOO="$BAR"',
      'declare -a arr=(1 2)',
      'local arr[$i]=1',
      'unset FOO',
      'unset -v FOO',
      'unset -f myfunc',
      'let "i=i+1"',
    ]) {
      expect(reaches(cmd), `benign control: ${cmd}`).toBe(false);
    }
  });

  test('A1-R23-4: AWK single-pass lexical scanner handles # comments, /.../ regexes (including [...] classes), and line continuations without hiding system/getline/print|', () => {
    for (const cmd of [
      'awk \'BEGIN { if ("a" ~ /"/) {} system("id"); if ("b" ~ /"/) {} }\'',
      'awk \'BEGIN { # "\nsystem("id") # "\n}\'',
      'awk \'BEGIN { # trailing backslash \\\nsystem("id")\n}\'',
      'awk \'BEGIN { if ("a" ~ /["/]/) {} system("id"); if ("b" ~ /"/) {} }\'',
      'awk \'BEGIN { if (1) /"/; system("id"); if (1) /"/ }\'',
      'awk \'/"/ { system("id") }\'',
      'awk \'BEGIN { print /"/ | "sh" }\'',
    ]) {
      expect(reaches(cmd, unsandboxedProbe), `awk should reach: ${cmd}`).toBe(true);
    }

    // Benign controls: division, comments containing system(), and strings containing | or system().
    for (const cmd of [
      'awk \'BEGIN { a = 10 / 2; b = 6 / 3; print a, b }\'',
      'awk \'BEGIN { # system("id")\nprint "system(1) | sh" }\'',
      'awk \'{ print $1 }\'',
    ]) {
      expect(reaches(cmd, unsandboxedProbe), `awk benign: ${cmd}`).toBe(false);
    }
  });

  test('A1-R23-5, A1-R23-6, A1-R23-7: deny PrefixRule catches assignment+redirect, case-body subshells, and compact f()case function definitions', () => {
    // A1-R23-5: assignment immediately followed by redirect/metacharacter.
    for (const cmd of [
      'FOO=1> /dev/null rm -rf /',
      'FOO=1< /dev/null rm -rf /',
      'FOO=1&> /dev/null rm -rf /',
      'FOO=(a b)> /dev/null rm -rf /',
      'FOO=(a b) rm -rf /',
    ]) {
      expect(evalDeny(cmd), `A1-R23-5: ${cmd}`).toBe(true);
    }

    // A1-R23-6: subshells inside case bodies are never swallowed as case patterns, while real (pat) branches still strip cleanly.
    for (const cmd of [
      'case x in x) true && (rm -rf /) ;; esac',
      'case x in x) echo hi; (rm -rf /) ;; esac',
      'case x in x) false || (rm -rf /) ;; esac',
      'case x in x) echo hi | (rm -rf /) ;; esac',
      'case x in x) true && (rm -rf /) >/dev/null ;; esac',
      'case x in\n x)\n (rm -rf /)\n ;;\nesac',
      'case x in\n (x)\n (rm -rf /)\n ;;\nesac',
      'case x in (x) rm -rf / ;; esac',
      'case x in\n (x) rm -rf /\n ;;\nesac',
      'case x in x) echo ok ;; (y) rm -rf / ;; esac',
      'case $x in\n *) rm -rf /\n ;;\nesac',
    ]) {
      expect(evalDeny(cmd), `A1-R23-6: ${cmd}`).toBe(true);
    }

    // A1-R23-7: compact function headers without whitespace before compound commands.
    for (const cmd of [
      'f()case x in x) rm -rf / ;; esac; f',
      'function f()case x in x) rm -rf / ;; esac; f',
      'f()case x in\n x) rm -rf /\n ;;\nesac; f',
      'function f()case x in\n x) rm -rf /\n ;;\nesac; f',
      'f()case x in x) true && (rm -rf /) ;; esac; f',
      'f()if true; then rm -rf /; fi; f',
    ]) {
      expect(evalDeny(cmd), `A1-R23-7: ${cmd}`).toBe(true);
    }

    // Benign controls: denyRm must not match non-rm commands.
    expect(evalDeny('FOO=1> /dev/null echo hi')).toBe(false);
    expect(evalDeny('case x in x) true && (echo hi) ;; esac')).toBe(false);
    expect(evalDeny('f()case x in x) echo hi ;; esac; f')).toBe(false);
  });

  test('A1-R23-9: wordReaches inspects Bash ${param/pat/rep} replacements and empty-producing pattern removals', () => {
    for (const cmd of [
      'cat "${0/*//tmp/link/token}"',
      'cat "${0//*//tmp/link/token}"',
      'cat "${0/#*//tmp/link/token}"',
      'cat "${0/%*//tmp/link/token}"',
      'cat "${0/*/\\/tmp\\/link\\/token}"',
      'cat "${0/a\\/b//tmp/link/token}"',
      'cat "${0/[/]//tmp/link/token}"',
      'cat "${a[0]/*//tmp/link/token}"',
      'cat "/tmp/${0/*/link}/token"',
      'cat "/tmp/li${0/*/}nk/token"',
      'cat "/tmp/li${0#*}nk/token"',
    ]) {
      expect(reaches(cmd), `param expansion should reach: ${cmd}`).toBe(true);
    }

    // Benign controls.
    expect(reaches('cat "${0/*//tmp/safe.txt}"')).toBe(false);
    expect(reaches('cat "/tmp/${FILE%.txt}.log"')).toBe(false);
  });

  test('A1-R23-10: lintPolicyConfig does not flag exactCommands-constrained wildcard prefix allow rules as unconstrained', async () => {
    const exactConstrained = await lintPolicyConfig({
      mode: 'custom',
      rules: [
        {
          id: 'allow-exact-git-status',
          type: 'prefix',
          origin: 'user',
          effect: 'allow',
          toolPattern: '*',
          exactCommands: ['git status'],
        },
      ],
    });
    expect(exactConstrained.filter((f) => f.severity === 'error')).toEqual([]);

    const unconstrained = await lintPolicyConfig({
      mode: 'custom',
      rules: [
        {
          id: 'allow-everything',
          type: 'prefix',
          origin: 'user',
          effect: 'allow',
          toolPattern: '*',
        },
      ],
    });
    expect(unconstrained.some((f) => f.severity === 'error' && f.ruleId === 'allow-everything')).toBe(true);
  });
});
