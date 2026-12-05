import { readFileSync } from 'node:fs';
import { drainOwned } from '@goodvibes/judgment/decisions';
import { summarizeError } from '../utils/error-display.js';
import { fileObservationIdentity, readFileObservation } from '../utils/file-observation.js';
import { flushActivityLogSync, logger } from '../utils/logger.js';
import type { AutoUpdateServiceActions } from './auto-updater.js';
import { currentProcessSignals, isCompiledBinaryInvocation } from './daemon-exec-invocation.js';
import type { LifecycleHostCallbacks, NativeHandover } from './facade-lifecycle-types.js';
import { reserveLaunchdHandover } from './launchd-handover.js';
import { observeServiceCommand, runServiceCommand, serviceCommandSignal, type ServiceHandoverOutcome } from './service-handover.js';
import { prepareHandoverBeforeStop, prepareServiceHandover, ServiceHandoverPreflightError, type PreparedServiceHandover } from './service-handover-preflight.js';
import { detectPlatform, isProductServiceDefinition, type PlatformServiceManager } from './service-manager.js';

/** The settings the service definition is written from; a save of one rewrites it (watchServiceDefinition). */
const SERVICE_DEFINITION_SETTINGS = ['service.restartOnFailure', 'service.logPath'] as const;

/** The service-manager actions shared by the update swap, rollback, and boot promotion. */
export function buildLifecycleServiceActions(
  host: LifecycleHostCallbacks,
  signal?: AbortSignal,
  assertCurrent?: () => void,
  allowAdoption = true,
): AutoUpdateServiceActions {
  const { options } = host;
  // The manager's own reading: the owner's setting, else the install's default unit name.
  const requestedName = options.platformServiceManager.serviceName();
  let serviceName = requestedName;
  let selectedService: { name: string; path: string; pid: number | undefined; contents: string | undefined } | undefined;
  const platform = options.servicePlatform ?? process.platform;
  const configuredTimeout = options.serviceCommandTimeoutMs ?? 10_000;
  const timeoutMs = Number.isFinite(configuredTimeout) ? Math.max(1, Math.min(60_000, configuredTimeout)) : 10_000;
  // One service-manager reading serves every check made in the same
  // synchronous step (supervision and support at creation, the comparison
  // before the stop, the one before the request), so a step costs one query.
  let stepStatus: ReturnType<PlatformServiceManager['status']> | undefined;
  const readStatus = (): ReturnType<PlatformServiceManager['status']> => {
    if (stepStatus) return stepStatus;
    const status = options.platformServiceManager.status();
    stepStatus = status;
    queueMicrotask(() => { stepStatus = undefined; });
    return status;
  };
  const command = async (argv: readonly string[], actionSignal?: AbortSignal): Promise<ServiceHandoverOutcome> => {
    assertCurrent?.();
    const outcome: ServiceHandoverOutcome = host.hasTransactionRecovery()
      ? { status: 'unknown', detail: 'filesystem transaction recovery is required; service action is fenced' }
      : await observeServiceCommand(options.serviceCommandRunner ?? runServiceCommand, argv, timeoutMs, actionSignal);
    assertCurrent?.();
    return outcome;
  };
  // Adoption is prepared once: the unit is installed, the user manager probed
  // and reloaded before the runtime stops, so `enable` is the only step after the stop.
  let adoptionPrepared = false;
  const prepareAdoption = async (actionSignal: AbortSignal | undefined): Promise<ServiceHandoverOutcome> => {
    if (!allowAdoption) return { status: 'unsupported', detail: 'service adoption is disabled for non-binary or package-managed daemons' };
    if (adoptionPrepared) return { status: 'accepted' };
    // No supported enqueue path means no unit should be installed either.
    if (platform !== 'linux') return { status: 'unsupported', detail: 'service adoption is only supported on systemd' };
    if (actionSignal?.aborted || host.hasTransactionRecovery()) return { status: 'unknown', detail: 'handover cancelled or filesystem recovery required' };
    // The manager is systemd: the preflight that admitted this handover established it.
    try {
      // Asynchronous, so the install's manager commands never hold the runtime that still serves.
      const manager = options.platformServiceManager;
      const installed = typeof manager.requestFromDaemon === 'function' ? await manager.requestFromDaemon('install') : manager.install();
      assertCurrent?.();
      if (installed.installed === false) return { status: 'failed', detail: 'service unit installation was not confirmed' };
      if (installed.actionError) return { status: 'failed', detail: installed.actionError };
      if (installed.lingerNote) logger.info(`DaemonServer: ${installed.lingerNote}`);
    } catch (error) {
      return { status: 'failed', detail: `service unit install failed: ${summarizeError(error)}` };
    }
    // A command that answers proves the user manager is reachable, while the runtime still serves.
    const probe = await command(['systemctl', '--user', 'show-environment'], actionSignal);
    if (probe.status !== 'accepted') return { status: probe.status, detail: `the systemd user manager did not answer${probe.detail ? ` (${probe.detail})` : ''}` };
    if (actionSignal?.aborted || host.hasTransactionRecovery()) return { status: 'unknown', detail: 'handover cancelled or filesystem recovery required' };
    const reload = await command(['systemctl', '--user', 'daemon-reload'], actionSignal);
    if (reload.status !== 'accepted') return reload;
    adoptionPrepared = true;
    return { status: 'accepted' };
  };
  return {
    preflight: (supervised) => {
      if (platform !== 'linux' && platform !== 'darwin') {
        return { supported: false, detail: 'Unattended service handover is unavailable on this platform.' };
      }
      try {
        assertCurrent?.();
        const status = readStatus();
        assertCurrent?.();
        if (status.platform !== (platform === 'darwin' ? 'launchd' : 'systemd')) {
          return {
            supported: false,
            detail: platform === 'darwin'
              ? 'Unattended service handover requires the launchd service manager.'
              : 'Unattended service handover requires the systemd service manager.',
          };
        }
        if (status.actionError) {
          return { supported: false, detail: 'The selected service is unavailable for unattended handover.' };
        }
        const name = status.serviceName?.trim() || requestedName;
        if (selectedService && (name !== selectedService.name || status.path !== selectedService.path
          || (platform === 'darwin' && (status.pid !== selectedService.pid || status.contents !== selectedService.contents)))) {
          return { supported: false, detail: 'The selected service identity or definition changed before unattended handover.' };
        }
        const isCurrentlySupervised = status.installed && status.running;
        if (!allowAdoption && !isCurrentlySupervised) {
          return {
            supported: false,
            supervised: false,
            detail: 'Unattended service adoption is disabled for non-binary or package-managed daemons.',
          };
        }
        if (supervised !== isCurrentlySupervised) {
          return { supported: false, detail: 'The selected service identity or supervision changed before unattended handover.' };
        }
        if (platform === 'darwin' && (!supervised || status.pid !== process.pid || !status.serviceName?.trim()
          || !status.path || typeof status.contents !== 'string' || typeof process.getuid !== 'function')) {
          return { supported: false, detail: 'Unattended launchd handover requires this process to own its selected loaded service.' };
        }
        selectedService ??= { name, path: status.path, pid: status.pid, contents: status.contents };
        serviceName = selectedService.name;
        return { supported: true, supervised: isCurrentlySupervised };
      } catch {
        return { supported: false, detail: 'The selected service manager could not be confirmed for unattended handover.' };
      }
    },
    ...(platform === 'darwin' ? {
      reserve: async (supervised: boolean, actionSignal: AbortSignal) => {
        if (!supervised || !selectedService || selectedService.pid !== process.pid) {
          throw new ServiceHandoverPreflightError('The selected launchd service does not belong to this process.');
        }
        const selected = selectedService;
        const source = readFileObservation(selected.path);
        const executablePath = options.updateArtifact?.execPath ?? process.execPath;
        const assertServiceCurrent = () => {
          // status().contents is redacted, so the raw file is compared with the raw file.
          actionSignal.throwIfAborted();
          if (host.hasTransactionRecovery()) throw new ServiceHandoverPreflightError('Filesystem recovery prevents service handover.');
          const status = options.platformServiceManager.status();
          if (status.platform !== 'launchd' || !status.installed || !status.running || status.pid !== process.pid
            || status.serviceName !== selected.name || status.path !== selected.path || status.contents !== selected.contents
            || fileObservationIdentity(selected.path) !== source.physical || !source.bytes.equals(readFileObservation(selected.path).bytes)) {
            throw new ServiceHandoverPreflightError('The original loaded launchd service changed during handover.');
          }
        };
        assertServiceCurrent();
        return await (options.reserveLaunchdHandover ?? reserveLaunchdHandover)({
          serviceName: selected.name,
          servicePath: selected.path,
          executablePath,
          uid: process.getuid!(),
          pid: process.pid,
          timeoutMs,
          assertServiceCurrent,
        }, actionSignal);
      },
    } : {}),
    isSupervised: () => {
      try {
        const status = readStatus();
        return status.installed && status.running;
      } catch {
        return false;
      }
    },
    prepareAdoption: async (actionSignal = signal) => prepareAdoption(actionSignal),
    adoptIntoService: async (actionSignal = signal) => {
      if (!allowAdoption) return { status: 'unsupported', detail: 'service adoption is disabled for non-binary or package-managed daemons' };
      const prepared = await prepareAdoption(actionSignal);
      if (prepared.status !== 'accepted') return prepared;
      if (actionSignal?.aborted || host.hasTransactionRecovery()) return { status: 'unknown', detail: 'handover cancelled or filesystem recovery required' };
      // --no-block observes enqueue acceptance without waiting on the replacement
      // to bind the listener still owned by this process.
      const adopted = await command(['systemctl', '--user', '--no-block', 'enable', '--now', `${serviceName}.service`], actionSignal);
      // The adopted unit starts at login: service.autostart records it, so the setting says what the service does.
      if (adopted.status === 'accepted' && options.configManager.get('service.autostart') !== true) {
        try { options.configManager.setDynamic('service.autostart', true); }
        catch (error) { logger.warn('DaemonServer: service.autostart could not be recorded after adoption', { error: summarizeError(error) }); }
      }
      return adopted;
    },
    restartService: async (actionSignal = signal) => {
      if (actionSignal?.aborted || host.hasTransactionRecovery()) return { status: 'unknown', detail: 'handover cancelled or filesystem recovery required' };
      // The manager on this platform is settled by detectPlatform; a manager
      // that is not there refuses the command, and its own words are the detail.
      if (platform === 'linux') {
        if (detectPlatform(String(options.configManager.get('service.platform')), platform) !== 'systemd') {
          return { status: 'unsupported', detail: 'service restart needs the systemd service manager (service.platform)' };
        }
        const restarted = await command(['systemctl', '--user', '--no-block', 'restart', `${serviceName}.service`], actionSignal);
        // systemctl runs in this service's control group. When the restart it
        // queued begins, systemd stops that group and SIGTERM can reach the
        // client before it exits on its own: the job was queued, and the stop
        // ending the client is the restart under way.
        if (restarted.status === 'unknown' && serviceCommandSignal(restarted) === 'SIGTERM') {
          return { status: 'accepted', detail: 'the service manager began the restart by stopping this service' };
        }
        return restarted;
      }
      if (platform !== 'darwin') return { status: 'unsupported', detail: 'no supported service restart handover' };
      // Being listed by launchd does not acknowledge a replacement job.
      // Desired restartOnFailure and the plist on disk do not establish the
      // policy loaded by launchd; KeepAlive may be disabled or stale. Until
      // an observed launchd handover exists, never turn that inference into
      // a successful exit (even when both desired and on-disk values are true).
      return { status: 'unknown', detail: 'launchd restart-by-exit has no observed manager acknowledgement; loaded KeepAlive policy is unverified' };
    },
  };
}

