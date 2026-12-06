/**
 * Which hosts are private networks, where plain http is a supported posture.
 *
 * The one rule shared by the transport (which refuses plain http to any other
 * host), the daemon's origin posture, the addresses the daemon prints and
 * puts in a pairing QR, and the web UI's start-up guard. It imports nothing so
 * the web UI can run it before anything else loads.
 *
 * Private: loopback and `.localhost`; the wildcard bind addresses (as a dial
 * target they reach this machine); mDNS `.local`; RFC 1918 (10/8, 172.16/12,
 * 192.168/16); IPv4 link-local 169.254/16; Tailscale MagicDNS `*.ts.net` names
 * (a plain-http `ts.net` origin is reachable only inside the tailnet, where
 * WireGuard encrypts it; Funnel serves https only); IPv6 unique-local fc00::/7
 * and link-local fe80::/10.
 *
 * A 100.64/10 address is private only when it is stated to be a Tailscale
 * address. That range is RFC 6598 shared address space: Tailscale uses it, and
 * so does carrier-grade NAT, where a plain-http origin crosses the ISP's
 * network unencrypted. It is stated by Tailscale itself (a process that can run
 * programs asks a running `tailscale status` for this machine's and its peers'
 * addresses, only when such an address comes up and at most once a minute), by
 * the owner in `GOODVIBES_TAILNET_ADDRESSES` (comma-separated addresses, or
 * `100.64.0.0/10` for the whole range when no carrier-grade NAT is in the
 * path), or by a caller with {@link stateTailnetAddresses}. A browser has no
 * way to ask, so it reaches a Tailscale machine by its `*.ts.net` name.
 *
 * Imports nothing: the Tailscale question goes through the runtime's own
 * `process.getBuiltinModule`, which a browser does not have.
 *
 * Accepts the hostname as URL.hostname yields it (IPv6 still in brackets).
 */

function stripZone(address: string): string {
  const zone = address.indexOf('%');
  return zone === -1 ? address : address.slice(0, zone);
}

function bareHost(hostname: string): string {
  let host = hostname.trim().toLowerCase();
  if (host.startsWith('[')) host = host.slice(1);
  if (host.endsWith(']')) host = host.slice(0, -1);
  let end = host.length;
  while (end > 0 && host.charCodeAt(end - 1) === 46 /* '.' */) end -= 1;
  return end === host.length ? host : host.slice(0, end);
}

function ipv4Octets(host: string): readonly [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])] as const;
  return octets.every((octet) => octet <= 255) ? octets : null;
}

/** An IPv4-mapped IPv6 address (`::ffff:c0a8:101`, `0:0:0:0:0:ffff:192.168.1.1`, etc.) as dotted IPv4. */
function mappedIpv4(host: string): string | null {
  const groups = ipv6Groups(host);
  if (groups === null) return null;
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff) {
    return ipv4StringFromWords(groups[6]!, groups[7]!);
  }
  return null;
}

function ipv4StringFromWords(high: number, low: number): string {
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

function embeddedIpv4FromGroups(groups: readonly number[]): string | null {
  const zeroPrefix5 = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0;
  // ::ffff:0:0/96 (IPv4-mapped)
  if (zeroPrefix5 && groups[5] === 0xffff) return ipv4StringFromWords(groups[6]!, groups[7]!);
  // ::/96 (IPv4-compatible)
  if (zeroPrefix5 && groups[5] === 0) return ipv4StringFromWords(groups[6]!, groups[7]!);
  // 64:ff9b::/96 (NAT64)
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) {
    return ipv4StringFromWords(groups[6]!, groups[7]!);
  }
  // 2002::/16 (6to4)
  if (groups[0] === 0x2002) return ipv4StringFromWords(groups[1]!, groups[2]!);
  return null;
}

function isPrivateIpv4(host: string): boolean {
  const octets = ipv4Octets(host);
  if (!octets) return false;
  const [a, b] = octets;
  if (a === 127 || a === 10) return true; // loopback, 10/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a === 169 && b === 254) return true; // link-local
  return false;
}

