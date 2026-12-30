/**
 * The keys and passwords the user has saved, for all machines of the group. What a machine is known by, and the sign-ins
 * that belong to one computer, stay where they are.
 */
import { isThisComputer, type SecretChanges } from '@goodvibes/contracts';
import { isCloneModeExcludedVaultKey, type EncryptedSecretsStore } from '@goodvibes/secrets';
import { STAYS, type MarkedList } from './shared-lists.ts';

const STAY: ReadonlySet<string> = new Set(['cloudflare_api_token', 'oidc.clientsecret', 'otel_exporter_otlp_auth_header']);
const STAY_THAT_BEGIN_WITH = [
  // Sign-ins and variables of programs that are installed on this computer.
  'drivers.account.', 'acp.agent.', 'mcp.', 'goodvibes_mcp_oauth_',
  // Its refresh token is replaced each time it is used, and a second machine with the old one ends the sign-in.
  'openai_codex_',
  // What only this computer reaches or calls.
  'host.', 'hooks.url.',
];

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

export function sharedKeys(secrets: EncryptedSecretsStore, onPut: (names: readonly string[]) => void): MarkedList {
  const names = (): Map<string, string> => new Map(secrets.list()
    .filter(({ key }) => !belongsToThisMachine(key))
    .map(({ key, scope, updatedAt }) => [key, scope === 'surface-local' || leadsToThisComputer(secrets.get(key)) ? STAYS : String(updatedAt)]));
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
    markOf: (name) => names().get(name),
    read: (name) => secrets.get(name),
    put: async (values) => {
      const own = [...values].filter(([name, value]) => typeof value === 'string' && value !== '' && !belongsToThisMachine(name));
      await save(own.map(([name, value]) => [name, String(value)]));
      return new Map();
    },
    remove: (gone) => save(gone.map((name) => [name, null])),
    onPut,
  };
}
