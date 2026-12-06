/**
 * bundle-pin.ts
 *
 * SHA-256-pinned bundle distribution. A bundle is fetched from a source
 * (file / URL / git) and its bytes are verified against an EXPECTED SHA-256 pin
 * BEFORE the bundle is ever activated. The refusal is hard and structural:
 *
 *   - a source with no pin           → refused (cannot be represented as trusted)
 *   - a source whose bytes mismatch  → refused (no "install anyway" path)
 *
 * This is the postinstall-checksum lesson made load-bearing: verification is not
 * an advisory step a caller can skip; `fetchAndVerifyBundle` throws before it
 * returns bytes unless the pin matches. All three source kinds resolve to the
 * SAME byte space, so one pin convention (hex SHA-256 of the fetched bytes)
 * governs every source, no split hash spaces.
 */

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import { isLoopbackHost } from '@goodvibes/engine/transport-http/paths';
import {
  checkDestination,
  classifyResolvedAddress,
  isCloudMetadataAddress,
  pinnedFetch,
  type HostResolver,
} from '../network/destination.js';
import { cancelResponseBody, DEFAULT_MAX_RESPONSE_BYTES, readBoundedResponseBytes } from '../../utils/bounded-response.js';
import { inheritedEnvWithoutCredentials } from '../../tools/exec/credential-env.js';

/** A pinned bundle source. `sha256` is REQUIRED, an unpinned source is invalid. */
export interface PinnedBundleSource {
  readonly kind: 'file' | 'url' | 'git';
  /** File path, URL, or git remote (for `git`, combined with `ref`). */
  readonly location: string;
  /** Expected hex SHA-256 of the fetched bytes. Lowercase, 64 hex chars. */
  readonly sha256: string;
  /** Git ref (tag/commit/branch) to archive. Required for `kind: 'git'`. */
  readonly ref?: string | undefined;
}

/** Injectable IO so the fetch path is testable without the network or git. */
export interface BundleFetchDeps {
  /** Defaults to DNS-checked, address-pinned egress (`checkDestination` + `pinnedFetch`). */
  readonly fetchImpl?: typeof fetch | undefined;
  /** Optional host resolver used with `checkDestination` (defaults to system DNS). */
  readonly resolveHost?: HostResolver | undefined;
  /**
   * Produce deterministic archive bytes for a git source. Defaults to
   * `git archive --format=tar --remote=<location> <ref>`, run without blocking
   * and stopped at the fetch deadline. Injected in tests.
   */
  readonly gitArchive?: ((location: string, ref: string) => Uint8Array | Promise<Uint8Array>) | undefined;
  /** Largest bundle read from a file or URL source, in bytes. Defaults to {@link MAX_BUNDLE_BYTES}. */
  readonly maxBytes?: number | undefined;
  /** Time allowed for a whole URL fetch, in milliseconds. Defaults to {@link BUNDLE_FETCH_TIMEOUT_MS}. */
  readonly timeoutMs?: number | undefined;
}

/** Largest bundle a file or URL source may supply; bytes are counted before they are hashed. */
export const MAX_BUNDLE_BYTES = 64 * 1024 * 1024;

/** Time allowed for a URL source's whole fetch, and for a git source's archive. */
export const BUNDLE_FETCH_TIMEOUT_MS = 60_000;

const MAX_REDIRECTS = 5;

/** Result of comparing fetched bytes to an expected pin. */
export type PinVerification =
  | { readonly ok: true; readonly sha256: string }
  | { readonly ok: false; readonly reason: string; readonly expected: string; readonly actual?: string | undefined };

const HEX64 = /^[0-9a-f]{64}$/;

/** Hex SHA-256 of a byte buffer. */
export function computeSha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Verify fetched bytes against an expected pin. A missing/malformed pin is a
 * failure in its own right, the absence of a pin is never "acceptable".
 */
export function verifyBundleBytes(bytes: Uint8Array, expectedSha256: string): PinVerification {
  const expected = (expectedSha256 ?? '').toLowerCase();
  if (!HEX64.test(expected)) {
    return { ok: false, reason: 'missing or malformed SHA-256 pin (need 64 lowercase hex chars)', expected };
  }
  const actual = computeSha256(bytes);
  if (actual !== expected) {
    return { ok: false, reason: 'SHA-256 pin mismatch', expected, actual };
  }
  return { ok: true, sha256: actual };
}

