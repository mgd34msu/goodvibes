import { Database } from 'bun:sqlite';
import { closeSync, constants, existsSync, fchmodSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

function writeRestrictedExportFile(dest: string, content: string): void {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(dest, flags, 0o600);
  try {
    try { fchmodSync(fd, 0o600); } catch { /* ignore on platforms without fchmod */ }
    writeFileSync(fd, content, { encoding: 'utf8' });
  } finally {
    closeSync(fd);
  }
}
import {
  approvalChoices,
  beginProgramSetup,
  followProgramSetup,
  GoodVibesClient,
  groupProgramModels,
  isRefused,
  isUnknownMethod,
  loadProgramSetups,
  nameOfProgram,
  newIdempotencyKey,
  parseContractCriteria,
  readUpdate,
  setupJobLine,
  versionLine,
  withNewestVersion,
  type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import {
  acpSelection,
  autonomyLevelToPermissionMode,
  DRIVER_IDS,
  DriverIdSchema,
  keyHoldLine,
  modelSettingKey,
  programVersionLine,
  readListPage,
  typedSecret,
  type AutonomyLevel,
  type EventEnvelope,
  type KeyHold,
  type PermissionMode,
  type ProgramModels,
  type ProgramSetup,
  type ReasoningEffort,
  type RiskClass,
  type SessionRecord,
  type ShellSnapshot,
} from '@goodvibes/contracts';
import { acpConnectionParty, createAcpStdioHost } from '@goodvibes/driver-acp';
import { discoverAcpPresets, resolveHarnessBinary, type DiscoveredAcpPreset, type DriverMcpServerSpec } from '@goodvibes/driver-core';
import { BUILTIN_PROVIDERS } from '@goodvibes/driver-native';
import { homeHolder, quickCheck, whyItWaits } from '@goodvibes/kernel';
import { loadManagedPolicy, PolicyGate, type ManagedPolicy } from '@goodvibes/policy';
import { detectWhatConfines, stripDynamicLinkerEnv } from '@goodvibes/sandbox';
import { newerDataText, newerVersionIn } from '../../daemon/src/newer-data.ts';
import { CLI_VERSION, emitUsageError, type ParsedCliArgs } from './cli-args.ts';
import { runImportConversations } from './cli-import-conversations.ts';
import {
  loadPersistedPolicyState,
  readLiveDiscovery,
  type PersistedPolicyState,
} from './cli-daemon-bootstrap.ts';
import {
  createBoundedStdioLineReader,
  DEFAULT_MAX_STDIO_LINE_CHARS,
} from './cli-mcp-commands.ts';
import { moduleMark, moduleText, type ListedModule } from './module-list.ts';
import { loadPrograms } from './program-models.ts';
import { inStartFolder, projectToStartIn } from './session-folder.ts';
import { StreamingDeltaDeduplicator } from './stream-dedup.ts';
import { confirmDestructiveCliAction, deleteStoredKey, readHiddenSecretFromTty } from './subcommands.ts';
import { sanitizeDisplayText, stripAllAnsi } from './tui/ansi-sanitize.ts';
import { truncateDisplay } from './tui/width.ts';

export interface DoctorDbDiagnostics {
  readonly source: 'daemon' | 'offline-readonly' | 'absent';
  readonly dbPath: string;
  readonly journalMode: string | null;
  readonly synchronousMode?: string | null | undefined;
  readonly filesystemType?: string | null | undefined;
  readonly runtimeEpoch?: number | null | undefined;
  readonly checkpointFullfsync?: boolean | undefined;
  readonly fts5Enabled?: boolean | undefined;
  readonly readWorkerEnabled?: boolean | undefined;
  readonly archivedThroughSeq?: number | undefined;
  readonly quickCheck: string | null;
  readonly integrityWarning: string | null;
  readonly healthy: boolean;
}

/** What each `BackendState` of `tailscale status --json` means, besides "Running". */
const TAILSCALE_STATES: Readonly<Record<string, string>> = {
  NeedsLogin: 'not signed in',
  NeedsMachineAuth: 'waiting for approval in your tailnet',
  Stopped: 'stopped (`tailscale up` starts it)',
  Starting: 'starting',
};

interface DiscoveredTailscale {
  readonly report: {
    readonly installed: boolean;
    readonly online: boolean;
    readonly host: string | null;
    readonly state: string | null;
    readonly error?: string;
  };
  readonly words: string;
}

/** Tailscale on the daemon's computer, or null while its module is off. */
async function discoverTailscale(client: GoodVibesClient): Promise<DiscoveredTailscale | null> {
  try {
    const status = await client.call<{
      backendState: string;
      self?: { hostName?: string; online?: boolean };
    }>('tailscale.status', {});
    const online = status.backendState === 'Running' && status.self?.online === true;
    const host = status.self?.hostName ?? null;
    return {
      report: { installed: true, online, host, state: status.backendState },
      words: online ? `online (${host ?? 'ready'})` : (TAILSCALE_STATES[status.backendState] ?? 'offline'),
    };
  } catch (err) {
    if (isUnknownMethod(err)) return null;
    const error = err instanceof Error ? err.message : String(err);
    const installed = !isRefused(err, 'NO_TAILSCALE');
    return {
      report: { installed, online: false, host: null, state: null, error },
      words: installed ? `no answer (${error})` : 'not installed',
    };
  }
}

/**
 * Inspect `goodvibes.db` strictly read-only (`{ readonly: true }` + `PRAGMA query_only = ON`)
 * without ever mutating the database, bumping `runtime_epoch`, or running migrations.
 */
export function readOfflineDbDiagnosticsReadOnly(dataDir: string): DoctorDbDiagnostics {
  const dbPath = join(dataDir, 'goodvibes.db');
  if (!existsSync(dbPath)) {
    return {
      source: 'absent',
      dbPath,
      journalMode: null,
      quickCheck: null,
      integrityWarning: null,
      healthy: true,
    };
  }
  let db: Database | null = null;
  let journalMode: string | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    db.exec('PRAGMA busy_timeout = 2000;');
    db.exec('PRAGMA query_only = ON;');
    const jmRow = db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get();
    journalMode = jmRow?.journal_mode ? jmRow.journal_mode.toLowerCase() : null;

    const found = quickCheck(db);
    const isOk = found.toLowerCase() === 'ok';

    let runtimeEpoch: number | null = null;
    let fts5Enabled: boolean | undefined;
    try {
      const hasRuntimeMeta = Boolean(
        db.query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'runtime_meta'",
        ).get(),
      );
      if (hasRuntimeMeta) {
        const epochRow = db.query<{ value_int: number }, [string]>(
          'SELECT value_int FROM runtime_meta WHERE key = ?',
        ).get('runtime_epoch');
        if (typeof epochRow?.value_int === 'number' && Number.isFinite(epochRow.value_int)) {
          runtimeEpoch = epochRow.value_int;
        }
      }
      fts5Enabled = Boolean(
        db.query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'",
        ).get(),
      );
    } catch {
      // Ignore secondary metadata read failures on corrupt/legacy DBs
    }

    return {
      source: 'offline-readonly',
      dbPath,
      journalMode,
      ...(runtimeEpoch !== null ? { runtimeEpoch } : {}),
      ...(fts5Enabled !== undefined ? { fts5Enabled } : {}),
      quickCheck: found,
      integrityWarning: isOk ? null : found,
      healthy: isOk,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      source: 'offline-readonly',
      dbPath,
      journalMode,
      quickCheck: msg,
      integrityWarning: msg,
      healthy: false,
    };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

async function collectDoctorDbDiagnostics(
  dataDir: string,
  discovery: Awaited<ReturnType<typeof readLiveDiscovery>>,
  /** Shows a line in the place of the one before. */
  tell: ((line: string) => void) | undefined,
): Promise<DoctorDbDiagnostics> {
  const dbPath = join(dataDir, 'goodvibes.db');
  if (discovery) {
    const rpcClient = new GoodVibesClient({
      wsUrl: discovery.wsUrl,
      token: discovery.token,
      reconnect: false,
    });
    try {
      await rpcClient.connect();
      const health = await rpcClient.call<{ readonly dbDiagnostics?: unknown }>('daemon.health', {});
      const raw = health?.dbDiagnostics;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const rec = raw as Record<string, unknown>;
        const journalMode = typeof rec['journalMode'] === 'string' ? rec['journalMode'] : null;
        const synchronousMode = typeof rec['synchronousMode'] === 'string' ? rec['synchronousMode'] : null;
        const filesystemType = typeof rec['filesystemType'] === 'string' ? rec['filesystemType'] : null;
        const runtimeEpoch = typeof rec['runtimeEpoch'] === 'number' && Number.isFinite(rec['runtimeEpoch'])
          ? rec['runtimeEpoch']
          : null;
        const checkpointFullfsync = typeof rec['checkpointFullfsync'] === 'boolean' ? rec['checkpointFullfsync'] : undefined;
        const fts5Enabled = typeof rec['fts5Enabled'] === 'boolean' ? rec['fts5Enabled'] : undefined;
        const readWorkerEnabled = typeof rec['readWorkerEnabled'] === 'boolean' ? rec['readWorkerEnabled'] : undefined;
        const archivedThroughSeq = typeof rec['archivedThroughSeq'] === 'number' && Number.isFinite(rec['archivedThroughSeq'])
          ? rec['archivedThroughSeq']
          : undefined;
        const integrityWarning = typeof rec['integrityWarning'] === 'string' && rec['integrityWarning'].trim().length > 0
          ? rec['integrityWarning'].trim()
          : null;
        return {
          source: 'daemon',
          dbPath,
          journalMode,
          ...(synchronousMode !== null ? { synchronousMode } : {}),
          ...(filesystemType !== null ? { filesystemType } : {}),
          ...(runtimeEpoch !== null ? { runtimeEpoch } : {}),
          ...(checkpointFullfsync !== undefined ? { checkpointFullfsync } : {}),
          ...(fts5Enabled !== undefined ? { fts5Enabled } : {}),
          ...(readWorkerEnabled !== undefined ? { readWorkerEnabled } : {}),
          ...(archivedThroughSeq !== undefined ? { archivedThroughSeq } : {}),
          quickCheck: integrityWarning ?? (rec['isToBeChecked'] === true ? null : 'ok'),
          integrityWarning,
          healthy: integrityWarning === null,
        };
      }
    } catch {
      // Fall back to strictly read-only offline probe below
    } finally {
      rpcClient.disconnect();
    }
  }
  tell?.('Reading the whole database to see whether it is damaged…');
  try {
    return readOfflineDbDiagnosticsReadOnly(dataDir);
  } finally {
    tell?.('');
  }
}

