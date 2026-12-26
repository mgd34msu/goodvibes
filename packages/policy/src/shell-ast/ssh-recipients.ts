import { firstChars } from '@goodvibes/contracts';
import type { WalkedProgram } from './command-walk.ts';
import { tokenizeShell } from './tokenizer.ts';

export interface SshSendRecipient {
  readonly program: string;
  readonly kind: 'url' | 'email' | 'host' | 'remote' | 'messaging-api';
  readonly target: string;
}

/**
 * Single source of truth for OpenSSH short flags that take an argument value
 * (including `-P <tag>` added in OpenSSH 8.8, plus `-F`, `-J`, `-o`, `-E`, `-I`, etc.).
 */
export const SSH_VALUE_FLAG_CHARS: ReadonlySet<string> = new Set([
  'B', 'b', 'c', 'D', 'E', 'e', 'F', 'I', 'i', 'J', 'L', 'l', 'm', 'O', 'o', 'P', 'p', 'Q', 'R', 'S', 'W', 'w',
]);

/** `autossh` accepts all OpenSSH value flags plus `-M <port[:echo_port]>`. */
export const AUTOSSH_VALUE_FLAG_CHARS: ReadonlySet<string> = new Set([
  ...SSH_VALUE_FLAG_CHARS,
  'M',
]);

export const MOSH_SAFE_BOOL_OPTS: ReadonlySet<string> = new Set([
  'a', 'n', '4', '6', 'no-init', 'no-ssh-pty', 'help', 'version', 'predict-overwrite',
]);

export const MOSH_SAFE_VALUE_OPTS: ReadonlySet<string> = new Set([
  'p', 'port', 'bind-server', 'family', 'predict', 'experimental-remote-ip',
]);

export function stripIpv6Brackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

export function extractUrlHost(operand: string, schemesRe: RegExp): string | undefined {
  if (!schemesRe.test(operand)) return undefined;
  try {
    const parsed = new URL(operand);
    if (parsed.hostname) return stripIpv6Brackets(parsed.hostname);
  } catch {
    // Fall through to manual extraction
  }
  const authority = operand.replace(schemesRe, '').replace(/\/.*$/, '');
  const withoutUser = authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority;
  const ipv6 = /^\[([^\]]+)\]/.exec(withoutUser);
  if (ipv6?.[1]) return ipv6[1];
  return withoutUser.replace(/:\d+$/, '') || undefined;
}

