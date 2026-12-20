import { redactLocalText } from '@goodvibes/redaction';
import { isRestrictedHost } from '@goodvibes/sandbox';
import { CLOUDFLARE_ACCESS_DOMAIN_SUFFIX } from './constants.ts';
import { CloudflareControlPlaneError, type CloudflareProvisionStep } from './types.ts';

const SLUG_RE = /^[A-Za-z0-9_-]{1,64}$/;
const HOSTNAME_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const UNDERSCORE_DNS_LABEL_RE = /^_[a-z0-9](?:[a-z0-9_-]{0,60}[a-z0-9])?$/;
const NUMERIC_TLD_RE = /^\d+$/;
const DNS_NAME_WITH_OPTIONAL_WILDCARD_RE = /^[A-Za-z0-9_.*-]{1,253}$/;
const IP_LITERAL_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[?[0-9a-f]*:[0-9a-f:]+\]?)$/i;
const PLACEHOLDER_TLDS = new Set(['example', 'invalid', 'test', 'localhost', 'local', 'internal', 'lan', 'home']);
const PLACEHOLDER_DOMAINS = new Set(['example.com', 'example.org', 'example.net']);

export function cleanString(value: string | undefined | null): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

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

/** Normalize a hostname string (lowercase, strip trailing dot). */
export function normalizeHostname(raw: string | undefined | null): string {
  const trimmed = cleanString(raw).toLowerCase().replace(/\.+$/, '');
  return trimmed;
}

/**
 * Strictly validate a public Cloudflare hostname for Tunnels, DNS CNAMEs, or Access apps:
 * - rejects empty strings, wildcards (`*`), schemes, ports, paths, spaces, control chars
 * - rejects IPv4/IPv6 literals and restricted/loopback/local/metadata hosts via `@goodvibes/sandbox`
 * - enforces RFC 1123 labels (`[a-z0-9-]`, max 63 chars/label, max 253 total, at least 2 labels)
 */
