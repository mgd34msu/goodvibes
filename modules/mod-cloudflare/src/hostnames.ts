import { domainToASCII, domainToUnicode } from 'node:url';
import { redactLocalText } from '@goodvibes/redaction';
import { isRestrictedHost } from '@goodvibes/sandbox';
import { CLOUDFLARE_ACCESS_DOMAIN_SUFFIX } from './constants.ts';
import { CloudflareControlPlaneError, type CloudflareProvisionStep } from './types.ts';

const SLUG_RE = /^[A-Za-z0-9_-]{1,64}$/;
const HOSTNAME_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DNS_RECORD_LABEL_RE = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;
const NUMERIC_TLD_RE = /^\d+$/;
const IP_LITERAL_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[?[0-9a-f]*:[0-9a-f:]+\]?)$/i;
const PLACEHOLDER_TLDS = new Set(['example', 'invalid', 'test', 'localhost', 'local', 'internal', 'lan', 'home']);
const PLACEHOLDER_DOMAINS = new Set(['example.com', 'example.org', 'example.net']);

export function cleanString(value: string | undefined | null): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

/** `what` is for a person: "A tunnel". */
export const nameNeeded = (what: string, most: number, code: string): CloudflareControlPlaneError =>
  new CloudflareControlPlaneError(`${what} needs a name of up to ${most} characters.`, code, 400);

/** Validate Cloudflare account/zone/tunnel/app/policy/record identifiers against path traversal. */
export function assertCloudflareSlug(value: string, label: string): string {
  const trimmed = cleanString(value);
  if (!SLUG_RE.test(trimmed)) {
    throw new CloudflareControlPlaneError(`Invalid Cloudflare ${label}`, 'CLOUDFLARE_INVALID_IDENTIFIER', 400);
  }
  return trimmed;
}

/** Validate a Cloudflare Worker script name (1-63 lowercase/digit/hyphen characters). */
export function assertValidWorkerName(value: string): string {
  const trimmed = cleanString(value);
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/i.test(trimmed)) {
    throw new CloudflareControlPlaneError(
      'Cloudflare workerName must be 1-63 characters using letters, numbers, and dashes.',
      'CLOUDFLARE_WORKER_NAME_INVALID',
      400,
    );
  }
  return trimmed;
}

/** Each part of a name by itself, as `_dmarc` or `*` can stand before one in any letters. Some keyboards have dots of their own. */
const eachPart = (name: string, isMeant: RegExp, turn: (part: string) => string): string =>
  name.split(/[.\u3002\uff0e\uff61]/).map((part) => (isMeant.test(part) && turn(part)) || part).join('.');

/**
 * A name as it goes over the internet, and as two of them are compared: `Müller.example.` is `xn--mller-kva.example`.
 * What can't be a name only gets lower case.
 */
export function normalizeHostname(raw: string | undefined | null): string {
  return eachPart(cleanString(raw), /[^\x00-\x7f]/, domainToASCII).toLowerCase().replace(/\.+$/, '');
}

/** The same name as people read and write it: `xn--mller-kva.example` is `müller.example`. */
export function shownHostname(raw: string | undefined | null): string {
  return eachPart(cleanString(raw), /^xn--[\x00-\x7f]*$/i, (part) => domainToUnicode(inSingleBytes(part)));
}

/** Bun gives `xn--mller-kva` back as it is when the text takes two bytes a letter, as one from `domainToASCII` does. */
const inSingleBytes = (ascii: string): string => Buffer.from(ascii, 'latin1').toString('latin1');

/** What stands behind the `@` is the name of a computer too. */
function withHost(address: string, turn: (name: string) => string): string {
  const at = address.lastIndexOf('@') + 1;
  return address.slice(0, at) + turn(address.slice(at));
}

export const normalizeAddress = (address: string): string => withHost(cleanString(address), normalizeHostname).toLowerCase();
export const shownAddress = (address: string): string => withHost(address, shownHostname);

/**
 * Strictly validate a public Cloudflare hostname for Tunnels, DNS CNAMEs, or Access apps:
 * - rejects empty strings, wildcards (`*`), schemes, ports, paths, spaces, control chars
 * - rejects IPv4/IPv6 literals and restricted/loopback/local/metadata hosts via `@goodvibes/sandbox`
 * - enforces RFC 1123 labels (`[a-z0-9-]`, max 63 chars/label, max 253 total, at least 2 labels)
 * A name in letters beyond those comes back as it goes over the internet (`normalizeHostname`).
 */
