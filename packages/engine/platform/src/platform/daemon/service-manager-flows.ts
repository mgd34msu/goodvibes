import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ConfigManager } from '../config/manager.js';
import {
  assertValidServiceName,
  commandFailureText,
  definitionPath,
  detectPlatform,
  endedBySignal,
  LAUNCHD_RELEASE_POLL_MS,
  LAUNCHD_RELEASE_POLLS,
  LAUNCHD_RELEASE_SECONDS,
  launchdDomain,
  launchdTarget,
  launchdUnreachable,
  parseSystemdMajorVersion,
  readLaunchdJob,
  redactDefinitionSecrets,
  renderLaunchdPlist,
  renderSystemdUnit,
  renderWindowsCommand,
  resolveLogPath,
  resolveServiceName,
  suggestedCommands,
  windowsCreateArgs,
  type ManagedServiceActionResult,
  type ManagedServiceDefinition,
  type ManagedServicePaths,
  type ManagedServicePlatform,
  type ManagedServiceStatus,
  type ServiceFlow,
} from './service-manager-templates.js';

/**
 * How long a blocking start, stop or restart may take. The manager answers
 * only once the job is done, and a stop waits for the daemon's own orderly
 * shutdown (systemd allows 90 s by default before it kills), so the query
 * bound would end the client while the job it asked for still runs.
 */
export const SERVICE_JOB_TIMEOUT_MS = 120_000;

export interface PidRecord {
  readonly pid: number;
  readonly startTime?: string | undefined;
}

export interface ServiceFlowHost {
  readonly configManager: ConfigManager;
  readonly workingDirectory: string;
  readonly stateDirectory: string;
  readonly defaultServiceName?: string | undefined;
  readonly assertCurrent: () => void;
  readonly isEnabled: () => boolean;
  readonly startsAtLogin: () => boolean;
  readonly requireEnabled: (operation: string) => void;
  readonly statePaths: () => ManagedServicePaths;
  readonly pidPath: (platform: ManagedServicePlatform) => string;
  readonly resolveDefinition: () => ManagedServiceDefinition;
  readonly readPidRecord: (path: string) => PidRecord | undefined;
  readonly isServiceProcess: (record: PidRecord) => boolean;
}

export function* registrationPendingFlow(host: ServiceFlowHost): ServiceFlow<boolean> {
  host.assertCurrent();
  const platform = detectPlatform(String(host.configManager.get('service.platform')));
  const serviceName = resolveServiceName(host.configManager, host.defaultServiceName);
  if (platform === 'systemd') {
    const result = yield { run: ['systemctl', '--user', 'show', '-p', 'NeedDaemonReload', '-p', 'LoadState', `${serviceName}.service`] };
    if ((result.status ?? 1) !== 0) return true;
    const properties = new Map((result.stdout ?? '').split('\n').map((line) => {
      const at = line.indexOf('=');
      return [line.slice(0, at).trim(), line.slice(at + 1).trim()] as const;
    }));
    return properties.get('NeedDaemonReload') !== 'no' || properties.get('LoadState') !== 'loaded';
  }
  if (platform === 'windows') {
    const result = yield { run: ['schtasks', '/Query', '/TN', serviceName] };
    return (result.status ?? 1) !== 0;
  }
  return false;
}

