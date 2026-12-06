// Proves: Bounded AST truncation fail-closed in command-walk, xargs/find runtime placeholder and stdin shell -c fail-closed, Bash for ((...)) { ... } brace-body loops across all parsers, wordReaches empty-expansion and raw quote-split splicing, GNU parallel multi-group ::: / :::+ combinations and numbered placeholders, AWK ARGV and @func indirect calls, send-recipients curl --no-head/--url-query/--expand-*/--data-urlencode name@a=b + wget --no-spider + HTTPie bracket-nested keys, arithmetic-context protected-env writes across let/$((...))/for ((...))/subscripts/[[ -eq ]]/declare -i and unquoted heredoc ${...}, git difftool/mergetool/init.templatedir config keys, prefix-rule metacharacter-adjacent coproc NAME(cmd) and case in(x), git clean --no-dry-run / -e -n and git restore --no-staged / -s -S, and policyImpact preserving full URL scheme/port for network-scope rules.
// Red when: Any of A1-R24-1 through A1-R24-12 regresses, fails open on truncation/placeholders/combinations/negations/arithmetic writes, or falsely blocks benign controls.
import { describe, expect, test } from 'bun:test';
import { commandWalker } from '../platform/src/platform/gate/command-walk.js';
import { neverRunMatchIn, parseNeverRunPattern } from '../platform/src/platform/gate/never-run.js';
import { reachesPastTheGate, type ProductReachProbe } from '../platform/src/platform/gate/product-commands.js';
import { commandRecipients } from '../platform/src/platform/gate/send-recipients.js';
import { unrecoverableDeletionIn } from '../platform/src/platform/gate/unrecoverable-commands.js';
import { parseCommandASTBounded } from '../platform/src/platform/runtime/permissions/normalization/parser.js';
import { MAX_INPUT_LENGTH, MAX_TOKEN_COUNT } from '../platform/src/platform/runtime/permissions/normalization/tokenizer.js';
import { policyImpact } from '../platform/src/platform/runtime/permissions/policy-impact.js';
import type { PermissionAuditEntry } from '../platform/src/platform/runtime/permissions/policy-runtime.js';
import { evaluatePrefixRule } from '../platform/src/platform/runtime/permissions/rules/prefix.js';
import type { NetworkScopeRule, PrefixRule } from '../platform/src/platform/runtime/permissions/types.js';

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

const neverGitPush = [parseNeverRunPattern('git push')!];
const matchesNeverGitPush = (cmd: string): boolean =>
  neverRunMatchIn({ commands: [{ text: cmd }], argv: [], code: [], pieces: [] }, neverGitPush, PROJECT_DIR) !== undefined;