export function assertValidHostname(raw: string): string {
  if (cleanString(raw).includes('*')) {
    throw noName(`"${redactLocalText(cleanString(raw))}" has a * in it. One name is needed here, such as goodvibes.example.com.`);
  }
  return checkedName(raw, (part) => HOSTNAME_LABEL_RE.test(part));
}

function checkedName(raw: string, isLabel: (part: string, at: number) => boolean): string {
  const trimmed = cleanString(raw);
  if (!trimmed) throw noName('Enter a name on the internet, such as goodvibes.example.com.');
  const normalized = normalizeHostname(trimmed);
  // One with a port behind it is no name, whatever it stands for.
  if (IP_LITERAL_RE.test(normalized) || (normalized && !normalized.includes(':') && isRestrictedHost(normalized))) {
    throw new CloudflareControlPlaneError(
      `Cloudflare can't lead to "${redactLocalText(trimmed)}": it is an address, or a name that only your own network knows.`,
      'CLOUDFLARE_RESTRICTED_HOSTNAME',
      400,
    );
  }
  const labels = normalized.split('.');
  const last = labels.pop();
  const isName = normalized.length <= 253
    && labels.length > 0
    && labels.every(isLabel)
    && last !== undefined
    && HOSTNAME_LABEL_RE.test(last)
    && !NUMERIC_TLD_RE.test(last)
    // What `xn--…` stands for doesn't begin or end with a `-` either.
    && !/(?:^|\.)-|-(?:\.|$)/.test(shownHostname(normalized));
  if (!isName) throw noName(`"${redactLocalText(trimmed)}" is not a name on the internet. It looks like goodvibes.example.com.`);
  return normalized;
}

const noName = (text: string): CloudflareControlPlaneError => new CloudflareControlPlaneError(text, 'CLOUDFLARE_INVALID_HOSTNAME', 400);

/**
 * Validate a Cloudflare Tunnel ingress rule hostname.
 * Accepts either a standard FQDN (`assertValidHostname`) or a valid single-leading-wildcard
 * ingress pattern (`*.example.com`) so pre-existing wildcard rules on reused tunnels can be preserved.
 */
export function assertValidTunnelIngressHostname(raw: string): string {
  const trimmed = cleanString(raw);
  return trimmed.startsWith('*.') && !trimmed.slice(2).includes('*')
    ? `*.${assertValidHostname(trimmed.slice(2))}`
    : assertValidHostname(trimmed);
}

/**
 * Validate a DNS record name for general DNS upsert operations:
 * - rejects schemes, ports, paths, spaces, traversal, IP literals, restricted hosts, and all-numeric TLDs
 * - permits a `*` as the first label, and labels with an underscore but the last (e.g. `_acme-challenge.example.com`, RFC 8552)
 */
export function assertValidDnsRecordName(raw: string): string {
  return checkedName(raw, (part, at) => (part === '*' && at === 0) || DNS_RECORD_LABEL_RE.test(part));
}

/** `turn` is for the name alone. In a path behind it `A` and `a` are two things. */
function withoutPath(address: string, turn: (name: string) => string): string {
  const at = address.indexOf('/');
  return at < 0 ? turn(address) : turn(address.slice(0, at)) + address.slice(at);
}

/** Where a sign-in stands, as two of them are compared. */
export const normalizeAccessDomain = (domain: string): string => withoutPath(cleanString(domain), normalizeHostname);
export const shownAccessDomain = (domain: string): string => withoutPath(domain, shownHostname);

