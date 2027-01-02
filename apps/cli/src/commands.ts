import { statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  approvalChoices,
  approvedText,
  commitDoneLine,
  commitRunLine,
  COMMIT_NOT_BEGUN,
  describeKept,
  describeWayBack,
  foundText,
  heldLevelText,
  isInIndex,
  isUnknownMethod,
  listedChats,
  listTemplates,
  lookForUpdate,
  nameOfProgram,
  newIdempotencyKey,
  limitedLine,
  ofThisChat,
  parseContractCriteria,
  projectPlace,
  readWholeList,
  ruleLine,
  savedRuleNotice,
  searchChats,
  sendToChannel,
  stateWords,
  StoppedWaitingError,
  storeKeys,
  takeTypedModel,
  unofferedApprovalText,
  versionLine,
  whyNotDone,
  type GoodVibesClient,
  type KeptAnswer,
  type LevelPicked,
  type ProgramRpcCall,
  type RestoreAnswer,
  type SavedRule,
  type SavedRules,
} from '@goodvibes/client-runtime';
import { agentsNow } from '@goodvibes/client-runtime/agent-list';
import { HostNotPairedError, hostToPair } from '@goodvibes/client-runtime/hosts';
import type { TailscaleState } from '@goodvibes/client-runtime/tailscale';
import { failedAtTheEnd } from '@goodvibes/client-runtime/turn-failure';
import {
  type ApprovalRecord,
  type ApprovalScope,
  AUTONOMY_LEVELS,
  AUTONOMY_LEVEL_SPECS,
  type CommitResult,
  type DeletedKey,
  deletedKeyNote,
  DRIVER_IDS,
  DATE_LANGUAGE,
  eachListPage,
  hookTimeoutOf,
  isAtWork,
  listedKeysNotes,
  mcpServerAfterCallsLine,
  parseAutonomyLevel,
  PERMISSION_MODES,
  getAutonomyLevelSpec,
  permissionModeToAutonomyLevel,
  providerStandingLine,
  REASONING_CHOICES,
  isAskedFor,
  isWrittenByUser,
  shownMessage,
  splitCommandLine,
  toBranchName,
  toolCountText,
  type AutonomyLevel,
  type CheckpointRecord,
  type DriverId,
  type ListedHook,
  type ListedKeys,
  type MessageRecord,
  type PermissionMode,
  type ProgramRef,
  type ProviderStanding,
  type ScheduleList,
  type SessionRecord,
  type StageResult,
  withOtherText,
  worktreeName,
  type WorktreeLoss,
} from '@goodvibes/contracts';
import { USAGE_PERIODS } from '@goodvibes/contracts/usage';
import { isGitDir } from '@goodvibes/sandbox';
import { commitAndKeep } from './pending-commits.ts';
import { CLI_VERSION } from './cli/version.ts';
import { isDisallowedSshDriverSetting } from './cli-daemon-bootstrap.ts';
import {
  CliMultiHostController,
  formatCliHostList,
  loadSavedHostProfiles,
  savedHostsProblem,
  type CliHostsListResult,
  type CliHostSwitchResult,
  type SavedHostProfile,
} from './cli-hosts.ts';
import { readKnowledge } from './knowledge-entries.ts';
import { hasCommand, keepOrSay, SWITCHED_OFF } from './restricted-connection.ts';
import {
  acpAgentLines,
  askedRunLines,
  changedLine,
  changedSkillLine,
  channelLines,
  endedRunLines,
  foundSkillsLine,
  hookLines,
  knowledgeLines,
  machineForTaskLine,
  machineLines,
  memoryLines,
  pageLines,
  scheduleLines,
  sentLine,
  skillLines,
  sshHostLines,
  startedRunLine,
  tailscaleDeviceLines,
  tailscaleLine,
  withProject,
  workflowLines,
  workflowRunLines,
  type AcpAgentsAnswer,
  type ChangedSkill,
  type ListedChannel,
  type ListedMachine,
  type ListedMemory,
  type ListedRun,
  type ListedSshHost,
  type ListedWorkflow,
  type OpenPage,
  type SkillList,
  type TailscaleDevice,
} from './module-list-text.ts';
import { mcpImportText, mcpRemovalText, mcpServerListText, type ListedMcpServer, type McpImport, type McpRemoval } from './mcp-server-lines.ts';
import { moduleMark, moduleText, type ListedModule } from './module-list.ts';
import {
  reloadedPluginsLine,
  runPluginsSlashCommand,
  summarizePluginsReloadResponse,
} from './plugin-command.ts';
import { runPanelsSlashCommand } from './plugin-ui-events.ts';
import {
  canSignInTo,
  namedProgram,
  programLoginName,
  signInToProgramInLines,
  signInToSubscriptionInLines,
  SUBSCRIPTION_LOGINS,
  type LineTerminal,
} from './program-login.ts';
import { effortItems, setSessionEffort } from './program-models.ts';
import { keyedProvider, setUpProviderInLines, storeForProvider } from './provider-key.ts';
import { saveHostHere } from './saved-hosts.ts';
import { sendMessage, type MessageHooks, type OutgoingMessage } from './send-message.ts';
import { inStartFolder, isOnThisComputer } from './session-folder.ts';
import { storedSettingLine, type StoredSetting } from './stored-setting-line.ts';
import { waitForWorkflowRunCompletion } from './subcommands.ts';
import { wholeTurn, type TakenBackMessage, type TakenBackMessages } from './undone-messages.ts';
import { sanitizeDisplayText, stripAllAnsi, stripLongText } from './tui/ansi-sanitize.ts';
import { listChangedFiles, readChangesAsText } from './tui/git-changes.ts';
import { writeUntoldEnd, writeUpdate } from './tui/goodvibes-update.ts';
import { renderAgentCockpitPane } from './tui/renderer.ts';
import {
  CHANGES_OVER_SSH,
  CHAT_OVER_SSH,
  CHECKPOINTS_OVER_SSH,
  DELEGATE_OVER_SSH,
  HOST_OVER_SSH,
  MCP_OVER_SSH,
  MODULE_SWITCH_OVER_SSH,
  PLUGINS_OVER_SSH,
  PROGRAM_OVER_SSH,
  readSignInProvider,
  whyNoSuchName,
  WORKTREES_OVER_SSH,
} from './tui/settings-toggles.ts';
import { copyToClipboard, formatCopyReceipt } from './tui/selection-clipboard.ts';
import { getAllTuiThemes, TUI_THEME_IDS, type TuiThemePalette } from './tui/themes.ts';
import {
  checkpointsOf,
  formatCheckpointLine,
  formatLeftAlone,
  formatMultiRepoCheckpointList,
  formatUndoSummary,
  runTreeSlashCommand,
  takenBack,
  type UndoRewindResult,
} from './tree-and-checkpoints.ts';
import type { CommandView } from './shell-command-runner.ts';
import { titleAndText, typedAfter, typedPath, wordsWithQuotes, type TypedLine } from './command-arguments.ts';
import { usageAsText, usagePeriodOf } from './usage-text.ts';

const DELEGATE_USAGE = '/delegate [--node <machine>] [--capability <cap>...] [--fallback-local | --no-fallback-local] <title> :: <prompt>';

export type SlashCommandCategory = 'session' | 'model' | 'permissions' | 'fleet' | 'workspace' | 'modules' | 'system';

/** Essential daily-driver slash commands surfaced in `/help` and top-level autocomplete; all other actions live in the interactive Command Palette (`Ctrl+K` / `/menu`). */
export const CORE_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  'help',
  'menu',
  'new',
  'clear',
  'model',
  'driver',
  'autonomy',
  'mode',
  'diff',
  'undo',
  'redo',
  'compact',
  'fleet',
  'settings',
  'quit',
]);

/** Canonical set of slash commands that expect arguments (palette selection prefills `/<cmd> ` instead of executing argumentless). */
export const PARAMETERIZED_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  'driver',
  'mode',
  'effort',
  'switch',
  'rename',
  'rewind',
  'steer',
  'queue',
  'search',
  'delegate',
  'approve',
  'deny',
  'rollback',
  'secret',
  'login',
]);

export type ResourceInspectorModalKind =
  | 'memory'
  | 'knowledge'
  | 'skills'
  | 'hooks'
  | 'workflows'
  | 'schedules'
  | 'channels'
  | 'templates'
  | 'browser'
  | 'worktrees'
  | 'work'
  | 'checkpoints';

export type WorkspaceModalKind =
  | 'context'
  | 'compaction'
  | 'changes'
  | 'bookmarks'
  | 'mcp'
  | 'model'
  | 'providers'
  | 'drivers'
  | 'program-accounts'
  | 'permissions'
  | 'effort'
  | 'speech-language'
  | 'speech'
  | 'keys'
  | 'setup'
  | 'settings'
  | 'autonomy'
  | 'theme'
  | 'sessions'
  | 'import'
  | 'modules'
  | 'plugins'
  | 'panels'
  | 'hosts'
  | 'mail'
  | 'calendar'
  | 'dates'
  | 'check-ins'
  /** Its chat, or what sets it up. */
  | 'assistant'
  | 'assistant-list'
  | 'assistant-settings'
  | 'watched-checks'
  | 'saved-links'
  | 'about-you'
  | 'profile'
  | 'home'
  | 'purchases'
  | 'ssh'
  | 'cluster'
  | 'forges'
  | 'jira'
  | 'linear'
  | 'board'
  | 'proposals'
  | 'triggers'
  | 'remote'
  | 'linked'
  | 'chat-handover'
  | 'rooms'
  | 'projects'
  | 'tailscale'
  | 'cloudflare'
  | 'measurements'
  | 'diagnostics'
  | 'outbox'
  | 'copied-home'
  | 'queue'
  | 'fleet'
  | 'usage'
  | 'help'
  | ResourceInspectorModalKind;

export interface WorkspaceModalOptions {
  /** The model is chosen for new chats and agents, not for this chat. */
  readonly isForNew?: boolean | undefined;
  readonly initialQuery?: string | undefined;
  readonly initialTab?: string | undefined;
  readonly autoConfigure?: boolean | undefined;
  /**
   * The provider that is looked for is the one of a chat's model. It is opened when it is a connection of one's own or
   * needs more than a key; the others are only shown, and one that is gone can be added again.
   */
  readonly opensConnection?: boolean | undefined;
  /** A program whose sign-in starts with the screen. */
  readonly signInTo?: ProgramRef | undefined;
}

export interface SlashCommandContext extends TypedLine {
  readonly client: GoodVibesClient;
  /** Where a message may wait for a connection. Without them a command waits itself. */
  readonly messageHooks?: MessageHooks | undefined;
  readonly sessionId: string;
  /** The project and the folder of the session, which can be others than those the window was started in. */
  readonly projectId: string;
  readonly cwd: string;
  /** The folder in the project that a new session starts in, when it is not the project's own. */
  readonly startIn?: string | undefined;
  readonly dataDir?: string | undefined;
  readonly sshActive?: boolean | undefined;
  readonly nextCheckpointNum: () => number;
  readonly write: (text: string) => void;
  readonly toggleAgentPane: () => boolean;
  readonly setSessionId: (id: string) => void;
  readonly getTheme?: (() => TuiThemePalette) | undefined;
  readonly setTheme: (themeId: string) => void;
  readonly onModeChanged?: ((mode: PermissionMode) => Promise<void> | void) | undefined;
  readonly onAutonomyChanged?: ((level: AutonomyLevel, mode: PermissionMode) => Promise<void> | void) | undefined;
  readonly openPalette?: (() => Promise<void>) | undefined;
  readonly openWorkspaceModal?: ((kind: WorkspaceModalKind, opts?: WorkspaceModalOptions) => Promise<void> | void) | undefined;
  /** Shows a command that runs outside of GoodVibes while it runs, and stops it. Without it, only its output is written. */
  readonly commandView?: CommandView | undefined;
  /** Where the terminal has no screens. */
  readonly lines?: LineTerminal | undefined;
  readonly clearScreen?: (() => void) | undefined;
  /** For a command that says itself which messages the chat shows from now on: it isn't said a second time while `change` runs. */
  readonly sayingItself?: (<T>(change: () => Promise<T>) => Promise<T>) | undefined;
  /** What `/undo` took out of the chats, for `/redo`. */
  readonly takenBack?: TakenBackMessages | undefined;
  /** Keeps a message for this chat until it has arrived. Sent with these hooks, it is where messages are written when it can't be. */
  readonly holdMessage?: ((message: TakenBackMessage) => MessageHooks) | undefined;
  readonly onPluginsReloaded?: (() => Promise<void> | void) | undefined;
  readonly listHosts?: (() => Promise<CliHostsListResult>) | undefined;
  readonly switchHost?: ((target: string) => Promise<CliHostSwitchResult>) | undefined;
  readonly refreshStatus?: () => void;
  /** With a screen of its own the app shows `note` once that is closed. */
  readonly exit: (note?: string) => void;
  /** Ends when the app is closed while the command still runs. */
  readonly untilClosed?: Promise<void> | undefined;
}

export interface SlashCommandDef {
  readonly name: string;
  readonly aliases?: readonly string[] | undefined;
  readonly category: SlashCommandCategory;
  readonly summary: string;
  readonly usage: string;
  /** Positional arg indices whose values are sensitive and must be masked in history/logs. */
  readonly secretArgIndices?: readonly number[] | undefined;
  readonly complete?: ((partialArgs: readonly string[], approvals?: readonly ApprovalRecord[]) => readonly string[]) | undefined;
  readonly run: (args: string[], ctx: SlashCommandContext) => Promise<void> | void;
}

/**
 * Sends a message for a command. Gives `said` once it is there, or nothing to say when its chat is paused, since the app says
 * that. Undefined when it waits for a connection or failed.
 */
async function sendFrom(
  { client, sessionId, messageHooks }: SlashCommandContext,
  method: 'turn.send' | 'turn.steer',
  { content, attachments = [], inPlaceOf }: Omit<OutgoingMessage, 'sessionId'>,
  said: string,
  onFailed: () => void = () => {},
): Promise<string | undefined> {
  const message = { sessionId, content, inPlaceOf, ...(attachments.length > 0 ? { attachments } : {}) };
  if (messageHooks) {
    let toSay = said;
    const isThere = await sendMessage(client, method, message, {
      ...messageHooks,
      onPaused: () => {
        toSay = '';
        messageHooks.onPaused?.();
      },
      onFailed: (err) => {
        onFailed();
        messageHooks.onFailed(err);
      },
    });
    return isThere ? toSay : undefined;
  }
  try {
    await sendMessage(client, method, message);
    return said;
  } catch (err) {
    onFailed();
    throw err;
  }
}

/**
 * Sends a message that is in its chat no longer. When it can't be sent, it is where messages are written, and without such a
 * place `/redo` sends it.
 */
async function sendAgain(ctx: SlashCommandContext, message: TakenBackMessage): Promise<string | undefined> {
  const messageHooks = ctx.holdMessage?.(message);
  if (messageHooks) return sendFrom({ ...ctx, messageHooks }, 'turn.send', message, 'Sent again.');
  return sendFrom(ctx, 'turn.send', message, 'Sent again.', () => {
    ctx.takenBack?.add(ctx.sessionId, message);
    ctx.write('Your message is no longer in the chat. /redo sends it again.\n');
  });
}

