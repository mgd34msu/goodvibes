/**
 * manager-daemon-routing.ts — daemon-owned write forwarding, remote daemon
 * snapshot synchronization, refusal rollback, and pending write settlement.
 */

import { ConfigError } from '../types/errors.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { isDaemonOwnedConfigKey } from './config-ownership.js';
import { collectDaemonOwnedEntries } from './daemon-config-tier.js';
import { resolveOrCreateDaemonPath } from './daemon-tier-paths.js';
import type { ConfigKeyTier } from './manager-key-source.js';
import type { ConfigRuntimeState } from './manager-runtime-state.js';
import {
  daemonOwnedRefusal,
  nothingListening,
  remoteDaemonUnreachableRefusal,
  type ConfigSetOptions,
  type DaemonWritePress,
  type DaemonWriteRefusal,
  type DaemonWriteRoute,
} from './manager-types.js';
import type { ConfigKey, GoodVibesConfig } from './schema.js';
import { deleteRawDotPath, writeRawDotPath } from './settings-io.js';
import { readDotPath } from './shared-config-tier.js';

export interface DaemonRoutingHost {
  readonly daemonTierPath: string | null;
  readonly daemonTierOwner: boolean;
  getConfig(): GoodVibesConfig;
  getRuntimeState(): ConfigRuntimeState;
  publishState(staged: ConfigRuntimeState, effective: GoodVibesConfig): void;
  notifyPersistedChange(key: ConfigKey, previous: unknown): void;
  applyInView(key: ConfigKey, value: unknown, tier: ConfigKeyTier | undefined): void;
  applyAllInView(changes: readonly { readonly key: ConfigKey; readonly value: unknown }[], tier: ConfigKeyTier | undefined): void;
  fallbackReset(key: ConfigKey): void;
  fallbackSet(key: ConfigKey, value: unknown): void;
}

export class ManagerDaemonRouting {
  readonly #host: DaemonRoutingHost;
  /** Attached by a client's composition: while the daemon is reachable, its settings are written only through it. */
  #route: DaemonWriteRoute | null = null;
  /** The daemon-owned settings of an attached daemon on another machine, as it last answered; null for this machine's. */
  #remoteSettings: Record<string, unknown> | null = null;
  /** How many daemon writes this process has sent per key, so a snapshot answer read before one does not overwrite it. */
  readonly #writeSeq = new Map<string, number>();
  /** Daemon writes sent from this process whose answer has not arrived; each settles to its refusals. */
  readonly #forwarding = new Set<Promise<readonly DaemonWriteRefusal[]>>();
  /** Open watchDaemonWrites watches; each collects the writes sent while it is open. */
  readonly #forwardWatches = new Set<Promise<readonly DaemonWriteRefusal[]>[]>();
  /** Refusals a caller has been given, so a dispatcher's watch does not report them a second time. */
  readonly #reportedRefusals = new WeakSet<DaemonWriteRefusal>();

  constructor(host: DaemonRoutingHost) {
    this.#host = host;
  }

  /**
   * Attach the connected daemon. While it is reachable, a daemon-owned
   * setting written in this process goes to the daemon (the one writer of its
   * settings file) and this process's view takes the value at once; a refusal
   * puts the previous value back and is reported through `route.refused`.
   * With no daemon reachable, the daemon's settings file is written for it to
   * read when it starts, when that daemon is this machine's. A daemon on
   * another machine is the one source of its settings: they are read from it
   * on attach (and on {@link refreshDaemonSettings}), never from this
   * machine's file, and a write it cannot take is refused. Returns a detach function.
   */
  attachRoute(route: DaemonWriteRoute | null): () => void {
    this.#route = route;
    this.#remoteSettings = null;
    if (route !== null && !route.thisMachine()) void this.refreshDaemonSettings();
    return () => {
      if (this.#route !== route) return;
      this.#route = null;
      this.#remoteSettings = null;
    };
  }

  currentRoute(): DaemonWriteRoute | null {
    return this.#route;
  }

  remoteSettings(): Record<string, unknown> | null {
    return this.#remoteSettings;
  }

  /** Whether the attached daemon runs on another machine, so this machine's daemon file is not its settings. */
  isRemote(): boolean {
    const route = this.#route;
    return route !== null && !route.thisMachine();
  }

  /** Count a daemon write of `key` this process is sending. */
  #noteWrite(key: string): void {
    this.#writeSeq.set(key, (this.#writeSeq.get(key) ?? 0) + 1);
  }

