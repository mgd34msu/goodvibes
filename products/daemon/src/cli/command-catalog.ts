/**
 * command-catalog.ts, WHAT the daemon binary understands.
 *
 * This file is data. It holds no parsing logic and reads no argv. The engine is
 * `parseWithCatalog` in @goodvibes/engine/terminal-shell: it knows tokens,
 * values, arity, `--` and refusals, and nothing about daemons. `DAEMON_CLI_CATALOG`
 * at the bottom is this binary's whole vocabulary expressed in that engine's
 * catalog contract, so a front-end with different commands is a different
 * catalog rather than a second parser.
 *
 * The seam in one sentence: a `CliCatalog` in, a `DaemonCliParseResult` out,
 * and nothing daemon-shaped in between.
 *
 * WHY THIS EXISTS AT ALL
 *
 * This binary's own alias table used to list `tui`, `run`, `doctor`, `models`,
 * `providers`, `auth`, `secrets`, `tasks`, `hooks`, `plugin` and two dozen
 * more, while the entry point actually dispatched on help, version and four
 * service subcommands. Everything else fell through to
 * "start a daemon in the foreground": `goodvibes-daemon doctor` served,
 * `goodvibes-daemon install-servce` (typo) served, and the unknown-command
 * error the parser carried was unreachable because no token could ever fail
 * to match. The vocabulary below is exactly the set of things this binary
 * actually does, and the engine refuses everything else.
 */
import { catalogFlagArity, catalogFlagsForCommand, resolveCatalogCommand } from '@goodvibes/engine/terminal-shell/cli-catalog-types';
import {
  PS_COMMAND_OPTIONS,
  type CliCatalog,
  type CliFlagKind,
  type CommandFlagSpec,
  type CommandSpec,
  type EngineParseResult,
  type RejectedFlagSpec,
} from '@goodvibes/engine/terminal-shell';
import type { DaemonCliFlags } from './types.ts';
import { SERVICE_STATUS_QUERY, WEBUI_BINDING_QUERY } from './machine-contracts.ts';
import { CAPABILITY_CLI_HELP } from '@goodvibes/engine/terminal-shell/capability-cli-help';

/** Every command this binary has. There is no other. */
export type DaemonCommand =
  | 'serve'
  | 'install-service'
  | 'refresh-service'
  | 'uninstall-service'
  | 'service-status'
  | 'start-service'
  | 'stop-service'
  | 'restart-service'
  | 'status'
  | 'do'
  | 'find'
  | 'pair'
  | 'sessions'
  | 'ps'
  | 'mcp'
  | 'config'
  | 'update'
  | 'send'
  | 'cluster'
  | 'webui'
  | 'listener'
  | 'provision-wake-model'
  | 'check-install-reader'
  | 'completion'
  | 'help'
  | 'version';

/**
 * Where a flag's value lands in {@link DaemonCliFlags}.
 *
 * Named per flag rather than derived from the flag text because one token
 * legitimately means two things: `--host` names the BIND address for `serve`
 * and the TARGET daemon for `status`. The catalog says which, per command, so
 * neither has to be guessed at the point of use.
 */
export type DaemonCliFlagField =
  | 'daemonHome'
  | 'workingDir'
  | 'help'
  | 'version'
  | 'json'
  | 'yes'
  | 'check'
  | 'all'
  | 'lan'
  | 'provider'
  | 'model'
  | 'hostname'
  | 'port'
  | 'host'
  | 'token'
  | 'categories'
  | 'allowWrite'
  | 'allowDestructive'
  | 'configOverrides'
  | 'enableFeatures'
  | 'disableFeatures';

/**
 * How a flag consumes argv, and what shape its value has.
 *
 * Four of the engine's seven kinds. The other three (`string-optional`,
 * `const`, `enum`) exist for a conversation-shaped vocabulary, an optional
 * `--resume [id]`, two flags writing one field, a checked value set, and this
 * binary declares none of them.
 */
export type DaemonCliFlagKind = Extract<CliFlagKind, 'boolean' | 'string' | 'port' | 'string-list'>;

/**
 * A flag entry, narrowed to what this catalog actually declares.
 *
 * The engine's spec allows every kind and leaves the help fields optional; a
 * daemon flag always has a summary and only ever has the four kinds above, and
 * saying so here is what lets help.ts and completion.ts read those fields
 * without a check that could never fail.
 */
export type DaemonCommandFlagSpec = CommandFlagSpec<DaemonCliFlagField> & {
  readonly kind: DaemonCliFlagKind;
  readonly summary: string;
};

/** A producer-declared read-only invocation and the versioned receipt it emits. */
export interface DaemonMachineQuery {
  readonly args: readonly string[];
  readonly result: {
    readonly schema: string;
    readonly schemaVersion: number;
    readonly source: string;
    readonly endpoint: string;
  };
}

/** A flag a passthrough command parses for itself. */
export interface DaemonPassthroughFlag {
  readonly tokens: readonly string[];
  readonly takesValue: boolean;
  readonly summary: string;
}

/**
 * A command entry, narrowed the same way.
 *
 * `summary`, `usage` and `detail` are optional to the engine, a catalog with
 * no help surface of its own may omit them, and required here, because this
 * binary has a `help <command>` page for every command it answers to.
 */
export type DaemonCommandSpec = CommandSpec<DaemonCommand, DaemonCliFlagField> & {
  /**
   * The flags a passthrough command reads from its own arguments. The parser never
   * sees them (it hands those arguments over verbatim); shell completion offers them.
   */
  readonly passthroughFlags?: readonly DaemonPassthroughFlag[];
  readonly summary: string;
  readonly usage: string;
  readonly detail: readonly string[];
  readonly flags: readonly DaemonCommandFlagSpec[];
  readonly machineQueries?: readonly DaemonMachineQuery[];
};

// ---------------------------------------------------------------------------
// Flags
// ---------------------------------------------------------------------------

/**
 * Accepted before or after any command. A passthrough command takes every word
 * after its name verbatim, so for one they go before the command.
 */
