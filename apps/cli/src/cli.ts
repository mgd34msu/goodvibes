import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { GoodVibesClient } from '@goodvibes/client-runtime';
import {
  DRIVER_IDS,
  PERMISSION_MODES,
  REASONING_EFFORTS,
  type DriverId,
  type EventEnvelope,
  type FleetNodeRecord,
  type PermissionMode,
  type ReasoningEffort,
  type SessionRecord,
  type ShellSnapshot,
} from '@goodvibes/contracts';
import { resolveGoodVibesNextHome, startDaemon, type DaemonOptions, type RunningDaemon } from '@goodvibes/daemon';
import { createAcpStdioHost } from '@goodvibes/driver-acp';
import { BUILTIN_PROVIDERS } from '@goodvibes/driver-native';
import { importFromV3 } from '@goodvibes/import-v3';
import { EventSink } from '@goodvibes/kernel';
import {
  buildSlashCommandMap,
  createBuiltinSlashCommands,
  defineCommand,
  redactCommandLineForHistory,
  type SlashCommandContext,
  type SlashCommandDef,
} from './commands.ts';
import {
  renderAgentCockpitPane,
  renderApprovalCard,
  renderMarkdownAnsi,
  renderQueuedTray,
  renderStatusBar,
  renderToolCard,
} from './tui/renderer.ts';
import { resolveTuiTheme, TUI_THEME_IDS } from './tui/themes.ts';

export {
  buildSlashCommandMap,
  createBuiltinSlashCommands,
  defineCommand,
  redactCommandLineForHistory,
  renderAgentCockpitPane,
  renderApprovalCard,
  renderMarkdownAnsi,
  renderQueuedTray,
  renderStatusBar,
  renderToolCard,
  resolveTuiTheme,
  TUI_THEME_IDS,
  type SlashCommandContext,
  type SlashCommandDef,
};

export const CLI_VERSION = '4.0.0-alpha.1';

export type CliCommand =
  | 'tui'
  | 'run'
  | 'daemon'
  | 'web'
  | 'acp'
  | 'status'
  | 'doctor'
  | 'providers'
  | 'drivers'
  | 'sessions'
  | 'fleet'
  | 'modules'
  | 'mcp'
  | 'secrets'
  | 'config'
  | 'work'
  | 'pair'
  | 'support-bundle'
  | 'import-v3'
  | 'completion'
  | 'version'
  | 'help';

const SUBCOMMAND_ALIASES: Readonly<Record<string, CliCommand>> = {
  tui: 'tui',
  run: 'run',
  exec: 'run',
  daemon: 'daemon',
  serve: 'daemon',
  web: 'web',
  acp: 'acp',
  status: 'status',
  doctor: 'doctor',
  providers: 'providers',
  models: 'providers',
  drivers: 'drivers',
  sessions: 'sessions',
  ps: 'fleet',
  fleet: 'fleet',
  modules: 'modules',
  mcp: 'mcp',
  secrets: 'secrets',
  config: 'config',
  work: 'work',
  tasks: 'work',
  pair: 'pair',
  remote: 'pair',
  'support-bundle': 'support-bundle',
  'import-v3': 'import-v3',
  completion: 'completion',
  version: 'version',
  help: 'help',
};

/** Parse a duration string (`500ms`, `30s`, `2m`, `1h`, or bare seconds) into positive integer milliseconds (>= 1). */
export function parseDurationMs(raw: string): number {
  const s = raw.trim().toLowerCase();
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(s);
  if (!m) throw new Error(`Invalid duration "${raw}" (expected e.g. 500ms, 30s, 2m, 1h)`);
  const val = Number.parseFloat(m[1]!);
  if (!Number.isFinite(val) || val <= 0) throw new Error(`Duration must be > 0 (got "${raw}")`);
  const unit = m[2] ?? 's';
  const rawMs = unit === 'ms' ? val : unit === 'm' ? val * 60_000 : unit === 'h' ? val * 3_600_000 : val * 1_000;
  const rounded = Math.round(rawMs);
  if (rounded < 1) throw new Error(`Duration must be at least 1ms (got "${raw}")`);
  return rounded;
}

export interface ParsedCliArgs {
  readonly command: CliCommand;
  readonly prompt?: string | undefined;
  readonly subArgs: readonly string[];
  readonly output: 'text' | 'json' | 'stream-json';
  readonly standalone: boolean;
  readonly agentPane: boolean;
  readonly driver?: DriverId | undefined;
  readonly model?: string | undefined;
  readonly effort?: ReasoningEffort | undefined;
  readonly mode?: PermissionMode | undefined;
  readonly answerPermissions?: 'allow' | 'deny' | undefined;
  readonly cwd?: string | undefined;
  readonly promptFile?: string | undefined;
  readonly resumeSessionId?: string | undefined;
  readonly continueLast?: boolean | undefined;
  readonly forkSession?: boolean | undefined;
  readonly maxTurns?: number | undefined;
  readonly theme?: string | undefined;
  readonly port?: number | undefined;
  readonly sourceDir?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly parseError?: string | undefined;
}