/** The folder of the project, also while the session works in a worktree of it. */
function projectFolder(ctx: SlashCommandContext): string {
  return ctx.client.getState().projects?.find((project) => project.id === ctx.projectId)?.path ?? ctx.cwd;
}

/** The folder a command names, or the one of the chat. The service knows the home folder that `~` stands for. */
function folderNamed(ctx: SlashCommandContext, args: readonly string[]): string {
  const path = typedPath(ctx, args);
  return /^~(?:\/|$)/.test(path) ? path : resolve(ctx.cwd, path);
}

/** The ID that was typed, or that of the one chat whose ID begins with it. */
function chatIdOf(ctx: SlashCommandContext, typed: string): string {
  const ids = ctx.client.getState().sessions.map(({ id }) => id).filter((id) => id.startsWith(typed));
  if (ids.length > 1 && !ids.includes(typed)) throw new Error(`More than one chat has an ID that begins with "${typed}". Type more of it.`);
  return ids.length === 1 ? ids[0]! : typed;
}

const SEE_STARTS = 'See how it goes in /mcp.';

/** The session a command works on, with the program that answers it. */
function answeredSession(ctx: SlashCommandContext): Pick<SessionRecord, 'id' | 'driverId' | 'model' | 'options' | 'reasoningEffort' | 'assistant'> {
  return ctx.client.getState().sessions.find((session) => session.id === ctx.sessionId) ?? { id: ctx.sessionId, driverId: 'native' };
}

/** Changes which messages the chat shows, for a command that says so itself. */
const sayingItself = <T>(ctx: SlashCommandContext, change: () => Promise<T>): Promise<T> => ctx.sayingItself?.(change) ?? change();

/** Takes the chat back, and loads what is left of it. */
const rewind = (
  ctx: SlashCommandContext,
  to: ({ readonly upToMessageId: string } | { readonly clearAll: true }) & { readonly restoreWorkspace?: boolean },
  onDone: () => void = () => {},
): Promise<UndoRewindResult> => sayingItself(ctx, async () => {
  const { sessionId, client } = ctx;
  const res = await client.call<UndoRewindResult>('session.rewind', { sessionId, ...to }, { idempotencyKey: newIdempotencyKey() });
  if (res.onlyFiles) return res;
  onDone();
  await client.loadSessionDetail(sessionId);
  return res;
});

/** Goes back to a checkpoint with the chat and the files in all of its folders, and says what came of it. */
const backToCheckpoint = (ctx: SlashCommandContext, checkpoint: CheckpointRecord): Promise<string> => sayingItself(ctx, async () => {
  const res = await ctx.client.call<RestoreAnswer>('session.restoreCheckpoint', { sessionId: checkpoint.sessionId, checkpointId: checkpoint.id });
  await ctx.client.loadSessionDetail(ctx.sessionId).catch(() => {});
  return `${sanitizeDisplayText(describeWayBack(checkpoint.label || checkpoint.id, res))}.\n${formatCheckpointLine(checkpoint)}\n`;
});

/** Why the files of the project are not put back together with the chat, unless they are. */
function whyFilesStay({ sshActive, client }: SlashCommandContext): string | undefined {
  if (sshActive) return 'You started with --ssh';
  const { rights } = client.getState();
  return rights && limitedLine(rights).replace(/\.$/, '');
}

/** What `session.rewind` keeps when the message at `index` goes: everything before it, and nothing before the first one. */
function backToBefore(messages: readonly { readonly id: string }[], index: number): { upToMessageId: string } | { clearAll: true } {
  const before = messages[index - 1];
  return before ? { upToMessageId: before.id } : { clearAll: true };
}

/**
 * The last turn: where it begins, and what the user said in it, with what was sent into it while it ran.
 * An instruction a reply was stopped for (`withSteered`) belongs to the turn of that reply, though it is answered in one of its own.
 * `isAsked` passes over what a program went on with by itself, for which the user has asked nothing.
 */
function lastTurn(
  messages: readonly MessageRecord[],
  options: { readonly withSteered: boolean; readonly isAsked: boolean },
): { readonly start: number; readonly typed: readonly MessageRecord[] } | undefined {
  let start = messages.findLastIndex((m) => (options.isAsked ? isAskedFor(m) : m.role === 'user'));
  if (start < 0) return undefined;
  for (; start > 0; start -= 1) {
    const before = messages[start - 1]!;
    const isSameTurn = before.turnId !== undefined && before.turnId === messages[start]!.turnId;
    if (!isSameTurn && !(options.withSteered && before.isSteered)) break;
  }
  return { start, typed: messages.slice(start).filter(isWrittenByUser) };
}

export function defineCommand(cmd: SlashCommandDef): SlashCommandDef {
  if (!cmd.name.trim() || !cmd.summary.trim() || !cmd.usage.trim()) {
    throw new Error(`Invalid slash command definition: "${cmd.name}"`);
  }
  return Object.freeze(cmd);
}

/** Nothing stands behind a command, or `word`. Anything else is a slip or was not finished, and the usage line is shown. */
function hasNoSlip({ usage }: SlashCommandDef, typed: string | undefined, { write }: SlashCommandContext, word = 'list'): boolean {
  if (!typed || typed.toLowerCase() === word) return true;
  write(`Usage: ${usage}\n`);
  return false;
}

const SECRET_NAME = '(?:token|api-key|password|passwd|passphrase|secret|private-key)';
/** The name at the end of a flag such as `--github-token`, with what the flag is given. Whether a flag begins in front of that name is asked last, so that a long line of dashes takes no time. */
const SENSITIVE_FLAG_INLINE_RE = new RegExp(
  `(${SECRET_NAME}(?=[\\s=])(?<=--(?:[a-z-]+-)?${SECRET_NAME}))(\\s*=\\s*|\\s+)(?:"[^"\\\\]*(?:\\\\.[^"\\\\]*)*"|'[^'\\\\]*(?:\\\\.[^'\\\\]*)*'|\\S+)`,
  'gi',
);

/**
 * The line as the input history keeps it: a message as it was written, a slash command without the
 * secret arguments and credential flags (including quoted multi-word values) it was given.
 */
export function redactCommandLineForHistory(line: string, registry: ReadonlyMap<string, SlashCommandDef>): string {
  const trimmed = line.trim();
  if (!trimmed.startsWith('/')) return trimmed;
  const flagRedacted = trimmed.replace(SENSITIVE_FLAG_INLINE_RE, (_m, name: string, sep: string) =>
    sep.includes('=') ? `${name}=[REDACTED]` : `${name} [REDACTED]`,
  );
  const def = registry.get(/^\/(\S*)/.exec(flagRedacted)![1]!.toLowerCase());
  if (!def?.secretArgIndices || def.secretArgIndices.length === 0) {
    return flagRedacted;
  }
  const masked = flagRedacted.split(/\s+/);
  const minSecretPos = Math.min(...def.secretArgIndices) + 1;
  for (let pos = minSecretPos; pos < masked.length; pos += 1) {
    masked[pos] = '[REDACTED]';
  }
  return masked.join(' ');
}

/** Stores a key that was typed with the command, and says so. */
async function storeTyped({ client, write }: SlashCommandContext, key: string, value: string): Promise<void> {
  const note = await storeKeys((method, params) => client.call(method, params), { [key]: value });
  write(`${sanitizeDisplayText([`"${key}" is stored encrypted.`, note].filter(Boolean).join(' '))}\n`);
}

/** Asks a module for something. */
async function callModule<T>(ctx: SlashCommandContext, method: string, params: Record<string, unknown>): Promise<T> {
  if (ctx.sshActive) {
    throw new Error('With --ssh you work on the other computer only, and this would work on the one here.');
  }
  try {
    return await ctx.client.call<T>(method, params);
  } catch (err) {
    // It was switched off since the command was looked for.
    throw isUnknownMethod(err) ? new Error(SWITCHED_OFF) : err;
  }
}

