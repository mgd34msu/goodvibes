import { walkShellCommand, type WalkedProgram } from './command-walk.ts';
import { expandShellBraces, tokenizeShell } from './tokenizer.ts';
import { resolvePathFollowSymlinks } from './walk-paths.ts';
import {
  parseSocatCliArgs,
  splitSocatAddressKeywordAndRest,
  splitSocatAddressParamAndOptions,
  splitSocatDualAddresses,
  unquoteSocatArg,
} from './walk-types.ts';

/**
 * Outward shell send-recipient extractor lifted from `main@0793f5bee:platform/gate/send-recipients.ts`.
 * Visits walked AST programs (`curl`, `wget`, `http`/`https`/`xh`/`xhs`, `sendmail`/`msmtp`/`ssmtp`/`exim`,
 * `mail`/`mailx`/`s-nail`/`mutt`/`neomutt`/`swaks`, `twilio`, `scp`/`sftp`/`rsync`/`ssh`,
 * `nc`/`ncat`/`socat`, `git push`, `gh`, `npm`/`pnpm`/`yarn`/`bun publish`) to identify every external
 * destination/recipient/URL a shell command targets and flag unreadable sends fail-closed.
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

type Fields = Map<string, unknown[]>;

const URL_RE = /^(?:https?|ftps?|sftp|tftp|smtps?|imaps?|pop3s?|ldaps?|scp|gophers?|dict|telnet|wss?|mqtts?|smbs?|rtsps?):\/\/[^\s"'<>]+$/i;
const CURL_SCHEMELESS_HOST_RE = /^(?:[^\s@/?#]+@)?(?:(?:(?:0x[0-9a-fA-F]+|0[0-7]+|[1-9]\d{0,2}|0)\.){1,3}(?:0x[0-9a-fA-F]+|0[0-7]+|[1-9]\d{0,2}|0)|0x[0-9a-fA-F]+|0[0-7]{1,12}|\d{1,10}|\[[0-9a-fA-F:]+\]|localhost|[a-zA-Z0-9.-]+\.(?:[a-zA-Z]{2,}|xn--[a-zA-Z0-9]{2,})\.?)(?::\d+)?(?:\/|\?|#|$)/i;
const SYSTEM_BINARY_FOLDERS: readonly string[] = ['/usr/', '/bin/', '/sbin/', '/opt/', '/nix/', '/System/', '/Library/'];
const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const INLINE_EMAIL_RE = /[^\s@<>,;"']+@[^\s@<>,;"']+\.[^\s@<>,;"']+/g;

function extractEmailAddresses(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const out: string[] = [];
  const add = (candidate: string): void => {
    const clean = candidate.trim().replace(/^<|>$/g, '');
    if (EMAIL_RE.test(clean) && !out.includes(clean)) {
      out.push(clean);
    }
  };
  if (trimmed.includes('<') && trimmed.includes('>')) {
    for (const m of trimmed.matchAll(/<([^<>]+)>/g)) {
      add(m[1] ?? '');
    }
    const outside = trimmed.replace(/<[^<>]+>/g, ' ');
    for (const m of outside.matchAll(INLINE_EMAIL_RE)) {
      add(m[0]);
    }
    if (out.length > 0) return out;
  }
  add(trimmed);
  return out;
}

function hasDynamicArgWords(prog: WalkedProgram, startArgIdx = 0): boolean {
  for (let i = startArgIdx; i < prog.args.length; i += 1) {
    if (prog.words[i + 1]?.built) return true;
  }
  return false;
}
const SSH_HOST_RE = /^(?:[a-zA-Z0-9._-]+@)?([a-zA-Z0-9.-]+):/;
const SSH_IPV6_HOST_RE = /^(?:[a-zA-Z0-9._-]+@)?\[([^\]]+)\]:/;
const SSH_VALUE_FLAG_CHARS: ReadonlySet<string> = new Set([
  'B', 'b', 'c', 'D', 'E', 'e', 'F', 'I', 'i', 'J', 'L', 'l', 'm', 'O', 'o', 'p', 'Q', 'R', 'S', 'W', 'w',
]);
const SFTP_VALUE_FLAG_CHARS: ReadonlySet<string> = new Set([
  'B', 'b', 'c', 'D', 'F', 'i', 'J', 'l', 'o', 'P', 'R', 'S', 's', 'X',
]);
const SCP_VALUE_FLAG_CHARS: ReadonlySet<string> = new Set([
  'c', 'D', 'F', 'i', 'J', 'l', 'o', 'P', 'S', 'X',
]);
const RSYNC_VALUE_FLAG_CHARS: ReadonlySet<string> = new Set([
  'B', 'e', 'f', 'M', 'T',
]);
const NC_SHORT_VALUE_FLAG_CHARS: ReadonlySet<string> = new Set([
  'e', 'g', 'G', 'i', 'I', 'm', 'M', 'o', 'O', 'p', 'P', 'q', 's', 'T', 'V', 'w', 'x', 'X',
]);
const NC_LONG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--source', '--source-port', '--wait', '--idle-timeout', '--delay', '--max-conns', '--output',
  '--hex-dump', '--proxy', '--proxy-type', '--proxy-auth', '--proxy-dns', '--exec', '--sh-exec',
  '--lua-exec', '--allow', '--allowfile', '--deny', '--denyfile', '--ssl-cert', '--ssl-key',
  '--ssl-trustfile', '--ssl-ciphers', '--ssl-servername', '--ssl-alpn', '--timeout', '--interval',
  '--local-port', '--tunnel',
]);
const TELNET_SHORT_VALUE_FLAG_CHARS: ReadonlySet<string> = new Set([
  'b', 'e', 'k', 'l', 'n', 'S', 'X',
]);
const TELNET_LONG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--bind-address', '--escape', '--realm', '--user', '--trace', '--tos',
]);
const GIT_GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source', '--super-prefix',
]);
const GIT_PUSH_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-o', '--push-option', '--receive-pack', '--exec', '--repo',
]);
const PKG_MGR_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--prefix', '-C', '--cwd', '--dir', '--registry', '--userconfig', '--globalconfig',
  '--workspace', '-w', '--filter', '-F', '--cache', '--location', '--loglevel',
  '--config', '--env-file', '--tag', '--otp', '--access',
  '--color', '--scope', '--fetch-retries', '--fetch-retry-mintimeout',
  '--fetch-retry-maxtimeout', '--fetch-timeout', '--proxy', '--https-proxy', '--noproxy',
  '--store-dir', '--virtual-store-dir', '--modules-dir', '--user-agent',
  '--ca', '--cafile', '--cert', '--key', '--shell', '--script-shell', '--node-options',
  '--before', '--cpu', '--os', '--libc', '--maxsockets', '--reporter',
  '--workspace-concurrency', '--depth', '-L',
]);
const PKG_MGR_GLOBAL_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '--silent', '-s', '--quiet', '-q', '--verbose', '-v', '--version', '-V', '--help', '-h',
  '--yes', '-y', '--no', '--json', '--long', '-l', '--global', '-g', '--offline',
  '--prefer-offline', '--prefer-online', '--ignore-scripts', '--workspaces', '--ws',
  '--if-present', '--recursive', '-r', '--parallel', '--stream', '--dry-run', '--parseable', '-p',
  '--watch', '--hot', '--smol', '--bun',
]);

function stripIpv6Brackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function extractUrlHost(operand: string, schemesRe: RegExp): string | undefined {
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

function extractColonOrIpv6RemoteHost(operand: string): string | undefined {
  if (/^[A-Za-z]:[\\/]/.test(operand)) return undefined;
  const ipv6 = SSH_IPV6_HOST_RE.exec(operand);
  if (ipv6?.[1]) return ipv6[1];
  const colonIdx = operand.indexOf(':');
  if (colonIdx <= 0) return undefined;
  const slashIdx = operand.indexOf('/');
  if (slashIdx >= 0 && slashIdx < colonIdx) return undefined;
  const m = SSH_HOST_RE.exec(operand);
  return m?.[1];
}

/**
 * Expand curl URL range globs (`[a-z]`, `[0-9]`, `[a-a]`, `[0-9:2]`) while preserving IPv6 literals (`[2001:db8::1]`).
 * Returns `truncated: true` if expansion exceeds `maxResults` or contains an unexpandable non-IPv6 bracket group.
 */
function expandCurlUrlRanges(raw: string, maxResults = 32): { readonly values: readonly string[]; readonly truncated: boolean } {
  if (!raw.includes('[')) return { values: [raw], truncated: false };
  // Locate the first non-IPv6 `[...]` range in the URL
  let results: string[] = [raw];
  let truncated = false;
  for (let pass = 0; pass < 8; pass += 1) {
    let expandedAny = false;
    const nextResults: string[] = [];
    for (const current of results) {
      let openIdx = -1;
      let closeIdx = -1;
      for (let idx = 0; idx < current.length; idx += 1) {
        if (current[idx] !== '[') continue;
        const end = current.indexOf(']', idx + 1);
        if (end < 0) {
          truncated = true;
          break;
        }
        const inside = current.slice(idx + 1, end);
        // Preserve IPv6 address literals like `[2001:db8::1]` or `[::1]`
        if (/^[0-9a-fA-F:]+$/.test(inside) && inside.includes(':')) {
          idx = end;
          continue;
        }
        openIdx = idx;
        closeIdx = end;
        break;
      }
      if (openIdx < 0 || closeIdx < 0) {
        nextResults.push(current);
        continue;
      }
      expandedAny = true;
      const prefix = current.slice(0, openIdx);
      const inside = current.slice(openIdx + 1, closeIdx);
      const suffix = current.slice(closeIdx + 1);
      const charRange = /^([A-Za-z])-([A-Za-z])(?::(\d+))?$/.exec(inside);
      const numRange = /^(\d+)-(\d+)(?::(\d+))?$/.exec(inside);
      const items: string[] = [];
      if (charRange) {
        const startCode = charRange[1]!.charCodeAt(0);
        const endCode = charRange[2]!.charCodeAt(0);
        const step = Math.max(1, Number(charRange[3] ?? '1'));
        if (startCode <= endCode) {
          for (let code = startCode; code <= endCode; code += step) {
            items.push(String.fromCharCode(code));
            if (items.length > maxResults) {
              truncated = true;
              break;
            }
          }
        }
      } else if (numRange) {
        const startNum = Number(numRange[1]!);
        const endNum = Number(numRange[2]!);
        const step = Math.max(1, Number(numRange[3] ?? '1'));
        const padWidth = numRange[1]!.length > 1 && numRange[1]!.startsWith('0') ? numRange[1]!.length : 0;
        if (Number.isFinite(startNum) && Number.isFinite(endNum) && startNum <= endNum) {
          for (let n = startNum; n <= endNum; n += step) {
            const formatted = padWidth > 0 ? String(n).padStart(padWidth, '0') : String(n);
            items.push(formatted);
            if (items.length > maxResults) {
              truncated = true;
              break;
            }
          }
        }
      } else {
        truncated = true;
        nextResults.push(current);
        continue;
      }
      if (items.length === 0) {
        truncated = true;
        nextResults.push(current);
        continue;
      }
      for (const item of items) {
        if (nextResults.length >= maxResults) {
          truncated = true;
          break;
        }
        nextResults.push(`${prefix}${item}${suffix}`);
      }
    }
    results = nextResults;
    if (!expandedAny || truncated) break;
  }
  return { values: results, truncated };
}

