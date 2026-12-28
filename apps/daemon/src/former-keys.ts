/**
 * Up to 4.4 a provider could have more keys than one, listed in `credential-pool.json` with their values
 * in the vault. The one that was in use becomes the key of the provider. The others go once this version
 * has proved to work: until then the version before can come back, and it needs them all.
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { CLOUD_PROVIDERS, isUnresolvedSecretRef, listProvidersWithStatus, nameStoredKey, SIGN_IN_PROVIDERS } from '@goodvibes/driver-native';
import { writeFileAtomic } from '@goodvibes/sandbox';
import type { DaemonContext } from './daemon-context.ts';
import { logProblem } from './log-problem.ts';

interface FormerKey {
  readonly providerId: string;
  readonly slotId: string;
  readonly priority?: number | undefined;
  readonly createdAt?: number | undefined;
  readonly consecutiveFailures?: number | undefined;
  readonly lastErrorStatus?: number | undefined;
  readonly cooldownUntil?: number | undefined;
}

/** Which key a provider goes on with. `null`: with none of these, or its key was set or removed since. */
interface Choice {
  readonly providerId: string;
  readonly slotId: string | null;
  /** The name its key is stored under. That of a connection says which address it is for, which may change later. */
  readonly target?: string | undefined;
  /** The one it went on with until its key was set or removed: the version before uses that one. */
  readonly formerSlotId?: string | undefined;
}

interface FormerKeysFile {
  readonly slots: readonly FormerKey[];
  /** Added by this version, so that each start makes the same choice. 4.4 leaves it out when it writes the file. */
  readonly choices: readonly Choice[];
}

const nameOf = (providerId: string, slotId: string): string => `provider.pool.${providerId}.${slotId}`;

/** A backup made by 4.4 or an older version has the keys without the file that lists them. */
function listedBy(names: ReadonlySet<string>): FormerKeysFile | undefined {
  const slots = [...names].flatMap((name) => {
    const [, providerId, slotId] = /^provider\.pool\.(.+)\.([^.]+)$/.exec(name) ?? [];
    return providerId && slotId ? [{ providerId, slotId }] : [];
  });
  return slots.length > 0 ? { slots, choices: [] } : undefined;
}

type ChosenKey = Choice & { readonly target: string };

export class FormerKeys {
  private readonly path: string;
  private readonly chosen = new Map<string, ChosenKey>();

  constructor(private readonly context: Pick<DaemonContext, 'dataDir' | 'secrets' | 'sink'>) {
    this.path = join(context.dataDir, 'credential-pool.json');
  }

  /** Call before a provider is asked. The keys of a provider that isn't there now stay where they are until it is. */
  useOneEach(): void {
    const { dataDir, secrets, sink } = this.context;
    const stored = new Set(secrets.list().map(({ key }) => key));
    const file = existsSync(this.path) ? this.read() : listedBy(stored);
    // 4.4 used none of the keys either when it couldn't read the file. The vault may be locked now and open later.
    if (!file || stored.size === 0) return;
    const now = Date.now();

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
    for (const { id, keySecret, apiKeyEnv, altApiKeyEnv, access } of providers) {
      const target = keySecret ?? apiKeyEnv;
      const keys = file.slots.filter(({ providerId }) => providerId === id);
      if (!target || keys.length === 0) continue;
      const before = file.choices.find(({ providerId }) => providerId === id);
      if (before && (before.slotId === null || stored.has(nameOf(id, before.slotId)))) {
        this.chosen.set(id, { ...before, target: before.target ?? target });
        continue;
      }
      const hasOwn = [keySecret, apiKeyEnv, altApiKeyEnv].some((name) => name !== undefined
        && (stored.has(name) || Boolean(process.env[name]?.trim()) || isUnresolvedSecretRef(name)));
      // Only a sign-in made in GoodVibes can renew itself.
      const staysSignedIn = SIGN_IN_PROVIDERS.has(id) ? hasOwn : CLOUD_PROVIDERS.has(id) && !hasOwn && access !== undefined;
      const best = staysSignedIn ? undefined : keys
        .filter(({ slotId }) => stored.has(nameOf(id, slotId)))
        .map((key) => ({ ...key, isRefused: wasRefused(key), isWaiting: (key.cooldownUntil ?? 0) > now }))
        .sort((a, b) => Number(a.isRefused) - Number(b.isRefused) || Number(a.isWaiting) - Number(b.isWaiting)
          || (a.priority ?? 100) - (b.priority ?? 100)
          || (a.consecutiveFailures ?? 0) - (b.consecutiveFailures ?? 0)
          || (a.createdAt ?? 0) - (b.createdAt ?? 0))[0];
      this.chosen.set(id, { providerId: id, slotId: best && !(hasOwn && best.isRefused) ? best.slotId : null, target });
    }
    for (const { providerId, slotId, target, formerSlotId } of this.chosen.values()) {
      if (slotId !== null) secrets.answerWith(target, nameOf(providerId, slotId), () => this.keyChanged(providerId));
      else if (formerSlotId !== undefined) secrets.keepAlsoUnder(target, nameOf(providerId, formerSlotId));
    }
    const isNew = ({ providerId, slotId }: Choice): boolean => !file.choices.some((known) => known.providerId === providerId && known.slotId === slotId);
    if ([...this.chosen.values()].some(isNew)) this.writeChoices(file);
  }

