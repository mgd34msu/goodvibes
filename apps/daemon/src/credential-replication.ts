/**
 * The keys and passwords the user has saved, for all machines of the group. What a machine is known by, the sign-ins that
 * belong to one computer, and the keys of servers on it stay where they are.
 */
import { isThisComputer, type SecretChanges } from '@goodvibes/contracts';
import { isCloneModeExcludedVaultKey, type EncryptedSecretsStore } from '@goodvibes/secrets';
import { ONLY_HERE, STAYS, type MarkedList, type SharedLists } from './list-replication.ts';

const STAY: ReadonlySet<string> = new Set(['cloudflare_api_token', 'oidc.clientsecret', 'otel_exporter_otlp_auth_header']);
const STAY_THAT_BEGIN_WITH = [
  // Sign-ins and variables of programs that are installed on this computer.
  'drivers.account.', 'acp.agent.', 'mcp.', 'goodvibes_mcp_oauth_',
  // Its refresh token is replaced each time it is used, and a second machine with the old one ends the sign-in.
  'openai_codex_',
  // What only this computer reaches or calls.
  'host.', 'hooks.url.',
];

/**
 * Each of these keys belongs to an entry that the user has made: a mailbox, a calendar, a feed, a speech server, a
 * connection. It goes to the other machines together with that entry.
 */
const OF_AN_ENTRY = ['email.account.', 'calendar.account.', 'calendar.subscription.', 'speech.server.', 'provider.connection.'];
/** The key of a server for decisions, before its host and port. */
const OF_A_DECISION_SERVER = 'decision.key:';

function belongsToThisMachine(name: string): boolean {
  const lower = name.toLowerCase();
  // The apps of the user's phones are the same for every machine.
  if (lower.startsWith('push.apns.') || lower.startsWith('push.fcm.')) return false;
  return STAY.has(lower) || STAY_THAT_BEGIN_WITH.some((prefix) => lower.startsWith(prefix)) || isCloneModeExcludedVaultKey(name);
}

function leadsToThisComputer(value: string | undefined): boolean {
  const url = value === undefined || !/^[a-z]+:\/\//i.test(value) ? null : URL.parse(value);
  return url !== null && isThisComputer(url.hostname);
}

/** `placeOf` says where the entry is that a key belongs to. */
export function sharedKeys(
  secrets: EncryptedSecretsStore,
  onPut: (names: readonly string[]) => void,
  placeOf: SharedLists['placeOfKey'] = () => undefined,
): MarkedList {
  const isOfServerHere = (name: string): boolean => (
    name.startsWith(OF_A_DECISION_SERVER) && isThisComputer(name.slice(OF_A_DECISION_SERVER.length, name.lastIndexOf(':'))));
  const markOf = ({ key, scope, updatedAt }: ReturnType<EncryptedSecretsStore['list']>[number]): string => {
    const place = isOfServerHere(key) ? ONLY_HERE : placeOf(key);
    if (place === STAYS || place === ONLY_HERE) return place;
    return scope === 'surface-local' || leadsToThisComputer(secrets.get(key)) ? STAYS : String(updatedAt);
  };
  const names = (): Map<string, string> => new Map(secrets.list()
    .filter(({ key }) => !belongsToThisMachine(key)).map((stored) => [stored.key, markOf(stored)]));
  const save = (changes: Iterable<readonly [string, string | null]>): Promise<void> => {
    const all: SecretChanges = Object.fromEntries(changes);
    return secrets.save(all);
  };
  return {
    name: 'keys',
    isSealed: true,
    mayBeLost: true,
    here: () => {
      try {
        return names();
      } catch {
        // It is locked, or can't be read now.
        return undefined;
      }
    },
    markOf: (name) => {
      const stored = belongsToThisMachine(name) ? undefined : secrets.list().find(({ key }) => key === name);
      return stored && markOf(stored);
    },
    read: (name) => secrets.get(name),
    put: async (values) => {
      const own = [...values].filter(([name, value]) => typeof value === 'string' && value !== '' && !belongsToThisMachine(name));
      await save(own.map(([name, value]) => [name, String(value)]));
      return new Map();
    },
    remove: (gone) => save(gone.map((name) => [name, null])),
    // Its entry is not stored yet, or its module is off and gives nothing to the others.
    isUnclear: (name) => OF_AN_ENTRY.some((prefix) => name.startsWith(prefix)) && placeOf(name) === undefined,
    onPut,
  };
}
