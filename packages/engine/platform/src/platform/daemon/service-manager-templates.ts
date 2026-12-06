import { join, resolve } from 'node:path';
import { resolveGoodVibesHomeOwnership } from '../config/goodvibes-home.js';
import type { ConfigManager } from '../config/manager.js';
import { currentProcessSignals, resolveDaemonExecInvocation } from './daemon-exec-invocation.js';
import { buildManagedDaemonServiceDefinition } from './managed-service-definition.js';

export type ManagedServicePlatform = 'systemd' | 'launchd' | 'windows' | 'manual';

export interface ManagedServiceDefinition {
  readonly name: string;
  readonly description: string;
  readonly workingDirectory: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly restartOnFailure: boolean;
}

export interface ManagedServiceStatus {
  readonly platform: ManagedServicePlatform;
  /** The resolved service name (`service.serviceName` config, else the built-in default), so a CLI/consumer never has to hardcode it. */
  readonly serviceName: string;
  readonly path: string;
  readonly installed: boolean;
  readonly autostart: boolean;
  readonly running: boolean;
  readonly pid?: number | undefined;
  readonly logPath?: string | undefined;
  readonly commandPreview: string;
  readonly contents?: string | undefined;
  readonly suggestedCommands: readonly string[];
  readonly lastAction?: 'install' | 'uninstall' | 'start' | 'stop' | 'restart' | 'status' | 'autostart' | undefined;
  readonly actionError?: string | undefined;
  /**
   * The manager accepted an action that ends the daemon giving this answer
   * (a stop, restart or uninstall of its own service) and carries it out after
   * the answer: what happens next, in one sentence. The rest of the record is
   * the state the action was asked from.
   */
  readonly accepted?: string | undefined;
  /**
   * The action was handed to the service manager and nothing has seen it
   * finish yet (launchd runs `kickstart` and `bootout` after this daemon
   * answers): `check` is the command that tells whether it did.
   */
  readonly pending?: { readonly check: string; readonly since: number } | undefined;
  /**
   * One honest line about login lingering after an install on systemd:
   * verified-on means the daemon starts at boot; anything else names the
   * exact command the user can run once themselves.
   */
  readonly lingerNote?: string | undefined;
}

export interface ManagedServiceActionResult {
  readonly status: number | null;
  readonly stdout?: string | undefined;
  readonly stderr?: string | undefined;
}

export interface ManagedServicePaths {
  readonly workingDirectory: string;
  /**
   * The login home the unit is registered under and the service keeps its pid
   * file and log under (`resolveServiceUnitHome`). Every process that manages
   * the service passes the same one, never a GOODVIBES_HOME tree.
   */
  readonly homeDirectory: string;
}

/** The executable and homes a managed daemon service runs with. */
export interface ManagedDaemonLaunch {
  /** The daemon executable; absent means this process's own. */
  readonly command?: string | undefined;
  readonly homeDirectory: string;
  readonly daemonHomeDirectory?: string | undefined;
}

/** What the unit name is read from: the setting, and where its value came from when the reader can say. */
export interface ServiceNameSource {
  get(key: 'service.serviceName'): unknown;
  describeConfigKeySource?(key: 'service.serviceName'): { readonly tier: string; readonly effectiveOrigin?: string | undefined };
}

/** One step a service flow hands its driver: a command to run and read, a command to issue and leave, or a wait. */
export type ServiceStep =
  | { readonly run: readonly string[]; readonly timeoutMs?: number | undefined }
  | { readonly detach: readonly string[] }
  | { readonly pause: number };

export type ServiceFlow<T> = Generator<ServiceStep, T, ManagedServiceActionResult>;
export const DONE: ManagedServiceActionResult = Object.freeze({ status: 0 });

/** Results of a command a signal ended, with that signal. */
export const endedBySignal = new WeakMap<ManagedServiceActionResult, NodeJS.Signals>();

/**
 * A command that ended without an exit status: what ended it, in words. Its
 * own output, if any, follows. A manager client that was stopped did not
 * report a result; the job it asked for may still have been carried out.
 */