export async function handleDoctorCommand(input: {
  readonly parsed: ParsedCliArgs;
  readonly cwd: string;
  readonly dataDir: string;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
}): Promise<number> {
  const { parsed, cwd, dataDir, out, errOut } = input;
  const discovery = await readLiveDiscovery(dataDir);
  const subView = parsed.subArgs[0]?.toLowerCase();
  const configuredProviders = BUILTIN_PROVIDERS.filter((p) => Boolean(
    (p.apiKeyEnv && process.env[p.apiKeyEnv]) || (p.altApiKeyEnv && process.env[p.altApiKeyEnv]),
  )).map((p) => p.id);
  if (subView === 'explain') {
    const targetExpr = parsed.subArgs.slice(1).join(' ').trim();
    if (!targetExpr) {
      return emitUsageError('Usage: goodvibes doctor explain <tool-name | shell-command>', parsed.output, out, errOut);
    }
    let persisted: PersistedPolicyState = {
      savedMode: 'jev-decides',
      neverRunPatterns: [],
      rules: [],
    };
    try {
      persisted = loadPersistedPolicyState(dataDir);
    } catch {
      // Fall back to default policy if DB is unreadable
    }
    let managedPolicy: ManagedPolicy | null = null;
    try {
      managedPolicy = loadManagedPolicy();
    } catch {
      // Surface fallback evaluation if managed policy file is absent/unreadable in doctor explain
    }
    const gate = new PolicyGate({
      neverRunPatterns: persisted.neverRunPatterns,
      ...(managedPolicy ? { managedPolicy } : {}),
      ruleStore: {
        load: () => persisted.rules,
        save: () => {},
        revoke: () => false,
      },
    });
    const mode: PermissionMode = parsed.mode ?? (parsed.autonomy ? autonomyLevelToPermissionMode(parsed.autonomy) : persisted.savedMode);
    const tokens = targetExpr.split(/\s+/);
    const BUILTIN_TOOL_RISK_CLASS: Readonly<Record<string, RiskClass>> = {
      read: 'read',
      write: 'write',
      edit: 'write',
      multi_edit: 'write',
      undo_edit: 'write',
      exec: 'exec',
      glob: 'read',
      grep: 'read',
      fetch: 'network',
      web_search: 'network',
      repo_map: 'read',
      todo: 'read',
      artifacts: 'write',
      bg_exec: 'exec',
      delegate: 'exec',
      delegate_wait: 'read',
    };
    const PATH_BASED_TOOLS = new Set(['read', 'write', 'edit', 'multi_edit', 'undo_edit', 'repo_map', 'artifacts']);
    const isToolName = Object.hasOwn(BUILTIN_TOOL_RISK_CLASS, tokens[0]!);
    const toolName = isToolName ? tokens[0]! : 'exec';
    const riskClass: RiskClass = isToolName ? BUILTIN_TOOL_RISK_CLASS[toolName]! : 'exec';
    const dec = await gate.evaluate({
      sessionId: 'doctor-explain',
      workspaceRoot: cwd,
      toolName,
      riskClass,
      summary: targetExpr,
      mode,
      ...(mode === 'just-vibes' || mode === 'yolo' ? { turnInputParty: { party: 'owner' as const } } : {}),
      ...(toolName === 'exec' || toolName === 'bg_exec' ? { command: isToolName ? tokens.slice(1).join(' ') : targetExpr } : {}),
      ...(isToolName && PATH_BASED_TOOLS.has(toolName) && tokens[1] ? { targetPaths: [tokens[1]] } : {}),
    });
    // This command has no decision model at hand, so it says what one is for at Medium and High.
    const reason = mode !== 'jev-decides' || dec.action !== 'ask'
      ? dec.reason
      : `${dec.modelUnavailableReason === undefined ? `${dec.reason} At High the decision model decides instead.` : 'The decision model decides this.'} Without a decision model it runs, as at Max.`;
    const result = { target: targetExpr, toolName, riskClass, mode, decision: dec.action, decidedBy: dec.decidedBy, reason };
    out(parsed.output === 'json'
      ? `${JSON.stringify(result, null, 2)}\n`
      : `Policy Explain (${sanitizeDisplayText(mode)}):\n  Target:   ${sanitizeDisplayText(targetExpr)}\n  Tool:     ${sanitizeDisplayText(toolName)} (${sanitizeDisplayText(riskClass)})\n  Decision: ${sanitizeDisplayText(dec.action).toUpperCase()} (${sanitizeDisplayText(dec.decidedBy)})\n  Reason:   ${sanitizeDisplayText(reason)}\n`);
    return 0;
  }

  // Now, with the look at where it runs: the check of a large database takes a while.
  const holder = discovery ? null : homeHolder(dataDir);
  const waitsFor = holder ? whyItWaits(dataDir, holder) : undefined;
  const containmentCaps = await detectWhatConfines();
  const shouldCollectDbDiagnostics =
    parsed.output === 'json'
    || Boolean(parsed.strict)
    || (subView !== 'routing' && subView !== 'hooks');
  const dbDiagnostics = shouldCollectDbDiagnostics
    ? await collectDoctorDbDiagnostics(dataDir, discovery, process.stderr.isTTY ? (line) => errOut(`\r\x1b[K${line}`) : undefined)
    : undefined;
  const usedBy = discovery ? undefined : newerVersionIn(dataDir);
  const newerData = usedBy === undefined ? [] : newerDataText(usedBy);
  const acpPresets = discoverAcpPresets();
  const agyInstalled = Boolean(resolveHarnessBinary('agy'));
  const report = {
    version: CLI_VERSION,
    runtime: `bun ${Bun.version}`,
    platform: process.platform,
    stateDir: dataDir,
    daemonRunning: Boolean(discovery),
    daemonUrl: discovery?.url ?? null,
    providersCount: BUILTIN_PROVIDERS.length,
    configuredProvidersFromEnv: configuredProviders,
    driversInstalled: {
      native: true,
      'claude-code': Boolean(Bun.which('claude')),
      codex: Boolean(Bun.which('codex')),
      opencode: Boolean(Bun.which('opencode')),
      muse: Boolean(Bun.which('muse')),
      acp: Boolean(Bun.which('acp')) || acpPresets.some((p) => p.installed),
      antigravity: agyInstalled,
    },
    acpPresets: acpPresets.map((p) => ({
      id: p.id,
      displayName: p.displayName,
      description: p.description,
      binary: p.binary,
      args: p.args,
      installed: p.installed,
      binaryPath: p.binaryPath,
    })),
    sandbox: {
      bwrap: Boolean(containmentCaps.bubblewrapPath),
      seatbelt: Boolean(containmentCaps.seatbeltPath),
      landlock: containmentCaps.landlockSupported,
      linuxCgroup: containmentCaps.linuxCgroup,
      available: containmentCaps.available,
      preferredBackend: containmentCaps.preferredBackend,
      ...(containmentCaps.problem === undefined ? {} : { problem: containmentCaps.problem }),
    },
    ...(dbDiagnostics ? { dbDiagnostics } : {}),
    ...(usedBy === undefined ? {} : { dataUsedBy: usedBy, problem: newerData.join(' ') }),
    ...(subView ? { view: subView } : {}),
  };
  if (parsed.output === 'json') {
    out(`${JSON.stringify(report, null, 2)}\n`);
  } else if (subView === 'routing') {
    const presetSummary = acpPresets
      .map((p) => `${p.id} (${p.installed ? 'installed' : 'missing'})`)
      .join(', ');
    out([
      'Driver & Provider Routing:',
      '  Default unmapped providers: GoodVibes Native',
      `  Env-configured providers:   ${configuredProviders.length > 0 ? configuredProviders.join(', ') : '(none in process env; check encrypted store via `goodvibes auth`)'}`,
      `  CLI harnesses installed:    ${Object.entries(report.driversInstalled).filter(([, v]) => v === true).map(([k]) => k).join(', ')}`,
      `  Antigravity (agy):          ${agyInstalled ? 'installed' : 'not installed'}`,
      `  ACP presets:                ${presetSummary}`,
      '',
    ].join('\n'));
  } else if (subView === 'hooks') {
    let hookCount = 0;
    let connectedLiveDaemon = false;
    if (discovery) {
      const rpcClient = new GoodVibesClient({
        wsUrl: discovery.wsUrl,
        token: discovery.token,
        reconnect: false,
      });
      try {
        await rpcClient.connect();
        connectedLiveDaemon = true;
        const res = await rpcClient.call<{
          readonly rules?: readonly unknown[];
        }>('hooks.list', {});
        hookCount = Array.isArray(res?.rules) ? res.rules.length : 0;
      } catch {
        // If live daemon responded with an error (e.g. mod-hooks not enabled), keep hookCount = 0
        // without opening raw SQLite while the daemon owns the DB.
      } finally {
        rpcClient.disconnect();
      }
    }
    if (!connectedLiveDaemon) {
      const dbPath = join(dataDir, 'goodvibes.db');
      if (existsSync(dbPath)) {
        try {
          const db = new Database(dbPath, { readonly: true });
          try {
            db.exec('PRAGMA busy_timeout = 2000;');
            db.exec('PRAGMA query_only = ON;');
            const hasTable = Boolean(
              db.query<{ name: string }, []>(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mod_hooks'",
              ).get(),
            );
            if (hasTable) {
              const rows = db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_hooks').get();
              hookCount = rows?.c ?? 0;
            }
          } catch { /* mod_hooks table not enabled yet */ }
          finally { db.close(); }
        } catch { /* ignore */ }
      }
    }
    out(`Hooks: ${hookCount} (${sanitizeDisplayText(dataDir)}). \`goodvibes hooks\` shows, adds and removes them.\n`);
  } else {
    const dbLine = !dbDiagnostics || dbDiagnostics.source === 'absent'
      ? `  Database:  not initialized yet (${sanitizeDisplayText(join(dataDir, 'goodvibes.db'))})`
      : dbDiagnostics.healthy
        ? `  Database:  ${dbDiagnostics.quickCheck === null ? 'being checked, since GoodVibes was not closed the last time' : 'ok'} (source=${dbDiagnostics.source}, journal=${sanitizeDisplayText(dbDiagnostics.journalMode ?? 'unknown')}${dbDiagnostics.synchronousMode ? `, sync=${sanitizeDisplayText(dbDiagnostics.synchronousMode)}` : ''}${dbDiagnostics.runtimeEpoch !== null && dbDiagnostics.runtimeEpoch !== undefined ? `, epoch=${dbDiagnostics.runtimeEpoch}` : ''})`
        : `  Database:  INTEGRITY ISSUE (${sanitizeDisplayText(dbDiagnostics.integrityWarning ?? dbDiagnostics.quickCheck ?? 'check failed')}; source=${dbDiagnostics.source}, journal=${sanitizeDisplayText(dbDiagnostics.journalMode ?? 'unknown')})`;
    const acpPresetSummary = acpPresets
      .map((p) => `${p.id}=${p.installed ? 'installed' : 'missing'}`)
      .join(', ');
    const lines = [
      `GoodVibes Doctor (${report.version})`,
      `  Runtime:   ${report.runtime} (${report.platform})`,
      `  State dir: ${sanitizeDisplayText(report.stateDir)}`,
      `  Daemon:    ${report.daemonRunning ? `running at ${sanitizeDisplayText(report.daemonUrl ?? '')}` : `${{ starting: 'starting', copying: 'keeping a copy of your data before the update', waiting: 'starting', running: 'running, but it does not answer', ending: 'ending', none: 'not running' }[holder?.service ?? 'none']}${holder?.service ? ` (process ${holder.pid})` : ''}`}`,
      ...(waitsFor === undefined ? [] : [`             ${sanitizeDisplayText(waitsFor)}`]),
      `  Providers: ${report.providersCount} built-in native providers (${configuredProviders.length} configured in env)`,
      `  ACP presets: ${acpPresetSummary}`,
      `  Sandbox:   bwrap=${report.sandbox.bwrap}, seatbelt=${report.sandbox.seatbelt}, landlock=${report.sandbox.landlock}, linuxCgroup=${report.sandbox.linuxCgroup} (preferred=${report.sandbox.preferredBackend})`,
      ...(report.sandbox.problem === undefined ? [] : [`             ${sanitizeDisplayText(report.sandbox.problem)}`]),
      dbLine,
      ...newerData.map((line, i) => `  ${i === 0 ? 'WARNING:  ' : '          '} ${sanitizeDisplayText(line)}`),
    ];
    if (dbDiagnostics && (!dbDiagnostics.healthy || dbDiagnostics.integrityWarning !== null)) {
      lines.push(
        `  WARNING:   SQLite integrity issue detected (${sanitizeDisplayText(dbDiagnostics.integrityWarning ?? dbDiagnostics.quickCheck ?? 'unknown')}). To repair it: goodvibes service stop, then goodvibes db salvage`,
      );
    }
    lines.push('');
    out(lines.join('\n'));
  }
  if (parsed.strict && (!report.daemonRunning || !report.sandbox.available || usedBy !== undefined || (dbDiagnostics !== undefined && !dbDiagnostics.healthy))) return 1;
  return 0;
}