  /**
   * Hold a value an attached daemon on another machine accepted as that
   * daemon's settings here, so a reload shows it and not the earlier answer.
   * A reset removes the key, so the default shows.
   */
  #holdRemoteValue(route: DaemonWriteRoute, key: string, value: unknown, reset: boolean): void {
    if (this.#route !== route || !this.isRemote()) return;
    const held = this.#remoteSettings ??= {};
    if (reset) deleteRawDotPath(held, key);
    else writeRawDotPath(held, key, structuredClone(value));
  }

  /**
   * Read the daemon-owned settings from an attached daemon on another machine
   * (one `config.get`) and show them in this process, in place of this
   * machine's daemon file. Call on attach and whenever the connection to it is
   * made again; a daemon on this machine, or one that does not answer, changes nothing.
   */
  async refreshDaemonSettings(): Promise<void> {
    const route = this.#route;
    if (route === null || route.thisMachine() || !route.snapshot) return;
    const writesBefore = new Map(this.#writeSeq);
    let snapshot: Record<string, unknown> | null;
    try { snapshot = await route.snapshot(); } catch { snapshot = null; }
    if (snapshot === null || this.#route !== route || route.thisMachine()) return;
    // A key this process wrote while the answer was on its way keeps what that
    // write left: the answer may have been read before the daemon took it.
    const written = [...this.#writeSeq].filter(([key, seq]) => writesBefore.get(key) !== seq).map(([key]) => key);
    const held = this.#remoteSettings;
    for (const key of written) {
      const current = held === null ? { present: false, value: undefined } : readDotPath(held, key);
      if (current.present) writeRawDotPath(snapshot, key, structuredClone(current.value));
      else deleteRawDotPath(snapshot, key);
    }
    this.#remoteSettings = snapshot;
    const entries = collectDaemonOwnedEntries(snapshot).filter(entry => !written.includes(entry.key));
    const config = this.#host.getConfig();
    const previous = entries.map(entry => readDotPath(config, entry.key).value);
    const staged = this.#host.getRuntimeState().fork();
    for (const entry of entries) {
      const { parent, field } = resolveOrCreateDaemonPath(staged.nonRuntime as unknown as Record<string, unknown>, entry.key);
      parent[field] = structuredClone(entry.value);
      staged.retire(entry.key as ConfigKey);
      staged.mark(entry.key as ConfigKey, 'daemon');
    }
    this.#host.publishState(staged, staged.compose());
    entries.forEach((entry, index) => this.#host.notifyPersistedChange(entry.key as ConfigKey, previous[index]));
  }

  /** The route a daemon-owned write takes from this process instead of the daemon's file, or null for a file write. */
  routedWrite(key: string, options: ConfigSetOptions): DaemonWriteRoute | null {
    if (this.#host.daemonTierPath === null || this.#host.daemonTierOwner || options.daemonNotRunning === true || !isDaemonOwnedConfigKey(key)) return null;
    const route = this.#route;
    return route !== null && route.reachable() ? route : null;
  }

  /**
   * Whether this process may write a daemon-owned key into the daemon's file
   * itself: it owns that file, the caller states no daemon is running, or its
   * attached daemon route finds none to send the write to (the file is then
   * what the daemon reads when it starts). A process that never attached a
   * route cannot tell a running daemon from none, so it may not.
   */
  mayWriteDaemonFile(options: ConfigSetOptions): boolean {
    if (this.#host.daemonTierOwner) return true;
    // This machine's file is never the settings of a daemon on another machine.
    if (this.isRemote()) return false;
    if (options.daemonNotRunning === true) return true;
    const route = this.#route;
    return route !== null && !route.reachable();
  }

  /** Refuses a daemon-owned write this process may not put in the daemon's file. */
  refuseDaemonFileWrite(key: string, options: ConfigSetOptions): void {
    if (this.#host.daemonTierPath === null || !isDaemonOwnedConfigKey(key) || this.mayWriteDaemonFile(options)) return;
    const route = this.#route;
    throw route !== null && !route.thisMachine() ? remoteDaemonUnreachableRefusal(key, route) : daemonOwnedRefusal(key);
  }

  /**
   * Take a daemon-owned value the daemon now holds into this process's view,
   * without writing any file: for a caller that already wrote it through the
   * daemon and awaited the answer.
   */
  adoptDaemonValue(key: ConfigKey, value: unknown): void {
    if (!isDaemonOwnedConfigKey(key)) throw new ConfigError(`${key} is not a daemon setting.`);
    this.#noteWrite(key);
    const route = this.#route;
    if (route !== null) this.#holdRemoteValue(route, key, value, false);
    this.#host.applyInView(key, value, 'daemon');
  }

  /**
   * Send daemon-owned writes through the daemon and show them in this process
   * at once. Several keys go as one request the daemon admits whole when the
   * route can; a refusal puts each refused key back if it still holds the
   * value sent. Settles to the refusals.
   */
  forwardWrites(
    route: DaemonWriteRoute,
    changes: readonly { readonly key: ConfigKey; readonly value: unknown }[],
    reset: boolean,
    press?: DaemonWritePress,
  ): Promise<readonly DaemonWriteRefusal[]> {
    const config = this.#host.getConfig();
    const runtimeState = this.#host.getRuntimeState();
    const previous = changes.map(change => readDotPath(config, change.key).value);
    const previousTiers = changes.map(change => runtimeState.sources.get(change.key));
    for (const change of changes) this.#noteWrite(change.key);
    this.#host.applyAllInView(changes, reset ? undefined : 'daemon');
    // An accepted write is what an attached daemon on another machine now holds.
    const accepted = (change: { readonly key: ConfigKey; readonly value: unknown }): void => {
      this.#holdRemoteValue(route, change.key, change.value, reset);
    };
    const refuse = (index: number, error: unknown): DaemonWriteRefusal => {
      const change = changes[index]!;
      if (JSON.stringify(readDotPath(this.#host.getConfig(), change.key).value) === JSON.stringify(change.value)) {
        // The key goes back to the value and the tier it came from.
        try { this.#host.applyInView(change.key, previous[index], previousTiers[index]); } catch (restoreError) {
          logger.warn('A refused daemon setting could not be put back in this process', { key: change.key, error: summarizeError(restoreError) });
        }
      }
      try { route.refused?.(change.key, error); } catch { /* reporting cannot change the outcome */ }
      return { key: change.key, error };
    };
    // A refused connection means no daemon listens where this process sends
    // its writes, and nothing was sent: the daemon's file is what a daemon
    // reads when it starts, so the value goes there (as with no route at all)
    // instead of being reported as refused by a daemon that is not running.
    const settle = (index: number, error: unknown): DaemonWriteRefusal | null => {
      if (!nothingListening(error)) return refuse(index, error);
      const change = changes[index]!;
      try {
        if (reset) this.#host.fallbackReset(change.key);
        else this.#host.fallbackSet(change.key, change.value);
        return null;
      } catch (fileError) {
        return refuse(index, fileError);
      }
    };
    const settled: Promise<readonly (DaemonWriteRefusal | null)[]> = changes.length > 1 && !reset && route.writeMany
      ? route.writeMany(changes, press).then(() => { changes.forEach(accepted); return []; }, (error: unknown) => changes.map((_, index) => settle(index, error)))
      : Promise.all(changes.map((change, index) => (reset && route.reset ? route.reset(change.key, press) : route.write(change.key, change.value, press))
        .then(() => { accepted(change); return null; }, (error: unknown) => settle(index, error))));
    const outcome: Promise<readonly DaemonWriteRefusal[]> = settled
      .then(results => results.filter((result): result is DaemonWriteRefusal => result !== null));
    this.#forwarding.add(outcome);
    for (const watch of this.#forwardWatches) watch.push(outcome);
    void outcome.finally(() => { this.#forwarding.delete(outcome); });
    return outcome;
  }

  /**
   * Wait for the daemon's answer to every daemon-owned write this process has
   * sent and not heard back on; returns the ones it refused (each already put
   * back in this process's view). For a command that wrote through code which
   * cannot await, so it can report what the daemon did.
   */
  async settleWrites(): Promise<readonly DaemonWriteRefusal[]> {
    const results = await Promise.all([...this.#forwarding]);
    return this.markReported(results.flat());
  }

  markReported(refusals: readonly DaemonWriteRefusal[]): readonly DaemonWriteRefusal[] {
    for (const refusal of refusals) this.#reportedRefusals.add(refusal);
    return refusals;
  }

  /**
   * Start collecting the daemon-owned writes sent from now on. The returned
   * function stops collecting, waits for the daemon's answer to each one
   * collected and returns the refusals: a command dispatcher calls it after a
   * handler ran so the person is told what the daemon refused, and only that.
   * Costs nothing while no write is sent.
   */
  watchWrites(): () => Promise<readonly DaemonWriteRefusal[]> {
    const collected: Promise<readonly DaemonWriteRefusal[]>[] = [];
    this.#forwardWatches.add(collected);
    return async () => {
      this.#forwardWatches.delete(collected);
      const refusals = (await Promise.all(collected)).flat();
      return this.markReported(refusals.filter(refusal => !this.#reportedRefusals.has(refusal)));
    };
  }
}