export function unfinishedCommand(
  command: string,
  args: readonly string[],
  timeoutMs: number,
  ended: { signal?: NodeJS.Signals | null | undefined; timedOut?: boolean; error?: Error | undefined },
  output: { stdout?: string | undefined; stderr?: string | undefined },
): ManagedServiceActionResult {
  const name = [command, ...args.filter((word) => !word.startsWith('-'))].slice(0, 3).join(' ');
  const why = ended.timedOut
    ? `${name} did not finish within ${Math.round(timeoutMs / 1000)} seconds and was stopped`
    : ended.signal
      ? `${name} was ended by ${ended.signal} before it reported a result`
      : `${name} could not be run${ended.error ? ` (${ended.error.message})` : ''}`;
  const said = (output.stderr ?? '').trim();
  const result: ManagedServiceActionResult = { status: null, stdout: output.stdout, stderr: said ? `${why}: ${said}` : why };
  if (!ended.timedOut && ended.signal) endedBySignal.set(result, ended.signal);
  return result;
}

/** What a failed command said, for the person reading the action's result. */
export function commandFailureText(result: ManagedServiceActionResult): string {
  return ((result.stderr ?? '') || (result.stdout ?? '') || (result.status === null ? 'the command ended without an exit status' : `command exited with ${result.status}`)).trim();
}

/**
 * The launchd domain of this user's agents (`gui/<uid>`), named on every
 * launchctl command.
 */
export function launchdDomain(): string {
  return `gui/${process.getuid?.() ?? ''}`;
}

/** `launchctl`'s exit status for a service its domain does not hold. */
export const LAUNCHCTL_NOT_FOUND = 113;
/** How long a restart waits for launchd to let go of a booted-out job: 20 looks, 250 ms apart. */
export const LAUNCHD_RELEASE_POLLS = 20;
export const LAUNCHD_RELEASE_POLL_MS = 250;
export const LAUNCHD_RELEASE_SECONDS = (LAUNCHD_RELEASE_POLLS * LAUNCHD_RELEASE_POLL_MS) / 1000;

/** The failure when the user's GUI domain cannot be asked. */
export function launchdUnreachable(): string {
  return `launchd could not be asked about the ${launchdDomain()} domain (launchctl did not answer, or no one is logged in at this Mac's screen; a LaunchAgent runs only in a logged-in session)`;
}

/** This service's launchd target, `gui/<uid>/<label>`. */
export function launchdTarget(serviceName: string): string {
  return `${launchdDomain()}/${serviceName}`;
}

/**
 * Whether the job is loaded in the user's GUI domain, and its pid while it
 * runs, from `launchctl print gui/<uid>/<label>`.
 */
export function readLaunchdJob(result: ManagedServiceActionResult): { readonly reachable: boolean; readonly loaded: boolean; readonly running: boolean; readonly pid?: number | undefined } {
  if (result.status === LAUNCHCTL_NOT_FOUND) return { reachable: true, loaded: false, running: false };
  if (result.status !== 0) return { reachable: false, loaded: false, running: false };
  const text = result.stdout ?? '';
  const state = /^\s*state = (.+?)\s*$/m.exec(text)?.[1];
  const pidText = /^\s*pid = (\d+)\s*$/m.exec(text)?.[1];
  const pid = pidText === undefined ? undefined : Number(pidText);
  const running = state === 'running' && pid !== undefined && Number.isSafeInteger(pid) && pid > 0;
  return { reachable: true, loaded: true, running, ...(running ? { pid } : {}) };
}

/**
 * The directory under a home where the managed service keeps its own state:
 * the pid file the manual platform finds, stops and restarts it by, the default
 * log, and the manual and Windows definitions. One value for every process
 * that manages the service (the daemon, the terminals, autostart).
 */
export const SERVICE_STATE_ROOT = 'daemon';

/**
 * The service's state directory: under the home its unit is registered from
 * (the manager's `homeDirectory`), never a process's working directory, so
 * the terminal that started the service and the daemon that runs it read the
 * same pid file and report the same log.
 */
export function serviceStateDirectory(homeDirectory: string): string {
  return join(resolve(homeDirectory), '.goodvibes', SERVICE_STATE_ROOT, 'service');
}

/** Resolves the configured `service.platform` (default `auto`) against the host operating system. */
export function detectPlatform(platform: string, hostPlatform: string = process.platform): ManagedServicePlatform {
  switch (platform) {
    case 'systemd':
    case 'launchd':
    case 'windows':
    case 'manual':
      return platform;
    case 'auto':
    default:
      if (hostPlatform === 'darwin') return 'launchd';
      if (hostPlatform === 'win32') return 'windows';
      if (hostPlatform === 'linux') return 'systemd';
      return 'manual';
  }
}