/** Inspect SSH-family `-o`, `-J`, `-F`, `-I`, and scp/sftp `-S`/`-D`/`-b` option values across `ssh`, `slogin`, `autossh`, `scp`, `sftp`, `rsync`, and `mosh`. */
export function inspectSshOptionValue(
  program: string,
  flagChar: string,
  val: string,
  out: SshSendRecipient[],
  unread: string[],
): void {
  const trimmed = val.trim();
  if (!trimmed) return;
  if (flagChar === 'F') {
    if (trimmed !== '/dev/null' && trimmed.toLowerCase() !== 'none') {
      unread.push(`${program} -F reads SSH host/proxy configuration from "${trimmed}"`);
    }
    return;
  }
  if (flagChar === 'I') {
    if (trimmed.toLowerCase() !== 'none') {
      unread.push(`${program} -I loads PKCS#11 shared library "${trimmed}"`);
    }
    return;
  }
  if ((program === 'scp' || program === 'sftp') && flagChar === 'S') {
    inspectEmbeddedSshCommand(program, '-S', trimmed, undefined, out, unread);
    return;
  }
  if ((program === 'scp' || program === 'sftp') && flagChar === 'D') {
    unread.push(`${program} -D invokes local SFTP server command "${trimmed}"`);
    return;
  }
  if (program === 'sftp' && flagChar === 'b') {
    unread.push(`sftp -b executes batch commands from "${trimmed}"`);
    return;
  }
  if (flagChar === 'J') {
    for (const rawHop of trimmed.split(',')) {
      const hop = rawHop.trim();
      if (!hop) continue;
      const withoutUser = hop.includes('@') ? hop.slice(hop.lastIndexOf('@') + 1) : hop;
      const ipv6 = /^\[([^\]]+)\](?::\d+)?$/.exec(withoutUser);
      const host = ipv6?.[1] ?? withoutUser.replace(/:\d+$/, '');
      if (host) out.push({ program, kind: 'host', target: host });
    }
    return;
  }
  if (flagChar === 'o') {
    const sepMatch = /^([A-Za-z0-9_-]+)\s*(?:=|\s)\s*(.+)$/.exec(trimmed);
    if (!sepMatch) return;
    const key = sepMatch[1]!.toLowerCase();
    const optVal = sepMatch[2]!.trim().replace(/^["']|["']$/g, '');
    if (!optVal) return;
    const lowerVal = optVal.toLowerCase();
    if (key === 'hostname') {
      const host = stripIpv6Brackets(optVal);
      if (host) out.push({ program, kind: 'host', target: host });
    } else if (key === 'proxyjump') {
      if (lowerVal !== 'none') {
        inspectSshOptionValue(program, 'J', optVal, out, unread);
      }
    } else if (
      key === 'proxycommand'
      || key === 'localcommand'
      || key === 'remotecommand'
      || key === 'knownhostscommand'
    ) {
      if (lowerVal !== 'none') {
        unread.push(`${program} -o ${sepMatch[1]!} executes external command "${optVal}"`);
      }
    } else if (key === 'permitlocalcommand') {
      if (lowerVal !== 'no' && lowerVal !== 'false') {
        unread.push(`${program} -o PermitLocalCommand enables local command execution ("${optVal}")`);
      }
    } else if (key === 'pkcs11provider' || key === 'securitykeyprovider') {
      if (lowerVal !== 'none') {
        unread.push(`${program} -o ${sepMatch[1]!} loads external shared library "${optVal}"`);
      }
    } else if (key === 'include') {
      unread.push(`${program} -o Include reads SSH configuration from "${optVal}"`);
    } else if (key === 'match') {
      unread.push(`${program} -o Match evaluates conditional SSH directive "${optVal}"`);
    }
  }
}

/** Parse clustered short flags for ssh/slogin/autossh/scp/sftp while returning any consumed option `(flagChar, value)` pair. */
export function consumeSshClusteredFlag(
  arg: string,
  nextArg: string | undefined,
  valueChars: ReadonlySet<string>,
): { readonly consumedNext: boolean; readonly flagChar?: string; readonly value?: string } {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 2) {
    return { consumedNext: false };
  }
  for (let k = 1; k < arg.length; k += 1) {
    const ch = arg[k]!;
    if (valueChars.has(ch)) {
      if (k === arg.length - 1) {
        return { consumedNext: true, flagChar: ch, ...(nextArg !== undefined ? { value: nextArg } : {}) };
      }
      return { consumedNext: false, flagChar: ch, value: arg.slice(k + 1) };
    }
  }
  return { consumedNext: false };
}

/** Inspect an embedded SSH command string passed via `rsync -e/--rsh` or `mosh --ssh`. */
export function inspectEmbeddedSshCommand(
  outerProgram: string,
  optLabel: string,
  rshCmd: string,
  rshBuilt: boolean | undefined,
  out: SshSendRecipient[],
  unread: string[],
): void {
  if (rshBuilt) {
    unread.push(`${outerProgram} ${optLabel} uses dynamic remote shell command`);
  }
  const trimmedRsh = rshCmd.trim();
  if (!trimmedRsh) return;
  const tokRes = tokenizeShell(trimmedRsh, 256);
  if (tokRes.truncated) {
    unread.push(`${outerProgram} ${optLabel} command "${firstChars(trimmedRsh, 64)}" could not be fully parsed`);
  }
  const rshWords = tokRes.tokens
    .filter((t): t is { readonly kind: 'word'; readonly word: WalkedProgram['words'][number] } => t.kind === 'word')
    .map((t) => t.word);
  if (
    tokRes.tokens.some((t) => t.kind !== 'word')
    || rshWords.some((w) => w.built || w.substitutions.length > 0)
  ) {
    unread.push(`${outerProgram} ${optLabel} command "${firstChars(trimmedRsh, 64)}" contains shell operators or expansions`);
  }
  const rshProg = rshWords[0]?.value.split('/').pop()?.toLowerCase() ?? '';
  if (rshProg === 'ssh' || rshProg === 'slogin' || rshProg === 'autossh') {
    const valueChars = rshProg === 'autossh' ? AUTOSSH_VALUE_FLAG_CHARS : SSH_VALUE_FLAG_CHARS;
    const sshArgs = rshWords.slice(1).map((w) => w.value);
    let afterDoubleDash = false;
    for (let si = 0; si < sshArgs.length; si += 1) {
      const sa = sshArgs[si]!;
      if (!afterDoubleDash && sa === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && sa.startsWith('-') && sa !== '-') {
        const parsedOpt = consumeSshClusteredFlag(sa, sshArgs[si + 1], valueChars);
        if (parsedOpt.consumedNext && parsedOpt.value === undefined) {
          unread.push(`${outerProgram} ${optLabel} has trailing value flag "${sa}" that consumes the outer host operand`);
        } else if (parsedOpt.flagChar && parsedOpt.value !== undefined) {
          inspectSshOptionValue(outerProgram, parsedOpt.flagChar, parsedOpt.value, out, unread);
        }
        if (parsedOpt.consumedNext) si += 1;
        continue;
      }
      pushRemoteShellHost(outerProgram, sa, out);
      unread.push(`${outerProgram} ${optLabel} supplies overriding destination/command operand "${sa}"`);
      break;
    }
  } else if (rshProg) {
    unread.push(`${outerProgram} ${optLabel} invokes custom remote transport "${firstChars(trimmedRsh, 64)}"`);
  }
}

