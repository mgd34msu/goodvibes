import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  AUTONOMY_LEVELS,
  DRIVER_IDS,
  parseAutonomyLevel,
  PERMISSION_MODES,
  REASONING_EFFORTS,
  type AutonomyLevel,
  type DriverId,
  type PermissionMode,
  type ReasoningEffort,
} from '@goodvibes/contracts';
import { parseSshTarget } from '../ssh-target.ts';
import { sanitizeDisplayText } from '../tui/ansi-sanitize.ts';
import { getAllTuiThemes } from '../tui/themes.ts';

import { CLI_VERSION } from './version.ts';

export { CLI_VERSION };

export const IMPORT_USAGE = 'goodvibes sessions import [<program> [<id>...]] [--all] [--json]';

/** Lightweight local resolver matching `@goodvibes/daemon` without importing the daemon graph. */
export function resolveGoodVibesV4HomeFast(): string {
  return process.env['GOODVIBES_HOME'] ?? join(homedir(), '.goodvibes', 'v4');
}

export type CliCommand =
  | 'tui'
  | 'run'
  | 'daemon'
  | 'web'
  | 'acp'
  | 'status'
  | 'doctor'
  | 'setup'
  | 'auth'
  | 'service'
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
  | 'remote'
  | 'relay'
  | 'open'
  | 'memory'
  | 'knowledge'
  | 'skills'
  | 'trust'
  | 'untrust'
  | 'hooks'
  | 'schedules'
  | 'workflows'
  | 'channels'
  | 'tailscale'
  | 'ssh'
  | 'cluster'
  | 'browser'
  | 'ci'
  | 'support-bundle'
  | 'db'
  | 'backup'
  | 'plugin'
  | 'import-v3'
  | 'completion'
  | 'version'
  | 'help';

export const SUBCOMMAND_ALIASES: Readonly<Record<string, CliCommand>> = {
  tui: 'tui',
  run: 'run',
  exec: 'run',
  daemon: 'daemon',
  serve: 'daemon',
  web: 'web',
  acp: 'acp',
  status: 'status',
  doctor: 'doctor',
  setup: 'setup',
  auth: 'auth',
  service: 'service',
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
  remote: 'remote',
  relay: 'relay',
  open: 'open',
  memory: 'memory',
  knowledge: 'knowledge',
  skills: 'skills',
  trust: 'trust',
  untrust: 'untrust',
  hooks: 'hooks',
  schedules: 'schedules',
  workflows: 'workflows',
  channels: 'channels',
  tailscale: 'tailscale',
  ssh: 'ssh',
  cluster: 'cluster',
  browser: 'browser',
  ci: 'ci',
  'support-bundle': 'support-bundle',
  db: 'db',
  backup: 'backup',
  plugin: 'plugin',
  plugins: 'plugin',
  'import-v3': 'import-v3',
  completion: 'completion',
  version: 'version',
  help: 'help',
};

const MAX_DURATION_MS = 2_147_483_647;

/** Parse a duration string (`500ms`, `30s`, `2m`, `1h`, or bare seconds) into positive integer milliseconds (>= 1, <= 2^31-1). */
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
  if (rounded > MAX_DURATION_MS) throw new Error(`Duration "${raw}" exceeds maximum supported timeout (~24.8 days)`);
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
  readonly autonomy?: AutonomyLevel | undefined;
  readonly answerPermissions?: 'allow' | 'deny' | 'stdin' | undefined;
  readonly cwd?: string | undefined;
  readonly promptFile?: string | undefined;
  readonly resumeSessionId?: string | undefined;
  readonly continueLast?: boolean | undefined;
  readonly forkSession?: boolean | undefined;
  readonly maxTurns?: number | undefined;
  readonly maxBudgetUsd?: number | undefined;
  readonly systemPrompt?: string | undefined;
  readonly allowedTools?: readonly string[] | undefined;
  readonly disallowedTools?: readonly string[] | undefined;
  readonly schema?: string | undefined;
  readonly configOverrides?: readonly { readonly key: string; readonly value: unknown }[] | undefined;
  readonly noColor?: boolean | undefined;
  readonly noAltScreen?: boolean | undefined;
  readonly accessible?: boolean | undefined;
  readonly intakeStatus?: boolean | undefined;
  readonly intakeRetry?: boolean | undefined;
  readonly intakeResume?: boolean | undefined;
  readonly intakeCancel?: boolean | undefined;
  readonly omitAccumulated?: boolean | undefined;
  readonly sshTarget?: string | undefined;
  readonly verbose?: boolean | undefined;
  readonly quiet?: boolean | undefined;
  readonly theme?: string | undefined;
  readonly port?: number | undefined;
  readonly hostname?: string | undefined;
  readonly openBrowser?: boolean | undefined;
  readonly watch?: boolean | undefined;
  readonly sourceDir?: string | undefined;
  readonly archiveV3?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly showAll?: boolean | undefined;
  readonly wide?: boolean | undefined;
  readonly flat?: boolean | undefined;
  readonly sortBy?: string | undefined;
  readonly strict?: boolean | undefined;
  readonly readStdin?: boolean | undefined;
  readonly yes?: boolean | undefined;
  readonly trust?: boolean | undefined;
  readonly helpTarget?: CliCommand | undefined;
  readonly parseError?: string | undefined;
}