export function createBuiltinSlashCommands(): readonly SlashCommandDef[] {
  const commands: SlashCommandDef[] = [
    // --- System & Help ---
    defineCommand({
      name: 'help',
      aliases: ['?'],
      category: 'system',
      summary: 'Keys and commands ("/help all" lists every command, "/help <command>" explains one)',
      usage: '/help [all|command]',
      async run(args, ctx) {
        const filter = args[0]?.replace(/^\//, '').toLowerCase();
        if (!filter && ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('help');
          return;
        }
        const reach = ctx.client.getState();
        const usable = commands.filter((c) => hasCommand(reach, c.name));
        if (filter === 'all') {
          const lines = usable.map((c) => `  /${c.name.padEnd(14)} ${c.summary} (${c.usage})`);
          ctx.write(`All commands (${usable.length}; /menu searches them too):\n${lines.join('\n')}\n`);
          return;
        }
        const list = filter
          ? usable.filter((c) => c.name === filter || c.aliases?.includes(filter))
          : usable.filter((c) => CORE_SLASH_COMMANDS.has(c.name));
        if (list.length === 0) {
          ctx.write(`No command matching "${sanitizeDisplayText(filter ?? '')}". /menu searches the screens and actions.\n`);
          return;
        }
        const lines = list.map((c) => `  /${c.name.padEnd(12)} ${c.summary}`);
        const footer = filter
          ? ''
          : '\nKeys: Ctrl+K search and actions · Ctrl+R what you wrote · Shift+Tab autonomy · Ctrl+O fleet · !cmd runs in the shell and goes into the chat · !!cmd runs only for you\nCtrl+K also leads to the chats, sign-ins, themes, modules and settings. `/help all` lists every command.\n';
        ctx.write(`${filter ? 'Commands found' : 'The most used commands'} (${list.length}):\n${lines.join('\n')}\n${footer}`);
      },
    }),
    defineCommand({
      name: 'menu',
      aliases: ['palette'],
      category: 'system',
      summary: 'Open the menu',
      usage: '/menu',
      async run(_args, ctx) {
        if (ctx.openPalette) {
          await ctx.openPalette();
        } else {
          ctx.write('The menu needs a terminal. `/help all` lists every command.\n');
        }
      },
    }),

    // --- Session & Turn Control ---
    defineCommand({
      name: 'new',
      category: 'session',
      summary: 'Begin a new chat in this folder',
      usage: '/new [title]',
      async run(args, ctx) {
        const title = args.join(' ').trim();
        const created = await ctx.client.call<SessionRecord>('session.create', {
          ...inStartFolder({ id: ctx.projectId, startIn: ctx.startIn }),
          ...(title ? { title } : {}),
          ...(ctx.sshActive ? { driverId: 'native' } : {}),
        });
        ctx.setSessionId(created.id);
        ctx.refreshStatus?.();
        ctx.write(title ? `You are in the new chat "${sanitizeDisplayText(created.title)}".\n` : 'You are in a new chat. Your first message gives it its name.\n');
      },
    }),
    defineCommand({
      name: 'sessions',
      aliases: ['ls'],
      category: 'session',
      summary: 'Your chats: open, search, begin or import one',
      usage: '/sessions',
      async run(_args, ctx) {
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('sessions');
          return;
        }
        const sessions = listedChats(ctx.client.getState());
        if (sessions.length === 0) { ctx.write('There are no chats yet.\n'); return; }
        const lines = sessions.map((s) =>
          `  ${s.id === ctx.sessionId ? '▸' : ' '} ${sanitizeDisplayText(s.id)}  [${sanitizeDisplayText(nameOfProgram(s.driverId))}]  ${sanitizeDisplayText(s.title)} (${sanitizeDisplayText(stateWords(s.status))})`,
        );
        ctx.write(`Chats:\n${lines.join('\n')}\n`);
      },
    }),
    defineCommand({
      name: 'switch',
      aliases: ['resume'],
      category: 'session',
      summary: 'Go to a chat by its ID',
      usage: '/switch <sessionId>',
      async run(args, ctx) {
        if (!args[0]) { ctx.write('Usage: /switch <sessionId>\n'); return; }
        const id = chatIdOf(ctx, args[0]);
        const detail = await ctx.client.loadSessionDetail(id);
        const targetSess = detail?.session ?? ctx.client.getState().sessions.find((s) => s.id === id);
        if (ctx.sshActive && (!targetSess || targetSess.driverId !== 'native')) {
          ctx.write(`${CHAT_OVER_SSH}\n`);
          return;
        }
        ctx.setSessionId(id);
        ctx.refreshStatus?.();
        ctx.write(`You are in ${targetSess ? `"${sanitizeDisplayText(targetSess.title)}"` : sanitizeDisplayText(id)} now.\n`);
      },
    }),
    defineCommand({
      name: 'rename',
      category: 'session',
      summary: 'Give this chat another title',
      usage: '/rename <new title>',
      async run(args, ctx) {
        const title = args.join(' ').trim();
        if (!title) { ctx.write('Usage: /rename <new title>\n'); return; }
        await ctx.client.call('session.update', { sessionId: ctx.sessionId, title });
        ctx.write(`This chat is called "${sanitizeDisplayText(title)}" now.\n`);
      },
    }),
    defineCommand({
      name: 'delete',
      category: 'session',
      summary: 'Delete this chat and begin a new one, or delete another by its ID',
      usage: '/delete [sessionId] [--force-worktree]',
      async run(args, ctx) {
        let forceDeleteWorktree = false;
        let targetIdArg: string | undefined;
        for (const arg of args) {
          if (arg === '--force-worktree') {
            forceDeleteWorktree = true;
          } else if (!targetIdArg) {
            targetIdArg = arg;
          }
        }
        const targetId = targetIdArg === undefined ? ctx.sessionId : chatIdOf(ctx, targetIdArg);
        const title = ctx.client.getState().sessions.find(({ id }) => id === targetId)?.title;
        const deleteIt = () => ctx.client.call<{
          ok?: boolean;
          worktreePreserved?: boolean;
          worktreePath?: string;
          branchName?: string;
          dirtyFilesCount?: number;
          unmergedCommitsCount?: number;
          warning?: string;
        }>('session.delete', {
          sessionId: targetId,
          ...(forceDeleteWorktree ? { forceDeleteWorktree: true } : {}),
        });
        const isOpen = targetId === ctx.sessionId;
        const delRes = !isOpen ? await deleteIt() : await sayingItself(ctx, async () => {
          const deleted = await deleteIt();
          const fresh = await ctx.client.call<SessionRecord>('session.create', {
            ...inStartFolder({ id: ctx.projectId, startIn: ctx.startIn }),
            ...(ctx.sshActive ? { driverId: 'native' } : {}),
          });
          ctx.setSessionId(fresh.id);
          return deleted;
        });
        if (isOpen) {
          ctx.refreshStatus?.();
          ctx.write('The chat is deleted, and you are in a new one.\n');
        } else {
          ctx.write(`The chat ${sanitizeDisplayText(title ? `"${title}"` : targetId)} is deleted.\n`);
        }
        if (delRes?.worktreePreserved) {
          const detail = delRes.warning
            ? sanitizeDisplayText(delRes.warning)
            : `Its worktree ${sanitizeDisplayText(delRes.worktreePath ?? '')}${delRes.branchName ? ` (${sanitizeDisplayText(delRes.branchName)})` : ''} stays, because it has work that is not merged.`;
          ctx.write(`Warning: ${detail}\nThe Worktrees screen (/worktrees) can remove it anyway.\n`);
        }
      },
    }),
    defineCommand({
      name: 'fork',
      category: 'session',
      summary: 'Go on in a new chat that begins as a copy of this one',
      usage: '/fork [title]',
      async run(args, ctx) {
        const title = args.join(' ').trim() || undefined;
        const forked = await ctx.client.call<SessionRecord>('session.fork', {
          sessionId: ctx.sessionId,
          ...(title ? { title } : {}),
        });
        await ctx.client.loadSessionDetail(forked.id).catch(() => {});
        ctx.setSessionId(forked.id);
        ctx.refreshStatus?.();
        ctx.write(`You are in the new chat "${sanitizeDisplayText(forked.title)}" (${sanitizeDisplayText(forked.id)}).\n`);
      },
    }),
    defineCommand({
      name: 'compact',
      category: 'session',
      summary: 'Shorten what the model reads of this chat, which you can take back',
      usage: '/compact [focus instructions]',
      async run(args, ctx) {
        const focus = typedAfter(ctx, args);
        const res = await sayingItself(ctx, async () => {
          const shortened = await ctx.client.call<{
            readonly ok?: boolean | undefined;
            readonly messagesBefore: number;
            readonly messagesAfter: number;
            readonly compacted: boolean;
            readonly strategy?: string | undefined;
          }>('session.compact', {
            sessionId: ctx.sessionId,
            ...(focus ? { focus } : {}),
          });
          await ctx.client.loadSessionDetail(ctx.sessionId);
          return shortened;
        });
        ctx.refreshStatus?.();
        // An outside program shortens its own conversation as a turn, which says itself how it went.
        if (res.strategy === 'program') return;
        if (res.compacted) {
          ctx.write(
            `The chat is shortened for the model: ${res.messagesBefore} messages are now ${res.messagesAfter}.\n`,
          );
        } else {
          ctx.write(`There is nothing to shorten (${res.messagesAfter} messages).\n`);
        }
      },
    }),
    defineCommand({
      name: 'rewind',
      category: 'session',
      summary: 'Take the chat back to a message, by its ID',
      usage: '/rewind <messageId>',
      async run(args, ctx) {
        const msgId = args[0];
        if (!msgId) { ctx.write('Usage: /rewind <messageId>\n'); return; }
        const res = await rewind(ctx, { upToMessageId: msgId });
        ctx.write(`The chat is back at that message. Taken back: ${takenBack(res)}.\n`);
      },
    }),
    defineCommand({
      name: 'undo',
      category: 'session',
      summary: 'Take back your last message with its reply, and the files as they were before it',
      usage: '/undo',
      async run(_args, ctx) {
        await ctx.client.loadSessionDetail(ctx.sessionId);
        const msgs = ctx.client.getState().messagesBySession[ctx.sessionId] ?? [];
        const turn = lastTurn(msgs, { withSteered: true, isAsked: false });
        if (!turn) {
          ctx.write('Nothing to undo.\n');
          return;
        }
        // Nobody typed what a program went on with by itself, so there is nothing to send again.
        const undone = turn.typed.length > 0 ? await wholeTurn(ctx.client, turn.typed) : undefined;
        const filesStay = whyFilesStay(ctx);
        const res = await rewind(
          ctx,
          { ...backToBefore(msgs, turn.start), restoreWorkspace: filesStay === undefined },
          () => { if (undone) ctx.takenBack?.add(ctx.sessionId, undone); },
        );
        ctx.write(`${formatUndoSummary(res, filesStay)}${undone && !res.onlyFiles ? ' /redo sends it again.' : ''}\n${formatLeftAlone(res)}`);
      },
    }),
    defineCommand({
      name: 'redo',
      category: 'session',
      summary: 'Send the message again that you took back',
      usage: '/redo',
      async run(_args, ctx) {
        const message = ctx.takenBack?.take(ctx.sessionId);
        if (!message) { ctx.write('Nothing to redo.\n'); return; }
        const said = await sendAgain(ctx, message);
        if (said) ctx.write(`${said}\n`);
      },
    }),
    defineCommand({
      name: 'retry',
      category: 'session',
      summary: 'Have the last message answered anew, or a changed one instead of it',
      usage: '/retry [modified prompt]',
      async run(args, ctx) {
        await ctx.client.loadSessionDetail(ctx.sessionId);
        const msgs = ctx.client.getState().messagesBySession[ctx.sessionId] ?? [];
        const turn = lastTurn(msgs, { withSteered: false, isAsked: true });
        if (!turn) { ctx.write('There is no message of yours to answer again.\n'); return; }
        const replacement = typedAfter(ctx, args);
        const goesOn = !replacement && failedAtTheEnd(msgs) !== undefined;
        const first = msgs[turn.start]!;
        // The files of a single message go along by themselves.
        const last = turn.typed.length === 0 || (turn.typed.length === 1 && turn.typed[0] === first)
          ? { content: first.content, attachments: [] }
          : await wholeTurn(ctx.client, turn.typed);
        // The assistant has only one chat, so what was said there stays in it. A reply that failed has said nothing to keep, but what came below it has.
        const isKept = answeredSession(ctx).assistant === true && msgs.findLast(({ role }) => role === 'assistant')?.deliveryState !== 'failed';
        const said = await sayingItself(ctx, async () => {
          const sent = await sendFrom(ctx, 'turn.send', {
            content: replacement ? withOtherText(last.content, replacement) : last.content,
            attachments: last.attachments,
            inPlaceOf: {
              messageId: first.id,
              // GoodVibes had the reply before it go on, and does so again.
              asItWas: first.happened !== undefined && !replacement,
              isKept,
              goesOn,
              restoreWorkspace: whyFilesStay(ctx) === undefined,
              onRestored: (restored) => {
                const leftAlone = formatLeftAlone(restored);
                if (leftAlone) ctx.write(leftAlone);
              },
            },
          }, goesOn ? 'Trying it again.' : `${replacement ? 'Sent the changed message.' : 'Sent it again.'}${isKept ? ' What was there before is kept: /tree shows it.' : ''}`);
          if (sent !== undefined) await ctx.client.loadSessionDetail(ctx.sessionId).catch(() => {});
          return sent;
        });
        if (said) ctx.write(`${said}\n`);
      },
    }),
    defineCommand({
      name: 'steer',
      category: 'session',
      summary: 'Tell the agent something while it works',
      usage: '/steer <instruction>',
      async run(args, ctx) {
        const content = typedAfter(ctx, args);
        if (!content) { ctx.write('Usage: /steer <instruction>\n'); return; }
        const said = await sendFrom(ctx, 'turn.steer', { content }, 'Sent into the running reply.');
        // With screens, the message itself stands in the chat.
        if (said && !ctx.openWorkspaceModal) ctx.write(`${said}\n`);
      },
    }),
    defineCommand({
      name: 'queue',
      category: 'session',
      summary: 'The messages that wait for the reply to end: see, add, change or delete them',
      usage: '/queue [list|add <text>|edit <id> <text>|delete <id>]',
      complete: (a) => (a.length <= 1 ? ['list', 'add', 'edit', 'delete'] : []),
      async run(args, ctx) {
        if (args[0] === 'add' && args[1]) {
          const said = await sendFrom(ctx, 'turn.send', { content: typedAfter(ctx, args, 1) }, 'It goes out when the reply has ended.');
          // With screens, what waits stands above the message box.
          if (said && !ctx.openWorkspaceModal && ctx.client.getState().queuedBySession[ctx.sessionId]?.length) ctx.write(`${said}\n`);
          return;
        }
        if (args[0] === 'delete' && args[1]) {
          const { deleted } = await ctx.client.call<{ readonly deleted: boolean }>('queue.delete', { sessionId: ctx.sessionId, itemId: args[1] });
          ctx.write(deleted ? 'This message will not be sent.\n' : `No message ${sanitizeDisplayText(args[1])} waits to be sent. \`/queue list\` shows the ones that do.\n`);
          return;
        }
        if (args[0] === 'edit' && args[1] && args.length >= 3) {
          const text = typedAfter(ctx, args, 2);
          const item = ctx.client.getState().queuedBySession[ctx.sessionId]?.find(({ id }) => id === args[1]);
          await ctx.client.call('queue.edit', { sessionId: ctx.sessionId, itemId: args[1], content: item ? withOtherText(item.content, text) : text });
          ctx.write('The waiting message is changed.\n');
          return;
        }
        if (args.length === 0 && ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('queue');
          return;
        }
        if (!hasNoSlip(this, args[0], ctx)) return;
        const items = ctx.client.getState().queuedBySession[ctx.sessionId] ?? [];
        if (items.length === 0) { ctx.write('No message waits to be sent.\n'); return; }
        for (const [idx, item] of items.entries()) {
          ctx.write(`  #${idx + 1} [${sanitizeDisplayText(item.id)}] ${sanitizeDisplayText(shownMessage(item))}\n`);
        }
      },
    }),
    defineCommand({
      name: 'copy',
      category: 'session',
      summary: 'Copy the last reply',
      usage: '/copy',
      async run(_args, ctx) {
        const msgs = ctx.client.getState().messagesBySession[ctx.sessionId] ?? [];
        const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant' && m.content.trim());
        if (!lastAssistant) { ctx.write('There is no reply in this chat yet.\n'); return; }
        const outcome = await copyToClipboard(lastAssistant.content, {
          cwd: ctx.cwd,
          writeTerminal: process.stdout.isTTY ? (seq) => { process.stdout.write(seq); } : undefined,
        });
        ctx.write(`${formatCopyReceipt(outcome, 'the last reply')}.\n`);
      },
    }),
    defineCommand({
      name: 'usage',
      aliases: ['cost'],
      category: 'session',
      summary: 'Tokens and cost over time, by program, model, project and conversation',
      usage: `/usage [${USAGE_PERIODS.join('|')}]`,
      complete: (a) => (a.length <= 1 ? USAGE_PERIODS : []),
      async run(args, ctx) {
        const words = args.join(' ');
        const period = usagePeriodOf(words);
        if (words && !period) {
          ctx.write(`Usage: /usage [${USAGE_PERIODS.join('|')}]\n`);
          return;
        }
        if (ctx.openWorkspaceModal) await ctx.openWorkspaceModal('usage', { initialQuery: period });
        else ctx.write(await usageAsText(ctx.client, period ?? '30d'));
      },
    }),
    defineCommand({
      name: 'export',
      category: 'session',
      summary: 'Write out this chat as Markdown or JSON, without your home folder, user name and profile',
      usage: '/export [markdown|json]',
      complete: (a) => (a.length <= 1 ? ['markdown', 'json'] : []),
      async run(args, ctx) {
        const format = args[0] === 'json' ? 'json' : 'markdown';
        const res = await ctx.client.call<{ content: string }>('session.export', {
          sessionId: ctx.sessionId,
          format,
          redactForExport: true,
        });
        ctx.write(`${await stripLongText(res.content)}\n`);
      },
    }),
    defineCommand({
      name: 'search',
      category: 'session',
      summary: 'Search all chats',
      usage: '/search <query>',
      async run(args, ctx) {
        const query = args.join(' ').trim();
        if (!query) { ctx.write('Usage: /search <query>\n'); return; }
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('sessions', { initialQuery: query });
          return;
        }
        for (let offset = 0; ;) {
          const { chats, total } = await searchChats(ctx.client, query, { offset, limit: 50 });
          if (offset === 0) ctx.write(chats.length === 0 ? 'No matches found.\n' : `${total} ${total === 1 ? 'chat' : 'chats'}:\n`);
          for (const chat of chats) {
            ctx.write(`  ${sanitizeDisplayText(chat.sessionId)}  ${sanitizeDisplayText(chat.title)} (${foundText(chat)})\n`);
            if (chat.excerpt) ctx.write(`      ${sanitizeDisplayText(chat.excerpt)}\n`);
          }
          offset += chats.length;
          if (chats.length === 0 || offset >= total) return;
        }
      },
    }),
    defineCommand({
      name: 'clear',
      category: 'session',
      summary: 'Empty the screen and begin a new chat. This one stays in your chats',
      usage: '/clear',
      async run(_args, ctx) {
        const fresh = await ctx.client.call<SessionRecord>('session.create', {
          ...inStartFolder({ id: ctx.projectId, startIn: ctx.startIn }),
          ...(ctx.sshActive ? { driverId: 'native' } : {}),
        });
        ctx.setSessionId(fresh.id);
        if (ctx.clearScreen) {
        ctx.clearScreen();
      } else {
        ctx.write('\x1b[2J\x1b[H');
      }
        ctx.refreshStatus?.();
        ctx.write('This is a new chat. The one before is under /sessions.\n');
      },
    }),
    defineCommand({
      name: 'tree',
      category: 'session',
      summary: 'The branches of this chat: see them, go to one or sum one up',
      usage: '/tree [list|show|switch <leafId>|summarize [branchId]|goto <sessionId>|label <title>]',
      complete: (a) => (a.length <= 1 ? ['list', 'show', 'switch', 'summarize', 'goto', 'label'] : []),
      run: (args, ctx) => runTreeSlashCommand(args, ctx),
    }),

    // --- Fleet & Autonomy ---
    defineCommand({
      name: 'agent',
      category: 'fleet',
      summary: 'Show or hide the agents that work right now',
      usage: '/agent',
      async run(_args, ctx) {
        const nodes = await agentsNow(ctx.client);
        const open = ctx.toggleAgentPane();
        ctx.write(renderAgentCockpitPane(open, nodes.filter(isAtWork), { approvals: ctx.client.getState().approvals, theme: ctx.getTheme?.() }));
      },
    }),
    defineCommand({
      name: 'fleet',
      category: 'fleet',
      summary: 'The agents that work right now (--all shows those that have ended and what runs in the background too)',
      usage: '/fleet [--all]',
      complete: (a) => (a.length <= 1 ? ['--all'] : []),
      async run(args, ctx) {
        const includeBackground = args.includes('--all');
        if (!includeBackground && ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('fleet');
          return;
        }
        const nodes = await agentsNow(ctx.client, { includeBackground });
        ctx.write(renderAgentCockpitPane(true, includeBackground ? nodes : nodes.filter(isAtWork), { approvals: ctx.client.getState().approvals, theme: ctx.getTheme?.() }));
      },
    }),
    defineCommand({
      name: 'delegate',
      category: 'fleet',
      summary: 'Give a task to another agent that works beside this chat, on this machine or another one',
      usage: DELEGATE_USAGE,
      async run(args, ctx) {
        if (ctx.sshActive) {
          ctx.write(`${DELEGATE_OVER_SSH}\n`);
          return;
        }
        let targetNodeId: string | undefined;
        const requiredCapabilities: string[] = [];
        let fallbackLocal: boolean | undefined;
        const titleTokens: string[] = [];
        const task = titleAndText(typedAfter(ctx, args));
        const words = wordsWithQuotes(task?.title ?? '');
        for (let i = 0; i < words.length; i += 1) {
          const tok = words[i]!;
          if (tok === '--node' && i + 1 < words.length) {
            targetNodeId = words[i + 1]!.trim() || undefined;
            i += 1;
            continue;
          }
          if (tok.startsWith('--node=')) {
            targetNodeId = tok.slice('--node='.length).trim() || undefined;
            continue;
          }
          if ((tok === '--capability' || tok === '--cap') && i + 1 < words.length) {
            for (const cap of words[i + 1]!.split(',')) {
              const clean = cap.trim();
              if (clean && !requiredCapabilities.includes(clean)) requiredCapabilities.push(clean);
            }
            i += 1;
            continue;
          }
          if (tok.startsWith('--capability=') || tok.startsWith('--cap=')) {
            const rawCaps = tok.slice(tok.indexOf('=') + 1);
            for (const cap of rawCaps.split(',')) {
              const clean = cap.trim();
              if (clean && !requiredCapabilities.includes(clean)) requiredCapabilities.push(clean);
            }
            continue;
          }
          if (tok === '--no-fallback-local') {
            fallbackLocal = false;
            continue;
          }
          if (tok === '--fallback-local') {
            fallbackLocal = true;
            continue;
          }
          titleTokens.push(tok);
        }
        const title = titleTokens.join(' ').trim();
        if (!title || !task) {
          ctx.write(`Usage: ${DELEGATE_USAGE}\n`);
          return;
        }
        const hasPlacement =
          targetNodeId !== undefined
          || requiredCapabilities.length > 0
          || fallbackLocal !== undefined;
        const placement = hasPlacement
          ? {
              ...(targetNodeId ? { nodeId: targetNodeId } : {}),
              ...(requiredCapabilities.length > 0 ? { requiredCapabilities } : {}),
              ...(fallbackLocal !== undefined ? { fallbackLocal } : {}),
            }
          : undefined;
        const res = await ctx.client.call<{ sessionId: string; hostName?: string; whyHere?: string }>('delegate.spawn', {
          projectId: ctx.projectId,
          parentSessionId: ctx.sessionId,
          title,
          prompt: task.text,
          // Alone it means that machine and no other one.
          ...(targetNodeId && !fallbackLocal ? { targetNodeId } : {}),
          ...(placement ? { placement } : {}),
        });
        const where = res.hostName ? ` on the machine ${sanitizeDisplayText(res.hostName)}` : '';
        const why = res.whyHere ? ` ${sanitizeDisplayText(res.whyHere)}` : '';
        ctx.write(`Another agent works on "${sanitizeDisplayText(title)}"${where}, in the chat ${sanitizeDisplayText(res.sessionId)}.${why}\n`);
      },
    }),
    defineCommand({
      name: 'work',
      category: 'fleet',
      summary: 'Work contracts: goals with criteria that the work of each attempt is checked against',
      usage: '/work [list|create <title> :: <goal>]',
      complete: (a) => (a.length <= 1 ? ['list', 'create'] : []),
      async run(args, ctx) {
        if (args[0] === 'create') {
          const contract = titleAndText(typedAfter(ctx, args, 1));
          if (!contract) { ctx.write('Usage: /work create <title> :: <goal>\n'); return; }
          const created = await callModule<{ id: string; title: string }>(ctx, 'contracts.create', {
            projectId: ctx.projectId,
            title: contract.title,
            goal: contract.text,
            criteria: parseContractCriteria(contract.text),
          });
          ctx.write(`The work contract "${sanitizeDisplayText(created.title)}" is saved (${sanitizeDisplayText(created.id)}).\n`);
          return;
        }
        if (!hasNoSlip(this, args[0], ctx)) return;
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('work');
          return;
        }
        const pages = eachListPage(async (cursor) => {
          const { contracts, nextCursor } = await callModule<{
            contracts: Array<{ id: string; title: string; status: string }>; nextCursor?: string;
          }>(ctx, 'contracts.list', cursor ? { cursor } : {});
          return { items: contracts, nextCursor };
        }, ({ id }) => id);
        let isNone = true;
        for await (const { items } of pages) {
          isNone &&= items.length === 0;
          for (const c of items) ctx.write(`  ${sanitizeDisplayText(c.id)}  [${sanitizeDisplayText(c.status)}]  ${sanitizeDisplayText(c.title)}\n`);
        }
        if (isNone) ctx.write('There are no work contracts yet.\n');
      },
    }),

    // --- Models & Drivers ---
    defineCommand({
      name: 'driver',
      category: 'model',
      summary: 'Choose which program answers in this chat',
      usage: `/driver [<${DRIVER_IDS.join('|')}>]`,
      complete: (a) => (a.length <= 1 ? DRIVER_IDS : []),
      async run(args, ctx) {
        const next = args[0] as DriverId | undefined;
        if (!next) {
          if (ctx.openWorkspaceModal) {
            await ctx.openWorkspaceModal('drivers');
            return;
          }
          ctx.write(`Usage: /driver <${DRIVER_IDS.join('|')}>\n`);
          return;
        }
        if (!DRIVER_IDS.includes(next)) {
          ctx.write(`Usage: /driver <${DRIVER_IDS.join('|')}>\n`);
          return;
        }
        if (ctx.sshActive && next !== 'native') {
          ctx.write(`${PROGRAM_OVER_SSH}\n`);
          return;
        }
        await ctx.client.call('session.update', { sessionId: ctx.sessionId, driverId: next });
        const notKept = await keepOrSay(ctx.client, 'drivers.default', next);
        ctx.refreshStatus?.();
        ctx.write(`${nameOfProgram(next)} answers from now on.\n${notKept ? `${stripAllAnsi(notKept)}\n` : ''}`);
      },
    }),
    defineCommand({
      name: 'drivers',
      category: 'model',
      summary: 'The programs that can answer: choose, install, update or set one up',
      usage: '/drivers',
      async run(_args, ctx) {
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('drivers');
          return;
        }
        const res = await ctx.client.call<{ drivers: Array<{ id: string; displayName?: string; installed: boolean; authenticated?: boolean }> }>('drivers.status', {});
        for (const d of res.drivers) {
          const authTag = d.authenticated ? ', signed in' : '';
          ctx.write(`  ${d.installed ? '✓' : '·'} ${sanitizeDisplayText(d.id).padEnd(13)} ${sanitizeDisplayText(d.displayName ?? d.id)}${authTag}\n`);
        }
        const acpLines = acpAgentLines(await ctx.client.call<AcpAgentsAnswer>('acp.agents.list', {}).catch(() => null));
        if (acpLines.length > 0) ctx.write(`  Agents that speak ACP:\n${acpLines.map((line) => `  ${line}\n`).join('')}`);
      },
    }),
    defineCommand({
      name: 'model',
      aliases: ['models'],
      category: 'model',
      summary: 'Choose the model of this chat',
      usage: '/model [<provider/model|default>]',
      async run(args, ctx) {
        const model = args.join(' ').trim();
        if (!model) {
          if (ctx.openWorkspaceModal) {
            await ctx.openWorkspaceModal('model');
            return;
          }
          ctx.write('Usage: /model <provider/model|default>\n');
          return;
        }
        const said = await takeTypedModel((method, params) => ctx.client.call(method, params), ctx.sessionId, model, ctx.client.getState().rights === undefined);
        ctx.refreshStatus?.();
        ctx.write(`${sanitizeDisplayText(said)}\n`);
      },
    }),
    defineCommand({
      name: 'effort',
      category: 'model',
      summary: 'Choose how much the model thinks before it answers',
      usage: `/effort [<${REASONING_CHOICES.join('|')}>] (or a level the session's program offers)`,
      complete: (a) => (a.length <= 1 ? REASONING_CHOICES : []),
      async run(args, ctx) {
        const eff = args[0];
        if (!eff && ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('effort');
          return;
        }
        const session = answeredSession(ctx);
        // What leaves it to the program comes first in the list, and is typed as `none` where the model has no level of that name.
        const levels = new Map((await effortItems(ctx.client, session)).map(({ id }) => [id || 'none', id]));
        const level = eff && levels.get(eff);
        if (!eff || level === undefined) {
          ctx.write(levels.size > 0 ? `Usage: /effort <${[...levels.keys()].map(sanitizeDisplayText).join('|')}>\n` : 'This model has no thinking levels to choose from.\n');
          return;
        }
        await setSessionEffort(ctx.client, session, level);
        ctx.write(`Reasoning effort: ${sanitizeDisplayText(eff)}.\n`);
      },
    }),
    defineCommand({
      name: 'providers',
      category: 'model',
      summary: 'The providers of models: sign in, enter a key or add your own',
      usage: '/providers [filter]',
      async run(args, ctx) {
        const filter = args.join(' ').trim();
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('providers', filter ? { initialQuery: filter } : undefined);
          return;
        }
        const q = filter.toLowerCase();
        const res = await ctx.client.call<{ providers: ReadonlyArray<ProviderStanding & { id: string; displayName?: string; name?: string; configured: boolean; defaultModels?: readonly string[] }> }>('providers.list', {});
        const matched = res.providers.filter((p) => {
          const label = p.displayName ?? p.name ?? p.id;
          return !q || p.id.toLowerCase().includes(q) || label.toLowerCase().includes(q);
        });
        for (const p of matched.slice(0, 30)) {
          const label = p.displayName ?? p.name ?? p.id;
          const firstModel = p.defaultModels?.[0] ?? '';
          const standing = providerStandingLine(p);
          ctx.write(`  [${p.configured ? 'on ' : 'off'}] ${sanitizeDisplayText(p.id).padEnd(20)} ${sanitizeDisplayText(label)}${firstModel && ` (${sanitizeDisplayText(firstModel)})`}${standing && ` · ${sanitizeDisplayText(standing)}`}\n`);
        }
        if (matched.length === 0) ctx.write(`No provider is called "${sanitizeDisplayText(filter)}".\n`);
        if (matched.length > 30) ctx.write(`  ...and ${matched.length - 30} more (use /providers <filter>)\n`);
      },
    }),

    // --- Permissions & Safety ---
    defineCommand({
      name: 'autonomy',
      category: 'permissions',
      summary: 'Choose what the agent does without asking you (off|low|medium|high|max|yolo)',
      usage: `/autonomy [<${AUTONOMY_LEVELS.join('|')}>]`,
      complete: (a) => (a.length <= 1 ? AUTONOMY_LEVELS : []),
      async run(args, ctx) {
        if (!args[0]) {
          if (ctx.openWorkspaceModal) {
            await ctx.openWorkspaceModal('autonomy');
            return;
          }
          const res = await ctx.client.call<{ level: string; spec: { label: string; description: string } }>('autonomy.get', { sessionId: ctx.sessionId });
          ctx.write(`Autonomy: ${res.spec.label} (${res.level}) — ${res.spec.description}\n`);
          ctx.write(`Levels: ${AUTONOMY_LEVEL_SPECS.map((s) => `${s.level} (${s.label})`).join(' | ')}\n`);
          return;
        }
        const level = parseAutonomyLevel(args[0]);
        if (!level) {
          ctx.write(`Usage: /autonomy <${AUTONOMY_LEVELS.join('|')}>\n`);
          return;
        }
        const res = await ctx.client.call<LevelPicked & { level: string; spec: { label: string }; permissionMode: PermissionMode }>(
          'autonomy.set', { level, sessionId: ctx.sessionId },
        );
        const appliedLevel = parseAutonomyLevel(res.level) ?? level;
        if (ctx.onAutonomyChanged) {
          await ctx.onAutonomyChanged(appliedLevel, res.permissionMode);
        } else {
          await ctx.onModeChanged?.(res.permissionMode);
        }
        ctx.refreshStatus?.();
        ctx.write(`${ofThisChat('Autonomy', res)}: ${res.spec.label} (${appliedLevel})${heldLevelText(appliedLevel, res)}.\n`);
      },
    }),
    defineCommand({
      name: 'mode',
      category: 'permissions',
      summary: 'Choose what the agent does without asking you, by the name of the permission mode',
      usage: `/mode <${PERMISSION_MODES.join('|')}>`,
      complete: (a) => (a.length <= 1 ? PERMISSION_MODES : []),
      async run(args, ctx) {
        const mode = args[0] as PermissionMode | undefined;
        if (!mode) {
          if (ctx.openWorkspaceModal) {
            await ctx.openWorkspaceModal('autonomy');
            return;
          }
          ctx.write(`Usage: /mode <${PERMISSION_MODES.join('|')}>\n`);
          return;
        }
        if (!PERMISSION_MODES.includes(mode)) {
          ctx.write(`Usage: /mode <${PERMISSION_MODES.join('|')}>\n`);
          return;
        }
        const modeRes = await ctx.client.call<LevelPicked & { mode?: PermissionMode } | null>('permissions.setMode', { mode, sessionId: ctx.sessionId });
        const appliedMode = modeRes?.mode ?? mode;
        await ctx.onModeChanged?.(appliedMode);
        ctx.refreshStatus?.();
        ctx.write(`${ofThisChat('Permission mode', modeRes)}: ${appliedMode}${heldLevelText(permissionModeToAutonomyLevel(appliedMode), modeRes)}.\n`);
      },
    }),
    defineCommand({
      name: 'permissions',
      category: 'permissions',
      summary: 'Rules that allow or deny, and commands that never run',
      usage: '/permissions [never-run list|never-run add <pattern>|never-run remove <id>]',
      complete: (a) => (a.length <= 1 ? ['never-run'] : a[0] === 'never-run' && a.length === 2 ? ['list', 'add', 'remove'] : []),
      async run(args, ctx) {
        if (args[0] === 'never-run') {
          if (args[1] === 'add' && args.length >= 3) {
            const pattern = typedAfter(ctx, args, 2);
            await ctx.client.call('permissions.neverRun.add', { pattern });
            ctx.write(`Commands with "${sanitizeDisplayText(pattern)}" never run from now on.\n`);
            return;
          }
          if (args[1] === 'remove' && args[2]) {
            const { removed } = await ctx.client.call<{ readonly removed?: boolean }>('permissions.neverRun.remove', { id: args[2] });
            ctx.write(removed === false
              ? `There is no "${sanitizeDisplayText(args[2])}" in the list of commands that never run.\n`
              : `${sanitizeDisplayText(args[2])} is off the list of commands that never run.\n`);
            return;
          }
          if (!hasNoSlip(this, args[1], ctx)) return;
          if (ctx.openWorkspaceModal) {
            await ctx.openWorkspaceModal('permissions', { initialTab: 'never-run' });
            return;
          }
          const res = await ctx.client.call<{ patterns: Array<{ id: string; pattern: string; note?: string }> }>('permissions.neverRun.list', {});
          if (res.patterns.length === 0) ctx.write('You have not added any commands that never run.\n');
          for (const p of res.patterns) ctx.write(`  ${sanitizeDisplayText(p.id)}  ${sanitizeDisplayText(p.pattern)}${p.note ? ` (${sanitizeDisplayText(p.note)})` : ''}\n`);
          return;
        }
        if (!args[0] && ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('permissions');
          return;
        }
        if (!hasNoSlip(this, args[0], ctx)) return;
        const st = ctx.client.getState();
        const rules = await ctx.client.call<{ rules: Array<{ id: string; toolName: string; action: string; scope: string }> }>('permissions.rules.list', {});
        const nr = await ctx.client.call<{ patterns: Array<{ id: string; pattern: string }> }>('permissions.neverRun.list', {});
        ctx.write(`Permission mode: ${st.permissionMode}\nRules that allow or deny: ${rules.rules.length} (/rules)\nCommands that never run: ${nr.patterns.length} (/permissions never-run)\n`);
      },
    }),
    defineCommand({
      name: 'exposure',
      category: 'permissions',
      summary: 'What this chat has read from outside: see it or empty the list',
      usage: '/exposure [clear]',
      complete: (a) => (a.length <= 1 ? ['clear'] : []),
      async run(args, ctx) {
        if ((args[0] ?? '').toLowerCase() === 'clear') {
          const res = await ctx.client.call<{ cleared: boolean }>('exposure.clear', { sessionId: ctx.sessionId });
          ctx.write(res.cleared
            ? 'The list is empty: what this chat has read from outside counts no more.\n'
            : 'This chat has read nothing from outside.\n');
          return;
        }
        if (!args[0] && ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('permissions', { initialTab: 'exposure' });
          return;
        }
        if (!hasNoSlip(this, args[0], ctx)) return;
        const res = await ctx.client.call<{
          sessionId: string;
          exposures: Array<{ surface: string; origin: string; at: number }>;
        }>('exposure.list', { sessionId: ctx.sessionId });
        const exposures = res.exposures ?? [];
        if (exposures.length === 0) {
          ctx.write('This chat has read nothing from outside.\n');
          return;
        }
        ctx.write(`This chat has read from outside (${exposures.length}):\n`);
        for (const e of exposures) {
          ctx.write(`  - [${sanitizeDisplayText(e.surface)}] ${sanitizeDisplayText(e.origin)} (${new Date(e.at).toLocaleString(DATE_LANGUAGE, { dateStyle: 'medium', timeStyle: 'short' })})\n`);
        }
        ctx.write('`/exposure clear` empties the list.\n');
      },
    }),
    defineCommand({
      name: 'rules',
      category: 'permissions',
      summary: 'The rules that allow or deny something to GoodVibes\' own agent: see, add or remove one',
      usage: '/rules [list|add <allow|deny> <tool> [workspace|always]|revoke <id>]',
      complete: (a) => (a.length <= 1 ? ['list', 'add', 'revoke'] : a[0] === 'add' && a.length === 2 ? ['allow', 'deny'] : []),
      async run(args, ctx) {
        if (args[0] === 'revoke' && args[1]) {
          const { revoked } = await ctx.client.call<{ readonly revoked?: boolean }>('permissions.rules.revoke', { id: args[1] });
          ctx.write(revoked === false ? `There is no rule "${sanitizeDisplayText(args[1])}".\n` : `The rule ${sanitizeDisplayText(args[1])} is gone.\n`);
          return;
        }
        if (args[0] === 'add' && (args[1] === 'allow' || args[1] === 'deny') && args[2]) {
          const scope = args[3] === 'always' ? 'always' : 'workspace';
          const answer = await ctx.client.call<SavedRules<SavedRule>>('permissions.rules.add', {
            scope,
            action: args[1],
            toolName: args[2],
            ...(scope === 'workspace' ? { workspaceRoot: ctx.cwd } : {}),
          });
          if (answer.saved?.remark) {
            ctx.write(`${sanitizeDisplayText(savedRuleNotice(answer))}\n`);
            return;
          }
          const place = scope === 'always' ? 'everywhere' : projectPlace(ctx.cwd, ctx.client.getState());
          ctx.write(`${sanitizeDisplayText(args[2])} is ${args[1] === 'allow' ? 'allowed' : 'denied'} ${sanitizeDisplayText(place)} from now on.\n`);
          return;
        }
        if (!hasNoSlip(this, args[0], ctx)) return;
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('permissions', { initialTab: 'rules' });
          return;
        }
        const res = await ctx.client.call<{ rules: Array<SavedRule & { readonly id: string; readonly toolName: string; readonly action: string }> }>('permissions.rules.list', {});
        if (res.rules.length === 0) { ctx.write('There are no rules yet.\n'); return; }
        for (const r of res.rules) {
          ctx.write(`  ${sanitizeDisplayText(r.id)}  ${sanitizeDisplayText(r.action).padEnd(5)} ${sanitizeDisplayText(r.toolName)}: ${sanitizeDisplayText([ruleLine(r, ctx.client.getState()), r.remark].filter(Boolean).join('. '))}\n`);
        }
      },
    }),
    defineCommand({
      name: 'approve',
      category: 'permissions',
      summary: 'Approve what the agent asks for',
      usage: '/approve <id> [once|session|workspace|always]',
      complete: (a, approvals) => {
        if (a.length !== 2) return [];
        const card = approvals?.find((p) => p.id === a[0]);
        const offered = card ? approvalChoices(card) : undefined;
        return ['once', 'session', 'workspace', 'always'].filter((s) => !offered || offered.some((o) => o === s));
      },
      async run(args, ctx) {
        const id = args[0];
        if (!id) { ctx.write('Usage: /approve <id> [once|session|workspace|always]\n'); return; }
        const scope = args[1] === 'session' || args[1] === 'workspace' || args[1] === 'always' ? args[1] : 'once';
        const card = ctx.client.getState().approvals.find((p) => p.id === id);
        if (card && !approvalChoices(card).includes(scope)) {
          ctx.write(`${unofferedApprovalText(card, scope)}\n`);
          return;
        }
        const res = await ctx.client.call<{ scope?: ApprovalScope }>('approval.resolve', { approvalId: id, approved: true, scope });
        ctx.write(`${approvedText(res?.scope)}: ${sanitizeDisplayText(id)}.\n`);
      },
    }),
    defineCommand({
      name: 'deny',
      category: 'permissions',
      summary: 'Deny what the agent asks for',
      usage: '/deny <id> [why]',
      async run(args, ctx) {
        const [id, ...words] = args;
        if (!id) { ctx.write('Usage: /deny <id> [why]\n'); return; }
        const reason = words.join(' ');
        await ctx.client.call('approval.resolve', { approvalId: id, approved: false, ...(reason ? { reason } : {}) });
        ctx.write(`Denied ${sanitizeDisplayText(id)}.\n`);
      },
    }),
    defineCommand({
      name: 'trust',
      category: 'permissions',
      summary: 'Trust a folder, this one when you name none',
      usage: '/trust [path]',
      async run(args, ctx) {
        const { path } = await ctx.client.call<{ path: string }>('workspace.trust.set', { path: folderNamed(ctx, args), trusted: true });
        ctx.write(`GoodVibes trusts this folder now: ${sanitizeDisplayText(path)}\n`);
      },
    }),
    defineCommand({
      name: 'untrust',
      category: 'permissions',
      summary: 'Trust a folder no more, this one when you name none',
      usage: '/untrust [path]',
      async run(args, ctx) {
        const { path } = await ctx.client.call<{ path: string }>('workspace.trust.set', { path: folderNamed(ctx, args), trusted: false });
        ctx.write(`GoodVibes doesn't trust this folder any more: ${sanitizeDisplayText(path)}\n`);
      },
    }),

    // --- Workspace, Git & Checkpoints ---
    defineCommand({
      name: 'diff',
      category: 'workspace',
      summary: 'What changed in this folder: review, stage, revert and commit it',
      usage: '/diff',
      async run(_args, ctx) {
        if (ctx.sshActive) {
          ctx.write(`${CHANGES_OVER_SSH}\n`);
          return;
        }
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('changes');
          return;
        }
        ctx.write(await listChangedFiles((method, params) => ctx.client.call(method, params), ctx.cwd));
      },
    }),
    defineCommand({
      name: 'changes',
      category: 'workspace',
      summary: 'What changed in this folder, line by line',
      usage: '/changes',
      async run(_args, ctx) {
        if (ctx.sshActive) {
          ctx.write(`${CHANGES_OVER_SSH}\n`);
          return;
        }
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('changes');
          return;
        }
        ctx.write(await readChangesAsText((method, params) => ctx.client.call(method, params), ctx.cwd));
      },
    }),
    defineCommand({
      name: 'checkpoint',
      category: 'workspace',
      summary: 'Checkpoints: keep one of your files now, see them, or go back to one with the files and the chat',
      usage: '/checkpoint [create|list|restore <id>]',
      complete: (a) => (a.length <= 1 ? ['create', 'list', 'restore'] : []),
      async run(args, ctx) {
        if (ctx.sshActive) {
          ctx.write(`${CHECKPOINTS_OVER_SSH}\n`);
          return;
        }
        if (args[0] === 'list') {
          if (ctx.openWorkspaceModal) {
            await ctx.openWorkspaceModal('checkpoints');
            return;
          }
          ctx.write(formatMultiRepoCheckpointList(await checkpointsOf(ctx.client, ctx.sessionId)));
          return;
        }
        if (args[0] === 'restore' && args[1]) {
          const cps = ctx.client.getState().checkpointsBySession[ctx.sessionId] ?? [];
          const target = cps.find((c) => c.id === args[1] || c.commitSha.startsWith(args[1]!));
          if (!target) { ctx.write(`Checkpoint not found: ${sanitizeDisplayText(args[1])}\n`); return; }
          ctx.write(await backToCheckpoint(ctx, target));
          return;
        }
        if (!hasNoSlip(this, args[0], ctx, 'create')) return;
        const cp = await ctx.client.call<CheckpointRecord & KeptAnswer>('git.checkpoint.create', {
          cwd: ctx.cwd,
          sessionId: ctx.sessionId,
          turnNumber: ctx.nextCheckpointNum(),
        });
        const held = sanitizeDisplayText(describeKept(cp));
        ctx.write(`Checkpoint saved:${formatCheckpointLine(cp)}\n${held && `${held}.\n`}`);
      },
    }),
    defineCommand({
      name: 'rollback',
      category: 'workspace',
      summary: 'Go back to a checkpoint with the files and the chat, by its ID',
      usage: '/rollback <checkpointId>',
      async run(args, ctx) {
        if (ctx.sshActive) {
          ctx.write(`${CHECKPOINTS_OVER_SSH}\n`);
          return;
        }
        const id = args[0]?.trim();
        if (!id) {
          ctx.write('Usage: /rollback <checkpointId> (run /checkpoint list to see available checkpoints).\n');
          return;
        }
        const cps = ctx.client.getState().checkpointsBySession[ctx.sessionId] ?? [];
        const target = cps.find((c) => c.id === id || c.commitSha.startsWith(id));
        if (!target) { ctx.write(`No matching checkpoint to roll back to: ${sanitizeDisplayText(id)}\n`); return; }
        ctx.write(await backToCheckpoint(ctx, target));
      },
    }),
    defineCommand({
      name: 'worktrees',
      category: 'workspace',
      summary: 'Git worktrees: see, make or remove one',
      usage: '/worktrees [list|create <branch>|remove <path>]',
      complete: (a) => (a.length <= 1 ? ['list', 'create', 'remove'] : []),
      async run(args, ctx) {
        if (ctx.sshActive) {
          ctx.write(`${WORKTREES_OVER_SSH}\n`);
          return;
        }
        if (args[0] === 'create' && args[1]) {
          const safe = toBranchName(args[1]);
          await ctx.client.call('git.worktree.create', { repoRoot: projectFolder(ctx), branchName: safe });
          ctx.write(`Created worktree for branch "${safe}".\n`);
          return;
        }
        if (args[0] === 'remove' && args[1]) {
          const worktree = { repoRoot: projectFolder(ctx), worktreePath: typedPath(ctx, args, 1) };
          const loss = await ctx.client.call<WorktreeLoss>('git.worktree.inspect', worktree);
          if (loss.lost.length > 0) {
            ctx.write(`This is only in ${sanitizeDisplayText(worktreeName(loss))}, so it was not removed:\n`);
            for (const line of loss.lost) ctx.write(`  ${sanitizeDisplayText(line)}\n`);
          }
          for (const note of loss.notes) ctx.write(`${sanitizeDisplayText(note)}\n`);
          if (loss.lost.length > 0) {
            ctx.write('The Worktrees screen (/worktrees) can remove it anyway.\n');
            return;
          }
          await ctx.client.call('git.worktree.remove', { ...worktree, confirmed: loss.state });
          ctx.write(`Removed ${sanitizeDisplayText(worktreeName(loss))}.\n`);
          return;
        }
        if (!hasNoSlip(this, args[0], ctx)) return;
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('worktrees');
          return;
        }
        const res = await ctx.client.call<{ worktrees: Array<{ branch: string; path: string; isMain: boolean }> }>('git.worktree.list', { cwd: ctx.cwd });
        for (const w of res.worktrees) ctx.write(`  ${sanitizeDisplayText(w.branch)}${w.isMain ? ' (main)' : ''} — ${sanitizeDisplayText(w.path)}\n`);
      },
    }),

    // --- Opt-in Modules & Integrations ---
    defineCommand({
      name: 'modules',
      category: 'system',
      summary: 'Turn modules on and off',
      usage: '/modules [enable|disable <id>]',
      complete: (a) => (a.length <= 1 ? ['enable', 'disable'] : []),
      async run(args, ctx) {
        if ((args[0] === 'enable' || args[0] === 'disable') && args[1]) {
          if (ctx.sshActive) {
            ctx.write(`${MODULE_SWITCH_OVER_SSH}\n`);
            return;
          }
          await ctx.client.call('modules.setEnabled', { moduleId: args[1], enabled: args[0] === 'enable' });
          ctx.write(`${sanitizeDisplayText(args[1])} is switched ${args[0] === 'enable' ? 'on' : 'off'}.\n`);
          return;
        }
        if (!args[0] && ctx.openWorkspaceModal) {
          if (ctx.sshActive) {
            ctx.write(`${MODULE_SWITCH_OVER_SSH}\n`);
            return;
          }
          await ctx.openWorkspaceModal('modules');
          return;
        }
        if (!hasNoSlip(this, args[0], ctx)) return;
        const res = await ctx.client.call<{ modules: ListedModule[] }>('modules.list', {});
        const lines = res.modules.map((m) => `  ${moduleMark(m)} ${sanitizeDisplayText(m.id)} — ${moduleText(m)}`);
        ctx.write(`Modules:\n${lines.join('\n')}\n`);
      },
    }),
    defineCommand({
      name: 'mcp',
      category: 'system',
      summary: 'MCP servers, which give the agent more tools: add, change, remove or import one',
      usage: '/mcp [list|add <id> <url|cmd...>|reconnect <id>|remove <id>|import]',
      complete: (a) => (a.length <= 1 ? ['list', 'add', 'reconnect', 'remove', 'import'] : []),
      async run(args, ctx) {
        if (args[0] === 'import') {
          if (ctx.sshActive) {
            ctx.write(`${MCP_OVER_SSH}\n`);
            return;
          }
          const res = await ctx.client.call<McpImport>('mcp.servers.importProjectConfig', { workspaceRoot: ctx.cwd, waitForStart: false });
          ctx.write(`${mcpImportText(res)}\n${res.imported.length > 0 ? `${SEE_STARTS}\n` : ''}`);
          return;
        }
        if (args[0] === 'reconnect' && args[1]) {
          if (ctx.sshActive) {
            ctx.write(`${MCP_OVER_SSH}\n`);
            return;
          }
          const res = await ctx.client.call<{ id: string; toolNames: string[]; afterCalls?: boolean; isStarting?: boolean }>('mcp.servers.reconnect', {
            id: args[1],
            waitForStart: false,
          });
          const name = `MCP server "${sanitizeDisplayText(res.id)}"`;
          ctx.write(
            res.isStarting ? `Starting ${name}… ${SEE_STARTS}\n`
              : res.afterCalls ? `${name}: ${mcpServerAfterCallsLine('reconnect')}\n`
              : `Reconnected ${name} (${toolCountText(res.toolNames.length)}).\n`,
          );
          return;
        }
        if (args[0] === 'remove' && args[1]) {
          if (ctx.sshActive) {
            ctx.write(`${MCP_OVER_SSH}\n`);
            return;
          }
          ctx.write(mcpRemovalText(args[1], await ctx.client.call<McpRemoval>('mcp.servers.remove', { id: args[1] })));
          return;
        }
        if (args[0] === 'add' && args[1] && args[2]) {
          if (ctx.sshActive) {
            ctx.write(`${MCP_OVER_SSH}\n`);
            return;
          }
          const isHttp = /^https?:\/\//i.test(args[2]);
          const project = projectFolder(ctx);
          await ctx.client.call('mcp.servers.add', {
            id: args[1],
            project,
            ...(isHttp ? { transport: 'http', url: args[2] } : { transport: 'stdio', command: splitCommandLine(typedAfter(ctx, args, 2)), cwd: project }),
            waitForStart: false,
          });
          ctx.write(`Saved MCP server "${sanitizeDisplayText(args[1])}" for this project. Starting… ${SEE_STARTS}\n`);
          return;
        }
        if (!args[0] && ctx.openWorkspaceModal) {
          if (ctx.sshActive) {
            ctx.write(`${MCP_OVER_SSH}\n`);
            return;
          }
          await ctx.openWorkspaceModal('mcp');
          return;
        }
        if (!hasNoSlip(this, args[0], ctx)) return;
        const { servers } = await ctx.client.call<{ servers: readonly ListedMcpServer[] }>('mcp.servers.list', {});
        ctx.write(mcpServerListText(servers));
      },
    }),
    defineCommand({
      name: 'secret',
      category: 'system',
      summary: 'Keys and passwords GoodVibes keeps encrypted: store, see the names or delete one',
      usage: '/secret [list|set <key> <value>|delete <key>]',
      secretArgIndices: [2],
      complete: (a) => (a.length <= 1 ? ['list', 'set', 'delete'] : []),
      async run(args, ctx) {
        if (args[0] === 'set' && args[1] && args[2]) {
          await storeTyped(ctx, args[1], typedAfter(ctx, args, 2));
          return;
        }
        if (args[0] === 'delete' && args[1]) {
          const res = await ctx.client.call<DeletedKey>('secrets.delete', { key: args[1] });
          const said = [res.deleted ? `"${args[1]}" is deleted.` : undefined, deletedKeyNote(args[1], res)].filter(Boolean).join(' ');
          ctx.write(`${sanitizeDisplayText(said)}\n`);
          return;
        }
        if (!hasNoSlip(this, args[0], ctx)) return;
        const res = await ctx.client.call<ListedKeys>('secrets.list', {});
        if (res.secrets.length === 0) { ctx.write('No keys or passwords are stored yet.\n'); return; }
        for (const s of res.secrets) ctx.write(`  ${sanitizeDisplayText(s.key)} (${sanitizeDisplayText(s.scope)})\n`);
        for (const note of listedKeysNotes(res)) ctx.write(`${sanitizeDisplayText(note)}\n`);
      },
    }),
    defineCommand({
      name: 'settings',
      aliases: ['config'],
      category: 'system',
      summary: 'All settings of GoodVibes',
      usage: '/settings [get|set <key> [value]]',
      complete: (a) => (a.length <= 1 ? ['get', 'set'] : []),
      async run(args, ctx) {
        if (args[0] === 'get' && args[1]) {
          const res = await ctx.client.call<{ key: string; value: unknown }>('settings.get', { key: args[1] });
          ctx.write(`${sanitizeDisplayText(res.key)} = ${stripAllAnsi(JSON.stringify(res.value) ?? 'undefined')}\n`);
          return;
        }
        if (args[0] === 'set' && args[1] && args[2] !== undefined) {
          let val: unknown = typedAfter(ctx, args, 2);
          try { val = JSON.parse(String(val)); } catch { /* string */ }
          if (ctx.sshActive && isDisallowedSshDriverSetting(args[1], val)) {
            ctx.write(`${PROGRAM_OVER_SSH}\n`);
            return;
          }
          if (ctx.sshActive && (args[1].toLowerCase() === 'modules.enabled' || args[1].toLowerCase().startsWith('modules.'))) {
            ctx.write(`${MODULE_SWITCH_OVER_SSH}\n`);
            return;
          }
          const problem = await whyNoSuchName(ctx.client, args[1], val || null, ctx.dataDir);
          ctx.write(`${sanitizeDisplayText(problem ?? storedSettingLine(args[1], await ctx.client.call<StoredSetting>('settings.set', { key: args[1], value: val })))}\n`);
          return;
        }
        if (!args[0] && ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('settings');
          return;
        }
        ctx.write('Usage: /settings [get|set <key> [value]]\n');
      },
    }),
    defineCommand({
      name: 'memory',
      category: 'modules',
      summary: 'What GoodVibes remembers in every chat: see, search, save or delete it',
      usage: '/memory [list|search <q>|save <title> :: <content>|delete <id>]',
      complete: (a) => (a.length <= 1 ? ['list', 'search', 'save', 'delete'] : []),
      async run(args, ctx) {
        if (args[0] === 'save') {
          const memory = titleAndText(typedAfter(ctx, args, 1));
          if (!memory) { ctx.write('Usage: /memory save <title> :: <content>\n'); return; }
          const saved = await callModule<{ id: string }>(ctx, 'memory.save', { title: memory.title, content: memory.text });
          ctx.write(changedLine('memory', saved.id, true, 'saved'));
          return;
        }
        if (args[0] === 'delete') {
          if (!args[1]) { ctx.write('Usage: /memory delete <id>\n'); return; }
          const { deleted } = await callModule<{ deleted?: boolean }>(ctx, 'memory.delete', { id: args[1] });
          ctx.write(changedLine('memory', args[1], deleted, 'deleted'));
          return;
        }
        const q = args[0] === 'search' ? args.slice(1).join(' ').trim() : (args[0] === 'list' ? '' : args.join(' ').trim());
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('memory', q ? { initialQuery: q } : undefined);
          return;
        }
        const memories = await readWholeList(async (offset) => {
          const res = await callModule<{ memories: ListedMemory[]; total?: number }>(
            ctx, q ? 'memory.search' : 'memory.list', q ? { query: q, limit: 100, offset } : { limit: 500, offset },
          );
          // A daemon up to 4.4.0 gives no total, and only the first ones
          return { items: res.memories, total: res.total ?? 0 };
        });
        ctx.write(memoryLines(memories, q !== ''));
      },
    }),
    defineCommand({
      name: 'knowledge',
      category: 'modules',
      summary: 'Search, save or delete what GoodVibes knows',
      usage: '/knowledge [search <q>|save <title> :: <body>|delete <id>]',
      complete: (a) => (a.length <= 1 ? ['search', 'save', 'delete'] : []),
      async run(args, ctx) {
        if (args[0] === 'save') {
          const entry = titleAndText(typedAfter(ctx, args, 1));
          if (!entry) { ctx.write('Usage: /knowledge save <title> :: <body>\n'); return; }
          const n = await callModule<{ id: string }>(ctx, 'knowledge.upsertNode', { title: entry.title, body: entry.text });
          ctx.write(changedLine('entry', n.id, true, 'saved'));
          return;
        }
        if (args[0] === 'delete') {
          if (!args[1]) { ctx.write('Usage: /knowledge delete <id>\n'); return; }
          const { deleted } = await callModule<{ deleted?: boolean }>(ctx, 'knowledge.deleteNode', { id: args[1] });
          ctx.write(changedLine('entry', args[1], deleted, 'deleted'));
          return;
        }
        const query = args[0] === 'search' ? args.slice(1).join(' ').trim() : args.join(' ').trim();
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('knowledge', query ? { initialQuery: query } : undefined);
          return;
        }
        const { nodes } = await readKnowledge((method, params) => callModule(ctx, method, params), query, 0);
        ctx.write(knowledgeLines(nodes, query !== ''));
      },
    }),
    defineCommand({
      name: 'skills',
      category: 'modules',
      summary: 'Skills, which tell the agent how a task is done: read, approve or turn one on and off',
      usage: '/skills [list|discover|read <id>|approve <id>|reject <id>|enable <id>|disable <id>]',
      complete: (a) => (a.length <= 1 ? ['list', 'discover', 'read', 'approve', 'reject', 'enable', 'disable'] : []),
      async run(args, ctx) {
        const project = projectFolder(ctx);
        if (args[0] === 'discover') {
          const res = await callModule<{ skills: Array<{ id: string; name: string }> }>(ctx, 'skills.discover', { projectRoot: project });
          ctx.write(foundSkillsLine(res.skills));
          return;
        }
        if (args[0] === 'read') {
          if (!args[1]) { ctx.write('Usage: /skills read <id>\n'); return; }
          const res = await callModule<{ content: string }>(ctx, 'skills.read', { id: args[1], project, allowUnapproved: true });
          ctx.write(`${stripAllAnsi(res.content)}\n`);
          return;
        }
        if (args[0] === 'approve' || args[0] === 'reject' || args[0] === 'enable' || args[0] === 'disable') {
          const act = args[0];
          const skillId = args[1];
          if (!skillId) { ctx.write(`Usage: /skills ${act} <id>\n`); return; }
          const patch =
            act === 'approve'
              ? { id: skillId, reviewState: 'approved' }
              : act === 'reject'
                ? { id: skillId, reviewState: 'rejected' }
                : act === 'enable'
                  ? { id: skillId, enabled: true }
                  : { id: skillId, enabled: false };
          const updated = await callModule<ChangedSkill>(
            ctx,
            'skills.governance',
            { ...patch, project },
          );
          ctx.write(changedSkillLine(updated));
          return;
        }
        if (!hasNoSlip(this, args[0], ctx)) return;
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('skills');
          return;
        }
        await callModule(ctx, 'skills.discover', { projectRoot: project });
        ctx.write(skillLines(await callModule<SkillList>(ctx, 'skills.list', { project })));
      },
    }),
    defineCommand({
      name: 'hooks',
      category: 'modules',
      summary: 'Hooks, which run by themselves when something happens: see, add or remove one',
      usage: '/hooks [list|add <stage> <pattern> <action> [--command <cmd>|--http <url>] [--timeout <seconds>] [--allow-internal] [--async] <msg...>|remove <id>]',
      complete: (a) => (a.length <= 1 ? ['list', 'add', 'remove'] : []),
      async run(args, ctx) {
        if (args[0] === 'remove' && args[1]) {
          const { removed } = await callModule<{ removed?: boolean }>(ctx, 'hooks.remove', { id: args[1] });
          ctx.write(changedLine('hook', args[1], removed, 'removed'));
          return;
        }
        if (args[0] === 'add') {
          const [, stage, toolPattern, action, ...rest] = wordsWithQuotes(typedAfter(ctx, args));
          if (!stage || !toolPattern || !action) {
            ctx.write('Usage: /hooks add <stage> <pattern> <action> [--command <cmd>|--http <url>] [--timeout <seconds>] [--allow-internal] [--async] [msg...]\n');
            return;
          }
          let command: string | undefined;
          let httpUrl: string | undefined;
          let timeout: number | null | undefined = null;
          let allowInternal = false;
          let asyncBackground = false;
          const msgParts: string[] = [];
          for (let i = 0; i < rest.length; i += 1) {
            const tok = rest[i]!;
            if (tok === '--command' && rest[i + 1]) {
              command = rest[i + 1]!;
              i += 1;
            } else if (tok.startsWith('--command=')) {
              command = tok.slice('--command='.length);
            } else if ((tok === '--http' || tok === '--url') && rest[i + 1]) {
              httpUrl = rest[i + 1]!;
              i += 1;
            } else if (tok.startsWith('--http=')) {
              httpUrl = tok.slice('--http='.length);
            } else if (tok.startsWith('--url=')) {
              httpUrl = tok.slice('--url='.length);
            } else if (tok === '--timeout') {
              timeout = hookTimeoutOf(rest[i + 1] ?? '-');
              i += 1;
            } else if (tok.startsWith('--timeout=')) {
              timeout = hookTimeoutOf(tok.slice('--timeout='.length));
            } else if (tok === '--allow-internal') {
              allowInternal = true;
            } else if (tok === '--async') {
              asyncBackground = true;
            } else {
              msgParts.push(tok);
            }
          }
          if (command && httpUrl) {
            ctx.write('A hook either runs a command or calls an address: give --command or --http, not both.\n');
            return;
          }
          if (timeout === undefined) {
            ctx.write('--timeout takes the seconds after which the hook is ended, such as --timeout 30.\n');
            return;
          }
          const runner: 'command' | 'http' | undefined = command ? 'command' : httpUrl ? 'http' : undefined;
          const message = msgParts.join(' ').trim()
            || (command ? `Command hook: ${command}` : httpUrl ? `HTTP hook: ${httpUrl}` : '');
          if (!message) {
            ctx.write('Usage: /hooks add <stage> <pattern> <action> [--command <cmd>|--http <url>] <msg...>\n');
            return;
          }
          const h = await callModule<{ id: string }>(ctx, 'hooks.register', {
            name: `${stage}-${toolPattern}`,
            stage,
            toolPattern,
            action,
            message,
            ...(runner ? { runner } : {}),
            ...(command ? { command } : {}),
            ...(httpUrl ? { url: httpUrl } : {}),
            ...(allowInternal ? { allowInternal: true } : {}),
            ...(asyncBackground ? { asyncBackground: true } : {}),
            ...(timeout === null ? {} : { timeout }),
          });
          ctx.write(`The hook is saved (${sanitizeDisplayText(h.id)}).${runner === 'command' ? ' It runs your command.' : runner === 'http' ? ' It calls your address.' : ''}\n`);
          return;
        }
        if (!hasNoSlip(this, args[0], ctx)) return;
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('hooks');
          return;
        }
        const { rules } = await callModule<{ rules: ListedHook[] }>(ctx, 'hooks.list', {});
        ctx.write(hookLines(rules));
      },
    }),
    defineCommand({
      name: 'workflows',
      category: 'modules',
      summary: 'List or run workflows of several steps',
      usage: '/workflows [list|run <id> [--wait]|runs]',
      complete: (a) => (a.length <= 1 ? ['list', 'run', 'runs'] : a[0] === 'run' && a.length === 3 ? ['--wait'] : []),
      async run(args, ctx) {
        if (args[0] === 'run') {
          const runArgs = args.slice(1);
          const wait = runArgs.includes('--wait');
          const workflowId = runArgs.find((tok) => tok !== '--wait');
          if (!workflowId) {
            ctx.write('Usage: /workflows run <id> [--wait]\n');
            return;
          }
          const started = await callModule<{ readonly runId: string; readonly status: string }>(
            ctx,
            'workflows.start',
            { workflowId, from: { sessionId: ctx.sessionId } },
          );
          if (!wait) {
            ctx.write(startedRunLine(started.runId, '/workflows runs'));
            return;
          }
          ctx.write(endedRunLines(await waitForWorkflowRunCompletion(ctx.client, started.runId, started, {
            onAsked: (step) => ctx.write(askedRunLines(started.runId, step)),
          })));
          return;
        }
        if (args[0] === 'runs') {
          const runs = await readWholeList(async (offset) => {
            const page = await callModule<{ runs: ListedRun[]; total?: number }>(
              ctx, 'workflows.runs', { limit: 500, offset, withOutput: false },
            );
            return { items: page.runs.map((r) => ({ ...r, id: r.runId })), total: page.total ?? page.runs.length };
          });
          ctx.write(workflowRunLines(runs));
          return;
        }
        if (!hasNoSlip(this, args[0], ctx)) return;
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('workflows');
          return;
        }
        const { workflows } = await callModule<{ workflows: Array<ListedWorkflow & { projectId?: string }> }>(ctx, 'workflows.list', {});
        ctx.write(workflowLines(withProject(workflows, ctx.client.getState().projects)));
      },
    }),
    defineCommand({
      name: 'schedules',
      category: 'modules',
      summary: 'Create, switch and delete schedules, and see when they ran',
      usage: '/schedules [list|toggle <id> <on|off>|delete <id>]',
      complete: (a) => (a.length <= 1 ? ['list', 'toggle', 'delete'] : []),
      async run(args, ctx) {
        if (args[0] === 'toggle' && args[1] && args[2]) {
          const wanted = args[2].toLowerCase();
          if (wanted !== 'on' && wanted !== 'off') {
            ctx.write('Usage: /schedules toggle <id> <on|off>\n');
            return;
          }
          const enabled = wanted === 'on';
          const { ok } = await callModule<{ ok?: boolean }>(ctx, 'schedules.toggle', { id: args[1], enabled });
          ctx.write(changedLine('schedule', args[1], ok, enabled ? 'switched on' : 'switched off'));
          return;
        }
        if (args[0] === 'delete' && args[1]) {
          const { deleted } = await callModule<{ deleted?: boolean }>(ctx, 'schedules.delete', { id: args[1] });
          ctx.write(changedLine('schedule', args[1], deleted, 'deleted'));
          return;
        }
        if (!hasNoSlip(this, args[0], ctx)) return;
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('schedules');
          return;
        }
        const listed = await callModule<ScheduleList>(ctx, 'schedules.list', {});
        ctx.write(scheduleLines({ ...listed, schedules: withProject(listed.schedules, ctx.client.getState().projects) }));
      },
    }),
    defineCommand({
      name: 'channels',
      category: 'modules',
      summary: 'Messaging channels such as Slack and Telegram: connect one or send a message',
      usage: '/channels [list|send <channelId> <message...>]',
      complete: (a) => (a.length <= 1 ? ['list', 'send'] : []),
      async run(args, ctx) {
        if (args[0] === 'send' && args[1] && args.length >= 3) {
          await sendToChannel((method, params) => callModule(ctx, method, params), args[1], typedAfter(ctx, args, 2));
          ctx.write(sentLine(args[1]));
          return;
        }
        if (!hasNoSlip(this, args[0], ctx)) return;
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('channels');
          return;
        }
        const { profiles } = await callModule<{ profiles: ListedChannel[] }>(ctx, 'channels.listProfiles', {});
        ctx.write(channelLines(profiles));
      },
    }),
    defineCommand({
      name: 'templates',
      category: 'modules',
      summary: 'Prompt templates: see, fill in, change or delete one',
      usage: '/templates [list|render <nameOrId> [--project <projectId>] [k=v...]|delete <id>]',
      complete: (a) => (a.length <= 1 ? ['list', 'render', 'delete'] : []),
      async run(args, ctx) {
        const activeSessionProjectId =
          ctx.client.getState().sessions.find((s) => s.id === ctx.sessionId)?.projectId
          ?? ctx.projectId;
        if (args[0] === 'delete' && args[1]) {
          const { deleted } = await callModule<{ deleted?: boolean }>(ctx, 'templates.delete', { id: args[1] });
          ctx.write(changedLine('template', args[1], deleted, 'deleted'));
          return;
        }
        if (args[0] === 'render' && args[1]) {
          const values: Record<string, string> = {};
          let explicitProjectId: string | undefined;
          const [nameOrId = '', ...tail] = wordsWithQuotes(typedAfter(ctx, args, 1));
          for (let i = 0; i < tail.length; i += 1) {
            const tok = tail[i]!;
            if (tok === '--project' && tail[i + 1]) {
              explicitProjectId = tail[i + 1]!.trim() || undefined;
              i += 1;
              continue;
            }
            if (tok.startsWith('--project=')) {
              explicitProjectId = tok.slice('--project='.length).trim() || undefined;
              continue;
            }
            const idx = tok.indexOf('=');
            if (idx > 0) values[tok.slice(0, idx)] = tok.slice(idx + 1);
          }
          const resolvedProjectId = explicitProjectId ?? activeSessionProjectId;
          const res = await callModule<{ rendered: string }>(ctx, 'templates.render', {
            nameOrId,
            values,
            ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
          });
          ctx.write(`${stripAllAnsi(res.rendered)}\n`);
          return;
        }
        if (!hasNoSlip(this, args[0], ctx)) return;
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('templates');
          return;
        }
        const templates = await listTemplates((method, params) => callModule(ctx, method, params), activeSessionProjectId);
        if (templates.length === 0) { ctx.write('There are no templates yet.\n'); return; }
        for (const t of templates) {
          const scopeTag = t.projectId ? ` [project:${sanitizeDisplayText(t.projectId)}]` : '';
          ctx.write(`  ${sanitizeDisplayText(t.id)}  ${sanitizeDisplayText(t.name)}${scopeTag} (${t.variables.map(sanitizeDisplayText).join(', ') || 'nothing to fill in'})\n`);
        }
      },
    }),
    defineCommand({
      name: 'browser',
      category: 'modules',
      summary: 'The pages open in the browser of the agent: see, open or close one',
      usage: '/browser [list|open <url>|close <pageId>]',
      complete: (a) => (a.length <= 1 ? ['list', 'open', 'close'] : []),
      async run(args, ctx) {
        if (args[0] === 'open' && args[1]) {
          ctx.write(pageLines([await callModule<OpenPage>(ctx, 'browser.open', { url: args[1], sessionId: ctx.sessionId })]));
          return;
        }
        if (args[0] === 'close' && args[1]) {
          const { closed } = await callModule<{ closed?: boolean }>(ctx, 'browser.close', { pageId: args[1] });
          ctx.write(changedLine('page', args[1], closed, 'closed'));
          return;
        }
        if (!hasNoSlip(this, args[0], ctx)) return;
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('browser');
          return;
        }
        const { pages } = await callModule<{ pages: OpenPage[] }>(ctx, 'browser.list', {});
        ctx.write(pageLines(pages));
      },
    }),
    defineCommand({
      name: 'tailscale',
      category: 'modules',
      summary: 'Tailscale: whether it runs, and the machines in it',
      usage: '/tailscale [status|peers]',
      complete: (a) => (a.length <= 1 ? ['status', 'peers'] : []),
      async run(args, ctx) {
        if (args[0] === 'peers') {
          const { peers } = await callModule<{ peers: TailscaleDevice[] }>(ctx, 'tailscale.peers', {});
          ctx.write(tailscaleDeviceLines(peers));
          return;
        }
        if (!hasNoSlip(this, args[0], ctx, 'status')) return;
        ctx.write(tailscaleLine(await callModule<TailscaleState>(ctx, 'tailscale.status', {})));
      },
    }),
    defineCommand({
      name: 'ssh',
      category: 'modules',
      summary: 'The SSH hosts you entered: see them or run a command on one',
      usage: '/ssh [list|exec <hostId> <command...>]',
      complete: (a) => (a.length <= 1 ? ['list', 'exec'] : []),
      async run(args, ctx) {
        if (args[0] === 'exec' && args[1] && args.length >= 3) {
          await callModule(ctx, 'ssh.hosts.list', {});
          const [{ commandInLines }, { onSshHost }, { runTypedCommand }] = await Promise.all([
            import('./cli/plain-shell-output.ts'), import('./ssh-host-command.ts'), import('./shell-command-runner.ts'),
          ]);
          await runTypedCommand({
            command: `/ssh ${typedAfter(ctx, args)}`,
            sessionId: ctx.sessionId,
            dataDir: ctx.dataDir,
            isRemote: true,
            start: onSshHost(ctx.client, args[1], typedAfter(ctx, args, 2)),
            view: ctx.commandView ?? commandInLines({ write: ctx.write, isAtLineStart: () => true, canDraw: false, isTyped: false, drawPrompt: () => {} }),
          });
          return;
        }
        if (!hasNoSlip(this, args[0], ctx)) return;
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('ssh');
          return;
        }
        const { hosts } = await callModule<{ hosts: ListedSshHost[] }>(ctx, 'ssh.hosts.list', {});
        ctx.write(sshHostLines(hosts));
      },
    }),
    defineCommand({
      name: 'cluster',
      category: 'modules',
      summary: 'Your machines as a group: let one in, connect it, take it out, or see which one a task would go to',
      usage: '/cluster [list|route <capability...>]',
      complete: (a) => (a.length <= 1 ? ['list', 'route'] : []),
      async run(args, ctx) {
        if (args[0] === 'route') {
          const { node } = await callModule<{ node: ListedMachine | null }>(ctx, 'cluster.routeJob', {
            requiredCapabilities: args.slice(1),
          });
          ctx.write(machineForTaskLine(node));
          return;
        }
        if (!hasNoSlip(this, args[0], ctx)) return;
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('cluster');
          return;
        }
        const { nodes } = await callModule<{ nodes: ListedMachine[] }>(ctx, 'cluster.listNodes', {});
        ctx.write(machineLines(nodes));
      },
    }),
    defineCommand({
      name: 'bug',
      category: 'system',
      summary: 'Show what a report of a fault should say about this installation, without keys and passwords',
      usage: '/bug [note]',
      async run(args, ctx) {
        const note = typedAfter(ctx, args) || 'Generated via TUI /bug';
        const res = await callModule<{ bundle: Record<string, unknown> }>(ctx, 'support.bundle', { note });
        ctx.write(`${JSON.stringify(res.bundle, null, 2)}\n`);
      },
    }),
    defineCommand({
      name: 'login',
      category: 'model',
      summary: 'Sign in to a subscription or a program (ChatGPT, GitHub Copilot, Claude Code, Codex, Antigravity, ACP agents) or store an API key',
      usage: '/login [openai-codex|github-copilot|claude-code|codex|antigravity|<ACP agent>|<provider> [<key>]|<ENV_KEY> <value>]',
      secretArgIndices: [1],
      complete: (a) => (a.length <= 1 ? ['openai-codex', 'github-copilot', 'claude-code', 'codex', 'antigravity', 'openai', 'anthropic', 'google', 'openrouter'] : []),
      async run(args, ctx) {
        const target = args[0]?.trim() || await readSignInProvider(ctx.client);
        if (!target) {
          await ctx.openWorkspaceModal?.('providers', { initialTab: 'subscriptions' });
          return;
        }
        const lower = target.toLowerCase();
        const subscription = SUBSCRIPTION_LOGINS[lower];
        const provider = args[1] ? await keyedProvider(ctx.client, subscription ?? target) : undefined;
        if (provider) {
          const said = await storeForProvider(ctx.client, provider, { [provider.keyName]: typedAfter(ctx, args, 1) });
          ctx.write(`${sanitizeDisplayText(said)}\n`);
          return;
        }
        if (args[1]) {
          if (!await canSignInTo(ctx.client, target)) {
            await storeTyped(ctx, target, typedAfter(ctx, args, 1));
            return;
          }
          ctx.write(`Nothing was stored: "${sanitizeDisplayText(target)}" has a sign-in of its own, and takes no key here.\n`);
        }
        const program = subscription ? undefined : await namedProgram(ctx.client, programLoginName(lower)).catch(() => undefined);
        const { lines } = ctx;
        const isRemote = ctx.sshActive === true || lines?.isRemote() === true;
        const asked = lines && !subscription && !program ? await keyedProvider(ctx.client, target) : undefined;
        if (lines && subscription) {
          await signInToSubscriptionInLines(ctx.client, subscription, lines, isRemote);
        } else if (lines && program) {
          await signInToProgramInLines(ctx.client, program, lines, isRemote);
        } else if (lines && asked && !asked.isLocal) {
          await setUpProviderInLines(ctx.client, asked, lines);
        } else {
          await ctx.openWorkspaceModal?.('providers', {
            initialQuery: subscription ?? program?.acpAgentId ?? program?.driverId ?? target,
            ...(subscription || program ? { initialTab: 'subscriptions' } : {}),
            ...(program ? { signInTo: program } : { autoConfigure: true }),
          });
        }
      },
    }),
    defineCommand({
      name: 'reload',
      category: 'session',
      summary: 'Load the plugins, the tools and this chat again',
      usage: '/reload',
      async run(_args, ctx) {
        let plugins = '';
        if (ctx.sshActive) {
          plugins = ` ${PLUGINS_OVER_SSH}`;
        } else {
          try {
            const res = await ctx.client.call<Record<string, unknown>>('plugins.reload', {});
            plugins = ` ${reloadedPluginsLine(summarizePluginsReloadResponse(res))}`;
          } catch (err) {
            if (!isUnknownMethod(err)) throw err;
          }
        }
        await ctx.onPluginsReloaded?.();
        await ctx.client.loadSessionDetail(ctx.sessionId);
        ctx.refreshStatus?.();
        ctx.write(`This chat was loaded again.${plugins}\n`);
      },
    }),
    defineCommand({
      name: 'update',
      category: 'system',
      summary: 'Update GoodVibes to the newest version, or show the installed and the newest one',
      usage: '/update [check|status]',
      complete: (a) => (a.length <= 1 ? ['check', 'status'] : []),
      async run(args, ctx) {
        const call: ProgramRpcCall = (method, params, options) => ctx.client.call(method, params, options);
        const writeLine = (text: string): void => ctx.write(`${sanitizeDisplayText(text)}\n`);
        if (args.length === 0) {
          // An update can wait for a long reply, and the next message must not wait for the update.
          void writeUpdate(call, writeLine).catch((err) => writeLine(whyNotDone('The update failed', err)));
          return;
        }
        await writeUntoldEnd(call, writeLine);
        const found = await lookForUpdate(call, true);
        writeLine(`GoodVibes ${versionLine(found)}`);
        if (!found.installed.startsWith(CLI_VERSION)) writeLine(`This window runs ${CLI_VERSION}. Open it again to use the installed version.`);
      },
    }),
    defineCommand({
      name: 'theme',
      aliases: ['themes'],
      category: 'system',
      summary: 'Choose the colors',
      usage: `/theme [list|${TUI_THEME_IDS.slice(0, 4).join('|')}|...]`,
      complete: (a) => (a.length <= 1 ? ['list', ...TUI_THEME_IDS] : []),
      async run(args, ctx) {
        const allThemes = getAllTuiThemes(ctx.dataDir);
        const validIds = [...allThemes.map((t) => t.id), 'system', 'auto'];
        const next = args[0]?.toLowerCase();
        if (!next && ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('theme');
          return;
        }
        if (!next || next === 'list') {
          const lines = allThemes.map((t) => `  ${sanitizeDisplayText(t.id).padEnd(18)} ${sanitizeDisplayText(t.name)}`);
          ctx.write(`Themes (plus "system" / "auto"):\n${lines.join('\n')}\n`);
          return;
        }
        if (!validIds.includes(next)) {
          ctx.write(`Unknown theme "${sanitizeDisplayText(next)}". Run /theme list.\n`);
          return;
        }
        ctx.setTheme(next);
        const notKept = await keepOrSay(ctx.client, 'display.theme', next);
        ctx.refreshStatus?.();
        ctx.write(`Theme: ${sanitizeDisplayText(next)}.\n${notKept ? `${stripAllAnsi(notKept)}\n` : ''}`);
      },
    }),
    defineCommand({
      name: 'setup',
      aliases: ['onboarding'],
      category: 'system',
      summary: 'Go through the setup',
      usage: '/setup',
      async run(_args, ctx) {
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('setup');
          return;
        }
        ctx.write('Run `goodvibes setup`, or press Ctrl+K in the terminal app and choose Setup.\n');
      },
    }),
    defineCommand({
      name: 'context',
      category: 'session',
      summary: 'What the model reads of this chat, and how much room is left',
      usage: '/context',
      async run(_args, ctx) {
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('context');
          return;
        }
        const msgs = ctx.client.getState().messagesBySession[ctx.sessionId] ?? [];
        const est = msgs.reduce((acc, m) => acc + Math.ceil(m.content.length / 4), 0);
        ctx.write(`This chat has ${msgs.length} ${msgs.length === 1 ? 'message' : 'messages'}, about ${est.toLocaleString()} tokens.\n`);
      },
    }),
    defineCommand({
      name: 'bookmarks',
      category: 'workspace',
      summary: 'What you bookmarked: read, copy or remove it',
      usage: '/bookmarks',
      async run(_args, ctx) {
        await ctx.openWorkspaceModal?.('bookmarks');
      },
    }),
    defineCommand({
      name: 'plugins',
      aliases: ['plugin'],
      category: 'modules',
      summary: 'Plugins: install, start, stop or remove one',
      usage: '/plugins [status|reload [<id>]|unload <id>]',
      complete: (a) => (a.length <= 1 ? ['status', 'reload', 'unload'] : []),
      run: (args, ctx) => runPluginsSlashCommand(args, ctx),
    }),
    defineCommand({
      name: 'panels',
      aliases: ['panel'],
      category: 'modules',
      summary: 'The pages plugins bring with them',
      usage: '/panels [panelId] [actionId]',
      run: (args, ctx) => runPanelsSlashCommand(args, ctx),
    }),
    defineCommand({
      name: 'hosts',
      aliases: ['host'],
      category: 'fleet',
      summary: 'The machines GoodVibes runs on: see them or go to another one',
      usage: '/hosts [nodeId|url]',
      async run(args, ctx) {
        const target = args.join(' ').trim();
        if (!target) {
          if (ctx.openWorkspaceModal) {
            await ctx.openWorkspaceModal('hosts');
            return;
          }
          const problem = ctx.dataDir === undefined ? undefined : savedHostsProblem(ctx.dataDir);
          if (problem !== undefined) ctx.write(`${sanitizeDisplayText(problem)}\n`);
          if (ctx.listHosts) {
            const listRes = await ctx.listHosts();
            ctx.write(formatCliHostList(listRes));
            return;
          }
          const initialUrl = ctx.client.getActiveRoute()?.url ?? 'ws://127.0.0.1:4878/ws';
          const fallbackCtrl = new CliMultiHostController({
            client: ctx.client,
            initialWsUrl: initialUrl,
            token: ctx.client.getAuthToken(),
          });
          try {
            const listRes = await fallbackCtrl.refreshFromClusterRoutes();
            ctx.write(formatCliHostList(listRes));
          } finally {
            fallbackCtrl.dispose();
          }
          return;
        }

        if (ctx.sshActive) {
          ctx.write(`${HOST_OVER_SSH}\n`);
          return;
        }

        if (ctx.switchHost) {
          const switched = await switchOrPair(ctx, ctx.switchHost, target);
          if (!switched) return;
          ctx.write(`You are on ${sanitizeDisplayText(switched.host.label)} (${sanitizeDisplayText(switched.host.url)}) now.\n`);
          ctx.refreshStatus?.();
          return;
        }

        ctx.write('To go to another host, start GoodVibes with "goodvibes" and use /hosts there.\n');
      },
    }),
    defineCommand({
      name: 'status',
      category: 'system',
      summary: 'Whether GoodVibes is connected, the autonomy of this chat and the program for new ones',
      usage: '/status',
      async run(_args, ctx) {
        const st = ctx.client.getState();
        const level = await ctx.client.call<{ level: AutonomyLevel }>('autonomy.get', { sessionId: ctx.sessionId })
          .then((now) => now.level, () => permissionModeToAutonomyLevel(st.permissionMode));
        ctx.write(`Connection to the service: ${st.connection}\nAutonomy: ${getAutonomyLevelSpec(level).label}\nProgram for new chats: ${nameOfProgram(st.defaultDriver)}\nChats: ${listedChats(st).length}\n`);
      },
    }),
    defineCommand({
      name: 'quit',
      aliases: ['exit'],
      category: 'system',
      summary: 'Leave GoodVibes',
      usage: '/quit',
      run(_args, ctx) {
        ctx.exit();
      },
    }),
  ];

  return commands;
}

