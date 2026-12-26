import { isIP } from 'node:net';
import {
  buildHardenedGitArgs as buildGitArgs,
  GitHardeningError as ForgeGitHardeningError,
  type BuildHardenedGitArgsOptions as BuildGitArgsOptions,
} from '@goodvibes/vcs-git';

export { buildHardenedGitEnv, discoverRepoLayout } from '@goodvibes/vcs-git';
export { ForgeGitHardeningError };

const SAFE_PINNED_HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

function assertValidPinnedCurloptResolveEntry(entry: string): string {
  if (!entry || /[\s=\x00-\x1f\x7f*]/.test(entry) || entry.startsWith('-') || entry.startsWith('+')) {
    throw new ForgeGitHardeningError(`Refusing malformed pinned http.curloptResolve entry: "${entry}"`);
  }
  const firstColon = entry.indexOf(':');
  const secondColon = firstColon > 0 ? entry.indexOf(':', firstColon + 1) : -1;
  if (firstColon <= 0 || secondColon <= firstColon + 1 || secondColon >= entry.length - 1) {
    throw new ForgeGitHardeningError(`Refusing malformed pinned http.curloptResolve entry: "${entry}"`);
  }
  const host = entry.slice(0, firstColon);
  const portStr = entry.slice(firstColon + 1, secondColon);
  const addrsRaw = entry.slice(secondColon + 1);
  if (!SAFE_PINNED_HOSTNAME_RE.test(host) || host.length > 253) {
    throw new ForgeGitHardeningError(`Refusing invalid hostname in pinned http.curloptResolve entry: "${host}"`);
  }
  if (!/^[1-9]\d{0,4}$/.test(portStr)) {
    throw new ForgeGitHardeningError(`Refusing invalid port in pinned http.curloptResolve entry: "${portStr}"`);
  }
  const portNum = Number.parseInt(portStr, 10);
  if (portNum < 1 || portNum > 65535) {
    throw new ForgeGitHardeningError(`Refusing out-of-range port in pinned http.curloptResolve entry: "${portStr}"`);
  }
  for (const tok of addrsRaw.split(',')) {
    if (!tok) {
      throw new ForgeGitHardeningError(`Refusing empty IP address in pinned http.curloptResolve entry: "${entry}"`);
    }
    if (tok.startsWith('[') && tok.endsWith(']')) {
      if (isIP(tok.slice(1, -1)) !== 6) {
        throw new ForgeGitHardeningError(`Refusing invalid IPv6 address in pinned http.curloptResolve entry: "${tok}"`);
      }
    } else if (isIP(tok) !== 4) {
      throw new ForgeGitHardeningError(`Refusing invalid IPv4 address in pinned http.curloptResolve entry: "${tok}"`);
    }
  }
  return entry;
}

export interface BuildHardenedGitArgsOptions extends BuildGitArgsOptions {
  /**
   * Verified `<host>:<port>:<ip>[,<ip>...]` entries computed from `resolveSafePublicDestination` /
   * `resolveSafeServiceDestination` to pin libcurl DNS resolution (`CURLOPT_RESOLVE`) and close
   * DNS-rebinding TOCTOU between JS validation and `git-remote-https`.
   */
  readonly pinnedCurloptResolves?: readonly string[] | undefined;
}

/** The flags every Git run of GoodVibes gets, and those that a run which reaches a forge needs besides. */
export function buildHardenedGitArgs(
  repoRoot: string | undefined,
  args: readonly string[],
  options?: BuildHardenedGitArgsOptions,
): string[] {
  // These come after `http.curloptResolve=` has cleared what the user's own settings say. The repository can't set it.
  const pins = (options?.pinnedCurloptResolves ?? []).flatMap((entry) => ['-c', `http.curloptResolve=${assertValidPinnedCurloptResolveEntry(entry)}`]);
  return buildGitArgs(repoRoot, [...pins, ...args], options);
}