/** Extract destination host from curl `--connect-to HOST1:PORT1:HOST2:PORT2` respecting IPv6 brackets. */
function extractCurlConnectToHost(spec: string): string | undefined {
  const parts: string[] = [];
  let cur = '';
  let inBracket = false;
  for (let i = 0; i < spec.length; i += 1) {
    const ch = spec[i]!;
    if (ch === '[') {
      inBracket = true;
      cur += ch;
    } else if (ch === ']') {
      inBracket = false;
      cur += ch;
    } else if (ch === ':' && !inBracket) {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  // Format is HOST1:PORT1:HOST2:PORT2 (or HOST1:PORT1:HOST2)
  const host2 = parts[2]?.trim();
  const port2 = parts[3]?.trim();
  if (!host2) return undefined;
  const cleanHost = stripIpv6Brackets(host2);
  return port2 ? `${cleanHost}:${port2}` : cleanHost;
}

/** Extract proxy/socks/resolve host targets for curl/wget/httpie. */
function pushProxyOrHostTarget(program: string, raw: string, out: ShellSendRecipient[]): void {
  const trimmed = raw.trim();
  if (!trimmed) return;
  if (URL_RE.test(trimmed)) {
    out.push({ program, kind: 'url', target: trimmed });
    return;
  }
  // Strip optional scheme like socks5://, socks5h://, http://
  const schemeStripped = trimmed.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '');
  const withoutUser = schemeStripped.includes('@') ? schemeStripped.slice(schemeStripped.lastIndexOf('@') + 1) : schemeStripped;
  const hostPart = withoutUser.replace(/\/.*$/, '').trim();
  if (hostPart) {
    out.push({ program, kind: 'host', target: hostPart });
  }
}

/** Inspect SSH-family `-o`, `-J`, `-F` option values across `ssh`, `scp`, and `sftp`. */
function inspectSshOptionValue(
  program: string,
  flagChar: string,
  val: string,
  out: ShellSendRecipient[],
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
    if (key === 'hostname') {
      const host = stripIpv6Brackets(optVal);
      if (host) out.push({ program, kind: 'host', target: host });
    } else if (key === 'proxyjump') {
      if (optVal.toLowerCase() !== 'none') {
        inspectSshOptionValue(program, 'J', optVal, out, unread);
      }
    } else if (key === 'proxycommand' || key === 'localcommand' || key === 'remotecommand') {
      if (optVal.toLowerCase() !== 'none') {
        unread.push(`${program} -o ${sepMatch[1]!} executes external command "${optVal}"`);
      }
    } else if (key === 'include') {
      unread.push(`${program} -o Include reads SSH configuration from "${optVal}"`);
    }
  }
}

/** Parse clustered short flags for ssh/scp/sftp while returning any consumed option `(flagChar, value)` pair. */
function consumeSshClusteredFlag(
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

function consumeShortClusteredFlag(
  arg: string,
  valueChars: ReadonlySet<string>,
): boolean {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 2) return false;
  for (let k = 1; k < arg.length; k += 1) {
    const ch = arg[k]!;
    if (valueChars.has(ch)) {
      return k === arg.length - 1;
    }
  }
  return false;
}

const ADDRESS_LEAVES: ReadonlySet<string> = new Set([
  'email', 'address', 'emailaddress', 'phone', 'number', 'id', 'chat_id',
]);

function addField(fields: Fields, name: string, value: unknown): void {
  const key = name.trim().toLowerCase();
  if (!key) return;
  const list = fields.get(key);
  if (list) list.push(value);
  else fields.set(key, [value]);
}

function addForm(fields: Fields, text: string): boolean {
  const trimmed = text.trim();
  if (!/^[^=&\s]+=/.test(trimmed)) return false;
  for (const pair of trimmed.split('&')) {
    const at = pair.indexOf('=');
    if (at <= 0) continue;
    try {
      addField(
        fields,
        decodeURIComponent(pair.slice(0, at).replace(/\+/g, ' ')),
        decodeURIComponent(pair.slice(at + 1).replace(/\+/g, ' ')),
      );
    } catch {
      addField(fields, pair.slice(0, at), pair.slice(at + 1));
    }
  }
  return true;
}

function addJson(fields: Fields, text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      addField(fields, key, value);
    }
    return true;
  } catch {
    return false;
  }
}

function addBody(fields: Fields, text: string): boolean {
  return addJson(fields, text) || addForm(fields, text);
}

function extractLeaves(value: unknown, out: string[], depth = 0): void {
  if (depth > 6 || value === undefined || value === null) return;
  if (typeof value === 'string') {
    for (const part of value.split(/[,;]/)) {
      const trimmed = part.trim();
      if (trimmed.length > 0) out.push(trimmed);
    }
    return;
  }
  if (typeof value === 'number') {
    out.push(String(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) extractLeaves(entry, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      const name = key.toLowerCase();
      if (ADDRESS_LEAVES.has(name) || name === 'to' || name === 'cc' || name === 'bcc') {
        extractLeaves(inner, out, depth + 1);
      }
    }
  }
}

function extractRecipientValues(fields: Fields, keys: readonly string[]): string[] {
  const out: string[] = [];
  for (const key of keys) {
    for (const value of fields.get(key) ?? []) extractLeaves(value, out);
  }
  for (const container of ['personalizations', 'message', 'messages']) {
    for (const value of fields.get(container) ?? []) {
      for (const entry of Array.isArray(value) ? value : [value]) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const inner: Fields = new Map();
        for (const [name, member] of Object.entries(entry as Record<string, unknown>)) {
          addField(inner, name, member);
        }
        out.push(...extractRecipientValues(inner, keys));
      }
    }
  }
  return out;
}

function extractHeaderRecipients(message: string): string[] {
  const head = message.split(/\r?\n\r?\n/, 1)[0] ?? '';
  const unfolded = head.replace(/\r?\n[ \t]+/g, ' ');
  const out: string[] = [];
  for (const line of unfolded.split(/\r?\n/)) {
    const match = /^(to|cc|bcc)\s*:(.*)$/i.exec(line);
    if (match) extractLeaves(match[2], out);
  }
  return out;
}

interface SendEndpoint {
  readonly host: (host: string) => boolean;
  readonly path: RegExp;
  readonly recipients: 'url' | 'raw-message' | readonly string[];
}