export const GLOBAL_FLAGS: readonly DaemonCommandFlagSpec[] = [
  {
    tokens: ['--daemon-home'],
    field: 'daemonHome',
    kind: 'string',
    valueName: 'dir',
    summary: "Run this daemon entirely out of <dir>: its identity (operator tokens, daemon settings, secrets) in <dir>, and everything else it keeps (users, device tokens, memory, sessions) under <dir>/.goodvibes/, unless GOODVIBES_HOME names that tree. Shares nothing with another daemon.",
  },
  {
    tokens: ['--working-dir', '--cd', '-C'],
    field: 'workingDir',
    kind: 'string',
    valueName: 'dir',
    // Read only to refuse it with one sentence (cli/configuration.ts DAEMON_HAS_NO_WORKING_FOLDER).
    summary: 'Refused: the daemon has no working folder; each program and each schedule names its own project.',
  },
  { tokens: ['--help', '-h'], field: 'help', kind: 'boolean', summary: 'Print help and exit 0.' },
  { tokens: ['--version', '-v'], field: 'version', kind: 'boolean', summary: 'Print the version and exit 0.' },
];

const JSON_FLAG: DaemonCommandFlagSpec = {
  tokens: ['--json'],
  field: 'json',
  kind: 'boolean',
  summary: 'Print one JSON document instead of prose, for scripting.',
};

const YES_FLAG: DaemonCommandFlagSpec = {
  tokens: ['--yes', '-y', '--non-interactive'],
  field: 'yes',
  kind: 'boolean',
  summary: 'Answer the confirmation prompt with yes. Nothing destructive happens without it.',
};

/**
 * The target-daemon flags, spelled the same way everywhere.
 *
 * This is the convention @goodvibes/engine/terminal-shell's
 * cluster-remote-daemon-target established and asked later subcommands to
 * follow: `--host`/`--port`/`--token`, each
 * defaulting to this machine's own daemon, the configured control-plane
 * binding and the operator token in `<daemon home>/operator-tokens.json`. A
 * headless box the operator has SSHed into must work with no flags at all.
 */
const REMOTE_TARGET_FLAGS: readonly DaemonCommandFlagSpec[] = [
  {
    tokens: ['--host'],
    field: 'host',
    kind: 'string',
    valueName: 'name',
    summary: 'The machine to ask, as a name or a URL (https://name, https://name:3421). Defaults to this one. A URL without a port means 443 for https and 80 for http.',
  },
  {
    tokens: ['--port'],
    field: 'port',
    kind: 'port',
    valueName: 'n',
    summary: "That daemon's control-plane port. Defaults to the port in a --host URL, else its scheme's (443, 80), else the configured one.",
  },
  {
    tokens: ['--token'],
    field: 'token',
    kind: 'string',
    valueName: 't',
    summary: 'Operator token for that daemon. Defaults to this machine\'s own.',
  },
];

const SERVE_FLAGS: readonly DaemonCommandFlagSpec[] = [
  {
    tokens: ['--hostname', '--host'],
    field: 'hostname',
    kind: 'string',
    valueName: 'host',
    summary: 'Bind address for the control plane. 0.0.0.0 means every interface.',
  },
  {
    tokens: ['--port'],
    field: 'port',
    kind: 'port',
    valueName: 'n',
    summary: 'Control-plane port to bind.',
  },
  {
    tokens: ['--provider'],
    field: 'provider',
    kind: 'string',
    valueName: 'id',
    summary: 'Run with this provider instead of the configured one. Not written to settings.',
  },
  {
    tokens: ['--model', '-m'],
    field: 'model',
    kind: 'string',
    valueName: 'registryKey',
    summary: 'Run with this model. A provider:model key also sets the provider.',
  },
  {
    tokens: ['--config', '-c'],
    field: 'configOverrides',
    kind: 'string-list',
    valueName: 'key=value',
    summary: 'Override one settings key for this run only. Repeatable. Never written to disk.',
  },
  {
    tokens: ['--enable'],
    field: 'enableFeatures',
    kind: 'string-list',
    valueName: 'feature',
    summary: 'Switch a capability on for this run through its real settings key. Repeatable.',
  },
  {
    tokens: ['--disable'],
    field: 'disableFeatures',
    kind: 'string-list',
    valueName: 'feature',
    summary: 'Switch a capability off for this run. Repeatable.',
  },
];

/**
 * Flags this binary once accepted in silence, without acting on them.
 *
 * Every one of them means "start or resume a conversation", which this binary
 * does not do, and each was accepted, stored in a flag record nothing read,
 * and then ignored. `goodvibes-daemon --resume` started a fresh foreground
 * daemon and said nothing about the flag. They are refused by name so the
 * message names the surface that does own them.
 *
 * `reason` is a NOUN PHRASE the engine drops into
 * "<flag> is not a <binary> flag, <reason> belongs to another surface.", so
 * each one names the terminal app as well as the job, and the finished sentence
 * points at where the flag actually works.
 *
 * `takesValue` matters for the refusal, not for the behaviour: the engine has
 * to skip a refused flag's VALUE while hunting for the command word, or
 * `--prompt hello` reports "Unknown command: hello" instead of naming the flag
 * that is actually wrong. `--resume` and `--fork` took an OPTIONAL value, so
 * they are listed as taking none, over-skipping would swallow a real command
 * word.
 */
export type { RejectedFlagSpec };

export const REJECTED_TERMINAL_FLAGS: Readonly<Record<string, RejectedFlagSpec>> = {
  '--resume': { reason: 'resuming a conversation, a terminal app concern that', takesValue: false },
  '-r': { reason: 'resuming a conversation, a terminal app concern that', takesValue: false },
  '--continue': { reason: 'continuing the last conversation, a terminal app concern that', takesValue: false },
  '--fork': { reason: 'forking a conversation, a terminal app concern that', takesValue: false },
  '--print': { reason: 'printing one conversation turn, a terminal app concern that', takesValue: false },
  '--prompt': { reason: 'sending a prompt, a terminal app concern that', takesValue: true },
  '-p': { reason: 'sending a prompt, a terminal app concern that', takesValue: true },
  '--output': { reason: 'choosing a conversation output format, a terminal app concern that', takesValue: true },
  '--output-format': { reason: 'choosing a conversation output format, a terminal app concern that', takesValue: true },
  '-o': { reason: 'choosing a conversation output format, a terminal app concern that', takesValue: true },
  '--open': { reason: 'opening a browser window, a terminal app concern that', takesValue: false },
  '--no-alt-screen': { reason: 'terminal screen handling, a terminal app concern that', takesValue: false },
  '--session': { reason: 'selecting a conversation, a terminal app concern that', takesValue: true },
  '-s': { reason: 'selecting a conversation, a terminal app concern that', takesValue: true },
  '--strict': { reason: "the doctor command's strict mode, a terminal app concern that", takesValue: false },
};

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

const SERVICE_DETAIL_TAIL: readonly string[] = [
  '',
  'The service is a systemd user unit on Linux, a launchd user agent on macOS,',
  'and a Scheduled Task on Windows. `service-status` names the one in use.',
];

