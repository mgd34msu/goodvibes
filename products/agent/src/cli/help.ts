import { productVersionFromModule } from '@goodvibes/engine/terminal-shell/cli-help';
import { normalizeHelpTopic as normalizeTopic } from '@goodvibes/engine/terminal-shell/cli-help';
import { renderDetailedCommandHelp, renderMostUsedHelp, renderUsageLine, COMMON_COMMAND_HELP, type TerminalCommandHelp } from '@goodvibes/engine/terminal-shell/cli-help';
import { join } from 'node:path';
import { CAPABILITY_CLI_HELP } from '@goodvibes/engine/terminal-shell/capability-cli-help';
import { VERSION } from '../version.ts';
import { describeSelfUpdate, readLastSelfUpdate } from '../runtime/self-update-receipt.ts';
// The install-kind module alone: `--version` must not load the runtime operations.
import { detectInstallKind } from '@goodvibes/engine/platform/platform/runtime/install-kind';

export const getPackageVersion = (): string => productVersionFromModule(import.meta.url, '@goodvibes/agent', VERSION);

/**
 * The version line, plus a plain statement when this binary replaced itself.
 *
 * `version` is where a person goes to find out which build they are holding, so
 * it is where "the build you installed is not the build running" has to be
 * said. Without it, a self-replacement was discoverable only as a stray
 * `.previous` file, which is how a verification round ended up measuring a
 * downloaded release instead of the binary it had just built.
 *
 * Reading is best-effort and takes the executable path as an argument: this
 * runs before any home directory, profile, or config is resolved, so the
 * receipt beside the executable is the only state it can consult.
 */
export function renderGoodVibesVersion(
  binary = 'goodvibes-agent',
  options: { readonly execPath?: string; readonly readReceipt?: typeof readLastSelfUpdate } = {},
): string {
  const line = `${binary} ${getPackageVersion()}`;
  const execPath = options.execPath ?? process.execPath;
  if (detectInstallKind(execPath) !== 'binary') return line;
  const receipt = (options.readReceipt ?? readLastSelfUpdate)(execPath);
  return receipt ? `${line}\n\n${describeSelfUpdate(receipt, execPath)}` : line;
}