/**
 * Restart this daemon through its service manager, the path a self-update's
 * restart takes. Decided now, done later: `by-hand` when this daemon was
 * started by hand (no service runs it), `failed` when it cannot restart
 * itself (already stopping, or no systemd service manager on Linux), with
 * nothing done; otherwise `restarting` and `begin`, which the caller runs
 * once its reply is written: the manager's stop closes the listener with
 * every open connection, so a restart begun before the reply cut it off. A
 * manager that refuses then is told to the owner with its own words.
 */
export function restartLifecycleThroughService(host: LifecycleHostCallbacks): {
  readonly outcome: 'restarting' | 'by-hand' | 'failed';
  readonly detail?: string | undefined;
  readonly begin?: (() => void) | undefined;
} {
  if (host.isStopping()) return { outcome: 'failed', detail: 'the daemon is already stopping' };
  const actions = buildLifecycleServiceActions(host, undefined, host.assertArtifactCurrent);
  if (!actions.isSupervised()) return { outcome: 'by-hand' };
  // The refusals restartService would give, given here so the reply says them (restartService's own words).
  const platform = host.options.servicePlatform ?? process.platform;
  if (platform === 'darwin') return { outcome: 'failed', detail: 'launchd restart-by-exit has no observed manager acknowledgement; loaded KeepAlive policy is unverified' };
  if (platform !== 'linux') return { outcome: 'failed', detail: 'no supported service restart handover' };
  if (detectPlatform(String(host.options.configManager.get('service.platform')), platform) !== 'systemd') {
    return { outcome: 'failed', detail: 'service restart needs the systemd service manager (service.platform)' };
  }
  const begin = (): void => {
    void Promise.resolve(actions.restartService()).then((requested) => {
      const status = requested === undefined ? 'accepted' : requested.status;
      if (status !== 'accepted') {
        host.alertOwner(`The daemon could not restart itself to finish the group action (${requested?.detail ?? `the service manager answered ${status}`}). Restart this daemon to finish it.`);
      }
    }).catch((error: unknown) => {
      host.alertOwner(`The daemon could not restart itself to finish the group action (${summarizeError(error)}). Restart this daemon to finish it.`);
    });
  };
  return { outcome: 'restarting', begin };
}