/** Where the line can't be written over, the same step is written again after so long, with how far it is. */
const SAY_AGAIN_MS = 30_000;

/** Installs or updates a program and says how far that is. The first Ctrl+C stops it, the second only this command. */
async function followSetupInTerminal(
  call: ProgramRpcCall,
  action: 'install' | 'update',
  { driverId }: ProgramSetup,
  out: ((s: string) => void) | undefined,
  isTty = process.stdout.isTTY,
): Promise<ProgramSetup | undefined> {
  let said = '';
  let saidAt = 0;
  const onStop = (): void => {
    void call('drivers.cancelInstall', { driverId }).then((answer) => {
      if ((answer as { readonly cancelled: boolean }).cancelled) return;
      out?.(`${isTty ? '\r\x1b[K' : ''}It goes on: stopped now it could leave half a program behind.\n`);
    }).catch(() => {});
  };
  process.once('SIGINT', onStop);
  try {
    return await followProgramSetup(call, await beginProgramSetup(call, action, driverId), ({ job }) => {
      if (!out || !job) return;
      const isOver = job.status !== 'running';
      if (isTty) {
        // One row, or the next line would leave a part of it standing
        const room = (process.stdout.columns || 80) - setupJobLine({ ...job, message: '' }).length - 1;
        const message = isOver ? job.message : truncateDisplay(sanitizeDisplayText(job.message), room);
        out(`\r\x1b[K${sanitizeDisplayText(setupJobLine({ ...job, message }))}${isOver ? '\n' : ''}`);
      } else if (isOver || job.message !== said || performance.now() - saidAt >= SAY_AGAIN_MS) {
        out(`${sanitizeDisplayText(job.message === said ? setupJobLine(job) : job.message)}\n`);
        said = job.message;
        saidAt = performance.now();
      }
    });
  } finally {
    process.off('SIGINT', onStop);
  }
}

export type DaemonManagementResult =
  | { readonly kind: 'handled'; readonly exitCode: number }
  | { readonly kind: 'resume-tui'; readonly resumeSessionId: string }
  | { readonly kind: 'unhandled' };

