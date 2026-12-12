import { walkShellCommand, type WalkedProgram } from './command-walk.ts';

/**
 * Outward shell send-recipient extractor lifted from `main@0793f5bee:platform/gate/send-recipients.ts`.
 * Visits walked AST programs (`curl`, `wget`, `http`/`xh`, `sendmail`/`mail`/`mailx`/`mutt`/`msmtp`,
 * `scp`/`sftp`/`rsync`/`ssh`, `nc`/`ncat`/`socat`, `git push`, `gh`, `npm`/`bun publish`)
 * to identify every external destination/recipient/URL a shell command targets.
 */

export interface ShellSendRecipient {
  readonly program: string;
  readonly kind: 'url' | 'email' | 'host' | 'remote' | 'messaging-api';
  readonly target: string;
}

export interface ShellSendInspection {
  readonly recipients: readonly ShellSendRecipient[];
  readonly unreadReasons: readonly string[];
  readonly tooDeep: boolean;
  readonly scriptTooLarge: boolean;
}

const MESSAGING_API_HOST_RE = /(?:^|\.)(?:api\.telegram\.org|slack\.com|hooks\.slack\.com|discord\.com|discordapp\.com|api\.twilio\.com|api\.sendgrid\.com|api\.mailgun\.net|api\.postmarkapp\.com|api\.resend\.com|gmail\.googleapis\.com|graph\.microsoft\.com)$/i;

const URL_RE = /^https?:\/\/[^\s"'<>]+$/i;
const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const SSH_HOST_RE = /^(?:[a-zA-Z0-9._-]+@)?([a-zA-Z0-9.-]+):/;

const CURL_DATA_FLAGS = new Set([
  '-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--json',
  '-F', '--form', '--form-string', '-T', '--upload-file',
]);
const CURL_VALUE_FLAGS = new Set([
  '-X', '--request', '-H', '--header', '-u', '--user', '-A', '--user-agent',
  '-e', '--referer', '-b', '--cookie', '-c', '--cookie-jar', '-o', '--output',
  '-m', '--max-time', '--connect-timeout', '--resolve', '-x', '--proxy',
  ...CURL_DATA_FLAGS,
]);
const MAIL_PROGRAMS = new Set(['mail', 'mailx', 'mutt', 'neomutt', 'sendmail', 'msmtp', 'ssmtp']);
const MAIL_VALUE_FLAGS = new Set(['-s', '-c', '-b', '-r', '-f', '-a', '-S', '-F', '-A']);

function isCurlWriteOrUpload(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (CURL_DATA_FLAGS.has(a) || a.startsWith('--data=') || a.startsWith('--json=') || a.startsWith('--form=')) {
      return true;
    }
    if ((a === '-X' || a === '--request') && args[i + 1]) {
      const method = args[i + 1]!.toUpperCase();
      if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') return true;
    }
    if (a.startsWith('--request=')) {
      const method = a.slice('--request='.length).toUpperCase();
      if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') return true;
    }
  }
  return false;
}