/** Cloudflare can ask for a sign-in at all names that fit, such as `*.example.com` or `test-*.example.com`, and only at a path, such as `app.example.com/admin`. */
export function assertValidAccessDomain(raw: string): string {
  const typed = cleanString(raw).replace(/^https?:\/\//i, '').replace(/^([^/]*)\/$/, '$1');
  const at = typed.indexOf('/');
  if (at >= 0 && /[\s?#\\\x00-\x1f\x7f]/.test(typed.slice(at))) {
    throw noName(`Cloudflare can't ask for a sign-in at "${redactLocalText(typed)}". A path behind the name has no space, ? or # in it, as in app.example.com/admin.`);
  }
  return withoutPath(typed, (name) => checkedName(name, (part) => HOSTNAME_LABEL_RE.test(part.replace('*', 'x'))));
}

/**
 * Strictly validate a Cloudflare Access team domain.
 * Accepts either `<team>` (expanded to `<team>.cloudflareaccess.com`) or `<team>.cloudflareaccess.com`
 * (optionally prefixed with `https://` without path/query/credentials).
 * ALWAYS rejects any domain outside `*.cloudflareaccess.com` and any restricted/metadata host.
 */
export function assertValidAccessTeamDomain(raw: string): string {
  const trimmed = cleanString(raw);
  if (!trimmed) {
    throw new CloudflareControlPlaneError(
      `Enter the name of your team at Cloudflare, such as my-team${CLOUDFLARE_ACCESS_DOMAIN_SUFFIX}.`,
      'CLOUDFLARE_ACCESS_TEAM_DOMAIN_INVALID',
      400,
    );
  }
  const wrongTeam = (): CloudflareControlPlaneError => new CloudflareControlPlaneError(
    `"${redactLocalText(trimmed)}" is not the address of a team at Cloudflare. It looks like my-team${CLOUDFLARE_ACCESS_DOMAIN_SUFFIX}.`,
    'CLOUDFLARE_ACCESS_TEAM_DOMAIN_INVALID',
    400,
  );

  let candidate = trimmed;
  if (candidate.includes('://')) {
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      throw wrongTeam();
    }
    if (parsed.protocol !== 'https:') {
      throw new CloudflareControlPlaneError(
        'The address of your team at Cloudflare has to begin with https://.',
        'CLOUDFLARE_ACCESS_TEAM_DOMAIN_INVALID',
        400,
      );
    }
    if (parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash || (parsed.pathname && parsed.pathname !== '/')) throw wrongTeam();
    candidate = shownHostname(parsed.hostname);
  }

  if (!normalizeHostname(candidate).includes('.')) {
    candidate = `${candidate}${CLOUDFLARE_ACCESS_DOMAIN_SUFFIX}`;
  }

  const normalized = assertValidHostname(candidate);
  if (!normalized.endsWith(CLOUDFLARE_ACCESS_DOMAIN_SUFFIX)) throw wrongTeam();
  const teamPrefix = normalized.slice(0, -CLOUDFLARE_ACCESS_DOMAIN_SUFFIX.length);
  if (!teamPrefix || teamPrefix.includes('.') || !HOSTNAME_LABEL_RE.test(teamPrefix)) throw wrongTeam();
  return normalized;
}

/** The name in what was typed or copied from a browser: of `https://chat.example.com:443/` that is `chat.example.com`. */
export function typedHostname(text: string): string {
  const [, behindScheme] = /^[a-z][a-z0-9+.-]*:\/\/([^/?#\\]*)/i.exec(text.trim()) ?? [];
  const host = behindScheme === undefined
    ? text.trim().replace(/[/?#\\][^]*$/, '')
    : behindScheme.slice(behindScheme.lastIndexOf('@') + 1);
  return assertValidHostname(host.replace(/:\d*$/, ''));
}

export function hostnameFromUrl(rawUrl: string | undefined | null): string {
  const trimmed = cleanString(rawUrl);
  if (!trimmed) return '';
  try {
    return normalizeHostname(new URL(trimmed).hostname);
  } catch {
    return '';
  }
}

export function hostnameBelongsToZone(hostname: string, zoneName: string): boolean {
  const h = normalizeHostname(hostname);
  const z = normalizeHostname(zoneName);
  if (!h || !z) return false;
  return h === z || h.endsWith(`.${z}`);
}

export function deriveZoneHostname(label: string, zoneName: string): string {
  const safeLabel = cleanString(label)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/g, '') || 'daemon';
  const safeZone = normalizeHostname(zoneName);
  return `${safeLabel}.${safeZone}`;
}

export function isLocalHostname(hostname: string): boolean {
  const h = normalizeHostname(hostname);
  if (!h) return false;
  return isRestrictedHost(h);
}

export function isPlaceholderHostname(hostname: string): boolean {
  const h = normalizeHostname(hostname);
  if (!h) return true;
  if (PLACEHOLDER_DOMAINS.has(h)) return true;
  for (const domain of PLACEHOLDER_DOMAINS) {
    if (h.endsWith(`.${domain}`)) return true;
  }
  const tld = h.split('.').at(-1) ?? '';
  return PLACEHOLDER_TLDS.has(tld);
}

/** The names to set up, as people read them: that is how they are kept and shown. */
export function normalizeProvisionHostnames(input: {
  readonly zoneName: string;
  readonly workerName: string;
  readonly daemonHostname: string;
  /** A name that somebody typed is set up or refused. No other one takes its place. */
  readonly isDaemonHostnameTyped?: boolean | undefined;
  readonly workerHostname: string;
  readonly needsDaemonHostname: boolean;
  readonly needsWorkerHostname: boolean;
  readonly steps: CloudflareProvisionStep[];
}): { readonly daemonHostname: string; readonly workerHostname: string } {
  const asRead = (name: string): string => shownHostname(normalizeHostname(name));
  let daemonHostname = asRead(input.daemonHostname);
  let workerHostname = asRead(input.workerHostname);
  const zoneName = asRead(input.zoneName);

  if (daemonHostname.includes('*')) assertValidHostname(daemonHostname);
  if (workerHostname.includes('*')) assertValidHostname(workerHostname);

  if (zoneName && input.needsDaemonHostname) {
    const derivedDaemon = asRead(deriveZoneHostname('daemon', zoneName));
    const daemonBelongsToZone = hostnameBelongsToZone(daemonHostname, zoneName);
    const daemonSourceIsNotUsable =
      !daemonHostname
      || (!input.isDaemonHostnameTyped
        && (isLocalHostname(daemonHostname) || (isPlaceholderHostname(daemonHostname) && !daemonBelongsToZone)));
    if (daemonSourceIsNotUsable) {
      if (daemonHostname && daemonHostname !== derivedDaemon) {
        input.steps.push({
          name: 'daemon-hostname',
          status: 'ok',
          message: `Using ${derivedDaemon} instead of placeholder/local daemon hostname ${daemonHostname} for selected zone ${zoneName}.`,
        });
      } else if (!daemonHostname) {
        input.steps.push({
          name: 'daemon-hostname',
          status: 'ok',
          message: `Using ${derivedDaemon} as the Cloudflare-managed daemon hostname for selected zone ${zoneName}.`,
        });
      }
      daemonHostname = derivedDaemon;
    } else if (!daemonBelongsToZone) {
      if (input.isDaemonHostnameTyped) {
        throw noName(`${daemonHostname} is not a name in ${zoneName}, so nothing was set up. Enter one that ends with .${zoneName}, or choose the domain it is in.`);
      }
      input.steps.push({
        name: 'daemon-hostname',
        status: 'warning',
        message: `${daemonHostname} is not a name in ${zoneName}, so nothing was set up for it.`,
      });
      daemonHostname = '';
    }
  }

  if (zoneName && input.needsWorkerHostname && workerHostname) {
    const derivedWorker = asRead(deriveZoneHostname(input.workerName, zoneName));
    const workerBelongsToZone = hostnameBelongsToZone(workerHostname, zoneName);
    if (isPlaceholderHostname(workerHostname) && !workerBelongsToZone) {
      input.steps.push({
        name: 'worker-hostname',
        status: 'ok',
        message: `Using ${derivedWorker} instead of placeholder Worker hostname ${workerHostname} for selected zone ${zoneName}.`,
      });
      workerHostname = derivedWorker;
    } else if (!workerBelongsToZone) {
      input.steps.push({
        name: 'worker-hostname',
        status: 'warning',
        message: `${workerHostname} is not a name in ${zoneName}, so the Worker got no name of its own.`,
      });
      workerHostname = '';
    }
  }

  if (!zoneName && input.needsDaemonHostname && daemonHostname && (isPlaceholderHostname(daemonHostname) || isLocalHostname(daemonHostname))) {
    input.steps.push({
      name: 'daemon-hostname',
      status: 'warning',
      message: `${daemonHostname} is only an example or a name in your own network, so nothing was set up for it. Enter a name in your own domain.`,
    });
    daemonHostname = '';
  }
  if (!zoneName && input.needsWorkerHostname && workerHostname && isPlaceholderHostname(workerHostname)) {
    input.steps.push({
      name: 'worker-hostname',
      status: 'warning',
      message: `${workerHostname} is only an example, so the Worker got no name of its own. Enter a name in your own domain.`,
    });
    workerHostname = '';
  }

  if (daemonHostname) {
    daemonHostname = asRead(assertValidHostname(daemonHostname));
  }
  if (workerHostname) {
    workerHostname = asRead(assertValidHostname(workerHostname));
  }

  return { daemonHostname, workerHostname };
}