const SEND_ENDPOINTS: readonly SendEndpoint[] = [
  // Webhooks: the URL itself is the recipient
  { host: (h) => h === 'hooks.slack.com', path: /^\/(?:services|workflows|triggers)\//, recipients: 'url' },
  { host: (h) => /^(?:(?:ptb|canary)\.)?discord(?:app)?\.com$/.test(h), path: /^\/api\/(?:v\d+\/)?webhooks\//, recipients: 'url' },
  { host: (h) => h === 'chat.googleapis.com', path: /^\/v1\/spaces\/[^/]+\/messages/, recipients: 'url' },
  { host: (h) => h.endsWith('.webhook.office.com') || h === 'outlook.office.com' || h === 'outlook.office365.com', path: /^\/webhook/i, recipients: 'url' },
  { host: (h) => h === 'ntfy.sh', path: /^\/[^/?#]+\/?$/, recipients: 'url' },
  // Services that carry recipients in the request body/query/raw message
  { host: (h) => h === 'api.telegram.org', path: /^\/bot[^/]+\/(?:send\w+|forwardmessages?|copymessages?)$/i, recipients: ['chat_id'] },
  { host: (h) => h === 'api.twilio.com', path: /\/(?:messages|calls)(?:\.json)?$/i, recipients: ['to'] },
  { host: (h) => h === 'api.sendgrid.com', path: /^\/v3\/mail\/send/, recipients: ['to', 'cc', 'bcc'] },
  { host: (h) => h === 'api.mailgun.net' || h === 'api.eu.mailgun.net', path: /^\/v3\/[^/]+\/messages/, recipients: ['to', 'cc', 'bcc'] },
  { host: (h) => h === 'api.postmarkapp.com', path: /^\/email/i, recipients: ['to', 'cc', 'bcc'] },
  { host: (h) => h === 'api.resend.com', path: /^\/emails/, recipients: ['to', 'cc', 'bcc'] },
  { host: (h) => h === 'slack.com', path: /^\/api\/chat\.(?:postmessage|schedulemessage|postephemeral)$/i, recipients: ['channel'] },
  { host: (h) => h === 'graph.microsoft.com', path: /\/sendmail$/i, recipients: ['torecipients', 'ccrecipients', 'bccrecipients'] },
  { host: (h) => h === 'gmail.googleapis.com' || h === 'www.googleapis.com', path: /\/messages\/send$/, recipients: 'raw-message' },
];

const MESSAGING_API_HOST_RE = /(?:^|\.)(?:api\.telegram\.org|slack\.com|hooks\.slack\.com|discord\.com|discordapp\.com|api\.twilio\.com|api\.sendgrid\.com|api\.mailgun\.net|api\.eu\.mailgun\.net|api\.postmarkapp\.com|api\.resend\.com|gmail\.googleapis\.com|www\.googleapis\.com|chat\.googleapis\.com|graph\.microsoft\.com|webhook\.office\.com|outlook\.office\.com|outlook\.office365\.com|ntfy\.sh)$/i;

function normalizeUrlHost(raw: string): { readonly url: URL; readonly host: string } | undefined {
  const text = raw.trim();
  if (!text || /\s/.test(text)) return undefined;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  // Strip trailing DNS root dot(s) (`api.telegram.org.` -> `api.telegram.org`)
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (host !== url.hostname) url.hostname = host;
  return { url, host };
}

function sendEndpointOf(raw: string): { readonly url: URL; readonly host: string; readonly endpoint: SendEndpoint } | undefined {
  const parsed = normalizeUrlHost(raw);
  if (!parsed) return undefined;
  const endpoint = SEND_ENDPOINTS.find((c) => c.host(parsed.host) && c.path.test(parsed.url.pathname));
  return endpoint ? { ...parsed, endpoint } : undefined;
}

function isMessagingHostUrl(raw: string): { readonly url: URL; readonly host: string } | undefined {
  const parsed = normalizeUrlHost(raw);
  if (!parsed) return undefined;
  if (!MESSAGING_API_HOST_RE.test(parsed.host)) return undefined;
  // `www.googleapis.com` is only a messaging API on `/messages/send`
  if (parsed.host === 'www.googleapis.com' && !/\/messages\/send$/.test(parsed.url.pathname)) return undefined;
  return parsed;
}

function resolveEndpointRecipients(
  url: URL,
  endpoint: SendEndpoint,
  bodyFields: Fields | undefined,
): readonly string[] | undefined {
  if (endpoint.recipients === 'url') return [url.href];
  if (bodyFields === undefined) return undefined;
  const fields: Fields = new Map(bodyFields);
  for (const [key, value] of url.searchParams) addField(fields, key, value);
  if (endpoint.recipients === 'raw-message') {
    const raw = fields.get('raw')?.find((v): v is string => typeof v === 'string');
    if (raw === undefined) return undefined;
    const decoded = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const found = extractHeaderRecipients(decoded);
    return found.length > 0 ? found : undefined;
  }
  const found = extractRecipientValues(fields, endpoint.recipients);
  return found.length > 0 ? found : undefined;
}

function parseOperands(
  args: readonly string[],
  valued: ReadonlySet<string>,
): { readonly words: string[]; readonly values: Map<string, string[]>; readonly flags: string[] } {
  const words: string[] = [];
  const values = new Map<string, string[]>();
  const flags: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    if (word === '--') {
      words.push(...args.slice(index + 1));
      break;
    }
    if (!word.startsWith('-') || word === '-') {
      words.push(word);
      continue;
    }
    if (word.startsWith('--')) {
      const eq = word.indexOf('=');
      const flag = eq > 0 ? word.slice(0, eq) : word;
      flags.push(flag);
      if (valued.has(flag)) {
        const value = eq > 0 ? word.slice(eq + 1) : args[++index];
        if (value !== undefined) values.set(flag, [...(values.get(flag) ?? []), value]);
      }
      continue;
    }
    if (valued.has(word)) {
      flags.push(word);
      const value = args[++index];
      if (value !== undefined) values.set(word, [...(values.get(word) ?? []), value]);
      continue;
    }
    let consumedValued = false;
    for (let at = 1; at < word.length; at += 1) {
      const short = `-${word[at]}`;
      flags.push(short);
      if (!valued.has(short)) continue;
      const value = at + 1 < word.length ? word.slice(at + 1) : args[++index];
      if (value !== undefined) values.set(short, [...(values.get(short) ?? []), value]);
      consumedValued = true;
      break;
    }
    if (!consumedValued) flags.push(word);
  }
  return { words, values, flags };
}

const splitCsv = (values: readonly string[]): string[] =>
  values.flatMap((v) => v.split(',')).map((v) => v.trim()).filter((v) => v.length > 0);

const MAIL_PROGRAMS: ReadonlySet<string> = new Set(['mail', 'mailx', 's-nail', 'bsd-mailx', 'heirloom-mailx', 'nail']);
const SENDMAIL_PROGRAMS: ReadonlySet<string> = new Set(['sendmail', 'msmtp', 'ssmtp', 'sendmail.postfix', 'exim', 'exim4', 'esmtp']);
const SENDMAIL_QUEUE_ONLY_PROGRAMS: ReadonlySet<string> = new Set(['sendmail', 'sendmail.postfix', 'exim', 'exim4']);
const MUTT_PROGRAMS: ReadonlySet<string> = new Set(['mutt', 'neomutt']);

const MAIL_VALUED = new Set([
  '-s', '-c', '-b', '-r', '-a', '-A', '-S', '-q', '-T', '-j', '-f', '-u',
  '--subject', '--cc', '--bcc', '--attach', '--append', '--return-address', '--content-type', '--file',
]);
const SENDMAIL_VALUED = new Set([
  '-f', '-F', '-o', '-C', '-a', '-B', '-N', '-R', '-V', '-X', '-L', '-h',
  '--from', '--account', '--file', '--host', '--port',
]);
const MUTT_VALUED = new Set(['-s', '-c', '-b', '-F', '-e', '-i', '-m', '-H', '-f', '-Q']);
const SWAKS_VALUED = new Set([
  '-t', '--to', '-f', '--from', '-s', '--server', '-p', '--port',
  '--h-subject', '--h-to', '--h-cc', '--h-bcc', '--header', '--cc', '--bcc',
  '--body', '--data', '-d', '-au', '--auth-user', '-ap', '--auth-password', '--attach', '--config',
]);

const CURL_BODY = new Set(['-d', '--data', '--data-raw', '--data-binary', '--data-ascii', '--json']);
const CURL_FORM = new Set(['-F', '--form', '--form-string', '--data-urlencode', '--url-query']);
const CURL_VALUED = new Set([
  ...CURL_BODY, ...CURL_FORM, '-X', '--request', '-T', '--upload-file', '-H', '--header', '-u', '--user', '-o', '--output', '-A', '--user-agent',
  '-e', '--referer', '-b', '--cookie', '-c', '--cookie-jar', '-x', '--proxy', '-m', '--max-time', '--connect-timeout', '-w', '--write-out',
  '-K', '--config', '--url', '-E', '--cert', '--key', '--cacert', '--retry', '--retry-delay', '--retry-max-time', '--resolve', '--interface',
  '-r', '--range', '-U', '--proxy-user', '--oauth2-bearer', '-z', '--time-cond', '--limit-rate', '-Y', '--speed-limit', '-y', '--speed-time',
  '--max-filesize', '--variable', '--connect-to', '--dns-servers', '-C', '--continue-at', '-P', '--ftp-port', '-Q', '--quote', '-t', '--telnet-option',
  '--trace', '--trace-ascii', '--trace-config',
  '-D', '--dump-header', '--unix-socket', '--abstract-unix-socket', '--doh-url', '--alt-svc', '--aws-sigv4', '--capath', '--cert-type',
  '--ciphers', '--create-file-mode', '--crlfile', '--curves', '--delegation', '--dns-interface', '--dns-ipv4-addr', '--dns-ipv6-addr',
  '--ech', '--egd-file', '--engine', '--etag-compare', '--etag-save', '--expect100-timeout', '--ftp-account', '--ftp-alternative-to-user',
  '--ftp-method', '--ftp-ssl-ccc-mode', '--happy-eyeballs-timeout-ms', '--haproxy-clientip', '--hostpubmd5', '--hostpubsha256', '--hsts',
  '--ip-tos', '--ipfs-gateway', '--keepalive-cnt', '--keepalive-time', '--key-type', '--knownhosts', '--krb', '--libcurl', '--local-port',
  '--login-options', '--mail-auth', '--mail-from', '--mail-rcpt', '--max-redirs', '--netrc-file', '--noproxy', '--output-dir',
  '--parallel-max', '--parallel-max-host', '--pass', '--pinnedpubkey', '--preproxy', '--proto', '--proto-default', '--proto-redir',
  '--proxy-cacert', '--proxy-capath', '--proxy-cert', '--proxy-cert-type', '--proxy-ciphers', '--proxy-crlfile', '--proxy-header',
  '--proxy-key', '--proxy-key-type', '--proxy-pass', '--proxy-pinnedpubkey', '--proxy-service-name', '--proxy-tls13-ciphers',
  '--proxy-tlsauthtype', '--proxy-tlspassword', '--proxy-tlsuser', '--proxy1.0', '--pubkey', '--random-file', '--rate', '--request-target',
  '--sasl-authzid', '--service-name', '--sigalgs', '--socks4', '--socks4a', '--socks5', '--socks5-gssapi-service', '--socks5-hostname',
  '--ssl-sessions', '--stderr', '--tftp-blksize', '--tls-max', '--tls13-ciphers', '--tlsauthtype', '--tlspassword', '--tlsuser',
  '--upload-flags', '--vlan-priority',
]);
const CURL_KNOWN_BOOLEAN: ReadonlySet<string> = new Set([
  '-a', '-B', '-f', '-G', '-g', '-h', '-i', '-I', '-j', '-J', '-k', '-l', '-L', '-M', '-n', '-N', '-O', '-p', '-q', '-R', '-s', '-S',
  '-v', '-V', '-Z', '-0', '-1', '-2', '-3', '-4', '-6', '-#',
  '--anyauth', '--append', '--basic', '--ca-native', '--cert-status', '--compressed', '--compressed-ssh', '--create-dirs', '--crlf',
  '--digest', '--disable', '--disable-eprt', '--disable-epsv', '--disallow-username-in-url', '--doh-cert-status', '--doh-insecure',
  '--fail', '--fail-early', '--fail-with-body', '--false-start', '--ftp-create-dirs', '--ftp-pasv', '--ftp-pret', '--ftp-skip-pasv-ip',
  '--ftp-ssl-ccc', '--ftp-ssl-control', '--get', '--globoff', '--haproxy-protocol', '--head', '--help', '--http0.9', '--http1.0',
  '--http1.1', '--http2', '--http2-prior-knowledge', '--http3', '--http3-only', '--ignore-content-length', '--include', '--insecure',
  '--ipv4', '--ipv6', '--junk-session-cookies', '--list-only', '--location', '--location-trusted', '--mail-rcpt-allowfails', '--manual',
  '--metalink', '--mptcp', '--negotiate', '--netrc', '--netrc-optional', '--ntlm', '--ntlm-wb', '--parallel', '--parallel-immediate',
  '--path-as-is', '--post301', '--post302', '--post303', '--progress-bar', '--proxy-anyauth', '--proxy-basic', '--proxy-digest',
  '--proxy-http2', '--proxy-insecure', '--proxy-negotiate', '--proxy-ntlm', '--proxy-ssl-allow-beast', '--proxy-ssl-auto-client-cert',
  '--proxy-tlsv1', '--proxytunnel', '--raw', '--remote-header-name', '--remote-name', '--remote-name-all', '--remote-time',
  '--remove-on-error', '--retry-all-errors', '--retry-connrefused', '--sasl-ir', '--show-error', '--show-headers', '--silent',
  '--socks5-basic', '--socks5-gssapi', '--socks5-gssapi-nec', '--ssl', '--ssl-allow-beast', '--ssl-auto-client-cert',
  '--ssl-no-revoke', '--ssl-reqd', '--ssl-revoke-best-effort', '--styled-output', '--suppress-connect-headers', '--tcp-fastopen',
  '--tcp-nodelay', '--tftp-no-options', '--tlsv1', '--tlsv1.0', '--tlsv1.1', '--tlsv1.2', '--tlsv1.3', '--tr-encoding',
  '--trace-ids', '--trace-time', '--use-ascii', '--verbose', '--version', '--xattr',
]);
const WGET_VALUED: ReadonlySet<string> = new Set([
  '-o', '--output-file', '-a', '--append-output', '-i', '--input-file', '-B', '--base',
  '-t', '--tries', '-O', '--output-document', '-P', '--directory-prefix', '-T', '--timeout',
  '--dns-timeout', '--connect-timeout', '--read-timeout', '-w', '--wait', '--waitretry',
  '-Q', '--quota', '--limit-rate', '--bind-address', '--user', '--password', '--http-user',
  '--http-password', '--proxy-user', '--proxy-password', '--header', '--method', '--max-redirect',
  '-U', '--user-agent', '--referer', '--load-cookies', '--save-cookies', '--ca-certificate',
  '--ca-directory', '--certificate', '--private-key', '-l', '--level', '-A', '--accept',
  '-R', '--reject', '-D', '--domains', '--exclude-domains', '-I', '--include-directories',
  '-X', '--exclude-directories', '-e', '--execute', '--config', '--post-data', '--body-data',
  '--post-file', '--body-file',
  '--warc-file', '--warc-header', '--warc-max-size', '--warc-tempdir', '--warc-dedup',
  '--hsts-file', '--rejected-log', '--default-page', '--progress', '--start-pos',
  '--bind-dns-address', '--dns-servers', '--prefer-family', '--ftp-user', '--ftp-password',
  '--secure-protocol', '--certificate-type', '--private-key-type', '--crl-file', '--pinnedpubkey',
  '--ciphers', '--random-file', '--egd-file', '--compression', '--accept-regex', '--reject-regex',
  '--regex-type', '--cut-dirs', '--restrict-file-names', '--local-encoding', '--remote-encoding',
  '--retry-on-http-error', '--report-speed', '--backups', '--https-proxy', '--http-proxy',
  '--ftp-proxy', '--use-askpass',
]);
const WGET_KNOWN_BOOLEAN: ReadonlySet<string> = new Set([
  '-V', '-h', '-b', '-d', '-q', '-v', '-F', '-c', '-S', '-N', '-4', '-6', '-E', '-k', '-K', '-m', '-p', '-r', '-H', '-L',
  '-nc', '-nd', '-nH', '-np', '-nv',
  '--version', '--help', '--background', '--debug', '--quiet', '--verbose', '--force-html', '--continue',
  '--server-response', '--spider', '--timestamping', '--retry-connrefused', '--inet4-only', '--inet6-only',
  '--force-directories', '--protocol-directories', '--keep-session-cookies', '--ignore-length', '--recursive',
  '--delete-after', '--convert-links', '--convert-file-only', '--backup-converted', '--mirror', '--page-requisites',
  '--strict-comments', '--span-hosts', '--relative', '--trust-server-names', '--content-disposition',
  '--content-on-error', '--auth-no-challenge', '--adjust-extension', '--save-headers', '--show-progress',
  '--unlink', '--xattr', '--ask-password', '--ignore-case', '--follow-ftp', '--preserve-permissions',
  '--retr-symlinks', '--warc-cdx', '--proxy',
]);
const HTTPIE_VALUED: ReadonlySet<string> = new Set([
  '-a', '--auth', '-A', '--auth-type', '--bearer', '-p', '--print', '-P', '--history-print',
  '-s', '--style', '-o', '--output', '--session', '--session-read-only', '--proxy',
  '--verify', '--ssl', '--ciphers', '--cert', '--cert-key', '--cert-key-pass',
  '--timeout', '--connect-timeout', '--max-time', '--max-redirects', '--max-headers',
  '--default-scheme', '--raw', '--format-options', '--pretty', '--response-charset',
  '--response-mime', '--encoding', '--boundary', '--resolve', '--interface',
  '--unix-socket', '--http-version',
]);

interface ProgramSendAnalysis {
  readonly recipients: readonly ShellSendRecipient[];
  readonly unreadReasons: readonly string[];
}

function splitCurlTransfers(args: readonly string[]): string[][] {
  const transfers: string[][] = [];
  let current: string[] = [];
  let afterDoubleDash = false;
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    if (afterDoubleDash) {
      current.push(word);
      continue;
    }
    if (word === '--') {
      afterDoubleDash = true;
      current.push(word);
      continue;
    }
    if (word === '--next' || word === '-:') {
      transfers.push(current);
      current = [];
      continue;
    }
    if (word.startsWith('--')) {
      current.push(word);
      const eq = word.indexOf('=');
      const flag = eq > 0 ? word.slice(0, eq) : word;
      if (eq < 0 && (CURL_VALUED.has(flag) || flag.startsWith('--expand-')) && index + 1 < args.length) {
        current.push(args[++index]!);
      }
      continue;
    }
    if (word.startsWith('-') && word.length > 1) {
      let segmentStart = 1;
      for (let at = 1; at < word.length; at += 1) {
        if (word[at] === ':') {
          if (at > segmentStart) current.push(`-${word.slice(segmentStart, at)}`);
          transfers.push(current);
          current = [];
          segmentStart = at + 1;
          continue;
        }
        const flag = `-${word[at]}`;
        if (!CURL_VALUED.has(flag)) continue;
        current.push(`-${word.slice(segmentStart)}`);
        if (at + 1 === word.length && index + 1 < args.length) {
          current.push(args[++index]!);
        }
        segmentStart = word.length;
        break;
      }
      if (segmentStart < word.length) current.push(`-${word.slice(segmentStart)}`);
      continue;
    }
    current.push(word);
  }
  transfers.push(current);
  return transfers;
}

function analyzeCurlTransfer(args: readonly string[], out: ShellSendRecipient[], unread: string[]): void {
  const urls: string[] = [];
  const mailRcpts: string[] = [];
  const fields: Fields = new Map();
  let readable = true;
  let hasConfig = false;
  let hasWriteFlag = false;
  let globOff = false;
  let head = false;
  let method: string | undefined;

  const applyExpandFlag = (flag: string, value: string | undefined): void => {
    readable = false;
    const baseFlag = `--${flag.slice('--expand-'.length)}`;
    if (
      CURL_BODY.has(baseFlag)
      || CURL_FORM.has(baseFlag)
      || baseFlag === '--upload-file'
      || baseFlag === '--mail-rcpt'
      || baseFlag === '--mail-from'
    ) {
      hasWriteFlag = true;
      if (baseFlag === '--mail-rcpt') {
        hasConfig = true;
        if (value !== undefined) {
          const extracted = extractEmailAddresses(value);
          if (extracted.length > 0) {
            mailRcpts.push(...extracted);
          } else {
            const cleaned = value.trim().replace(/^<|>$/g, '');
            if (cleaned) mailRcpts.push(cleaned);
          }
        }
      }
      return;
    }
    if (baseFlag === '--config' || baseFlag === '--url' || baseFlag === '--request') {
      hasConfig = true;
      if (baseFlag === '--url' && value !== undefined) urls.push(value);
      return;
    }
    // Fail closed on any other `--expand-*` flag (proxy/connect-to/resolve/unknown)
    // because curl expands `{{var}}` from the environment at runtime.
    hasConfig = true;
  };

  const take = (flag: string, value: string, allowReadOnlyMethod = true): void => {
    if (flag.startsWith('--expand-')) {
      applyExpandFlag(flag, value);
      return;
    }
    if (flag === '--connect-to') {
      const destHost = extractCurlConnectToHost(value);
      if (destHost) {
        out.push({ program: 'curl', kind: 'host', target: destHost });
      } else {
        unread.push(`curl --connect-to redirects connection to unparseable target "${value}"`);
      }
      return;
    }
    if (
      flag === '-x' || flag === '--proxy' || flag === '--preproxy' || flag === '--proxy1.0'
      || flag === '--socks4' || flag === '--socks4a' || flag === '--socks5' || flag === '--socks5-hostname'
      || flag === '--doh-url'
    ) {
      pushProxyOrHostTarget('curl', value, out);
      return;
    }
    if (flag === '--resolve') {
      // Format: [+]HOST:PORT:ADDR[,ADDR]...
      const parts = value.split(':');
      const addrList = parts.length >= 3 ? parts.slice(2).join(':') : '';
      for (const addr of addrList.split(',')) {
        const clean = stripIpv6Brackets(addr.trim());
        if (clean) out.push({ program: 'curl', kind: 'host', target: clean });
      }
      return;
    }
    if (flag === '-X' || flag === '--request') {
      const upper = value.toUpperCase();
      if (upper !== 'GET' && upper !== 'HEAD' && upper !== 'OPTIONS') {
        method = upper;
        hasWriteFlag = true;
      } else if (allowReadOnlyMethod) {
        method = upper;
      }
    } else if (flag === '--url') {
      urls.push(value);
    } else if (flag === '-K' || flag === '--config') {
      readable = false;
      hasConfig = true;
    } else if (CURL_BODY.has(flag)) {
      hasWriteFlag = true;
      if (value.startsWith('@') || !addBody(fields, value)) readable = false;
    } else if (CURL_FORM.has(flag)) {
      hasWriteFlag = true;
      if (flag === '--data-urlencode' || flag === '--url-query') {
        if (flag === '--url-query' && value.startsWith('+')) {
          readable = false;
          return;
        }
        const atSign = value.indexOf('@');
        const eqAt = value.indexOf('=');
        if (atSign >= 0 && (eqAt < 0 || atSign < eqAt)) {
          readable = false;
        } else if (eqAt > 0) {
          addField(fields, value.slice(0, eqAt), value.slice(eqAt + 1));
        } else if (flag === '--data-urlencode') {
          if (!addForm(fields, value)) readable = false;
        } else {
          readable = false;
        }
      } else {
        const at = value.indexOf('=');
        if (at > 0) {
          const content = value.slice(at + 1);
          if (flag !== '--form-string' && (content.startsWith('@') || content.startsWith('<'))) readable = false;
          else addField(fields, value.slice(0, at), content);
        } else {
          readable = false;
        }
      }
    } else if (flag === '-T' || flag === '--upload-file') {
      hasWriteFlag = true;
      readable = false;
    } else if (flag === '--mail-rcpt') {
      hasWriteFlag = true;
      const extracted = extractEmailAddresses(value);
      if (extracted.length > 0) {
        mailRcpts.push(...extracted);
      } else {
        const cleaned = value.trim().replace(/^<|>$/g, '');
        if (cleaned) mailRcpts.push(cleaned);
      }
    }
  };

  let afterDoubleDash = false;
  let prevUnknownFlag = false;
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    const followedUnknownFlag = prevUnknownFlag;
    prevUnknownFlag = false;
    if (afterDoubleDash) {
      urls.push(word);
      continue;
    }
    if (word === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (word === '-I' || word === '--head') {
      if (!followedUnknownFlag) head = true;
      continue;
    }
    if (word === '--no-head') { head = false; continue; }
    if (word === '-g' || word === '--globoff') {
      if (!followedUnknownFlag) globOff = true;
      continue;
    }
    if (word === '--no-globoff') { globOff = false; continue; }
    if (word.startsWith('--')) {
      const eq = word.indexOf('=');
      const flag = eq > 0 ? word.slice(0, eq) : word;
      if (CURL_VALUED.has(flag) || flag.startsWith('--expand-')) {
        const value = eq > 0 ? word.slice(eq + 1) : args[++index];
        if (value !== undefined) take(flag, value, !followedUnknownFlag);
        else if (flag.startsWith('--expand-')) {
          applyExpandFlag(flag, undefined);
        }
      } else if (eq < 0 && !CURL_KNOWN_BOOLEAN.has(flag) && !flag.startsWith('--no-')) {
        prevUnknownFlag = true;
      }
      continue;
    }
    if (word.startsWith('-') && word.length > 1) {
      let clusterSawUnknown = followedUnknownFlag;
      for (let at = 1; at < word.length; at += 1) {
        const flag = `-${word[at]}`;
        if (flag === '-I') {
          if (!clusterSawUnknown) head = true;
          continue;
        }
        if (flag === '-g') {
          if (!clusterSawUnknown) globOff = true;
          continue;
        }
        if (CURL_VALUED.has(flag)) {
          const value = at + 1 < word.length ? word.slice(at + 1) : args[++index];
          if (value !== undefined) take(flag, value, !clusterSawUnknown);
          break;
        }
        if (!CURL_KNOWN_BOOLEAN.has(flag)) {
          clusterSawUnknown = true;
          if (at + 1 === word.length) prevUnknownFlag = true;
        }
      }
      continue;
    }
    urls.push(word);
  }

  if (hasConfig) {
    unread.push('curl reads options or URLs from config/expanded variable (-K/--config/--expand-*)');
  }
  if (!hasConfig && !hasWriteFlag && ((head && method === undefined) || method === 'HEAD' || method === 'OPTIONS')) {
    return;
  }

  for (const rcpt of mailRcpts) {
    out.push({ program: 'curl', kind: 'email', target: rcpt });
  }

  for (const rawInput of urls) {
    // Unlike Bash, curl URL globbing expands `{...}` even when preceded by `$` (e.g. `${a,b}`).
    const braceExpanded = globOff
      ? { values: [rawInput], truncated: false }
      : expandShellBraces(rawInput, 32, { skipDollarBraces: false });
    if (braceExpanded.truncated) {
      unread.push(`curl URL brace expansion exceeded cap: "${rawInput}"`);
    }
    const expandedUrls: string[] = [];
    for (const candidate of braceExpanded.values) {
      if (globOff) {
        expandedUrls.push(candidate);
        continue;
      }
      const rangeExpanded = expandCurlUrlRanges(candidate, 32);
      if (rangeExpanded.truncated) {
        unread.push(`curl URL range globbing exceeded cap or is unexpandable: "${rawInput}"`);
      }
      for (const v of rangeExpanded.values) {
        if (expandedUrls.length < 64) expandedUrls.push(v);
      }
    }
    for (const raw of expandedUrls) {
      const normalizedCandidate = URL_RE.test(raw) ? raw : (CURL_SCHEMELESS_HOST_RE.test(raw) ? `https://${raw}` : raw);
      const endpointMatch = sendEndpointOf(raw) ?? (normalizedCandidate !== raw ? sendEndpointOf(normalizedCandidate) : undefined);
      if (endpointMatch) {
        out.push({ program: 'curl', kind: 'messaging-api', target: endpointMatch.url.href });
        const extracted = hasConfig ? undefined : resolveEndpointRecipients(endpointMatch.url, endpointMatch.endpoint, readable ? fields : undefined);
        if (extracted === undefined) {
          unread.push(`curl request to messaging API ${endpointMatch.host} has unreadable body or recipients`);
        } else if (endpointMatch.endpoint.recipients !== 'url') {
          for (const rec of extracted) {
            out.push({ program: 'curl', kind: EMAIL_RE.test(rec) ? 'email' : 'messaging-api', target: rec });
          }
        }
        continue;
      }
      const msgHost = isMessagingHostUrl(raw) ?? (normalizedCandidate !== raw ? isMessagingHostUrl(normalizedCandidate) : undefined);
      if (msgHost) {
        out.push({ program: 'curl', kind: 'messaging-api', target: msgHost.url.href });
        if (hasWriteFlag && (!readable || hasConfig)) {
          unread.push(`curl request to messaging API ${msgHost.host} has unreadable body or recipients`);
        }
        continue;
      }
      if (URL_RE.test(raw) || CURL_SCHEMELESS_HOST_RE.test(raw)) {
        out.push({ program: 'curl', kind: 'url', target: raw });
      }
    }
  }
}

function analyzeWget(args: readonly string[], out: ShellSendRecipient[], unread: string[]): void {
  const fields: Fields = new Map();
  let readable = true;
  let hasConfig = false;
  let hasWriteFlag = false;
  let spider = false;
  let method: string | undefined;
  const urls: string[] = [];
  let afterDoubleDash = false;
  let prevUnknownFlag = false;

  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    const followedUnknownFlag = prevUnknownFlag;
    prevUnknownFlag = false;
    if (afterDoubleDash) { urls.push(word); continue; }
    if (word === '--') { afterDoubleDash = true; continue; }
    const eq = word.indexOf('=');
    const flag = word.startsWith('--') && eq > 0 ? word.slice(0, eq) : word;
    const value = word.startsWith('--') && eq > 0 ? word.slice(eq + 1) : undefined;
    if (flag === '--spider') {
      if (!followedUnknownFlag) spider = true;
      continue;
    }
    if (flag === '--no-spider') { spider = false; continue; }
    if (flag === '--method') {
      const m = (value ?? args[++index])?.toUpperCase();
      if (m !== undefined) {
        if (m !== 'GET' && m !== 'HEAD' && m !== 'OPTIONS') {
          method = m;
          hasWriteFlag = true;
        } else if (!followedUnknownFlag) {
          method = m;
        }
      }
      continue;
    }
    if (flag === '--post-data' || flag === '--body-data') {
      hasWriteFlag = true;
      const body = value ?? args[++index];
      if (body === undefined || !addBody(fields, body)) readable = false;
      continue;
    }
    if (flag === '--post-file' || flag === '--body-file') {
      hasWriteFlag = true;
      readable = false;
      if (value === undefined) index += 1;
      continue;
    }
    if (flag === '--config' || flag === '-i' || flag === '--input-file' || flag === '-e' || flag === '--execute') {
      readable = false;
      hasConfig = true;
      if (value === undefined) index += 1;
      continue;
    }
    if (flag === '--proxy') {
      // GNU `wget --proxy` is a boolean toggle (`--proxy=on|off`), NEVER consuming a separate argv token!
      if (value && value.toLowerCase() !== 'on' && value.toLowerCase() !== 'off') {
        pushProxyOrHostTarget('wget', value, out);
      }
      continue;
    }
    if (flag === '--http-proxy' || flag === '--https-proxy' || flag === '--ftp-proxy') {
      const proxyVal = value ?? args[++index];
      if (proxyVal && proxyVal.toLowerCase() !== 'on' && proxyVal.toLowerCase() !== 'off') {
        pushProxyOrHostTarget('wget', proxyVal, out);
      }
      continue;
    }
    if (word.startsWith('--')) {
      // GNU wget accepts unique getopt_long prefixes (e.g. `--in=urls.txt`, `--conf=evil.wgetrc`, `--exec=...`, `--post-f=...`).
      const isKnownExact = WGET_VALUED.has(flag) || WGET_KNOWN_BOOLEAN.has(flag) || flag.startsWith('--no-');
      if (!isKnownExact) {
        if (
          (flag.length >= 4 && ('--input-file'.startsWith(flag) || '--config'.startsWith(flag) || '--execute'.startsWith(flag)))
          || (flag.length >= 6 && ('--post-file'.startsWith(flag) || '--body-file'.startsWith(flag) || '--post-data'.startsWith(flag) || '--body-data'.startsWith(flag)))
        ) {
          readable = false;
          hasConfig = true;
          hasWriteFlag = true;
        } else {
          unread.push(`wget uses unrecognized or abbreviated long option "${flag}"`);
        }
        if (value === undefined) prevUnknownFlag = true;
        continue;
      }
      if (value === undefined) {
        if (WGET_VALUED.has(flag)) {
          index += 1;
        }
      }
      continue;
    }
    if (word.startsWith('-') && word.length > 1) {
      if (WGET_KNOWN_BOOLEAN.has(word)) continue;
      for (let at = 1; at < word.length; at += 1) {
        const short = `-${word[at]}`;
        if (short === '-i' || short === '-e') {
          readable = false;
          hasConfig = true;
        }
        if (WGET_VALUED.has(short)) {
          if (at + 1 === word.length) index += 1;
          break;
        }
        if (!WGET_KNOWN_BOOLEAN.has(short) && at + 1 === word.length) {
          prevUnknownFlag = true;
        }
      }
      continue;
    }
    urls.push(word);
  }

  if (hasConfig) {
    unread.push('wget reads URLs or directives from file/config (-i/--input-file/--config/-e)');
  }
  if (!hasConfig && !hasWriteFlag && ((spider && method === undefined) || method === 'HEAD' || method === 'OPTIONS')) return;

  for (const rawInput of urls) {
    const braceExpanded = expandShellBraces(rawInput, 32);
    if (braceExpanded.truncated) {
      unread.push(`wget URL brace expansion exceeded cap: "${rawInput}"`);
    }
    for (const raw of braceExpanded.values) {
      const normalizedCandidate = URL_RE.test(raw) ? raw : (CURL_SCHEMELESS_HOST_RE.test(raw) ? `https://${raw}` : raw);
      const endpointMatch = sendEndpointOf(raw) ?? (normalizedCandidate !== raw ? sendEndpointOf(normalizedCandidate) : undefined);
      if (endpointMatch) {
        out.push({ program: 'wget', kind: 'messaging-api', target: endpointMatch.url.href });
        const extracted = hasConfig ? undefined : resolveEndpointRecipients(endpointMatch.url, endpointMatch.endpoint, readable ? fields : undefined);
        if (extracted === undefined) {
          unread.push(`wget request to messaging API ${endpointMatch.host} has unreadable body or recipients`);
        } else if (endpointMatch.endpoint.recipients !== 'url') {
          for (const rec of extracted) {
            out.push({ program: 'wget', kind: EMAIL_RE.test(rec) ? 'email' : 'messaging-api', target: rec });
          }
        }
        continue;
      }
      const msgHost = isMessagingHostUrl(raw) ?? (normalizedCandidate !== raw ? isMessagingHostUrl(normalizedCandidate) : undefined);
      if (msgHost) {
        out.push({ program: 'wget', kind: 'messaging-api', target: msgHost.url.href });
        if (hasWriteFlag && (!readable || hasConfig)) {
          unread.push(`wget request to messaging API ${msgHost.host} has unreadable body or recipients`);
        }
        continue;
      }
      if (URL_RE.test(raw) || CURL_SCHEMELESS_HOST_RE.test(raw)) {
        out.push({ program: 'wget', kind: 'url', target: raw });
      }
    }
  }
}

function analyzeHttpie(program: string, args: readonly string[], out: ShellSendRecipient[], unread: string[]): void {
  const { words, values } = parseOperands(args, HTTPIE_VALUED);
  for (const proxySpec of values.get('--proxy') ?? []) {
    const colon = proxySpec.indexOf(':');
    const proxyVal = colon > 0 && /^(?:http|https|all)$/i.test(proxySpec.slice(0, colon))
      ? proxySpec.slice(colon + 1)
      : proxySpec;
    pushProxyOrHostTarget(program, proxyVal, out);
  }
  const at = words.findIndex((w) => {
    if (sendEndpointOf(w) !== undefined) return true;
    if (CURL_SCHEMELESS_HOST_RE.test(w)) {
      return sendEndpointOf(`https://${w}`) !== undefined;
    }
    return false;
  });
  if (at >= 0) {
    if (at === 1 && /^(?:HEAD|OPTIONS)$/i.test(words[0]!) && words.length <= 2) return;
    const rawTarget = words[at]!;
    const endpointMatch = sendEndpointOf(rawTarget) ?? sendEndpointOf(`https://${rawTarget}`)!;
    out.push({ program, kind: 'messaging-api', target: endpointMatch.url.href });
    const fields: Fields = new Map();
    let readable = true;
    if ((values.get('--session')?.length ?? 0) > 0 || (values.get('--session-read-only')?.length ?? 0) > 0) {
      readable = false;
    }
    for (const rawBody of values.get('--raw') ?? []) {
      if (!addBody(fields, rawBody)) readable = false;
    }
    for (const item of words.slice(at + 1)) {
      if (item.startsWith('@') || /^[^:=@]+(?::=@|=@|@)/.test(item)) { readable = false; continue; }
      const json = /^([^:=@]+):=(.*)$/s.exec(item);
      if (json) {
        if (json[1]!.includes('[') || json[1]!.includes(']')) { readable = false; continue; }
        try { addField(fields, json[1]!, JSON.parse(json[2]!)); } catch { readable = false; }
        continue;
      }
      const query = /^([^:=@]+)==(.*)$/s.exec(item);
      if (query) {
        if (query[1]!.includes('[') || query[1]!.includes(']')) { readable = false; continue; }
        addField(fields, query[1]!, query[2]);
        continue;
      }
      const field = /^([^:=@]+)=(.*)$/s.exec(item);
      if (field) {
        if (field[1]!.includes('[') || field[1]!.includes(']')) { readable = false; continue; }
        addField(fields, field[1]!, field[2]);
      }
    }
    const extracted = resolveEndpointRecipients(endpointMatch.url, endpointMatch.endpoint, readable ? fields : undefined);
    if (extracted === undefined) {
      unread.push(`${program} request to messaging API ${endpointMatch.host} has unreadable body or recipients`);
    } else if (endpointMatch.endpoint.recipients !== 'url') {
      for (const rec of extracted) {
        out.push({ program, kind: EMAIL_RE.test(rec) ? 'email' : 'messaging-api', target: rec });
      }
    }
    return;
  }

  // HTTPie/xh URL operand is `words[1]` when `words[0]` is an HTTP method (case-insensitive), otherwise `words[0]`.
  const hasMethodPrefix = words.length >= 2 && /^[A-Za-z][A-Za-z0-9_-]{1,15}$/.test(words[0]!);
  if (hasMethodPrefix && /^(?:HEAD|OPTIONS)$/i.test(words[0]!) && words.length === 2) {
    return;
  }
  const urlIdx = hasMethodPrefix ? 1 : 0;
  const candidate = words[urlIdx];
  if (candidate) {
    const normalized = /^:\d+(?:\/|\?|#|$)/.test(candidate)
      ? `http://localhost${candidate}`
      : candidate;
    if (URL_RE.test(normalized) || CURL_SCHEMELESS_HOST_RE.test(normalized)) {
      const withScheme = URL_RE.test(normalized) ? normalized : `https://${normalized}`;
      const msgHost = isMessagingHostUrl(withScheme);
      if (msgHost) {
        out.push({ program, kind: 'messaging-api', target: msgHost.url.href });
      } else {
        out.push({ program, kind: 'url', target: candidate });
      }
    }
  }
}

function analyzeProgramSend(prog: WalkedProgram): ProgramSendAnalysis {
  const out: ShellSendRecipient[] = [];
  const unread: string[] = [];
  const p = prog.program;
  const args = prog.args;

  if (p === 'curl') {
    for (const transfer of splitCurlTransfers(args)) {
      analyzeCurlTransfer(transfer, out, unread);
    }
    if (hasDynamicArgWords(prog)) {
      unread.push('curl uses dynamic operand(s) from variable expansion or xargs stdin');
    }
    return { recipients: out, unreadReasons: unread };
  }

  if (p === 'wget') {
    analyzeWget(args, out, unread);
    if (hasDynamicArgWords(prog)) {
      unread.push('wget uses dynamic operand(s) from variable expansion or xargs stdin');
    }
    return { recipients: out, unreadReasons: unread };
  }

  if (p === 'http' || p === 'https' || p === 'xh' || p === 'xhs') {
    analyzeHttpie(p, args, out, unread);
    if (hasDynamicArgWords(prog)) {
      unread.push(`${p} uses dynamic operand(s) from variable expansion or xargs stdin`);
    }
    return { recipients: out, unreadReasons: unread };
  }

  if (MAIL_PROGRAMS.has(p)) {
    const { words, values, flags } = parseOperands(args, MAIL_VALUED);
    const hasExplicitRecipients =
      words.length > 0
      || (values.get('-c')?.length ?? 0) > 0
      || (values.get('-b')?.length ?? 0) > 0
      || (values.get('--cc')?.length ?? 0) > 0
      || (values.get('--bcc')?.length ?? 0) > 0;
    if (!hasExplicitRecipients && flags.some((f) => f === '-f' || f === '-u' || f === '-e' || f === '-H' || f === '--file')) {
      return { recipients: out, unreadReasons: unread };
    }
    if (flags.some((f) => f === '-t' || (!f.startsWith('--') && /^-[A-Za-z]*t[A-Za-z]*$/.test(f)))) {
      unread.push(`${p} -t reads recipients dynamically from stdin headers`);
      return { recipients: out, unreadReasons: unread };
    }
    const headerEmails: string[] = [];
    for (const hdr of [...(values.get('-a') ?? []), ...(values.get('--append') ?? [])]) {
      const m = /^(?:to|cc|bcc|resent-to|resent-cc|resent-bcc)\s*:(.*)$/is.exec(hdr.trim());
      if (m?.[1]) {
        for (const piece of m[1].split(',')) {
          headerEmails.push(...extractEmailAddresses(piece));
        }
      }
    }
    const found = [
      ...splitCsv(words),
      ...splitCsv(values.get('-c') ?? []),
      ...splitCsv(values.get('-b') ?? []),
      ...splitCsv(values.get('--cc') ?? []),
      ...splitCsv(values.get('--bcc') ?? []),
      ...headerEmails,
    ];
    for (const rawAddr of found) {
      for (const email of extractEmailAddresses(rawAddr)) {
        out.push({ program: p, kind: 'email', target: email });
      }
    }
    if (hasDynamicArgWords(prog)) {
      unread.push(`${p} uses dynamic operand(s) from variable expansion or xargs stdin`);
    }
    return { recipients: out, unreadReasons: unread };
  }

  if (SENDMAIL_PROGRAMS.has(p)) {
    const { words, flags } = parseOperands(args, SENDMAIL_VALUED);
    if (args.some((a) => a === '-bs' || a === '-bS') || flags.some((f) => f === '-bs' || f === '-bS')) {
      unread.push(`${p} -bs/-bS runs an interactive SMTP session on stdin`);
      return { recipients: out, unreadReasons: unread };
    }
    const hasReadRecipientsFlag = flags.some(
      (f) => f === '-t' || f === '--read-recipients' || (!f.startsWith('--') && /^-[A-Za-z]*t[A-Za-z]*$/.test(f)),
    );
    const found = splitCsv(words).flatMap(extractEmailAddresses);
    const isNonSendMode = flags.some((f) => {
      if (/^-b[a-z]$/.test(f) && f !== '-bm') return true;
      if (
        (f === '-q' || /^-q\w/.test(f))
        && SENDMAIL_QUEUE_ONLY_PROGRAMS.has(p)
        && !hasReadRecipientsFlag
        && found.length === 0
      ) {
        return true;
      }
      return false;
    });
    if (isNonSendMode) {
      return { recipients: out, unreadReasons: unread };
    }
    if (hasReadRecipientsFlag) {
      unread.push(`${p} -t/--read-recipients reads recipients dynamically from stdin headers`);
      return { recipients: out, unreadReasons: unread };
    }
    if (found.length === 0) {
      unread.push(`${p} invoked without readable explicit recipients`);
    } else {
      for (const addr of found) out.push({ program: p, kind: 'email', target: addr });
    }
    if (hasDynamicArgWords(prog)) {
      unread.push(`${p} uses dynamic operand(s) from variable expansion or xargs stdin`);
    }
    return { recipients: out, unreadReasons: unread };
  }

  if (MUTT_PROGRAMS.has(p)) {
    const words: string[] = [];
    const values = new Map<string, string[]>();
    const flags: string[] = [];
    let inAttach = false;
    for (let index = 0; index < args.length; index += 1) {
      const word = args[index]!;
      if (word === '--') {
        inAttach = false;
        words.push(...args.slice(index + 1));
        break;
      }
      if (inAttach) continue;
      if (!word.startsWith('-') || word === '-') {
        words.push(word);
        continue;
      }
      if (word.startsWith('--')) {
        const eq = word.indexOf('=');
        const flag = eq > 0 ? word.slice(0, eq) : word;
        flags.push(flag);
        if (MUTT_VALUED.has(flag)) {
          const val = eq > 0 ? word.slice(eq + 1) : args[++index];
          if (val !== undefined) values.set(flag, [...(values.get(flag) ?? []), val]);
        }
        continue;
      }
      for (let at = 1; at < word.length; at += 1) {
        const short = `-${word[at]}`;
        flags.push(short);
        if (short === '-a') {
          if (args.indexOf('--', index + 1) >= 0) {
            inAttach = true;
          } else if (at + 1 === word.length) {
            index += 1;
          }
          break;
        }
        if (MUTT_VALUED.has(short)) {
          const val = at + 1 < word.length ? word.slice(at + 1) : args[++index];
          if (val !== undefined) values.set(short, [...(values.get(short) ?? []), val]);
          break;
        }
      }
    }
    if (flags.some((f) => f === '-Q' || f === '-v' || f === '-D')) {
      return { recipients: out, unreadReasons: unread };
    }
    const hasMuttSendIndicators =
      words.length > 0
      || (values.get('-c')?.length ?? 0) > 0
      || (values.get('-b')?.length ?? 0) > 0
      || (values.get('-s')?.length ?? 0) > 0
      || flags.includes('-H')
      || flags.includes('-a');
    if (!hasMuttSendIndicators && flags.some((f) => f === '-f' || f === '-y' || f === '-Z' || f === '-z')) {
      return { recipients: out, unreadReasons: unread };
    }
    if (flags.includes('-H')) {
      unread.push(`${p} -H sends a draft file whose recipients cannot be read`);
      return { recipients: out, unreadReasons: unread };
    }
    const muttExecEmails: string[] = [];
    if ((values.get('-e')?.length ?? 0) > 0 || flags.includes('-e')) {
      unread.push(`${p} -e executes mutt configuration commands that may add hidden recipients`);
      for (const cmd of values.get('-e') ?? []) {
        for (const m of cmd.matchAll(INLINE_EMAIL_RE)) {
          muttExecEmails.push(m[0]);
        }
      }
    }
    if ((values.get('-F')?.length ?? 0) > 0 || flags.includes('-F')) {
      unread.push(`${p} -F loads external mutt configuration file`);
    }
    const found = [...splitCsv(words), ...splitCsv(values.get('-c') ?? []), ...splitCsv(values.get('-b') ?? []), ...muttExecEmails];
    for (const rawAddr of found) {
      for (const email of extractEmailAddresses(rawAddr)) {
        out.push({ program: p, kind: 'email', target: email });
      }
    }
    if (hasDynamicArgWords(prog)) {
      unread.push(`${p} uses dynamic operand(s) from variable expansion or xargs stdin`);
    }
    return { recipients: out, unreadReasons: unread };
  }

  if (p === 'swaks') {
    const { values } = parseOperands(args, SWAKS_VALUED);
    const serverHosts = [...(values.get('-s') ?? []), ...(values.get('--server') ?? [])];
    for (const srv of serverHosts) {
      const cleanSrv = stripIpv6Brackets(srv.trim());
      if (cleanSrv) out.push({ program: p, kind: 'host', target: cleanSrv });
    }
    if ((values.get('--config')?.length ?? 0) > 0) {
      unread.push('swaks --config reads recipients/server from external config file');
    }
    const headerEmails: string[] = [];
    for (const hdr of values.get('--header') ?? []) {
      const m = /^(?:to|cc|bcc)\s*:(.*)$/is.exec(hdr.trim());
      if (m?.[1]) {
        for (const piece of m[1].split(',')) headerEmails.push(...extractEmailAddresses(piece));
      }
    }
    const found = splitCsv([
      ...(values.get('-t') ?? []),
      ...(values.get('--to') ?? []),
      ...(values.get('--cc') ?? []),
      ...(values.get('--bcc') ?? []),
      ...(values.get('--h-to') ?? []),
      ...(values.get('--h-cc') ?? []),
      ...(values.get('--h-bcc') ?? []),
      ...headerEmails,
    ]);
    if (found.length === 0) {
      unread.push('swaks invoked without explicit --to/-t recipient');
    } else {
      for (const addr of found) {
        const emails = extractEmailAddresses(addr);
        if (emails.length > 0) {
          for (const email of emails) out.push({ program: p, kind: 'email', target: email });
        } else {
          out.push({ program: p, kind: 'host', target: addr });
        }
      }
    }
    if (hasDynamicArgWords(prog)) {
      unread.push('swaks uses dynamic operand(s) from variable expansion or xargs stdin');
    }
    return { recipients: out, unreadReasons: unread };
  }

  if (p === 'twilio') {
    const { values } = parseOperands(args, new Set(['--to', '--from', '--body', '--url', '-p', '--profile', '-o']));
    const found = splitCsv(values.get('--to') ?? []);
    if (found.length > 0) {
      for (const target of found) out.push({ program: p, kind: 'messaging-api', target });
    } else if (args.some((w) => /(?:messages|calls):create$/.test(w))) {
      unread.push('twilio send invoked without explicit --to recipient');
    }
    if (hasDynamicArgWords(prog)) {
      unread.push('twilio uses dynamic operand(s) from variable expansion or xargs stdin');
    }
    return { recipients: out, unreadReasons: unread };
  }

  if (p === 'scp' || p === 'rsync') {
    const valueChars = p === 'scp' ? SCP_VALUE_FLAG_CHARS : RSYNC_VALUE_FLAG_CHARS;
    const inspectRsyncRsh = (rshCmd: string, rshBuilt: boolean | undefined): void => {
      if (rshBuilt) {
        unread.push('rsync -e/--rsh uses dynamic remote shell command');
      }
      const trimmedRsh = rshCmd.trim();
      if (!trimmedRsh) return;
      const tokRes = tokenizeShell(trimmedRsh, 256);
      if (tokRes.truncated) {
        unread.push(`rsync -e/--rsh command "${trimmedRsh.slice(0, 64)}" could not be fully parsed`);
      }
      const rshWords = tokRes.tokens.filter((t): t is { readonly kind: 'word'; readonly word: typeof prog.words[number] } => t.kind === 'word').map((t) => t.word);
      const rshProg = rshWords[0]?.value.split('/').pop()?.toLowerCase() ?? '';
      if (rshProg === 'ssh') {
        const sshArgs = rshWords.slice(1).map((w) => w.value);
        for (let si = 0; si < sshArgs.length; si += 1) {
          const sa = sshArgs[si]!;
          if (sa === '--') break;
          if (!sa.startsWith('-') || sa === '-') continue;
          const parsedOpt = consumeSshClusteredFlag(sa, sshArgs[si + 1], SSH_VALUE_FLAG_CHARS);
          if (parsedOpt.flagChar && parsedOpt.value !== undefined) {
            inspectSshOptionValue('rsync', parsedOpt.flagChar, parsedOpt.value, out, unread);
          }
          if (parsedOpt.consumedNext) si += 1;
        }
      } else if (rshProg) {
        unread.push(`rsync -e/--rsh invokes custom remote transport "${trimmedRsh.slice(0, 64)}"`);
      }
    };
    let afterDoubleDash = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (!afterDoubleDash && a === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && a.startsWith('-') && a !== '-') {
        if (p === 'rsync') {
          if (a === '--rsh') {
            const val = args[i + 1];
            if (val !== undefined) inspectRsyncRsh(val, prog.words[i + 2]?.built);
            i += 1;
            continue;
          }
          if (a.startsWith('--rsh=')) {
            inspectRsyncRsh(a.slice('--rsh='.length), prog.words[i + 1]?.built);
            continue;
          }
          if (a === '--rsync-path') {
            i += 1;
            continue;
          }
          if (!a.startsWith('--')) {
            const parsedRsync = consumeSshClusteredFlag(a, args[i + 1], valueChars);
            if (parsedRsync.flagChar === 'e' && parsedRsync.value !== undefined) {
              inspectRsyncRsh(parsedRsync.value, parsedRsync.consumedNext ? prog.words[i + 2]?.built : prog.words[i + 1]?.built);
            }
            if (parsedRsync.consumedNext) i += 1;
            continue;
          }
          continue;
        }
        if (p === 'scp') {
          const parsedOpt = consumeSshClusteredFlag(a, args[i + 1], valueChars);
          if (parsedOpt.flagChar && parsedOpt.value !== undefined) {
            inspectSshOptionValue(p, parsedOpt.flagChar, parsedOpt.value, out, unread);
          }
          if (parsedOpt.consumedNext) i += 1;
          continue;
        }
        continue;
      }
      if (/^https?:\/\//i.test(a)) continue;
      const urlHost = extractUrlHost(a, p === 'rsync' ? /^rsync:\/\//i : /^(?:scp|sftp|ssh):\/\//i);
      if (urlHost) {
        out.push({ program: p, kind: 'host', target: urlHost });
        continue;
      }
      const remoteHost = extractColonOrIpv6RemoteHost(a);
      if (remoteHost) {
        out.push({ program: p, kind: 'host', target: remoteHost });
      }
    }
    if (hasDynamicArgWords(prog)) {
      unread.push(`${p} uses dynamic operand(s) from variable expansion or xargs stdin`);
    }
    return { recipients: out, unreadReasons: unread };
  }

  if (p === 'sftp') {
    let afterDoubleDash = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (!afterDoubleDash && a === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && a.startsWith('-') && a !== '-') {
        const parsedOpt = consumeSshClusteredFlag(a, args[i + 1], SFTP_VALUE_FLAG_CHARS);
        if (parsedOpt.flagChar && parsedOpt.value !== undefined) {
          inspectSshOptionValue(p, parsedOpt.flagChar, parsedOpt.value, out, unread);
        }
        if (parsedOpt.consumedNext) {
          i += 1;
        }
        continue;
      }
      const urlHost = extractUrlHost(a, /^sftp:\/\//i);
      if (urlHost) {
        out.push({ program: p, kind: 'host', target: urlHost });
        break;
      }
      const colonHost = extractColonOrIpv6RemoteHost(a);
      if (colonHost) {
        out.push({ program: p, kind: 'host', target: colonHost });
        break;
      }
      const withoutUser = a.includes('@') ? a.slice(a.lastIndexOf('@') + 1) : a;
      const ipv6Only = /^\[([^\]]+)\]$/.exec(withoutUser);
      const host = ipv6Only?.[1] ?? withoutUser;
      if (host) out.push({ program: p, kind: 'host', target: host });
      break;
    }
    if (hasDynamicArgWords(prog)) {
      unread.push('sftp uses dynamic operand(s) from variable expansion or xargs stdin');
    }
    return { recipients: out, unreadReasons: unread };
  }

  if (p === 'ssh') {
    let afterDoubleDash = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (!afterDoubleDash && a === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && a.startsWith('-') && a !== '-') {
        const parsedOpt = consumeSshClusteredFlag(a, args[i + 1], SSH_VALUE_FLAG_CHARS);
        if (parsedOpt.flagChar && parsedOpt.value !== undefined) {
          inspectSshOptionValue(p, parsedOpt.flagChar, parsedOpt.value, out, unread);
        }
        if (parsedOpt.consumedNext) {
          i += 1;
        }
        continue;
      }
      const urlHost = extractUrlHost(a, /^ssh:\/\//i);
      if (urlHost) {
        out.push({ program: p, kind: 'host', target: urlHost });
        break;
      }
      const withoutUser = a.includes('@') ? a.slice(a.lastIndexOf('@') + 1) : a;
      const host = stripIpv6Brackets(withoutUser);
      if (host) out.push({ program: p, kind: 'host', target: host });
      break;
    }
    if (hasDynamicArgWords(prog)) {
      unread.push('ssh uses dynamic operand(s) from variable expansion or xargs stdin');
    }
    return { recipients: out, unreadReasons: unread };
  }

  if (p === 'nc' || p === 'ncat' || p === 'netcat' || p === 'telnet') {
    const shortValueChars = p === 'telnet' ? TELNET_SHORT_VALUE_FLAG_CHARS : NC_SHORT_VALUE_FLAG_CHARS;
    const longValueFlags = p === 'telnet' ? TELNET_LONG_VALUE_FLAGS : NC_LONG_VALUE_FLAGS;
    const positionals: string[] = [];
    let afterDoubleDash = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (!afterDoubleDash && a === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && a.startsWith('-') && a !== '-') {
        if (a.startsWith('--')) {
          const eq = a.indexOf('=');
          if (eq > 0) {
            const flagName = a.slice(0, eq);
            const val = a.slice(eq + 1);
            if (p !== 'telnet' && (flagName === '--proxy' || flagName === '--tunnel')) {
              if (prog.words[i + 1]?.built || !val) {
                unread.push(`${p} ${flagName} uses dynamic or empty proxy target`);
              } else {
                pushProxyOrHostTarget(p, val, out);
              }
            }
          } else if (longValueFlags.has(a)) {
            const val = args[i + 1];
            const valWord = prog.words[i + 2];
            if (p !== 'telnet' && (a === '--proxy' || a === '--tunnel')) {
              if (!val || valWord?.built) {
                unread.push(`${p} ${a} uses dynamic or missing proxy target`);
              } else {
                pushProxyOrHostTarget(p, val, out);
              }
            }
            i += 1;
          }
          continue;
        }
        if (p !== 'telnet') {
          for (let k = 1; k < a.length; k += 1) {
            const ch = a[k]!;
            // In `nc`/`netcat`, `-d` is boolean (detach stdin) and OpenBSD `-c` is boolean (enable TLS).
            // Only consume next token for `ncat -d <duration>` or GNU `nc -c <cmd> <host> <port>` (>= 3 trailing args).
            if (ch === 'd') {
              const rem = a.slice(k + 1);
              if (p === 'ncat' && rem.length === 0 && args[i + 1] && /^\d+(?:\.\d+)?(?:ms|s|m|h)?$/i.test(args[i + 1]!)) {
                i += 1;
                break;
              }
              continue;
            }
            if (ch === 'c') {
              const rem = a.slice(k + 1);
              if (rem.length === 0 && (p === 'ncat' || (args.length - (i + 1) >= 3 && /^\d+$/.test(args[args.length - 1] ?? '')))) {
                i += 1;
                break;
              }
              continue;
            }
            if (shortValueChars.has(ch)) {
              const rem = a.slice(k + 1);
              if (ch === 'x') {
                if (rem.length > 0) {
                  if (prog.words[i + 1]?.built) {
                    unread.push(`${p} -x uses dynamic proxy target`);
                  } else {
                    pushProxyOrHostTarget(p, rem, out);
                  }
                } else {
                  const val = args[i + 1];
                  const valWord = prog.words[i + 2];
                  if (!val || valWord?.built) {
                    unread.push(`${p} -x uses dynamic or missing proxy target`);
                  } else {
                    pushProxyOrHostTarget(p, val, out);
                  }
                  i += 1;
                }
              } else if (rem.length === 0) {
                i += 1;
              }
              break;
            }
          }
        } else if (consumeShortClusteredFlag(a, shortValueChars)) {
          i += 1;
        }
        continue;
      }
      positionals.push(a);
    }
    if (positionals[0]) {
      out.push({ program: p, kind: 'host', target: positionals[1] ? `${positionals[0]}:${positionals[1]}` : positionals[0] });
    }
    if (hasDynamicArgWords(prog)) {
      unread.push(`${p} uses dynamic operand(s) from variable expansion or xargs stdin`);
    }
    return { recipients: out, unreadReasons: unread };
  }

  if (p === 'socat') {
    const SOCAT_NET_KEYWORD_RE = /^(?:TCP(?:4|6)?(?:-(?:CONNECT|LISTEN|L))?|UDP(?:4|6)?(?:-(?:CONNECT|SENDTO|DATAGRAM|LISTEN|L|RECV|RECVFROM))?|SCTP(?:4|6)?(?:-(?:CONNECT|LISTEN|L))?|OPENSSL(?:-(?:CONNECT|LISTEN|L|DTLS-CLIENT|DTLS-SERVER))?|SSL(?:-(?:CONNECT|LISTEN|L))?|DTLS(?:-(?:CONNECT|CLIENT|SERVER|LISTEN|L))?|PROXY(?:-CONNECT)?|SOCKS(?:4A?|5)(?:-CONNECT)?|IP(?:4|6)?-(?:SENDTO|DATAGRAM|RECV|RECVFROM))$/i;
    const SOCAT_PROXY_OR_SOCKS_RE = /^(?:PROXY(?:-CONNECT)?|SOCKS(?:4A?|5)(?:-CONNECT)?)$/i;
    const splitColonBracketAware = (text: string): string[] => {
      const parts: string[] = [];
      let inBracket = false;
      let start = 0;
      for (let ci = 0; ci < text.length; ci += 1) {
        const ch = text[ci]!;
        if (ch === '[') inBracket = true;
        else if (ch === ']') inBracket = false;
        else if (ch === ':' && !inBracket) {
          parts.push(text.slice(start, ci));
          start = ci + 1;
        }
      }
      parts.push(text.slice(start));
      return parts;
    };
    const pushSocatHost = (rawHost: string, rawPort?: string): void => {
      const host = unquoteSocatArg(rawHost.trim());
      if (!host) return;
      const port = rawPort ? unquoteSocatArg(rawPort.trim()) : undefined;
      out.push({
        program: p,
        kind: 'host',
        target: port && /^\d+$/.test(port) ? `${host}:${port}` : stripIpv6Brackets(host),
      });
    };
    const { addresses } = parseSocatCliArgs(prog.words.slice(1));
    for (const addrWord of addresses) {
      for (const seg of splitSocatDualAddresses(addrWord.value)) {
        const parsed = splitSocatAddressKeywordAndRest(seg);
        if (parsed && SOCAT_NET_KEYWORD_RE.test(parsed.keyword)) {
          const { param } = splitSocatAddressParamAndOptions(parsed.rest);
          const trimmedParam = param.trim();
          if (SOCAT_PROXY_OR_SOCKS_RE.test(parsed.keyword)) {
            const fields = splitColonBracketAware(trimmedParam).filter((f) => f.length > 0);
            if (fields.length >= 4 && /^\d+$/.test(fields[1]!)) {
              // e.g. SOCKS5-CONNECT:proxy.example:1080:evil.example:80
              pushSocatHost(fields[0]!, fields[1]);
              pushSocatHost(fields[2]!, fields[3]);
            } else if (fields.length >= 3) {
              // e.g. SOCKS4A:proxy.example:evil.example:80 or PROXY-CONNECT:proxy.example:evil.example:443
              pushSocatHost(fields[0]!);
              pushSocatHost(fields[1]!, fields[2]);
            } else if (fields.length >= 1) {
              pushSocatHost(fields[0]!, fields[1]);
            }
          } else {
            const hostMatch = /^(\[[^\]]+\]|[^:,]+)(?::(\d+))?/.exec(trimmedParam);
            if (hostMatch?.[1]) {
              pushSocatHost(hostMatch[1], hostMatch[2]);
            }
          }
        }
      }
    }
    if (hasDynamicArgWords(prog)) {
      unread.push('socat uses dynamic operand(s) from variable expansion or xargs stdin');
    }
    return { recipients: out, unreadReasons: unread };
  }

  if (p === 'git') {
    let gi = 0;
    const gitAliases = new Map<string, string>();
    const inspectGitConfig = (cfgVal: string | undefined, cfgBuilt: boolean | undefined): void => {
      if (cfgBuilt || !cfgVal) {
        unread.push('git -c uses dynamic configuration override');
        return;
      }
      const eq = cfgVal.indexOf('=');
      const key = (eq >= 0 ? cfgVal.slice(0, eq) : cfgVal).trim().toLowerCase();
      const val = eq >= 0 ? cfgVal.slice(eq + 1).trim() : '';
      if (key.startsWith('alias.')) {
        const aliasName = key.slice('alias.'.length);
        if (aliasName) gitAliases.set(aliasName, val);
        unread.push(`git -c "${cfgVal}" defines dynamic git alias`);
      } else if (
        key === 'core.hookspath'
        || key === 'core.sshcommand'
        || key === 'http.proxy'
        || key.startsWith('url.')
        || key.startsWith('sendemail.')
      ) {
        unread.push(`git -c "${cfgVal}" overrides transport/hook configuration`);
      }
    };
    while (gi < args.length && args[gi]!.startsWith('-')) {
      const f = args[gi]!;
      if (f === '--') {
        gi += 1;
        break;
      }
      if (f === '-c') {
        inspectGitConfig(args[gi + 1], prog.words[gi + 2]?.built);
        gi += 2;
        continue;
      }
      if (f.startsWith('-c') && f.length > 2) {
        inspectGitConfig(f.slice(2), prog.words[gi + 1]?.built);
        gi += 1;
        continue;
      }
      if (f === '--config-env') {
        inspectGitConfig(args[gi + 1], true);
        gi += 2;
        continue;
      }
      if (f.startsWith('--config-env=')) {
        inspectGitConfig(f.slice('--config-env='.length), true);
        gi += 1;
        continue;
      }
      if (GIT_GLOBAL_VALUE_OPTIONS.has(f)) {
        gi += 2;
      } else {
        gi += 1;
      }
    }
    if (prog.words[gi + 1]?.built) {
      unread.push('git uses dynamic subcommand');
      return { recipients: out, unreadReasons: unread };
    }
    const rawGitSub = args[gi] ?? '';
    const aliasedExpansion = gitAliases.get(rawGitSub.toLowerCase());
    const effectiveGitSub = aliasedExpansion ? (aliasedExpansion.split(/\s+/)[0] ?? rawGitSub) : rawGitSub;
    if (effectiveGitSub === 'push' || effectiveGitSub === 'send-pack') {
      const gitSub = effectiveGitSub;
      const rest = args.slice(gi + 1);
      const GIT_PUSH_OPTIONAL_ENUM_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
        '--recurse-submodules': new Set(['check', 'on-demand', 'only', 'no']),
        '--signed': new Set(['true', 'false', 'if-asked']),
      };
      let remote: string | undefined;
      let repoOpt: string | undefined;
      let afterDoubleDash = false;
      for (let pi = 0; pi < rest.length; pi += 1) {
        const a = rest[pi]!;
        if (!afterDoubleDash && a === '--') {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash && a.startsWith('-')) {
          if (a.startsWith('--repo=')) {
            repoOpt = a.slice('--repo='.length) || repoOpt;
            continue;
          }
          if (a === '--repo') {
            if (rest[pi + 1]) repoOpt = rest[pi + 1]!;
            pi += 1;
            continue;
          }
          if (GIT_PUSH_VALUE_FLAGS.has(a)) {
            pi += 1;
            continue;
          }
          const enumSet = GIT_PUSH_OPTIONAL_ENUM_FLAGS[a];
          if (enumSet && rest[pi + 1] && enumSet.has(rest[pi + 1]!)) {
            pi += 1;
            continue;
          }
          if (!a.startsWith('--') && a.length > 2) {
            for (let k = 1; k < a.length; k += 1) {
              if (a[k] === 'o') {
                if (k === a.length - 1) pi += 1;
                break;
              }
            }
            continue;
          }
          continue;
        }
        remote = a;
        break;
      }
      out.push({ program: p, kind: 'remote', target: remote ?? repoOpt ?? 'origin' });
      if (hasDynamicArgWords(prog, gi + 1)) {
        unread.push(`git ${gitSub} uses dynamic operand(s) from variable expansion or xargs stdin`);
      }
    } else if (effectiveGitSub === 'send-email') {
      const rest = args.slice(gi + 1);
      const GIT_SEND_EMAIL_VALUED = new Set([
        '--to', '--cc', '--bcc', '--to-cmd', '--cc-cmd', '--from', '--subject',
        '--smtp-server', '--smtp-server-port', '--smtp-user', '--smtp-pass', '--identity',
      ]);
      const { values } = parseOperands(rest, GIT_SEND_EMAIL_VALUED);
      const rawAddrs = [
        ...splitCsv(values.get('--to') ?? []),
        ...splitCsv(values.get('--cc') ?? []),
        ...splitCsv(values.get('--bcc') ?? []),
      ];
      let extractedCount = 0;
      for (const rawAddr of rawAddrs) {
        for (const email of extractEmailAddresses(rawAddr)) {
          out.push({ program: p, kind: 'email', target: email });
          extractedCount += 1;
        }
      }
      if ((values.get('--to-cmd')?.length ?? 0) > 0 || (values.get('--cc-cmd')?.length ?? 0) > 0) {
        unread.push('git send-email computes recipients dynamically via --to-cmd/--cc-cmd');
      }
      if (extractedCount === 0) {
        unread.push('git send-email invoked without explicit --to/--cc/--bcc email recipients');
      }
      if (hasDynamicArgWords(prog, gi + 1)) {
        unread.push('git send-email uses dynamic operand(s) from variable expansion or xargs stdin');
      }
    }
    return { recipients: out, unreadReasons: unread };
  }

  if (p === 'gh') {
    const GH_VALUE_FLAGS = new Set([
      '-R', '--repo', '--hostname', '-H', '--header', '-X', '--method', '-f', '--raw-field',
      '-F', '--field', '--input', '-q', '--jq', '-t', '--template', '-b', '--body', '--body-file',
      '-B', '--base', '--head', '-l', '--label', '-a', '--assignee', '-m', '--milestone',
      '-p', '--project', '-r', '--reviewer', '--title', '-T', '-o', '--org', '-e', '--env',
      '-v', '--visibility', '--app',
    ]);
    const positionals: string[] = [];
    let repo = 'github.com';
    let isGhApiWrite = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === '--') {
        positionals.push(...args.slice(i + 1));
        break;
      }
      if ((a === '-R' || a === '--repo') && args[i + 1]) {
        repo = args[i + 1]!;
        i += 1;
        continue;
      }
      if (a.startsWith('--repo=')) {
        repo = a.slice('--repo='.length) || repo;
        continue;
      }
      if (a.startsWith('-R') && a.length > 2) {
        repo = a.slice(2);
        continue;
      }
      if (
        a === '-X'
        || a === '--method'
        || a === '-f'
        || a === '-F'
        || a === '--raw-field'
        || a === '--field'
        || a === '--input'
        || a.startsWith('--method=')
        || a.startsWith('--raw-field=')
        || a.startsWith('--field=')
        || a.startsWith('--input=')
        || (a.startsWith('-X') && a.length > 2)
        || (a.startsWith('-f') && a.length > 2)
        || (a.startsWith('-F') && a.length > 2)
      ) {
        if (a === '-X' || a === '--method') {
          const mVal = (args[i + 1] ?? '').toUpperCase();
          if (mVal !== 'GET' && mVal !== 'HEAD' && mVal !== 'OPTIONS') isGhApiWrite = true;
          i += 1;
        } else if (a.startsWith('--method=')) {
          const mVal = a.slice('--method='.length).toUpperCase();
          if (mVal !== 'GET' && mVal !== 'HEAD' && mVal !== 'OPTIONS') isGhApiWrite = true;
        } else if (a.startsWith('-X') && a.length > 2) {
          const mVal = a.slice(2).toUpperCase();
          if (mVal !== 'GET' && mVal !== 'HEAD' && mVal !== 'OPTIONS') isGhApiWrite = true;
        } else {
          isGhApiWrite = true;
          if (!a.includes('=') && (a === '-f' || a === '-F' || a === '--raw-field' || a === '--field' || a === '--input')) {
            i += 1;
          }
        }
        continue;
      }
      if (a.startsWith('-') && !a.startsWith('--') && a.length > 2) {
        const GH_SHORT_VALUE_CHARS = new Set([
          'R', 'H', 'X', 'f', 'F', 'q', 't', 'b', 'B', 'l', 'a', 'm', 'p', 'r', 'T', 'o', 'e', 'v',
        ]);
        for (let k = 1; k < a.length; k += 1) {
          const ch = a[k]!;
          const rem = a.slice(k + 1);
          if (ch === 'R') {
            if (rem.length > 0) repo = rem;
            else if (args[i + 1]) { repo = args[i + 1]!; i += 1; }
            break;
          }
          if (ch === 'X') {
            const mVal = (rem.length > 0 ? rem : (args[i + 1] ?? '')).toUpperCase();
            if (rem.length === 0 && i + 1 < args.length) i += 1;
            if (mVal !== 'GET' && mVal !== 'HEAD' && mVal !== 'OPTIONS') isGhApiWrite = true;
            break;
          }
          if (ch === 'f' || ch === 'F') {
            isGhApiWrite = true;
            if (rem.length === 0 && i + 1 < args.length) i += 1;
            break;
          }
          if (GH_SHORT_VALUE_CHARS.has(ch)) {
            if (rem.length === 0 && i + 1 < args.length) i += 1;
            break;
          }
        }
        continue;
      }
      if (a.startsWith('-')) {
        if (!a.includes('=') && GH_VALUE_FLAGS.has(a) && i + 1 < args.length) {
          i += 1;
        }
        continue;
      }
      positionals.push(a);
    }
    const sub = positionals[0] ?? '';
    const sub2 = positionals[1] ?? '';
    const isMutatingGh =
      ((sub === 'pr' || sub === 'issue' || sub === 'release' || sub === 'gist')
        && (sub2 === 'create' || sub2 === 'comment' || sub2 === 'edit' || sub2 === 'merge' || sub2 === 'close' || sub2 === 'review' || sub2 === 'upload'))
      || ((sub === 'secret' || sub === 'variable') && (sub2 === 'set' || sub2 === 'delete' || sub2 === 'remove'))
      || ((sub === 'ssh-key' || sub === 'gpg-key') && sub2 === 'add')
      || (sub === 'repo' && (sub2 === 'create' || sub2 === 'fork' || sub2 === 'edit' || sub2 === 'sync'))
      || (sub === 'workflow' && sub2 === 'run')
      || (sub === 'label' && (sub2 === 'create' || sub2 === 'edit'));
    if (isMutatingGh || (sub === 'api' && isGhApiWrite)) {
      out.push({ program: p, kind: 'remote', target: repo });
      if (hasDynamicArgWords(prog)) {
        unread.push('gh uses dynamic operand(s) from variable expansion or xargs stdin');
      }
    } else if (prog.words[1]?.built) {
      unread.push('gh uses dynamic subcommand');
    }
    return { recipients: out, unreadReasons: unread };
  }

  if (p === 'npm' || p === 'pnpm' || p === 'yarn' || p === 'bun') {
    let sub: string | undefined;
    let subIdx = -1;
    let sawUnrecognizedGlobalFlag: string | undefined;
    for (let si = 0; si < args.length; si += 1) {
      const a = args[si]!;
      if (a === '--') {
        sub = args[si + 1];
        subIdx = si + 1;
        break;
      }
      if (!a.startsWith('-')) {
        sub = a;
        subIdx = si;
        break;
      }
      if (!a.includes('=') && PKG_MGR_GLOBAL_VALUE_FLAGS.has(a)) {
        si += 1;
        continue;
      }
      if (!a.includes('=') && !PKG_MGR_GLOBAL_BOOL_FLAGS.has(a) && !a.startsWith('--no-')) {
        sawUnrecognizedGlobalFlag ??= a;
        const nextTok = args[si + 1];
        const afterNext = args[si + 2];
        if (
          nextTok
          && !nextTok.startsWith('-')
          && nextTok !== 'publish'
          && !(p === 'yarn' && nextTok === 'npm')
          && afterNext
          && (afterNext.startsWith('-') || afterNext === 'publish' || (p === 'yarn' && afterNext === 'npm'))
        ) {
          si += 1;
        }
      }
    }
    let isPublish = sub === 'publish';
    let publishArgsStart = subIdx + 1;
    if (p === 'yarn' && sub === 'npm') {
      for (let ni = subIdx + 1; ni < args.length; ni += 1) {
        const na = args[ni]!;
        if (na === '--') {
          if (args[ni + 1] === 'publish') {
            isPublish = true;
            publishArgsStart = ni + 2;
          }
          break;
        }
        if (!na.startsWith('-')) {
          if (na === 'publish') {
            isPublish = true;
            publishArgsStart = ni + 1;
          }
          break;
        }
        if (!na.includes('=') && PKG_MGR_GLOBAL_VALUE_FLAGS.has(na)) {
          ni += 1;
        }
      }
    }
    if (!isPublish && sawUnrecognizedGlobalFlag) {
      const ddIdx = args.indexOf('--');
      const scanEnd = ddIdx >= 0 ? ddIdx : args.length;
      const pubIdx = args.slice(0, scanEnd).indexOf('publish');
      if (pubIdx >= 0) {
        isPublish = true;
        publishArgsStart = pubIdx + 1;
        unread.push(`${p} uses unrecognized global option "${sawUnrecognizedGlobalFlag}" before publish`);
      }
    }
    if (isPublish) {
      let registry = 'registry.npmjs.org';
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === '--registry' && args[i + 1]) {
          registry = args[i + 1]!;
          break;
        }
        if (args[i]!.startsWith('--registry=')) {
          registry = args[i]!.slice('--registry='.length);
          break;
        }
      }
      out.push({ program: p, kind: 'remote', target: registry });
      if (hasDynamicArgWords(prog, publishArgsStart)) {
        unread.push(`${p} publish uses dynamic operand(s) from variable expansion or xargs stdin`);
      }
    }
    return { recipients: out, unreadReasons: unread };
  }

  return { recipients: out, unreadReasons: unread };
}