/**
 * Exact v3 Vim composer shortcuts: ONLY bare `:q` (quit) and `:wq` (stage, commit, and quit).
 */
export function isVimQuitShortcut(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed === ':q' || trimmed === ':wq';
}

export interface WriteQuitGitChange {
  readonly action: 'add' | 'update' | 'delete' | 'rename';
  readonly path: string;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
}

export interface WriteQuitStatusFile {
  readonly path: string;
  readonly oldPath?: string | undefined;
  readonly indexStatus: string;
  readonly worktreeStatus: string;
}

function isInsideGitRepo(cwd: string): boolean {
  let cur = resolve(cwd);
  for (;;) {
    const dotGit = join(cur, '.git');
    // Codex leaves an empty folder of this name in /tmp. In a worktree it is a file
    if (isGitDir(dotGit) || statSync(dotGit, { throwIfNoEntry: false })?.isFile()) return true;
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

function formatWriteQuitList(items: readonly string[]): string {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0]!;
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

/** `path` as Git names it. */
function topLevelScope(path: string): string {
  const normalized = path.replace(/^\.\/+/, '');
  if (!normalized) return 'root';
  const [first] = normalized.split('/');
  return first && first.length > 0 ? first : 'root';
}

function summarizeWriteQuitScopes(changes: readonly WriteQuitGitChange[]): string | null {
  const scopes = Array.from(new Set(changes.map((c) => topLevelScope(c.path)).filter(Boolean)));
  if (scopes.length === 0) return null;
  if (scopes.length <= 3) {
    return scopes.length === 1 ? `${scopes[0]} files` : `${formatWriteQuitList(scopes)} files`;
  }
  return `${changes.length} files`;
}

function shortWriteQuitPath(path: string): string {
  return path.length > 42 ? basename(path) : path;
}

export function collectWriteQuitChanges(files: readonly WriteQuitStatusFile[]): WriteQuitGitChange[] {
  const changes = new Map<string, WriteQuitGitChange>();
  for (const f of files) {
    const idx = f.indexStatus;
    const wt = f.worktreeStatus;
    if (idx === 'R' || wt === 'R') {
      changes.set(f.path, { action: 'rename', path: f.path, from: f.oldPath ?? f.path, to: f.path });
    } else if (idx === '?' || wt === '?' || idx === 'A') {
      if (!changes.has(f.path)) changes.set(f.path, { action: 'add', path: f.path });
    } else if (idx === 'D' || wt === 'D') {
      if (!changes.has(f.path)) changes.set(f.path, { action: 'delete', path: f.path });
    } else if (!changes.has(f.path)) {
      changes.set(f.path, { action: 'update', path: f.path });
    }
  }
  return Array.from(changes.values()).sort((a, b) => a.path.localeCompare(b.path));
}

export function buildWriteQuitCommitMessage(changes: readonly WriteQuitGitChange[]): string {
  if (changes.length === 0) return 'Update working tree';
  if (changes.length === 1) {
    const change = changes[0]!;
    if (change.action === 'rename') {
      return `Rename ${shortWriteQuitPath(change.from ?? change.path)} to ${shortWriteQuitPath(change.to ?? change.path)}`;
    }
    const verb = change.action === 'add' ? 'Add' : change.action === 'delete' ? 'Delete' : 'Update';
    return `${verb} ${shortWriteQuitPath(change.path)}`;
  }
  const uniqueActions = Array.from(new Set(changes.map((c) => c.action)));
  if (uniqueActions.length === 1) {
    const action = uniqueActions[0]!;
    const verb = action === 'add' ? 'Add' : action === 'delete' ? 'Delete' : action === 'rename' ? 'Rename' : 'Update';
    const scopeLabel = summarizeWriteQuitScopes(changes);
    return scopeLabel ? `${verb} ${scopeLabel}` : `${verb} ${changes.length} files`;
  }
  const scopeLabel = summarizeWriteQuitScopes(changes);
  return scopeLabel ? `Update ${scopeLabel}` : `Update ${changes.length} files`;
}

/** Goes to another host. For one that needs a pairing code the line mode asks here; the full screen has a form for it. */
async function switchOrPair(
  { dataDir, lines }: SlashCommandContext,
  switchHost: (target: string) => Promise<CliHostSwitchResult>,
  target: string,
): Promise<CliHostSwitchResult | undefined> {
  try {
    return await switchHost(target);
  } catch (err) {
    if (!(err instanceof HostNotPairedError)) throw err;
    if (!lines || dataDir === undefined) throw new Error(`${err.message} Choose it under Hosts in the menu to enter the code.`, { cause: err });
    lines.write(`${err.message} "goodvibes pair" there shows one. Ctrl+C cancels.\n`);
    let host: SavedHostProfile | undefined;
    await lines.untilStopped(async (stopped) => {
      const pairingCode = await lines.ask('Pairing code', { signal: stopped });
      if (pairingCode?.trim()) host = await saveHostHere(dataDir, { ...hostToPair(loadSavedHostProfiles(dataDir), err), pairingCode }, stopped);
    });
    return host && await switchHost(host.id);
  }
}

type WriteQuitContext = Pick<SlashCommandContext, 'client' | 'cwd' | 'dataDir' | 'write' | 'exit' | 'sshActive' | 'openWorkspaceModal' | 'lines' | 'untilClosed'>;

/** Commits, says which hook of the repository runs meanwhile, and lets the user stop it. Null when the app is closed before its end. */
async function commitBeforeQuit(ctx: WriteQuitContext, message: string): Promise<CommitResult | null> {
  const { client, cwd, lines } = ctx;
  let hook: string | undefined;
  let isOver = false;
  const commit = commitAndKeep(ctx.dataDir, client, cwd, message, (run) => {
    if (!run?.hook || run.hook === hook) return;
    // The window shows how it goes on and can stop it.
    if (!hook && !lines) void ctx.openWorkspaceModal?.('changes');
    hook = run.hook;
    ctx.write(`${commitRunLine(run)}${lines ? ' Ctrl+C stops it.' : ''}\n`);
  });
  const made = (ctx.untilClosed ? Promise.race([commit, ctx.untilClosed.then(() => null)]) : commit).finally(() => { isOver = true; });
  let force = false;
  while (lines && !isOver) {
    await lines.untilStopped(async (stopped) => {
      await Promise.race([made.catch(() => {}), new Promise((go) => { stopped.addEventListener('abort', go, { once: true }); })]);
    });
    if (isOver) break;
    const answer: { readonly stopped: boolean } = await client.call<{ readonly stopped: boolean }>('git.commit.stop', { cwd, force }).catch((err: unknown) => {
      // The commit goes on, and how it ends is still said.
      ctx.write(`${stripAllAnsi(whyNotDone(`The ${hook ? 'hook' : 'commit'} could not be stopped`, err)).trim()}\n`);
      return { stopped: false };
    });
    if (answer.stopped && !force) ctx.write(hook ? 'Stopping the hook. Ctrl+C again ends it at once.\n' : 'Stopping the commit.\n');
    force ||= answer.stopped;
  }
  return made;
}

/**
 * What `:wq` does in every chat: checks for a Git repository, stages all changes,
 * builds a descriptive commit message, waits for commit completion, and exits.
 * Non-Git directories quit cleanly; commit failures report the error and keep the session open.
 */
export async function executeWriteQuit(ctx: WriteQuitContext): Promise<void> {
  if (ctx.sshActive) {
    ctx.write('You started with --ssh, and :wq commits only on this computer. Leave with /quit.\n');
    return;
  }
  if (isOnThisComputer(ctx.client) && !isInsideGitRepo(ctx.cwd)) {
    ctx.exit();
    return;
  }
  try {
    const readFiles = async (): Promise<readonly WriteQuitStatusFile[]> => {
      const status = await ctx.client.call<{ files?: readonly WriteQuitStatusFile[] }>('git.status', { cwd: ctx.cwd });
      return Array.isArray(status?.files) ? status.files : [];
    };
    let toCommit = await readFiles();
    let leftOut: string | undefined;
    if (toCommit.some((f) => f.worktreeStatus !== ' ')) {
      ({ leftOut } = await ctx.client.call<StageResult>('git.stage', { cwd: ctx.cwd, paths: ['.'], isForCommit: true }));
      // Before that Git names a folder in which everything is new, and not the files in it.
      toCommit = (await readFiles()).filter(isInIndex);
    }
    if (leftOut && toCommit.length === 0) throw new Error(leftOut);
    if (toCommit.length === 0) {
      ctx.write('Nothing has changed, so there is nothing to commit.\n');
      ctx.exit();
      return;
    }
    const changes = collectWriteQuitChanges(toCommit);
    const message = buildWriteQuitCommitMessage(changes);
    ctx.write(`Committing ${changes.length} ${changes.length === 1 ? 'file' : 'files'}: ${sanitizeDisplayText(message)}\n`);
    const result = await commitBeforeQuit(ctx, message);
    if (!result) {
      const note = 'The commit goes on. GoodVibes says how it ended when you open it again.\n';
      ctx.write(note);
      ctx.exit(note);
      return;
    }
    const shortHash = typeof result?.sha === 'string' && result.sha.length > 0 ? result.sha.slice(0, 7) : 'unknown';
    const all = leftOut ? { ...result, leftOut: sanitizeDisplayText(leftOut) } : result;
    const done = `${commitDoneLine(all, `Committed ${shortHash} ${sanitizeDisplayText(message)}`)}\n`;
    if (result.hookOutput) ctx.write(`${stripAllAnsi(result.hookOutput)}\n`);
    ctx.write(done);
    ctx.exit(leftOut || result.afterwards || result.hooksLeftOut || result.signatureLeftOut ? done : undefined);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Only Git knows it for a folder on another computer, and for one below a `.git` with nothing in it.
    if (/not a git repository \(or any/i.test(msg)) {
      ctx.exit();
      return;
    }
    ctx.write(err instanceof StoppedWaitingError ? `${COMMIT_NOT_BEGUN}\n` : `Not committed: ${stripAllAnsi(msg).trim()}\n`);
  }
}

export function buildSlashCommandMap(commands: readonly SlashCommandDef[]): Map<string, SlashCommandDef> {
  const map = new Map<string, SlashCommandDef>();
  for (const cmd of commands) {
    map.set(cmd.name.toLowerCase(), cmd);
    for (const alias of cmd.aliases ?? []) {
      map.set(alias.toLowerCase(), cmd);
    }
  }
  return map;
}