  /** Call when the version before can't come back any more. Stopped in the middle, it does the rest after the next start. */
  async removeOthers(): Promise<void> {
    const { dataDir, secrets } = this.context;
    const file = this.read();
    if (!file || this.chosen.size === 0) return;
    const done = new Set<string>();
    for (const { providerId, slotId, target } of [...this.chosen.values()]) {
      const formers = file.slots.filter((key) => key.providerId === providerId).map((key) => [nameOf(providerId, key.slotId), null] as const);
      if (slotId !== null) {
        const value = secrets.get(nameOf(providerId, slotId));
        // The chosen one is gone, so another one is needed: the next start chooses among those that are there then.
        if (value === undefined) continue;
        await secrets.save({ [target]: value });
        await nameStoredKey(join(dataDir, 'providers.json'), providerId, (keyName) => keyName === target);
      }
      await secrets.save(Object.fromEntries(formers));
      done.add(providerId);
    }
    const isLeft = ({ providerId }: FormerKey | Choice): boolean => !done.has(providerId);
    const slots = file.slots.filter(isLeft);
    if (slots.length > 0) this.write({ slots, choices: file.choices.filter(isLeft) });
    else rmSync(this.path);
    for (const id of done) this.chosen.delete(id);
  }

  /** Somebody set or removed the key of the provider: that counts from now on. */
  private keyChanged(providerId: string): void {
    const choice = this.chosen.get(providerId);
    if (!choice) return;
    this.chosen.set(providerId, { ...choice, slotId: null, formerSlotId: choice.slotId ?? choice.formerSlotId });
    try {
      const file = this.read();
      if (file) this.writeChoices(file);
    } catch (err) {
      logProblem(`The new key of ${providerId} may have to be set again after a restart`, err, this.context.dataDir);
    }
  }

  private read(): FormerKeysFile | undefined {
    if (!existsSync(this.path)) return undefined;
    try {
      const { slots, choices } = JSON.parse(readFileSync(this.path, 'utf8')) as {
        readonly slots?: readonly Partial<FormerKey>[];
        readonly choices?: readonly Partial<Choice>[];
      };
      if (!slots) return undefined;
      return {
        slots: slots.filter((slot): slot is FormerKey => typeof slot?.providerId === 'string' && typeof slot.slotId === 'string'),
        choices: (choices ?? []).filter((choice): choice is Choice =>
          typeof choice?.providerId === 'string' && (typeof choice.slotId === 'string' || choice.slotId === null)
          && [choice.target, choice.formerSlotId].every((name) => name === undefined || typeof name === 'string')),
      };
    } catch {
      return undefined;
    }
  }

  private writeChoices({ slots, choices }: FormerKeysFile): void {
    this.write({
      slots,
      choices: [
        ...choices.filter(({ providerId }) => !this.chosen.has(providerId)),
        ...this.chosen.values(),
      ],
    });
  }

  private write({ slots, choices }: FormerKeysFile): void {
    writeFileAtomic(this.path, JSON.stringify({ version: 1, slots, ...(choices.length > 0 ? { choices } : {}) }, null, 2), { mode: 0o600 });
  }
}