export function renderGoodVibesHelp(binary = 'goodvibes-agent'): string {
  return [
    `Usage: ${binary} [OPTIONS] [PROMPT]`,
    `       ${binary} [OPTIONS] <COMMAND> [ARGS]`,
    '',
    ...renderMostUsedHelp(binary, 'Start the Agent in this folder', [[`${binary} setup`, 'Open the Agent on System, Setup']]),
    '',
    'Inside the TUI (Ctrl+G, then m, opens the menu of every place):',
    '  Work and agents (the menu) Your work, research runs and sources, work handed to the terminal app, your briefing',
    '  System (the menu)         Setup (every setup topic), health, updates, keys and this session',
    '  /model                    Choose provider and model',
    '  Memory and knowledge      Memory, your knowledge, what is known about you, templates, notes, personas (VIBE.md too),',
    '                            routines, drafts, saved artifacts, Agent homes and their starters (the menu, or /memory)',
    '  Tools and extensions      Your skills and skill bundles, presets, managed settings (the menu)',
    '  Automation (the menu)     Your schedules and their runs, triggers, CI watches and check-ins',
    '  /agents                   Your agents; hand build, fix or review work to the terminal app',
    '',
    'Scriptable mirrors:',
    '  find "<what you need>"     Find capabilities that do what you need',
    '  do <id> [--input k=v ...]  Run one capability by id through the daemon',
    '  run|exec [prompt]          Run non-interactively with text/json/stream-json output',
    '  status                     Print config, provider, auth, and setup posture',
    '  doctor                     Print status plus setup warnings',
    '  setup|onboarding [status|preflight]',
    '                             Open the Agent on System, Setup, or print setup status/preflight',
    '  models [provider]          List/use/pin selectable models and recent model history',
    '  providers                  List/inspect/use provider config/auth posture',
    '  profiles                   Manage isolated Agent profile homes',
    '  skills                     Manage local Agent skills and skill bundles',
    '  memory                     Manage Agent-owned durable memory records',
    '  ci                         Check connected-host CI status and manage standing CI watches',
    '  principals                 Manage the connected-host cross-channel principal identity registry',
    '  owner-profile              Read, trace, correct, and delete what the platform knows about you',
    '  channel-profiles           Manage per-channel model/provider/permission-mode defaults',
    '  workspaces                 Manage which workspaces get automatic checkpoints',
    '  browser                    Drive a real browser from the shell (status|provision|open <url>|read <url>)',
    '  plugin install|bundles ... Install a plugin from git or manage SHA-256-pinned capability bundles',
    '  remote discover [--json]   Discover SSH (~/.ssh/config), Tailscale, and cluster/daemon peers',
    "  relay                      Show the connected host's relay registration and pairing (status|pair)",
    "  fleet                      Review and resolve the connected host's best-of-N attempt groups",
    '  auth                       Inspect Agent auth posture and connection token state',
    '  compat                     Inspect connected-host compatibility and Agent Knowledge route readiness',
    '  knowledge                  Use isolated Agent Knowledge routes',
    '  ask|search                 Shortcuts for isolated Agent Knowledge ask/search',
    '  delegate                   Explicitly delegate build/fix/review work to GoodVibes TUI',
    '  subscription               Start/finish/logout provider subscription sessions',
    '  secrets                    List, set, link, delete, and test GoodVibes secret refs',
    '  sessions                   List, show, export, or resume saved sessions',
    '  tasks                      Inspect connected-host task summaries (submission is blocked)',
    '  ps                         List, inspect, stop, wait for, or clean daemon jobs',
    '  pair|qrcode                Mint a named device token on the connected host; print its link and QR code',
    '  bundle export|inspect|import',
    '                             Export/inspect bundles; import restores config only',
    '  import openclaw [path]     Migrate an OpenClaw workspace (dry-run default, --apply to write)',
    '  completion <shell>         Generate shell completion script',
    '  help [command]             Print this help or command-specific help',
    '  version                    Print version',
    '',
    'Options:',
    '  -m, --model <registryKey>       Override model. provider:model infers --provider',
    '      --provider <id>            Override provider',
    '      --agent-profile <name>     Use an isolated Agent profile home',
    '      --runtime-url <url>        Connected GoodVibes API root',
    '  -C, --cd <dir>                 Set working directory for this launch',
    '      --working-dir <dir>        Alias for --cd',
    '      --ssh <target>             Run file and exec tools on a remote SSH host ([user@]host[:port][:/dir])',
    '  -c, --config <key=value>       Override a config value for this launch',
    '      --enable <feature>         Enable a feature flag for this launch',
    '      --disable <feature>        Disable a feature flag for this launch',
    '  -p, --prompt <text>            Run a non-interactive prompt',
    '      --print                    Alias for non-interactive run mode',
    '  -o, --output <format>          text, json, or stream-json',
    '      --output-format <format>   Alias for --output',
    '      --json                     Alias for --output-format json',
    '      --no-alt-screen            Keep output in normal terminal scrollback',
    '      --inline                   Render inline on the main screen with native scrollback',
    '      --accessible               Screen-reader-friendly linear inline mode',
    '      --just-vibes               Work without interrupting you; anything that needs you is held for the end',
    '      --yolo                     Run actions without asking for this launch (sandbox, secrets, payment limits, and channel/hook guards still apply)',
    '  -r, --resume [id|latest]       Resume saved session when supported',
    '  -s, --session <id>             run: attach to a specific session',
    '      --continue                 run: continue the latest session',
    '      --yes                      Confirm a command that changes state',
    '      --port <n>, --hostname <h> pair, ps: endpoint (--host is an alias for --hostname)',
    '      --timeout <duration>       run: stop after this long (90, 90s, 5m, 1h); exits 124',
    '      --max-turns <n>            run: stop after n model answers that still ask for tools; exits 1',
    '      --omit-accumulated         run: with stream-json, leave `accumulated` out of STREAM_DELTA',
    '      --answer-permissions       run: with stream-json, read PERMISSION_ANSWER lines on stdin for owner prompts',
    '      --prompt-file <path>       run: read the prompt from a file; - reads it from standard input',
    '  -h, --help                    Print help',
    '  -v, --version                  Print version',
    '',
    'Examples:',
    `  ${binary}`,
    `  ${binary} --no-alt-screen`,
    `  ${binary} --cd ~/work/project --model openai:gpt-5.2`,
    `  ${binary} setup`,
    `  ${binary} setup status`,
    `  ${binary} status`,
    `  ${binary} --runtime-url http://127.0.0.1:3421 status`,
    `  ${binary} models current`,
    `  ${binary} models use openai:gpt-5.2`,
    `  ${binary} providers inspect openai`,
    `  ${binary} profiles create household --template household --yes`,
    `  ${binary} --agent-profile household`,
    `  ${binary} do personas.create --input name="Travel Planner" --input description="Plan trips" --input body="Compare options before booking"`,
    `  ${binary} skills create --name "Daily Brief" --description "Summarize operator state" --procedure "Review Agent Knowledge, work plans, approvals, and routines" --requires-env GOODVIBES_AGENT_TOKEN --requires-command gh --enabled`,
    `  ${binary} memory add fact "Prefers concise morning briefings" --scope project --tags preference`,
    `  ${binary} memory search "morning briefings"`,
    `  ${binary} do routines.promote --input routine=daily-operations-sweep --input how=cron --input when="0 9 * * *" --input tz=America/Chicago`,
    `  ${binary} ci status my-org/my-repo --ref main`,
    `  ${binary} ci watches create my-org/my-repo --ref main --delivery-channel slack:C123 --yes`,
    `  ${binary} principals resolve --channel slack --value U123`,
    `  ${binary} owner-profile read`,
    `  ${binary} owner-profile provenance commerce.shippingAddress`,
    `  ${binary} channel-profiles set slack --model openai:gpt-5.4 --permission-mode plan --yes`,
    `  ${binary} fleet attempts list`,
    `  ${binary} compat`,
    `  ${binary} knowledge status`,
    `  ${binary} knowledge ask "What is GoodVibes Agent?"`,
    `  ${binary} ask "What is GoodVibes Agent?"`,
    `  ${binary} search "release checklist"`,
    `  ${binary} delegate --review "fix the failing tests in ~/work/project"`,
    `  ${binary} subscription providers`,
    `  ${binary} subscription login openai start --open`,
    `  ${binary} pair`,
    `  ${binary} do routines.list`,
  ].join('\n');
}

