/**
 * surface-id.ts, naming an inbound surface on the wire without naming it.
 *
 * A "surface" is one inbound consumer identity: a specific Telegram bot, a
 * specific ntfy topic on a specific server, one inbox account. Each of those
 * runs its OWN election, so the datagrams have to say which surface they are
 * about.
 *
 * They say it as a DIGEST, never as the name. An ntfy topic name is not a
 * label, it is a capability: anyone who learns `gv-a8f31c` can read that topic
 * and publish to it, on ntfy.sh, without any other credential. A Telegram bot
 * id is weaker but still identifies the install. Matching works exactly as
 * well on a hash as on the name, the protocol only ever asks "is this the
 * same surface as mine?", never "what is it called", so the name never leaves
 * the process.
 *
 * The digest is deliberately NOT keyed with the group secret. A keyed digest
 * would change every time the group key rotated, which would silently reset
 * every election in the cluster at rotation time: every node would suddenly
 * see a set of surfaces nobody holds and re-elect all of them at once. The
 * digest is a stable matching token. It avoids broadcasting a capability's
 * literal spelling; it is not encryption or anonymity. Predictable topics can
 * still be guessed offline, and signatures authenticate rather than encrypt
 * the LAN traffic.
 *
 * The plaintext key remains local to the configured consumer. The ordinary
 * log/status label below uses only the kind and a short wire-id prefix.
 */
import { createHash } from 'node:crypto';

/** The kinds of inbound surface that can be elected over. */
export type ClusterSurfaceKind =
  | 'telegram'
  | 'ntfy'
  | 'slack'
  | 'discord'
  | 'inbox'
  | 'custom';

/**
 * A surface's LOCAL identity. Never serialized onto the wire, only its digest
 * is. `discriminator` is whatever distinguishes one surface of this kind from
 * another on the same network: a bot id, a server-and-topic pair, an account.
 */
export interface ClusterSurfaceKey {
  readonly kind: ClusterSurfaceKind;
  readonly discriminator: string;
}

// Native factories own immutable keys already held by their consumer. Keep
// only their resulting wire ID, weakly, so election/status reads do not hash
// the same capability repeatedly or extend the lifetime of its plaintext.
const surfaceApply = Reflect.apply, surfaceGet = WeakMap.prototype.get, surfaceSet = WeakMap.prototype.set, freezeSurface = Object.freeze;
const originalSurfaceIds = new WeakMap<ClusterSurfaceKey, { id?: string }>();
function ownedSurfaceKey(kind: ClusterSurfaceKind, discriminator: string): ClusterSurfaceKey {
  const key = freezeSurface({ kind, discriminator });
  if (typeof kind === 'string' && typeof discriminator === 'string') surfaceApply(surfaceSet, originalSurfaceIds, [key, {}]);
  return key;
}

/**
 * Domain separation. Prefixed into the hash so a surface digest can never
 * collide with, or be mistaken for, any other digest this codebase computes.
 */
const SURFACE_ID_DOMAIN = 'goodvibes/cluster/surface/v1';

/** Existing v1 wire selector: 128 bits of a SHA-256, hex. */
const SURFACE_ID_HEX_LENGTH = 32;

const SURFACE_ID_PATTERN = /^[0-9a-f]{32}$/;

/**
 * The exact string that gets hashed.
 *
 * Every node must derive the same digest for the same surface without talking
 * to anyone, so normalization happens HERE and nowhere else: trimmed, and
 * lowercased for the kind only. The discriminator's case is preserved because
 * an ntfy topic is case-sensitive and folding it would merge two real surfaces
 * into one election.
 */
export function canonicalSurfaceKey(key: ClusterSurfaceKey): string {
  return `${String(key.kind).trim().toLowerCase()}:${String(key.discriminator).trim()}`;
}

/** Existing cross-node wire identity for capability-bearing ntfy topics and
 * provider accounts. Peers independently derive this same opaque selector;
 * changing the derivation would split one live consumer election into two.
 * This privacy/compatibility boundary does not justify hashing local revisions. */
export function surfaceIdFor(key: ClusterSurfaceKey): string {
  const original = surfaceApply(surfaceGet, originalSurfaceIds, [key]) as { id?: string } | undefined;
  if (original?.id !== undefined) return original.id;
  const id = createHash('sha256')
    .update(SURFACE_ID_DOMAIN)
    .update('\u0000')
    .update(canonicalSurfaceKey(key))
    .digest('hex')
    .slice(0, SURFACE_ID_HEX_LENGTH);
  if (original) original.id = id;
  return id;
}