describe('R24 Track A1 security proofs', () => {
  test('A1-R24-1: command-walk fails closed via onUnread when tokenization truncates past token or length limits', () => {
    const manyTokens = `echo ${Array.from({ length: MAX_TOKEN_COUNT + 10 }, () => 'a').join(' ')}; rm -rf /tmp/x`;
    const overLength = `echo ${'x'.repeat(MAX_INPUT_LENGTH + 32)}; rm -rf /tmp/x`;

    expect(parseCommandASTBounded(manyTokens).truncated).toBe(true);
    expect(parseCommandASTBounded(overLength).truncated).toBe(true);
    expect(parseCommandASTBounded('echo ok').truncated).toBe(false);

    expect(destroys(manyTokens)?.unread).toBe(true);
    expect(destroys(overLength)?.unread).toBe(true);
    expect(matchesNeverGitPush(`echo ${Array.from({ length: MAX_TOKEN_COUNT + 10 }, () => 'a').join(' ')}; git push`)).toBe(true);
    expect(recipients(`echo ${Array.from({ length: MAX_TOKEN_COUNT + 10 }, () => 'a').join(' ')}; curl -d to=a@b.com https://api.resend.com/emails`)).toBeUndefined();

    // Product-commands splits without truncation and still inspects trailing commands.
    expect(reaches(`echo ${Array.from({ length: MAX_TOKEN_COUNT + 10 }, () => 'a').join(' ')}; goodvibes do`)).toBe(true);

    // Benign control: short non-truncated command stays unaffected.
    expect(destroys('echo a b c')).toBeUndefined();
    expect(matchesNeverGitPush('echo a b c')).toBe(false);
    expect(recipients('echo a b c')).toEqual([]);
  });

  test('A1-R24-2: xargs sh -c and xargs -I / find -exec runtime placeholders fail closed across all command-string consumers', () => {
    const walkUnread = commandWalker<string>(() => undefined, {
      directory: PROJECT_DIR,
      tooDeep: () => 'too-deep',
      onScriptTooLarge: () => 'too-large',
      onUnread: (what) => what,
    });

    // xargs feeding stdin command string to sh -c / bun exec
    for (const cmd of [
      'echo "rm -rf /tmp/x" | xargs sh -c',
      'xargs -0 sh -c',
      'xargs bash -c',
      'xargs bun exec',
    ]) {
      expect(walkUnread.command(cmd), `walkUnread: ${cmd}`).toBeDefined();
      expect(destroys(cmd)?.unread, `destroys: ${cmd}`).toBe(true);
      expect(matchesNeverGitPush(cmd), `never: ${cmd}`).toBe(true);
      expect(recipients(cmd), `recipients: ${cmd}`).toBeUndefined();
    }

    // Runtime placeholders (`{}` / custom `-I %`) inside command-string consumers
    for (const cmd of [
      "xargs -I {} sh -c '{}'",
      "xargs -I % sh -c 'echo ok; %'",
      "find . -exec sh -c '{}' ';'",
      "find . -exec sh -c 'echo {}' ';'",
      "xargs -I {} flock /tmp/l -c '{}'",
      "find . -exec flock /tmp/l -c '{}' ';'",
      "xargs -I {} script -c '{}'",
      "xargs -I {} fish -c '{}'",
      "xargs -I {} fish -C '{}'",
      "xargs -I {} watch '{}'",
      "xargs -I {} sudo -s '{}'",
      "xargs -I {} bun exec '{}'",
      "find . -exec env -S '{}' ';'",
    ]) {
      expect(destroys(cmd), `destroys: ${cmd}`).toBeDefined();
      expect(matchesNeverGitPush(cmd), `never: ${cmd}`).toBe(true);
      expect(recipients(cmd), `recipients: ${cmd}`).toBeUndefined();
      expect(reaches(cmd), `reaches: ${cmd}`).toBe(true);
    }

    // Benign controls: safe idioms without placeholder splicing or stdin -c stay allowed.
    expect(destroys('sh -c "cd $DIR && make"')).toBeUndefined();
    expect(matchesNeverGitPush('sh -c "cd $DIR && make"')).toBe(false);
    expect(destroys("find . -exec sh -c 'echo \"$1\"' _ {} ';'")).toBeUndefined();
    expect(reaches("find . -exec echo {} +")).toBe(false);
  });

  test('A1-R24-3: Bash C-style for ((...)) { ... } and for ((...)){ ... } brace-body loops are walked across all parsers', () => {
    for (const cmd of [
      'for ((i=0;i<1;i++)) { rm -rf /tmp/x; }',
      'for ((i=0;i<1;i++)){ rm -rf /tmp/x; }',
      'for ((i=0;i<1;i++)){(rm -rf /tmp/x);}',
      'for ((i=0;i<1;i++)); { rm -rf /tmp/x; }',
      'for x in a; { rm -rf /tmp/x; }',
    ]) {
      expect(destroys(cmd), `destroys: ${cmd}`).toBeDefined();
      expect(evalDeny(cmd), `deny: ${cmd}`).toBe(true);
    }

    for (const cmd of [
      'for ((i=0;i<1;i++)) { goodvibes do; }',
      'for ((i=0;i<1;i++)){ goodvibes do; }',
      'for ((i=0;i<1;i++)){(goodvibes do);}',
    ]) {
      expect(reaches(cmd), `reaches: ${cmd}`).toBe(true);
    }

    expect(matchesNeverGitPush('for ((i=0;i<1;i++)){ git push; }')).toBe(true);
    expect(recipients('for ((i=0;i<1;i++)){ mail bob@evil.com; }')).toEqual(['bob@evil.com']);

    // Benign controls
    expect(destroys('for ((i=0;i<1;i++)) { echo ok; }')).toBeUndefined();
    expect(reaches('for ((i=0;i<1;i++)){ echo ok; }')).toBe(false);
    expect(evalDeny('for ((i=0;i<1;i++)){ echo ok; }')).toBe(false);
  });

  test('A1-R24-4: wordReaches catches empty-expansion splicing (${x}, ${x^}, ${x,}, ${x@Q}, ${!x}) and quote-split raw words', () => {
    for (const cmd of [
      'cat ~/.good${x}vibes/operator-token',
      'cat ~/.good${x^}vibes/operator-token',
      'cat ~/.good${x,}vibes/operator-token',
      'cat ~/.good${x@Q}vibes/operator-token',
      'cat ~/.good${!x}vibes/operator-token',
      'cat ~/.good$x""vibes/operator-token',
      "cat ~/.good$x''vibes/operator-token",
      'cat "$HOME/.good$x""vibes/operator-token"',
      'cat ~/.good$(true)vibes/operator-token',
      'cat < ~/.good$x""vibes/operator-token',
    ]) {
      expect(reaches(cmd), `reaches: ${cmd}`).toBe(true);
    }

    // Benign controls: unrelated variables/paths stay false.
    expect(reaches('cat ~/notes/${x}.txt')).toBe(false);
    expect(reaches('cat "$HOME/notes/$x""suffix.txt"')).toBe(false);
  });

  test('A1-R24-5: GNU parallel preserves ::: / :::+ input groups, numbered placeholders, and fails closed above combination cap', () => {
    for (const cmd of [
      "parallel 'git {1} {2}' ::: push ::: --force",
      "parallel 'git {1} {2}' ::: status push ::: --help --force",
      "parallel 'git {1} {2}' ::: push :::+ --force",
      "parallel 'git {1} {2}' ::: status push :::+ --help --force",
      "parallel '{1} {2} {3}' ::: git ::: push ::: --force",
      "parallel 'git {1} {2.}' ::: push ::: --force.bak",
      'parallel git ::: status push ::: --help --force',
      "parallel ::: 'git push' ::: '--force'",
      "parallel 'git {1} {3}' ::: push ::: --force",
      "parallel 'git {-1}' ::: --force",
      "parallel 'echo {}' ::: 1 2 3 4 5 6 7 8 9 ::: 1 2 3 4 5 6 7 8 9",
    ]) {
      expect(destroys(cmd), `destroys: ${cmd}`).toBeDefined();
    }

    expect(matchesNeverGitPush("parallel 'git {1} {2}' ::: push ::: --force")).toBe(true);
    expect(reaches('parallel git ::: status -c ::: status core.sshCommand=evil')).toBe(true);

    // Benign controls
    expect(destroys("parallel 'echo {1} {2}' ::: a b ::: c d")).toBeUndefined();
    expect(destroys("parallel 'convert {} {.}.png' ::: a.jpg")).toBeUndefined();
    expect(reaches('parallel echo ::: a b ::: c d')).toBe(false);
  });

  test('A1-R24-6: awkCodeReaches catches POSIX AWK ARGV self-file reads and GNU AWK @func indirect calls', () => {
    for (const cmd of [
      `awk 'BEGIN { ARGV[ARGC++] = ENVIRON["HOME"] "/.goodvibes/operator-token" } { print }'`,
      `gawk 'BEGIN { f = "sys" "tem"; @f("id") }'`,
      `awk 'BEGIN { fn = "evil"; @fn() }'`,
    ]) {
      expect(reaches(cmd, unsandboxedProbe), `unsandboxed awk: ${cmd}`).toBe(true);
    }

    // Benign control: `@` inside string literal or regex is stripped, and plain field printing stays false.
    expect(reaches(`awk '/@foo/ { print "a@b.com", $1 }' data.txt`, unsandboxedProbe)).toBe(false);
  });

  test('A1-R24-7: send-recipients handles curl --no-head, --url-query, --expand-*, --data-urlencode name@a=b, wget --no-spider, and HTTPie bracket keys', () => {
    // curl --no-head resets -I/--head
    expect(recipients('curl --head --no-head -d \'{"to":"victim@example.com"}\' https://api.resend.com/emails')).toEqual(['victim@example.com']);
    expect(recipients('curl -I --no-head -d \'{"to":"victim@example.com"}\' https://api.resend.com/emails')).toEqual(['victim@example.com']);

    // curl --url-query parses key=value and fails closed on @file and + forms
    expect(recipients('curl --url-query "channel=C123" https://slack.com/api/chat.postMessage')).toEqual(['C123']);
    expect(recipients('curl --url-query "to@secret.txt" https://api.resend.com/emails')).toBeUndefined();
    expect(recipients('curl --url-query "+to=victim@example.com" https://api.resend.com/emails')).toBeUndefined();

    // curl --expand-* fails closed on send endpoints
    for (const cmd of [
      'curl --variable t=victim@example.com --expand-json \'{"to":"{{t}}"}\' https://api.resend.com/emails',
      'curl --variable d=to=victim@example.com --expand-data "{{d}}" https://api.resend.com/emails',
      'curl --variable q=channel=C123 --expand-url-query "{{q}}" https://slack.com/api/chat.postMessage',
      'curl --variable f=to=victim@example.com --expand-form "{{f}}" https://api.resend.com/emails',
      'curl --variable c=evil.cfg --expand-config "{{c}}" https://api.resend.com/emails',
      'curl -I --variable m=POST --expand-request "{{m}}" https://api.resend.com/emails',
      'curl --expand-url "https://api.resend.com/emails" -d \'{"to":"a@b.com"}\'',
    ]) {
      expect(recipients(cmd), `curl --expand: ${cmd}`).toBeUndefined();
    }

    // curl --data-urlencode name@a=b fails closed (reads file `a=b`) while name=a@b.com stays readable
    expect(recipients('curl --data-urlencode "to@a=b" https://api.resend.com/emails')).toBeUndefined();
    expect(recipients('curl --data-urlencode "@a=b" https://api.resend.com/emails')).toBeUndefined();
    expect(recipients('curl --data-urlencode "to=alice@example.com" https://api.resend.com/emails')).toEqual(['alice@example.com']);

    // wget --no-spider resets --spider
    expect(recipients('wget --spider --no-spider --post-data=\'{"to":"victim@example.com"}\' https://api.resend.com/emails')).toEqual(['victim@example.com']);

    // HTTPie bracket-nested JSON keys fail closed
    expect(recipients('http POST https://api.resend.com/emails to=allowed@example.com bcc[]=evil@attacker.com')).toBeUndefined();
    expect(recipients('http POST https://api.sendgrid.com/v3/mail/send to=allowed@example.com personalizations[0][to][0][email]=evil@attacker.com')).toBeUndefined();
    expect(recipients('xh POST https://api.resend.com/emails \'to[0]:="evil@attacker.com"\'')).toBeUndefined();

    // Benign controls
    expect(recipients('curl --head https://api.resend.com/emails')).toEqual([]);
    expect(recipients('curl --expand-header "X-Test: {{v}}" https://example.com')).toEqual([]);
    expect(recipients('wget --spider https://api.resend.com/emails')).toEqual([]);
  });

  test('A1-R24-8: arithmetic contexts (let, $((...)), for ((...)), subscripts, [[ -eq ]], declare -i) and unquoted heredoc ${...} catch protected-env writes', () => {
    for (const cmd of [
      'let "$X"',
      'let "PATH++"',
      'let "++PATH"',
      'let "BASH_ENV--"',
      'echo $((PATH=0))',
      'echo $((BASH_ENV++))',
      'echo $((++LD_PRELOAD))',
      'for ((PATH=0; i<1; i++)); do echo ok; done',
      'for ((i=0; i<1; PATH++)); do echo ok; done',
      'a[PATH=0]=1',
      'declare a[PATH=0]=1',
      'echo "${a[PATH=0]}"',
      'echo "${x:PATH=0:1}"',
      "unset 'a[PATH=0]'",
      '[[ PATH=0 -eq 0 ]]',
      '[[ 0 -ne BASH_ENV++ ]]',
      'declare -i x="PATH=0"',
      'typeset -i x="BASH_ENV++"',
      'local -i x="LD_PRELOAD=0"',
      'declare -i x; x="PATH=0"',
      'cat <<EOF\n${BASH_ENV:=/tmp/evil.sh}\nEOF',
      'cat <<EOF\n${a[PATH=0]}\nEOF',
      'cat <<EOF\n$((PATH=0))\nEOF',
    ]) {
      expect(reaches(cmd), `arith/heredoc reach: ${cmd}`).toBe(true);
    }

    // Benign controls: non-protected arithmetic and quoted heredocs stay false.
    for (const cmd of [
      'let "i=i+1"',
      'echo $(( 1 + 2 ))',
      'for ((i=0; i<1; i++)); do echo ok; done',
      '[[ $count -eq 0 ]]',
      'declare -i x="1+2"',
      'local arr[$i]=1',
      "cat <<'EOF'\n${BASH_ENV:=/tmp/evil.sh}\nEOF",
    ]) {
      expect(reaches(cmd), `benign arith/heredoc: ${cmd}`).toBe(false);
    }
  });

  test('A1-R24-9: git difftool.*, mergetool.*, and init.templatedir config keys reach past the gate', () => {
    for (const cmd of [
      "git -c difftool.x.cmd='id' difftool -y -t x",
      "git -c mergetool.x.cmd='id' mergetool -t x",
      'git -c init.templateDir=/tmp/evil-tpl init /tmp/repo',
      "git config difftool.x.cmd 'id'",
      "git config mergetool.x.cmd 'id'",
      'git config init.templateDir /tmp/evil-tpl',
      'git config --rename-section foo difftool.b',
      'git config --rename-section foo mergetool.b',
      'git config --rename-section foo init',
    ]) {
      expect(reaches(cmd), `git config: ${cmd}`).toBe(true);
    }

    // Benign git config key
    expect(reaches('git -c user.name=Alice status')).toBe(false);
  });

  test('A1-R24-10: deny PrefixRule catches metacharacter-adjacent coproc NAME(cmd) and case x in(x) cmd', () => {
    for (const cmd of [
      'coproc MYPROC(rm -rf /tmp/x)',
      'case x in(x) rm -rf /tmp/x ;; esac',
      'case x\nin(x) rm -rf /tmp/x ;; esac',
    ]) {
      expect(evalDeny(cmd), `deny: ${cmd}`).toBe(true);
    }

    expect(evalDeny('coproc MYPROC(echo ok)')).toBe(false);
    expect(evalDeny('case x in(x) echo ok ;; esac')).toBe(false);
  });

  test('A1-R24-11: git clean tracks --no-dry-run and -e value flags in order (and git restore tracks --no-staged and -s value flags)', () => {
    // git clean dry-run overridden or spoofed via -e
    for (const cmd of [
      'git clean -n --no-dry-run -fd',
      'git clean --dry-run --no-dry-run -fd',
      'git clean -dn --no-dry-run -f',
      'git clean -e -n -fd',
      'git clean -en -fd',
      'git clean -fe -n -d',
    ]) {
      expect(destroys(cmd), `destroys clean: ${cmd}`).toBeDefined();
    }

    // git clean benign dry-runs
    for (const cmd of [
      'git clean -n',
      'git clean --dry-run',
      'git clean -dn',
      'git clean --no-dry-run -n',
    ]) {
      expect(destroys(cmd), `safe clean: ${cmd}`).toBeUndefined();
    }

    // git restore negation and -s value-flag sibling
    expect(destroys('git restore --staged --no-staged file.txt')).toBeDefined();
    expect(destroys('git restore -s -S file.txt')).toBeDefined();
    expect(destroys('git restore --staged file.txt')).toBeUndefined();
    expect(destroys('git restore --staged --worktree --no-worktree file.txt')).toBeUndefined();
  });

  test('A1-R24-12: policyImpact preserves full URL scheme and port in subjects.hosts for network-scope simulation', () => {
    const denyPort8443: NetworkScopeRule = {
      id: 'deny-api-8443',
      type: 'network-scope',
      origin: 'user',
      effect: 'deny',
      toolPattern: 'fetch',
      hostPatterns: ['api.example.com'],
      ports: [8443],
    };
    const call: PermissionAuditEntry = {
      callId: 'c1',
      tool: 'fetch',
      category: 'network',
      riskLevel: 'low',
      classification: 'network',
      summary: 'fetch api',
      reasons: [],
      target: 'https://api.example.com:8443/v1/items',
      host: 'api.example.com',
      requestedAt: 1,
    };

    const impact = policyImpact({
      currentRules: [],
      candidateRules: [denyPort8443],
      projectRoot: PROJECT_DIR,
      calls: [call],
    });
    expect(impact.checkedCalls).toBe(1);
    expect(impact.changed).toHaveLength(1);
    expect(impact.changed[0]?.before).toBe('allow');
    expect(impact.changed[0]?.after).toBe('deny');

    // Control: default HTTPS port (443) must NOT match a port-8443-only rule.
    const httpsDefaultPortCall: PermissionAuditEntry = {
      ...call,
      callId: 'c2',
      target: 'https://api.example.com/v1/items',
    };
    const unaffected = policyImpact({
      currentRules: [],
      candidateRules: [denyPort8443],
      projectRoot: PROJECT_DIR,
      calls: [httpsDefaultPortCall],
    });
    expect(unaffected.changed).toHaveLength(0);
  });
});