/** Strict single-slip detector (adjacent transposition or single doubled character) to catch typos like `stauts` without rejecting valid English prompts (`books`, `works`, `modes`, `states`, `remove`). */
function isOneSlip(candidate: string, target: string): boolean {
  if (candidate === target) return false;
  if (candidate.length === target.length) {
    let diffs = 0;
    let first = -1;
    for (let i = 0; i < candidate.length; i += 1) {
      if (candidate[i] !== target[i]) {
        diffs += 1;
        if (first < 0) first = i;
      }
    }
    if (diffs === 2 && first >= 0 && first + 1 < candidate.length
      && candidate[first] === target[first + 1] && candidate[first + 1] === target[first]) {
      return true;
    }
    return false;
  }
  if (candidate.length === target.length + 1) {
    for (let i = 0; i < candidate.length - 1; i += 1) {
      if (candidate[i] === candidate[i + 1] && candidate.slice(0, i) + candidate.slice(i + 1) === target) {
        return true;
      }
    }
  }
  return false;
}

export const COMMAND_HELP_DOCS: Readonly<Record<string, string>> = {
  run: [
    'goodvibes run|exec|-p "<prompt>" — Headless non-interactive turn execution',
    'Flags: --output text|json|stream-json|--json, --omit-accumulated, --timeout <dur>, --max-turns <n>, --max-budget-usd <usd>,',
    '       --schema <json|file>, --mode <mode>|--autonomy <level>|--just-vibes|--yolo, --answer-permissions[=allow|deny|stdin],',
    '       --prompt-file <path|->, --continue|-r|--resume <id>|--fork, --driver <id>, --model <id>, --effort <lvl>, --trust,',
    '       --intake-status|--intake-retry|--intake-resume|--intake-cancel,',
    '       --system-prompt <text>, --allowed-tools <csv>, --disallowed-tools <csv>, -c|--config k=v, --standalone',
    'Example: goodvibes run "Summarize git status" --output json --max-turns 5',
  ].join('\n'),
  trust: [
    'goodvibes trust [path] — Trust a folder once: its skills are on then, and its Git hooks run when you commit',
    'Example: goodvibes trust .',
  ].join('\n'),
  untrust: [
    'goodvibes untrust [path] — Trust a folder no more: its skills and its Git hooks stay off',
    'Example: goodvibes untrust .',
  ].join('\n'),
  workflows: [
    'goodvibes workflows [list|run <workflowId> [--wait]|runs|delete <workflowId> [--yes]] — Manage and execute multi-step workflows',
    '  `workflows run <id>` starts asynchronously by default (`workflows.start`); pass `--wait` to block until completion.',
    '  With `--wait` it exits with 0 when the run completed, 1 when it failed and 130 when it was cancelled.',
    '  `--timeout <dur>` stops waiting after that time and exits with 124; the run goes on.',
  ].join('\n'),
  fleet: [
    'goodvibes ps|fleet [list|inspect <id>|stop <id>|clean|wait <id>] — Inspect and manage active agents & harnesses',
    'Flags: --all (include background services), -w|--wide, --flat, --sort status|label|kind, -q|--quiet, --timeout <dur>, --json',
    'Example: goodvibes ps --wide',
  ].join('\n'),
  doctor: [
    'goodvibes doctor [explain <tool|cmd>|routing|hooks] [--strict] [--json] — Diagnostics & live policy inspection',
    'Examples:',
    '  goodvibes doctor --strict',
    '  goodvibes doctor explain "rm -rf build"',
    '  goodvibes doctor routing',
  ].join('\n'),
  service: [
    'goodvibes service <print|status|check|install|start|stop|restart|refresh|uninstall> [systemd|launchd]',
    'Manages the user-level background daemon service.',
    '`refresh` is for after an installation: once the running replies are finished, it starts the GoodVibes that runs again with the installed version, however it was started.',
  ].join('\n'),
  mcp: [
    'goodvibes mcp [list|serve|import|add|change|remove <id>|repin <server>|oauth <server>] — Manage MCP servers, tool schema pins, OAuth, or MCP stdio',
    '',
    'goodvibes mcp add <id> [options] <url | command...>',
    'goodvibes mcp change <id> [options] [url | command...]',
    'Options stand before the command; everything after its first word belongs to it.',
    '  --key[=<key>]              Key for an address. Without the value you are asked for it. References such as op://… work too',
    '  --header <name>            Header the key is sent in, instead of "Authorization: Bearer …"',
    '  --no-key                   Remove the key',
    '  --secret <NAME[=value]>    Environment variable of a local program that is never shown again',
    '  --env <NAME=value>         Environment variable of a local program that is no secret',
    '  --unset <NAME>             Remove a variable',
    '  --stdin                    Read the values left out above from standard input, one a line',
    '  --sse                      The address speaks SSE instead of Streamable HTTP',
    '  --all-projects | --this-project   Who gets its tools; a new server is for this project',
    '',
    'goodvibes mcp oauth <id> [options]',
    '  --client-id <ID>           Of an app you registered yourself, when the sign-in service does not let apps register',
    '  --client-secret            Its secret, if it has one. You are asked for it, or give it with --stdin',
    '',
    'Examples:',
    '  goodvibes mcp add tickets https://mcp.example.com/mcp --key',
    '  goodvibes mcp add db --secret DB_PASSWORD --env DB_NAME=shop npx -y some-mcp-server',
    '  goodvibes mcp change tickets --key',
    '  goodvibes mcp serve --mode plan',
  ].join('\n'),
  sessions: [
    'goodvibes sessions [list|show <id>|export <id> [markdown|json]|resume <id>] [--json]',
    'Inspect, export, or resume persisted WAL SQLite sessions.',
    '',
    IMPORT_USAGE,
    'List the conversations that Claude Code, Codex, OpenCode, Muse and ACP agents have in this folder (--all: in all folders), newest first.',
    'With a program and ids from the list, import those: goodvibes sessions import codex <id>',
  ].join('\n'),
  auth: [
    'goodvibes auth [status|set <KEY> [--stdin]|delete <KEY> [--yes]|login github-copilot|poll github-copilot <codeId>]',
    'Manage encrypted credentials and OAuth device-code sign-in (use --stdin or hidden TTY prompt rather than argv).',
  ].join('\n'),
  secrets: [
    'goodvibes secrets [list|set <KEY> [--stdin]|delete <KEY> [--yes]|reset [--yes]]',
    'Manage AES-256-GCM encrypted secrets in ~/.goodvibes/v4/secrets.enc.',
    'reset: when they can\'t be opened any more, start without them. The files with the old ones are kept.',
  ].join('\n'),
  remote: [
    'goodvibes remote [discover|pair] | goodvibes pair — Pair mobile/remote devices via single-use QR code',
  ].join('\n'),
  relay: [
    'goodvibes relay serve [--hostname <host>] [--port <port>] — Run standalone zero-knowledge E2EE WebSocket relay server',
    'Flags: --hostname|--host <host> (default 127.0.0.1), --port <port> (default 4880)',
    'Example: goodvibes relay serve --hostname 0.0.0.0 --port 4880',
  ].join('\n'),
  'support-bundle': [
    'goodvibes support-bundle [export [path]|inspect <path>|import <path>] — Export or inspect redacted diagnostic bundles',
  ].join('\n'),
  db: [
    'goodvibes db <check|restore|salvage> — Offline SQLite database recovery & maintenance',
    '  goodvibes db check [--data-dir <dir>] [--json]     Say whether this version can read the data, or a newer one has used it',
    '  goodvibes db restore [--data-dir <dir>] [--json]   Put the data back as it was before the last update, with what was',
    '                                                     done since, to install the version before again',
    '  goodvibes db salvage [--db goodvibes|decisions] [--data-dir <dir>] [--allow-foreign-key-violations] [--json]',
    '  GoodVibes must not run meanwhile. To end it: goodvibes service stop',
    '  Preserves the original DB as <db>.corrupt.<timestamp>, salvages tables/rows, quarantines process-bound',
    '  outbox rows, settles in-flight state, and rebuilds FTS5.',
  ].join('\n'),
  backup: [
    'goodvibes backup <export|import|transfer> — Encrypted portable GoodVibes v4 home backups (.gvbackup)',
    '  goodvibes backup export <outFile.gvbackup> [--data-dir <dir>] [--passphrase-file <path>] [--include-code-indexes] [--json]',
    '  goodvibes backup import <inFile.gvbackup> [--target <dir>] [--mode migrate|clone] [--force] [--passphrase-file <path>] [--json]',
    '  goodvibes backup transfer <targetUrl|outFile.gvbackup> [--out <tmpFile.gvbackup>] [--data-dir <dir>] [--mode migrate|clone]',
    '                            [--force] [--include-code-indexes] [--passphrase-file <path>] [--token-file <path>|--token-stdin] [--json]',
    '  Passphrase is read ONLY via --passphrase-file, GOODVIBES_BACKUP_PASSPHRASE, or hidden TTY prompt (never argv).',
  ].join('\n'),
  plugin: [
    'goodvibes plugin <status|reload|bundles|init|validate|sign|verify|trust> — Manage plugins, live reloads, capability bundles, and trust',
    '  goodvibes plugin bundles browse <index-url-or-file>',
    '  goodvibes plugin bundles install <ref> --sha256 <pin> [--ref <git-ref>] [--yes]',
    '  goodvibes plugin bundles list | uninstall <id>',
    '  goodvibes plugin init --id <id> [--kind plugin|skill|hook-pack|policy-pack] [--out <dir>]',
    '  goodvibes plugin validate --manifest <path> | --index <path>',
    '  goodvibes plugin sign --dir <dir> --key <ed25519.pem>',
    '  goodvibes plugin verify --dir <dir> --pubkey <ed25519.pub.pem> [--require-code-digests]',
    '  goodvibes plugin trust <id> <untrusted|limited|trusted> [--dir <pluginDir>]',
    '  goodvibes plugin status | reload [<id>] | unload <id> | panel [<panelId> [actionId]] [--json]',
  ].join('\n'),
};