export function buildDefaultDefinition(
  configManager: ConfigManager,
  workingDirectory: string,
  unitHomeDirectory: string,
  options: { readonly launch?: ManagedDaemonLaunch | undefined; readonly defaultServiceName?: string | undefined },
): ManagedServiceDefinition {
  const invocation = options.launch?.command === undefined
    ? resolveDaemonExecInvocation(currentProcessSignals(), workingDirectory)
    : undefined;
  const homes = options.launch ?? resolveGoodVibesHomeOwnership();
  const definition = buildManagedDaemonServiceDefinition({
    name: resolveServiceName(configManager, options.defaultServiceName),
    command: options.launch?.command ?? invocation!.command,
    homeDirectory: homes.homeDirectory,
    daemonHomeDirectory: homes.daemonHomeDirectory,
    unitHomeDirectory,
    workingDirectory,
    restartOnFailure: configManager.get('service.restartOnFailure') !== false,
  });
  return invocation !== undefined && !invocation.fromCompiledBinary
    ? { ...definition, args: [...invocation.args, ...definition.args] }
    : definition;
}

const SERVICE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/;

/**
 * Validate a managed service name against traversal (`..`, `/`, `\`) and CLI flag injection (leading `-`).
 * Throws when invalid so no path or service-manager command ever accepts an unsafe name.
 */
export function assertValidServiceName(serviceName: string): string {
  if (!SERVICE_NAME_PATTERN.test(serviceName) || serviceName.includes('..')) {
    throw new Error(
      `Invalid service.serviceName "${serviceName}": must be 1-128 characters starting with a letter or digit, containing only letters, digits, ., _, @, or -, and no "..".`,
    );
  }
  return serviceName;
}

/**
 * The unit name the service manager installs and manages. A product's default
 * replaces only the shared schema's pure default; a stored or overlaid name is
 * the owner's choice and wins, with the product default when it is blank. A
 * reader that cannot say where the value came from is read by its value alone.
 * The one rule: status, install and update all name the unit through it.
 */
export function resolveServiceName(configManager: ServiceNameSource, defaultServiceName?: string): string {
  const fallback = assertValidServiceName(defaultServiceName ?? 'daemon');
  if (defaultServiceName !== undefined && typeof configManager.describeConfigKeySource === 'function') {
    const source = configManager.describeConfigKeySource('service.serviceName');
    if (source.tier === 'default' && (source.effectiveOrigin === undefined || source.effectiveOrigin === 'default')) return fallback;
  }
  const raw = configManager.get('service.serviceName');
  const configured = raw === undefined || raw === null ? '' : String(raw).trim();
  if (!configured) return fallback;
  return assertValidServiceName(configured);
}

export function resolveLogPath(
  configManager: ConfigManager,
  platform: ManagedServicePlatform,
  workingDirectory: string,
  stateDirectory: string,
): string {
  const configured = String(configManager.get('service.logPath') ?? '').trim();
  if (configured) return resolve(workingDirectory, configured);
  return join(stateDirectory, `${platform}.log`);
}

/**
 * Escalating restart delays (RestartSteps=/RestartMaxDelaySec=) landed in
 * systemd 254. On older systemd, or when the version cannot be read, the
 * unit degrades to the flat RestartSec retry, which StartLimitIntervalSec=0
 * already keeps retrying forever instead of tombstoning.
 */
export function systemdSupportsRestartSteps(majorVersion: number | null): boolean {
  return majorVersion !== null && majorVersion >= 254;
}

/**
 * The restart policy a restartOnFailure unit is rendered with, stated once so
 * anything that waits on the unit (the service migration) derives its deadline
 * from the same numbers systemd was given.
 */
export const MANAGED_UNIT_RESTART_POLICY = { restartSec: 2, restartSteps: 8, restartMaxDelaySec: 300 } as const;

/**
 * How long to wait for a just-started unit to answer: the daemon's own boot
 * allowance, plus one full restart delay so a first process that failed for a
 * transient reason gets its restart inside the window.
 */
export function managedUnitStartDeadlineMs(bootAllowanceMs = 10_000): number {
  return bootAllowanceMs + MANAGED_UNIT_RESTART_POLICY.restartSec * 1000;
}

