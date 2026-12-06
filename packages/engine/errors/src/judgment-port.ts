import type { JudgmentPort } from '@goodvibes/judgment/decisions';
import { assertDecisionModelsEnabled } from './decision-policy.js';

/** One installation lifetime; restoring the same port never restores old readers. */
interface Installation {
  readonly port: JudgmentPort;
  readonly controller: AbortController;
  readonly identities: WeakMap<object, object>;
}
let installed: Installation | undefined;
/**
 * Runtimes that share this process (embedded daemons for separate workspaces),
 * oldest first. Each keeps its readings until it retires itself; the newest is
 * the one new readings use.
 */
const alongside: Installation[] = [];
/** Ports whose owning runtime has shut down; never reinstalled or returned as current. */
const retired = new WeakSet<JudgmentPort>();

export class JudgmentPortMissingError extends Error {
  constructor(site: string) {
    super(`No judgment port is installed; ${site} needs one. Call installJudgmentPort() at startup.`);
    this.name = 'JudgmentPortMissingError';
  }
}

/**
 * The call belongs to a runtime that has retired its port (it stopped). Its
 * readings end with it; another runtime's port never answers in its place.
 */
export class JudgmentRuntimeRetiredError extends Error {
  readonly code = 'JUDGMENT_RUNTIME_RETIRED';
  constructor(site: string) {
    super(`${site} belongs to a runtime that has stopped, so no judgment port answers it; the reading was not made.`);
    this.name = 'JudgmentRuntimeRetiredError';
  }
}

const installationFor = (port: JudgmentPort): Installation => ({ port, controller: new AbortController(), identities: new WeakMap() });

/**
 * Names the port of the runtime the current call belongs to, when the host can
 * tell (the platform keeps it per async call chain; this package stays free of
 * Node-only modules). Unset, the process-current installation answers. Naming
 * a runtime that has retired its port, the call is refused with
 * {@link JudgmentRuntimeRetiredError}: it never borrows another runtime's port.
 */
let runtimeScope: (() => JudgmentPort | undefined) | undefined;

/**
 * Installs how a call names its runtime's port. With two runtimes alongside,
 * a reading started by the older one then keeps that runtime's port and
 * lifetime, so stopping the newer runtime never ends it.
 */
export function installJudgmentRuntimeScope(read: (() => JudgmentPort | undefined) | undefined): void {
  runtimeScope = read;
}

function latestLiveAlongside(): Installation | undefined {
  for (let index = alongside.length - 1; index >= 0; index -= 1) {
    const entry = alongside[index]!;
    if (retired.has(entry.port)) {
      alongside.splice(index, 1);
      entry.controller.abort();
      continue;
    }
    // A port installed by hand once displaced that runtime and ended its readers; it starts a fresh lifetime.
    if (entry.controller.signal.aborted) {
      const fresh = installationFor(entry.port);
      alongside[index] = fresh;
      return fresh;
    }
    return entry;
  }
  return undefined;
}

function removeAlongside(port: JudgmentPort): Installation[] {
  const removed: Installation[] = [];
  for (let index = alongside.length - 1; index >= 0; index -= 1) {
    if (alongside[index]!.port === port) {
      removed.push(alongside.splice(index, 1)[0]!);
    }
  }
  return removed;
}

/**
 * Marks `port` retired so no later `installJudgmentPort(port)` (such as a late
 * `finally { installJudgmentPort(prev) }` restore) can resurrect a shut-down
 * runtime's port. If `port` is currently installed or listed alongside other
 * runtimes, it is detached immediately and any remaining live alongside runtime
 * takes over.
 */
export function retireJudgmentPort(port: JudgmentPort): void {
  retired.add(port);
  const retiring = removeAlongside(port);
  if (installed?.port === port) publish(latestLiveAlongside(), false);
  for (const entry of retiring) entry.controller.abort();
}

/**
 * The installation the current call belongs to: its own runtime's while that
 * runtime is installed; the current one for a call naming no runtime, or one a
 * port installed by hand displaced while it still runs. A call whose runtime
 * retired its port is refused.
 */
