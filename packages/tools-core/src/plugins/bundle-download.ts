/** Gets the bytes of a bundle from a file, the web or a Git repository, and gives them out only when their SHA-256 is right. */
import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, mkdtempSync, openSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertSafePublicHttpsUrl,
  pinnedHttpRequestAnyAddress,
  readBoundedBytesStrict,
  readServerAddress,
  removeTreeSync,
  requestUntilSilent,
  resolveSafePublicDestination,
  resolveSafeServiceDestination,
  runContained,
  SILENCE_MS,
  TooLargeError,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';
import { leadsOn, whyNotGiven } from './catalog-source.ts';
import type { PinnedBundleSource } from './signed-catalog.ts';
import { MAX_PLUGIN_BYTES, MAX_PLUGIN_ENTRIES } from './trust.ts';

/** An archive has up to 2 KB beside each file: its name and what fills up its last block. */
const MAX_BUNDLE_BYTES = MAX_PLUGIN_BYTES + MAX_PLUGIN_ENTRIES * 2_048;
const MAX_BUNDLE_REDIRECTS = 5;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const LOOPBACK_BUNDLE_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** The bundle isn't the one that was named, or its source isn't one that may be asked. */
export class BundlePinRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BundlePinRefusal';
  }
}

export interface BundleDownloadOptions {
  readonly fetchImpl?: typeof fetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly allowLocalhostUrl?: boolean | undefined;
  readonly stop?: AbortSignal | undefined;
}

/** Where a repository would be got from over SSH. */
export const isAddressForSsh = (location: string): boolean => /^(?:git\+ssh|ssh\+git|ssh):\/\/|^[^\s/:@]+@[^\s/:]+:/i.test(location.trim());

const ONLY_OVER_HTTPS = 'GoodVibes gets plugins only over HTTPS, and signs in nowhere for them.';

const tooLarge = (): Error => new Error(`It is larger than ${MAX_PLUGIN_BYTES / 1024 / 1024} MB, the most a plugin may have.`);

async function resolveBundleRemoteDestination(
  rawUrl: string,
  allowLocalhostUrl: boolean,
  allowQuery: boolean,
  options: {
    readonly useRealTransport: boolean;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
  },
): Promise<ResolvedDestination> {
  const trimmed = rawUrl.trim();
  if (!URL.canParse(trimmed)) throw new BundlePinRefusal(`${ONLY_OVER_HTTPS} Enter an address that begins with https://.`);
  const parsed = new URL(trimmed);
  if (parsed.username || parsed.password) {
    throw new BundlePinRefusal(`${ONLY_OVER_HTTPS} Enter the address without the user name and the password in it.`);
  }
  if (!allowQuery && (parsed.search || parsed.hash)) {
    throw new BundlePinRefusal('The address has a ? or # in it. Leave it out with everything behind it.');
  }
  const host = parsed.hostname.toLowerCase();
  if (allowLocalhostUrl && LOOPBACK_BUNDLE_HOSTS.has(host)) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new BundlePinRefusal(`Unsupported loopback bundle URL scheme: ${parsed.protocol}`);
    }
    return resolveSafeServiceDestination(trimmed, 'the address of the plugin', {
      allowQuery,
      preserveTrailingSlash: true,
      ...(options.dnsLookupFn ? { dnsLookupFn: options.dnsLookupFn } : {}),
    });
  }
  if (!options.useRealTransport && !options.dnsLookupFn) {
    return { url: assertSafePublicHttpsUrl(trimmed), addresses: [] };
  }
  // Public hosts MUST use HTTPS and pass full SSRF + DNS resolution validation (blocking RFC1918, loopback, metadata)
  return resolveSafePublicDestination(trimmed, options.dnsLookupFn, { requireHttps: true });
}

/** Fetch the bytes and verify the exact 64-hex SHA-256 pin BEFORE returning them. No bypass flag exists. */
export async function fetchAndVerifyBundle(
  source: PinnedBundleSource,
  options: BundleDownloadOptions = {},
): Promise<{ readonly bytes: Uint8Array; readonly sha256: string }> {
  const expected = source.sha256.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(expected)) {
    throw new BundlePinRefusal('A 64-character lowercase hexadecimal --sha256 pin is required for all bundle installs.');
  }
  const bytes = source.kind === 'file'
    ? readBundleFile(source.location)
    : source.kind === 'url'
      ? await downloadBundle(source.location, options)
      : await archiveOfRepository(source, options);
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expected) {
    throw new BundlePinRefusal(`This is not the plugin that was asked for: its SHA-256 is ${actual}, not ${expected}.`);
  }
  return { bytes, sha256: actual };
}