export function* autostartFlow(host: ServiceFlowHost): ServiceFlow<ManagedServiceStatus> {
  host.assertCurrent();
  host.requireEnabled('change whether the service starts at login');
  const on = host.startsAtLogin();
  let status = yield* statusFlow(host);
  if (status.platform === 'manual') {
    return {
      ...status,
      lastAction: 'autostart',
      ...(on ? { actionError: 'the manual platform never starts the daemon at login; set service.platform to systemd, launchd or windows' } : {}),
    };
  }
  let lingerNote: string | undefined;
  if (on && !status.installed) {
    const installed = yield* installFlow(host);
    if (installed.actionError) return { ...installed, lastAction: 'autostart' };
    lingerNote = installed.lingerNote;
    status = installed;
  }
  let actionError: string | undefined;
  if (status.installed && status.platform === 'systemd') {
    const result = yield { run: ['systemctl', '--user', on ? 'enable' : 'disable', `${status.serviceName}.service`] };
    if ((result.status ?? 1) !== 0) actionError = `systemctl --user ${on ? 'enable' : 'disable'} failed: ${commandFailureText(result)}`;
  } else if (status.installed && status.platform === 'launchd') {
    // The LaunchAgent's RunAtLoad is written from the setting; a running job keeps running.
    actionError = (yield* installFlow(host, false)).actionError ?? undefined;
  } else if (status.installed && status.platform === 'windows' && !on) {
    actionError = 'a Windows logon task starts the daemon at login while it is installed; goodvibes service uninstall removes it';
  }
  return {
    ...(yield* statusFlow(host)),
    lastAction: 'autostart',
    ...(actionError === undefined ? {} : { actionError }),
    ...(lingerNote ? { lingerNote } : {}),
  };
}

export function* statusFlow(host: ServiceFlowHost): ServiceFlow<ManagedServiceStatus> {
  host.assertCurrent();
  const platform = detectPlatform(String(host.configManager.get('service.platform')));
  const serviceName = resolveServiceName(host.configManager, host.defaultServiceName);
  const path = definitionPath(platform, serviceName, host.statePaths());
  if (!host.isEnabled()) {
    const definition = host.resolveDefinition();
    return {
      platform,
      serviceName,
      path,
      installed: false,
      autostart: false,
      running: false,
      logPath: resolveLogPath(host.configManager, platform, host.workingDirectory, host.stateDirectory),
      commandPreview: [definition.command, ...definition.args].join(' '),
      suggestedCommands: [],
      lastAction: 'status',
      actionError: 'service management is turned off (see the service.enabled setting)',
    };
  }
  const installed = existsSync(path);
  const { running, pid, unreachable } = yield* runningFlow(host, platform, serviceName);
  const definition = host.resolveDefinition();
  return {
    platform,
    serviceName,
    path,
    installed,
    // systemd's enablement and the LaunchAgent's RunAtLoad follow service.autostart
    // (applyAutostart, install and start keep them so); a logon task starts at
    // login while installed; the manual platform never does.
    autostart: platform === 'manual' ? false : platform === 'windows' ? installed : installed && host.startsAtLogin(),
    running,
    ...(pid !== undefined && running ? { pid } : {}),
    logPath: resolveLogPath(host.configManager, platform, host.workingDirectory, host.stateDirectory),
    commandPreview: installed ? path : [definition.command, ...definition.args].join(' '),
    contents: installed ? redactDefinitionSecrets(readFileSync(path, 'utf-8')) : undefined,
    suggestedCommands: suggestedCommands(platform, path, serviceName),
    lastAction: 'status',
    ...(unreachable ? { actionError: unreachable } : {}),
  };
}

