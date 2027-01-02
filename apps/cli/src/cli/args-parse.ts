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
export const SUPPORT_BUNDLE_USAGE = 'goodvibes support-bundle [export <file>|inspect <file>]';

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
  if (!m) throw new Error(`"${raw}" is no length of time (expected something like 500ms, 30s, 2m or 1h)`);
  const val = Number.parseFloat(m[1]!);
  if (!Number.isFinite(val) || val <= 0) throw new Error(`The time has to be longer than 0, not "${raw}"`);
  const unit = m[2] ?? 's';
  const rawMs = unit === 'ms' ? val : unit === 'm' ? val * 60_000 : unit === 'h' ? val * 3_600_000 : val * 1_000;
  const rounded = Math.round(rawMs);
  if (rounded < 1) throw new Error(`The time has to be 1ms or longer, not "${raw}"`);
  if (rounded > MAX_DURATION_MS) throw new Error(`"${raw}" is too long: 24 days is the most`);
  return rounded;
}

export interface ParsedCliArgs {
  readonly command: CliCommand;
  readonly prompt?: string | undefined;
  readonly subArgs: readonly string[];
  readonly output: 'text' | 'json' | 'stream-json';
  readonly standalone: boolean;
  readonly agentPane: boolean;
  /** The screen of the terminal app a link leads to. */
  readonly screen?: 'settings' | 'memory' | 'calendar' | 'mcp' | 'plugins' | 'assistant-list' | 'profile' | undefined;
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

export function formatHostForUrl(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

const MCP_SERVER_FLAGS = {
  '--key': 'switch', '--no-key': 'switch', '--header': 'value', '--env': 'value', '--secret': 'value', '--unset': 'value',
  '--sse': 'switch', '--all-projects': 'switch', '--this-project': 'switch',
} as const;

/** Options that go with every command, also with those that read the others themselves. */
const OPTIONS_OF_ALL: ReadonlySet<string> = new Set(['--no-color', '--quiet', '-q', '--verbose', '--working-dir', '--cd', '-C']);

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
      && (isPluginInvoke || !OPTIONS_OF_ALL.has(raw.split('=', 1)[0] ?? raw))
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
          if (!/^0*[1-9]\d*$/.test(rawTurns)) return fail(`Invalid --max-turns "${rawTurns}" (expected a whole number, such as 20)`);
          maxTurns = Number(rawTurns);
          break;
        }
        case '--max-budget-usd': {
          const rawBudget = takeVal().trim();
          if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(rawBudget)) {
            return fail(`Invalid --max-budget-usd "${rawBudget}" (expected an amount in dollars, such as 2.50)`);
          }
          const num = Number.parseFloat(rawBudget);
          if (!Number.isFinite(num) || num <= 0) return fail(`Invalid --max-budget-usd "${rawBudget}" (expected an amount in dollars, such as 2.50)`);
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
          if (!/^\d+$/.test(rawPort)) return fail(`Invalid --port "${rawPort}" (expected a whole number from 0 to 65535)`);
          const p = Number.parseInt(rawPort, 10);
          if (p < 0 || p > 65535) return fail(`Invalid --port "${rawPort}" (expected a whole number from 0 to 65535)`);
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
      helpTarget: command !== 'help' && (command !== 'tui' || firstPos === 'tui') ? command : undefined,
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
    return fail(`Cannot combine ${intakeFlagsUsed.join(' with ')}`);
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
    return fail(`Cannot combine ${intakeFlagsUsed[0]!} with another message or --prompt-file`);
  }
  if (command === 'run' && explicitPrompt !== undefined && combinedPosPrompt !== undefined) {
    return fail('Cannot combine -p or --prompt with a second message');
  }
  if (command === 'run' && promptFile !== undefined && resolvedPrompt !== undefined) {
    return fail('Cannot combine --prompt-file with a message in the command');
  }
  if (answerPermissions === 'stdin' && output !== 'stream-json') {
    return fail('--answer-permissions without a value reads the answers from standard input, which works only with --output stream-json');
  }
  if (promptFile === '-' && answerPermissions === 'stdin') {
    return fail('Cannot combine --prompt-file - with --answer-permissions without a value: both read standard input');
  }
  if (sshTarget && command !== 'tui') {
    return fail('--ssh is only valid with the terminal app');
  }
  if (waitFlag) {
    if (command !== 'workflows' && command !== 'ci') {
      return fail('Flag "--wait" is only valid with `goodvibes workflows run`, `goodvibes ci add` and `goodvibes ci check`');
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
      'complete -c goodvibes -n "__fish_seen_subcommand_from ps fleet" -a "list inspect stop clean wait bring"',
      'complete -c goodvibes -n "__fish_seen_subcommand_from mcp" -a "list serve import add change reconnect remove repin oauth"',
      'complete -c goodvibes -n "__fish_seen_subcommand_from plugin" -a "status reload panel run unload bundles init build validate sign verify trust"',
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
