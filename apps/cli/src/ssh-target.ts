import { isIP } from 'node:net';

export const SAFE_SSH_HOST_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/;
export const SAFE_SSH_USER_RE = /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$/;

export interface ParsedSshTarget {
  readonly user?: string | undefined;
  readonly host: string;
  readonly port?: number | undefined;
  readonly remoteCwd?: string | undefined;
  readonly destination: string;
}

/**
 * Parse and strictly validate `--ssh` target strings (`host`, `user@host`, `user@host:/dir`,
 * `user@host:2222:/dir`, `[user@][::1][:2222][:/dir]`, `ssh://user@host:2222/dir`).
 * Blocks OpenSSH option injection (leading `-` on host/user), embedded credentials/query/hash
 * in `ssh://` URLs, trailing garbage after IPv6 literals, and control characters.
 */
export function parseSshTarget(rawInput: string): ParsedSshTarget {
  const raw = rawInput.trim();
  if (!raw || /[\x00-\x1f\x7f]/.test(raw)) {
    throw new Error('SSH target must be non-empty and contain no control characters.');
  }

  let user: string | undefined;
  let host = '';
  let port: number | undefined;
  let remoteCwd: string | undefined;

  if (raw.toLowerCase().startsWith('ssh://')) {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      throw new Error(`Invalid ssh:// target "${raw}"`);
    }
    if (u.password) {
      throw new Error('Embedded passwords in ssh:// targets are forbidden; use SSH keys or ssh-agent.');
    }
    if (u.search || u.hash) {
      throw new Error('ssh:// targets must not include query strings or URL fragments.');
    }
    if (u.username) user = decodeURIComponent(u.username);
    host = u.hostname.replace(/^\[|\]$/g, '');
    if (u.port) {
      const p = Number.parseInt(u.port, 10);
      if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`Invalid SSH port "${u.port}"`);
      port = p;
    }
    if (u.pathname && u.pathname !== '/') {
      remoteCwd = decodeURIComponent(u.pathname).replace(/^\/~(?=\/|$)/, '~');
    }
  } else {
    let rest = raw;
    // Only split `user@` when `@` precedes any `:` or `[` (never split on `@` inside remote paths like `host:/srv/@org/app` or `[::1]:/a@b`).
    if (!rest.startsWith('[')) {
      const atIdx = rest.indexOf('@');
      const firstColon = rest.indexOf(':');
      const firstBracket = rest.indexOf('[');
      const beforeColon = firstColon === -1 || atIdx < firstColon;
      const beforeBracket = firstBracket === -1 || atIdx < firstBracket;
      if (atIdx >= 0 && beforeColon && beforeBracket) {
        user = rest.slice(0, atIdx);
        rest = rest.slice(atIdx + 1);
      }
    }
    if (rest.startsWith('[')) {
      const close = rest.indexOf(']');
      if (close === -1) throw new Error(`Unclosed IPv6 bracket in SSH target "${raw}"`);
      host = rest.slice(1, close);
      rest = rest.slice(close + 1);
      if (rest.length > 0 && !rest.startsWith(':')) {
        throw new Error(`Unexpected trailing characters "${rest}" after IPv6 address in SSH target "${raw}"`);
      }
      if (rest.startsWith(':')) {
        rest = rest.slice(1);
        const colon = rest.indexOf(':');
        if (colon >= 0) {
          const maybePort = rest.slice(0, colon);
          if (/^\d+$/.test(maybePort)) {
            port = Number.parseInt(maybePort, 10);
            remoteCwd = rest.slice(colon + 1);
          } else {
            remoteCwd = rest;
          }
        } else if (/^\d+$/.test(rest)) {
          port = Number.parseInt(rest, 10);
        } else if (rest.length > 0) {
          remoteCwd = rest;
        }
      }
    } else {
      const firstColon = rest.indexOf(':');
      if (firstColon === -1) {
        host = rest;
      } else {
        host = rest.slice(0, firstColon);
        const after = rest.slice(firstColon + 1);
        const secondColon = after.indexOf(':');
        if (secondColon >= 0 && /^\d+$/.test(after.slice(0, secondColon))) {
          port = Number.parseInt(after.slice(0, secondColon), 10);
          remoteCwd = after.slice(secondColon + 1);
        } else if (/^\d+$/.test(after)) {
          port = Number.parseInt(after, 10);
        } else if (after.length > 0) {
          remoteCwd = after;
        }
      }
    }
  }

  if (user !== undefined) {
    if (!user || user.startsWith('-') || /\s/.test(user) || !SAFE_SSH_USER_RE.test(user)) {
      throw new Error(`Invalid SSH username "${user}"`);
    }
  }
  if (!host || host.startsWith('-') || /\s/.test(host)) {
    throw new Error(`Invalid SSH host "${host}"`);
  }
  const isV6 = isIP(host) === 6;
  if (!isV6 && !SAFE_SSH_HOST_RE.test(host)) {
    throw new Error(`Invalid SSH hostname "${host}"`);
  }
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error(`SSH port must be 1..65535 (got ${port})`);
  }
  if (remoteCwd !== undefined) {
    if (/[\x00-\x1f\x7f]/.test(remoteCwd)) {
      throw new Error('SSH remote working directory must not contain control characters.');
    }
    // The shell there begins in the home folder, and `~` would stay a letter in quotes.
    remoteCwd = remoteCwd.replace(/^~(?:\/+|$)/, '');
    if (remoteCwd.trim().length === 0) {
      remoteCwd = undefined;
    }
  }

  const destination = user ? `${user}@${host}` : host;
  return {
    ...(user !== undefined ? { user } : {}),
    host,
    ...(port !== undefined ? { port } : {}),
    ...(remoteCwd !== undefined ? { remoteCwd } : {}),
    destination,
  };
}