export function parseCliArgs(argv: readonly string[], defaultAgentPane = false): ParsedCliArgs {
  const args = [...argv];
  let command: CliCommand = 'tui';
  let output: ParsedCliArgs['output'] = 'text';
  let standalone = false;
  let agentPane = defaultAgentPane;
  let driver: DriverId | undefined;
  let model: string | undefined;
  let effort: ReasoningEffort | undefined;
  let mode: PermissionMode | undefined;
  let answerPermissions: 'allow' | 'deny' | undefined;
  let cwd: string | undefined;
  let promptFile: string | undefined;
  let resumeSessionId: string | undefined;
  let continueLast = false;
  let forkSession = false;
  let maxTurns: number | undefined;
  let theme: string | undefined;
  let port: number | undefined;
  let sourceDir: string | undefined;
  let timeoutMs: number | undefined;
  const positional: string[] = [];

  const fail = (msg: string): ParsedCliArgs => ({
    command,
    subArgs: [],
    output,
    standalone,
    agentPane,
    parseError: msg,
  });

  let stopFlags = false;
  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i]!;
    if (stopFlags) {
      positional.push(raw);
      continue;
    }
    if (raw === '--') {
      stopFlags = true;
      continue;
    }
    if (raw === '--help' || raw === '-h') {
      return { command: 'help', subArgs: [], output, standalone, agentPane };
    }
    if (raw === '--version' || raw === '-V') {
      return { command: 'version', subArgs: [], output, standalone, agentPane };
    }
    if (!raw.startsWith('-')) {
      positional.push(raw);
      continue;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx >= 0 ? raw.slice(eqIdx + 1) : undefined;
    const assertNoValue = (): void => {
      if (inlineVal !== undefined) throw new Error(`Flag "${flag}" does not accept a value`);
    };
    const takeVal = (): string => {
      if (inlineVal !== undefined) {
        if (inlineVal.length === 0) throw new Error(`Flag "${flag}" requires a non-empty value`);
        return inlineVal;
      }
      const next = args[++i];
      if (next === undefined || next.length === 0) throw new Error(`Flag "${flag}" requires a value`);
      return next;
    };

    try {
      switch (flag) {
        case '--standalone': assertNoValue(); standalone = true; break;
        case '--agent': assertNoValue(); agentPane = true; break;
        case '--continue': assertNoValue(); continueLast = true; break;
        case '--fork': assertNoValue(); forkSession = true; break;
        case '--just-vibes': assertNoValue(); mode = 'just-vibes'; break;
        case '--yolo': assertNoValue(); mode = 'yolo'; break;
        case '--output':
        case '-o': {
          const v = takeVal();
          if (v !== 'text' && v !== 'json' && v !== 'stream-json') {
            return fail(`Invalid --output "${v}" (expected text, json, or stream-json)`);
          }
          output = v;
          break;
        }
        case '--driver': {
          const v = takeVal() as DriverId;
          if (!DRIVER_IDS.includes(v)) return fail(`Invalid --driver "${v}" (expected ${DRIVER_IDS.join(', ')})`);
          driver = v;
          break;
        }
        case '--model':
        case '-m':
          model = takeVal();
          break;
        case '--effort': {
          const v = takeVal() as ReasoningEffort;
          if (!REASONING_EFFORTS.includes(v)) return fail(`Invalid --effort "${v}" (expected ${REASONING_EFFORTS.join(', ')})`);
          effort = v;
          break;
        }
        case '--mode': {
          const v = takeVal() as PermissionMode;
          if (!PERMISSION_MODES.includes(v)) return fail(`Invalid --mode "${v}" (expected ${PERMISSION_MODES.join(', ')})`);
          mode = v;
          break;
        }
        case '--answer-permissions': {
          const v = takeVal();
          if (v !== 'allow' && v !== 'deny') return fail(`Invalid --answer-permissions "${v}" (expected allow or deny)`);
          answerPermissions = v;
          break;
        }
        case '--cwd':
        case '-C':
          cwd = takeVal();
          break;
        case '--prompt-file':
          promptFile = takeVal();
          break;
        case '--resume':
        case '--session':
          resumeSessionId = takeVal();
          break;
        case '--max-turns': {
          const rawTurns = takeVal();
          if (!/^\d+$/.test(rawTurns)) return fail(`Invalid --max-turns "${rawTurns}" (expected integer 1..500)`);
          const n = Number.parseInt(rawTurns, 10);
          if (n < 1 || n > 500) return fail('Invalid --max-turns (expected integer 1..500)');
          maxTurns = n;
          break;
        }
        case '--theme': {
          const t = takeVal().toLowerCase();
          if (!TUI_THEME_IDS.includes(t)) return fail(`Invalid --theme "${t}" (expected ${TUI_THEME_IDS.join(', ')})`);
          theme = t;
          break;
        }
        case '--port':
        case '-p': {
          const rawPort = takeVal();
          if (!/^\d+$/.test(rawPort)) return fail(`Invalid --port "${rawPort}" (expected integer 0..65535)`);
          const p = Number.parseInt(rawPort, 10);
          if (p < 0 || p > 65535) return fail('Invalid --port (expected 0..65535)');
          port = p;
          break;
        }
        case '--source':
          sourceDir = takeVal();
          break;
        case '--timeout':
          timeoutMs = parseDurationMs(takeVal());
          break;
        default:
          return fail(`Unknown option: "${flag}" (run \`goodvibes --help\` for supported flags)`);
      }
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  }

  const firstPos = positional[0];
  if (firstPos && Object.hasOwn(SUBCOMMAND_ALIASES, firstPos)) {
    command = SUBCOMMAND_ALIASES[firstPos]!;
    positional.shift();
  }

  return {
    command,
    prompt: positional.length > 0 ? positional.join(' ') : undefined,
    subArgs: positional,
    output,
    standalone,
    agentPane,
    driver,
    model,
    effort,
    mode,
    answerPermissions,
    cwd,
    promptFile,
    resumeSessionId,
    continueLast,
    forkSession,
    maxTurns,
    theme,
    port,
    sourceDir,
    timeoutMs,
  };
}

// ---------------------------------------------------------------------------
// Daemon Discovery & Connection
// ---------------------------------------------------------------------------

interface DiscoveryFile {
  readonly pid?: number | undefined;
  readonly url?: string | undefined;
  readonly wsUrl: string;
  readonly token: string;
}

async function readLiveDiscovery(dataDir: string): Promise<DiscoveryFile | null> {
  const path = join(dataDir, 'daemon.json');
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<DiscoveryFile>;
    if (!parsed.wsUrl || !parsed.token) return null;
    const healthUrl = parsed.url
      ? `${parsed.url.replace(/\/$/, '')}/health`
      : parsed.wsUrl.replace(/^ws/, 'http').replace(/\/ws$/, '/health');
    const resp = await fetch(healthUrl, { signal: AbortSignal.timeout(1_500) });
    if (resp.ok) return { pid: parsed.pid, url: parsed.url, wsUrl: parsed.wsUrl, token: parsed.token };
  } catch {
    // Stale discovery file from dead daemon
  }
  return null;
}