export function assertValidHostname(raw: string, label = 'hostname'): string {
  const trimmed = cleanString(raw);
  if (!trimmed) {
    throw new CloudflareControlPlaneError(`Invalid ${label}: value is empty`, 'CLOUDFLARE_INVALID_HOSTNAME', 400);
  }
  if (trimmed.includes('*')) {
    throw new CloudflareControlPlaneError(
      `Invalid ${label}: wildcards are not permitted ("${redactLocalText(trimmed)}")`,
      'CLOUDFLARE_INVALID_HOSTNAME',
      400,
    );
  }
  if (/[/:?#@\s\\]/.test(trimmed) || trimmed.includes('..')) {
    throw new CloudflareControlPlaneError(
      `Invalid ${label}: "${redactLocalText(trimmed)}"`,
      'CLOUDFLARE_INVALID_HOSTNAME',
      400,
    );
  }
  const normalized = normalizeHostname(trimmed);
  if (normalized.length === 0 || normalized.length > 253) {
    throw new CloudflareControlPlaneError(
      `Invalid ${label}: length out of bounds`,
      'CLOUDFLARE_INVALID_HOSTNAME',
      400,
    );
  }
  if (IP_LITERAL_RE.test(normalized) || isRestrictedHost(normalized)) {
    throw new CloudflareControlPlaneError(
      `Invalid ${label}: restricted or IP host "${redactLocalText(normalized)}" is not allowed`,
      'CLOUDFLARE_RESTRICTED_HOSTNAME',
      400,
    );
  }
  const labels = normalized.split('.');
  if (labels.length < 2) {
    throw new CloudflareControlPlaneError(
      `Invalid ${label}: must be a fully qualified domain name ("${redactLocalText(normalized)}")`,
      'CLOUDFLARE_INVALID_HOSTNAME',
      400,
    );
  }
  for (const part of labels) {
    if (!HOSTNAME_LABEL_RE.test(part)) {
      throw new CloudflareControlPlaneError(
        `Invalid ${label}: malformed DNS label "${redactLocalText(part)}"`,
        'CLOUDFLARE_INVALID_HOSTNAME',
        400,
      );
    }
  }
  const tld = labels[labels.length - 1]!;
  if (NUMERIC_TLD_RE.test(tld)) {
    throw new CloudflareControlPlaneError(
      `Invalid ${label}: top-level domain cannot be all-numeric ("${redactLocalText(normalized)}")`,
      'CLOUDFLARE_INVALID_HOSTNAME',
      400,
    );
  }
  return normalized;
}

/**
 * Validate a Cloudflare Tunnel ingress rule hostname.
 * Accepts either a standard FQDN (`assertValidHostname`) or a valid single-leading-wildcard
 * ingress pattern (`*.example.com`) so pre-existing wildcard rules on reused tunnels can be preserved.
 */
export function assertValidTunnelIngressHostname(raw: string, label = 'tunnel ingress hostname'): string {
  const trimmed = cleanString(raw);
  if (trimmed.startsWith('*.') && !trimmed.slice(2).includes('*')) {
    const suffix = assertValidHostname(trimmed.slice(2), label);
    return `*.${suffix}`;
  }
  return assertValidHostname(trimmed, label);
}

/**
 * Validate a DNS record name for general DNS upsert operations:
 * - rejects wildcards, schemes, ports, paths, spaces, traversal, IP literals, restricted hosts, and all-numeric TLDs
 * - permits RFC 8552 underscore-prefixed non-TLD labels (e.g. `_acme-challenge.example.com`, `_dmarc.example.com`)
 */
export function assertValidDnsRecordName(raw: string): string {
  const trimmed = cleanString(raw);
  if (
    !DNS_NAME_WITH_OPTIONAL_WILDCARD_RE.test(trimmed)
    || trimmed.startsWith('-')
    || trimmed.endsWith('-')
    || trimmed.includes('..')
    || trimmed.includes('*')
    || /[/:?#@\s\\]/.test(trimmed)
  ) {
    throw new CloudflareControlPlaneError(
      `Invalid DNS hostname: "${redactLocalText(trimmed)}"`,
      'CLOUDFLARE_INVALID_HOSTNAME',
      400,
    );
  }
  const normalized = normalizeHostname(trimmed);
  if (normalized.length === 0 || normalized.length > 253) {
    throw new CloudflareControlPlaneError(
      'Invalid DNS hostname: length out of bounds',
      'CLOUDFLARE_INVALID_HOSTNAME',
      400,
    );
  }
  if (IP_LITERAL_RE.test(normalized) || isRestrictedHost(normalized)) {
    throw new CloudflareControlPlaneError(
      `Invalid DNS hostname: restricted or IP host "${redactLocalText(normalized)}" is not allowed`,
      'CLOUDFLARE_RESTRICTED_HOSTNAME',
      400,
    );
  }
  const labels = normalized.split('.');
  if (labels.length < 2) {
    throw new CloudflareControlPlaneError(
      `Invalid DNS hostname: must be a fully qualified domain name ("${redactLocalText(normalized)}")`,
      'CLOUDFLARE_INVALID_HOSTNAME',
      400,
    );
  }
  const tld = labels[labels.length - 1]!;
  if (!HOSTNAME_LABEL_RE.test(tld) || NUMERIC_TLD_RE.test(tld)) {
    throw new CloudflareControlPlaneError(
      `Invalid DNS hostname: invalid top-level domain "${redactLocalText(tld)}"`,
      'CLOUDFLARE_INVALID_HOSTNAME',
      400,
    );
  }
  for (let i = 0; i < labels.length - 1; i += 1) {
    const part = labels[i]!;
    const valid = part.startsWith('_') ? UNDERSCORE_DNS_LABEL_RE.test(part) : HOSTNAME_LABEL_RE.test(part);
    if (!valid) {
      throw new CloudflareControlPlaneError(
        `Invalid DNS hostname: malformed DNS label "${redactLocalText(part)}"`,
        'CLOUDFLARE_INVALID_HOSTNAME',
        400,
      );
    }
  }
  return normalized;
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
      'Cloudflare Access team domain is required',
      'CLOUDFLARE_ACCESS_TEAM_DOMAIN_INVALID',
      400,
    );
  }

  let candidate = trimmed;
  if (candidate.includes('://')) {
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      throw new CloudflareControlPlaneError(
        `Invalid Cloudflare Access team domain URL: "${redactLocalText(trimmed)}"`,
        'CLOUDFLARE_ACCESS_TEAM_DOMAIN_INVALID',
        400,
      );
    }
    if (parsed.protocol !== 'https:') {
      throw new CloudflareControlPlaneError(
        `Cloudflare Access team domain must use https:// (got ${parsed.protocol})`,
        'CLOUDFLARE_ACCESS_TEAM_DOMAIN_INVALID',
        400,
      );
    }
    if (parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash || (parsed.pathname && parsed.pathname !== '/')) {
      throw new CloudflareControlPlaneError(
        'Cloudflare Access team domain must not contain credentials, port, path, query, or fragment',
        'CLOUDFLARE_ACCESS_TEAM_DOMAIN_INVALID',
        400,
      );
    }
    candidate = parsed.hostname;
  }

  if (!candidate.includes('.')) {
    candidate = `${candidate}${CLOUDFLARE_ACCESS_DOMAIN_SUFFIX}`;
  }

  const normalized = assertValidHostname(candidate, 'Cloudflare Access team domain');
  if (!normalized.endsWith(CLOUDFLARE_ACCESS_DOMAIN_SUFFIX)) {
    throw new CloudflareControlPlaneError(
      `Cloudflare Access team domain must end with "${CLOUDFLARE_ACCESS_DOMAIN_SUFFIX}" (got "${redactLocalText(normalized)}")`,
      'CLOUDFLARE_ACCESS_TEAM_DOMAIN_INVALID',
      400,
    );
  }
  const teamPrefix = normalized.slice(0, -CLOUDFLARE_ACCESS_DOMAIN_SUFFIX.length);
  if (!teamPrefix || teamPrefix.includes('.') || !HOSTNAME_LABEL_RE.test(teamPrefix)) {
    throw new CloudflareControlPlaneError(
      `Invalid Cloudflare Access team subdomain "${redactLocalText(teamPrefix)}"`,
      'CLOUDFLARE_ACCESS_TEAM_DOMAIN_INVALID',
      400,
    );
  }
  return normalized;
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