function pushRemoteShellHost(program: string, operand: string, out: SshSendRecipient[]): void {
  const urlHost = extractUrlHost(operand, /^ssh:\/\//i);
  if (urlHost) {
    out.push({ program, kind: 'host', target: urlHost });
    return;
  }
  const withoutUser = operand.includes('@') ? operand.slice(operand.lastIndexOf('@') + 1) : operand;
  const host = stripIpv6Brackets(withoutUser);
  if (host) out.push({ program, kind: 'host', target: host });
}

/** Extract outward host/jump/config recipients for `ssh`, `slogin`, and `autossh`. */
export function extractSshFamilyRecipients(
  program: string,
  prog: WalkedProgram,
  out: SshSendRecipient[],
  unread: string[],
  hasDynamicArgs: boolean,
): void {
  const args = prog.args;
  const valueChars = program === 'autossh' ? AUTOSSH_VALUE_FLAG_CHARS : SSH_VALUE_FLAG_CHARS;
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (!afterDoubleDash && a === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && a.startsWith('-') && a !== '-') {
      const parsedOpt = consumeSshClusteredFlag(a, args[i + 1], valueChars);
      if (parsedOpt.flagChar && parsedOpt.value !== undefined) {
        inspectSshOptionValue(program, parsedOpt.flagChar, parsedOpt.value, out, unread);
      }
      if (parsedOpt.consumedNext) {
        i += 1;
      }
      continue;
    }
    pushRemoteShellHost(program, a, out);
    break;
  }
  if (hasDynamicArgs) {
    unread.push(`${program} uses dynamic operand(s) from variable expansion or xargs stdin`);
  }
}

/** Extract outward host and transport recipients for `mosh` (Perl Getopt::Long options). */
export function extractMoshRecipients(
  prog: WalkedProgram,
  out: SshSendRecipient[],
  unread: string[],
  hasDynamicArgs: boolean,
): void {
  const args = prog.args;
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (!afterDoubleDash && a === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && a.startsWith('-') && a !== '-') {
      const optBody = a.startsWith('--') ? a.slice(2) : a.slice(1);
      const eq = optBody.indexOf('=');
      const optName = (eq >= 0 ? optBody.slice(0, eq) : optBody).toLowerCase();
      if (MOSH_SAFE_BOOL_OPTS.has(optName) && eq < 0) {
        continue;
      }
      if (MOSH_SAFE_VALUE_OPTS.has(optName)) {
        if (eq < 0 && i + 1 < args.length) i += 1;
        continue;
      }
      if (optName.length >= 2 && 'ssh'.startsWith(optName)) {
        const sshVal = eq >= 0 ? optBody.slice(eq + 1) : args[i + 1];
        const sshBuilt = eq >= 0 ? prog.words[i + 1]?.built : prog.words[i + 2]?.built;
        if (eq < 0 && i + 1 < args.length) i += 1;
        if (sshVal !== undefined) {
          inspectEmbeddedSshCommand('mosh', '--ssh', sshVal, sshBuilt, out, unread);
        } else {
          unread.push('mosh --ssh missing remote shell command');
        }
        continue;
      }
      unread.push(`mosh uses executable override or unrecognized option "${a}"`);
      if (eq < 0 && ((optName.length >= 1 && 'client'.startsWith(optName)) || (optName.length >= 2 && 'server'.startsWith(optName))) && i + 1 < args.length) {
        i += 1;
      }
      continue;
    }
    pushRemoteShellHost('mosh', a, out);
    break;
  }
  if (hasDynamicArgs) {
    unread.push('mosh uses dynamic operand(s) from variable expansion or xargs stdin');
  }
}