export const DAEMON_COMMANDS: readonly DaemonCommandSpec[] = [
  {
    name: 'serve',
    aliases: [],
    summary: 'Run the daemon in the foreground. This is what a bare invocation does.',
    usage: 'goodvibes-daemon [serve] [OPTIONS]',
    detail: [
      'Start the control plane, the channel pollers, the cluster membership and',
      'every verb family a GoodVibes client calls, and keep running until stopped.',
      '',
      'Serving happens on a bare invocation or on the word `serve`, and on nothing',
      'else. Any other first word is a command; an unrecognized one is refused',
      'rather than quietly treated as "start serving".',
      '',
      'To have it start on its own instead (at login; at boot on Linux with lingering),',
      'install it as a service:',
      '  goodvibes-daemon install-service',
    ],
    flags: SERVE_FLAGS,
    passthrough: false,
    subcommands: [],
  },
  {
    name: 'install-service',
    aliases: [],
    summary: 'Install the daemon as a host service and start it.',
    usage: 'goodvibes-daemon install-service',
    detail: [
      'Write the service definition for this platform, then start it, so the daemon',
      'starts on its own: on Linux at boot when lingering is on (the install turns it',
      'on when it can and says which), otherwise at login; on macOS and Windows at login.',
      '',
      'Exit codes: 0 installed and running; 3 installed but not running (the start',
      'failed or the daemon exited at once; the receipt says why); 5 a service',
      'definition GoodVibes did not write is already there, so nothing was changed;',
      '1 not installed.',
      ...SERVICE_DETAIL_TAIL,
    ],
    flags: [],
    passthrough: false,
    subcommands: [],
  },
  {
    name: 'refresh-service',
    aliases: [],
    summary: 'Rewrite the service definition to the current launch without starting it.',
    usage: 'goodvibes-daemon refresh-service',
    detail: [
      'Write the current service definition for this binary over the one GoodVibes',
      'wrote earlier (or where none exists), and register it with the service manager',
      '(systemd daemon-reload). Nothing is started or stopped: a running service keeps',
      'its previous launch until `restart-service`, and a stopped one stays stopped.',
      'A definition that is already current is left untouched; a rewritten one is',
      'backed up beside itself first and keeps the working directory it named.',
      'The release installer runs this on every upgrade.',
      '',
      'Exit codes: 0 the definition is current (rewritten, written, or already so);',
      '5 the definition there was not written by GoodVibes, so it was left as it is;',
      '1 it could not be read, backed up or written (the receipt says which).',
      ...SERVICE_DETAIL_TAIL,
    ],
    flags: [],
    passthrough: false,
    subcommands: [],
  },
  {
    name: 'uninstall-service',
    aliases: [],
    summary: 'Stop the daemon service and remove its definition.',
    usage: 'goodvibes-daemon uninstall-service',
    detail: [
      'Stop and unregister the service (`systemctl --user disable --now`, `launchctl',
      'bootout gui/<uid>/<label>`, or ending and deleting the Scheduled Task), then',
      'delete its definition file. A service that is already stopped is uninstalled',
      'the same way.',
      '',
      'The choice is saved first (`service.enabled` and `service.autostart` false), so',
      'a daemon started by hand later does not install the service again; when it',
      'cannot be saved (a managed-policy lock, a settings file that cannot be written)',
      'nothing is removed.',
      '',
      'Exit codes: 0 removed; 4 nothing was installed; 5 the definition there was',
      'not written by GoodVibes, so it was left in place; 1 the choice could not be',
      'saved, removal failed or the service is still running (the receipt says which).',
      ...SERVICE_DETAIL_TAIL,
    ],
    flags: [],
    passthrough: false,
    subcommands: [],
  },
  {
    name: 'service-status',
    aliases: [],
    summary: 'Report whether the daemon service is installed and running.',
    usage: 'goodvibes-daemon service-status [--json]',
    detail: [
      'Report the platform, the service name, the definition path, whether the',
      'definition there was written by GoodVibes (`definitionOwner` in --json:',
      'product, other, absent or unreadable), and whether the service is installed',
      'and currently running. systemd and launchd are queried live rather than',
      'inferred from a pid file.',
      '',
      'Exit codes, so a script never has to read the prose:',
      '  0  installed and running',
      '  3  installed but not running (install-service, start-service and',
      '     restart-service answer 3 too when the service is not running afterwards)',
      '  4  not installed (start-service, stop-service, restart-service and',
      '     uninstall-service answer 4 too when nothing is installed)',
      '  1  the platform refused the query (the error is printed; with --json, an',
      '     {ok:false, code, error, fix} document on stdout)',
      ...SERVICE_DETAIL_TAIL,
    ],
    flags: [JSON_FLAG],
    passthrough: false,
    subcommands: [],
    machineQueries: [SERVICE_STATUS_QUERY],
  },
  {
    name: 'start-service',
    aliases: [],
    summary: 'Start the installed daemon service.',
    usage: 'goodvibes-daemon start-service',
    detail: [
      'Start the service this binary manages, and report what the platform did.',
      'An absent service is reported as absent rather than silently installed.',
      'Exit codes: 0 started and running; 3 installed but not running afterwards;',
      '4 no service is installed; 1 the platform refused (the error is printed).',
      ...SERVICE_DETAIL_TAIL,
    ],
    flags: [],
    passthrough: false,
    subcommands: [],
  },
  {
    name: 'stop-service',
    aliases: [],
    summary: 'Stop the daemon service without removing it.',
    usage: 'goodvibes-daemon stop-service',
    detail: [
      'Stop the service this binary manages. The definition stays in place, so',
      '`start-service` brings it back, and it starts again on its own at the next login',
      '(at the next boot on Linux with lingering).',
      'Exit codes: 0 stopped; 4 no service is installed; 1 the platform refused, or the',
      'service is still running afterwards (the receipt says which).',
      ...SERVICE_DETAIL_TAIL,
    ],
    flags: [],
    passthrough: false,
    subcommands: [],
  },
  {
    name: 'restart-service',
    aliases: [],
    summary: 'Restart the daemon service.',
    usage: 'goodvibes-daemon restart-service',
    detail: [
      'Restart the service this binary manages: the usual way to pick up a settings',
      'change that only applies at boot.',
      'Exit codes: 0 restarted and running; 3 installed but not running afterwards;',
      '4 no service is installed; 1 the platform refused (the error is printed).',
      ...SERVICE_DETAIL_TAIL,
    ],
    flags: [],
    passthrough: false,
    subcommands: [],
  },
  {
    name: 'status',
    aliases: [],
    summary: 'Ask a running daemon what it is doing.',
    usage: 'goodvibes-daemon status [--json] [--host <http(s)://name>] [--port <n>] [--token <t>]',
    detail: [
      'Talk to a daemon that is already running and report: its version, how long it',
      'has been up, the address it actually bound, what its last update did, whether',
      'its channels and inbox are healthy, its place in the cluster, and how many',
      'sessions it is hosting.',
      '',
      'With no flags it asks the daemon on this machine. --host/--port/--token ask',
      'another one (--host needs http:// or https:// for another machine); the token defaults to this machine\'s operator token, which is not',
      'the right credential for a different machine.',
      '',
      'The update, uptime and rollback lines come from files this daemon writes on its',
      'own host, so they are reported for a local daemon and named as unavailable for',
      'a remote one rather than guessed at.',
      '',
      'Exit 0 when the daemon answered, 1 when it could not be reached.',
    ],
    flags: [JSON_FLAG, ...REMOTE_TARGET_FLAGS],
    passthrough: false,
    subcommands: [],
  },
  {
    name: 'do',
    aliases: [],
    summary: CAPABILITY_CLI_HELP.do.line,
    usage: 'goodvibes-daemon do <capability id> [--input key=value ...] [--json] [--host <http(s)://name>] [--port <n>] [--token <t>]',
    detail: [
      'Run one capability (an id from goodvibes-daemon find) with its inputs, as the',
      'running daemon\'s capabilities.run. A command you typed is the request, so it',
      'runs at once and prints what it did; a secret value is never printed. A',
      'capability that acts on a conversation (clear, compact, undo) is refused here:',
      'it runs in the terminal app or the Agent. With --json the answer is one document.',
      '',
      'Exit 0 when it was done, 1 when it was refused or failed, 2 for bad usage.',
    ],
    flags: [JSON_FLAG, ...REMOTE_TARGET_FLAGS],
    // One input, key=value; repeatable. Read by the command itself from its arguments.
    options: [{ tokens: ['--input', '-i'], takesValue: true }],
    passthrough: false,
    subcommands: [],
  },
  {
    name: 'find',
    aliases: [],
    summary: CAPABILITY_CLI_HELP.find.line,
    usage: 'goodvibes-daemon find "<what you need>" [--json] [--host <http(s)://name>] [--port <n>] [--token <t>]',
    detail: [
      'Say what you need in words: the running daemon\'s capabilities.find picks the',
      'function group and returns three to five capabilities with their ids, inputs',
      'and risk. Nothing runs. With --json the answer is one document.',
    ],
    flags: [JSON_FLAG, ...REMOTE_TARGET_FLAGS],
    passthrough: false,
    subcommands: [],
  },
  {
    name: 'pair',
    aliases: ['qr', 'qrcode'],
    summary: 'Print the pairing link and QR code again, or mint one on a remote daemon.',
    usage: 'goodvibes-daemon pair [--json] [--lan] [--host <http(s)://name>] [--port <n>] [--token <t>] [-y]',
    detail: [
      'LOCAL FORM (no --host, or one naming this machine): print the same pairing',
      'block a daemon prints once at startup: the web origin, the offers a new',
      'device can accept, what it will be able to do, and a QR code encoding the',
      'deep link that opens the web app already signed in.',
      '',
      'It reprints the EXISTING shared token rather than minting a new one, so a link',
      'printed here and one printed at boot are the same link. Scrolling the startup',
      'banner off the screen therefore costs nothing.',
      '',
      'It asks the running daemon first: whether it accepts the token, and the address',
      'and scheme it is really bound to, so the QR carries what the daemon serves. A',
      'daemon that refuses the token is reported (pass the right one with --token) and',
      'no link is printed. When no daemon answers, the link is built from the settings',
      'and the token file, and the output says so. A daemon started on a port other than',
      'its settings is found with --port.',
      '',
      'REMOTE FORM (--host http(s)://name of another machine): ask THAT daemon to MINT A NEW',
      'per-device pairing token and print the pairing block for it. Minting is a',
      'different act than reprinting: it is a fresh token, and every token that',
      'daemon already issued, its shared token included, is left untouched.',
      '',
      'Because it changes state on a daemon that may not be this process\'s own, it',
      'states the plan and asks for confirmation before acting: -y (or --yes) is the',
      'non-interactive answer. Without -y',
      'nothing is changed. An unreachable daemon, a rejected token, and a daemon too',
      'old to serve the mint verb are each refused by name, never a stack trace.',
      '',
      'When the daemon serves only its own machine, so a phone could not open the code,',
      'a terminal is asked "Serve it to your network? [y/N]" (it opens on No; with --json',
      'or no terminal nothing is asked and nothing is served).',
      '',
      '--lan (local form only) does both steps a phone needs in one run: it serves the',
      'web UI to your network, as goodvibes-daemon webui enable --lan does, then prints',
      'the code for the phone. Serving to the network is stated first and needs -y;',
      'without it nothing is changed. Undo it with goodvibes-daemon webui enable --loopback.',
    ],
    flags: [
      JSON_FLAG,
      { tokens: ['--lan'], field: 'lan', kind: 'boolean', summary: 'Serve the web UI to your network first (needs -y), then print the code for a phone.' },
      ...REMOTE_TARGET_FLAGS,
      YES_FLAG,
    ],
    passthrough: false,
    subcommands: [],
  },
  {
    name: 'sessions',
    aliases: ['session'],
    summary: 'List or end the sessions a running daemon is hosting.',
    usage: 'goodvibes-daemon sessions list|kill <id> [--json] [--all] [--host <name>] [--port <n>] [--token <t>]',
    detail: [
      'sessions list          every session this daemon hosts, most recently used first.',
      'sessions kill <id>     end one: its in-flight turn is interrupted and its loop',
      '                       taken apart, whoever is attached and whatever its detach',
      '                       policy says.',
      '',
      '--all includes sessions that have already ended; they are kept, with the reason',
      'they ended, until the retention window retires them.',
      '',
      'These are the daemon\'s own hosted sessions: conversations running INSIDE it,',
      'which outlive the client that started them. Sessions a terminal runs on this',
      'machine are that terminal\'s, and are not listed here.',
    ],
    flags: [
      JSON_FLAG,
      { tokens: ['--all'], field: 'all', kind: 'boolean', summary: 'Include sessions that have already ended.' },
      ...REMOTE_TARGET_FLAGS,
    ],
    passthrough: false,
    subcommands: ['list', 'kill'],
  },
  {
    name: 'ps',
    aliases: [],
    summary: 'List, inspect, stop, wait for, or clean daemon jobs.',
    usage: 'goodvibes-daemon ps [list|inspect <id>|stop <id...>|clean|wait <id>] [OPTIONS]',
    detail: [
      'Inspect and manage jobs running on a GoodVibes daemon (agents, contracts,',
      'workflows, schedules, triggers, watchers, and background processes) with',
      'client-origin provenance (program, PID, and host).',
      '',
      '  ps [list] [filters]        tree view of active jobs (default)',
      '    --all, -a                include completed and archived jobs',
      '    --flat                   flat tabular rows without tree connectors',
      '    --wide, -w               also show MODEL and COST columns',
      '    -q, --quiet              print matching job IDs only (for piping)',
      '    --orphaned               only jobs whose same-host client exited',
      '    --hung, --stalled        only stalled/quiet jobs (not awaiting approval)',
      '    --project <dir>          filter by project name or path',
      '    --kind <kind>            filter by job kind (agent, contract, ...)',
      '    --machine <host>         filter by origin or daemon hostname',
      '    --sort elapsed|cost|state|id',
      '    --watch [seconds]        refresh live (default 2s; NDJSON with --json)',
      '  ps inspect <id-or-prefix>  detailed report for one job',
      '  ps stop <id-or-prefix...> [--no-cascade]',
      '                             stop one or more jobs (cascades by default)',
      '  ps clean [--dry-run] [--orphaned] [--hung|--stalled] [--stalled-for <dur>]',
      '           [--project <dir>] [--kind <kind>] [--include-detached]',
      '                             stop orphaned and/or hung jobs; detached jobs stay',
      '                             protected unless --include-detached is set',
      '  ps wait <id-or-prefix> [--timeout <dur>]',
      '                             wait until a job ends (exit 0 done, 1 failed,',
      '                             124 timed out)',
      '',
      'Talks to a running daemon over the same --host/--port/--token convention',
      '`status` uses; --json gives a scriptable answer.',
    ],
    flags: [JSON_FLAG, ...REMOTE_TARGET_FLAGS],
    options: PS_COMMAND_OPTIONS,
    passthrough: false,
    subcommands: ['list', 'inspect', 'stop', 'clean', 'wait'],
  },
  {
    name: 'mcp',
    aliases: [],
    summary: 'Serve the operator surface of a running daemon to an MCP client over stdio.',
    usage: 'goodvibes-daemon mcp serve [--categories <list|all>] [--allow-write] [--allow-destructive] [--host <http(s)://name>] [--port <n>] [--token <t>]',
    detail: [
      'mcp serve              speak the Model Context Protocol on stdin/stdout, so an MCP',
      '                       client can drive GoodVibes through the daemon it connects to.',
      '',
      'By default it serves two tools: capability_find (say what you need; a few',
      'capabilities come back with their inputs and risk) and capability_run (run one',
      'by id), which reach every capability of GoodVibes. A run is decided by the daemon',
      'under your permission mode, as a model\'s call of the same capability is; a run',
      'the mode puts to you waits on your answer. With --categories,',
      '--allow-write or --allow-destructive it',
      'serves one tool per operator method instead (session lifecycle first): the agent',
      'slice of sessions, tasks, contracts and approvals reads by default, --categories',
      'picks other operator families (comma separated or repeated; `all` for every',
      'family), --allow-write adds the methods that change state, and',
      '--allow-destructive adds the methods the contract marks dangerous.',
      'The number of tools served is printed on stderr at start.',
      '',
      'A client that cancels a tool call (notifications/cancelled) stops the request to',
      'the daemon.',
      '',
      'It connects the way status and sessions do: with no flags to the daemon on this',
      'machine using this machine\'s operator token; --host/--port/--token pick another (--host needs http:// or https://).',
      'The daemon is checked before the first frame. When it is not running, or the token',
      'is missing or refused, the command prints one line naming the prerequisite on',
      'stderr and exits 1; nothing is written to stdout.',
      '',
      'Stdout carries only protocol frames; every message for a person goes to stderr.',
      'The command ends, exit 0, when the client closes stdin.',
      '',
      'Client configuration: { "command": "goodvibes-daemon", "args": ["mcp", "serve"] }.',
    ],
    flags: [
      { tokens: ['--categories'], field: 'categories', kind: 'string-list', valueName: 'list',
        summary: 'Operator families to serve, comma separated or repeated; `all` for every family.' },
      { tokens: ['--allow-write'], field: 'allowWrite', kind: 'boolean', summary: 'Also serve the methods that change state.' },
      { tokens: ['--allow-destructive'], field: 'allowDestructive', kind: 'boolean', summary: 'Also serve the methods marked dangerous.' },
      ...REMOTE_TARGET_FLAGS,
    ],
    passthrough: false,
    subcommands: ['serve'],
  },
  {
    name: 'config',
    aliases: [],
    summary: 'Read and write this daemon\'s settings.',
    usage: 'goodvibes-daemon config list|get <key>|set <key> <value>|unset <key> [--json]',
    detail: [
      'config list            every setting with its current value; the settings file it names',
      '                       is the global one, not the file every key lives in.',
      'config get <key>       one setting.',
      'config set <key> <v>   write one setting to disk. The value is checked against the',
      '                       schema first, and a daemon-owned key lands in the daemon\'s',
      '                       own settings file rather than the shared one. A credential',
      '                       key is never written as plain text: it is stored in the',
      '                       secret store and the settings file keeps a reference.',
      'config unset <key>     remove the global, daemon and shared value of one setting.',
      '',
      'Values are read and written on this machine\'s settings files directly, so this',
      'works whether or not a daemon is running. A running daemon picks up most',
      'changes live, including a move to another control-plane port; a setting that is',
      'only read at startup applies the next time the daemon starts. A host change that',
      'keeps the same port (between loopback and all interfaces) needs a restart: the old',
      'listener holds the port, so the daemon keeps serving the old address until then.',
      '',
      'Anything that reads like a credential (a token, a password, an API key) is',
      'printed as <redacted>, so a settings dump pasted into an issue carries none.',
    ],
    flags: [JSON_FLAG],
    passthrough: false,
    subcommands: ['list', 'get', 'set', 'unset'],
  },
  {
    name: 'update',
    aliases: [],
    summary: 'Report whether this daemon is keeping itself current, or check now.',
    usage: 'goodvibes-daemon update [--check] [--json] [--host <name>] [--port <n>] [--token <t>]',
    detail: [
      'Ask the daemon whether its update loop is on (and if not, why), how often it',
      'checks, whether checks are failing and with what, a release downloaded and',
      'waiting for an idle moment, a release a rollback rejected, and an interrupted',
      'update that is holding the loop off.',
      '',
      '--check runs one update check now, the same check the schedule runs, and',
      'reports what it did: ran, another check was already running, or the loop is',
      'off. It never forces an install; a verified release still waits until no work',
      'is in flight.',
      '',
      'The receipt lines are read from files the daemon writes on its own host, so',
      'they are reported for a local daemon and named as unavailable for a remote',
      'one. When the daemon on this machine does not answer, the command exits 1 and',
      'prints what those files say: uptime, failed starts, rejected version, receipts.',
    ],
    flags: [
      { tokens: ['--check'], field: 'check', kind: 'boolean', summary: 'Run one update check now and report what it did.' },
      JSON_FLAG,
      ...REMOTE_TARGET_FLAGS,
    ],
    passthrough: false,
    subcommands: [],
  },
  {
    name: 'send',
    aliases: [],
    summary: 'Send a message to one of your configured channels.',
    usage: 'goodvibes-daemon send [message] [--channel <id>] [--to <address>] [--title <text>] [--list]',
    detail: [
      'Send a message through Telegram, ntfy, Discord, Slack, Google Chat, Signal,',
      'WhatsApp, iMessage, Teams, BlueBubbles, Mattermost, Matrix or a webhook. The',
      'message is an argument or stdin, so it composes with other tooling.',
      '',
      '--channel <id> picks the channel; with none named it uses your one configured',
      'channel and says which. --to <address> targets a topic, chat or room inside it,',
      '--title <text> sets a title, and --list shows every channel with where it would',
      'send; credential-bearing destinations are withheld.',
      '',
      'A channel that is switched off is refused rather than redirected to the default,',
      'and an unconfirmed send exits non-zero with structural diagnostics. It works',
      'with no daemon running, which is much of the point: the reason to message',
      'yourself is usually that something stopped. Success confirms request acceptance,',
      'not arrival at the recipient; uncertain sends are never retried automatically.',
    ],
    flags: [],
    passthroughFlags: [
      { tokens: ['--channel', '-c'], takesValue: true, summary: 'The channel to send through.' },
      { tokens: ['--to'], takesValue: true, summary: 'A topic, chat or room inside the channel.' },
      { tokens: ['--title'], takesValue: true, summary: 'A title for the message.' },
      { tokens: ['--list'], takesValue: false, summary: 'Show every channel and where it would send.' },
      { tokens: ['--help', '-h'], takesValue: false, summary: 'Print help and exit 0.' },
    ],
    passthrough: true,
    subcommands: [],
  },
  {
    name: 'cluster',
    aliases: [],
    summary: 'Share inbound channel work with your other machines.',
    usage: 'goodvibes-daemon cluster status|create|join|key|nodes|forget|rotate|leave|rename|groups|publish|accept',
    detail: [
      'Manage the group of machines on this network that share inbound channel work.',
      '',
      '  status            what this machine is doing in its group',
      '  create            start a group here',
      '  join              join one (interactively, or with --group and the key piped in:',
      '                    echo "$JOIN_KEY" | goodvibes-daemon cluster join --group <id> --key -)',
      '  key               print the join key for another machine to use',
      '  nodes             every machine in the group',
      '  groups            groups advertising themselves on this network',
      '  forget <machine>  drop a machine from the group',
      '  rotate [--now]    change the shared key',
      '  rename <name>     rename the group',
      '  leave             leave the group',
      '  publish <setting> send this machine\'s value of a shared setting to the group',
      '                    (user:<name>: make this machine\'s account of that name the group\'s)',
      '  accept <setting>  take the group\'s value of a shared setting here',
      '                    (user:<name>: give up this machine\'s account of that name for the group\'s)',
      '                    (status lists the shared settings that differ here)',
      '',
      'Talks to a running daemon over the same --host/--port/--token convention',
      '`status` uses; --json gives a scriptable answer.',
      '',
      'A secret flag (--key, --passphrase, --token) given as - is read from the first',
      'line of standard input, so it never shows in the process list or shell history;',
      'with --group and no --key, a piped-in join key is read the same way.',
      '',
      'Exit codes: 0 done; 1 failed or refused, and also for an unknown flag, an',
      'unknown subcommand, or `cluster <sub> --help` (this page is `cluster --help`, exit 0).',
    ],
    flags: [],
    passthroughFlags: [
      { tokens: ['--group'], takesValue: true, summary: 'The group to join.' },
      { tokens: ['--key'], takesValue: true, summary: 'The join key; - reads it from standard input.' },
      { tokens: ['--name'], takesValue: true, summary: 'A name for the group.' },
      { tokens: ['--passphrase'], takesValue: true, summary: 'The group passphrase; - reads it from standard input.' },
      { tokens: ['--host'], takesValue: true, summary: 'The machine whose daemon to ask.' },
      { tokens: ['--port'], takesValue: true, summary: 'That daemon\'s port.' },
      { tokens: ['--token'], takesValue: true, summary: 'The operator token for that daemon; - reads it from standard input.' },
      { tokens: ['--now'], takesValue: false, summary: 'Rotate immediately.' },
      { tokens: ['--qr'], takesValue: false, summary: 'Print the join key as a QR code.' },
      { tokens: ['--yes', '-y'], takesValue: false, summary: 'Answer yes to confirmations.' },
      { tokens: ['--json'], takesValue: false, summary: 'Print one JSON document instead of prose.' },
      { tokens: ['--help', '-h'], takesValue: false, summary: 'Print help and exit 0.' },
    ],
    passthrough: true,
    subcommands: ['status', 'create', 'join', 'key', 'nodes', 'forget', 'rotate', 'leave', 'rename', 'groups', 'publish', 'accept'],
  },
  {
    name: 'webui',
    aliases: [],
    summary: 'Serve the browser operator surface from this daemon.',
    usage: 'goodvibes-daemon webui enable|disable|status|https [--bundle-dir <dir>] [--lan|--loopback] [--https [--certificate local-authority|own-files|lets-encrypt] [--domain <name>] [--cert-file <path> --key-file <path>]] [--https-tailscale] [--json]',
    detail: [
      'The web UI is a built bundle of static files served by the daemon\'s own',
      'control-plane listener, on the same origin as the API; so the URL to open is',
      'the control-plane one, not the declared web port.',
      '',
      '  enable [--bundle-dir <dir>]  serve the bundle at that directory; --json prints',
      '                               the receipt (url, alternateUrl, lines) as JSON',
      '  disable                      stop serving it; the bundle stays on disk, and a',
      '                               web.publicBaseUrl that is only this daemon\'s',
      '                               own address is cleared',
      '  status                       what is served, from where, and who can reach it',
      '  status --json                configured web.* binding for development clients,',
      '                               with serve and bundleDir (not proof that a',
      '                               listener is running)',
      '',
      '`enable` changes no network exposure on its own: a daemon bound to loopback',
      'keeps serving to this machine only. --lan binds every interface and turns',
      'controlPlane.enabled on so other devices are served, --loopback takes the',
      'binding back, and both are stated in the receipt.',
      '',
      'The secure address (Settings, Network & Devices, Secure address in every program) for',
      'scripts: `enable --lan --https` turns the https listener on beside the plain',
      'one; --certificate picks what it serves: local-authority (GoodVibes\' own,',
      'installed once on each phone from /lan-https), own-files (--cert-file and',
      '--key-file, checked before anything is written), or lets-encrypt (--domain;',
      'the daemon asks Let\'s Encrypt with the Cloudflare token it already has:',
      'cloudflare.apiTokenRef, CLOUDFLARE_API_TOKEN or the stored secret; no token',
      'is ever taken on the command line). `enable --lan --https-tailscale` publishes',
      'over Tailscale Serve using Tailscale\'s own HTTPS certificate. `https status`',
      'and `https off [--forget-certificate]` read and stop it.',
    ],
    flags: [],
    passthroughFlags: [
      { tokens: ['--https'], takesValue: false, summary: 'With enable --lan: also serve the web UI over https on your network.' },
      { tokens: ['--https-tailscale'], takesValue: false, summary: 'With enable --lan: publish the web UI over https via Tailscale Serve.' },
      { tokens: ['--certificate'], takesValue: true, summary: 'With --https: local-authority, own-files or lets-encrypt.' },
      { tokens: ['--domain'], takesValue: true, summary: 'With --certificate lets-encrypt: the name under a domain you own that phones open.' },
      { tokens: ['--cert-file'], takesValue: true, summary: 'With --certificate own-files: the certificate with its chain (PEM).' },
      { tokens: ['--key-file'], takesValue: true, summary: 'With --certificate own-files: its private key (PEM, no passphrase).' },
      { tokens: ['--forget-certificate'], takesValue: false, summary: 'With https off: remove GoodVibes\' own certificate authority too.' },
      { tokens: ['--bundle-dir'], takesValue: true, summary: 'The directory holding the built web UI.' },
      { tokens: ['--lan'], takesValue: false, summary: 'Bind every interface and serve other devices (controlPlane.enabled).' },
      { tokens: ['--loopback'], takesValue: false, summary: 'Take the binding back to this machine only.' },
      { tokens: ['--json'], takesValue: false, summary: 'Print the status binding or the enable receipt as JSON.' },
      { tokens: ['--help', '-h'], takesValue: false, summary: 'Print help and exit 0.' },
    ],
    passthrough: true,
    subcommands: ['enable', 'disable', 'status', 'https'],
    machineQueries: [WEBUI_BINDING_QUERY],
  },
  {
    name: 'listener',
    aliases: [],
    summary: 'Show the webhook listener\'s own token, for webhook senders.',
    usage: 'goodvibes-daemon listener token [--show] [--json]',
    detail: [
      'The webhook listener (danger.httpListener) accepts its own bearer token and',
      'refuses the operator token. The token is GOODVIBES_HTTP_TOKEN when the',
      'daemon\'s environment sets it, otherwise the one the daemon keeps in',
      'http-listener-token.json in the daemon home (created the first time it',
      'starts with the listener on).',
      '',
      '  token          whether the listener is on and where its token is',
      '  token --show   also print the token, to give a webhook sender',
      '',
      'It reads only: it creates no token and contacts no daemon.',
    ],
    flags: [],
    passthroughFlags: [
      { tokens: ['--show'], takesValue: false, summary: 'Print the token itself.' },
      { tokens: ['--json'], takesValue: false, summary: 'Print one JSON document instead of prose.' },
      { tokens: ['--help', '-h'], takesValue: false, summary: 'Print help and exit 0.' },
    ],
    passthrough: true,
    subcommands: ['token'],
  },
  {
    name: 'provision-wake-model',
    aliases: [],
    summary: 'Fetch any missing wake-word model files.',
    usage: 'goodvibes-daemon provision-wake-model',
    detail: [
      'Fetch the wake-word model files that are missing from the managed voice tree.',
      '',
      'The installer runs this on a binary it has just placed, and a daemon start',
      'retries it, so an install that happened offline heals on its own. A download',
      'that fails is reported and exits 0; a machine with no wake word still has a',
      'perfectly good daemon.',
    ],
    flags: [],
    passthroughFlags: [
      { tokens: ['--strict'], takesValue: false, summary: 'Exit nonzero when a download fails.' },
      { tokens: ['--help', '-h'], takesValue: false, summary: 'Print help and exit 0.' },
    ],
    passthrough: true,
    subcommands: [],
  },
  {
    name: 'completion',
    aliases: ['completions'],
    summary: 'Print a shell completion script.',
    usage: 'goodvibes-daemon completion bash|zsh|fish',
    detail: [
      'Print a completion script for the named shell on stdout. It completes this',
      'binary\'s commands, their sub-words and their flags, generated from the same',
      'catalog the parser and the help text use; so it cannot drift from what the',
      'binary accepts.',
      '',
      'Install it by writing it somewhere the shell reads, for example:',
      '  goodvibes-daemon completion bash > ~/.local/share/bash-completion/completions/goodvibes-daemon',
      '  goodvibes-daemon completion zsh  > ~/.zfunc/_goodvibes-daemon',
      '  goodvibes-daemon completion fish > ~/.config/fish/completions/goodvibes-daemon.fish',
    ],
    flags: [],
    passthrough: false,
    subcommands: ['bash', 'zsh', 'fish'],
  },
  {
    name: 'help',
    aliases: [],
    summary: 'Print help for the binary, or for one command.',
    usage: 'goodvibes-daemon help [command] [--json]',
    detail: [
      'With no argument, print the command list and the global options.',
      'With a command name, print that command\'s arguments, flags and behaviour.',
      'help --json (also --help --json) prints the versioned machine command catalog.',
      'The machine catalog is top-level only; it never starts or contacts a daemon.',
    ],
    flags: [JSON_FLAG],
    passthrough: false,
    subcommands: [],
  },
  {
    name: 'check-install-reader',
    aliases: [],
    summary: 'Check whether this release can read an installation’s saved data.',
    usage: 'goodvibes-daemon check-install-reader <installed-executable> | --describe',
    detail: ['Read the selected installation’s data-reader requirements without loading settings, starting services or changing files.',
      'The release installer invokes its verified staged binary before replacing installed programs.',
      '--describe reports the readers compiled into this binary for the native CI artifact producer.'],
    flags: [],
    passthroughFlags: [
      { tokens: ['--describe'], takesValue: false, summary: 'Report the readers compiled into this binary.' },
    ],
    passthrough: true,
    subcommands: [],
  },
  {
    name: 'version',
    aliases: [],
    summary: 'Print the version.',
    usage: 'goodvibes-daemon version',
    detail: ['Print the binary name and its version, and exit 0.'],
    flags: [],
    passthrough: false,
    subcommands: [],
  },
];