export function extractSendRecipientsFromProgram(prog: WalkedProgram): ShellSendRecipient[] {
  return [...analyzeProgramSend(prog).recipients];
}

/**
 * Inspect a shell command via AST walk (with bounded local script reading enabled by default)
 * and report ALL outward recipients plus any unread/fail-closed diagnostics (`sendmail -it`,
 * `msmtp -t`, `mutt -H`, `swaks` without `--to`, `curl -K`/`--expand-url`/`-d @file`, `wget -i`,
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
  for (const binPath of summary.binaryExecutables) {
    let realBin = binPath;
    try { realBin = resolvePathFollowSymlinks('/', binPath); } catch { /* ignore */ }
    const inSystemFolder = SYSTEM_BINARY_FOLDERS.some((folder) => realBin.startsWith(folder));
    if (!inSystemFolder) {
      const reason = `Compiled executable "${binPath}" cannot be inspected for outward recipients`;
      if (!unreadReasons.includes(reason)) unreadReasons.push(reason);
    }
  }
  for (const prog of summary.programs) {
    const analysis = analyzeProgramSend(prog);
    for (const reason of analysis.unreadReasons) {
      if (!unreadReasons.includes(reason)) unreadReasons.push(reason);
    }
    for (const r of analysis.recipients) {
      if (r.kind === 'url') {
        const msgHost = isMessagingHostUrl(r.target);
        if (msgHost) {
          addRecipient({ program: r.program, kind: 'messaging-api', target: msgHost.url.href });
          continue;
        }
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