type CommandHelp = TerminalCommandHelp;

export interface GoodVibesCommandHelpDescriptor {
  readonly command: string;
  readonly aliases: readonly string[];
  readonly summary: string;
  readonly usage: readonly string[];
  readonly subcommands: readonly string[];
  readonly examples: readonly string[];
}

const COMMAND_HELP: Record<string, CommandHelp> = {
  ...CAPABILITY_CLI_HELP,
  run: {
    usage: [
      'run [prompt] [--output text|json|stream-json]',
      'exec [prompt]',
      'run --intake-status|--intake-retry|--intake-resume|--intake-cancel',
      'run [prompt | --prompt-file <path>|-] [--timeout <duration>] [--max-turns <n>] [--omit-accumulated] [--answer-permissions]',
    ],
    summary:
      'Capture the exact original prompt through native daemon admission. Status is read-only; recovery reuses the saved input. Use -- before literal prompt tokens.',
    examples: ['run "summarize the current project"', 'run --output json "list risks"', 'exec --output stream-json "check runtime status"'],
  },
  setup: {
    usage: [
      'setup',
      'setup status',
      'setup preflight',
      'setup pair [--name <device-name>] --with-code   (your own device: type the sign-in code your signed-in web UI shows)',
      'setup unpair',
      'onboarding',
      'onboarding status',
      'onboarding preflight',
    ],
    summary: 'Start the Agent on the Setup tab of System, run unified setup preflight checks, or inspect whether setup has already been applied for this user.',
    examples: ['setup', 'setup status', 'setup preflight', 'setup pair --with-code', 'onboarding status', 'onboarding preflight'],
  },
  status: {
    usage: ['status', 'status --json', '--runtime-url http://127.0.0.1:3421 status'],
    summary: 'Print Agent config, provider, auth, connected-host state, and setup posture.',
    examples: ['status', 'status --json', '--runtime-url http://127.0.0.1:3421 status'],
  },
  doctor: {
    usage: ['doctor', 'doctor --json', 'doctor --strict', '--runtime-url http://127.0.0.1:3421 doctor'],
    summary: 'Print status plus actionable setup warnings with cause, impact, and next action. Exits 0 when the install is usable and 1 for a must-fix finding; --strict also exits 1 for a warning, for CI.',
    examples: ['doctor', 'doctor --json', '--runtime-url http://127.0.0.1:3421 doctor'],
  },
  providers: COMMON_COMMAND_HELP['providers'],
  profiles: {
    usage: [
      'profiles list',
      'profiles default',
      'profiles use <name> --yes',
      'profiles default clear --yes',
      'profiles templates',
      'profiles templates from-discovered <id> [--include-vibe] [--replace] --yes',
      'profiles create-from-discovered <name> --yes',
      'profiles templates export <id> <path> [--include-vibe] --yes',
      'profiles templates import <path> --yes',
      'profiles show <name>',
      'profiles create <name> [--template <id>] --yes',
      'profiles delete <name> --yes',
      '--agent-profile <name>',
    ],
    summary:
      'Create and inspect isolated Agent profile homes, with starter templates for household, research, travel, operations, personal productivity, and local imported starters. A profile changes Agent-local config, sessions, memory, personas, skills, routines, and setup paths without changing the connected GoodVibes host.',
    examples: [
      'profiles templates',
      'profiles create household --template household --yes',
      'profiles use household --yes',
      'profiles default',
      'profiles create-from-discovered research-desk --yes',
      'profiles templates from-discovered research-desk --yes',
      'profiles templates export research ./research-starter.json --yes',
      'profiles templates import ./research-starter.json --yes',
      '--agent-profile household status',
    ],
  },
  skills: {
    usage: [
      'skills list',
      'skills enabled',
      'skills active',
      'skills attention',
      'skills discover',
      'skills import-discovered <name> [--enabled] --yes',
      'skills search <query>',
      'skills show <id>',
      'skills create --name <name> --description <summary> --procedure <steps> [--tags a,b] [--triggers a,b] [--requires-env A,B] [--requires-command gh,jq] [--enabled]',
      'skills update <id> [--name <name>] [--description <summary>] [--procedure <steps>] [--tags a,b] [--triggers a,b] [--requires-env A,B] [--requires-command gh,jq]',
      'skills enable <id>',
      'skills disable <id>',
      'skills review <id>',
      'skills stale <id> <reason>',
      'skills delete <id> --yes',
      'skills bundle [list|enabled|attention|show|create|update|enable|disable|review|stale|delete]',
    ],
    summary: 'Manage reusable Agent-local procedures and skill bundles for the main conversation.',
    examples: [
      'skills list',
      'skills attention',
      'skills bundle attention',
      'skills discover',
      'skills import-discovered "Daily Brief" --enabled --yes',
      'skills create --name "Daily Brief" --description "Summarize operator state" --procedure "Review Agent Knowledge, work plans, approvals, and routines" --requires-env GOODVIBES_AGENT_TOKEN --requires-command gh --enabled',
      'skills bundle create --name "Ops Pack" --description "Daily operations bundle" --skills daily-brief --enabled',
      'skills delete daily-brief --yes',
    ],
  },
  memory: {
    usage: [
      'memory list [class] [--scope session|project|team] [--limit <n>]',
      'memory search <query> [--semantic] [--cls <class>] [--scope <scope>] [--limit <n>]',
      'memory add <class> <summary> [--scope <scope>] [--detail <text>] [--tags a,b] [--confidence <0-100>] [--review-state <state>] [--session <id>] [--turn <id>] [--task <id>] [--file <path>]',
      'memory show <id>',
      'memory edit <id> [--summary <text>] [--detail <text>] [--tags a,b] [--scope <scope>] --yes',
      'memory queue [limit]',
      'memory review <id> <fresh|reviewed|stale|contradicted> [--confidence <0-100>] [--by <name>] [--reason <text>]',
      'memory stale <id> <reason>',
      'memory contradict <id> <reason>',
      'memory promote <id> <session|project|team> --yes',
      'memory link <fromId> <toId> <relation> --yes',
      'memory delete <id> --yes',
      'memory export <path> [--scope <scope>] [--cls <class>] --yes',
      'memory import <path> --yes',
      'memory handoff-inspect <path>',
      'memory vector [status|doctor|rebuild]',
    ],
    summary:
      'Manage Agent-owned durable memory. This uses the Agent memory store only; it never falls back to default knowledge or non-Agent knowledge segments.',
    examples: [
      'memory list',
      'memory add fact "Prefers concise morning briefings" --scope project --tags preference',
      'memory search "morning briefings"',
      'memory review mem-1 reviewed --confidence 92',
      'memory export ./agent-memory.json --scope project --yes',
      'memory delete mem-1 --yes',
    ],
  },
  models: COMMON_COMMAND_HELP['models'],
  ci: {
    usage: [
      'ci status <repo> [--ref <ref>] [--pr <number>]',
      'ci watches list',
      'ci watches create <repo> --delivery-channel <channel> [--ref <ref>] [--pr <number>] [--trigger-fix-session] --yes',
      'ci watches delete <watchId> --yes',
      'ci watches run <watchId>',
    ],
    summary:
      'Check per-job CI status on the connected host and manage standing CI watches. Status is always rendered per job (name, status, conclusion), never collapsed to a single rollup.',
    examples: [
      'ci status my-org/my-repo --ref main',
      'ci status my-org/my-repo --pr 42',
      'ci watches list',
      'ci watches create my-org/my-repo --ref main --delivery-channel slack:C123 --yes',
      'ci watches run watch-123',
      'ci watches delete watch-123 --yes',
    ],
  },
  principals: {
    usage: [
      'principals list',
      'principals get <id>',
      'principals create --name <name> --kind <user|bot|service|token> [--identity channel:value,channel:value] --yes',
      'principals update <id> [--name <name>] [--kind <kind>] [--identity channel:value,channel:value|--clear-identities] --yes',
      'principals delete <id> --yes',
      'principals resolve --channel <channel> --value <value>',
    ],
    summary:
      'Manage the connected-host cross-channel principal identity registry, mapping channel-specific sender identities (a Slack user id, an email address, a phone number) onto one named principal. resolve reports known: false rather than asserting a match when no identity is mapped.',
    examples: [
      'principals list',
      'principals create --name "Mike Davis" --kind user --identity slack:U123,email:mike@example.com --yes',
      'principals resolve --channel slack --value U123',
      'principals delete principal-1 --yes',
    ],
  },
  'owner-profile': {
    usage: [
      'owner-profile read',
      'owner-profile get <fieldId>',
      'owner-profile person <name>',
      'owner-profile provenance <fieldId>',
      'owner-profile set <fieldId> <value> [--said "<your words>"] --yes',
      'owner-profile note --section <section> --text "<the line>" [--said "<your words>"] --yes',
      'owner-profile undo <fieldId> --yes',
      'owner-profile forget <fieldId> --yes',
      'owner-profile forget --section <section> --text "<the line, exactly>" --yes',
      'owner-profile status',
    ],
    summary:
      'Read, trace, correct, and delete the owner profile the daemon keeps: one Markdown file holding your name, contact, location, commerce, preferences, people, places, work, and notes. read prints the whole document with the provenance suffix on every learned line; get prints one field; person prints one person by name; provenance answers "where did you get that" for one field, including the values it superseded; set supersedes a field and keeps the old one; undo puts the previous value back; note adds a line to a prose section; forget deletes a line and its kept history, and reports that a field was not there rather than reporting success; a prose line is named by its section and exact text, never by position, because you edit this file yourself and a position from an earlier read can point at a different line by now; status prints load state, path, counts, and any field whose value did not parse: never values. On a terminal read lists the People section; when stdout is captured (a pipe, or a model driving a shell tool) it only counts the people.',
    examples: [
      'owner-profile read',
      'owner-profile provenance commerce.shippingAddress',
      'owner-profile person Sarah',
      'owner-profile undo location.timezone --yes',
      'owner-profile set location.timezone America/Detroit --yes',
      'owner-profile forget contact.phone --yes',
      'owner-profile status',
    ],
  },
  'channel-profiles': {
    usage: [
      'channel-profiles list',
      'channel-profiles get <surfaceKind> [--channel-id <id>]',
      'channel-profiles set <surfaceKind> [--channel-id <id>] [--model <model>] [--provider <provider>] [--permission-mode <ask-me|jev-decides|just-vibes|yolo|plan>] --yes',
      'channel-profiles delete <surfaceKind> [--channel-id <id>] --yes',
    ],
    summary: 'Manage per-channel default model, provider, and permission-mode bindings applied to sessions that channel originates.',
    examples: [
      'channel-profiles list',
      'channel-profiles set slack --model openai:gpt-5.4 --permission-mode plan --yes',
      'channel-profiles get slack',
      'channel-profiles delete slack --yes',
    ],
  },
  workspaces: {
    usage: ['workspaces list', 'workspaces register [path] [--label <label>] --yes', 'workspaces unregister [path] --yes'],
    summary:
      'Manage the registered-workspace list that gates automatic (turn-end/lifecycle) checkpoints. A workspace not in this list gets no automatic checkpoints; path defaults to the current working directory.',
    examples: [
      'workspaces list',
      'workspaces register --yes',
      'workspaces register /home/mike/Projects/goodvibes-agent --label agent --yes',
      'workspaces unregister --yes',
    ],
  },
  browser: {
    usage: ['browser status', 'browser provision [--repair]', 'browser open <url> [--visible]', 'browser read <url> [--visible]'],
    summary:
      'Drive a real browser from the shell, through the same tool the model calls. `status` reports whether the driver and browser are present and, when they are not, exactly what is missing and what to do; `provision` performs the one-act setup with every step visible; `open` and `read` prove the whole path on a real page without needing a model, a provider, or an API key.',
    examples: ['browser status', 'browser provision', 'browser open https://example.com', 'browser read https://example.com'],
  },
  plugin: {
    usage: [
      'plugin install git:<url>[@ref] [--yes]',
      'plugin bundles browse <index-url-or-file>',
      'plugin bundles install <ref> --sha256 <pin> [--ref <git-ref>] [--yes]',
      'plugin bundles uninstall <id>',
      'plugin bundles list',
    ],
    summary:
      'Install a plugin from a git repository (`plugin install git:<url>[@ref] [--yes]`; previews what would be installed without --yes), or browse a governed marketplace index, install a SHA-256-pinned capability bundle, remove one, or list the installed ones. A bundle install is never unpinned: a missing or mismatched --sha256 is refused, not overridable. Without --yes, bundle install prints the activation plan (granted, withheld and quarantined capabilities) and changes nothing; with --yes it installs that plan and writes the receipt the plugin loader enforces. "Set what it may do" on the Plugins tab of Tools and extensions sets what an installed plugin may register.',
    examples: [
      'plugin install git:https://github.com/org/my-plugin@v1.0.0 --yes',
      'plugin bundles browse ./marketplace-index.json',
      'plugin bundles install ./bundle.json --sha256 <64-hex>',
      'plugin bundles install ./bundle.json --sha256 <64-hex> --yes',
      'plugin bundles list',
    ],
  },
  relay: {
    usage: ['relay status', 'relay pair [name]', 'relay codes', 'relay revoke <id>'],
    summary:
      "Ask the connected GoodVibes host for its live relay registration (status) and mint the pairing payload one device scans to reach it through the relay (pair: relay URL, rendezvous id, the daemon's public key and a relay code for that device alone, labelled with the name). codes lists the devices' relay codes; revoke cuts one device off the relay at its next request while every other keeps working. The host holds the relay identity; status also shows this Agent's imported relay.* settings and the relay-connect feature flag.",
    examples: ['relay status', 'relay pair "Mike\'s phone"', 'relay codes', 'relay revoke rc_1a2b3c4d5e6f'],
  },
  fleet: {
    usage: [
      'fleet attempts list [--workstream <workstreamId>]',
      'fleet attempts pick <groupId> <winnerItemId> --yes',
      'fleet attempts judge <groupId>',
    ],
    summary:
      "Review and resolve the best-of-N attempt groups held by the connected host's running contracts (a connected-host call; groups of contracts an open Agent is running are reviewed in that Agent): siblings that ran in isolated worktrees and are held for a winner pick instead of auto-merging. judge runs the optional judge model and PROPOSES a winner (clearly labeled as a model proposal, never an auto-decision); pick is the confirm-gated action that actually merges the winner and cleans losing worktrees.",
    examples: [
      'fleet attempts list',
      'fleet attempts list --workstream workstream-1',
      'fleet attempts judge group-1',
      'fleet attempts pick group-1 item-2 --yes',
    ],
  },
  auth: {
    usage: ['auth', 'auth status', 'auth review', 'auth users', 'auth sessions'],
    summary: 'Inspect Agent auth posture and connection token state. Runtime user/session administration stays outside Agent.',
    examples: ['auth', 'auth status', 'auth users'],
  },
  compat: {
    usage: ['compat', 'compat --json'],
    summary: 'Inspect connected-host compatibility and Agent-specific knowledge route readiness.',
    examples: ['compat', 'compat --json'],
  },
  knowledge: {
    usage: [
      'knowledge status',
      'knowledge ask <question> [--limit <n>] [--mode concise|standard|detailed]',
      'knowledge search <query> [--limit <n>]',
      'knowledge list [--kind sources|nodes|issues] [--limit <n>]',
      'knowledge get <id>',
      'knowledge map [query] [--limit <n>]',
      'knowledge connectors [connectorId|doctor <connectorId>]',
      'knowledge ingest-url <url> [--title <title>] [--tags a,b] --yes',
      'knowledge ingest-file <path> [--title <title>] [--tags a,b] --yes',
      'knowledge ingest-artifact <artifactId> [--title <title>] [--tags a,b] --yes',
      'knowledge ingest-connector <connectorId> [--input <json-or-text>|--path <path>|--content <text>] --yes',
      'knowledge import-urls <path> --yes',
      'knowledge import-bookmarks <path> --yes',
      'knowledge import-browser-history [--browsers chrome,firefox] [--sources history,bookmark] --yes',
      'knowledge reindex --yes',
    ],
    summary: 'Call isolated Agent Knowledge routes under /api/goodvibes-agent/knowledge. No default knowledge or non-Agent fallback.',
    examples: [
      'knowledge status',
      'knowledge ask "What is GoodVibes Agent?"',
      'knowledge search "release checklist"',
      'knowledge list --kind sources',
      'knowledge connectors',
      'knowledge connectors doctor url',
      'knowledge ingest-url https://example.com/page --title "Reference" --yes',
      'knowledge ingest-file ./docs/guide.md --title "Guide" --yes',
      'knowledge ingest-artifact artifact-123 --title "Reviewed Export" --yes',
      'knowledge ingest-connector url --input https://example.com/reference --yes',
      'knowledge import-urls ~/agent-links.txt --yes',
      'knowledge import-browser-history --browsers chrome,firefox --sources history,bookmark --yes',
    ],
  },
  ask: {
    usage: ['ask <question> [--limit <n>] [--mode concise|standard|detailed]'],
    summary: 'Shortcut for isolated Agent Knowledge ask. This never queries default knowledge or non-Agent knowledge.',
    examples: ['ask "What is GoodVibes Agent?"', 'ask "release checklist" --mode concise'],
  },
  search: {
    usage: ['search <query> [--limit <n>]'],
    summary: 'Shortcut for isolated Agent Knowledge search. This never queries default knowledge or non-Agent knowledge.',
    examples: ['search "release checklist"', 'search "operator workspace" --limit 5'],
  },
  delegate: {
    usage: ['delegate [--review] <build/fix/review task>'],
    summary: 'Create one shared-session task request for GoodVibes TUI. Delegated review is requested with --review.',
    examples: ['delegate "fix the failing tests in this repo"', 'delegate --review "implement the settings screen and review it"'],
  },
  subscription: {
    usage: [
      'subscription list',
      'subscription providers',
      'subscription inspect <provider>',
      'subscription login <provider> start [--open]',
      'subscription login <provider> finish <code-or-url>',
      'subscription refresh <provider>',
      'subscription logout <provider>',
    ],
    summary: 'Manage OAuth/subscription-backed provider sessions such as OpenAI subscription access.',
    examples: ['subscription providers', 'subscription login openai start --open', 'subscription inspect openai'],
  },
  secrets: COMMON_COMMAND_HELP['secrets'],
  sessions: {
    usage: ['sessions list', 'sessions show <id|name>', 'sessions export <id|name> [path]', 'sessions resume <id|name>'],
    summary: 'List, inspect, export, or resume saved Agent terminal sessions.',
    examples: ['sessions list', 'sessions show latest-session', 'sessions export abc123 session.json'],
  },
  tasks: {
    usage: ['tasks list', 'tasks show <taskId>'],
    summary:
      'Inspect connected-host task summaries. Agent blocks host-owned task submission; use run for one-shot work or delegate for explicit build/fix/review handoff.',
    examples: ['tasks list', 'tasks show task-123', 'run "check provider readiness"', 'delegate "fix the failing tests"'],
  },
  ps: {
    usage: [
      'ps [list] [--all|-a] [--flat] [--wide|-w] [-q|--quiet] [--orphaned] [--hung|--stalled] [--project <dir>] [--kind <kind>] [--machine <host>] [--sort elapsed|cost|state|id] [--watch [seconds]] [--host <host>] [--port <port>] [--json]',
      'ps inspect <id-or-prefix> [--host <host>] [--port <port>] [--json]',
      'ps stop <id-or-prefix...> [--no-cascade] [--host <host>] [--port <port>] [--json]',
      'ps clean [--dry-run] [--orphaned] [--hung|--stalled] [--stalled-for <dur>] [--project <dir>] [--kind <kind>] [--include-detached] [--host <host>] [--port <port>] [--json]',
      'ps wait <id-or-prefix> [--timeout <dur>] [--host <host>] [--port <port>] [--json]',
    ],
    summary:
      'List, inspect, stop, wait for, or clean jobs running on the connected GoodVibes daemon (agents, contracts, workflows, schedules, watchers, background processes) with client-origin provenance. Never auto-starts a stopped daemon.',
    subcommands: ['list', 'inspect', 'stop', 'clean', 'wait'],
    examples: [
      'ps',
      'ps --wide --all',
      'ps --orphaned -q',
      'ps inspect agent-1234',
      'ps stop agent-1234',
      'ps clean --dry-run',
      'ps wait contract-1234 --timeout 5m',
    ],
  },
  bundle: {
    usage: ['bundle export [path]', 'bundle inspect <path>', 'bundle import <path> [--include-security] [--yes]'],
    summary: 'Export, inspect, or import a support bundle; the connected host writes and reads it for the Agent. Import applies only the config values: it refuses a bundle from another product or format version, checks every value before changing any, holds back security settings unless --include-security is given, and without --yes says what it would change and changes nothing (exit 2); other sections are inspected but never imported.',
    examples: ['bundle export goodvibes-agent-bundle.json', 'bundle inspect goodvibes-agent-bundle.json'],
  },
  pair: COMMON_COMMAND_HELP['pair'],
  remote: {
    usage: ['remote discover [--json]'],
    summary: 'Discover SSH (~/.ssh/config), Tailscale, and cluster/daemon peer nodes reachable with --ssh <target>.',
    examples: ['remote discover', 'remote discover --json'],
  },
  import: {
    usage: ['import openclaw [path] [--apply] [--apply-permissions]'],
    summary:
      'Migrate an OpenClaw workspace into the Agent registries. Dry-run is the default; it prints the personas, memory records, skills, and permission allowlist categories that would be created, plus any skipped files with reasons. Re-run with --apply to write the memory records (to the connected host store when it answers, else to this machine), personas and skills; records already imported are reported as unchanged. Permission categories are granted only with --apply-permissions: each pre-allows every tool in the category for this Agent profile, so the output lists what each grant covers and the /settings reset commands that undo it. Reads ~/.openclaw by default, or a supplied path.',
    examples: ['import openclaw', 'import openclaw ~/.openclaw', 'import openclaw ~/.openclaw --apply', 'import openclaw ~/.openclaw --apply --apply-permissions'],
  },
  completion: COMMON_COMMAND_HELP['completion'],
  help: {
    usage: ['help [command]'],
    summary: 'Print the command list and options, or one command\'s help.',
    examples: ['help', 'help run'],
  },
  version: {
    usage: ['version'],
    summary: 'Print the version.',
    examples: ['version'],
  },
};

