/**
 * Up to 4.4 a provider could have more keys than one, listed in `credential-pool.json` with their values
 * in the vault. The one that was in use becomes the key of the provider, the others go.
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { CLOUD_PROVIDERS, isUnresolvedSecretRef, listProvidersWithStatus } from '@goodvibes/driver-native';
import { writeFileAtomic } from '@goodvibes/sandbox';
import type { DaemonContext } from './daemon-context.ts';

interface FormerKey {
  readonly providerId: string;
  readonly slotId: string;
  readonly priority?: number | undefined;
  readonly createdAt?: number | undefined;
  readonly consecutiveFailures?: number | undefined;
  readonly lastErrorStatus?: number | undefined;
  readonly cooldownUntil?: number | undefined;
}

/** What is signed in to rather than given a key. Only a sign-in made in GoodVibes can renew itself. */
const SIGN_INS: ReadonlySet<string> = new Set(['openai-codex', 'github-copilot']);

function readFormerKeys(path: string): readonly FormerKey[] | undefined {
  try {
    const { slots } = JSON.parse(readFileSync(path, 'utf8')) as { readonly slots?: readonly Partial<FormerKey>[] };
    return slots?.filter((slot): slot is FormerKey => typeof slot?.providerId === 'string' && typeof slot.slotId === 'string');
  } catch {
    return undefined;
  }
}

/**
 * Call before a provider is asked. The keys of a provider that isn't there now stay where they are until it is.
 * Stopped in the middle, it does the rest at the next start.
 */
export function keepOneKeyEach({ dataDir, secrets, sink }: Pick<DaemonContext, 'dataDir' | 'secrets' | 'sink'>): void {
  const path = join(dataDir, 'credential-pool.json');
  if (!existsSync(path)) return;
  let left = readFormerKeys(path);
  const stored = new Set(secrets.list().map(({ key }) => key));
  // 4.4 used none of the keys either when it couldn't read the file. The vault may be locked now and open later.
  if (!left || stored.size === 0) return;
  const now = Date.now();
  const nameOf = ({ providerId, slotId }: FormerKey): string => `provider.pool.${providerId}.${slotId}`;

  /** Whether the provider refused it when it was last asked with it. Once the wait was over it was tried again, and an answer since then came with it. */
  const wasRefused = ({ providerId, consecutiveFailures = 0, lastErrorStatus, cooldownUntil }: FormerKey): boolean =>
    consecutiveFailures > 0
    && (lastErrorStatus === 401 || lastErrorStatus === 403)
    && (cooldownUntil === undefined || cooldownUntil > now || !sink.db
      .query(`SELECT 1 FROM sessions JOIN messages ON messages.session_id = sessions.id
        WHERE sessions.driver_id = 'native' AND sessions.model LIKE ? || '/%' AND messages.role = 'assistant' AND messages.created_at > ? LIMIT 1`)
      .get(providerId, cooldownUntil));

  const providers = listProvidersWithStatus({
    env: process.env,
    secretResolver: (key) => secrets.resolveRef(key),
    customProvidersPath: join(dataDir, 'providers.json'),
  });
  for (const { id, keySecret, apiKeyEnv, altApiKeyEnv, configured } of providers) {
    const target = keySecret ?? apiKeyEnv;
    const keys = left.filter(({ providerId }) => providerId === id);
    if (!target || keys.length === 0) continue;
    const hasOwn = [keySecret, apiKeyEnv, altApiKeyEnv].some((name) => name !== undefined
      && (stored.has(name) || Boolean(process.env[name]?.trim()) || isUnresolvedSecretRef(name)));
    const staysSignedIn = SIGN_INS.has(id) ? hasOwn : CLOUD_PROVIDERS.has(id) && !hasOwn && configured;
    const best = staysSignedIn ? undefined : keys
      .filter((key) => stored.has(nameOf(key)))
      .map((key) => ({ ...key, isRefused: wasRefused(key), isWaiting: (key.cooldownUntil ?? 0) > now }))
      .sort((a, b) => Number(a.isRefused) - Number(b.isRefused) || Number(a.isWaiting) - Number(b.isWaiting)
        || (a.priority ?? 100) - (b.priority ?? 100)
        || (a.consecutiveFailures ?? 0) - (b.consecutiveFailures ?? 0)
        || (a.createdAt ?? 0) - (b.createdAt ?? 0))[0];
    const kept = best && !(hasOwn && best.isRefused) ? best : undefined;
    const value = kept && secrets.get(nameOf(kept));
    if (value) secrets.set(target, value, 'daemon-needed');
    // The one in use goes last: until then it is the one that is found again.
    for (const key of keys) if (key.slotId !== kept?.slotId) secrets.delete(nameOf(key));
    if (kept) secrets.delete(nameOf(kept));
    left = left.filter(({ providerId }) => providerId !== id);
  }
  if (left.length > 0) writeFileAtomic(path, JSON.stringify({ version: 1, slots: left }, null, 2), { mode: 0o600 });
  else rmSync(path);
}
