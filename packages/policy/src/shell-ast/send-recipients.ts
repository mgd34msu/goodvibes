import { walkShellCommand, type WalkedProgram } from './command-walk.ts';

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

const URL_RE = /^https?:\/\/[^\s"'<>]+$/i;
const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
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
  'c', 'd', 'e', 'g', 'G', 'i', 'I', 'm', 'M', 'o', 'O', 'p', 'P', 'q', 's', 'T', 'V', 'w', 'x', 'X',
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
  '--prefix', '-C', '--cwd', '--dir', '--registry', '--userconfig',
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
  '--h-subject', '--header', '--body', '--data', '-d', '-au', '--auth-user', '-ap', '--auth-password', '--attach',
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
  '--retry-on-http-error', '--report-speed', '--backups', '--proxy', '--https-proxy', '--http-proxy',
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
  '--retr-symlinks', '--warc-cdx',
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
  const fields: Fields = new Map();
  let readable = true;
  let hasConfig = false;
  let hasWriteFlag = false;
  let head = false;
  let method: string | undefined;

  const take = (flag: string, value: string, allowReadOnlyMethod = true): void => {
    if (flag.startsWith('--expand-')) {
      readable = false;
      if (flag === '--expand-config' || flag === '--expand-url' || flag === '--expand-request') {
        hasConfig = true;
        if (flag === '--expand-url') urls.push(value);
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
    if (word.startsWith('--')) {
      const eq = word.indexOf('=');
      const flag = eq > 0 ? word.slice(0, eq) : word;
      if (CURL_VALUED.has(flag) || flag.startsWith('--expand-')) {
        const value = eq > 0 ? word.slice(eq + 1) : args[++index];
        if (value !== undefined) take(flag, value, !followedUnknownFlag);
        else if (flag.startsWith('--expand-')) {
          readable = false;
          if (flag === '--expand-config' || flag === '--expand-url' || flag === '--expand-request') hasConfig = true;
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

  for (const raw of urls) {
    const endpointMatch = sendEndpointOf(raw);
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
    const msgHost = isMessagingHostUrl(raw);
    if (msgHost) {
      out.push({ program: 'curl', kind: 'messaging-api', target: msgHost.url.href });
      continue;
    }
    if (URL_RE.test(raw) || (hasWriteFlag && /^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(?:\/|$)/.test(raw))) {
      out.push({ program: 'curl', kind: 'url', target: raw });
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
    if (word.startsWith('--')) {
      if (value === undefined) {
        if (WGET_VALUED.has(flag)) {
          index += 1;
        } else if (!WGET_KNOWN_BOOLEAN.has(flag) && !flag.startsWith('--no-')) {
          prevUnknownFlag = true;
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

  for (const raw of urls) {
    const endpointMatch = sendEndpointOf(raw);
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
    const msgHost = isMessagingHostUrl(raw);
    if (msgHost) {
      out.push({ program: 'wget', kind: 'messaging-api', target: msgHost.url.href });
      continue;
    }
    if (URL_RE.test(raw)) {
      out.push({ program: 'wget', kind: 'url', target: raw });
    }
  }
}

function analyzeHttpie(program: string, args: readonly string[], out: ShellSendRecipient[], unread: string[]): void {
  const { words, values } = parseOperands(args, HTTPIE_VALUED);
  const at = words.findIndex((w) => sendEndpointOf(w) !== undefined);
  if (at >= 0) {
    if (at === 1 && /^(?:HEAD|OPTIONS)$/i.test(words[0]!)) return;
    const endpointMatch = sendEndpointOf(words[at]!)!;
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

  for (const a of words) {
    if (URL_RE.test(a) || /^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\//.test(a)) {
      const msgHost = isMessagingHostUrl(a);
      if (msgHost) {
        out.push({ program, kind: 'messaging-api', target: msgHost.url.href });
      } else {
        out.push({ program, kind: 'url', target: a });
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
    return { recipients: out, unreadReasons: unread };
  }

  if (p === 'wget') {
    analyzeWget(args, out, unread);
    return { recipients: out, unreadReasons: unread };
  }

  if (p === 'http' || p === 'https' || p === 'xh' || p === 'xhs') {
    analyzeHttpie(p, args, out, unread);
    return { recipients: out, unreadReasons: unread };
  }

  if (MAIL_PROGRAMS.has(p)) {
    const { words, values, flags } = parseOperands(args, MAIL_VALUED);
    if (flags.some((f) => f === '-f' || f === '-u' || f === '-e' || f === '-H' || f === '--file')) {
      return { recipients: out, unreadReasons: unread };
    }
    if (flags.some((f) => f === '-t' || (!f.startsWith('--') && /^-[A-Za-z]*t[A-Za-z]*$/.test(f)))) {
      unread.push(`${p} -t reads recipients dynamically from stdin headers`);
      return { recipients: out, unreadReasons: unread };
    }
    const found = [
      ...splitCsv(words),
      ...splitCsv(values.get('-c') ?? []),
      ...splitCsv(values.get('-b') ?? []),
      ...splitCsv(values.get('--cc') ?? []),
      ...splitCsv(values.get('--bcc') ?? []),
    ];
    for (const addr of found) {
      if (EMAIL_RE.test(addr)) out.push({ program: p, kind: 'email', target: addr });
    }
    return { recipients: out, unreadReasons: unread };
  }

  if (SENDMAIL_PROGRAMS.has(p)) {
    const { words, flags } = parseOperands(args, SENDMAIL_VALUED);
    if (args.some((a) => a === '-bs' || a === '-bS') || flags.some((f) => f === '-bs' || f === '-bS')) {
      unread.push(`${p} -bs/-bS runs an interactive SMTP session on stdin`);
      return { recipients: out, unreadReasons: unread };
    }
    const isNonSendMode = flags.some((f) => (/^-b[a-z]$/.test(f) && f !== '-bm') || f === '-q' || /^-q\w/.test(f));
    if (isNonSendMode) {
      return { recipients: out, unreadReasons: unread };
    }
    if (flags.some((f) => f === '-t' || f === '--read-recipients' || (!f.startsWith('--') && /^-[A-Za-z]*t[A-Za-z]*$/.test(f)))) {
      unread.push(`${p} -t/--read-recipients reads recipients dynamically from stdin headers`);
      return { recipients: out, unreadReasons: unread };
    }
    const found = splitCsv(words).filter((a) => EMAIL_RE.test(a));
    if (found.length === 0) {
      unread.push(`${p} invoked without readable explicit recipients`);
    } else {
      for (const addr of found) out.push({ program: p, kind: 'email', target: addr });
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
    if (flags.some((f) => f === '-f' || f === '-y' || f === '-Z' || f === '-z' || f === '-Q' || f === '-v' || f === '-D')) {
      return { recipients: out, unreadReasons: unread };
    }
    if (flags.includes('-H')) {
      unread.push(`${p} -H sends a draft file whose recipients cannot be read`);
      return { recipients: out, unreadReasons: unread };
    }
    const found = [...splitCsv(words), ...splitCsv(values.get('-c') ?? []), ...splitCsv(values.get('-b') ?? [])];
    for (const addr of found) {
      if (EMAIL_RE.test(addr)) out.push({ program: p, kind: 'email', target: addr });
    }
    return { recipients: out, unreadReasons: unread };
  }

  if (p === 'swaks') {
    const { values } = parseOperands(args, SWAKS_VALUED);
    const found = splitCsv([...(values.get('-t') ?? []), ...(values.get('--to') ?? [])]);
    if (found.length === 0) {
      unread.push('swaks invoked without explicit --to/-t recipient');
    } else {
      for (const addr of found) {
        out.push({ program: p, kind: EMAIL_RE.test(addr) ? 'email' : 'host', target: addr });
      }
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
    return { recipients: out, unreadReasons: unread };
  }

  if (p === 'scp' || p === 'rsync') {
    const valueChars = p === 'scp' ? SCP_VALUE_FLAG_CHARS : RSYNC_VALUE_FLAG_CHARS;
    let afterDoubleDash = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (!afterDoubleDash && a === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && a.startsWith('-') && a !== '-') {
        if (p === 'rsync' && (a === '--rsh' || a === '--rsync-path')) {
          i += 1;
          continue;
        }
        if (consumeShortClusteredFlag(a, valueChars)) {
          i += 1;
        }
        continue;
      }
      if (/^https?:\/\//i.test(a)) continue;
      const urlHost = extractUrlHost(a, p === 'rsync' ? /^rsync:\/\//i : /^scp:\/\//i);
      if (urlHost) {
        out.push({ program: p, kind: 'host', target: urlHost });
        continue;
      }
      const remoteHost = extractColonOrIpv6RemoteHost(a);
      if (remoteHost) {
        out.push({ program: p, kind: 'host', target: remoteHost });
      }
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
        if (consumeShortClusteredFlag(a, SFTP_VALUE_FLAG_CHARS)) {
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
        if (consumeShortClusteredFlag(a, SSH_VALUE_FLAG_CHARS)) {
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
          if (!a.includes('=') && longValueFlags.has(a)) {
            i += 1;
          }
          continue;
        }
        if (consumeShortClusteredFlag(a, shortValueChars)) {
          i += 1;
        }
        continue;
      }
      positionals.push(a);
    }
    if (positionals[0]) {
      out.push({ program: p, kind: 'host', target: positionals[1] ? `${positionals[0]}:${positionals[1]}` : positionals[0] });
    }
    return { recipients: out, unreadReasons: unread };
  }

  if (p === 'socat') {
    for (const a of args) {
      if (a.startsWith('-')) continue;
      const m = /^(?:TCP|TCP4|TCP6|UDP|UDP4|UDP6|OPENSSL|SSL|PROXY|SOCKS4A?):([^:,]+)(?::(\d+))?/i.exec(a);
      if (m?.[1]) {
        out.push({ program: p, kind: 'host', target: m[2] ? `${m[1]}:${m[2]}` : m[1] });
      }
    }
    return { recipients: out, unreadReasons: unread };
  }

  if (p === 'git') {
    let gi = 0;
    while (gi < args.length && args[gi]!.startsWith('-')) {
      const f = args[gi]!;
      if (f === '--') {
        gi += 1;
        break;
      }
      if (GIT_GLOBAL_VALUE_OPTIONS.has(f)) {
        gi += 2;
      } else {
        gi += 1;
      }
    }
    if (args[gi] === 'push') {
      const rest = args.slice(gi + 1);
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
          continue;
        }
        remote = a;
        break;
      }
      out.push({ program: p, kind: 'remote', target: remote ?? repoOpt ?? 'origin' });
    }
    return { recipients: out, unreadReasons: unread };
  }

  if (p === 'gh') {
    const sub = args[0] ?? '';
    const sub2 = args[1] ?? '';
    const isMutatingGh =
      (sub === 'pr' || sub === 'issue' || sub === 'release' || sub === 'gist')
      && (sub2 === 'create' || sub2 === 'comment' || sub2 === 'edit' || sub2 === 'merge' || sub2 === 'close' || sub2 === 'review' || sub2 === 'upload');
    const isGhApiWrite =
      sub === 'api' && args.some((a) => a === '-X' || a === '--method' || a === '-f' || a === '-F' || a === '--raw-field' || a === '--field' || a === '--input');
    if (isMutatingGh || isGhApiWrite) {
      let repo = 'github.com';
      for (let i = 0; i < args.length; i += 1) {
        if ((args[i] === '-R' || args[i] === '--repo') && args[i + 1]) {
          repo = args[i + 1]!;
          break;
        }
        if (args[i]!.startsWith('--repo=')) {
          repo = args[i]!.slice('--repo='.length);
          break;
        }
      }
      out.push({ program: p, kind: 'remote', target: repo });
    }
    return { recipients: out, unreadReasons: unread };
  }

  if (p === 'npm' || p === 'pnpm' || p === 'yarn' || p === 'bun') {
    let sub: string | undefined;
    for (let si = 0; si < args.length; si += 1) {
      const a = args[si]!;
      if (a === '--') {
        sub = args[si + 1];
        break;
      }
      if (!a.startsWith('-')) {
        sub = a;
        break;
      }
      if (!a.includes('=') && PKG_MGR_GLOBAL_VALUE_FLAGS.has(a)) {
        si += 1;
      }
    }
    if (sub === 'publish') {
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