/**
 * The commands whose trailing arguments the parser hands over verbatim, because
 * they must be reachable with no runtime composed and with their own flag
 * vocabulary intact. Kept here so the vocabulary and
 * the dispatch order agree in one place.
 */
export const RAW_INTERCEPT_COMMANDS: readonly DaemonCommand[] = DAEMON_COMMANDS
  .filter((spec) => spec.passthrough)
  .map((spec) => spec.name);

/**
 * The flag record a parse starts from, every field at its empty value, so a
 * command's dispatcher reads only what its own catalog entry declares.
 */
function createDefaultFlags(): DaemonCliFlags {
  return {
    daemonHome: undefined,
    workingDir: undefined,
    help: false,
    version: false,
    json: false,
    yes: false,
    check: false,
    all: false,
    lan: false,
    provider: undefined,
    model: undefined,
    hostname: undefined,
    port: undefined,
    host: undefined,
    token: undefined,
    categories: [],
    allowWrite: false,
    allowDestructive: false,
    configOverrides: [],
    enableFeatures: [],
    disableFeatures: [],
  };
}

/**
 * `provider:model` names the provider inside the model id. A slash is not a
 * provider separator: ids such as `meta-llama/Llama-3.1-8B` carry one inside the
 * model name, so a slash-form id keeps the configured provider.
 *
 * Applied once, over the finished parse, rather than at the moment `--model`
 * is read: a `--provider` the operator typed explicitly always wins, and
 * deciding that after both flags have landed means it wins whichever order
 * they were typed in.
 */