function readBundleFile(path: string): Uint8Array {
  const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new BundlePinRefusal(`"${path}" is not a file.`);
    if (st.size > MAX_BUNDLE_BYTES) throw tooLarge();
    const bytes = readFileSync(fd);
    if (bytes.byteLength > MAX_BUNDLE_BYTES) throw tooLarge();
    return bytes;
  } finally {
    closeSync(fd);
  }
}

async function downloadBundle(address: string, { fetchImpl: fetcher = fetch, dnsLookupFn, allowLocalhostUrl = false, stop }: BundleDownloadOptions): Promise<Uint8Array> {
  const useRealTransport = fetcher === fetch;
  let currentUrl = address;
  // Only allow loopback destinations if the initial URL itself was loopback (never public -> loopback redirect)
  let allowLoopback = allowLocalhostUrl;
  for (let hop = 0; hop <= MAX_BUNDLE_REDIRECTS; hop += 1) {
    const from = new URL(currentUrl);
    const resp = await requestUntilSilent(from.hostname, async (signal) => {
      const { url, addresses } = await resolveBundleRemoteDestination(currentUrl, allowLoopback, true, { useRealTransport, dnsLookupFn });
      return useRealTransport
        ? pinnedHttpRequestAnyAddress(url, addresses, { method: 'GET', signal })
        : fetcher(url.toString(), { method: 'GET', redirect: 'manual', signal });
    }, stop);
    if (!LOOPBACK_BUNDLE_HOSTS.has(from.hostname.toLowerCase())) allowLoopback = false;
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel().catch(() => {});
      const location = resp.headers.get('location');
      if (!location) throw new Error(`${leadsOn(resp, from)}, without saying to which.`);
      currentUrl = new URL(location, from).toString();
      continue;
    }
    if (!resp.ok) throw await whyNotGiven(resp, from.hostname, 'plugin');
    if (Number(resp.headers.get('content-length')) > MAX_BUNDLE_BYTES) {
      await resp.body?.cancel().catch(() => {});
      throw tooLarge();
    }
    return await readBoundedBytesStrict(resp, MAX_BUNDLE_BYTES).catch((err: unknown) => {
      throw err instanceof TooLargeError ? tooLarge() : err;
    });
  }
  throw new Error(`The address of the plugin led on to another one more than ${MAX_BUNDLE_REDIRECTS} times.`);
}

/**
 * Git ends by itself when nothing comes for a while, but not while it gets no connection at all, and what it says of an
 * address with nothing behind it is hard to read. So the repository is asked once before.
 */
async function assertRepositoryAnswers({ url, addresses }: ResolvedDestination, host: string, stop: AbortSignal | undefined): Promise<void> {
  const refs = new URL(url);
  refs.pathname = `${refs.pathname.replace(/\/+$/, '')}/info/refs`;
  refs.search = '?service=git-upload-pack';
  const resp = await requestUntilSilent(host, (signal) => pinnedHttpRequestAnyAddress(refs, addresses.length > 0 ? addresses : [host], {
    method: 'GET',
    // Some hosts only let programs with this name near their repositories.
    headers: { 'user-agent': 'git/2 (GoodVibes)', 'git-protocol': 'version=2' },
    signal,
  }), stop);
  if (resp.status >= 300 && resp.status < 400) {
    await resp.body?.cancel().catch(() => {});
    throw new BundlePinRefusal(`${leadsOn(resp, refs).replace(/\/info\/refs$/, '')}. If you trust that one, enter it instead.`);
  }
  if (!resp.ok) throw await whyNotGiven(resp, host, 'repository');
  await resp.body?.cancel().catch(() => {});
}