const HELP_ALIASES: Record<string, string> = {
  plugins: 'plugin',
  exec: 'run',
  e: 'run',
  onboarding: 'setup',
  compatibility: 'compat',
  provider: 'providers',
  model: 'models',
  profile: 'profiles',
  skill: 'skills',
  'agent-skills': 'skills',
  memories: 'memory',
  principal: 'principals',
  'owner-profiles': 'owner-profile',
  'about-me': 'owner-profile',
  'channel-profile': 'channel-profiles',
  workspace: 'workspaces',
  fleets: 'fleet',
  know: 'knowledge',
  kb: 'knowledge',
  build: 'delegate',
  subscriptions: 'subscription',
  secret: 'secrets',
  session: 'sessions',
  task: 'tasks',
  bundles: 'bundle',
  qrcode: 'pair',
  qr: 'pair',
  migrate: 'import',
  completions: 'completion',
};

export function listGoodVibesHelpTopics(): readonly string[] {
  return Object.keys(COMMAND_HELP).sort();
}

const normalizeHelpTopic = (topic: string) => normalizeTopic(topic, HELP_ALIASES);

export function hasGoodVibesCommandHelp(topic: string): boolean {
  return Object.hasOwn(COMMAND_HELP, normalizeHelpTopic(topic));
}