/** Raised when a bundle is refused because its pin is missing or mismatched. */
export class BundlePinRefusal extends Error {
  constructor(
    readonly source: PinnedBundleSource,
    readonly verification: Extract<PinVerification, { ok: false }>,
  ) {
    super(
      `Refused to activate bundle from ${source.kind} source '${source.location}': ${verification.reason}` +
        (verification.actual ? ` (expected ${verification.expected}, got ${verification.actual})` : ''),
    );
    this.name = 'BundlePinRefusal';
  }
}

/** A host a URL source may not name: this machine, a private network or any refused address range. */
function isRefusedBundleHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
  if (!host) return true;
  if (isLoopbackHost(host) || host.endsWith('.internal')) return true;
  if (isIP(host) !== 0) {
    return classifyResolvedAddress(host) !== null || isCloudMetadataAddress(host);
  }
  return false;
}

/**
 * Refuse a source whose location or ref would be read by the fetching program as
 * something other than a plain address. The pin is checked only after the fetch,
 * so the fetch itself must not be steerable by remote-supplied index content:
 * a git location or ref that starts with `-` would be taken as an option, a
 * `transport::address` remote runs a helper program, and a URL source must be
 * https without embedded credentials to a host that is not this machine or an internal network.
 */
export function assertSafeBundleSource(source: PinnedBundleSource): void {
  const location = source.location;
  if (source.kind === 'git') {
    if (location.startsWith('-')) throw new Error(`git source '${location}' is refused: a remote may not start with '-'`);
    if (/^[A-Za-z0-9+.-]*::/.test(location)) throw new Error(`git source '${location}' is refused: transport helper remotes (name::address) are not allowed`);
    const ref = source.ref ?? '';
    if (ref.startsWith('-')) throw new Error(`git source '${location}' is refused: ref '${ref}' may not start with '-'`);
    if (/[\u0000-\u001f\u007f\s]/.test(location) || /[\u0000-\u001f\u007f\s]/.test(ref)) {
      throw new Error(`git source '${location}' is refused: the remote and ref may not contain whitespace or control characters`);
    }
    let url: URL;
    try { url = new URL(location); } catch { throw new Error(`git source '${location}' is refused: only https URLs are allowed`); }
    if (url.protocol !== 'https:') throw new Error(`git source '${location}' is refused: only https URLs are allowed`);
    if (url.username || url.password) throw new Error(`git source '${location}' is refused: embedded credentials are not allowed`);
    if (isRefusedBundleHost(url.hostname)) throw new Error(`git source '${location}' is refused: it names this machine or an internal network address`);
  }
  if (source.kind === 'url') {
    let url: URL;
    try { url = new URL(location); } catch { throw new Error(`URL source '${location}' is not a valid URL`); }
    if (url.protocol !== 'https:') throw new Error(`URL source '${location}' is refused: only https URLs are allowed`);
    if (url.username || url.password) throw new Error(`URL source '${location}' is refused: embedded credentials are not allowed`);
    if (isRefusedBundleHost(url.hostname)) throw new Error(`URL source '${location}' is refused: it names this machine or an internal network address`);
  }
}

async function fetchUrlBytes(source: PinnedBundleSource, deps: BundleFetchDeps): Promise<Uint8Array> {
  const maxBytes = deps.maxBytes ?? MAX_BUNDLE_BYTES;
  const signal = AbortSignal.timeout(deps.timeoutMs ?? BUNDLE_FETCH_TIMEOUT_MS);
  let target = source.location;
  // Redirects are followed by hand so every hop passes destination & DNS checks.
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    assertSafeBundleSource({ ...source, location: target });
    let res: Response;
    if (deps.fetchImpl) {
      if (deps.resolveHost) {
        await checkDestination(target, 'artifact-fetch', { signal, resolver: deps.resolveHost });
      }
      res = await deps.fetchImpl(target, { signal, redirect: 'manual' });
    } else {
      const checked = await checkDestination(target, 'artifact-fetch', {
        signal,
        ...(deps.resolveHost ? { resolver: deps.resolveHost } : {}),
      });
      res = await pinnedFetch(checked.url.toString(), { signal, redirect: 'manual' }, checked.addresses);
    }
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get('location');
      await cancelResponseBody(res);
      if (!next) throw new Error(`URL source '${source.location}' returned HTTP ${res.status} with no Location`);
      if (hop === MAX_REDIRECTS) break;
      target = new URL(next, target).toString();
      assertSafeBundleSource({ ...source, location: target });
      continue;
    }
    if (!res.ok) {
      await cancelResponseBody(res);
      throw new Error(`URL source '${source.location}' returned HTTP ${res.status}`);
    }
    return readBoundedResponseBytes(res, maxBytes, `URL source '${source.location}'`);
  }
  throw new Error(`URL source '${source.location}' redirected more than ${MAX_REDIRECTS} times`);
}

