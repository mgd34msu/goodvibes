/** What `-c` says: it counts for this run alone, and never touches what the person has set. */
import { isDeepStrictEqual } from 'node:util';
import type { GoodVibesClient } from '@goodvibes/client-runtime';

type Client = Pick<GoodVibesClient, 'call' | 'subscribeState'>;

interface StoredSetting {
  readonly exists?: boolean;
  readonly value: unknown;
}

export class ConfigOfRun {
  /** What the service keeps with the connection of this run. */
  private readonly kept = new Map<string, unknown>();
  /** What it can only store, as part of how it is set up itself: what stood there before, and what it was stored as. */
  private readonly stored = new Map<string, { readonly before: StoredSetting; readonly set: unknown }>();
  private stopListening: (() => void) | undefined;

  /** Whether something has to be put back once the run is over. */
  get hasStored(): boolean {
    return this.stored.size > 0;
  }

  async set(client: Client, key: string, value: unknown, isItsService: () => boolean): Promise<void> {
    // Without it nothing is set, as what stood there before could not be put back.
    const before = this.stored.get(key)?.before ?? await client.call<StoredSetting>('settings.get', { key });
    const answer = await client.call<{ isForRun?: boolean } | null>('settings.set', { key, value, isForRun: true });
    if (answer?.isForRun) {
      this.kept.set(key, value);
      this.followConnection(client, isItsService);
      return;
    }
    this.stored.set(key, { before, set: value });
    this.stored.set(key, { before, set: (await client.call<StoredSetting>('settings.get', { key })).value });
  }

  /** Tells a new connection what the one before it had. */
  async tellAgain(client: Client): Promise<void> {
    for (const [key, value] of this.kept) await client.call('settings.set', { key, value, isForRun: true }).catch(() => {});
  }

  private followConnection(client: Client, isItsService: () => boolean): void {
    if (this.stopListening) return;
    let wasConnected = true;
    this.stopListening = client.subscribeState(({ connection }) => {
      const isBack = connection === 'connected' && !wasConnected;
      wasConnected = connection === 'connected';
      if (isBack && isItsService()) void this.tellAgain(client);
    });
  }

  /** Puts back what had to be stored, unless it has been changed since. Gives the settings for which that failed. */
  async takeBack(client: Client): Promise<readonly string[]> {
    this.stopListening?.();
    const failures: string[] = [];
    const entries = [...this.stored].reverse();
    this.stored.clear();
    for (const [key, { before, set }] of entries) {
      try {
        const now = await client.call<StoredSetting>('settings.get', { key });
        if (!isDeepStrictEqual(now.value, set)) continue;
        if (before.exists) await client.call('settings.set', { key, value: before.value });
        else await client.call('settings.delete', { key });
      } catch {
        failures.push(key);
      }
    }
    return failures;
  }
}