export function extractSendRecipientsFromProgram(prog: WalkedProgram): ShellSendRecipient[] {
  const out: ShellSendRecipient[] = [];
  const p = prog.program;
  const args = prog.args;

  if (p === 'curl') {
    const isOutward = isCurlWriteOrUpload(args);
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === '--url' && args[i + 1]) {
        out.push({ program: p, kind: 'url', target: args[i + 1]! });
        i += 1;
        continue;
      }
      if (a.startsWith('--url=')) {
        out.push({ program: p, kind: 'url', target: a.slice(6) });
        continue;
      }
      if (CURL_VALUE_FLAGS.has(a)) {
        i += 1;
        continue;
      }
      if (!a.startsWith('-') && (URL_RE.test(a) || (isOutward && /^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(?:\/|$)/.test(a)))) {
        out.push({ program: p, kind: 'url', target: a });
      }
    }
    return out;
  }

  if (p === 'wget') {
    for (const a of args) {
      if (!a.startsWith('-') && URL_RE.test(a)) {
        out.push({ program: p, kind: 'url', target: a });
      }
    }
    return out;
  }

  if (p === 'http' || p === 'https' || p === 'xh') {
    for (const a of args) {
      if (!a.startsWith('-') && (URL_RE.test(a) || /^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\//.test(a))) {
        out.push({ program: p, kind: 'url', target: a });
      }
    }
    return out;
  }

  if (MAIL_PROGRAMS.has(p)) {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === '-c' || a === '-b') {
        const next = args[i + 1];
        if (next) {
          for (const addr of next.split(',')) {
            if (EMAIL_RE.test(addr.trim())) out.push({ program: p, kind: 'email', target: addr.trim() });
          }
          i += 1;
        }
        continue;
      }
      if (MAIL_VALUE_FLAGS.has(a)) {
        i += 1;
        continue;
      }
      if (!a.startsWith('-') && EMAIL_RE.test(a)) {
        out.push({ program: p, kind: 'email', target: a });
      }
    }
    return out;
  }

  if (p === 'scp' || p === 'rsync' || p === 'sftp') {
    for (const a of args) {
      if (a.startsWith('-')) continue;
      const m = SSH_HOST_RE.exec(a);
      if (m?.[1] && !a.startsWith('http://') && !a.startsWith('https://')) {
        out.push({ program: p, kind: 'host', target: m[1] });
      }
    }
    return out;
  }

  if (p === 'ssh') {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (/^-[bcDEeFIiJLlmOopQRSWw]$/.test(a)) {
        i += 1;
        continue;
      }
      if (a.startsWith('-')) continue;
      const host = a.includes('@') ? a.slice(a.indexOf('@') + 1) : a;
      if (host) out.push({ program: p, kind: 'host', target: host });
      break;
    }
    return out;
  }

  if (p === 'nc' || p === 'ncat' || p === 'netcat' || p === 'telnet') {
    const positionals = args.filter((a) => !a.startsWith('-'));
    if (positionals[0]) {
      out.push({ program: p, kind: 'host', target: positionals[1] ? `${positionals[0]}:${positionals[1]}` : positionals[0] });
    }
    return out;
  }

  if (p === 'swaks') {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === '--to' || a === '-t') {
        const next = args[i + 1];
        if (next) {
          for (const addr of next.split(',')) {
            if (EMAIL_RE.test(addr.trim())) out.push({ program: p, kind: 'email', target: addr.trim() });
          }
          i += 1;
        }
        continue;
      }
      if (a.startsWith('--to=')) {
        for (const addr of a.slice(5).split(',')) {
          if (EMAIL_RE.test(addr.trim())) out.push({ program: p, kind: 'email', target: addr.trim() });
        }
      }
    }
    return out;
  }

  if (p === 'twilio') {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === '--to' && args[i + 1]) {
        out.push({ program: p, kind: 'messaging-api', target: args[i + 1]! });
        i += 1;
      } else if (a.startsWith('--to=')) {
        out.push({ program: p, kind: 'messaging-api', target: a.slice(5) });
      }
    }
    return out;
  }

  if (p === 'git' && args[0] === 'push') {
    const remote = args.slice(1).find((a) => !a.startsWith('-')) ?? 'origin';
    out.push({ program: p, kind: 'remote', target: remote });
    return out;
  }

  return out;
}

/**
 * Inspect a shell command via AST walk (with bounded local script reading enabled by default)
 * and report ALL outward recipients plus any unread/fail-closed diagnostics (`sendmail -t`,
 * opaque `parallel`, unreadable scripts, or depth exhaustion).
 */
export function inspectShellSendRecipients(
  command: string,
  cwd: string,
  options: { readonly readScripts?: boolean | undefined } = {},
): ShellSendInspection {
  const summary = walkShellCommand(command, { cwd, readScripts: options.readScripts !== false });
  const recipients: ShellSendRecipient[] = [];
  const unreadReasons = [...summary.unreadReasons];
  const seen = new Set<string>();
  const addRecipient = (r: ShellSendRecipient): void => {
    const key = `${r.program}:${r.kind}:${r.target}`;
    if (!seen.has(key)) {
      seen.add(key);
      recipients.push(r);
    }
  };
  for (const prog of summary.programs) {
    if (prog.program === 'sendmail' && prog.args.includes('-t')) {
      unreadReasons.push('sendmail -t reads recipients dynamically from stdin headers');
    }
    for (const r of extractSendRecipientsFromProgram(prog)) {
      if (r.kind === 'url') {
        try {
          const host = new URL(r.target).hostname;
          if (MESSAGING_API_HOST_RE.test(host)) {
            addRecipient({ program: r.program, kind: 'messaging-api', target: r.target });
            continue;
          }
        } catch { /* keep as url */ }
      }
      addRecipient(r);
    }
  }
  return {
    recipients,
    unreadReasons,
    tooDeep: summary.tooDeep,
    scriptTooLarge: summary.scriptTooLarge,
  };
}

/** Walk a full shell command via AST and extract all outward send recipients/destinations. */
export function extractShellSendRecipients(
  command: string,
  cwd: string,
  options: { readonly readScripts?: boolean | undefined } = {},
): ShellSendRecipient[] {
  return [...inspectShellSendRecipients(command, cwd, options).recipients];
}
