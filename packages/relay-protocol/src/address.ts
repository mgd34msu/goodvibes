/*
 * What is known of a relay before anything goes over it. The apps load this at the start, and the rest of this package only
 * for a connection over a relay.
 */

export const RELAY_PAIRING_PREFIX = 'gvrelay1.';
/** What a relay passes on in each direction of one connection. It closes the connection when more comes. */
export const RELAY_PIPE_BYTES_PER_SECOND = 16 * 1024 * 1024;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** True iff `hostname` is an explicit loopback host (`127.0.0.1`, `localhost`, `::1`). */
export function isLoopbackRelayHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.trim().toLowerCase());
}

/**
 * Runtime-neutral relay URL syntax check (protocol `wss:`/`ws:`, no embedded credentials).
 * Server-side callers MUST layer `@goodvibes/sandbox` SSRF host validation on top.
 */
export function validateRelayUrlSyntax(
  rawUrl: string,
  options?: { readonly allowInsecureWs?: boolean | undefined },
): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new Error('Enter the address of the relay.');
  if (!URL.canParse(trimmed)) throw new Error(RELAY_ADDRESS_BEGINS);
  const parsed = new URL(trimmed);
  if (parsed.username || parsed.password) {
    throw new Error('The address of the relay has a name or password in it. Leave them out.');
  }
  if (parsed.protocol === 'wss:') return parsed;
  if (parsed.protocol === 'ws:' && options?.allowInsecureWs) return parsed;
  throw new Error(RELAY_ADDRESS_BEGINS);
}

const RELAY_ADDRESS_BEGINS = 'The address of a relay begins with wss://.';