/**
 * A setting that takes effect only at the daemon's start changed: the daemon restarts itself through its service,
 * once the change's own answer has gone (the restart begins on the next turn of the event loop, after the reply the
 * write is part of). A daemon no service manager runs, or one that cannot restart itself, says so to the owner: the
 * setting is kept and applies at the next start.
 */
export function restartLifecycleToApply(host: LifecycleHostCallbacks, label: string): 'restarting' | 'by-hand' | 'failed' {
  const restarted = restartLifecycleThroughService(host);
  if (restarted.outcome === 'restarting' && restarted.begin) {
    const begin = restarted.begin;
    setImmediate(begin);
  } else if (restarted.outcome === 'by-hand') {
    host.alertOwner(`${label} is changed and kept; it takes effect when the daemon starts again, and no service manager runs this daemon to restart it. Restart the daemon to apply it now.`);
  } else {
    host.alertOwner(`${label} is changed and kept, but the daemon could not restart itself to apply it (${restarted.detail ?? 'no reason given'}). Restart the daemon to apply it now.`);
  }
  return restarted.outcome;
}

/** Owns the boot-edge service promotion timer, handover task, and abort handle. */
export class LifecycleBootPromoter {
  private promotionTimer: ReturnType<typeof setInterval> | null = null;
  private promotionTask: Promise<void> | null = null;
  private promotionHandover: NativeHandover | undefined;
  private promotionAbort: AbortController | null = null;
  private promotionAttempted = false;
  /** The promotion handed over and asked the process to exit; nothing about it is stale. */
  private promotionExited = false;