function inferProviderFromModel(
  result: EngineParseResult<DaemonCommand, DaemonCliFlags>,
): EngineParseResult<DaemonCommand, DaemonCliFlags> {
  const { provider, model } = result.flags;
  if (provider !== undefined || model === undefined) return result;
  const separator = model.indexOf(':');
  const inferred = separator > 0 ? model.slice(0, separator) : undefined;
  // A slash before the colon is part of a model id (`meta-llama/x:free`), not a provider.
  if (inferred === undefined || inferred.includes('/')) return result;
  return { ...result, flags: { ...result.flags, provider: inferred } };
}

/**
 * This binary's vocabulary, as the shared engine reads it.
 *
 * `unmatchedFirstToken: 'reject'` is the rule this catalog exists to enforce:
 * an unmatched first word must never quietly become a positional under the
 * default command, because the default command here is "start serving" and
 * that is how `goodvibes-daemon install-servce` used to start a daemon.
 * `unresolvedCommandSentinel: 'help'` is what such a parse reports instead, so
 * the caller prints the refusal and the command list rather than serving.
 */
export const DAEMON_CLI_CATALOG: CliCatalog<DaemonCommand, DaemonCliFlagField, DaemonCliFlags> = {
  commands: DAEMON_COMMANDS,
  globalFlags: GLOBAL_FLAGS,
  rejectedFlags: REJECTED_TERMINAL_FLAGS,
  defaultCommand: 'serve',
  unmatchedFirstToken: 'reject',
  unresolvedCommandSentinel: 'help',
  createDefaultFlags,
  postProcess: inferProviderFromModel,
};