/** First line of `systemctl --version` is "systemd NNN (...)"; returns NNN or null. */
export function parseSystemdMajorVersion(versionOutput: string | undefined): number | null {
  const firstLine = (versionOutput ?? '').split('\n')[0] ?? '';
  const match = firstLine.match(/^systemd (\d+)/);
  if (!match) return null;
  const parsed = Number.parseInt(match[1]!, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

/** WorkingDirectory and Description expand specifiers but do not unquote C escapes. */
function systemdScalar(value: string, field: string): string {
  if (/[\x00-\x1f\x7f]/.test(value) || /^[ \t]|[ \t]$/.test(value) || value.endsWith('\\')) {
    throw new Error(`The systemd ${field} cannot preserve this value.`);
  }
  return value.replaceAll('%', '%%');
}

/** ExecStart words and complete Environment assignments accept systemd C quoting. */
function systemdWord(value: string, expandEnvironment = false): string {
  if (value.includes('\0')) throw new Error('Systemd service values cannot contain NUL.');
  if (/^[A-Za-z0-9_./:=+-]+$/.test(value)) return value;
  const escaped = value.replace(/[\\"\x01-\x1f\x7f%$]/g, (character) => {
    if (character === '\\') return '\\\\';
    if (character === '"') return '\\"';
    if (character === '%') return '%%';
    if (character === '$') return expandEnvironment ? '$$' : '$';
    return `\\x${character.charCodeAt(0).toString(16).padStart(2, '0')}`;
  });
  return `"${escaped}"`;
}

/**
 * Survival contract for a restartOnFailure unit: StartLimitIntervalSec=0
 * disables the start-rate limiter, so a crashing daemon keeps retrying
 * (spaced by the delays below) instead of landing in the permanent
 * "start-limit-hit" failed state that only a manual reset-failed clears. On
 * systemd 254+ the retry delay escalates from RestartSec up to
 * RestartMaxDelaySec across RestartSteps attempts; on older systemd those
 * two directives are omitted (they would be ignored with a warning) and the
 * flat RestartSec applies to every retry.
 */
export function renderSystemdUnit(
  definition: ManagedServiceDefinition,
  systemdMajorVersion: number | null = null,
): string {
  if (!definition.command || /^[-@:+!|;]/.test(definition.command) || /[\x00-\x1f\x7f]/.test(definition.command)) {
    throw new Error('The systemd executable must be a literal executable name or path.');
  }
  // The executable path itself does not expand $, but argv[0] does. Disable
  // argv expansion when it contains $, preserving the literal path in both.
  const literalExecutable = definition.command.includes('$');
  const envLines = Object.entries(definition.env)
    .filter(([, value]) => value.length > 0)
    .map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error('Invalid systemd environment variable name.');
      return `Environment=${systemdWord(`${key}=${value}`)}`;
    });
  const restartLines = definition.restartOnFailure
    ? [
        'Restart=on-failure',
        `RestartSec=${MANAGED_UNIT_RESTART_POLICY.restartSec}`,
        ...(systemdSupportsRestartSteps(systemdMajorVersion)
          ? [`RestartSteps=${MANAGED_UNIT_RESTART_POLICY.restartSteps}`, `RestartMaxDelaySec=${MANAGED_UNIT_RESTART_POLICY.restartMaxDelaySec}`]
          : []),
      ]
    : ['Restart=no'];
  return [
    '[Unit]',
    `Description=${systemdScalar(definition.description, 'Description')}`,
    'After=network-online.target',
    ...(definition.restartOnFailure ? ['StartLimitIntervalSec=0'] : []),
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${systemdScalar(definition.workingDirectory, 'WorkingDirectory')}`,
    `ExecStart=${literalExecutable ? ':' : ''}${[systemdWord(definition.command), ...definition.args.map((argument) => systemdWord(argument, !literalExecutable))].join(' ')}`,
    ...envLines,
    ...restartLines,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

/**
 * Stable provenance marker written into every product-generated launchd plist.
 * The prefix is STABLE (pinned by a render test) so tooling can match product-written plists.
 */
const LAUNCHD_MANAGED_BY_PREFIX = 'goodvibes daemon service manager';

function xmlText(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
}

/**
 * The LaunchAgent for the daemon. `startAtLogin` (service.autostart) decides
 * RunAtLoad; with it off, a restart policy is kept as "restart after a
 * failure" only, because an unconditional KeepAlive would start the job at
 * login all the same.
 */
export function renderLaunchdPlist(definition: ManagedServiceDefinition, startAtLogin: boolean): string {
  const envLines = Object.entries(definition.env)
    .filter(([, value]) => value.length > 0)
    .map(([key, value]) => `    <key>${xmlText(key)}</key>\n    <string>${xmlText(value)}</string>`)
    .join('\n');
  const args = [definition.command, ...definition.args]
    .map((value) => `    <string>${xmlText(value)}</string>`)
    .join('\n');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xmlText(definition.name)}</string>`,
    '  <key>GoodVibesManagedBy</key>',
    `  <string>${xmlText(`${LAUNCHD_MANAGED_BY_PREFIX}, ${definition.description}`)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    args,
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${xmlText(definition.workingDirectory)}</string>`,
    '  <key>RunAtLoad</key>',
    startAtLogin ? '  <true/>' : '  <false/>',
    '  <key>KeepAlive</key>',
    !definition.restartOnFailure ? '  <false/>'
      : startAtLogin ? '  <true/>'
        : '  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>',
    ...(envLines ? ['  <key>EnvironmentVariables</key>', '  <dict>', envLines, '  </dict>'] : []),
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/**
 * Wraps one word in double quotes as the Windows C runtime (`CommandLineToArgvW`)
 * parses it: backslashes preceding a quote or the closing quote are doubled.
 */
function quoteWindowsWord(value: string): string {
  let out = '"';
  let backslashes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (ch === '\\') {
      backslashes += 1;
    } else if (ch === '"') {
      out += `${'\\'.repeat(backslashes * 2 + 1)}"`;
      backslashes = 0;
    } else {
      if (backslashes > 0) {
        out += '\\'.repeat(backslashes);
        backslashes = 0;
      }
      out += ch;
    }
  }
  if (backslashes > 0) out += '\\'.repeat(backslashes * 2);
  return `${out}"`;
}

/**
 * One word of a Windows command line, as the C runtime splits it: a word with
 * whitespace or a quote is wrapped in quotes, an inner quote is escaped, and
 * the backslashes before a quote (or the closing one) are doubled.
 */
function windowsWord(value: string): string {
  if (/[\x00\r\n]/.test(value)) throw new Error('A Windows task command cannot contain NUL or a line break.');
  if (value.length > 0 && !/[\s"]/.test(value)) return value;
  return quoteWindowsWord(value);
}

/**
 * One word of a command line executed via `cmd.exe /d /s /c "..."`: rejects
 * characters cmd.exe expands or splits even inside quotes (`"`, `%`, control
 * chars) and quotes any word containing whitespace, cmd.exe metacharacters,
 * or cmd.exe token delimiters (`,`, `;`, `=`).
 */
function windowsCmdWord(value: string): string {
  if (/["%\x00-\x1f]/.test(value)) {
    throw new Error('The Windows task command cannot contain a quote, a percent sign or a control character when environment variables are set.');
  }
  if (value.length > 0 && !/[\s&|<>^()!,;=]/.test(value)) return value;
  return quoteWindowsWord(value);
}

/**
 * What the logon task runs (`/TR`): the quoted command, and when the service
 * sets environment variables (a GoodVibes home that differs from the default),
 * the command started by cmd.exe after setting each, so the task starts with
 * the same homes the systemd unit and the LaunchAgent give it.
 */
function windowsTaskRun(definition: ManagedServiceDefinition): string {
  const env = Object.entries(definition.env).filter(([, value]) => value.length > 0);
  if (env.length === 0) {
    return [definition.command, ...definition.args].map(windowsWord).join(' ');
  }
  const command = [definition.command, ...definition.args].map(windowsCmdWord).join(' ');
  const assignments = env.map(([key, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error('Invalid Windows task environment variable name.');
    // cmd.exe expands % and ends a quoted assignment at ", even inside quotes.
    if (/["%\x00-\x1f]/.test(value)) throw new Error(`The Windows task cannot carry the value of ${key}: it contains a quote, a percent sign or a control character.`);
    return `set "${key}=${value}"&& `;
  }).join('');
  return `cmd.exe /d /s /c "${assignments}${command}"`;
}

export function renderWindowsCommand(definition: ManagedServiceDefinition): string {
  return `schtasks /Create /SC ONLOGON /TN "${definition.name}" /TR ${windowsWord(windowsTaskRun(definition))} /F`;
}

export function windowsCreateArgs(definition: ManagedServiceDefinition): string[] {
  return ['/Create', '/SC', 'ONLOGON', '/TN', definition.name, '/TR', windowsTaskRun(definition), '/F'];
}

/**
 * A GoodVibes definition carries no secret, but one the owner edited may: status
 * output shows each environment variable's name, never its value.
 */
export function redactDefinitionSecrets(contents: string): string {
  let inLaunchdEnvironment = false;
  let pendingLaunchdKey = false;
  return contents.split('\n').map((line) => {
    if (/^\s*Environment\s*=\s*["']?[A-Za-z_][A-Za-z0-9_]*=/.test(line)) {
      return line.replace(/^(\s*Environment\s*=\s*["']?[A-Za-z_][A-Za-z0-9_]*=).*$/, '$1<redacted>');
    }
    if (inLaunchdEnvironment || line.includes('<key>EnvironmentVariables</key>')) {
      let out = '';
      let pos = 0;
      while (pos < line.length) {
        const idx = line.indexOf('<', pos);
        if (idx === -1) {
          out += line.slice(pos);
          break;
        }
        out += line.slice(pos, idx);
        if (line.startsWith('<key>EnvironmentVariables</key>', idx)) {
          inLaunchdEnvironment = true;
          pendingLaunchdKey = false;
          out += '<key>EnvironmentVariables</key>';
          pos = idx + '<key>EnvironmentVariables</key>'.length;
          continue;
        }
        if (!inLaunchdEnvironment) {
          out += '<';
          pos = idx + 1;
          continue;
        }
        if (line.startsWith('</dict>', idx)) {
          inLaunchdEnvironment = false;
          pendingLaunchdKey = false;
          out += '</dict>';
          pos = idx + '</dict>'.length;
          continue;
        }
        if (line.startsWith('<key>', idx)) {
          const close = line.indexOf('</key>', idx + 5);
          if (close !== -1) {
            pendingLaunchdKey = true;
            const end = close + '</key>'.length;
            out += line.slice(idx, end);
            pos = end;
            continue;
          }
        }
        if (pendingLaunchdKey && line.startsWith('<string>', idx)) {
          const close = line.indexOf('</string>', idx + 8);
          if (close !== -1) {
            pendingLaunchdKey = false;
            out += '<string>&lt;redacted&gt;</string>';
            pos = close + '</string>'.length;
            continue;
          }
        }
        out += '<';
        pos = idx + 1;
      }
      return out;
    }
    if (/\bset\s+/i.test(line)) {
      return line
        .replace(/(^|[\s"&|])(set\s+\\"[A-Za-z_][A-Za-z0-9_]*=)[^"]*"/gi, '$1$2<redacted>\\"')
        .replace(/(^|[\s"&|])(set\s+"[A-Za-z_][A-Za-z0-9_]*=)[^"]*"/gi, '$1$2<redacted>"')
        .replace(/(^|[\s"&|])(set\s+[A-Za-z_][A-Za-z0-9_]*=)[^&|"\r\n]*/gi, '$1$2<redacted>');
    }
    return line;
  }).join('\n');
}

export function definitionPath(
  platform: ManagedServicePlatform,
  serviceName: string,
  paths: ManagedServicePaths,
): string {
  const safeName = assertValidServiceName(serviceName);
  switch (platform) {
    case 'systemd':
      return join(paths.homeDirectory, '.config', 'systemd', 'user', `${safeName}.service`);
    case 'launchd':
      return join(paths.homeDirectory, 'Library', 'LaunchAgents', `${safeName}.plist`);
    case 'windows':
      return join(serviceStateDirectory(paths.homeDirectory), 'windows-task.txt');
    case 'manual':
    default:
      return join(serviceStateDirectory(paths.homeDirectory), 'manual-service.txt');
  }
}

export function pidFilePath(platform: ManagedServicePlatform, stateDirectory: string): string {
  return join(stateDirectory, `${platform}.pid`);
}

export function suggestedCommands(platform: ManagedServicePlatform, path: string, serviceName: string): string[] {
  switch (platform) {
    case 'systemd':
      return [
        `systemctl --user daemon-reload`,
        `systemctl --user enable --now ${serviceName}.service`,
        `systemctl --user status ${serviceName}.service`,
      ];
    case 'launchd':
      return [
        `launchctl bootout ${launchdTarget(serviceName)} || true`,
        `launchctl bootstrap ${launchdDomain()} ${path}`,
        `launchctl print ${launchdTarget(serviceName)}`,
      ];
    case 'windows':
      return [
        `schtasks /Run /TN "${serviceName}"`,
        `schtasks /Query /TN "${serviceName}"`,
        `schtasks /Delete /TN "${serviceName}" /F`,
      ];
    case 'manual':
    default:
      // The product's own verbs drive the manual platform from any directory;
      // the last entry is the one callers name as the verify command.
      return [
        `goodvibes-daemon start-service`,
        `goodvibes-daemon service-status`,
      ];
  }
}