function whyGitFailed(stderr: string, host: string, ref: string): Error {
  if (/too slow|curl 28/i.test(stderr)) return new Error(`${host} did not answer for a minute`);
  if (/couldn't find remote ref|not our ref/i.test(stderr)) return new Error(`The repository has no branch, tag or commit "${ref}".`);
  const reason = stderr.trim().split('\n').filter((line) => /^(?:fatal|error): /.test(line)).at(-1) ?? stderr.trim();
  return new Error(`Git could not load the repository: ${reason.replace(/^(?:fatal|error): /, '')}`);
}

/** What `git archive` makes of one state of a repository. */
async function archiveOfRepository(source: PinnedBundleSource, { dnsLookupFn, allowLocalhostUrl = false, stop }: BundleDownloadOptions): Promise<Uint8Array> {
  if (isAddressForSsh(source.location)) {
    const place = readServerAddress(source.location.trim());
    const instead = place && ` If anybody can read this repository, enter https://${place.host.replace(/:\d+$/, '')}/${place.path.replace(/^\/+/, '')} instead.`;
    throw new BundlePinRefusal(`${ONLY_OVER_HTTPS}${instead ?? ''}`);
  }
  const ref = source.ref?.trim() ?? '';
  if (
    !ref
    || ref.startsWith('-')
    || ref.startsWith('+')
    || /[\s\0:\\]/.test(ref)
    || ref.includes('..')
    || ref.includes('@{')
  ) {
    throw new BundlePinRefusal('Git bundle source requires a safe non-empty --ref (commit/tag/branch).');
  }
  const destination = await resolveBundleRemoteDestination(source.location, allowLocalhostUrl, false, { useRealTransport: true, dnsLookupFn });
  const { url, addresses } = destination;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const settings = [
    'http.followRedirects=false',
    'credential.helper=',
    'http.proxy=',
    'http.extraHeader=',
    'http.lowSpeedLimit=1',
    `http.lowSpeedTime=${SILENCE_MS / 1000}`,
    'core.sshCommand=false',
    'core.symlinks=false',
    'core.hooksPath=/dev/null',
    'core.fsmonitor=false',
    'protocol.file.allow=never',
    'submodule.recurse=false',
    'http.curloptResolve=',
  ];
  if (isIP(host) === 0) {
    if (addresses.length === 0) {
      throw new BundlePinRefusal(`Unable to resolve pinned IP address for git bundle host "${host}".`);
    }
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    settings.push(`http.curloptResolve=+${host}:${port}:${addresses.map((ip) => (ip.includes(':') && !ip.startsWith('[') ? `[${ip}]` : ip)).join(',')}`);
  }
  await assertRepositoryAnswers(destination, host, stop);

  const folder = mkdtempSync(join(tmpdir(), 'gv-git-bundle-'));
  /** What it writes, up to the size of a plugin. */
  const git = async (...args: string[]): Promise<{ readonly isDone: boolean; readonly output: Uint8Array; readonly stderr: string }> => {
    const pieces: Uint8Array[] = [];
    let bytes = 0;
    const full = new AbortController();
    const { exitCode, stderr } = await runContained(['git', ...settings.flatMap((setting) => ['-c', setting]), ...args], {
      cwd: folder,
      env: {
        GIT_ALLOW_PROTOCOL: url.protocol === 'http:' ? 'http:https' : 'https',
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        LC_ALL: 'C',
      },
      allowDangerousEnvKeys: ['GIT_CONFIG_GLOBAL'],
      signal: stop ? AbortSignal.any([stop, full.signal]) : full.signal,
      onOutput: (piece) => {
        bytes += piece.byteLength;
        if (bytes > MAX_BUNDLE_BYTES) full.abort();
        else pieces.push(piece);
      },
    });
    stop?.throwIfAborted();
    if (bytes > MAX_BUNDLE_BYTES) throw tooLarge();
    return { isDone: exitCode === 0, output: Buffer.concat(pieces), stderr };
  };
  try {
    // Most hosts, GitHub and GitLab among them, don't make the archive themselves. Then one state of the repository is
    // fetched into an empty one, without its files being written anywhere, and the archive is made here.
    const made = await git('archive', '--format=tar', `--remote=${url}`, '--', ref);
    if (made.isDone) return made.output;
    const repository = join(folder, 'repo.git');
    const begun = await git('init', '--bare', '--quiet', repository);
    if (!begun.isDone) throw whyGitFailed(begun.stderr, host, ref);
    const fetched = await git('-C', repository, 'fetch', '--depth=1', '--no-tags', '--no-recurse-submodules', '--', url.toString(), ref);
    if (!fetched.isDone) throw whyGitFailed(fetched.stderr, host, ref);
    const archive = await git('-C', repository, 'archive', '--format=tar', 'FETCH_HEAD');
    if (!archive.isDone) throw whyGitFailed(archive.stderr, host, ref);
    return archive.output;
  } finally {
    removeTreeSync(folder);
  }
}