export function formatHostForUrl(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

const MCP_SERVER_FLAGS = {
  '--key': 'switch', '--no-key': 'switch', '--header': 'value', '--env': 'value', '--secret': 'value', '--unset': 'value',
  '--sse': 'switch', '--all-projects': 'switch', '--this-project': 'switch',
} as const;

/** Options that only one command knows and reads itself. */
const OWN_FLAGS: Readonly<Record<string, Readonly<Record<string, 'value' | 'switch'>>>> = {
  pair: { '--origin': 'value' },
  'mcp add': MCP_SERVER_FLAGS,
  'mcp change': MCP_SERVER_FLAGS,
  'mcp oauth': {
    '--allow-http': 'switch', '--allow-private-host': 'switch', '--client-id': 'value', '--client-secret': 'switch',
    '--code': 'value', '--state': 'value', '--iss': 'value',
  },
};

export function parseCliArgs(argv: readonly string[], defaultAgentPane = false, dataDir?: string): ParsedCliArgs {
  const args = [...argv];
  let command: CliCommand = 'tui';
  let output: ParsedCliArgs['output'] = 'text';
  let printMode = false;
  let explicitPrompt: string | undefined;
  let helpRequested = false;
  let standalone = false;
  let agentPane = defaultAgentPane;
  let driver: DriverId | undefined;
  let model: string | undefined;
  let effort: ReasoningEffort | undefined;
  let mode: PermissionMode | undefined;
  let autonomy: AutonomyLevel | undefined;
  let answerPermissions: 'allow' | 'deny' | 'stdin' | undefined;
  let cwd: string | undefined;
  let promptFile: string | undefined;
  let resumeSessionId: string | undefined;
  let continueLast = false;
  let forkSession = false;
  let maxTurns: number | undefined;
  let maxBudgetUsd: number | undefined;
  let systemPrompt: string | undefined;
  let allowedTools: string[] | undefined;
  let disallowedTools: string[] | undefined;
  let schema: string | undefined;
  const configOverrides: Array<{ readonly key: string; readonly value: unknown }> = [];
  let noColor = false;
  let noAltScreen = false;
  let accessible = false;
  let intakeStatus = false;
  let intakeRetry = false;
  let intakeResume = false;
  let intakeCancel = false;
  let omitAccumulated = false;
  let sshTarget: string | undefined;
  let verbose = false;
  let quiet = false;
  let theme: string | undefined;
  let port: number | undefined;
  let hostname: string | undefined;
  let openBrowser = false;
  let watch = false;
  let sourceDir: string | undefined;
  let archiveV3 = false;
  let timeoutMs: number | undefined;
  let showAll = false;
  let wide = false;
  let flat = false;
  let sortBy: string | undefined;
  let strict = false;
  let readStdin = false;
  let yes = false;
  let trust = false;
  let waitFlag = false;
  let modeFlagSource: string | undefined;
  const positional: string[] = [];

  const detectRequestedOutput = (): ParsedCliArgs['output'] => {
    if (output !== 'text') return output;
    for (let j = 0; j < args.length; j += 1) {
      const tok = args[j]!;
      if (tok === '--') break;
      if (tok === '--json' || tok === '--output=json' || tok === '-o=json') return 'json';
      if (tok === '--output=stream-json' || tok === '-o=stream-json') return 'stream-json';
      if ((tok === '--output' || tok === '-o') && j + 1 < args.length) {
        const v = args[j + 1]!.toLowerCase();
        if (v === 'json' || v === 'stream-json') return v;
      }
    }
    return output;
  };
  const fail = (msg: string): ParsedCliArgs => ({
    command,
    subArgs: [],
    output: detectRequestedOutput(),
    standalone,
    agentPane,
    parseError: msg,
  });

  let stopFlags = false;
  let ownFlagWords = 0;
  let firstPosAfterDashDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i]!;
    if (stopFlags) {
      if (positional.length === 0) firstPosAfterDashDash = true;
      positional.push(raw);
      continue;
    }
    // From the first word of the command on, everything belongs to the other computer.
    if (positional[0] === 'ssh' && positional[1] === 'exec' && positional.length > 3) {
      positional.push(raw);
      continue;
    }
    if (raw === '--') {
      stopFlags = true;
      if (positional[0] === 'plugin' || positional[0] === 'plugins') {
        positional.push(raw);
      }
      continue;
    }
    const isPluginCommand = positional[0] === 'plugin' || positional[0] === 'plugins';
    const isPluginInvoke = isPluginCommand && (positional[1] === 'run' || positional[1] === 'invoke');
    const isDbOrBackupCommand = positional[0] === 'db' || positional[0] === 'backup';
    if (raw === '--help' || raw === '-h') {
      if (isPluginInvoke) {
        positional.push(raw);
        continue;
      }
      helpRequested = true;
      continue;
    }
    if (raw === '--version' || raw === '-V' || raw === '-v') {
      if (isPluginCommand) {
        positional.push(raw);
        continue;
      }
      return { command: 'version', subArgs: [], output, standalone, agentPane };
    }
    if (!raw.startsWith('-')) {
      positional.push(raw);
      // An MCP server that is a program: from its first word on, everything belongs to it.
      if (
        positional[0] === 'mcp' && (positional[1] === 'add' || positional[1] === 'change')
        && positional.length - ownFlagWords === 4 && !/^https?:\/\//i.test(raw)
      ) stopFlags = true;
      continue;
    }

    // Forward plugin/db/backup subcommand-specific flags directly into subArgs
    // (keep global --json, --output/-o, --cwd, and for plugin --standalone handled below)
    if (
      (isPluginCommand || isDbOrBackupCommand)
      && raw !== '--json'
      && !raw.startsWith('--json=')
      && raw !== '--output'
      && !raw.startsWith('--output=')
      && raw !== '-o'
      && !raw.startsWith('-o=')
      && raw !== '--cwd'
      && !raw.startsWith('--cwd=')
      && (isDbOrBackupCommand || (raw !== '--standalone' && !raw.startsWith('--standalone=')))
    ) {
      positional.push(raw);
      continue;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx >= 0 ? raw.slice(eqIdx + 1) : undefined;
    const ownFlag = (OWN_FLAGS[positional.slice(0, 2).join(' ')] ?? OWN_FLAGS[positional[0] ?? ''])?.[flag];
    if (ownFlag) {
      const words = ownFlag === 'value' && inlineVal === undefined && i + 1 < args.length ? [raw, args[++i]!] : [raw];
      positional.push(...words);
      ownFlagWords += words.length;
      continue;
    }
    const assertNoValue = (): void => {
      if (inlineVal !== undefined) throw new Error(`Flag "${flag}" does not accept a value`);
    };
    const takeVal = (opts?: { readonly allowBareDash?: boolean | undefined }): string => {
      if (inlineVal !== undefined) {
        if (inlineVal.length === 0) throw new Error(`Flag "${flag}" requires a non-empty value`);
        return inlineVal;
      }
      const next = args[++i];
      if (next === undefined || next.length === 0) throw new Error(`Flag "${flag}" requires a value`);
      if (next.startsWith('-') && !(opts?.allowBareDash && next === '-')) {
        throw new Error(`Flag "${flag}" requires a value (got flag "${next}"; use ${flag}=<value> if the value starts with "-")`);
      }
      return next;
    };
    const applyModeFlag = (nextMode: PermissionMode, sourceFlag: string): string | null => {
      if (modeFlagSource !== undefined && (mode !== nextMode || modeFlagSource !== sourceFlag)) {
        return `Cannot combine conflicting permission mode flags (${modeFlagSource} and ${sourceFlag})`;
      }
      mode = nextMode;
      modeFlagSource = sourceFlag;
      return null;
    };

    try {
      switch (flag) {
        case '--standalone': assertNoValue(); standalone = true; break;
        case '--agent': assertNoValue(); agentPane = true; break;
        case '--continue': assertNoValue(); continueLast = true; break;
        case '--fork': assertNoValue(); forkSession = true; break;
        case '--just-vibes': {
          assertNoValue();
          const conflict = applyModeFlag('just-vibes', '--just-vibes');
          if (conflict) return fail(conflict);
          break;
        }
        case '--yolo': {
          assertNoValue();
          const conflict = applyModeFlag('yolo', '--yolo');
          if (conflict) return fail(conflict);
          break;
        }
        case '--yes':
        case '-y':
          assertNoValue();
          yes = true;
          break;
        case '--trust':
          assertNoValue();
          trust = true;
          break;
        case '--wait':
          assertNoValue();
          waitFlag = true;
          break;
        case '--json': assertNoValue(); output = 'json'; break;
        case '--print': assertNoValue(); printMode = true; break;
        case '--no-color': assertNoValue(); noColor = true; break;
        case '--no-alt-screen':
        case '--inline':
          assertNoValue();
          noAltScreen = true;
          break;
        case '--accessible':
          assertNoValue();
          accessible = true;
          noAltScreen = true;
          noColor = true;
          break;
        case '--intake-status':
          assertNoValue();
          intakeStatus = true;
          break;
        case '--intake-retry':
          assertNoValue();
          intakeRetry = true;
          break;
        case '--intake-resume':
          assertNoValue();
          intakeResume = true;
          break;
        case '--intake-cancel':
          assertNoValue();
          intakeCancel = true;
          break;
        case '--omit-accumulated':
          assertNoValue();
          omitAccumulated = true;
          break;
        case '--ssh': {
          const rawSsh = takeVal();
          parseSshTarget(rawSsh);
          sshTarget = rawSsh;
          break;
        }
        case '--verbose': assertNoValue(); verbose = true; break;
        case '--all':
        case '-a':
          assertNoValue();
          showAll = true;
          break;
        case '--watch': assertNoValue(); watch = true; break;
        case '--open': assertNoValue(); openBrowser = true; break;
        case '--hostname':
        case '--host': {
          const h = takeVal().trim();
          if (!h || /[\s/?#@\\\x00-\x1f\x7f]/.test(h)) {
            return fail(`Invalid --hostname "${h}" (must be a valid hostname or IP address)`);
          }
          try {
            const probe = new URL(`http://${formatHostForUrl(h)}:4878`);
            if (
              !probe.hostname
              || probe.port !== '4878'
              || probe.pathname !== '/'
              || probe.username
              || probe.password
              || probe.search
              || probe.hash
            ) {
              return fail(`Invalid --hostname "${h}" (must be a valid hostname or IP address)`);
            }
          } catch {
            return fail(`Invalid --hostname "${h}" (must be a valid hostname or IP address)`);
          }
          hostname = h;
          break;
        }
        case '--wide':
        case '-w':
          assertNoValue();
          wide = true;
          break;
        case '--flat': assertNoValue(); flat = true; break;
        case '--strict': assertNoValue(); strict = true; break;
        case '--stdin': assertNoValue(); readStdin = true; break;
        case '--sort': {
          const s = takeVal().toLowerCase();
          if (s !== 'status' && s !== 'label' && s !== 'kind') {
            return fail(`Invalid --sort "${s}" (expected status, label, or kind)`);
          }
          sortBy = s;
          break;
        }
        case '--quiet':
        case '-q':
          assertNoValue();
          quiet = true;
          break;
        case '--prompt':
        case '-p': {
          explicitPrompt = takeVal();
          printMode = true;
          break;
        }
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
          const conflict = applyModeFlag(v, `--mode ${v}`);
          if (conflict) return fail(conflict);
          break;
        }
        case '--autonomy': {
          const rawVal = takeVal();
          const parsedLvl = parseAutonomyLevel(rawVal);
          if (!parsedLvl) return fail(`Invalid --autonomy "${rawVal}" (expected ${AUTONOMY_LEVELS.join(', ')})`);
          autonomy = parsedLvl;
          break;
        }
        case '--answer-permissions': {
          if (inlineVal !== undefined) {
            if (inlineVal !== 'allow' && inlineVal !== 'deny' && inlineVal !== 'stdin') {
              return fail(`Invalid --answer-permissions "${inlineVal}" (expected allow, deny, or stdin)`);
            }
            answerPermissions = inlineVal;
          } else {
            // Bare `--answer-permissions` always enables interactive stdin NDJSON approval protocol in stream-json.
            // Require explicit `=` (`--answer-permissions=allow|deny|stdin`) so a prompt starting with "allow"
            // can never silently escalate permissions.
            answerPermissions = 'stdin';
          }
          break;
        }
        case '--cwd':
        case '--working-dir':
        case '--cd':
        case '-C':
          cwd = takeVal();
          break;
        case '--prompt-file':
          promptFile = takeVal({ allowBareDash: true });
          break;
        case '--resume':
        case '-r':
        case '--session':
        case '-s':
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
        case '--max-budget-usd': {
          const rawBudget = takeVal().trim();
          if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(rawBudget)) {
            return fail(`Invalid --max-budget-usd "${rawBudget}" (expected positive USD number)`);
          }
          const num = Number.parseFloat(rawBudget);
          if (!Number.isFinite(num) || num <= 0) return fail(`Invalid --max-budget-usd "${rawBudget}" (expected positive USD number)`);
          maxBudgetUsd = num;
          break;
        }
        case '--system-prompt':
          systemPrompt = takeVal();
          break;
        case '--allowed-tools': {
          const parsedTools = takeVal().split(',').map((s) => s.trim()).filter(Boolean);
          allowedTools = [...new Set([...(allowedTools ?? []), ...parsedTools])];
          break;
        }
        case '--disallowed-tools': {
          const parsedTools = takeVal().split(',').map((s) => s.trim()).filter(Boolean);
          disallowedTools = [...new Set([...(disallowedTools ?? []), ...parsedTools])];
          break;
        }
        case '--schema':
          schema = takeVal();
          break;
        case '--config':
        case '-c': {
          const kv = takeVal();
          const eq = kv.indexOf('=');
          if (eq <= 0) return fail(`Invalid --config "${kv}" (expected key=value)`);
          const key = kv.slice(0, eq).trim();
          if (!key) return fail(`Invalid --config "${kv}" (expected non-empty key=value)`);
          const rawVal = kv.slice(eq + 1);
          let val: unknown = rawVal;
          try { val = JSON.parse(rawVal); } catch { /* plain string */ }
          configOverrides.push({ key, value: val });
          break;
        }
        case '--theme': {
          const val = takeVal().toLowerCase();
          const allowedIds = ['system', 'auto', ...getAllTuiThemes(dataDir ?? resolveGoodVibesV4HomeFast()).map((t) => t.id)];
          if (!allowedIds.includes(val)) {
            return fail(`Invalid --theme "${val}" (expected one of: ${allowedIds.join(', ')})`);
          }
          theme = val;
          break;
        }
        case '--port': {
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
        case '--archive-v3':
          assertNoValue();
          archiveV3 = true;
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
  if (printMode) {
    command = 'run';
    if (!firstPosAfterDashDash && (firstPos === 'run' || firstPos === 'exec')) {
      positional.shift();
    }
  } else if (!firstPosAfterDashDash && firstPos && Object.hasOwn(SUBCOMMAND_ALIASES, firstPos)) {
    command = SUBCOMMAND_ALIASES[firstPos]!;
    positional.shift();
  } else if (
    !firstPosAfterDashDash
    && !helpRequested
    && positional.length === 1
    && firstPos
    && firstPos.length >= 4
    && /^[a-z][a-z0-9-]+$/i.test(firstPos)
  ) {
    const candidate = firstPos.toLowerCase();
    let best: { cmd: string; dist: number } | null = null;
    for (const alias of Object.keys(SUBCOMMAND_ALIASES)) {
      if (alias.length < 4) continue;
      if (isOneSlip(candidate, alias)) {
        best = { cmd: alias, dist: 1 };
        break;
      }
    }
    if (best) {
      return fail(`Unknown command "${firstPos}". Did you mean "${best.cmd}"? (Pass \`-- "${firstPos}"\` to send as a prompt.)`);
    }
  }

  if (helpRequested) {
    return {
      command: 'help',
      helpTarget: command !== 'tui' && command !== 'help' ? command : undefined,
      subArgs: positional,
      output,
      standalone,
      agentPane,
    };
  }

  const intakeFlagsUsed = [
    intakeStatus ? '--intake-status' : null,
    intakeRetry ? '--intake-retry' : null,
    intakeResume ? '--intake-resume' : null,
    intakeCancel ? '--intake-cancel' : null,
  ].filter((x): x is string => x !== null);
  if (intakeFlagsUsed.length > 1) {
    return fail(`Cannot combine intake recovery flags: ${intakeFlagsUsed.join(', ')}`);
  }
  if (intakeFlagsUsed.length === 1 && command === 'tui') {
    command = 'run';
  }

  // Strict flag conflict validation (all exit code 2)
  if (autonomy !== undefined && mode !== undefined) {
    return fail('Cannot combine --autonomy with --mode, --just-vibes, or --yolo');
  }
  if (continueLast && resumeSessionId) {
    return fail('Cannot combine --continue with --resume/--session');
  }
  const combinedPosPrompt = positional.length > 0 ? positional.join(' ') : undefined;
  const resolvedPrompt = explicitPrompt ?? combinedPosPrompt;
  if (intakeFlagsUsed.length === 1 && (resolvedPrompt !== undefined || promptFile !== undefined)) {
    return fail(`Cannot combine ${intakeFlagsUsed[0]!} with a replacement prompt or --prompt-file`);
  }
  if (command === 'run' && explicitPrompt !== undefined && combinedPosPrompt !== undefined) {
    return fail('Cannot combine -p/--prompt with a positional prompt');
  }
  if (command === 'run' && promptFile !== undefined && resolvedPrompt !== undefined) {
    return fail('Cannot combine --prompt-file with an inline or positional prompt');
  }
  if (answerPermissions === 'stdin' && output !== 'stream-json') {
    return fail('Bare --answer-permissions (stdin protocol) requires --output stream-json');
  }
  if (promptFile === '-' && answerPermissions === 'stdin') {
    return fail('Cannot combine --prompt-file - with bare --answer-permissions (both read stdin)');
  }
  if (sshTarget && command !== 'tui') {
    return fail('--ssh is only valid for interactive TUI sessions');
  }
  if (waitFlag) {
    if (command !== 'workflows') {
      return fail('Flag "--wait" is only valid with `goodvibes workflows run`');
    }
    if (!positional.includes('--wait')) {
      positional.push('--wait');
    }
  }
  if (command !== 'run') {
    const runOnlyUsed = [
      maxTurns !== undefined ? '--max-turns' : null,
      maxBudgetUsd !== undefined ? '--max-budget-usd' : null,
      schema !== undefined ? '--schema' : null,
      promptFile !== undefined ? '--prompt-file' : null,
      answerPermissions !== undefined ? '--answer-permissions' : null,
      allowedTools !== undefined ? '--allowed-tools' : null,
      disallowedTools !== undefined ? '--disallowed-tools' : null,
      omitAccumulated ? '--omit-accumulated' : null,
      ...intakeFlagsUsed,
    ].filter((x): x is string => x !== null);
    if (runOnlyUsed.length > 0) {
      return fail(`Flag(s) ${runOnlyUsed.join(', ')} are only valid with \`goodvibes run\` (or \`-p\` / \`--print\`)`);
    }
  }

  return {
    command,
    prompt: resolvedPrompt,
    subArgs: positional,
    output,
    standalone,
    agentPane,
    driver,
    model,
    effort,
    mode,
    ...(autonomy ? { autonomy } : {}),
    answerPermissions,
    cwd,
    promptFile,
    resumeSessionId,
    continueLast,
    forkSession,
    maxTurns,
    maxBudgetUsd,
    systemPrompt,
    allowedTools,
    disallowedTools,
    schema,
    ...(configOverrides.length > 0 ? { configOverrides } : {}),
    noColor,
    noAltScreen,
    accessible,
    intakeStatus,
    intakeRetry,
    intakeResume,
    intakeCancel,
    omitAccumulated,
    sshTarget,
    verbose,
    quiet,
    theme,
    port,
    hostname,
    openBrowser,
    watch,
    sourceDir,
    ...(archiveV3 ? { archiveV3: true } : {}),
    timeoutMs,
    showAll,
    wide,
    flat,
    sortBy,
    strict,
    readStdin,
    yes,
    ...(trust ? { trust: true } : {}),
  };
}

export function generateShellCompletion(shell: string): string {
  const cmds = Object.keys(SUBCOMMAND_ALIASES).join(' ');
  const flags = '--output --json --omit-accumulated --standalone --driver --model --effort --mode --autonomy --just-vibes --yolo --trust --wait --prompt --prompt-file --continue --resume --fork --max-turns --max-budget-usd --system-prompt --allowed-tools --disallowed-tools --schema --intake-status --intake-retry --intake-resume --intake-cancel --ssh --accessible --timeout --theme --no-color --no-alt-screen --inline --port --hostname --open --watch --wide --flat --sort --strict --stdin --all --quiet --verbose --help --version';
  if (shell === 'zsh') {
    return `#compdef goodvibes\n_goodvibes() {\n  local -a subcmds=(${cmds})\n  local -a opts=(${flags})\n  _arguments "1:command:(\${subcmds})" "*:arg:(\${opts})"\n}\ncompdef _goodvibes goodvibes\n`;
  }
  if (shell === 'fish') {
    return [
      ...Object.keys(SUBCOMMAND_ALIASES).map((c) => `complete -c goodvibes -n "__fish_use_subcommand" -a "${c}"`),
      'complete -c goodvibes -n "__fish_seen_subcommand_from service" -a "print status check install start stop restart refresh uninstall"',
      'complete -c goodvibes -n "__fish_seen_subcommand_from ps fleet" -a "list inspect stop clean wait"',
      'complete -c goodvibes -n "__fish_seen_subcommand_from mcp" -a "list serve import add change remove repin oauth"',
      'complete -c goodvibes -n "__fish_seen_subcommand_from plugin" -a "status reload panel run unload bundles init validate sign verify trust"',
      'complete -c goodvibes -n "__fish_seen_subcommand_from db" -a "check restore salvage"',
      'complete -c goodvibes -n "__fish_seen_subcommand_from backup" -a "export import transfer"',
      'complete -c goodvibes -n "__fish_seen_subcommand_from remote" -a "discover pair"',
      'complete -c goodvibes -n "__fish_seen_subcommand_from relay" -a "serve"',
    ].join('\n') + '\n';
  }
  return `_goodvibes_completions() {\n  local cur="\${COMP_WORDS[COMP_CWORD]}"\n  if [[ $COMP_CWORD -eq 1 ]]; then\n    COMPREPLY=($(compgen -W "${cmds} ${flags}" -- "$cur"))\n  else\n    COMPREPLY=($(compgen -W "${flags} list show export create print status check install start stop restart uninstall serve import remove discover pair inspect clean wait" -- "$cur"))\n  fi\n}\ncomplete -F _goodvibes_completions goodvibes\n`;
}

export function emitUsageError(
  message: string,
  output: 'text' | 'json' | 'stream-json',
  out: (s: string) => void,
  errOut: (s: string) => void,
): number {
  if (output === 'json' || output === 'stream-json') {
    out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'usage_error', error: message })}\n`);
  } else {
    errOut(`Error: ${sanitizeDisplayText(message)}\n`);
  }
  return 2;
}

export function formatCliHelpText(parsed: Pick<ParsedCliArgs, 'helpTarget' | 'subArgs'>): string {
  const requestedTarget = parsed.helpTarget ?? (parsed.subArgs[0] ? SUBCOMMAND_ALIASES[parsed.subArgs[0].toLowerCase()] : undefined);
  if (requestedTarget) {
    const detail = COMMAND_HELP_DOCS[requestedTarget];
    if (detail) return `${detail}\n`;
    return `GoodVibes v4 — \`goodvibes ${requestedTarget}\`\nRun \`goodvibes --help\` for full command overview and exit codes.\n`;
  }
  return [
    `GoodVibes v4 (${CLI_VERSION}) — Unified Terminal Coding & Autonomy CLI`,
    '',
    'Usage:',
    '  goodvibes [tui] ["<prompt>"] [--agent] [--standalone] [--driver <id>] [--model <id>] [--autonomy <level>] [--theme <name>] [--no-color]',
    '  goodvibes run|exec|-p|--prompt|--print "<prompt>" [--output text|json|stream-json|--json] [--timeout 30s] [--max-turns 20]',
    '                     [--max-budget-usd <num>] [--system-prompt <text>] [--allowed-tools <csv>] [--disallowed-tools <csv>]',
    '                     [--schema <json|file>] [--mode <mode>|--autonomy <level>|--just-vibes|--yolo] [--answer-permissions[=allow|deny|stdin]]',
    '                     [--prompt-file <path|->] [--continue|-r|--resume <id>|--fork] [-c|--config k=v] [--standalone]',
    '  goodvibes daemon|serve [--port 4878]       Start local GoodVibes v4 daemon',
    '  goodvibes web [--port 4878]                Start daemon serving WebUI',
    '  goodvibes acp                              Run GoodVibes as an ACP stdio host for IDEs',
    '  goodvibes mcp [list|serve|import|add|change|remove|repin|oauth] Manage MCP servers, tool pins, OAuth, or MCP stdio server',
    '  goodvibes plugin <status|reload|bundles|init|validate|sign|verify|trust> Manage plugins & signed bundles',
    '  goodvibes setup | auth | doctor [explain|routing|hooks] [--strict] | status',
    '  goodvibes service <print|status|check|install|start|stop|restart|refresh|uninstall>',
    '  goodvibes providers|models [list|current|use <m>|discover <p>] | drivers | sessions [list|show|export|resume|import]',
    '  goodvibes ps|fleet [list|inspect|stop|clean|wait] [-w|--wide|--flat|--sort <k>|-q|--all]',
    '  goodvibes modules | secrets [list|set [--stdin]|delete|reset] | config | work [list|show|create]',
    '  goodvibes remote [discover|pair] | pair | relay serve [--port 4880] | support-bundle [export [path]|inspect <path>] | open goodvibes://...',
    '  goodvibes db check|restore                                         Say whether this version can read the data | put it back as before the last update',
    '  goodvibes db salvage [--db goodvibes|decisions] [--data-dir <dir>] Repair a damaged database while GoodVibes is stopped',
    '  goodvibes backup <export|import|transfer> ...                      Encrypted portable home backups (.gvbackup)',
    '  goodvibes memory | knowledge | skills | trust [path] | untrust [path] | hooks | schedules | workflows | channels | tailscale | ssh | cluster | browser | ci',
    '  goodvibes import-v3 [--source <dir>] [--archive-v3] One-way read-only migration from v3 (optional archive to ~/.goodvibes/v3)',
    '  goodvibes completion <bash|zsh|fish>       Print shell completions',
    '',
    'Keys in the terminal app: Ctrl+K search and actions · Ctrl+R what you wrote · Shift+Tab autonomy · Ctrl+O fleet · !cmd shell · /help',
    'Exit codes: 0 success, 1 error, 2 invalid usage, 3 unsettled/budget, 124 timeout, 130 cancelled.',
    '',
  ].join('\n');
}