export function* installFlow(host: ServiceFlowHost, ensureLinger = true): ServiceFlow<ManagedServiceStatus> {
  host.assertCurrent();
  host.requireEnabled(ensureLinger ? 'install service' : 'refresh service');
  const platform = detectPlatform(String(host.configManager.get('service.platform')));
  const serviceName = resolveServiceName(host.configManager, host.defaultServiceName);
  const definition = host.resolveDefinition();
  assertValidServiceName(definition.name);
  const path = definitionPath(platform, serviceName, host.statePaths());
  const contents = platform === 'systemd'
    ? renderSystemdUnit(definition, yield* systemdMajorVersionFlow())
    : platform === 'launchd'
      ? renderLaunchdPlist(definition, host.startsAtLogin())
      : platform === 'windows'
        ? renderWindowsCommand(definition)
        : [definition.command, ...definition.args].join(' ');
  host.assertCurrent();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  host.assertCurrent();
  // Owner-only: the definition names this user's homes and executable.
  writeFileSync(path, `${contents}\n`, { encoding: 'utf-8', mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* a platform without POSIX modes */ }
  // Without the reload, systemd keeps acting on the previously loaded unit.
  const registrationError = yield* registerInstalledDefinitionFlow(platform, definition);
  const lingerNote = platform === 'systemd' && ensureLinger ? yield* ensureLingerFlow() : undefined;
  return {
    ...(yield* statusFlow(host)),
    lastAction: 'install',
    ...(registrationError === undefined ? {} : { actionError: registrationError }),
    ...(lingerNote ? { lingerNote } : {}),
  };
}

/** Makes the platform pick up a freshly written definition; returns the failure text, or undefined. */
function* registerInstalledDefinitionFlow(platform: ManagedServicePlatform, definition: ManagedServiceDefinition): ServiceFlow<string | undefined> {
  const argv = platform === 'systemd' ? ['systemctl', '--user', 'daemon-reload']
    : platform === 'windows' ? ['schtasks', ...windowsCreateArgs(definition)]
      : undefined;
  if (argv === undefined) return undefined;
  const result = yield { run: argv };
  if ((result.status ?? 1) === 0) return undefined;
  return `${argv.slice(0, 2).join(' ')} failed: ${commandFailureText(result)}`;
}

/** systemd major version, or null when unreadable. */
function* systemdMajorVersionFlow(): ServiceFlow<number | null> {
  const result = yield { run: ['systemctl', '--version'] };
  if (result.status !== 0) return null;
  return parseSystemdMajorVersion(result.stdout);
}

/**
 * A user unit with WantedBy=default.target only starts when its user logs
 * in. Lingering starts the user's systemd instance at boot, so the daemon
 * comes up on a machine nobody has logged into.
 */
function* ensureLingerFlow(): ServiceFlow<string> {
  const user = process.env.USER ?? process.env.LOGNAME ?? '';
  if (!user) {
    return 'lingering: could not determine the current user, the daemon starts at login rather than at boot. Enable it once yourself with: loginctl enable-linger <user>';
  }
  const lingerEnabled = (readback: ManagedServiceActionResult): boolean => readback.status === 0 && (readback.stdout ?? '').trim() === 'Linger=yes';
  const readback: readonly string[] = ['loginctl', 'show-user', user, '--property=Linger'];
  if (lingerEnabled(yield { run: readback })) {
    return `lingering: already enabled for ${user}, the daemon starts at boot.`;
  }
  yield { run: ['loginctl', 'enable-linger', user] };
  if (lingerEnabled(yield { run: readback })) {
    return `lingering: enabled for ${user}, the daemon starts at boot.`;
  }
  return `lingering: could not be enabled (polkit may require an interactive session), the daemon starts at login rather than at boot. Enable it once yourself with: loginctl enable-linger ${user}`;
}

export function* uninstallFlow(host: ServiceFlowHost, fromDaemon: boolean): ServiceFlow<ManagedServiceStatus> {
  host.assertCurrent();
  host.requireEnabled('uninstall service');
  const status = yield* statusFlow(host);
  let actionError: string | undefined;
  let accepted: string | undefined;
  let pendingSince: number | undefined;
  if (existsSync(status.path)) {
    const self = fromDaemon && (yield* runsThisDaemonFlow(status));
    if (self && status.platform === 'systemd') {
      // Unregister and remove while this process still runs; the stop that ends
      // it is queued last and not waited for.
      const disable = yield { run: ['systemctl', '--user', 'disable', `${status.serviceName}.service`] };
      if ((disable.status ?? 1) !== 0) {
        actionError = `systemctl --user disable failed, so the service was left installed and running: ${commandFailureText(disable)}`;
      } else {
        host.assertCurrent();
        rmSync(status.path, { force: true });
        yield { run: ['systemctl', '--user', 'daemon-reload'] };
        const stop = yield { run: ['systemctl', '--user', '--no-block', 'stop', `${status.serviceName}.service`] };
        if ((stop.status ?? 1) !== 0) actionError = `the service was removed, but systemctl --user stop failed, so this daemon is still running: ${commandFailureText(stop)}`;
        else accepted = 'The service was removed and its stop is queued: this daemon stops after this answer and will not start at login again.';
      }
    } else if (self && status.platform === 'launchd') {
      // launchd ends this process the moment the job is booted out, so the file goes first.
      host.assertCurrent();
      rmSync(status.path, { force: true });
      const detached = yield { detach: ['launchctl', 'bootout', launchdTarget(status.serviceName)] };
      if (detached.status !== 0) actionError = `the service file was removed, but launchctl bootout could not be started, so this daemon is still running: ${commandFailureText(detached)}`;
      else {
        accepted = 'The service file was removed and launchd was asked to unload the job; nothing has seen it unload yet. This daemon stops when it does and will not start at login again.';
        pendingSince = Date.now();
      }
    } else {
      const teardown: ReadonlyArray<{ readonly argv: readonly string[]; readonly bestEffort?: boolean }> = status.platform === 'systemd'
        ? [{ argv: ['systemctl', '--user', 'disable', '--now', `${status.serviceName}.service`] }]
        : status.platform === 'launchd'
          ? [{ argv: ['launchctl', 'bootout', launchdTarget(status.serviceName)], bestEffort: true }]
          : status.platform === 'windows'
            ? [{ argv: ['schtasks', '/End', '/TN', status.serviceName], bestEffort: true }, { argv: ['schtasks', '/Delete', '/TN', status.serviceName, '/F'] }]
            : [];
      for (const { argv, bestEffort } of teardown) {
        const result = yield { run: argv };
        if ((result.status ?? 1) !== 0 && !bestEffort && actionError === undefined) {
          actionError = `${argv.slice(0, 2).join(' ')} failed, so the service may still be running: ${commandFailureText(result)}`;
        }
        // A job launchd booted out may still be held for a moment; the final status must not read it as running.
        if (status.platform === 'launchd' && result.status === 0) yield* launchdReleaseFlow(launchdTarget(status.serviceName));
      }
      host.assertCurrent();
      rmSync(status.path, { force: true });
      if (status.platform === 'systemd') yield { run: ['systemctl', '--user', 'daemon-reload'] };
    }
  }
  const pidPath = host.pidPath(status.platform);
  if (existsSync(pidPath) && accepted === undefined) {
    host.assertCurrent();
    rmSync(pidPath, { force: true });
  }
  // After a queued stop of this daemon the manager is not asked again: the answer is the state it was asked from.
  const after = accepted === undefined ? yield* statusFlow(host) : { ...status, installed: false, contents: undefined };
  return {
    ...after,
    lastAction: 'uninstall',
    ...(actionError === undefined ? {} : { actionError }),
    ...(accepted === undefined ? {} : { accepted }),
    ...(pendingSince === undefined ? {} : { pending: { check: 'goodvibes service status', since: pendingSince } }),
  };
}

/**
 * Whether the service is this daemon: launchd names its pid; systemd is
 * asked for the unit's main pid (one more command, only on a stop, restart or
 * uninstall asked of the daemon).
 */
function* runsThisDaemonFlow(status: ManagedServiceStatus): ServiceFlow<boolean> {
  if (!status.installed || !status.running) return false;
  if (status.platform === 'launchd') return status.pid === process.pid;
  if (status.platform !== 'systemd') return false;
  const result = yield { run: ['systemctl', '--user', 'show', '-p', 'MainPID', '--value', `${status.serviceName}.service`] };
  const mainPid = (result.status ?? 1) === 0 ? Number((result.stdout ?? '').trim()) : Number.NaN;
  // Unreadable: a running unit asked from inside the daemon is taken to be it,
  // since waiting on a stop that ends this process would lose the answer.
  if (!Number.isInteger(mainPid)) return true;
  return mainPid === process.pid;
}

export function* platformActionFlow(
  host: ServiceFlowHost,
  platform: ManagedServicePlatform,
  action: 'start' | 'stop' | 'restart',
  fromDaemon: boolean,
): ServiceFlow<ManagedServiceStatus> {
  const serviceName = resolveServiceName(host.configManager, host.defaultServiceName);
  const path = definitionPath(platform, serviceName, host.statePaths());
  if (fromDaemon && action !== 'start' && (platform === 'systemd' || platform === 'launchd')) {
    const before = yield* statusFlow(host);
    if (yield* runsThisDaemonFlow(before)) {
      if (platform === 'systemd') {
        // The stop reaches this process after the answer: the manager is asked to queue the job, not to wait for it.
        const queued = yield { run: ['systemctl', '--user', '--no-block', action, `${serviceName}.service`] };
        // The client runs in this service's control group: the stop it queued
        // can end it with SIGTERM before it exits, and that stop is the job.
        const stoppedWithService = queued.status === null && endedBySignal.get(queued) === 'SIGTERM';
        if ((queued.status ?? 1) !== 0 && !stoppedWithService) return { ...before, lastAction: action, actionError: commandFailureText(queued) };
        return {
          ...before,
          lastAction: action,
          accepted: action === 'restart'
            ? 'The service manager accepted the restart: this daemon stops after this answer and comes back in a few seconds.'
            : 'The service manager accepted the stop: this daemon stops after this answer.',
        };
      }
      // launchd stops and starts the job itself, so nothing depends on this
      // process outliving the stop; but launchctl answers only after this
      // daemon has answered, so the receipt says what was asked, not done.
      const detached = yield {
        detach: action === 'restart'
          ? ['launchctl', 'kickstart', '-k', launchdTarget(serviceName)]
          : ['launchctl', 'bootout', launchdTarget(serviceName)],
      };
      if (detached.status !== 0) return { ...before, lastAction: action, actionError: `launchctl could not be started: ${commandFailureText(detached)}` };
      return {
        ...before,
        lastAction: action,
        accepted: action === 'restart'
          ? 'Asked launchd to restart the service; nothing has seen it come back yet. This daemon stops after this answer.'
          : 'Asked launchd to stop the service; nothing has seen it stop yet. This daemon stops when launchd stops it.',
        pending: { check: 'goodvibes service status', since: Date.now() },
      };
    }
  }
  if (platform === 'launchd') {
    const actionError = yield* launchdActionFlow(host, action, serviceName, path);
    return {
      ...(yield* statusFlow(host)),
      lastAction: action,
      ...(actionError === undefined ? {} : { actionError }),
    };
  }
  // Each step is an argv plus a bestEffort flag.
  const steps: ReadonlyArray<{ readonly argv: readonly string[]; readonly bestEffort?: boolean }> = platform === 'systemd'
    // Starting enables the unit at login only when service.autostart says so.
    ? [{
      argv: action === 'start' && host.startsAtLogin()
        ? ['systemctl', '--user', 'enable', '--now', `${serviceName}.service`]
        : ['systemctl', '--user', action, `${serviceName}.service`],
    }]
    : platform === 'windows'
      ? action === 'restart'
        ? [
          { argv: ['schtasks', '/End', '/TN', serviceName], bestEffort: true },
          { argv: ['schtasks', '/Run', '/TN', serviceName] },
        ]
        : [{ argv: ['schtasks', action === 'start' ? '/Run' : '/End', '/TN', serviceName] }]
      : [];
  if (steps.length === 0) {
    return {
      ...(yield* statusFlow(host)),
      lastAction: action,
      actionError: `Unsupported platform action: ${platform}`,
    };
  }
  let actionError: string | undefined;
  for (const step of steps) {
    const result = yield { run: step.argv, timeoutMs: SERVICE_JOB_TIMEOUT_MS };
    if ((result.status ?? 1) !== 0 && !step.bestEffort) {
      actionError = commandFailureText(result);
      break;
    }
  }
  return {
    ...(yield* statusFlow(host)),
    lastAction: action,
    ...(actionError === undefined ? {} : { actionError }),
  };
}

/**
 * A start, stop or restart of the launchd agent in the user's GUI domain;
 * returns the failure text, or undefined.
 */
function* launchdActionFlow(host: ServiceFlowHost, action: 'start' | 'stop' | 'restart', serviceName: string, path: string): ServiceFlow<string | undefined> {
  const target = launchdTarget(serviceName);
  const job = readLaunchdJob(yield { run: ['launchctl', 'print', target] });
  if (!job.reachable) return launchdUnreachable();
  if (action === 'start' && job.loaded) {
    const kicked = yield { run: ['launchctl', 'kickstart', target] };
    return (kicked.status ?? 1) === 0 ? undefined : commandFailureText(kicked);
  }
  if (action !== 'start' && job.loaded) {
    const booted = yield { run: ['launchctl', 'bootout', target] };
    if ((booted.status ?? 1) !== 0) return commandFailureText(booted);
    const released = yield* launchdReleaseFlow(target);
    if (released === 'unreachable') return launchdUnreachable();
    if (!released) {
      return action === 'stop'
        ? `launchd still held ${target} ${LAUNCHD_RELEASE_SECONDS} seconds after it was booted out`
        : `launchd still held ${target} ${LAUNCHD_RELEASE_SECONDS} seconds after it was booted out, so its definition was not loaded again; load it with: launchctl bootstrap ${launchdDomain()} ${path}`;
    }
  }
  if (action === 'stop') return undefined;
  const loaded = yield { run: ['launchctl', 'bootstrap', launchdDomain(), path] };
  if ((loaded.status ?? 1) !== 0) return commandFailureText(loaded);
  // Without RunAtLoad (service.autostart off) loading the job does not run it.
  if (host.startsAtLogin()) return undefined;
  const kicked = yield { run: ['launchctl', 'kickstart', target] };
  return (kicked.status ?? 1) === 0 ? undefined : commandFailureText(kicked);
}

/**
 * After a `bootout`: whether launchd has let go of the job, looked for with
 * `print` until it no longer finds it, at most {@link LAUNCHD_RELEASE_SECONDS}.
 */
function* launchdReleaseFlow(target: string): ServiceFlow<boolean | 'unreachable'> {
  for (let attempt = 0; attempt < LAUNCHD_RELEASE_POLLS; attempt++) {
    if (attempt > 0) yield { pause: LAUNCHD_RELEASE_POLL_MS };
    const job = readLaunchdJob(yield { run: ['launchctl', 'print', target] });
    if (!job.reachable) return 'unreachable';
    if (!job.loaded) return true;
  }
  return false;
}

/** Resolves `running` (+ `pid` when known) for the status. */
function* runningFlow(
  host: ServiceFlowHost,
  platform: ManagedServicePlatform,
  serviceName: string,
): ServiceFlow<{ running: boolean; pid?: number | undefined; unreachable?: string | undefined }> {
  if (platform === 'systemd') {
    const result = yield { run: ['systemctl', '--user', 'is-active', `${serviceName}.service`] };
    const state = (result.stdout ?? '').trim();
    if (result.status === null || (result.status !== 0 && state === '')) {
      return { running: false, unreachable: 'the systemd user manager could not be reached (no systemctl or no user session bus)' };
    }
    return { running: result.status === 0 && state === 'active' };
  }
  if (platform === 'launchd') {
    const job = readLaunchdJob(yield { run: ['launchctl', 'print', launchdTarget(serviceName)] });
    if (!job.reachable) return { running: false, unreachable: launchdUnreachable() };
    return job.running && job.pid !== undefined ? { running: true, pid: job.pid } : { running: false };
  }
  const pidPath = host.pidPath(platform);
  const record = existsSync(pidPath) ? host.readPidRecord(pidPath) : undefined;
  const running = record !== undefined ? host.isServiceProcess(record) : false;
  // Status is observational; explicit stop/uninstall own stale PID cleanup.
  return running && record !== undefined ? { running, pid: record.pid } : { running };
}