export function describeGoodVibesCommandHelp(topic: string): GoodVibesCommandHelpDescriptor | null {
  const normalized = normalizeHelpTopic(topic);
  const help = Object.hasOwn(COMMAND_HELP, normalized) ? COMMAND_HELP[normalized] : undefined;
  if (!help) return null;
  return {
    command: normalized,
    aliases: Object.entries(HELP_ALIASES)
      .filter(([, target]) => target === normalized)
      .map(([alias]) => alias)
      .sort(),
    summary: help.summary,
    usage: help.usage,
    subcommands: help.subcommands ?? [],
    examples: help.examples ?? [],
  };
}

/** The one usage line a usage error shows: the named command's, or the program's when the line named none. */
export function renderGoodVibesUsageLine(cli: { readonly command: string; readonly rawCommand?: string | undefined }, binary = 'goodvibes-agent'): string {
  const normalized = cli.rawCommand === undefined && cli.command === 'tui' ? undefined : normalizeHelpTopic(cli.command);
  const help = normalized !== undefined && Object.hasOwn(COMMAND_HELP, normalized) ? COMMAND_HELP[normalized] : undefined;
  return renderUsageLine(normalized, help, binary);
}

export function renderGoodVibesCommandHelp(topic: string, binary = 'goodvibes-agent'): string {
  const normalized = normalizeHelpTopic(topic);
  const help = Object.hasOwn(COMMAND_HELP, normalized) ? COMMAND_HELP[normalized] : undefined;
  return renderDetailedCommandHelp(topic, normalized, help, binary, 'GoodVibes Agent', renderGoodVibesHelp);
}
