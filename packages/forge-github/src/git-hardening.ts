import { isIP } from 'node:net';
import { GitHardeningError as ForgeGitHardeningError } from '@goodvibes/vcs-git';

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

/**
 * Flags that keep Git to these addresses, each `<host>:<port>:<ip>[,<ip>...]` as it was found and checked before. They come
 * after `http.curloptResolve=` has cleared what the user's own settings say. The repository can't set it.
 */
export const pinnedAddresses = (entries: Iterable<string>): string[] =>
  [...entries].flatMap((entry) => ['-c', `http.curloptResolve=${assertValidPinnedCurloptResolveEntry(entry)}`]);