export function normalizeProvisionHostnames(input: {
  readonly zoneName: string;
  readonly workerName: string;
  readonly daemonHostname: string;
  readonly workerHostname: string;
  readonly needsDaemonHostname: boolean;
  readonly needsWorkerHostname: boolean;
  readonly steps: CloudflareProvisionStep[];
}): { readonly daemonHostname: string; readonly workerHostname: string } {
  let daemonHostname = normalizeHostname(input.daemonHostname);
  let workerHostname = normalizeHostname(input.workerHostname);
  const zoneName = normalizeHostname(input.zoneName);

  if (daemonHostname && daemonHostname.includes('*')) {
    throw new CloudflareControlPlaneError(
      `Wildcard daemonHostname "${redactLocalText(daemonHostname)}" is not allowed`,
      'CLOUDFLARE_INVALID_HOSTNAME',
      400,
    );
  }
  if (workerHostname && workerHostname.includes('*')) {
    throw new CloudflareControlPlaneError(
      `Wildcard workerHostname "${redactLocalText(workerHostname)}" is not allowed`,
      'CLOUDFLARE_INVALID_HOSTNAME',
      400,
    );
  }

  if (zoneName && input.needsDaemonHostname) {
    const derivedDaemon = deriveZoneHostname('daemon', zoneName);
    const daemonBelongsToZone = hostnameBelongsToZone(daemonHostname, zoneName);
    const daemonSourceIsNotUsable =
      !daemonHostname
      || isLocalHostname(daemonHostname)
      || (isPlaceholderHostname(daemonHostname) && !daemonBelongsToZone);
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
      input.steps.push({
        name: 'daemon-hostname',
        status: 'warning',
        message: `Configured daemonHostname ${daemonHostname} does not belong to selected zone ${zoneName}; Tunnel, DNS, and Access hostname automation for the daemon will be skipped.`,
      });
      daemonHostname = '';
    }
  }

  if (zoneName && input.needsWorkerHostname && workerHostname) {
    const derivedWorker = deriveZoneHostname(input.workerName, zoneName);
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
        message: `Configured workerHostname ${workerHostname} does not belong to selected zone ${zoneName}; Worker DNS automation will be skipped.`,
      });
      workerHostname = '';
    }
  }

  if (!zoneName && input.needsDaemonHostname && daemonHostname && (isPlaceholderHostname(daemonHostname) || isLocalHostname(daemonHostname))) {
    input.steps.push({
      name: 'daemon-hostname',
      status: 'warning',
      message: `Configured daemonHostname ${daemonHostname} is a placeholder or local name; Cloudflare daemon hostname automation will be skipped until a real zone hostname is configured.`,
    });
    daemonHostname = '';
  }
  if (!zoneName && input.needsWorkerHostname && workerHostname && isPlaceholderHostname(workerHostname)) {
    input.steps.push({
      name: 'worker-hostname',
      status: 'warning',
      message: `Configured workerHostname ${workerHostname} is a placeholder; Worker DNS automation will be skipped until a real zone hostname is configured.`,
    });
    workerHostname = '';
  }

  if (daemonHostname) {
    daemonHostname = assertValidHostname(daemonHostname, 'daemonHostname');
  }
  if (workerHostname) {
    workerHostname = assertValidHostname(workerHostname, 'workerHostname');
  }

  return { daemonHostname, workerHostname };
}
