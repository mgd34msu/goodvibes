/** Gets a bundle from a file, the web or a Git repository, and gives it out only when its SHA-256 is right. */
import { closeSync, constants as fsConstants, fstatSync, mkdirSync, openSync, readSync } from 'node:fs';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertSafePublicHttpsUrl,
  doInSteps,
  isDiskFull,
  piecesOfBody,
  pinnedHttpRequestAnyAddress,
  readServerAddress,
  removeTree,
  requestUntilSilent,
  resolveSafePublicDestination,
  resolveSafeServiceDestination,
  runContained,
  SILENCE_MS,
  type DnsLookupFn,
  type ResolvedDestination,
  type Steps,
} from '@goodvibes/sandbox';
import { ArrivingBundle, PIECE_BYTES, whyNotAllWritten, type BundleBytes } from './bundle-archive.ts';
import { beingWritten, deletionsEnded, swapNames } from './bundle-swap.ts';
import { leadsOn, whyNotGiven } from './catalog-source.ts';
import type { PinnedBundleSource } from './signed-catalog.ts';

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
  /** The folder with the installed ones. The new one comes to the same disk, or to the temporary files when this isn't named. */
  readonly ecosystemDir?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly allowLocalhostUrl?: boolean | undefined;
  readonly stop?: AbortSignal | undefined;
}

/** Where a repository would be got from over SSH. */
export const isAddressForSsh = (location: string): boolean => /^(?:git\+ssh|ssh\+git|ssh):\/\/|^[^\s/:@]+@[^\s/:]+:/i.test(location.trim());

const ONLY_OVER_HTTPS = 'GoodVibes gets plugins only over HTTPS, and signs in nowhere for them.';

/** The right one. It is there until it is closed. */
export interface VerifiedBundle extends BundleBytes {
  readonly sha256: string;
  close(): void;
}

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
): Promise<VerifiedBundle> {
  const expected = source.sha256.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(expected)) {
    throw new BundlePinRefusal('A 64-character lowercase hexadecimal --sha256 pin is required for all bundle installs.');
  }
  const folder = options.ecosystemDir === undefined ? tmpdir() : join(options.ecosystemDir, 'bundles');
  // The room of a plugin that was just uninstalled counts as free.
  await deletionsEnded();
  const bundle = new ArrivingBundle(folder);
  try {
    if (source.kind === 'file') await doInSteps(copyOfFile(source.location, bundle));
    else if (source.kind === 'url') await downloadBundle(source.location, bundle, options);
    else await archiveOfRepository(source, folder, bundle, options).catch((err: unknown) => { throw whyNotAllWritten(err, folder); });
    const sha256 = bundle.digest();
    if (sha256 !== expected) {
      throw new BundlePinRefusal(`This is not the plugin that was asked for: its SHA-256 is ${sha256}, not ${expected}.`);
    }
    return Object.assign(bundle, { sha256 });
  } catch (err) {
    bundle.close();
    throw err;
  }
}

function* copyOfFile(path: string, bundle: ArrivingBundle): Steps<void> {
  const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new BundlePinRefusal(`"${path}" is not a file.`);
    bundle.expect(st.size);
    const piece = Buffer.allocUnsafe(PIECE_BYTES);
    for (let read = readSync(fd, piece); read > 0; read = readSync(fd, piece)) {
      yield* bundle.add(piece.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
}

async function downloadBundle(
  address: string,
  bundle: ArrivingBundle,
  { fetchImpl: fetcher = fetch, dnsLookupFn, allowLocalhostUrl = false, stop }: BundleDownloadOptions,
): Promise<void> {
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
    try {
      bundle.expect(Number(resp.headers.get('content-length')) || 0);
      if (resp.body) for await (const piece of piecesOfBody(resp.body)) await doInSteps(bundle.add(piece));
    } catch (err) {
      await resp.body?.cancel().catch(() => {});
      throw err;
    }
    return;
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

/** What `git archive` makes of one state of a repository. `bundles` is where the repository lies meanwhile. */
async function archiveOfRepository(
  source: PinnedBundleSource,
  bundles: string,
  bundle: ArrivingBundle,
  { dnsLookupFn, allowLocalhostUrl = false, stop }: BundleDownloadOptions,
): Promise<void> {
  if (isAddressForSsh(source.location)) {
    const place = readServerAddress(source.location.trim());
    const instead = place && ` If anybody can read this repository, enter https://${place.host.replace(/:\d+$/, '')}/${place.path.replace(/^\/+/, '')} instead.`;
    throw new BundlePinRefusal(`${ONLY_OVER_HTTPS}${instead ?? ''}`);
  }
  // Without one it is the branch the repository shows first.
  const ref = source.ref?.trim() || 'HEAD';
  if (
    ref.startsWith('-')
    || ref.startsWith('+')
    || /[\s\0:\\]/.test(ref)
    || ref.includes('..')
    || ref.includes('@{')
  ) {
    throw new BundlePinRefusal(`"${ref}" can't be the name of a branch, a tag or a commit.`);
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

  // What this name has is deleted when GoodVibes is ended meanwhile.
  const { stage } = swapNames('repository');
  const folder = join(bundles, stage);
  beingWritten.add(stage);
  mkdirSync(folder, { mode: 0o700 });
  const git = async (...args: string[]): Promise<{ readonly isDone: boolean; readonly stderr: string }> => {
    const { exitCode, stderr } = await runContained(['git', ...settings.flatMap((setting) => ['-c', setting]), ...args], {
      cwd: folder,
      isWorkFolder: true,
      env: {
        GIT_ALLOW_PROTOCOL: url.protocol === 'http:' ? 'http:https' : 'https',
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        LC_ALL: 'C',
      },
      allowDangerousEnvKeys: ['GIT_CONFIG_GLOBAL'],
      signal: stop,
    });
    stop?.throwIfAborted();
    if (exitCode !== 0 && isDiskFull(stderr)) throw new Error(stderr);
    return { isDone: exitCode === 0, stderr };
  };
  const archive = join(folder, 'plugin.tar');
  try {
    // Most hosts, GitHub and GitLab among them, don't make the archive themselves. Then one state of the repository is
    // fetched into an empty one, without its files being written anywhere, and the archive is made here.
    const made = await git('archive', '--format=tar', `--output=${archive}`, `--remote=${url}`, '--', ref);
    if (made.isDone) {
      await doInSteps(bundle.take(archive));
      return;
    }
    const repository = join(folder, 'repo.git');
    const begun = await git('init', '--bare', '--quiet', repository);
    if (!begun.isDone) throw whyGitFailed(begun.stderr, host, ref);
    const fetched = await git('-C', repository, 'fetch', '--depth=1', '--no-tags', '--no-recurse-submodules', '--', url.toString(), ref);
    if (!fetched.isDone) throw whyGitFailed(fetched.stderr, host, ref);
    const packed = await git('-C', repository, 'archive', '--format=tar', `--output=${archive}`, 'FETCH_HEAD');
    if (!packed.isDone) throw whyGitFailed(packed.stderr, host, ref);
    await doInSteps(bundle.take(archive));
  } finally {
    await removeTree(folder).finally(() => beingWritten.delete(stage));
  }
}
