import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { spawnSync, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { assertSynchronousJudgmentGuard } from '@goodvibes/judgment/decisions';
import { inheritedEnvWithoutCredentials } from '../tools/exec/credential-env.js';
import type { ConfigManager } from '../config/manager.js';
import { processStartTime } from '../config/process-start-time.js';
import type { FeatureFlagReader } from '../runtime/feature-flags/index.js';
import { isFeatureGateEnabled, requireFeatureGate } from '../runtime/feature-flags/index.js';
import { SERVICE_MANAGEMENT_FEATURE_FLAG } from '../runtime/feature-flags/flags.js';
import {
  autostartFlow,
  installFlow,
  platformActionFlow,
  registrationPendingFlow,
  statusFlow,
  uninstallFlow,
  type PidRecord,
  type ServiceFlowHost,
} from './service-manager-flows.js';
import {
  buildDefaultDefinition,
  definitionPath,
  detectPlatform,
  DONE,
  pidFilePath,
  renderLaunchdPlist,
  renderSystemdUnit,
  renderWindowsCommand,
  resolveLogPath,
  resolveServiceName,
  serviceStateDirectory,
  unfinishedCommand,
  type ManagedDaemonLaunch,
  type ManagedServiceActionResult,
  type ManagedServiceDefinition,
  type ManagedServicePaths,
  type ManagedServicePlatform,
  type ManagedServiceStatus,
  type ServiceFlow,
} from './service-manager-templates.js';

export { MANAGED_SERVICE_DESCRIPTION, isProductServiceDefinition } from './managed-service-definition.js';
export {
  detectPlatform,
  MANAGED_UNIT_RESTART_POLICY,
  managedUnitStartDeadlineMs,
  parseSystemdMajorVersion,
  renderSystemdUnit,
  resolveServiceName,
  SERVICE_STATE_ROOT,
  serviceStateDirectory,
  systemdSupportsRestartSteps,
  type ManagedDaemonLaunch,
  type ManagedServiceActionResult,
  type ManagedServiceDefinition,
  type ManagedServicePlatform,
  type ManagedServiceStatus,
  type ServiceNameSource,
} from './service-manager-templates.js';

/** Process-level seams of the manual platform, injectable so pid reuse and slow exits are testable. */
export interface ManagedServiceProcessControl {
  readonly isRunning?: ((pid: number) => boolean) | undefined;
  readonly startTime?: ((pid: number) => string | null) | undefined;
  readonly signal?: ((pid: number, signal: NodeJS.Signals) => void) | undefined;
  readonly pause?: ((milliseconds: number) => void) | undefined;
  readonly spawn?: ((command: string, args: readonly string[], options: SpawnOptions) => ChildProcess) | undefined;
}

export interface ManagedServiceManagerOptions extends ManagedServicePaths {
  readonly processControl?: ManagedServiceProcessControl | undefined;
  readonly definitionOverride?: ManagedServiceDefinition | undefined;
  readonly actionRunner?: ((command: string, args: readonly string[]) => ManagedServiceActionResult) | undefined;
  /** A retained caller restriction checked before native publication and platform actions. */
  readonly assertCurrent?: (() => void) | undefined;
  /**
   * What the service launches: the daemon executable and the homes it runs
   * with. Absent: this process's own executable and the homes its environment
   * names. Either way the definition comes from `buildManagedDaemonServiceDefinition`.
   */
  readonly launch?: ManagedDaemonLaunch | undefined;
  readonly defaultServiceName?: string | undefined;
  readonly featureFlags?: FeatureFlagReader | undefined;
}

/** How long a manual restart waits for the previous process to exit before refusing to start a second one. */
const MANUAL_STOP_WAIT_MS = 10_000;
const MANUAL_STOP_POLL_MS = 100;
/** How long a process that ignored SIGTERM has to exit after SIGKILL. */
const MANUAL_KILL_WAIT_MS = 2_000;
/** How long a service-manager command may take before it is reported as not answering (a broken user bus). */
const SERVICE_QUERY_TIMEOUT_MS = 10_000;

export class PlatformServiceManager {
  private readonly configManager: ConfigManager;
  private readonly workingDirectory: string;
  private readonly homeDirectory: string;
  private readonly definitionOverride?: ManagedServiceDefinition | undefined;
  private readonly actionRunner?: ((command: string, args: readonly string[]) => ManagedServiceActionResult) | undefined;
  private readonly currentRestriction?: (() => void) | undefined;
  /** {@link serviceStateDirectory} of this manager's home. */
  private readonly stateDirectory: string;
  private readonly launch?: ManagedDaemonLaunch | undefined;
  private readonly defaultServiceName?: string | undefined;
  private readonly featureFlags: FeatureFlagReader;
  private readonly processControl: ManagedServiceProcessControl;
  private readonly flowHost: ServiceFlowHost;

  constructor(configManager: ConfigManager, options: ManagedServiceManagerOptions) {
    this.configManager = configManager;
    this.workingDirectory = resolve(options.workingDirectory);
    this.homeDirectory = resolve(options.homeDirectory);
    this.definitionOverride = options.definitionOverride;
    this.actionRunner = options.actionRunner;
    this.currentRestriction = options.assertCurrent;
    this.stateDirectory = serviceStateDirectory(this.homeDirectory);
    this.launch = options.launch;
    this.defaultServiceName = options.defaultServiceName;
    this.featureFlags = options.featureFlags ?? null;
    this.processControl = options.processControl ?? {};
    this.flowHost = {
      configManager: this.configManager,
      workingDirectory: this.workingDirectory,
      stateDirectory: this.stateDirectory,
      defaultServiceName: this.defaultServiceName,
      assertCurrent: () => this.assertCurrent(),
      isEnabled: () => this.isEnabled(),
      startsAtLogin: () => this.startsAtLogin(),
      requireEnabled: (operation) => this.requireEnabled(operation),
      statePaths: () => this.statePaths(),
      pidPath: (platform) => this.pidPath(platform),
      resolveDefinition: () => this.resolveDefinition(),
      readPidRecord: (path) => this.readPidRecord(path),
      isServiceProcess: (record) => this.isServiceProcess(record),
    };
  }

  private assertCurrent(): void {
    assertSynchronousJudgmentGuard(() => this.currentRestriction?.(), () => new Error('Service current restriction must complete synchronously without returning a value'));
  }

  private isEnabled(): boolean {
    return isFeatureGateEnabled(this.featureFlags, SERVICE_MANAGEMENT_FEATURE_FLAG);
  }

  /** service.autostart: whether the service is to start on its own at login. */
  private startsAtLogin(): boolean {
    return this.configManager.get('service.autostart') === true;
  }

  private requireEnabled(operation: string): void {
    requireFeatureGate(this.featureFlags, SERVICE_MANAGEMENT_FEATURE_FLAG, operation);
  }

  private getPaths(): ManagedServicePaths {
    return {
      workingDirectory: this.workingDirectory,
      homeDirectory: this.homeDirectory,
    };
  }

  /** The paths service definitions are kept under. */
  private statePaths(): ManagedServicePaths {
    return this.getPaths();
  }

  /** The pid file of `platform`, in the one state directory. */
  private pidPath(platform: ManagedServicePlatform): string {
    return pidFilePath(platform, this.stateDirectory);
  }

  /** Read-only identity check; an installed definition grants no authority for another selected host. */
  installedDefinitionMatches(): boolean {
    this.assertCurrent();
    if (!this.isEnabled()) return false;
    const platform = detectPlatform(String(this.configManager.get('service.platform')));
    const serviceName = resolveServiceName(this.configManager, this.defaultServiceName);
    const path = definitionPath(platform, serviceName, this.statePaths());
    try {
      const actual = readFileSync(path, 'utf-8');
      const definition = this.resolveDefinition();
      const candidates = platform === 'systemd'
        ? [renderSystemdUnit(definition), renderSystemdUnit(definition, 254)]
        : [platform === 'launchd' ? renderLaunchdPlist(definition, this.startsAtLogin())
          : platform === 'windows' ? renderWindowsCommand(definition)
            : [definition.command, ...definition.args].join(' ')];
      return candidates.some((contents) => actual === `${contents}\n`);
    } catch { return false; }
  }

  /** Whether the service manager has not taken the definition on disk yet. */
  registrationPending(): boolean {
    return this.drive(registrationPendingFlow(this.flowHost));
  }

  status(): ManagedServiceStatus {
    return this.drive(statusFlow(this.flowHost));
  }

  install(): ManagedServiceStatus {
    return this.drive(installFlow(this.flowHost));
  }

  /** Write the current definition and register it with the service manager without changing login lingering. */
  refresh(): ManagedServiceStatus {
    return this.drive(installFlow(this.flowHost, false));
  }

  /** The same rewrite as `refresh`, with every command run asynchronously. */
  refreshAsync(): Promise<ManagedServiceStatus> {
    return this.driveAsync(installFlow(this.flowHost, false));
  }

  uninstall(): ManagedServiceStatus {
    return this.drive(uninstallFlow(this.flowHost, false));
  }

  start(): ManagedServiceStatus {
    return this.drive(this.actionFlow('start', false));
  }

  stop(): ManagedServiceStatus {
    return this.drive(this.actionFlow('stop', false));
  }

  restart(): ManagedServiceStatus {
    return this.drive(this.actionFlow('restart', false));
  }

  /** Makes the service start on its own at login, or not, as service.autostart says now. */
  applyAutostart(): Promise<ManagedServiceStatus> {
    return this.driveAsync(autostartFlow(this.flowHost));
  }

  /** `status()` without blocking the caller's thread: the daemon's service read. */
  statusAsync(): Promise<ManagedServiceStatus> {
    return this.driveAsync(statusFlow(this.flowHost));
  }

  /** A service action asked of the daemon the service may be running. */
  requestFromDaemon(action: 'install' | 'start' | 'stop' | 'restart' | 'uninstall'): Promise<ManagedServiceStatus> {
    switch (action) {
      case 'install': return this.driveAsync(installFlow(this.flowHost));
      case 'uninstall': return this.driveAsync(uninstallFlow(this.flowHost, true));
      default: return this.driveAsync(this.actionFlow(action, true));
    }
  }

  /** The unit name this manager installs and controls. */
  serviceName(): string {
    return this.definitionOverride?.name ?? resolveServiceName(this.configManager, this.defaultServiceName);
  }

  private resolveDefinition(): ManagedServiceDefinition {
    return this.definitionOverride ?? buildDefaultDefinition(this.configManager, this.workingDirectory, this.homeDirectory, {
      launch: this.launch,
      defaultServiceName: this.defaultServiceName,
    });
  }

  private *actionFlow(action: 'start' | 'stop' | 'restart', fromDaemon: boolean): ServiceFlow<ManagedServiceStatus> {
    this.assertCurrent();
    this.requireEnabled(`${action} service`);
    const platform = detectPlatform(String(this.configManager.get('service.platform')));
    if (platform === 'manual') {
      if (action === 'start') return yield* this.startManualFlow(platform);
      if (action === 'stop') return yield* this.stopManualFlow(platform);
      return yield* this.restartManualFlow(platform);
    }
    return yield* platformActionFlow(this.flowHost, platform, action, fromDaemon);
  }

  private *startManualFlow(platform: ManagedServicePlatform, action: ManagedServiceStatus['lastAction'] = 'start'): ServiceFlow<ManagedServiceStatus> {
    const current = yield* statusFlow(this.flowHost);
    if (current.running) {
      return {
        ...current,
        lastAction: action,
      };
    }
    const definition = this.resolveDefinition();
    const logPath = resolveLogPath(this.configManager, platform, this.workingDirectory, this.stateDirectory);
    const pidPath = this.pidPath(platform);
    this.assertCurrent();
    mkdirSync(dirname(pidPath), { recursive: true, mode: 0o700 });
    this.assertCurrent();
    mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
    this.assertCurrent();
    const stdoutFd = openSync(logPath, 'a', 0o600);
    let stderrFd: number | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    let launchError: unknown;
    try {
      this.assertCurrent();
      stderrFd = openSync(logPath, 'a', 0o600);
      const spawnOptions: SpawnOptions = {
        cwd: definition.workingDirectory,
        detached: true,
        stdio: ['ignore', stdoutFd, stderrFd],
        // An empty value means "not set" (the unit renderers drop it too); passing
        // it on would shadow a token the child resolves for itself.
        env: {
          ...process.env,
          ...Object.fromEntries(Object.entries(definition.env).filter(([, value]) => value.length > 0)),
        },
      };
      this.assertCurrent();
      const launch = this.processControl.spawn ?? ((command: string, args: readonly string[], options: SpawnOptions) => spawn(command, [...args], options));
      child = launch(definition.command, definition.args, spawnOptions);
    } catch (error) {
      launchError = error;
    } finally {
      closeSync(stdoutFd);
      if (stderrFd !== undefined) closeSync(stderrFd);
    }
    if (child === undefined) {
      return {
        ...(yield* statusFlow(this.flowHost)),
        lastAction: action,
        actionError: `could not start ${definition.command}: ${launchError instanceof Error ? launchError.message : String(launchError)}`,
      };
    }
    // A failed spawn reports asynchronously; without a listener it would be an
    // uncaught exception in the daemon.
    child.once('error', () => {});
    child.unref();
    if (child.pid === undefined) {
      return {
        ...(yield* statusFlow(this.flowHost)),
        lastAction: action,
        actionError: `could not start ${definition.command}: the process did not launch (check that the command exists and is executable)`,
      };
    }
    try {
      this.assertCurrent();
      const startedAt = this.startTimeOf(child.pid);
      writeFileSync(pidPath, `${child.pid}\n${startedAt ?? ''}\n`, { encoding: 'utf-8', mode: 0o600 });
    } catch (error) {
      // This newly acquired child belongs to this call even if its restriction retired.
      child.kill('SIGTERM');
      throw error;
    }
    return {
      ...(yield* statusFlow(this.flowHost)),
      lastAction: action,
    };
  }

  private signalManualProcess(pid: number, signal: NodeJS.Signals): void {
    this.assertCurrent();
    try {
      if (this.processControl.signal) this.processControl.signal(pid, signal);
      else process.kill(pid, signal);
    } catch {
      // Already gone; the wait below sees it.
    }
  }

  /** Stop the recorded process and keep its pid file until its exit is seen. */
  private *stopManualProcessFlow(platform: ManagedServicePlatform): ServiceFlow<number | undefined> {
    const pidPath = this.pidPath(platform);
    const record = existsSync(pidPath) ? this.readPidRecord(pidPath) : undefined;
    if (record !== undefined && this.isServiceProcess(record)) {
      this.signalManualProcess(record.pid, 'SIGTERM');
      if (record.pid !== process.pid) {
        for (let waited = 0; this.isServiceProcess(record) && waited < MANUAL_STOP_WAIT_MS; waited += MANUAL_STOP_POLL_MS) {
          yield { pause: MANUAL_STOP_POLL_MS };
        }
        if (this.isServiceProcess(record)) {
          this.signalManualProcess(record.pid, 'SIGKILL');
          for (let waited = 0; this.isServiceProcess(record) && waited < MANUAL_KILL_WAIT_MS; waited += MANUAL_STOP_POLL_MS) {
            yield { pause: MANUAL_STOP_POLL_MS };
          }
        }
        if (this.isServiceProcess(record)) return record.pid;
      }
    }
    if (existsSync(pidPath)) {
      this.assertCurrent();
      rmSync(pidPath, { force: true });
    }
    return undefined;
  }

  private *stopManualFlow(platform: ManagedServicePlatform): ServiceFlow<ManagedServiceStatus> {
    const stillRunning = yield* this.stopManualProcessFlow(platform);
    return {
      ...(yield* statusFlow(this.flowHost)),
      lastAction: 'stop',
      ...(stillRunning !== undefined
        ? { actionError: `the service process (pid ${stillRunning}) did not exit after SIGTERM and SIGKILL; its pid file is kept so status still finds it` }
        : {}),
    };
  }

  /** Stops the recorded process, waits for it to exit, and only then starts a new one. */
  private *restartManualFlow(platform: ManagedServicePlatform): ServiceFlow<ManagedServiceStatus> {
    const pidPath = this.pidPath(platform);
    const record = existsSync(pidPath) ? this.readPidRecord(pidPath) : undefined;
    if (record !== undefined && record.pid === process.pid && this.isServiceProcess(record)) {
      // This daemon is the recorded process: its own SIGTERM cannot be handled
      // while this call waits for it, so it would only time out and start nothing.
      return {
        ...(yield* statusFlow(this.flowHost)),
        lastAction: 'restart',
        actionError: `the service process (pid ${record.pid}) is the daemon answering this request and cannot restart itself; run the restart from a terminal (service restart) instead`,
      };
    }
    const stillRunning = yield* this.stopManualProcessFlow(platform);
    if (stillRunning !== undefined) {
      // Its pid file was kept, so stop/status can still find the process that did not exit.
      return {
        ...(yield* statusFlow(this.flowHost)),
        lastAction: 'restart',
        actionError: `the previous service process (pid ${stillRunning}) did not exit after SIGTERM and SIGKILL, so no second one was started`,
      };
    }
    return yield* this.startManualFlow(platform, 'restart');
  }

  /** The synchronous driver: each command through the injected actionRunner, else a real spawnSync. */
  private drive<T>(flow: ServiceFlow<T>): T {
    let next = flow.next();
    while (!next.done) {
      const step = next.value;
      if ('pause' in step) {
        (this.processControl.pause ?? sleepSynchronously)(step.pause);
        next = flow.next(DONE);
      } else if ('detach' in step) {
        next = flow.next(this.runDetached(step.detach));
      } else {
        next = flow.next(this.runQuery(step.run[0]!, step.run.slice(1), step.timeoutMs));
      }
    }
    return next.value;
  }

  /** The asynchronous driver: no command and no wait blocks the caller's thread. */
  private async driveAsync<T>(flow: ServiceFlow<T>): Promise<T> {
    let next = flow.next();
    while (!next.done) {
      const step = next.value;
      if ('pause' in step) {
        if (this.processControl.pause) this.processControl.pause(step.pause);
        else await new Promise<void>((resolveWait) => { setTimeout(resolveWait, step.pause); });
        next = flow.next(DONE);
      } else if ('detach' in step) {
        next = flow.next(this.runDetached(step.detach));
      } else {
        next = flow.next(await this.runQueryAsync(step.run[0]!, step.run.slice(1), step.timeoutMs));
      }
    }
    return next.value;
  }

  /** Runs a service-management query/action through the injected actionRunner when present, else a real spawnSync. */
  private runQuery(command: string, args: readonly string[], timeoutMs = SERVICE_QUERY_TIMEOUT_MS): ManagedServiceActionResult {
    this.assertCurrent();
    try {
      if (this.actionRunner) return this.actionRunner(command, args);
      const result = spawnSync(command, args, {
        stdio: 'pipe',
        encoding: 'utf-8',
        timeout: timeoutMs,
        env: inheritedEnvWithoutCredentials(),
      });
      if (result.status !== null) return result;
      // spawnSync ends a command that outlives its timeout with SIGTERM and reports it in `error`.
      return unfinishedCommand(command, args, timeoutMs, {
        timedOut: (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT', signal: result.signal, error: result.error,
      }, result);
    } finally { this.assertCurrent(); }
  }

  /** `runQuery` without blocking: the same timeout, the output collected as it arrives. */
  private async runQueryAsync(command: string, args: readonly string[], timeoutMs = SERVICE_QUERY_TIMEOUT_MS): Promise<ManagedServiceActionResult> {
    this.assertCurrent();
    try {
      if (this.actionRunner) return this.actionRunner(command, args);
      return await new Promise<ManagedServiceActionResult>((resolveResult) => {
        const maxOutputBytes = 256 * 1024;
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const collect = (chunks: Buffer[], total: number, chunk: Buffer): number => {
          const remaining = maxOutputBytes - total;
          if (remaining <= 0) return total;
          const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
          chunks.push(slice);
          return total + slice.byteLength;
        };
        const capturedOutput = (): { stdout: string; stderr: string } => ({
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
        });
        const finish = (result: ManagedServiceActionResult): void => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          resolveResult(result);
        };
        let child: ChildProcess;
        try {
          child = spawn(command, [...args], {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: inheritedEnvWithoutCredentials(),
          });
        } catch (error) {
          finish({ status: null, stderr: error instanceof Error ? error.message : String(error) });
          return;
        }
        timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* already gone */ }
          finish(unfinishedCommand(command, args, timeoutMs, { timedOut: true }, capturedOutput()));
        }, timeoutMs);
        child.stdout?.on('data', (chunk: Buffer | string) => {
          stdoutBytes = collect(stdoutChunks, stdoutBytes, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        child.stderr?.on('data', (chunk: Buffer | string) => {
          stderrBytes = collect(stderrChunks, stderrBytes, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        child.once('error', (error) => finish({ status: null, stdout: capturedOutput().stdout, stderr: error.message }));
        child.once('close', (code, signal) => {
          const captured = capturedOutput();
          finish(code === null ? unfinishedCommand(command, args, timeoutMs, { signal }, captured) : { status: code, ...captured });
        });
      });
    } finally { this.assertCurrent(); }
  }

  /** Issues a command that ends this process and is carried out by the service manager itself. */
  private runDetached(argv: readonly string[]): ManagedServiceActionResult {
    this.assertCurrent();
    if (this.actionRunner) return this.actionRunner(argv[0]!, argv.slice(1));
    try {
      const child = spawn(argv[0]!, [...argv.slice(1)], {
        stdio: 'ignore',
        detached: true,
        env: inheritedEnvWithoutCredentials(),
      });
      child.once('error', () => {});
      child.unref();
      return DONE;
    } catch (error) {
      return { status: null, stderr: error instanceof Error ? error.message : String(error) };
    }
  }

  /** The pid file is `pid` then, optionally, the process start time that proves a reused pid is not ours. */
  private readPidRecord(path: string): PidRecord | undefined {
    const [first = '', second = ''] = readFileSync(path, 'utf-8').split('\n').map((line) => line.trim());
    const pid = Number.parseInt(first, 10);
    if (!Number.isFinite(pid) || pid <= 0) return undefined;
    return second.length > 0 ? { pid, startTime: second } : { pid };
  }

  private startTimeOf(pid: number): string | null {
    return (this.processControl.startTime ?? processStartTime)(pid);
  }

  /** Alive, and (when a start time was recorded and is readable) still the process that was started. */
  private isServiceProcess(record: PidRecord): boolean {
    if (!this.isPidRunning(record.pid)) return false;
    if (record.startTime === undefined) return true;
    const current = this.startTimeOf(record.pid);
    return current === null || current === record.startTime;
  }

  private isPidRunning(pid: number): boolean {
    if (this.processControl.isRunning) return this.processControl.isRunning(pid);
    try {
      process.kill(pid, 0);
    } catch {
      return false;
    }
    // An exited child this process has not reaped yet still answers signal 0; it runs nothing.
    return !isZombie(pid);
  }
}

/** Linux: the process has exited and only waits to be reaped (state `Z` in /proc/<pid>/stat). */
function isZombie(pid: number): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z';
  } catch {
    return false;
  }
}

function sleepSynchronously(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}