function currentInstallation(site: string): Installation | undefined {
  const activeInstalled = installed !== undefined && retired.has(installed.port) ? undefined : installed;
  const scoped = runtimeScope?.();
  if (scoped !== undefined && retired.has(scoped)) throw new JudgmentRuntimeRetiredError(site);
  if (scoped === undefined || scoped === activeInstalled?.port) return activeInstalled;
  const own = alongside.find((entry) => entry.port === scoped && !retired.has(entry.port));
  if (own === undefined) throw new JudgmentRuntimeRetiredError(site);
  return own.controller.signal.aborted ? activeInstalled : own;
}

/**
 * Make `next` current. The replaced installation's readers end, except when a
 * runtime joins alongside another runtime that is still running.
 */
function publish(next: Installation | undefined, joining: boolean): void {
  const previous = installed;
  installed = next;
  // Publish the replacement before reentrant cancellation listeners run.
  if (previous !== undefined && previous !== next && !(joining && alongside.includes(previous))) previous.controller.abort();
}

/**
 * Installs the port; returns the one it replaced, preserving the public contract.
 * `alongside`: the port belongs to a runtime that may share the process with
 * another runtime (two embedded daemons). It becomes current, but the readings
 * the other runtime already holds keep running; they end when that runtime
 * retires its own port with {@link restoreJudgmentPort}.
 */
export function installJudgmentPort(port: JudgmentPort | undefined, options: { readonly alongside?: boolean | undefined } = {}): JudgmentPort | undefined {
  const previous = installed;
  if (port !== undefined && retired.has(port)) {
    publish(latestLiveAlongside(), false);
    return previous?.port;
  }
  if (previous?.port === port) {
    if (options.alongside && previous !== undefined) {
      const replaced: Installation[] = [];
      for (let index = alongside.length - 1; index >= 0; index -= 1) {
        const entry = alongside[index]!;
        if (entry.port === port && entry !== previous) {
          replaced.push(alongside.splice(index, 1)[0]!);
        }
      }
      if (!alongside.includes(previous)) alongside.push(previous);
      for (const entry of replaced) entry.controller.abort();
    }
    return port;
  }
  const next = port === undefined ? undefined : installationFor(port);
  const joining = next !== undefined && options.alongside === true;
  const replaced = joining ? removeAlongside(next.port) : [];
  if (joining) alongside.push(next);
  publish(next, joining);
  for (const entry of replaced) entry.controller.abort();
  return previous?.port;
}

/**
 * Retiring an older runtime must never temporarily replace the live runtime.
 * A runtime installed alongside others hands the process to the newest one
 * still running, and only to `previous` when it was the last.
 */
export function restoreJudgmentPort(owner: JudgmentPort, previous: JudgmentPort | undefined): void {
  retired.add(owner);
  const retiring = removeAlongside(owner);
  if (installed?.port === owner) {
    const next = latestLiveAlongside();
    if (next !== undefined) publish(next, false);
    else installJudgmentPort(previous);
  }
  for (const entry of retiring) entry.controller.abort();
}

/** The installed port (the calling runtime's own, when it runs alongside another); throws when none is installed. */
export function judgmentPort(site: string): JudgmentPort {
  return requireInstallation(site).port;
}

function requireInstallation(site: string): Installation {
  assertDecisionModelsEnabled(site);
  const current = currentInstallation(site);
  if (current === undefined) throw new JudgmentPortMissingError(site);
  return current;
}

/** Package-private installation facts; identities contain no source or credential data. */
export function judgmentPortInstallation(site: string): {
  readonly port: JudgmentPort;
  readonly signal: AbortSignal;
  readonly identityFor: (owner: object) => object;
} {
  const current = requireInstallation(site);
  return {
    port: current.port,
    signal: current.controller.signal,
    identityFor(owner) {
      let identity = current.identities.get(owner);
      if (!identity) { identity = Object.freeze({}); current.identities.set(owner, identity); }
      return identity;
    },
  };
}
