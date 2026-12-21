import type { WalkedProgram } from './command-walk.ts';
import { canDynamicWordBeFlag } from './option-flag-specs.ts';

export const SWAKS_PERL_VAL_SPECS: ReadonlyArray<readonly [string, number]> = [
  ['--to', 4], ['--cc', 4], ['--bcc', 4], ['--config', 6], ['--server', 5], ['--header', 5],
  ['--h-to', 5], ['--h-cc', 5], ['--h-bcc', 5], ['--h-subject', 5], ['--from', 4],
  ['--port', 4], ['--body', 4], ['--data', 4], ['--attach', 5], ['--auth-user', 8],
  ['--auth-password', 8], ['--auth', 6], ['--helo', 5], ['--ehlo', 5], ['--timeout', 5],
  ['--quit-after', 5],
];

export const SWAKS_SHORT_VAL_MAP: ReadonlyMap<string, string> = new Map([
  ['-t', '--to'], ['-f', '--from'], ['-s', '--server'], ['-p', '--port'],
  ['-d', '--data'], ['-au', '--auth-user'], ['-ap', '--auth-password'], ['-q', '--quit-after'],
]);

export const SWAKS_SAFE_BOOLS: ReadonlySet<string> = new Set([
  '--tls', '-tls', '--tls-optional', '--tls-on-connect', '--silent', '-S', '--hide-all',
  '--hide-informational', '--hide-send', '--hide-receive', '--suppress-data', '--help', '--version',
]);

export const GIT_SEND_EMAIL_PERL_VAL_SPECS: ReadonlyArray<readonly [string, number]> = [
  ['--to-cmd', 6], ['--cc-cmd', 6], ['--sendmail-cmd', 7], ['--header-cmd', 6],
  ['--to', 4], ['--cc', 4], ['--bcc', 4], ['--from', 4], ['--subject', 5],
  ['--smtp-server-port', 15], ['--smtp-server', 10], ['--smtp-user', 9], ['--smtp-pass', 9],
  ['--smtp-encryption', 9], ['--identity', 5], ['--in-reply-to', 5], ['--reply-to', 5],
  ['--confirm', 6], ['--suppress-cc', 6], ['--8bit-encoding', 5], ['--transfer-encoding', 5],
];

export const GIT_SEND_EMAIL_SAFE_BOOLS: ReadonlySet<string> = new Set([
  '--dry-run', '--annotate', '--compose', '--quiet', '--thread', '--no-thread',
  '--chain-reply-to', '--no-chain-reply-to', '--validate', '--no-validate',
  '--signed-off-by-cc', '--no-signed-off-by-cc', '--suppress-from', '--no-suppress-from',
  '--help',
]);

/**
 * Prefix-aware Perl `Getopt::Long` parser for `git send-email` and `swaks`.
 * Matches both `--opt` and `-opt` forms with unambiguous case-insensitive prefixes,
 * tracks `prevFlagCouldTakeValue` across `--`, flags dynamic/globbed options, and
 * records an `unread` reason on any unrecognized or ambiguous abbreviated option.
 */
export function parsePerlGetoptLong(
  args: readonly string[],
  prog: WalkedProgram,
  argOffset: number,
  cmdLabel: string,
  valueSpecs: ReadonlyArray<readonly [string, number]>,
  shortValFlags: ReadonlyMap<string, string>,
  safeBoolNames: ReadonlySet<string>,
  unread: string[],
): Map<string, string[]> {
  const values = new Map<string, string[]>();
  const add = (key: string, val: string): void => {
    const arr = values.get(key);
    if (arr) arr.push(val);
    else values.set(key, [val]);
  };
  let prevFlagCouldTakeValue = false;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    const word = prog.words[argOffset + i];
    if (tok === '--') {
      if (prevFlagCouldTakeValue) {
        prevFlagCouldTakeValue = false;
        continue;
      }
      break;
    }
    prevFlagCouldTakeValue = false;
    if (canDynamicWordBeFlag(tok, Boolean(word?.built), word?.hasUnquotedGlob ? word.raw : false)) {
      unread.push(`${cmdLabel} uses dynamic or globbed option "${tok}"`);
      continue;
    }
    if (!tok.startsWith('-') || tok === '-') continue;
    const eq = tok.indexOf('=');
    const rawFlag = eq > 0 ? tok.slice(0, eq) : tok;
    const eqVal = eq > 0 ? tok.slice(eq + 1) : undefined;
    const shortMapped = shortValFlags.get(rawFlag);
    if (shortMapped !== undefined) {
      if (eqVal !== undefined) add(shortMapped, eqVal);
      else if (i + 1 < args.length) add(shortMapped, args[++i]!);
      continue;
    }
    const normalized = rawFlag.startsWith('--') ? rawFlag.toLowerCase() : `--${rawFlag.slice(1).toLowerCase()}`;
    const matchedVal = valueSpecs.find(
      ([full, minLen]) => normalized.length >= minLen && normalized.length <= full.length && full.startsWith(normalized),
    );
    if (matchedVal) {
      if (eqVal !== undefined) add(matchedVal[0], eqVal);
      else if (i + 1 < args.length) add(matchedVal[0], args[++i]!);
      continue;
    }
    if (safeBoolNames.has(normalized) || safeBoolNames.has(rawFlag)) continue;
    unread.push(`${cmdLabel} uses unrecognized or abbreviated option "${tok}"`);
    if (eq < 0) prevFlagCouldTakeValue = true;
  }
  return values;
}