const SPECS_BY_NAME: ReadonlyMap<DaemonCommand, DaemonCommandSpec> = new Map(
  DAEMON_COMMANDS.map((spec) => [spec.name, spec]),
);

/** Every accepted spelling, lowercased, mapped to the command it names. */
export const DAEMON_COMMAND_ALIASES: Readonly<Record<string, DaemonCommand>> = Object.freeze(
  DAEMON_COMMANDS.reduce<Record<string, DaemonCommand>>((table, spec) => {
    table[spec.name] = spec.name;
    for (const alias of spec.aliases) table[alias] = spec.name;
    return table;
  }, {}),
);

export function daemonCommandSpec(command: DaemonCommand): DaemonCommandSpec {
  const spec = SPECS_BY_NAME.get(command);
  // Unreachable through the union, but a thrown error beats an undefined that
  // travels three frames before failing.
  if (!spec) throw new Error(`No catalog entry for command '${command}'`);
  return spec;
}

/** Resolve a raw argv word to a command, or undefined when it names none. */
export function resolveDaemonCommand(token: string): DaemonCommand | undefined {
  return resolveCatalogCommand(DAEMON_CLI_CATALOG, token);
}

export function isRawInterceptCommand(command: DaemonCommand): boolean {
  return daemonCommandSpec(command).passthrough;
}

/**
 * Every flag token in the catalog, with its arity.
 *
 * The engine needs this BEFORE it knows which command it is parsing: to find
 * the command word it has to skip over option values, and whether a token
 * takes a value is a property of the token. Every token that appears in more
 * than one command's flag list has the same kind in all of them, asserted by
 * a unit test rather than left as an assumption, so one table is honest.
 */
// Resolved on first use, not at module load: `catalogFlagArity` is an platform
// import, and the single-file compiler's nondeterministic module order could
// run this line before the platform module body exists, the binary then dies at
// load (the build-order lottery class fixed at runtime 2.0.13).
let allFlagArityCache: ReadonlyMap<string, CliFlagKind> | null = null;
export function allFlagArity(): ReadonlyMap<string, CliFlagKind> {
  allFlagArityCache ??= catalogFlagArity(DAEMON_CLI_CATALOG);
  return allFlagArityCache;
}

/** Flag specs a given command accepts: the global ones plus its own. */
export function flagsForCommand(command: DaemonCommand): readonly DaemonCommandFlagSpec[] {
  return catalogFlagsForCommand(DAEMON_CLI_CATALOG, command) as readonly DaemonCommandFlagSpec[];
}