/** 100.64/10, the shared address space Tailscale and carrier-grade NAT both use. */
function isSharedAddressSpace(host: string): boolean {
  const octets = ipv4Octets(host);
  return octets !== null && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

const WHOLE_SHARED_RANGE = '100.64.0.0/10';
/** 100.64/10 addresses stated to be Tailscale addresses by this process. */
const statedTailnetAddresses = new Set<string>();
let settingText: string | undefined;
let settingAddresses: ReadonlySet<string> = new Set();

/** The owner's `GOODVIBES_TAILNET_ADDRESSES`, parsed again only when its text changes. */
function settingTailnetAddresses(): ReadonlySet<string> {
  const runtimeProcess = (globalThis as { readonly process?: { readonly env?: Record<string, string | undefined> } }).process;
  const text = runtimeProcess?.env?.GOODVIBES_TAILNET_ADDRESSES ?? '';
  if (text !== settingText) {
    settingText = text;
    settingAddresses = new Set(text.split(/[\s,]+/).map((entry) => bareHost(entry)).filter((entry) => entry.length > 0));
  }
  return settingAddresses;
}

/**
 * Record addresses the caller knows are Tailscale addresses. Only 100.64/10
 * literals are kept; anything else is already decided by the rules above.
 */
export function stateTailnetAddresses(addresses: Iterable<string>): void {
  for (const address of addresses) {
    const host = bareHost(address);
    if (isSharedAddressSpace(host)) statedTailnetAddresses.add(host);
  }
}

/** How long one `tailscale status` answer is trusted; Tailscale can stop, and then the range is the ISP's again. */
const TAILSCALE_ANSWER_TTL_MS = 60_000;
const TAILSCALE_PROBE_TIMEOUT_MS = 1_500;
let tailscaleAnswer: { readonly at: number; readonly addresses: ReadonlySet<string> } | undefined;

type ExecFileSync = (file: string, args: readonly string[], options: {
  readonly encoding: 'utf8';
  readonly timeout: number;
  readonly stdio: readonly ['ignore', 'pipe', 'ignore'];
  readonly windowsHide: boolean;
  readonly env: Record<string, string>;
}) => string;

// Mirrors packages/engine/platform/src/platform/tools/exec/credential-env.ts without adding imports to this browser-safe module.
const CREDENTIAL_ENV_NAME = /(?:^|_)(?:TOKEN|SECRET|KEY|API_KEY|ACCESS_KEY(?:_ID)?|PRIVATE_KEY|PASSWORD|PASSWD|PASS|PASSPHRASE|CREDENTIALS|AUTH|AUTH_TOKEN|SK|PAT|DSN|COOKIE)$|_PWD$|^(?:PGPASSWORD|PGPASSFILE|NETRC|SSH_AUTH_SOCK|DATABASE_URL|OPENAI_KEY|REDIS_URL|MONGODB_URI|MONGO_URL|AMQP_URL|BROKER_URL)$/i;
const CREDENTIAL_URL_WITH_PASSWORD = /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i;

function scrubbedInheritedEnv(env: Record<string, string | undefined> | undefined): Record<string, string> {
  const kept: Record<string, string> = {};
  if (!env) return kept;
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || CREDENTIAL_ENV_NAME.test(name) || CREDENTIAL_URL_WITH_PASSWORD.test(value)) continue;
    kept[name] = value;
  }
  return kept;
}

/** The `TailscaleIPs` of this machine and its peers from a running Tailscale's `status --json`. */
function runningTailscaleAddresses(json: string): Set<string> {
  const out = new Set<string>();
  const add = (node: unknown): void => {
    const ips = node !== null && typeof node === 'object' ? (node as { readonly TailscaleIPs?: unknown }).TailscaleIPs : undefined;
    if (!Array.isArray(ips)) return;
    for (const ip of ips) if (typeof ip === 'string' && isSharedAddressSpace(bareHost(ip))) out.add(bareHost(ip));
  };
  try {
    const parsed = JSON.parse(json) as { readonly BackendState?: unknown; readonly Self?: unknown; readonly Peer?: unknown };
    if (parsed.BackendState !== 'Running') return out;
    add(parsed.Self);
    if (parsed.Peer !== null && typeof parsed.Peer === 'object') for (const peer of Object.values(parsed.Peer as Record<string, unknown>)) add(peer);
  } catch {
    // Not Tailscale's JSON: nothing is stated.
  }
  return out;
}

/** `tailscale status --json` from a running Tailscale, or null where no program can be run. Throws when it does not answer. */
function askRunningTailscale(): string | null {
  const runtimeProcess = (globalThis as {
    readonly process?: {
      readonly env?: Record<string, string | undefined>;
      readonly getBuiltinModule?: (id: string) => unknown;
    };
  }).process;
  const childProcess = runtimeProcess?.getBuiltinModule?.('node:child_process') as { readonly execFileSync?: ExecFileSync } | undefined;
  if (!childProcess?.execFileSync) return null;
  return childProcess.execFileSync('tailscale', ['status', '--json'], {
    encoding: 'utf8',
    timeout: TAILSCALE_PROBE_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    env: scrubbedInheritedEnv(runtimeProcess?.env),
  });
}
let tailscaleStatus: () => string | null = askRunningTailscale;

/**
 * Replaces how a running Tailscale is asked (null restores the real question)
 * and forgets the last answer. For a caller that must not depend on whether
 * this machine runs Tailscale; not exported from the package.
 */