function generateShellCompletion(shell: string): string {
  const cmds = Object.keys(SUBCOMMAND_ALIASES).join(' ');
  if (shell === 'zsh') {
    return `#compdef goodvibes\n_goodvibes() { _arguments "1:command:(${cmds})"; }\ncompdef _goodvibes goodvibes\n`;
  }
  if (shell === 'fish') {
    return Object.keys(SUBCOMMAND_ALIASES).map((c) => `complete -c goodvibes -n "__fish_use_subcommand" -a "${c}"`).join('\n') + '\n';
  }
  return `_goodvibes_completions() { COMPREPLY=($(compgen -W "${cmds}" -- "\${COMP_WORDS[1]}")); }\ncomplete -F _goodvibes_completions goodvibes\n`;
}

export interface CliRunOptions {
  readonly argv: readonly string[];
  readonly cwd?: string | undefined;
  readonly openAgentPaneByDefault?: boolean | undefined;
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly stdinText?: string | undefined;
  readonly standaloneDaemonOptions?: DaemonOptions | undefined;
}

/**
 * Unified GoodVibes v4 CLI entry point (`goodvibes` + `goodvibes-agent` alias).
 */
export async function runCli(options: CliRunOptions): Promise<number> {
  const out = options.stdout ?? ((s: string) => { process.stdout.write(s); });
  const errOut = options.stderr ?? ((s: string) => { process.stderr.write(s); });
  const parsed = parseCliArgs(options.argv, options.openAgentPaneByDefault ?? false);

  if (parsed.parseError) {
    errOut(`Error: ${parsed.parseError}\n`);
    return 2;
  }

  const cwd = resolve(parsed.cwd ?? options.cwd ?? process.cwd());

  if (parsed.command === 'version') {
    out(`goodvibes ${CLI_VERSION}\n`);
    return 0;
  }

  if (parsed.command === 'completion') {
    const shell = parsed.subArgs[0] ?? 'bash';
    out(generateShellCompletion(shell));
    return 0;
  }

  if (parsed.command === 'help') {
    out(
      [
        `GoodVibes v4 (${CLI_VERSION}) — Unified Terminal Coding & Autonomy CLI`,
        '',
        'Usage:',
        '  goodvibes [tui] [--agent] [--standalone] [--driver <id>] [--model <id>] [--theme <name>]',
        '  goodvibes run|exec "<prompt>" [--output text|json|stream-json] [--timeout 30s] [--max-turns 20]',
        '                     [--mode <mode>|--just-vibes|--yolo] [--answer-permissions allow|deny]',
        '                     [--prompt-file <path|->] [--continue|--resume <id>|--fork] [--standalone]',
        '  goodvibes daemon|serve [--port 4878]       Start local GoodVibes v4 daemon',
        '  goodvibes web [--port 4878]                Start daemon serving WebUI',
        '  goodvibes acp                              Run GoodVibes as an ACP stdio host for IDEs',
        '  goodvibes status | doctor | providers | drivers | sessions | fleet | modules | mcp | secrets | config | work | pair | support-bundle',
        '  goodvibes import-v3 [--source ~/.goodvibes] One-way read-only migration from v3',
        '  goodvibes completion [bash|zsh|fish]       Print shell completions',
        '',
        'Exit codes: 0 success, 1 error, 2 invalid usage, 3 unsettled, 124 timeout, 130 cancelled.',
        '',
      ].join('\n'),
    );
    return 0;
  }

  // Validate and read headless prompt BEFORE starting daemon or creating any session
  let resolvedRunPrompt = '';
  if (parsed.command === 'run') {
    try {
      if (parsed.promptFile) {
        resolvedRunPrompt = parsed.promptFile === '-'
          ? (options.stdinText ?? await new Response(Bun.stdin.stream()).text())
          : readFileSync(resolve(cwd, parsed.promptFile), 'utf8');
      } else {
        resolvedRunPrompt = parsed.prompt ?? '';
      }
    } catch (err) {
      errOut(`Error reading --prompt-file: ${err instanceof Error ? err.message : String(err)}\n`);
      return 2;
    }
    if (!resolvedRunPrompt.trim()) {
      errOut('Error: `goodvibes run` requires a prompt or `--prompt-file <path|->`.\n');
      return 2;
    }
  }

  const dataDir = options.standaloneDaemonOptions?.dataDir ?? resolveGoodVibesNextHome();

  if (parsed.command === 'import-v3') {
    const sink = new EventSink(join(dataDir, 'goodvibes.db'));
    try {
      const report = importFromV3({ sourceDir: parsed.sourceDir, sink });
      out(`${JSON.stringify(report, null, 2)}\n`);
      return 0;
    } finally {
      sink.close();
    }
  }

  if (parsed.command === 'providers' && parsed.standalone && !options.standaloneDaemonOptions) {
    for (const p of BUILTIN_PROVIDERS) {
      out(`${p.id.padEnd(20)} ${p.displayName.padEnd(26)} ${p.defaultModels[0] ?? ''}\n`);
    }
    return 0;
  }

  if (parsed.command === 'doctor') {
    const discovery = await readLiveDiscovery(dataDir);
    const report = {
      version: CLI_VERSION,
      runtime: `bun ${Bun.version}`,
      platform: process.platform,
      stateDir: dataDir,
      daemonRunning: Boolean(discovery),
      daemonUrl: discovery?.url ?? null,
      providersCount: BUILTIN_PROVIDERS.length,
      driversInstalled: {
        native: true,
        'claude-code': Boolean(Bun.which('claude')),
        codex: Boolean(Bun.which('codex')),
        opencode: Boolean(Bun.which('opencode')),
        muse: Boolean(Bun.which('muse')),
        acp: Boolean(Bun.which('acp')),
        antigravity: 'paused (unit-tested locally only pending Google ToS/AUP clarification)',
      },
      sandbox: {
        bwrap: Boolean(Bun.which('bwrap')),
        seatbelt: process.platform === 'darwin' && Boolean(Bun.which('sandbox-exec')),
      },
    };
    out(parsed.output === 'json' ? `${JSON.stringify(report, null, 2)}\n` : [
      `GoodVibes Doctor (${report.version})`,
      `  Runtime:   ${report.runtime} (${report.platform})`,
      `  State dir: ${report.stateDir}`,
      `  Daemon:    ${report.daemonRunning ? `running at ${report.daemonUrl}` : 'not running'}`,
      `  Providers: ${report.providersCount} built-in native providers`,
      `  Sandbox:   bwrap=${report.sandbox.bwrap}, seatbelt=${report.sandbox.seatbelt}`,
      '',
    ].join('\n'));
    return 0;
  }

  if (parsed.command === 'daemon' || parsed.command === 'web') {
    const webDistDir = parsed.command === 'web'
      ? resolve(import.meta.dir, '../../web/dist')
      : options.standaloneDaemonOptions?.webDistDir;
    const running = await startDaemon({
      port: parsed.port ?? 4878,
      dataDir,
      ...(webDistDir ? { webDistDir } : {}),
      ...options.standaloneDaemonOptions,
    });
    out(`GoodVibes v4 daemon listening on ${running.url}\n`);
    if (parsed.command === 'web') {
      out(`WebUI available at ${running.url}/?token=${running.token}\n`);
    }
    await new Promise<void>((resolveStop) => {
      const stop = (): void => {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        void running.stop().finally(resolveStop);
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    });
    return 0;
  }

  let embeddedDaemon: RunningDaemon | null = null;
  let ephemeralStandaloneDir: string | null = null;
  let client: GoodVibesClient | null = null;
  let priorModeToRestore: PermissionMode | null = null;
  let priorEffortToRestore: unknown = undefined;
  let restoreEffort = false;

  try {
    let wsUrl: string;
    let token: string;

    if (parsed.standalone) {
      if (!options.standaloneDaemonOptions?.dataDir) {
        ephemeralStandaloneDir = mkdtempSync(join(tmpdir(), 'gv-standalone-'));
      }
      embeddedDaemon = await startDaemon({
        port: 0,
        writeDiscoveryFile: false,
        ...(ephemeralStandaloneDir ? { dataDir: ephemeralStandaloneDir } : {}),
        ...options.standaloneDaemonOptions,
      });
      wsUrl = embeddedDaemon.wsUrl;
      token = embeddedDaemon.token;
    } else {
      const existing = await readLiveDiscovery(dataDir);
      if (existing) {
        wsUrl = existing.wsUrl;
        token = existing.token;
      } else {
        // Ephemeral fallback daemon must NOT publish daemon.json so concurrent CLI invocations don't attach to it
        embeddedDaemon = await startDaemon({
          port: 0,
          dataDir,
          writeDiscoveryFile: false,
          ...options.standaloneDaemonOptions,
        });
        wsUrl = embeddedDaemon.wsUrl;
        token = embeddedDaemon.token;
      }
    }

    const activeClient = new GoodVibesClient({ wsUrl, token, reconnect: false });
    client = activeClient;
    await activeClient.connect();
    // Explicitly fetch authoritative shell.snapshot so status/sessions/--resume/--continue never race WS subscribe
    const snapshot = await activeClient.call<ShellSnapshot>('shell.snapshot', {});

    if (parsed.command === 'status') {
      const summary = {
        connected: true,
        cursor: snapshot.cursor,
        permissionMode: snapshot.permissionMode,
        defaultDriver: snapshot.defaultDriver,
        sessions: snapshot.sessions.length,
        activeFleet: snapshot.fleet.filter((n) => !n.isBackgroundService && n.status === 'running').length,
        pendingApprovals: snapshot.approvals.length,
      };
      out(parsed.output === 'json'
        ? `${JSON.stringify(summary, null, 2)}\n`
        : `Daemon: connected (cursor ${summary.cursor}) | Mode: ${summary.permissionMode} | Driver: ${summary.defaultDriver} | Sessions: ${summary.sessions} | Active Fleet: ${summary.activeFleet}\n`);
      return 0;
    }

    if (parsed.command === 'providers') {
      const res = await client.call<{ providers: Array<{ id: string; displayName: string; configured: boolean; defaultModels: readonly string[] }> }>('providers.list', {});
      if (parsed.output === 'json') { out(`${JSON.stringify(res, null, 2)}\n`); return 0; }
      for (const p of res.providers) {
        out(`[${p.configured ? 'on ' : 'off'}] ${p.id.padEnd(20)} ${p.displayName.padEnd(26)} ${p.defaultModels[0] ?? ''}\n`);
      }
      return 0;
    }

    if (parsed.command === 'drivers') {
      const res = await client.call<{ drivers: Array<{ id: string; displayName: string; installed: boolean; e2eTestingPaused?: boolean }> }>('drivers.status', {});
      if (parsed.output === 'json') { out(`${JSON.stringify(res, null, 2)}\n`); return 0; }
      for (const d of res.drivers) {
        out(`${d.installed ? '✓' : '·'} ${d.id.padEnd(13)} ${d.displayName}${d.e2eTestingPaused ? ' [E2E testing paused]' : ''}\n`);
      }
      return 0;
    }

    if (parsed.command === 'sessions') {
      const sessions = snapshot.sessions;
      if (parsed.output === 'json') { out(`${JSON.stringify({ sessions }, null, 2)}\n`); return 0; }
      for (const s of sessions) out(`${s.id}  [${s.driverId}]  ${s.status.padEnd(8)}  ${s.title}\n`);
      return 0;
    }

    if (parsed.command === 'fleet') {
      const res = await client.call<{ nodes: FleetNodeRecord[] }>('fleet.list', {});
      if (parsed.output === 'json') { out(`${JSON.stringify(res, null, 2)}\n`); return 0; }
      out(renderAgentCockpitPane(true, res.nodes));
      return 0;
    }

    if (parsed.command === 'modules') {
      if ((parsed.subArgs[0] === 'enable' || parsed.subArgs[0] === 'disable') && parsed.subArgs[1]) {
        const res = await client.call('modules.setEnabled', {
          moduleId: parsed.subArgs[1],
          enabled: parsed.subArgs[0] === 'enable',
        });
        out(parsed.output === 'json' ? `${JSON.stringify(res)}\n` : `Module "${parsed.subArgs[1]}" ${parsed.subArgs[0]}d.\n`);
        return 0;
      }
      const res = await client.call<{ modules: Array<{ id: string; name: string; enabled: boolean }> }>('modules.list', {});
      if (parsed.output === 'json') { out(`${JSON.stringify(res, null, 2)}\n`); return 0; }
      for (const m of res.modules) out(`[${m.enabled ? 'on ' : 'off'}] ${m.id.padEnd(22)} ${m.name}\n`);
      return 0;
    }

    if (parsed.command === 'mcp') {
      const res = await client.call<{ servers: Array<{ id: string; transport: string; toolCount: number }> }>('mcp.servers.list', {});
      out(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }

    if (parsed.command === 'secrets') {
      if (parsed.subArgs[0] === 'set' && parsed.subArgs[1] && parsed.subArgs[2]) {
        await client.call('secrets.set', { key: parsed.subArgs[1], value: parsed.subArgs[2] });
        out(`Stored encrypted secret "${parsed.subArgs[1]}".\n`);
        return 0;
      }
      if (parsed.subArgs[0] === 'delete' && parsed.subArgs[1]) {
        await client.call('secrets.delete', { key: parsed.subArgs[1] });
        out(`Deleted secret "${parsed.subArgs[1]}".\n`);
        return 0;
      }
      const res = await client.call<{ secrets: Array<{ key: string; scope: string }> }>('secrets.list', {});
      out(parsed.output === 'json'
        ? `${JSON.stringify(res, null, 2)}\n`
        : res.secrets.map((s) => `${s.key} (${s.scope})`).join('\n') + '\n');
      return 0;
    }

    if (parsed.command === 'config') {
      if (parsed.subArgs[0] === 'set' && parsed.subArgs[1] && parsed.subArgs[2] !== undefined) {
        let val: unknown = parsed.subArgs[2];
        try { val = JSON.parse(parsed.subArgs[2]); } catch { /* plain string */ }
        await client.call('settings.set', { key: parsed.subArgs[1], value: val });
        out(`Updated setting "${parsed.subArgs[1]}".\n`);
        return 0;
      }
      if (parsed.subArgs[0] === 'get' && parsed.subArgs[1]) {
        const res = await client.call('settings.get', { key: parsed.subArgs[1] });
        out(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      errOut('Usage: goodvibes config <get|set> <key> [value]\n');
      return 2;
    }

    if (parsed.command === 'work') {
      await client.call('modules.setEnabled', { moduleId: 'mod-contracts', enabled: true }).catch(() => {});
      const res = await client.call('contracts.list', {});
      out(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }

    if (parsed.command === 'pair') {
      await client.call('modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true }).catch(() => {});
      const res = await client.call<{ code: string; expiresAt: number }>('remote.createPairingCode', { ttlMs: 300_000 });
      out(parsed.output === 'json' ? `${JSON.stringify(res)}\n` : `Single-use pairing code: ${res.code} (expires ${new Date(res.expiresAt).toISOString()})\n`);
      return 0;
    }

    if (parsed.command === 'support-bundle') {
      await client.call('modules.setEnabled', { moduleId: 'mod-observe', enabled: true }).catch(() => {});
      const res = await client.call<{ bundle: Record<string, unknown> }>('support.bundle', { note: 'Generated by CLI' });
      out(`${JSON.stringify(res.bundle, null, 2)}\n`);
      return 0;
    }

    // Apply CLI mode/effort overrides transiently BEFORE `acp` / `run` / `tui` — restore original daemon settings in `finally`
    if (parsed.mode && parsed.mode !== snapshot.permissionMode) {
      priorModeToRestore = snapshot.permissionMode;
      await client.call('permissions.setMode', { mode: parsed.mode });
    }
    if (parsed.effort) {
      const prev = await client.call<{ value: unknown }>('settings.get', { key: 'model.reasoningEffort' }).catch(() => ({ value: null }));
      priorEffortToRestore = prev.value;
      restoreEffort = true;
      await client.call('settings.set', { key: 'model.reasoningEffort', value: parsed.effort });
    }

    // Handle `goodvibes acp` BEFORE project.upsert(cwd) so GUI IDEs launching from `/` don't fail
    if (parsed.command === 'acp') {
      let activeAcpTurn: { readonly sessionId: string; readonly abort: () => void } | null = null;
      const host = createAcpStdioHost(
        {
          async createSession(sessionCwd) {
            const p = await client!.call<{ id: string }>('project.upsert', { name: basename(sessionCwd) || 'workspace', path: sessionCwd });
            const s = await client!.call<SessionRecord>('session.create', {
              projectId: p.id,
              title: 'ACP session',
              ...(parsed.driver ? { driverId: parsed.driver } : {}),
              ...(parsed.model ? { model: parsed.model } : {}),
            });
            return s.id;
          },
          async runPrompt(sid, prompt, onDelta) {
            await new Promise<void>((resolveTurn, rejectTurn) => {
              let done = false;
              const cleanup = (): void => {
                if (activeAcpTurn?.sessionId === sid) activeAcpTurn = null;
                unsub();
                unsubState();
              };
              activeAcpTurn = {
                sessionId: sid,
                abort: () => {
                  if (!done) {
                    done = true;
                    cleanup();
                    rejectTurn(new Error('ACP host interrupted by signal'));
                  }
                },
              };
              const unsubState = client!.subscribeState((st) => {
                if (!done && st.connection === 'disconnected') {
                  done = true;
                  cleanup();
                  rejectTurn(new Error('Daemon disconnected during ACP prompt'));
                }
              });
              const unsub = client!.subscribeEvents((env) => {
                if (env.sessionId && env.sessionId !== sid) return;
                if (env.event.type === 'turn.delta') {
                  onDelta(env.event.delta);
                } else if (env.event.type === 'approval.requested') {
                  void client!.call('approval.resolve', {
                    approvalId: env.event.approval.id,
                    approved: false,
                    reason: 'ACP host session requires explicit permission mode',
                  }).catch(() => {});
                } else if (env.event.type === 'turn.completed' || env.event.type === 'turn.cancelled') {
                  if (!done) { done = true; cleanup(); resolveTurn(); }
                } else if (env.event.type === 'turn.failed') {
                  if (!done) { done = true; cleanup(); rejectTurn(new Error(env.event.error)); }
                }
              });
              void client!.call('turn.send', { sessionId: sid, content: prompt }).catch((e) => {
                if (!done) { done = true; cleanup(); rejectTurn(e instanceof Error ? e : new Error(String(e))); }
              });
            });
          },
        },
        { writeLine: (line) => out(`${line}\n`) },
      );

      let acpChain: Promise<void> = Promise.resolve();
      let acpShuttingDown = false;
      await new Promise<void>((resolveAcp) => {
        const rl = createInterface({ input: process.stdin });
        const onSig = (): void => {
          acpShuttingDown = true;
          const cur = activeAcpTurn;
          if (cur && client) {
            void cancelWithGrace(client, cur.sessionId).finally(() => cur.abort());
          }
          rl.close();
        };
        process.on('SIGINT', onSig);
        process.on('SIGTERM', onSig);
        rl.on('line', (line) => {
          acpChain = acpChain.then(() => (acpShuttingDown ? undefined : host.handleLine(line))).catch(() => {});
        });
        rl.on('close', () => {
          process.off('SIGINT', onSig);
          process.off('SIGTERM', onSig);
          void acpChain.finally(resolveAcp);
        });
      });
      return 0;
    }

    const project = await client.call<{ id: string }>('project.upsert', {
      name: basename(cwd) || 'workspace',
      path: cwd,
    });

    // Resolve or create session (supports --resume, --continue, --fork against hydrated snapshot)
    let session: SessionRecord;
    const existingSessions = snapshot.sessions;
    if (parsed.resumeSessionId) {
      const target = existingSessions.find((s) => s.id === parsed.resumeSessionId);
      if (!target) {
        errOut(`Error: Session not found: ${parsed.resumeSessionId}\n`);
        return 2;
      }
      session = parsed.forkSession
        ? await client.call<SessionRecord>('session.fork', { sessionId: target.id })
        : target;
    } else if (parsed.continueLast && existingSessions[0]) {
      session = parsed.forkSession
        ? await client.call<SessionRecord>('session.fork', { sessionId: existingSessions[0].id })
        : existingSessions[0];
    } else {
      session = await client.call<SessionRecord>('session.create', {
        projectId: project.id,
        title: resolvedRunPrompt ? resolvedRunPrompt.slice(0, 48) : (parsed.prompt ? parsed.prompt.slice(0, 48) : 'Terminal session'),
        ...(parsed.driver ? { driverId: parsed.driver } : {}),
        ...(parsed.model ? { model: parsed.model } : {}),
      });
    }

    if (parsed.command === 'run') {
      return await executeHeadlessRun(client, session.id, { ...parsed, prompt: resolvedRunPrompt.trim() }, out, errOut);
    }

    // Interactive ANSI TUI loop
    let activeSessionId = session.id;
    let agentPaneOpen = parsed.agentPane;
    let themeId = parsed.theme ?? 'goodvibes-dark';
    let checkpointCounter = 0;
    const commands = createBuiltinSlashCommands();
    const slashMap = buildSlashCommandMap(commands);

    const printStatus = (): void => {
      const st = activeClient.getState();
      const s = st.sessions.find((x) => x.id === activeSessionId) ?? session;
      out(
        renderStatusBar({
          driverId: s.driverId,
          model: s.model,
          permissionMode: st.permissionMode,
          themeId,
          gitBranch: s.branchName,
          activeFleetCount: st.fleet.filter((n) => !n.isBackgroundService && n.status === 'running').length,
          pendingApprovals: st.approvals.filter((a) => a.sessionId === activeSessionId).length,
          queuedCount: (st.queuedBySession[activeSessionId] ?? []).length,
        }),
      );
    };

    printStatus();
    if (agentPaneOpen) {
      const f = await client.call<{ nodes: FleetNodeRecord[] }>('fleet.list', {});
      out(renderAgentCockpitPane(true, f.nodes, { approvals: snapshot.approvals, theme: resolveTuiTheme(themeId) }));
    }

    const activeTools = new Map<string, { label: string; startedAt: number }>();
    client.subscribeEvents((env) => {
      if (env.sessionId && env.sessionId !== activeSessionId) return;
      const theme = resolveTuiTheme(themeId);
      if (env.event.type === 'turn.delta') {
        out(env.event.delta);
      } else if (env.event.type === 'turn.tool_call') {
        activeTools.set(env.event.tool.callId, { label: env.event.tool.label, startedAt: env.event.tool.startedAt });
        out(`\n${renderToolCard(env.event.tool, theme)}`);
      } else if (env.event.type === 'turn.tool_result') {
        const prev = activeTools.get(env.event.callId);
        activeTools.delete(env.event.callId);
        out(renderToolCard({
          callId: env.event.callId,
          toolName: env.event.callId,
          label: prev?.label ?? env.event.callId,
          status: env.event.status,
          detail: env.event.detail,
          error: env.event.error,
          startedAt: prev?.startedAt ?? env.event.finishedAt,
          finishedAt: env.event.finishedAt,
        }, theme));
      } else if (env.event.type === 'approval.requested') {
        out(renderApprovalCard(env.event.approval, theme));
      } else if (env.event.type === 'queue.enqueued') {
        out(renderQueuedTray(activeClient.getState().queuedBySession[activeSessionId] ?? [], theme));
      } else if (env.event.type === 'turn.completed' || env.event.type === 'turn.cancelled') {
        activeTools.clear();
        out('\n');
      } else if (env.event.type === 'turn.failed') {
        activeTools.clear();
        errOut(`\nError: ${env.event.error}\n`);
      }
    });

    await new Promise<void>((resolveLoop) => {
      let rlClosed = false;
      const completer = (line: string): [string[], string] => {
        if (!line.startsWith('/')) return [[], line];
        const names = commands.map((c) => `/${c.name}`);
        const hits = names.filter((n) => n.startsWith(line));
        return [hits.length ? hits : names, line];
      };
      const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: 'gv> ', completer });
      const safePrompt = (): void => { if (!rlClosed) rl.prompt(); };

      // Redact sensitive slash command args (e.g. `/secret set KEY VALUE`) immediately in readline history
      rl.on('history', (history) => {
        if (history[0]) {
          history[0] = redactCommandLineForHistory(history[0], slashMap);
        }
      });

      const onSigint = (): void => {
        const st = activeClient.getState();
        const cur = st.sessions.find((s) => s.id === activeSessionId);
        if (cur?.status === 'running' || cur?.status === 'waiting_approval' || Boolean(cur?.activeTurnId)) {
          void activeClient.call('turn.cancel', { sessionId: activeSessionId }).catch(() => {});
          out('\n[Interrupted active turn]\n');
          safePrompt();
        } else {
          rl.close();
        }
      };
      const onSigterm = (): void => { rl.close(); };

      // Attach on both `rl` (interactive TTY raw mode intercepts Ctrl+C) and `process`
      rl.on('SIGINT', onSigint);
      process.on('SIGINT', onSigint);
      process.on('SIGTERM', onSigterm);
      safePrompt();

      const processTuiLine = async (line: string): Promise<void> => {
        try {
          const trimmed = line.trim();
          if (!trimmed) { safePrompt(); return; }

          // Single-key approval shortcuts ONLY for approvals belonging to the active TUI session
          const pendingApproval = activeClient.getState().approvals.find((a) => a.sessionId === activeSessionId);
          if (pendingApproval && ['y', 'a', 'w', 'n'].includes(trimmed.toLowerCase())) {
            const key = trimmed.toLowerCase();
            await activeClient.call('approval.resolve', {
              approvalId: pendingApproval.id,
              approved: key !== 'n',
              ...(key === 'a' ? { scope: 'session' } : key === 'w' ? { scope: 'workspace' } : { scope: 'once' }),
            });
            out(`Resolved approval ${pendingApproval.id} (${key === 'n' ? 'denied' : 'approved'}).\n`);
            safePrompt();
            return;
          }

          if (trimmed.startsWith('/')) {
            const [cmdName, ...rest] = trimmed.slice(1).split(/\s+/);
            const cmd = cmdName ? slashMap.get(cmdName.toLowerCase()) : undefined;
            if (!cmd) {
              out(`Unknown command "/${cmdName ?? ''}". Try /help.\n`);
            } else {
              await cmd.run(rest, {
                client: activeClient,
                sessionId: activeSessionId,
                projectId: project.id,
                cwd,
                nextCheckpointNum: () => ++checkpointCounter,
                write: out,
                toggleAgentPane: () => { agentPaneOpen = !agentPaneOpen; return agentPaneOpen; },
                setSessionId: (id) => { activeSessionId = id; },
                setTheme: (nextTheme) => { themeId = nextTheme; },
                exit: () => { rlClosed = true; rl.close(); },
              });
            }
          } else {
            await activeClient.call('turn.send', { sessionId: activeSessionId, content: trimmed });
          }
        } catch (err) {
          errOut(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
        }
        safePrompt();
      };

      let lineChain: Promise<void> = Promise.resolve();
      rl.on('line', (line) => {
        lineChain = lineChain.then(() => processTuiLine(line));
      });
      rl.on('close', () => {
        rlClosed = true;
        rl.off('SIGINT', onSigint);
        process.off('SIGINT', onSigint);
        process.off('SIGTERM', onSigterm);
        void lineChain.finally(resolveLoop);
      });
    });
    return 0;
  } finally {
    // Restore any transient CLI mode/effort overrides on shared daemon before disconnecting
    if (client && priorModeToRestore) {
      await client.call('permissions.setMode', { mode: priorModeToRestore }).catch(() => {});
    }
    if (client && restoreEffort) {
      await client.call('settings.set', { key: 'model.reasoningEffort', value: priorEffortToRestore ?? 'medium' }).catch(() => {});
    }
    client?.disconnect();
    if (embeddedDaemon) await embeddedDaemon.stop();
    if (ephemeralStandaloneDir) rmSync(ephemeralStandaloneDir, { recursive: true, force: true });
  }
}

async function cancelWithGrace(client: GoodVibesClient, sessionId: string): Promise<void> {
  await Promise.race([
    client.call('turn.cancel', { sessionId }).catch(() => {}),
    new Promise<void>((r) => {
      const t = setTimeout(r, 1_500);
      (t as unknown as { unref?: () => void }).unref?.();
    }),
  ]);
}

async function queueDeleteWithGrace(client: GoodVibesClient, sessionId: string, itemId: string): Promise<void> {
  await Promise.race([
    client.call('queue.delete', { sessionId, itemId }).catch(() => {}),
    new Promise<void>((r) => {
      const t = setTimeout(r, 1_500);
      (t as unknown as { unref?: () => void }).unref?.();
    }),
  ]);
}

async function executeHeadlessRun(
  client: GoodVibesClient,
  sessionId: string,
  parsed: ParsedCliArgs,
  out: (s: string) => void,
  errOut: (s: string) => void,
): Promise<number> {
  return new Promise<number>((resolveRun) => {
    let settled = false;
    let cancelling = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let sendResolved = false;
    let targetTurnId: string | undefined;
    let queuedMessageId: string | undefined;
    let toolCallsObserved = 0;
    const bufferedEnvelopes: EventEnvelope[] = [];

    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      unsub();
      unsubState();
      resolveRun(code);
    };

    const cancelAndFinish = (code: number, emit: () => void): void => {
      if (settled || cancelling) return;
      cancelling = true;
      if (timer) { clearTimeout(timer); timer = null; }
      // Unsubscribe BEFORE sending cancel so `turn.cancelled` cannot steal `timeout` (124) or `max_turns` (3)
      unsub();
      unsubState();
      const performCancel = async (): Promise<void> => {
        if (!sendResolved) {
          // Wait briefly for `turn.send` ACK so we know whether to delete our queued item vs cancel our own turn
          const ack = await Promise.race([
            sendPromise.catch(() => null),
            new Promise<null>((r) => {
              const t = setTimeout(() => r(null), 500);
              (t as unknown as { unref?: () => void }).unref?.();
            }),
          ]);
          if (ack?.queued && !ack.turnId) {
            await queueDeleteWithGrace(client, sessionId, ack.messageId);
            return;
          }
          if (ack?.turnId) {
            await cancelWithGrace(client, sessionId);
            return;
          }
          return;
        }
        if (queuedMessageId && !targetTurnId) {
          await queueDeleteWithGrace(client, sessionId, queuedMessageId);
        } else {
          await cancelWithGrace(client, sessionId);
        }
      };
      void performCancel().finally(() => {
        if (settled) return;
        emit();
        finish(code);
      });
    };

    const onSignal = (): void => {
      cancelAndFinish(130, () => {
        if (parsed.output === 'json') {
          out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'cancelled', cancelled: true, sessionId, content: '' })}\n`);
        }
      });
    };

    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);

    const unsubState = client.subscribeState((st) => {
      if (st.connection === 'disconnected' && !settled && !cancelling) {
        if (parsed.output === 'json') {
          out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'disconnected', sessionId, error: 'Daemon connection lost during headless run' })}\n`);
        } else {
          errOut('Daemon connection lost during headless run.\n');
        }
        finish(3);
      }
    });

    if (parsed.timeoutMs && parsed.timeoutMs > 0) {
      timer = setTimeout(() => {
        cancelAndFinish(124, () => {
          if (parsed.output === 'json') {
            out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'timeout', sessionId, error: 'Timed out waiting for turn completion' })}\n`);
          } else {
            errOut('Timed out waiting for turn completion.\n');
          }
        });
      }, parsed.timeoutMs);
    }

    const extractEventTurnId = (ev: EventEnvelope['event']): string | undefined => {
      if (ev.type === 'approval.requested') return ev.approval.turnId;
      if ('turnId' in ev) return (ev as { turnId?: string }).turnId;
      return undefined;
    };

    const processEnvelope = (env: EventEnvelope): void => {
      if (settled || cancelling) return;
      if (env.sessionId !== sessionId) return;

      // Correlate queued headless run on a busy resumed session directly via `queue.dequeued` / `queue.deleted`
      if (queuedMessageId && !targetTurnId) {
        if (env.event.type === 'queue.dequeued' && env.event.itemId === queuedMessageId) {
          targetTurnId = env.event.turnId;
        } else if (env.event.type === 'queue.deleted' && env.event.itemId === queuedMessageId) {
          if (parsed.output === 'json') {
            out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'cancelled', cancelled: true, sessionId, content: '' })}\n`);
          }
          finish(130);
        }
        return;
      }

      const evTurnId = extractEventTurnId(env.event);
      if (targetTurnId && evTurnId && evTurnId !== targetTurnId) return;

      if (parsed.output === 'stream-json') {
        out(`${JSON.stringify({ schemaVersion: 1, ...env })}\n`);
      } else if (parsed.output === 'text' && env.event.type === 'turn.delta') {
        out(env.event.delta);
      }

      if (env.event.type === 'turn.tool_call') {
        toolCallsObserved += 1;
        if (parsed.maxTurns !== undefined && toolCallsObserved > parsed.maxTurns) {
          cancelAndFinish(3, () => {
            if (parsed.output === 'json') {
              out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'max_turns', sessionId, error: `Exceeded --max-turns (${parsed.maxTurns})` })}\n`);
            } else {
              errOut(`Exceeded --max-turns (${parsed.maxTurns}).\n`);
            }
          });
          return;
        }
      }

      if (env.event.type === 'approval.requested') {
        const allow = parsed.answerPermissions === 'allow';
        void client.call('approval.resolve', {
          approvalId: env.event.approval.id,
          approved: allow,
          scope: 'once',
          reason: allow
            ? 'Allowed via --answer-permissions=allow'
            : 'Headless run requires explicit permission mode or --answer-permissions=allow',
        }).catch(() => {});
      } else if (env.event.type === 'turn.completed') {
        if (parsed.output === 'json') {
          out(`${JSON.stringify({ schemaVersion: 1, ok: true, stopReason: 'completed', sessionId, content: env.event.content })}\n`);
        } else if (parsed.output === 'text') {
          out('\n');
        }
        finish(0);
      } else if (env.event.type === 'turn.cancelled') {
        if (parsed.output === 'json') {
          out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'cancelled', cancelled: true, sessionId, content: env.event.partialContent })}\n`);
        }
        finish(130);
      } else if (env.event.type === 'turn.failed') {
        if (parsed.output === 'json') {
          out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'error', sessionId, error: env.event.error })}\n`);
        } else {
          errOut(`Error: ${env.event.error}\n`);
        }
        finish(1);
      }
    };

    const unsub = client.subscribeEvents((env: EventEnvelope) => {
      if (settled || cancelling) return;
      if (env.sessionId !== sessionId) return;
      if (!sendResolved) {
        bufferedEnvelopes.push(env);
        return;
      }
      processEnvelope(env);
    });

    const sendPromise = client.call<{ queued: boolean; messageId: string; turnId?: string }>('turn.send', {
      sessionId,
      content: parsed.prompt!,
    });

    void sendPromise
      .then((res) => {
        if (settled || cancelling) return;
        if (res.turnId) targetTurnId = res.turnId;
        else if (res.queued) queuedMessageId = res.messageId;
        sendResolved = true;
        for (const env of bufferedEnvelopes) {
          if (settled || cancelling) break;
          processEnvelope(env);
        }
        bufferedEnvelopes.length = 0;
      })
      .catch((e: unknown) => {
        if (settled || cancelling) return;
        const msg = e instanceof Error ? e.message : String(e);
        if (parsed.output === 'json') {
          out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'error', sessionId, error: msg })}\n`);
        } else {
          errOut(`${msg}\n`);
        }
        finish(1);
      });
  });
}