  constructor(private readonly host: LifecycleHostCallbacks) {}

  get handover(): NativeHandover | undefined { return this.promotionHandover; }
  get activeTask(): Promise<void> | null { return this.promotionTask; }
  get hasPendingTimerOrTask(): boolean { return this.promotionTimer !== null || this.promotionTask !== null; }

  abortIfRunning(): void {
    this.promotionAbort?.abort();
  }

  clearTimer(): void {
    if (this.promotionTimer) {
      clearInterval(this.promotionTimer);
      this.promotionTimer = null;
    }
  }

  resetUnexitedAfterStop(forHandover: boolean): void {
    // A promotion that did not end in an exit leaves nothing for a later
    // in-process start to inherit: its settled handover would otherwise be
    // handed to the next start as if that start were being handed over.
    if (!forHandover && !this.promotionTask && this.promotionHandover && !this.promotionExited) {
      this.promotionHandover = undefined;
      this.promotionAttempted = false;
    }
  }

  /**
   * Boot-edge service promotion, independent of updates: a STANDALONE
   * unsupervised daemon (spawned detached by a surface) installs its service
   * unit and hands over to the supervised instance at its first idle moment
   *, a freshly-spawned daemon at the latest version no longer stays
   * unref()'d forever waiting for an update swap to promote it. Embedded
   * daemons (no updateArtifact identity) never self-promote: exiting would
   * kill the host process. service.enabled=false opts out; a platform
   * without a service manager is left alone.
   */
  promoteAtBoot(blockedByTerminalState: boolean): void {
    const { options } = this.host;
    if (this.host.hasTransactionRecovery() || blockedByTerminalState) return;
    if (!options.updateArtifact || options.updateArtifact.customUpdateCommandOnly) return;
    // Adoption currently has an acknowledged enqueue path only on systemd.
    // Check before creating a handover or stopping the live runtime: discovering
    // an unsupported platform after cleanup leaves a running process offline.
    if ((options.servicePlatform ?? process.platform) !== 'linux') return;
    // A daemon running out of an overridden home is a throwaway by definition,
    // and a throwaway must not become the machine's daemon. See
    // `hasOverriddenHome`, this exact promotion put a scratchpad daemon in
    // charge of the owner's machine and their real Telegram bot.
    //
    // Checked BEFORE `service.enabled`, deliberately: isolation must not
    // depend on the isolated process having written its own opt-out.
    if (options.hasOverriddenHome === true) {
      logger.info('DaemonServer: home was overridden, skipping boot promotion', {
        detail: 'a daemon running from a non-default home never adopts the machine service unit',
      });
      return;
    }
    // The owner's choice of a machine without a daemon service (the installers'
    // --no-service, goodvibes-daemon uninstall-service, or the setting): a
    // daemon setting, so this is the value every program and installer wrote.
    if (options.configManager.get('service.enabled') === false) return;
    // Only a compiled binary may self-promote: a source/dev run would install a
    // unit whose ExecStart reconstructs a dev command line for a binary and fail
    // on the next boot. A dev checkout stays session-only.
    const isCompiled = options.isCompiledBinary ?? (() => isCompiledBinaryInvocation(currentProcessSignals()));
    if (!isCompiled()) {
      logger.info('DaemonServer: source/dev run, skipping boot promotion (only a compiled binary self-promotes)');
      return;
    }
    if (this.promotionAttempted || this.promotionTask || this.promotionTimer || this.host.isStopping()) return;
    const actions = buildLifecycleServiceActions(this.host, undefined, this.host.assertArtifactCurrent);
    // The same reading the handover below is created from (one query for both).
    if (actions.isSupervised()) return; // already supervised
    let prepared: PreparedServiceHandover | undefined;
    try { prepared = prepareServiceHandover(actions); }
    catch {
      logger.warn('DaemonServer: boot promotion requires a confirmed systemd handover; the current runtime was left running');
      return;
    }
    const attempt = (): void => {
      if (this.host.isStopping() || this.host.hasTransactionRecovery() || this.promotionAttempted || !options.isIdle()) return;
      this.promotionAttempted = true;
      if (this.promotionTimer) clearInterval(this.promotionTimer);
      this.promotionTimer = null;
      const abort = new AbortController();
      this.promotionAbort = abort;
      // Record task ownership before its synchronous stop hook can reenter.
      let runtimeStopped = false;
      let exitRequested = false;
      let refusedBeforeStop = false;
      this.promotionTask = Promise.resolve().then(async () => {
        try {
          if (abort.signal.aborted) return;
          this.host.assertArtifactCurrent?.();
          // The unit install and manager reload happen while the runtime still
          // serves; a refusal here leaves a working daemon, not a stopped one.
          // `prepare` ends with the one service reading before the stop.
          const ready = await prepareHandoverBeforeStop(prepared, abort.signal);
          if (abort.signal.aborted) return;
          if (ready.status !== 'accepted') {
            refusedBeforeStop = true;
            this.host.reportIncompleteHandover('boot promotion', ready);
            return;
          }
          runtimeStopped = true;
          try { await options.stopGracefully?.(); }
          catch (error) {
            drainOwned(error);
            this.host.reportIncompleteHandover('boot promotion', { status: 'failed', detail: 'owned runtime cleanup did not complete; no service handover was requested' });
            return;
          }
          if (abort.signal.aborted || this.host.hasTransactionRecovery()) {
            this.host.reportIncompleteHandover('boot promotion', { status: 'unknown', detail: 'handover cancelled during orderly stop or filesystem recovery is required' });
            return;
          }
          this.host.assertArtifactCurrent?.();
          const outcome = await prepared?.request(abort.signal);
          this.host.assertArtifactCurrent?.();
          if (abort.signal.aborted || this.host.hasTransactionRecovery()) return;
          if (outcome?.status !== 'accepted') {
            this.host.reportIncompleteHandover('boot promotion', outcome ?? { status: 'unknown', detail: 'no outcome returned' });
            return;
          }
          logger.info('DaemonServer: service start enqueue accepted; handing over (replacement health not yet known)');
          flushActivityLogSync();
          exitRequested = true;
          this.promotionExited = true;
          (options.exitProcess ?? ((code: number) => process.exit(code)))(0);
        } catch (error) {
          exitRequested = false;
          this.promotionExited = false;
          if (!abort.signal.aborted) this.host.reportIncompleteHandover('boot promotion', { status: 'failed', detail: summarizeError(error) });
        } finally {
          if (runtimeStopped && !exitRequested && !abort.signal.aborted) this.host.exitAfterIncompleteHandover('boot promotion');
        }
      }).finally(() => { this.promotionTask = null; this.promotionAbort = null; });
      this.promotionHandover = Object.freeze({ state: 'handover' as const, drain: this.promotionTask, cancel: () => this.host.beginStopping(false), resumed: () => refusedBeforeStop });
      void this.promotionTask.catch(() => {});
    };
    attempt();
    if (this.promotionAttempted) return;
    const retryMs = Math.max(1_000, options.promotionRetryMs ?? 60_000);
    this.promotionTimer = setInterval(attempt, retryMs);
    (this.promotionTimer as { unref?: () => void }).unref?.();
  }
}