export function replaceTailscaleStatusProbe(probe: (() => string | null) | null): void {
  tailscaleStatus = probe ?? askRunningTailscale;
  tailscaleAnswer = undefined;
}

/**
 * Whether a running Tailscale on this machine lists the address as its own or a
 * peer's. Asked only for a 100.64/10 address nothing else stated, in a process
 * that can run programs (never in a browser), and at most once a minute: the
 * answer (about 10 ms) is reused until it is a minute old.
 */
function tailscaleReports(ipv4: string): boolean {
  const now = Date.now();
  if (!tailscaleAnswer || now - tailscaleAnswer.at >= TAILSCALE_ANSWER_TTL_MS) {
    let addresses: ReadonlySet<string> = new Set();
    try {
      const status = tailscaleStatus();
      if (status !== null) addresses = runningTailscaleAddresses(status);
    } catch {
      // No Tailscale here, or it did not answer: it states nothing.
    }
    tailscaleAnswer = { at: now, addresses };
  }
  return tailscaleAnswer.addresses.has(ipv4);
}

function isStatedTailnetAddress(host: string): boolean {
  const ipv4 = mappedIpv4(stripZone(host)) ?? host;
  if (!isSharedAddressSpace(ipv4)) return false;
  if (statedTailnetAddresses.has(ipv4)) return true;
  const setting = settingTailnetAddresses();
  if (setting.has(ipv4) || setting.has(WHOLE_SHARED_RANGE)) return true;
  return tailscaleReports(ipv4);
}

function isPrivateIpv6(host: string): boolean {
  if (!host.includes(':')) return false;
  const withoutZone = stripZone(host);
  const groups = ipv6Groups(withoutZone);
  if (groups === null) return false;
  if (groups.every((group) => group === 0)) return true; // unspecified ::
  if (groups.every((group, index) => group === (index === 7 ? 1 : 0))) return true; // loopback ::1
  const embedded = embeddedIpv4FromGroups(groups);
  if (embedded !== null) return isPrivateIpv4(embedded) || embedded === '0.0.0.0';
  const word = groups[0]!;
  if ((word & 0xfe00) === 0xfc00) return true; // unique-local fc00::/7
  if ((word & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  return false;
}

/** The eight 16-bit groups of an IPv6 address (zone removed), or null when it is not one. */
function ipv6Groups(address: string): number[] | null {
  let text = stripZone(address);
  if (!text.includes(':')) return null;
  const tail = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (tail) {
    const octets = ipv4Octets(tail[2] ?? '');
    if (!octets) return null;
    text = `${tail[1]}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] === '' ? [] : (halves[0] ?? '').split(':');
  const right = halves.length === 1 || halves[1] === '' ? [] : (halves[1] ?? '').split(':');
  const missing = halves.length === 1 ? 0 : 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 2 && missing === 0)) return null;
  const words = [...left, ...Array.from({ length: missing }, () => '0'), ...right];
  if (words.length !== 8 || !words.every((word) => /^[0-9a-f]{1,4}$/.test(word))) return null;
  return words.map((word) => Number.parseInt(word, 16));
}

/**
 * Loopback: this machine, unreachable from any other one. The W3C Secure
 * Contexts list: `localhost` and `*.localhost`, an IPv4 address in 127/8, or
 * `::1` in any spelling including the IPv4-mapped form; a URL's bracketed
 * `[::1]` counts. The address is parsed, not prefix-matched, so a DNS name such
 * as 127.example.com is not loopback. The one rule for every program (the
 * platform's `isLoopbackHost` is this one).
 */
export function isLoopbackHost(hostname: string): boolean {
  const host = bareHost(hostname);
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const ipv4 = ipv4Octets(host);
  if (ipv4) return ipv4[0] === 127;
  const groups = ipv6Groups(host);
  if (groups === null) return false;
  if (groups.every((group, index) => group === (index === 7 ? 1 : 0))) return true;
  return groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff && (groups[6] ?? 0) >> 8 === 127;
}

/** A Tailscale MagicDNS name, or a 100.64/10 address stated to be a Tailscale address. */
export function isTailnetHost(hostname: string): boolean {
  const host = bareHost(hostname);
  if (host.endsWith('.ts.net')) return true;
  return isStatedTailnetAddress(host);
}

/** Whether a URL hostname addresses a private network (see the file header for the list). */
export function isPrivateNetworkHost(hostname: string): boolean {
  const host = bareHost(hostname);
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '0.0.0.0') return true;
  if (host.endsWith('.local')) return true;
  if (host.endsWith('.ts.net')) return true;
  return isPrivateIpv4(host) || isPrivateIpv6(host) || isStatedTailnetAddress(host);
}