/**
 * Fetch UTF-8 text from a public HTTPS URL using the same destination & DNS
 * pinning, manual hop-rechecked redirects, timeout, bounded reading, and body
 * cancellation as bundle archive fetches.
 */
export async function fetchPinnedPublicText(
  url: string,
  deps: Pick<BundleFetchDeps, 'fetchImpl' | 'resolveHost' | 'maxBytes' | 'timeoutMs'> = {},
): Promise<string> {
  const bytes = await fetchUrlBytes(
    { kind: 'url', location: url, sha256: '' },
    { ...deps, maxBytes: deps.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES },
  );
  return new TextDecoder().decode(bytes);
}

/** `git archive` of one ref from a public https remote, DNS-checked, bounded by the byte cap and the fetch deadline. */
async function gitArchive(location: string, ref: string, deps: BundleFetchDeps): Promise<Uint8Array> {
  const maxBytes = deps.maxBytes ?? MAX_BUNDLE_BYTES;
  const timeoutMs = deps.timeoutMs ?? BUNDLE_FETCH_TIMEOUT_MS;
  const signal = AbortSignal.timeout(timeoutMs);
  await checkDestination(location, 'artifact-fetch', {
    signal,
    ...(deps.resolveHost ? { resolver: deps.resolveHost } : {}),
  });
  return new Promise((resolve, reject) => {
    execFile('git', ['archive', '--format=tar', `--remote=${location}`, ref], {
      encoding: 'buffer', maxBuffer: maxBytes, timeout: timeoutMs, killSignal: 'SIGKILL',
      // Only public HTTPS transport; no file://, ssh://, git://, or helper programs, and no inherited credentials.
      env: { ...inheritedEnvWithoutCredentials(process.env), GIT_ALLOW_PROTOCOL: 'https', GIT_TERMINAL_PROMPT: '0' },
    }, (error, stdout, stderr) => {
      if (!error) { resolve(new Uint8Array(stdout)); return; }
      const reason = (error as { killed?: boolean }).killed
        ? `it did not finish within ${timeoutMs} ms or passed the ${maxBytes}-byte limit`
        : (Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr)).trim() || error.message;
      reject(new Error(`git source '${location}' at '${ref}' could not be archived: ${reason}`));
    });
  });
}

async function resolveBytes(source: PinnedBundleSource, deps: BundleFetchDeps): Promise<Uint8Array> {
  assertSafeBundleSource(source);
  switch (source.kind) {
    case 'file': {
      const maxBytes = deps.maxBytes ?? MAX_BUNDLE_BYTES;
      const stat = statSync(source.location);
      if (!stat.isFile()) throw new Error(`file source '${source.location}' is not a regular file`);
      if (stat.size > maxBytes) throw new Error(`file source '${source.location}' is larger than the ${maxBytes}-byte limit`);
      return new Uint8Array(readFileSync(source.location));
    }
    case 'git': {
      const ref = source.ref;
      if (!ref) throw new Error(`git source '${source.location}' requires a 'ref' (tag/commit) to pin against`);
      if (deps.gitArchive) {
        if (deps.resolveHost) {
          const signal = AbortSignal.timeout(deps.timeoutMs ?? BUNDLE_FETCH_TIMEOUT_MS);
          await checkDestination(source.location, 'artifact-fetch', { signal, resolver: deps.resolveHost });
        }
        return deps.gitArchive(source.location, ref);
      }
      return gitArchive(source.location, ref, deps);
    }
    case 'url':
      return fetchUrlBytes(source, deps);
  }
}

/**
 * Fetch a pinned bundle and verify its pin BEFORE returning. Throws
 * `BundlePinRefusal` on any missing/mismatched pin, there is no path that
 * yields bytes for an unverified source.
 */
export async function fetchAndVerifyBundle(
  source: PinnedBundleSource,
  deps: BundleFetchDeps = {},
): Promise<{ readonly bytes: Uint8Array; readonly sha256: string }> {
  const bytes = await resolveBytes(source, deps);
  const verification = verifyBundleBytes(bytes, source.sha256);
  if (!verification.ok) {
    throw new BundlePinRefusal(source, verification);
  }
  return { bytes, sha256: verification.sha256 };
}