/**
 * Watches `service.autostart` and service-definition settings (`service.restartOnFailure`,
 * `service.logPath`), keeping the installed machine service definition and autostart in sync.
 */
export class LifecycleServiceWatchers {
  /** The service.autostart subscription, while this daemon applies the setting. */
  private autostartWatch: (() => void) | null = null;
  /** The subscriptions to the settings the service definition is written from. */
  private definitionWatch: (() => void)[] = [];

  constructor(
    private readonly host: LifecycleHostCallbacks,
    private readonly promoter: LifecycleBootPromoter,
  ) {}

  stop(): void {
    this.autostartWatch?.();
    this.autostartWatch = null;
    for (const unsubscribe of this.definitionWatch) unsubscribe();
    this.definitionWatch = [];
  }

  /**
   * The settings the service definition is written from (`service.restartOnFailure`,
   * `service.logPath`) are written into it on every save, however it was made
   * (a settings screen, /settings set, goodvibes-daemon config set through the
   * config watcher, the API), and once at start for a save made while no
   * daemon ran: what `goodvibes-daemon refresh-service` does. Only the running
   * service rewrites its own definition, and only one GoodVibes wrote; it
   * takes effect at the next daemon start, and nothing is restarted. Cost: one
   * definition read per save, and one write and one service-manager reload
   * when it changed.
   */
  watchServiceDefinition(): void {
    const { options } = this.host;
    if (this.definitionWatch.length > 0 || options.hasOverriddenHome === true) return;
    // A source/dev run would write its own dev command line into the definition, as boot promotion refuses to.
    const isCompiled = options.isCompiledBinary ?? (() => isCompiledBinaryInvocation(currentProcessSignals()));
    if (!isCompiled()) return;
    const config = options.configManager;
    const manager = options.platformServiceManager;
    const rewrite = (when: string): void => {
      if (this.host.isStopping() || this.promoter.activeTask) return;
      if (config.get('service.enabled') === false) return;
      void manager.statusAsync().then(async (status) => {
        // A daemon not running as its service leaves the definition to the service's own process (the same reading as isSupervised).
        if (!status.installed || !status.running || status.actionError) return;
        let contents: string;
        try { contents = readFileSync(status.path, 'utf-8'); } catch { return; }
        if (!isProductServiceDefinition(contents)) {
          this.host.alertOwner(`A service setting was saved (${when}), but ${status.path} is a service definition GoodVibes did not write, so it was not rewritten.`);
          return;
        }
        if (manager.installedDefinitionMatches()) return;
        const written = await manager.refreshAsync();
        if (written.actionError) this.host.alertOwner(`A service setting was saved (${when}), but the service definition was not fully rewritten: ${written.actionError}`);
        else logger.info(`DaemonServer: the service definition at ${written.path} was rewritten with the saved service settings (${when}); it takes effect at the next daemon start`);
      }).catch((error: unknown) => {
        this.host.alertOwner(`A service setting was saved (${when}), but the service definition was not rewritten: ${summarizeError(error)}`);
      });
    };
    this.definitionWatch = SERVICE_DEFINITION_SETTINGS.map((key) => config.subscribe(key, () => rewrite('changed')));
    if (this.promoter.hasPendingTimerOrTask) return;
    rewrite('at start');
  }