export async function handleDaemonManagementCommand(input: {
  readonly parsed: ParsedCliArgs;
  readonly cwd: string;
  readonly dataDir?: string | undefined;
  readonly wsUrl: string;
  readonly client: GoodVibesClient;
  readonly snapshot: ShellSnapshot;
  readonly isTty?: boolean | undefined;
  readonly stdin?: NodeJS.ReadableStream | undefined;
  readonly stdinText?: string | undefined;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
}): Promise<DaemonManagementResult> {
  const { parsed, cwd, dataDir, wsUrl, client, snapshot, isTty, stdin, stdinText, out, errOut } = input;
  const options = { isTty, stdin, stdinText };

  const run = async (): Promise<number | { readonly resumeTui: string } | null> => {
  if (parsed.command === 'status') {
    if (parsed.subArgs.length > 0) {
      return emitUsageError(`Unexpected argument "${parsed.subArgs[0]}" for status. Usage: goodvibes status`, parsed.output, out, errOut);
    }
    const summary = {
      connected: true,
      cursor: snapshot.cursor,
      permissionMode: snapshot.permissionMode,
      defaultDriver: snapshot.defaultDriver,
      sessions: snapshot.sessions.length,
      activeFleet: snapshot.fleet.filter((n) => !n.isBackgroundService && n.status === 'running').length,
      pendingApprovals: snapshot.approvals.length,
    };
    // An older service does not say it.
    const update = await readUpdate((method, params, callOptions) => client.call(method, params, callOptions)).catch(() => undefined);
    const version = update && { installed: update.installed, newest: update.newest, problem: update.problem?.message };
    out(parsed.output === 'json'
      ? `${JSON.stringify({ ...summary, version }, null, 2)}\n`
      : `The GoodVibes service runs.\nPermission mode: ${summary.permissionMode}\nProgram for new chats: ${nameOfProgram(summary.defaultDriver)}\nChats: ${summary.sessions}\nAgents at work: ${summary.activeFleet}\n${
        update ? `GoodVibes ${sanitizeDisplayText(versionLine(update))}\n` : ''}`);
    return 0;
  }

  if (parsed.command === 'providers') {
    const sub = parsed.subArgs[0];
    if (sub === 'current') {
      const read = async (key: string): Promise<unknown> =>
        (await client.call<{ value: unknown }>('settings.get', { key }).catch(() => ({ value: null }))).value;
      const defaultModel = await read('model.default');
      const { defaultDriver } = snapshot;
      const driverModel = defaultDriver === 'native' ? undefined : await read(modelSettingKey(defaultDriver));
      out(parsed.output === 'json'
        ? `${JSON.stringify({ defaultModel, defaultDriver, ...(driverModel !== undefined ? { driverModel } : {}) })}\n`
        : `Default model: ${sanitizeDisplayText(String(defaultModel ?? '(auto)'))} · Default driver: ${sanitizeDisplayText(defaultDriver)}${
          driverModel !== undefined ? ` (model: ${sanitizeDisplayText(String(driverModel ?? 'its own default'))})` : ''
        }\n`);
      return 0;
    }
    if (sub === 'use') {
      if (!parsed.subArgs[1]) {
        return emitUsageError('Usage: goodvibes providers use <model>', parsed.output, out, errOut);
      }
      await client.call('settings.set', { key: 'model.default', value: parsed.subArgs[1] });
      out(`Default model set to ${sanitizeDisplayText(parsed.subArgs[1])}.\n`);
      return 0;
    }
    if (sub === 'discover') {
      if (!parsed.subArgs[1]) {
        return emitUsageError('Usage: goodvibes providers discover <providerId>', parsed.output, out, errOut);
      }
      const res = await client.call<{ models: string[] }>('providers.discoverModels', { providerId: parsed.subArgs[1] });
      out(parsed.output === 'json' ? `${JSON.stringify(res, null, 2)}\n` : `${res.models.map(sanitizeDisplayText).join('\n')}\n`);
      return 0;
    }
    if (sub !== undefined && sub !== 'list') {
      return emitUsageError(`Unknown providers subcommand "${sub}". Usage: goodvibes providers [list|current|use <model>|discover <providerId>]`, parsed.output, out, errOut);
    }
    const res = await client.call<{ providers: Array<{ id: string; displayName?: string; name?: string; configured: boolean; hold?: KeyHold; defaultModels?: readonly string[] }> }>('providers.list', {});
    if (parsed.output === 'json') { out(`${JSON.stringify(res, null, 2)}\n`); return 0; }
    for (const p of res.providers) {
      const label = p.displayName ?? p.name ?? p.id;
      const hold = p.hold ? `  (${keyHoldLine(p.hold)})` : '';
      out(`[${p.configured ? 'on ' : 'off'}] ${sanitizeDisplayText(p.id).padEnd(20)} ${sanitizeDisplayText(label).padEnd(26)} ${sanitizeDisplayText(p.defaultModels?.[0] ?? '')}${hold}\n`);
    }
    return 0;
  }

  if (parsed.command === 'drivers') {
    const sub = parsed.subArgs[0];
    if (sub === 'models') {
      const named = parsed.subArgs[1] ?? '';
      const agent = acpSelection(named).acpAgentId;
      const driverId = DriverIdSchema.safeParse(agent ? 'acp' : named).data;
      if (!driverId || driverId === 'native') {
        const programs = DRIVER_IDS.filter((id) => id !== 'native').join('|');
        return emitUsageError(`Usage: goodvibes drivers models <${programs}|acp:<agent>>`, parsed.output, out, errOut);
      }
      let list: ProgramModels | undefined;
      await loadPrograms(client, { driverId, acpAgentId: agent }, (next, isAsking) => {
        list = next;
        if (isAsking && parsed.output !== 'json') errOut(`Asking ${sanitizeDisplayText(named)} for its models…\n`);
      });
      if (parsed.output === 'json') { out(`${JSON.stringify(list, null, 2)}\n`); return list?.models.length ? 0 : 1; }
      for (const group of groupProgramModels(list?.models ?? [])) {
        if (group.name) out(`${sanitizeDisplayText(group.name)}:\n`);
        for (const model of group.models) {
          const options = (model.options ?? []).map((option) =>
            option.kind === 'choice' ? `${option.name}: ${option.choices.map(({ name }) => name).join(', ')}` : option.name);
          out(`${sanitizeDisplayText(model.id).padEnd(34)} ${sanitizeDisplayText(`${model.displayName}${options.length > 0 ? `  [${options.join('; ')}]` : ''}`)}\n`);
        }
      }
      if (list?.problem) errOut(`${sanitizeDisplayText(list.problem.message)}${list.models.length > 0 ? ' This is the last list it gave.' : ''}\n`);
      return list?.models.length ? 0 : 1;
    }
    const call: ProgramRpcCall = (method, params, callOptions) => client.call(method, params, callOptions);
    if (sub === 'install' || sub === 'update') {
      const programs = await loadProgramSetups(call);
      const known = programs.find(({ driverId }) => driverId === parsed.subArgs[1]);
      if (!known) {
        const names = programs.map(({ driverId }) => driverId).join('|');
        return emitUsageError(`Usage: goodvibes drivers ${sub} <${names}>`, parsed.output, out, errOut);
      }
      const ended = await followSetupInTerminal(call, sub, known, parsed.output === 'json' ? undefined : out, options.isTty);
      if (parsed.output === 'json') out(`${JSON.stringify(ended, null, 2)}\n`);
      return ended?.job?.status === 'done' ? 0 : 1;
    }
    if (sub !== undefined && sub !== 'status' && sub !== 'list') {
      return emitUsageError(`Unknown drivers subcommand "${sub}". Usage: goodvibes drivers [status|list|models <program>|install <program>|update <program>]`, parsed.output, out, errOut);
    }
    const newestKnown = async (): Promise<readonly ProgramSetup[]> => {
      const read = await loadProgramSetups(call);
      if (parsed.output !== 'json' && read.some(({ isLooking }) => isLooking)) errOut('Looking for newer versions…\n');
      const known = await Promise.all(read.map((setup) => withNewestVersion(call, setup)));
      return known.filter((setup) => setup !== undefined);
    };
    const [res, setups] = await Promise.all([
      client.call<{ drivers: Array<{ id: string; displayName?: string; installed: boolean; authenticated?: boolean }> }>('drivers.status', {}),
      newestKnown().catch(() => []),
    ]);
    const acpRes = await client.call<{ presets?: readonly DiscoveredAcpPreset[] }>('acp.agents.list', {}).catch(() => null);
    const acpPresets = Array.isArray(acpRes?.presets) ? acpRes.presets : discoverAcpPresets();
    if (parsed.output === 'json') { out(`${JSON.stringify({ ...res, setups, acpPresets }, null, 2)}\n`); return 0; }
    for (const d of res.drivers) {
      const setup = setups.find(({ driverId }) => driverId === d.id);
      const version = setup?.installed ? ` (${programVersionLine(setup)})` : '';
      out(`${d.installed ? '✓' : '·'} ${sanitizeDisplayText(d.id).padEnd(13)} ${sanitizeDisplayText(`${d.displayName ?? d.id}${version}`)}${d.authenticated ? ' [auth]' : ''}\n`);
    }
    if (acpPresets.length > 0) {
      out('\nACP Presets:\n');
      for (const preset of acpPresets) {
        const cmd = [preset.binary, ...preset.args].join(' ');
        out(`${preset.installed ? '✓' : '·'} ${sanitizeDisplayText(preset.id).padEnd(16)} ${sanitizeDisplayText(preset.displayName)} (${sanitizeDisplayText(cmd)}) [${preset.installed ? 'installed' : 'missing'}]\n`);
      }
    }
    return 0;
  }

  if (parsed.command === 'sessions') {
    const sub = parsed.subArgs[0];
    /** What the service answers about a session, or null when it has no such session. */
    const askAbout = <T>(answer: Promise<T>): Promise<T | null> => answer.catch((err: unknown) => {
      if (isRefused(err, 'SESSION_NOT_FOUND')) return null;
      throw err;
    });
    const noSession = async (sessionId: string): Promise<number> => {
      const where = dataDir ? (await import('./cli/default-host.ts')).onlyLookedHere(dataDir, wsUrl) : '';
      return emitUsageError(`Session not found: ${sessionId}${where}`, parsed.output, out, errOut);
    };
    if (sub === 'resume') {
      const targetId = parsed.subArgs[1];
      if (!targetId) {
        return emitUsageError('Usage: goodvibes sessions resume <sessionId>', parsed.output, out, errOut);
      }
      const detail = await askAbout(client.call<{ session?: SessionRecord }>('session.detail', { sessionId: targetId }));
      if (!detail) return noSession(targetId);
      if (options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY)) {
        return { resumeTui: targetId };
      } else {
        const safeTargetId = sanitizeDisplayText(targetId);
        out(`Session ${safeTargetId} ready. Resume in an interactive terminal with: goodvibes --resume ${safeTargetId}\n`);
        return 0;
      }
    }
    if (sub === 'show') {
      if (!parsed.subArgs[1]) {
        return emitUsageError('Usage: goodvibes sessions show <sessionId>', parsed.output, out, errOut);
      }
      const detail = await askAbout(client.call('session.detail', { sessionId: parsed.subArgs[1] }));
      if (!detail) return noSession(parsed.subArgs[1]);
      out(`${JSON.stringify(detail, null, 2)}\n`);
      return 0;
    }
    if (sub === 'export') {
      if (!parsed.subArgs[1]) {
        return emitUsageError('Usage: goodvibes sessions export <sessionId> [json|markdown] [outFile]', parsed.output, out, errOut);
      }
      const arg2 = parsed.subArgs[2];
      const isExplicitFormat = arg2 === 'json' || arg2 === 'markdown' || arg2 === 'md';
      const outFile = isExplicitFormat ? parsed.subArgs[3] : arg2;
      const format = isExplicitFormat
        ? (arg2 === 'json' ? 'json' : 'markdown')
        : (outFile?.toLowerCase().endsWith('.json') ? 'json' : 'markdown');
      const res = await askAbout(client.call<{ content: string }>('session.export', { sessionId: parsed.subArgs[1], format, redactForExport: true }));
      if (!res) return noSession(parsed.subArgs[1]);
      if (outFile) {
        const dest = resolve(cwd, outFile);
        writeRestrictedExportFile(dest, `${res.content}\n`);
        out(parsed.output === 'json'
          ? `${JSON.stringify({ ok: true, sessionId: parsed.subArgs[1], format, path: dest })}\n`
          : `Exported session ${sanitizeDisplayText(parsed.subArgs[1])} (${format}) to ${sanitizeDisplayText(dest)}\n`);
        return 0;
      }
      const exportIsTty = options.isTty ?? Boolean(process.stdout.isTTY);
      out(`${exportIsTty ? stripAllAnsi(res.content) : res.content}\n`);
      return 0;
    }
    if (sub === 'import') return runImportConversations(parsed, client, cwd, out, errOut);
    if (sub !== undefined && sub !== 'list') {
      return emitUsageError(`Unknown sessions subcommand "${sub}". Usage: goodvibes sessions [list|show <id>|resume <id>|export <id> [json|markdown] [file]|import [<program> [<id>...]] [--all]]`, parsed.output, out, errOut);
    }
    const sessions = snapshot.sessions;
    if (parsed.output === 'json') { out(`${JSON.stringify({ sessions }, null, 2)}\n`); return 0; }
    for (const s of sessions) {
      out(`${sanitizeDisplayText(s.id)}  [${sanitizeDisplayText(s.driverId)}]  ${sanitizeDisplayText(s.status).padEnd(8)}  ${sanitizeDisplayText(s.title)}\n`);
    }
    return 0;
  }

  if (parsed.command === 'modules') {
    const sub = parsed.subArgs[0];
    if (sub === 'enable' || sub === 'disable') {
      if (!parsed.subArgs[1]) {
        return emitUsageError(`Usage: goodvibes modules ${sub} <moduleId>`, parsed.output, out, errOut);
      }
      const res = await client.call('modules.setEnabled', {
        moduleId: parsed.subArgs[1],
        enabled: sub === 'enable',
      });
      out(parsed.output === 'json' ? `${JSON.stringify(res)}\n` : `Module "${sanitizeDisplayText(parsed.subArgs[1])}" ${sub}d.\n`);
      return 0;
    }
    if (sub !== undefined && sub !== 'list') {
      return emitUsageError(`Unknown modules subcommand "${sub}". Usage: goodvibes modules [list|enable <moduleId>|disable <moduleId>]`, parsed.output, out, errOut);
    }
    const res = await client.call<{ modules: ListedModule[] }>('modules.list', {});
    if (parsed.output === 'json') { out(`${JSON.stringify(res, null, 2)}\n`); return 0; }
    for (const m of res.modules) out(`${moduleMark(m)} ${sanitizeDisplayText(m.id).padEnd(22)} ${moduleText(m)}\n`);
    return 0;
  }

  if (parsed.command === 'secrets') {
    const sub = parsed.subArgs[0];
    if (sub === 'set') {
      if (!parsed.subArgs[1]) {
        return emitUsageError(
          'Usage: goodvibes secrets set <KEY> [--stdin] (or omit <VALUE> for a hidden TTY prompt)',
          parsed.output,
          out,
          errOut,
        );
      }
      const positionalVal = parsed.subArgs.slice(2).join(' ').trim();
      let val = '';
      if (parsed.readStdin) {
        val = typedSecret(options.stdinText ?? await new Response(Bun.stdin.stream()).text());
      } else if (positionalVal) {
        errOut('Warning: a key or password in the command itself stays in the history of your shell, and other programs can read it. Leave <VALUE> out to type it hidden, or give it with --stdin.\n');
        val = positionalVal;
      } else if ((options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY)) && parsed.output === 'text') {
        const entered = await readHiddenSecretFromTty(parsed.subArgs[1], out, options.stdin);
        if (entered === null) return 130;
        val = entered;
      }
      if (!val) {
        return emitUsageError(
          'Usage: goodvibes secrets set <KEY> [--stdin] (or omit <VALUE> for a hidden TTY prompt)',
          parsed.output,
          out,
          errOut,
        );
      }
      await client.call('secrets.set', { key: parsed.subArgs[1], value: val });
      out(
        parsed.output === 'json'
          ? `${JSON.stringify({ ok: true, key: parsed.subArgs[1] })}\n`
          : `Stored encrypted secret "${sanitizeDisplayText(parsed.subArgs[1])}".\n`,
      );
      return 0;
    }
    if (sub === 'delete') {
      if (!parsed.subArgs[1]) {
        return emitUsageError('Usage: goodvibes secrets delete <KEY> [--yes]', parsed.output, out, errOut);
      }
      const confirmed = await confirmDestructiveCliAction({
        yes: Boolean(parsed.yes),
        isTty: options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
        output: parsed.output,
        stdin: options.stdin,
        out,
        errOut,
        prompt: `Delete encrypted secret "${sanitizeDisplayText(parsed.subArgs[1])}"?`,
      });
      if (!confirmed) return 2;
      const note = await deleteStoredKey(client, parsed.subArgs[1]);
      out(
        parsed.output === 'json'
          ? `${JSON.stringify({ ok: true, deleted: parsed.subArgs[1], ...(note ? { note } : {}) })}\n`
          : `Deleted secret "${sanitizeDisplayText(parsed.subArgs[1])}".${note ? ` ${sanitizeDisplayText(note)}` : ''}\n`,
      );
      return 0;
    }
    if (sub !== undefined && sub !== 'list') {
      return emitUsageError(`Unknown secrets subcommand "${sub}". Usage: goodvibes secrets [list|set <KEY> [--stdin]|delete <KEY> [--yes]|reset [--yes]]`, parsed.output, out, errOut);
    }
    const res = await client.call<{ secrets: Array<{ key: string; scope: string }> }>('secrets.list', {});
    out(parsed.output === 'json'
      ? `${JSON.stringify(res, null, 2)}\n`
      : res.secrets.map((s) => `${sanitizeDisplayText(s.key)} (${sanitizeDisplayText(s.scope)})`).join('\n') + '\n');
    return 0;
  }

  if (parsed.command === 'config') {
    if (parsed.subArgs[0] === 'set' && parsed.subArgs[1] && parsed.subArgs[2] !== undefined) {
      let val: unknown = parsed.subArgs[2];
      try { val = JSON.parse(parsed.subArgs[2]); } catch { /* plain string */ }
      await client.call('settings.set', { key: parsed.subArgs[1], value: val });
      out(`Updated setting "${sanitizeDisplayText(parsed.subArgs[1])}".\n`);
      return 0;
    }
    if (parsed.subArgs[0] === 'get' && parsed.subArgs[1]) {
      const res = await client.call('settings.get', { key: parsed.subArgs[1] });
      out(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    return emitUsageError('Usage: goodvibes config <get|set> <key> [value]', parsed.output, out, errOut);
  }

  if (parsed.command === 'work') {
    const sub = parsed.subArgs[0] ?? 'list';
    if (sub === 'show') {
      if (!parsed.subArgs[1]) {
        return emitUsageError('Usage: goodvibes work show <contractId>', parsed.output, out, errOut);
      }
      await client.call('modules.setEnabled', { moduleId: 'mod-contracts', enabled: true }).catch(() => {});
      const contractId = parsed.subArgs[1];
      const { nextAttempts, attempts, ...about } = await client.call<{ attempts: ReadonlyArray<{ id: string }>; nextAttempts?: string }>('contracts.detail', { contractId });
      const { items: all } = await readListPage(undefined, async (cursor) => {
        if (!cursor) return { items: attempts, nextCursor: nextAttempts };
        const page = await client.call<{ attempts: typeof attempts; nextCursor?: string }>('contracts.attempts.list', { contractId, cursor });
        return { items: page.attempts, nextCursor: page.nextCursor };
      }, ({ id }) => id);
      out(`${JSON.stringify({ ...about, attempts: all }, null, 2)}\n`);
      return 0;
    }
    if (sub === 'create') {
      if (!parsed.subArgs[1] || !parsed.subArgs[2]) {
        return emitUsageError('Usage: goodvibes work create <title> <goal>', parsed.output, out, errOut);
      }
      await client.call('modules.setEnabled', { moduleId: 'mod-contracts', enabled: true }).catch(() => {});
      const proj = await projectToStartIn(client, cwd);
      const goal = parsed.subArgs.slice(2).join(' ');
      const res = await client.call('contracts.create', { projectId: proj.id, title: parsed.subArgs[1], goal, criteria: parseContractCriteria(goal) });
      out(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    if (sub !== 'list') {
      return emitUsageError(`Unknown work subcommand "${sub}". Usage: goodvibes work [list|show <contractId>|create <title> <goal>]`, parsed.output, out, errOut);
    }
    await client.call('modules.setEnabled', { moduleId: 'mod-contracts', enabled: true }).catch(() => {});
    const { items: contracts } = await readListPage(undefined, async (cursor) => {
      const page = await client.call<{ contracts: ReadonlyArray<{ id: string }>; nextCursor?: string }>('contracts.list', cursor ? { cursor } : {});
      return { items: page.contracts, nextCursor: page.nextCursor };
    }, ({ id }) => id);
    out(`${JSON.stringify({ contracts }, null, 2)}\n`);
    return 0;
  }

  if (parsed.command === 'remote') {
    const sub = parsed.subArgs[0];
    if (sub !== undefined && sub !== 'discover' && sub !== 'pair') {
      return emitUsageError(
        `Unknown remote subcommand "${sub}". Usage: goodvibes remote [discover|pair]`,
        parsed.output,
        out,
        errOut,
      );
    }
  }
  const parsePairOriginOverride = (args: readonly string[]): { readonly ok: true; readonly origin?: string } | { readonly ok: false; readonly error: string } => {
    let origin: string | undefined;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      let rawVal: string | undefined;
      if (arg === '--origin') {
        rawVal = args[++i]?.trim();
        if (!rawVal) {
          return { ok: false, error: 'Missing value for --origin. Usage: goodvibes pair [--origin https://...]' };
        }
      } else if (arg.startsWith('--origin=')) {
        rawVal = arg.slice('--origin='.length).trim();
        if (!rawVal) {
          return { ok: false, error: 'Missing value for --origin. Usage: goodvibes pair [--origin https://...]' };
        }
      } else {
        return { ok: false, error: `Unexpected argument "${arg}" for pair. Usage: goodvibes pair [--origin https://...]` };
      }
      try {
        const u = new URL(rawVal);
        if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) {
          return { ok: false, error: `Invalid --origin "${rawVal}" (expected http:// or https:// URL without credentials)` };
        }
        origin = `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
      } catch {
        return { ok: false, error: `Invalid --origin "${rawVal}" (expected http:// or https:// URL)` };
      }
    }
    return { ok: true, ...(origin ? { origin } : {}) };
  };
  let pairOriginOverride: string | undefined;
  if (parsed.command === 'pair' && parsed.subArgs.length > 0) {
    const parsedOrigin = parsePairOriginOverride(parsed.subArgs);
    if (!parsedOrigin.ok) {
      return emitUsageError(parsedOrigin.error, parsed.output, out, errOut);
    }
    pairOriginOverride = parsedOrigin.origin;
  }

  if (parsed.command === 'remote' && parsed.subArgs[0] === 'discover') {
    const httpBase = wsUrl.replace(/^ws/, 'http').replace(/\/ws$/, '');
    const sshConfigHosts: string[] = [];
    const sshConfigPath = join(homedir(), '.ssh', 'config');
    if (existsSync(sshConfigPath)) {
      try {
        const rawSsh = readFileSync(sshConfigPath, 'utf8');
        for (const line of rawSsh.split(/\r?\n/)) {
          const m = /^\s*Host\s+(.+)$/i.exec(line);
          if (!m) continue;
          const hostPart = m[1]!.replace(/#.*$/, '').trim();
          for (const token of hostPart.split(/\s+/)) {
            if (token && !token.includes('*') && !token.includes('?') && !token.startsWith('!') && !sshConfigHosts.includes(token)) {
              sshConfigHosts.push(token);
            }
          }
        }
      } catch { /* ignore unreadable ~/.ssh/config */ }
    }
    const [devices, tailscale, cluster] = await Promise.all([
      client.call<{ devices: ReadonlyArray<{ readonly revokedAt?: number }> }>('remote.listDevices', {}).catch(() => ({ devices: [] })),
      discoverTailscale(client),
      client.call<{ nodes: Array<{ id: string; name: string; status: string }> }>('cluster.listNodes', {}).catch(() => ({ nodes: [] })),
    ]);
    const report = {
      daemonUrl: httpBase,
      wsUrl,
      pairedDevices: devices.devices.filter(({ revokedAt }) => revokedAt === undefined).length,
      sshConfigHosts,
      tailscale: tailscale?.report ?? null,
      clusterNodes: cluster.nodes.length,
    };
    out(parsed.output === 'json'
      ? `${JSON.stringify(report, null, 2)}\n`
      : [
          `Address:         ${sanitizeDisplayText(httpBase)}`,
          `For apps:        ${sanitizeDisplayText(wsUrl)}`,
          `Paired devices:  ${report.pairedDevices}`,
          `SSH hosts:       ${sshConfigHosts.length > 0 ? sshConfigHosts.map(sanitizeDisplayText).join(', ') : 'none in ~/.ssh/config'}`,
          `Tailscale:       ${sanitizeDisplayText(tailscale?.words ?? 'switched off')}`,
          `Group:           ${report.clusterNodes === 0 ? 'no other machines' : report.clusterNodes === 1 ? '1 machine' : `${report.clusterNodes} machines`}`,
          '',
        ].join('\n'));
    return 0;
  }

  if (parsed.command === 'pair' || parsed.command === 'remote') {
    await client.call('modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true }).catch(() => {});
    const tunnel = pairOriginOverride
      ? null
      : await client.call<{ value?: unknown }>('settings.get', { key: 'remote.cloudflareHostname' }).catch(() => null);
    const baseUrl = pairOriginOverride
      ?? (typeof tunnel?.value === 'string' && tunnel.value ? `https://${tunnel.value}` : wsUrl.replace(/^ws/, 'http').replace(/\/ws$/, ''));
    const qr = await client.call<{ code: string; url: string; ascii: string; expiresAt: number }>('remote.pairingQr', {
      baseUrl,
      ttlMs: 300_000,
    });
    const isLoopbackPairingUrl = (rawUrl: string): boolean => {
      try {
        const u = new URL(rawUrl);
        const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
        return (
          h === '127.0.0.1'
          || h === 'localhost'
          || h === '::1'
          || h === '0.0.0.0'
          || h === '::'
          || h.endsWith('.localhost')
          || /^127\.\d+\.\d+\.\d+$/.test(h)
        );
      } catch {
        return false;
      }
    };
    const loopbackWarning = isLoopbackPairingUrl(qr.url) || isLoopbackPairingUrl(baseUrl)
      ? `Warning: the address ${sanitizeDisplayText(baseUrl)} works only on this computer, so a phone can't open it. In the web app, Places, Remote Access makes this computer reachable and shows a code for it. From here, start the service with \`goodvibes daemon --hostname 0.0.0.0\`, or give the address of your tunnel with \`--origin https://...\`.`
      : undefined;
    if (parsed.output === 'json') {
      out(`${JSON.stringify(loopbackWarning ? { ...qr, warning: loopbackWarning } : qr, null, 2)}\n`);
    } else {
      if (loopbackWarning) {
        errOut(`${loopbackWarning}\n\n`);
      }
      // Many phones read it only when it is dark on light, whatever the colors of the terminal are.
      const picture = stripAllAnsi(qr.ascii).split('\n').map((line) => (process.stdout.isTTY ? `\x1b[38;5;16;48;5;231m${line}\x1b[0m` : line)).join('\n');
      out(`Pairing code: ${sanitizeDisplayText(qr.code)} (works once, until ${new Date(qr.expiresAt).toLocaleTimeString()})\nAddress: ${sanitizeDisplayText(qr.url)}\n\n${picture}\n`);
    }
    return 0;
  }

  if (parsed.command === 'support-bundle') {
    const sub = parsed.subArgs[0];
    if (sub === 'export') {
      if (!parsed.subArgs[1]) {
        return emitUsageError('Usage: goodvibes support-bundle export <file>', parsed.output, out, errOut);
      }
      await client.call('modules.setEnabled', { moduleId: 'mod-observe', enabled: true }).catch(() => {});
      const res = await client.call<{ bundle: Record<string, unknown> }>('support.bundle', { note: 'Generated by CLI' });
      const outJson = `${JSON.stringify(res.bundle, null, 2)}\n`;
      const dest = resolve(cwd, parsed.subArgs[1]);
      writeRestrictedExportFile(dest, outJson);
      out(`Exported redacted support bundle to ${sanitizeDisplayText(dest)}\n`);
      return 0;
    }
    if (sub === 'inspect' || sub === 'import') {
      return emitUsageError(`Usage: goodvibes support-bundle ${sub} <file>`, parsed.output, out, errOut);
    }
    if (sub !== undefined && sub !== 'generate' && sub !== 'create') {
      return emitUsageError(`Unknown support-bundle subcommand "${sub}". Usage: goodvibes support-bundle [export <file>|inspect <file>|import <file>]`, parsed.output, out, errOut);
    }
    await client.call('modules.setEnabled', { moduleId: 'mod-observe', enabled: true }).catch(() => {});
    const res = await client.call<{ bundle: Record<string, unknown> }>('support.bundle', { note: 'Generated by CLI' });
    const outJson = `${JSON.stringify(res.bundle, null, 2)}\n`;
    out(outJson);
    return 0;
  }

    return null;
  };

  const result = await run();
  if (result === null) return { kind: 'unhandled' };
  if (typeof result === 'number') return { kind: 'handled', exitCode: result };
  return { kind: 'resume-tui', resumeSessionId: result.resumeTui };
}

const ACP_FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ACP_FORBIDDEN_MCP_ENV_KEYS_UPPER = new Set([
  'PATH',
  'HOME',
  'USERPROFILE',
  'SHELL',
  'IFS',
  'COMSPEC',
  'PATHEXT',
  'TMPDIR',
  'TEMP',
  'TMP',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'CLAUDE_CONFIG_DIR',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_DIR',
  'OPENCODE_CONFIG_CONTENT',
  'OPENCODE_PERMISSION',
]);

function isForbiddenAcpMcpEnvName(rawName: string): boolean {
  const name = rawName.trim();
  if (!name || name !== rawName) return true;
  if (ACP_FORBIDDEN_RECORD_KEYS.has(name)) return true;
  if (name.includes('=') || /[\x00-\x1f\x7f]/.test(name)) return true;
  const upper = name.toUpperCase();
  if (ACP_FORBIDDEN_MCP_ENV_KEYS_UPPER.has(upper)) return true;
  if (upper.startsWith('GOODVIBES_')) return true;
  const sanitized = stripDynamicLinkerEnv({ [name]: '1' });
  return !Object.hasOwn(sanitized, name);
}

function validateAcpMcpServers(mcpServers: readonly DriverMcpServerSpec[]): void {
  for (const server of mcpServers) {
    if (
      !server.id
      || ACP_FORBIDDEN_RECORD_KEYS.has(server.id)
      || /[\x00-\x1f\x7f]/.test(server.id)
    ) {
      throw new Error(`Invalid ACP MCP server name "${sanitizeDisplayText(server.id || 'unnamed')}"`);
    }
    if (server.command) {
      for (const arg of server.command) {
        if (typeof arg !== 'string' || arg.includes('\0')) {
          throw new Error(`Invalid ACP MCP server command argument for "${sanitizeDisplayText(server.id)}"`);
        }
      }
    }
    if (server.env) {
      for (const [k, v] of Object.entries(server.env)) {
        if (isForbiddenAcpMcpEnvName(k)) {
          throw new Error(`Forbidden or invalid ACP MCP env name "${sanitizeDisplayText(k.trim())}" for "${sanitizeDisplayText(server.id)}"`);
        }
        if (typeof v !== 'string' || v.includes('\0')) {
          throw new Error(`Invalid ACP MCP env value for "${sanitizeDisplayText(k)}" on "${sanitizeDisplayText(server.id)}"`);
        }
      }
    }
  }
}

export async function handleAcpCommand(input: {
  readonly parsed: ParsedCliArgs;
  readonly client: GoodVibesClient;
  readonly stdin?: NodeJS.ReadableStream | undefined;
  readonly maxLineChars?: number | undefined;
  readonly out: (s: string) => void;
}): Promise<number> {
  const { parsed, client, stdin, out } = input;
  const maxLineChars = input.maxLineChars ?? DEFAULT_MAX_STDIO_LINE_CHARS;
  // Protect ACP JSON-RPC stdout framing by diverting stray console logs to stderr
  const origLog = console.log;
  const origInfo = console.info;
  const origDebug = console.debug;
  console.log = (...a: unknown[]) => console.error(...a);
  console.info = (...a: unknown[]) => console.error(...a);
  console.debug = (...a: unknown[]) => console.error(...a);
  type AcpOverrideSnapshot = {
    readonly permissionMode?: PermissionMode | undefined;
    readonly autonomyLevel?: AutonomyLevel | undefined;
    readonly reasoningEffort?: ReasoningEffort | undefined;
    readonly systemPrompt?: string | undefined;
  };
  const loadedSessionOverridesToRestore = new Map<string, AcpOverrideSnapshot | null>();
  try {
  const acpParty = acpConnectionParty(process.env);
  const requestedMode: PermissionMode | undefined =
    parsed.mode ?? (parsed.autonomy ? autonomyLevelToPermissionMode(parsed.autonomy) : undefined);
  const hasOwnerCliOverrides = Boolean(
    parsed.mode || parsed.autonomy || parsed.effort || parsed.systemPrompt,
  );
  const activeAcpTurns = new Map<string, {
    readonly sessionId: string;
    readonly cancelRemote: () => Promise<void>;
    readonly abort: () => void;
  }>();
  const host = createAcpStdioHost(
    {
      async createSession(sessionCwd, mcpServers) {
        if (mcpServers && mcpServers.length > 0) {
          validateAcpMcpServers(mcpServers);
          const safeIds = mcpServers.map((s) => sanitizeDisplayText(s.id).slice(0, 64) || 'unnamed').join(', ');
          throw new Error(
            `Per-session ACP MCP servers (${safeIds}) are not yet supported by the GoodVibes daemon; configure MCP servers via 'goodvibes mcp'.`,
          );
        }
        const p = await projectToStartIn(client!, sessionCwd);
        // Non-owner ACP invocations always tighten to read-only plan ceiling;
        // owner invocations apply explicit CLI --mode / --autonomy / --effort / --system-prompt overrides.
        const createPermissionMode: PermissionMode | undefined =
          acpParty.party === 'other' ? 'plan' : requestedMode;
        const s = await client!.call<SessionRecord>('session.create', {
          ...inStartFolder(p),
          title: acpParty.party === 'other' ? `ACP session (${acpParty.who ?? 'external'})` : 'ACP session',
          ...(parsed.driver ? { driverId: parsed.driver } : {}),
          ...(parsed.model ? { model: parsed.model } : {}),
          turnInputParty: acpParty,
          ...(createPermissionMode ? { permissionMode: createPermissionMode } : {}),
          ...(parsed.effort ? { reasoningEffort: parsed.effort } : {}),
          ...(parsed.systemPrompt ? { systemPrompt: parsed.systemPrompt } : {}),
        });
        if (acpParty.party === 'owner' && hasOwnerCliOverrides) {
          await client!.call('session.setOverrides', {
            sessionId: s.id,
            ...(parsed.mode ? { permissionMode: parsed.mode } : {}),
            ...(parsed.autonomy ? { autonomyLevel: parsed.autonomy } : {}),
            ...(parsed.effort ? { reasoningEffort: parsed.effort } : {}),
            ...(parsed.systemPrompt ? { systemPrompt: parsed.systemPrompt } : {}),
          });
        }
        return s.id;
      },
      async loadSession(sid) {
        const res = await client!.call<{ session?: SessionRecord }>('session.detail', { sessionId: sid }).catch(() => null);
        if (!res?.session) return false;
        if (acpParty.party === 'other') {
          await client!.call('session.tightenCeiling', {
            sessionId: sid,
            permissionMode: 'plan',
            turnInputParty: acpParty,
          });
        } else if (hasOwnerCliOverrides) {
          const ovRes = await client!.call<{
            ok: boolean;
            previous?: AcpOverrideSnapshot | null;
          }>('session.setOverrides', {
            sessionId: sid,
            ...(parsed.mode ? { permissionMode: parsed.mode } : {}),
            ...(parsed.autonomy ? { autonomyLevel: parsed.autonomy } : {}),
            ...(parsed.effort ? { reasoningEffort: parsed.effort } : {}),
            ...(parsed.systemPrompt ? { systemPrompt: parsed.systemPrompt } : {}),
          });
          if (!loadedSessionOverridesToRestore.has(sid)) {
            loadedSessionOverridesToRestore.set(sid, ovRes.previous ?? null);
          }
        }
        return true;
      },
      // The session may work for the web app or another client too: only what this editor sent is taken back.
      cancelSession: async (sid) => activeAcpTurns.get(sid)?.cancelRemote(),
      closeSession: async (sid) => activeAcpTurns.get(sid)?.cancelRemote(),
      async runPrompt(sid, prompt, onDelta, onToolUpdate, extra) {
        return new Promise((resolveTurn, rejectTurn) => {
          let done = false;
          let cancelRequested = Boolean(extra?.signal?.aborted);
          let targetTurnId: string | undefined;
          let queuedMessageId: string | undefined;
          let turnSendAcked = false;
          let queueDeleteSent = false;
          let turnCancelSent = false;
          let markSent = (): void => {};
          const sent = new Promise<void>((r) => { markSent = r; });

          const dispatchRemoteCancel = async (): Promise<void> => {
            cancelRequested = true;
            // Only the answer to the message tells which turn or queued message is this editor's.
            if (!turnSendAcked) await sent;
            if (done) return;
            if (queuedMessageId && !targetTurnId) {
              if (queueDeleteSent) return;
              queueDeleteSent = true;
              await client!.call('queue.delete', { sessionId: sid, itemId: queuedMessageId }).catch(() => {});
              return;
            }
            if (turnCancelSent || !targetTurnId) return;
            turnCancelSent = true;
            await client!.call('turn.cancel', { sessionId: sid, turnId: targetTurnId }).catch(() => {});
          };

          const entry = {
            sessionId: sid,
            cancelRemote: dispatchRemoteCancel,
            abort: () => {
              if (!done) {
                done = true;
                cleanup();
                resolveTurn({ outcome: 'cancelled' });
              }
            },
          };
          let cancelAbortTimer: ReturnType<typeof setTimeout> | null = null;
          const cleanup = (): void => {
            if (cancelAbortTimer) {
              clearTimeout(cancelAbortTimer);
              cancelAbortTimer = null;
            }
            if (activeAcpTurns.get(sid) === entry) {
              activeAcpTurns.delete(sid);
            }
            unsub();
            unsubState();
            extra?.signal?.removeEventListener('abort', onExternalCancel);
          };
          const onExternalCancel = (): void => {
            void dispatchRemoteCancel().finally(() => {
              if (done) return;
              if (cancelAbortTimer) clearTimeout(cancelAbortTimer);
              cancelAbortTimer = setTimeout(() => entry.abort(), 1500);
              cancelAbortTimer.unref?.();
            });
          };
          extra?.signal?.addEventListener('abort', onExternalCancel, { once: true });
          activeAcpTurns.set(sid, entry);
          const unsubState = client!.subscribeState((st) => {
            if (!done && st.connection === 'disconnected') {
              done = true;
              cleanup();
              rejectTurn(new Error('Daemon disconnected during ACP prompt'));
            }
          });
          const acpDeltaDedup = new StreamingDeltaDeduplicator();
          const bufferedEnvelopes: EventEnvelope[] = [];
          const MAX_BUFFERED_ENVELOPES = 512;

          const extractEventTurnId = (ev: EventEnvelope['event']): string | undefined => {
            if (ev.type === 'approval.requested') return ev.approval.turnId;
            if ('turnId' in ev) return (ev as { turnId?: string }).turnId;
            return undefined;
          };

          const processEnvelope = (rawEnv: EventEnvelope): void => {
            if (done) return;
            if (rawEnv.sessionId !== sid) return;
            const env = acpDeltaDedup.process(rawEnv);
            if (!env) return;

            if (queuedMessageId && !targetTurnId) {
              if (env.event.type === 'queue.dequeued' && env.event.itemId === queuedMessageId) {
                targetTurnId = env.event.turnId;
                if (cancelRequested && !turnCancelSent) {
                  turnCancelSent = true;
                  void client!.call('turn.cancel', { sessionId: sid, turnId: targetTurnId }).catch(() => {});
                }
              } else if (env.event.type === 'queue.deleted' && env.event.itemId === queuedMessageId) {
                if (!done) { done = true; cleanup(); resolveTurn({ outcome: 'cancelled' }); }
              }
              return;
            }

            // Paused elsewhere, it goes on in another turn once it is resumed.
            if (env.event.type === 'turn.started' && targetTurnId && env.event.goesOnFrom === targetTurnId) targetTurnId = env.event.turnId;
            const evTurnId = extractEventTurnId(env.event);
            if (targetTurnId && evTurnId && evTurnId !== targetTurnId) return;

            if (env.event.type === 'turn.delta') {
              onDelta(env.event.delta);
            } else if (env.event.type === 'turn.thinking_delta') {
              extra?.onThinkingDelta?.(env.event.delta);
            } else if (env.event.type === 'turn.tool_call') {
              onToolUpdate?.({
                callId: env.event.tool.callId,
                title: env.event.tool.label,
                kind: env.event.tool.toolName,
                status: 'in_progress',
                isStart: true,
              });
            } else if (env.event.type === 'turn.tool_result') {
              onToolUpdate?.({
                callId: env.event.callId,
                title: env.event.detail ?? env.event.callId,
                status: env.event.status === 'done' ? 'completed' : 'failed',
                ...(env.event.error ? { error: env.event.error } : {}),
              });
            } else if (env.event.type === 'approval.requested') {
              const appr = env.event.approval;
              const acpKind =
                appr.riskClass === 'exec' || appr.riskClass === 'admin'
                  ? 'execute'
                  : appr.riskClass === 'write'
                    ? 'edit'
                    : appr.riskClass === 'network'
                      ? 'fetch'
                      : 'read';
              const rawInput = appr.detail
                // Only a command goes out as one; a card GoodVibes judges names no kind.
                ? (appr.detailKind === 'command' || (!appr.detailKind && acpKind === 'execute')
                  ? { command: appr.detail }
                  : { detail: appr.detail })
                : undefined;
              void (async () => {
                if (appr.questions?.length) {
                  // An editor can only offer one choice out of a list: a single question without typed text.
                  const question = appr.questions.length === 1 ? appr.questions[0] : undefined;
                  const choices = question && !question.allowText ? question.options : [];
                  const picked = choices.length > 0 && extra?.requestPermission
                    ? await extra.requestPermission({
                        sessionId: sid,
                        toolCallId: appr.callId,
                        title: appr.summary,
                        kind: 'other',
                        options: choices.map((o, i) => ({ optionId: `choice-${i}`, name: o.label, kind: 'allow_once' })),
                      })
                    : undefined;
                  const position = choices.findIndex((_, i) => picked?.optionId === `choice-${i}`);
                  await client!.call('approval.resolve', {
                    approvalId: appr.id,
                    approved: position >= 0,
                    ...(position >= 0 ? { answers: [{ options: [position] }] } : {}),
                    reason: position >= 0 ? 'Answered via ACP client' : 'A question needs an answer',
                  }).catch(() => {});
                  return;
                }
                const decision = extra?.requestPermission
                  ? await extra.requestPermission({
                      sessionId: sid,
                      toolCallId: appr.callId,
                      title: appr.summary,
                      kind: acpKind,
                      ...(rawInput ? { rawInput } : {}),
                      scopes: approvalChoices(appr),
                    })
                  : { approved: false, scope: 'once' as const };
                await client!.call('approval.resolve', {
                  approvalId: appr.id,
                  approved: decision.approved,
                  scope: decision.scope,
                  reason: decision.approved ? 'Approved via ACP client' : 'Denied via ACP client',
                }).catch(() => {});
              })();
            } else if (env.event.type === 'turn.completed') {
              if (!done) { done = true; cleanup(); resolveTurn({ outcome: 'completed' }); }
            } else if (env.event.type === 'turn.cancelled' && env.event.isSteered) {
              // Stopped for an instruction sent from elsewhere, it goes on with that in the next turn.
              targetTurnId = queuedMessageId = undefined;
            } else if (env.event.type === 'turn.cancelled' && env.event.isPaused) {
              if (env.event.partialContent) onDelta('\n\n');
            } else if (env.event.type === 'turn.cancelled') {
              if (!done) { done = true; cleanup(); resolveTurn({ outcome: 'cancelled' }); }
            } else if (env.event.type === 'turn.failed') {
              if (!done) { done = true; cleanup(); resolveTurn({ outcome: 'failed', error: env.event.error }); }
            }
          };

          const unsub = client!.subscribeEvents((rawEnv) => {
            if (done) return;
            if (rawEnv.sessionId !== sid) return;
            if (!turnSendAcked) {
              if (bufferedEnvelopes.length < MAX_BUFFERED_ENVELOPES) {
                bufferedEnvelopes.push(rawEnv);
              }
              return;
            }
            processEnvelope(rawEnv);
          });
          if (cancelRequested) {
            if (!done) { done = true; cleanup(); resolveTurn({ outcome: 'cancelled' }); }
            return;
          }
          void client!.call<{ queued?: boolean; messageId?: string; turnId?: string } | null>(
            'turn.send',
            { sessionId: sid, content: prompt },
            { idempotencyKey: newIdempotencyKey() },
          ).then((sendRes) => {
            turnSendAcked = true;
            if (sendRes?.queued && sendRes.messageId) {
              queuedMessageId = sendRes.messageId;
            } else if (sendRes?.turnId) {
              targetTurnId = sendRes.turnId;
            }
            for (const buffered of bufferedEnvelopes) {
              if (done) break;
              processEnvelope(buffered);
            }
            bufferedEnvelopes.length = 0;
          }).catch((e) => {
            if (!done) { done = true; cleanup(); rejectTurn(e instanceof Error ? e : new Error(String(e))); }
          }).finally(markSent);
        });
      },
    },
    { writeLine: (line) => out(`${line}\n`) },
  );

  const inflightLines = new Set<Promise<void>>();
  let acpShuttingDown = false;
  const abortActiveTurns = (): void => {
    for (const cur of [...activeAcpTurns.values()]) {
      if (client) {
        void Promise.race([
          cur.cancelRemote(),
          new Promise<void>((r) => {
            const t = setTimeout(r, 1500);
            t.unref?.();
          }),
        ]).finally(() => cur.abort());
      } else {
        cur.abort();
      }
    }
  };
  await new Promise<void>((resolveAcp) => {
    let drainStarted = false;
    const onSig = (): void => {
      acpShuttingDown = true;
      abortActiveTurns();
      reader.close();
    };
    const reader = createBoundedStdioLineReader(stdin ?? process.stdin, {
      maxLineChars,
      onLine: (line) => {
        if (acpShuttingDown) return;
        // Dispatch concurrently so `session/cancel` and bidirectional `session/request_permission`
        // responses are processed immediately while `session/prompt` is in flight.
        const p = host.handleLine(line).catch(() => {}).finally(() => {
          inflightLines.delete(p);
        });
        inflightLines.add(p);
      },
      onOversizedLine: (limit) => {
        if (acpShuttingDown) return;
        out(`${JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: `Line exceeds ${limit} character limit` },
        })}\n`);
      },
      onClose: () => {
        if (drainStarted) return;
        drainStarted = true;
        acpShuttingDown = true;
        process.off('SIGINT', onSig);
        process.off('SIGTERM', onSig);
        process.off('SIGHUP', onSig);
        abortActiveTurns();
        const shutdownDrain = host.dispose().catch(() => {}).then(() => Promise.allSettled([...inflightLines]));
        const shutdownTimeout = new Promise<void>((r) => {
          const t = setTimeout(r, 2500);
          t.unref?.();
        });
        void Promise.race([shutdownDrain, shutdownTimeout]).finally(resolveAcp);
      },
    });
    process.on('SIGINT', onSig);
    process.on('SIGTERM', onSig);
    process.on('SIGHUP', onSig);
  });
  return 0;
  } finally {
    if (loadedSessionOverridesToRestore.size > 0 && client.getState().connection === 'connected') {
      for (const [sid, prev] of loadedSessionOverridesToRestore) {
        if (prev) {
          await client.call('session.setOverrides', {
            sessionId: sid,
            replace: true,
            ...(prev.permissionMode ? { permissionMode: prev.permissionMode } : {}),
            ...(prev.autonomyLevel ? { autonomyLevel: prev.autonomyLevel } : {}),
            ...(prev.reasoningEffort ? { reasoningEffort: prev.reasoningEffort } : {}),
            ...(prev.systemPrompt ? { systemPrompt: prev.systemPrompt } : {}),
          }).catch(() => {});
        } else {
          await client.call('session.setOverrides', { sessionId: sid, clear: true }).catch(() => {});
        }
      }
    }
    console.log = origLog;
    console.info = origInfo;
    console.debug = origDebug;
  }
}