/** True when `value` is a well-formed surface digest and nothing else. */
export function isSurfaceId(value: unknown): value is string {
  return typeof value === 'string' && SURFACE_ID_PATTERN.test(value);
}

/**
 * A short, human-readable label for local logs and this host's `/status`.
 *
 * Deliberately NOT the full discriminator: a log line wants enough to tell two
 * topics apart, and log files get pasted into issues. The kind is spelled out
 * and the discriminator is reduced to its first eight digest characters.
 */
export function surfaceLabel(key: ClusterSurfaceKey): string {
  return `${key.kind}:${surfaceIdFor(key).slice(0, 8)}`;
}

/**
 * A Telegram bot's public numeric id, taken from its token.
 *
 * A bot token is `<botId>:<secret>`. Only the id half ever reaches this module,
 * and even that is hashed before it is sent, the secret half is never read,
 * never logged, and never hashed.
 */
export function telegramBotIdFromToken(token: string): string {
  const trimmed = String(token ?? '').trim();
  const separator = trimmed.indexOf(':');
  return separator === -1 ? trimmed : trimmed.slice(0, separator);
}

/** The surface for one Telegram bot. */
export function telegramSurface(botIdOrToken: string): ClusterSurfaceKey {
  return ownedSurfaceKey('telegram', telegramBotIdFromToken(botIdOrToken));
}

/**
 * The surface for ONE ntfy topic on one server.
 *
 * Server and topic together, because the same topic name on two different ntfy
 * servers is two unrelated surfaces, and because a node configured against a
 * self-hosted server must not stand down for a node reading ntfy.sh.
 */
export function ntfySurface(baseUrl: string, topic: string): ClusterSurfaceKey {
  const trimmedBase = String(baseUrl ?? '').trim();
  let end = trimmedBase.length;
  while (end > 0 && trimmedBase.charCodeAt(end - 1) === 47 /* '/' */) end -= 1;
  const normalizedBase = (end === trimmedBase.length ? trimmedBase : trimmedBase.slice(0, end)).toLowerCase();
  return ownedSurfaceKey('ntfy', `${normalizedBase}/${String(topic ?? '').trim()}`);
}

/** The surface for one inbox provider account (Slack, Discord, an IMAP box). */
export function inboxSurface(providerId: string): ClusterSurfaceKey {
  return ownedSurfaceKey('inbox', String(providerId ?? '').trim());
}

/** The surface for a single-instance provider runtime (Slack, Discord sockets). */
export function providerSurface(kind: ClusterSurfaceKind, discriminator: string): ClusterSurfaceKey {
  return ownedSurfaceKey(kind, String(discriminator ?? '').trim());
}

/**
 * The spread tiebreak: a stable pseudo-random ordering of nodes, DIFFERENT for
 * every surface.
 *
 * Using the nodeId alone as the final tiebreak, as the whole-node design did,
 * hands every surface that reaches the tiebreak to the same node, which is the
 * exact concentration this ranking exists to avoid. Mixing the surface into
 * the hash makes each surface prefer a different node, so a two-node cluster
 * with three surfaces splits them instead of stacking them.
 *
 * It is deterministic noncryptographic mixing: every node implementing this
 * declared algorithm computes the same value for the same pair. The election
 * explicitly preserves v1 ordering when an existing v1 peer is present.
 */
export function stableSurfaceHash(nodeId: string, surfaceId: string): string {
  // FNV-1a over the exact tuple, followed by a fixed 32-bit avalanche. Ranking
  // needs deterministic spread, not a cryptographic commitment. Collisions are
  // resolved by the existing exact nodeId tiebreak in ranking.ts.
  const value = JSON.stringify([String(nodeId), String(surfaceId)]);
  let rank = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) rank = Math.imul(rank ^ value.charCodeAt(index), 0x01000193);
  rank ^= rank >>> 16; rank = Math.imul(rank, 0x85ebca6b);
  rank ^= rank >>> 13; rank = Math.imul(rank, 0xc2b2ae35);
  rank ^= rank >>> 16;
  return (rank >>> 0).toString(16).padStart(8, '0');
}
