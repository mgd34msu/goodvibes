import { isThisComputer } from '@goodvibes/contracts/programs';

/**
 * Strictly validate an OAuth `authorizationUrl` returned by the daemon before rendering or opening:
 * permits `https:` strictly, or `http:` ONLY for loopback hosts (127.0.0.0/8, `localhost`, `::1`),
 * and rejects embedded credentials or non-HTTP(S) schemes such as `javascript:` or `data:`.
 */
export function validateOAuthAuthorizationUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password || !parsed.hostname) return null;
    if (parsed.protocol === 'https:') {
      return parsed.toString();
    }
    if (parsed.protocol === 'http:' && isThisComputer(parsed.hostname)) {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}