  /**
   * service.autostart acts here and only here, however it was set (a settings
   * screen, /settings set, goodvibes-daemon config set, the API, a
   * hand edit of the daemon's settings file, which the config watcher reports):
   * each change is applied to the service manager, and once at start, to an
   * installed service, so a value set while no daemon ran is applied too. A
   * daemon under an overridden home never touches the machine's service, and
   * service.enabled false leaves it alone. Cost: one service-manager command per
   * change and one at start.
   */
  watchAutostart(): void {
    const { options } = this.host;
    if (this.autostartWatch || options.hasOverriddenHome === true) return;
    const config = options.configManager;
    const manager = options.platformServiceManager;
    const apply = (when: string): void => {
      // A handover in progress settles the service itself; this process is about to exit.
      if (this.host.isStopping() || this.promoter.activeTask) return;
      if (config.get('service.enabled') === false) return;
      const wanted = config.get('service.autostart') === true;
      void manager.applyAutostart().then((status) => {
        if (status.actionError) this.host.alertOwner(`service.autostart ${wanted ? 'on' : 'off'} (${when}) was not fully applied: ${status.actionError}`);
        else logger.info(`DaemonServer: service.autostart ${wanted ? 'on' : 'off'} applied (${when}): the service ${status.autostart ? 'starts' : 'does not start'} at login`);
        if (status.lingerNote) logger.info(`DaemonServer: ${status.lingerNote}`);
      }).catch((error: unknown) => {
        this.host.alertOwner(`service.autostart ${wanted ? 'on' : 'off'} (${when}) was not applied: ${summarizeError(error)}`);
      });
    };
    this.autostartWatch = config.subscribe('service.autostart', () => apply('changed'));
    if (this.promoter.hasPendingTimerOrTask) return;
    // An installed service whose state cannot be read is said to the owner; an uninstalled or turned-off one stays quiet.
    const unchecked = (reason: string): void => {
      this.host.alertOwner(`service.autostart could not be checked at start: ${reason}; it is applied the next time the setting changes`);
    };
    void manager.statusAsync().then((status) => {
      if (!status.installed) return;
      if (status.actionError) unchecked(status.actionError);
      else apply('at start');
    }).catch((error: unknown) => { unchecked(summarizeError(error)); });
  }
}
