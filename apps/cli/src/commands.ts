import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  approvalChoices,
  approvedText,
  commitDoneLine,
  commitRunLine,
  foundText,
  lookForUpdate,
  newIdempotencyKey,
  readWholeList,
  searchChats,
  sendToChannel,
  unofferedApprovalText,
  versionLine,
  type GoodVibesClient,
  type ProgramRpcCall,
  type RestoreAnswer,
} from '@goodvibes/client-runtime';
import { HostNotPairedError, hostToPair } from '@goodvibes/client-runtime/hosts';
import {
  type ApprovalRecord,
  type ApprovalScope,
  AUTONOMY_LEVELS,
  AUTONOMY_LEVEL_SPECS,
  type CommitResult,
  type DeletedKey,
  deletedKeyNote,
  DRIVER_IDS,
  eachListPage,
  hookTimeoutOf,
  keyHoldLine,
  mcpServerAfterCallsLine,
  parseAutonomyLevel,
  PERMISSION_MODES,
  REASONING_EFFORTS,
  SCHEDULES_AND_WATCHERS,
  scheduleTimeText,
  shownMessage,
  toBranchName,
  toolCountText,
  type AutonomyLevel,
  type CheckpointRecord,
  type DriverId,
  type FleetNodeRecord,
  type KeyHold,
  type ListedSchedule,
  type MessageRecord,
  type PermissionMode,
  type ProgramRef,
  type SessionRecord,
  worktreeName,
  type WorktreeLoss,
  firstChars,
} from '@goodvibes/contracts';
import { USAGE_PERIODS } from '@goodvibes/contracts/usage';
import { discoverAcpPresets, type DiscoveredAcpPreset } from '@goodvibes/driver-core';
import { commitAndKeep } from './begun-commits.ts';
import { CLI_VERSION } from './cli/version.ts';
import { isDisallowedSshDriverSetting } from './cli-daemon-bootstrap.ts';
import {
  CliMultiHostController,
  formatCliHostList,
  loadSavedHostProfiles,
  type CliHostsListResult,
  type CliHostSwitchResult,
  type SavedHostProfile,
} from './cli-hosts.ts';
import { readKnowledge } from './knowledge-entries.ts';
import { mcpImportText, mcpServerListText, type ListedMcpServer, type McpImport } from './mcp-server-lines.ts';
import { moduleMark, moduleText, type ListedModule } from './module-list.ts';
import {
runPluginsSlashCommand,
  summarizePluginsReloadResponse,
} from './plugin-command.ts';
import { runPanelsSlashCommand } from './plugin-ui-events.ts';
import {
  namedProgram,
  programLoginName,
  signInToProgramInLines,
  signInToSubscriptionInLines,
  SUBSCRIPTION_LOGINS,
  type LineTerminal,
} from './program-login.ts';
import { effortItems, setSessionEffort, setSessionModel } from './program-models.ts';
import { saveHostHere } from './saved-hosts.ts';
import { sendMessage, type MessageHooks } from './send-message.ts';
import { inStartFolder, isOnThisComputer } from './session-folder.ts';
import { waitForWorkflowRunCompletion } from './subcommands.ts';
import { sanitizeDisplayText, stripAllAnsi } from './tui/ansi-sanitize.ts';
import { listChangedFiles, readChangesAsText } from './tui/git-changes.ts';
import { writeUntoldEnd, writeUpdate } from './tui/goodvibes-update.ts';
import { renderAgentCockpitPane } from './tui/renderer.ts';
import { readSignInProvider } from './tui/setting-switches.ts';
import { getAllTuiThemes, TUI_THEME_IDS, type TuiThemePalette } from './tui/themes.ts';
import { copyToClipboard } from './tui-helpers.ts';
import {
  formatCheckpointLine,
  formatLeftAlone,
  formatMultiRepoCheckpointList,
  formatUndoSummary,
  runTreeSlashCommand,
} from './tree-and-checkpoints.ts';
import type { CommandView } from './typed-command.ts';
import { usageAsText, usagePeriodOf } from './usage-text.ts';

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
  | 'cluster'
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
  | 'home'
  | 'purchases'
  | 'ssh'
  | 'usage'
  | 'help'
  | ResourceInspectorModalKind;

export interface WorkspaceModalOptions {
  readonly initialQuery?: string | undefined;
  readonly initialTab?: string | undefined;
  readonly autoConfigure?: boolean | undefined;
  /** A program whose sign-in starts with the screen. */
  readonly signInTo?: ProgramRef | undefined;
}

export interface SlashCommandContext {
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
  readonly pushUndoPrompt?: (prompt: string) => void;
  readonly popUndoPrompt?: () => string | undefined;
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

/** Sends a message for a command. True when it is there, false when it waits for a connection or failed. */
async function sendFrom(
  { client, sessionId, messageHooks }: SlashCommandContext,
  method: 'turn.send' | 'turn.steer',
  content: string,
  onFailed: () => void = () => {},
): Promise<boolean> {
  const message = { sessionId, content };
  if (messageHooks) {
    return sendMessage(client, method, message, {
      ...messageHooks,
      onFailed: (err) => {
        onFailed();
        messageHooks.onFailed(err);
      },
    });
  }
  try {
    return await sendMessage(client, method, message);
  } catch (err) {
    onFailed();
    throw err;
  }
}

/** The folder of the project, also while the session works in a worktree of it. */
function projectFolder(ctx: SlashCommandContext): string {
  return ctx.client.getState().projects?.find((project) => project.id === ctx.projectId)?.path ?? ctx.cwd;
}

/** The words of a typed command, with what stands in quotes as one: `--command "sleep 5"` has two. */
function wordsWithQuotes(typed: readonly string[]): string[] {
  const words: string[] = [];
  let quote: string | undefined;
  for (const word of typed) {
    if (quote === undefined) {
      const [, before = '', opened, rest = ''] = /^(--[\w-]+=)?(["'])(.*)$/s.exec(word) ?? [];
      quote = opened;
      words.push(opened === undefined ? word : before + rest);
    } else {
      words.push(`${words.pop()} ${word}`);
    }
    const last = words.at(-1) ?? '';
    if (quote !== undefined && last.endsWith(quote)) {
      words[words.length - 1] = last.slice(0, -1);
      quote = undefined;
    }
  }
  return quote === undefined ? words : [...typed];
}

const SEE_STARTS = 'See how it goes in /mcp.';

/** The session a command works on, with the program that answers it. */
function answeredSession(ctx: SlashCommandContext): Pick<SessionRecord, 'id' | 'driverId' | 'model' | 'options'> {
  return ctx.client.getState().sessions.find((session) => session.id === ctx.sessionId) ?? { id: ctx.sessionId, driverId: 'native' };
}

/** What `session.rewind` keeps when the message at `index` goes: everything before it, and nothing before the first one. */
function backToBefore(messages: readonly { readonly id: string }[], index: number): { upToMessageId: string } | { clearAll: true } {
  const before = messages[index - 1];
  return before ? { upToMessageId: before.id } : { clearAll: true };
}

/**
 * The last turn: where it begins, and what the user said in it, with what was sent into it while it ran.
 * An instruction a reply was stopped for (`withSteered`) belongs to the turn of that reply, though it is answered in one of its own.
 * `isTyped` passes over what a program went on with by itself, in which the user has said nothing.
 */
function lastTurn(
  messages: readonly MessageRecord[],
  options: { readonly withSteered: boolean; readonly isTyped: boolean },
): { readonly start: number; readonly prompt: string } | undefined {
  let start = messages.findLastIndex((m) => m.role === 'user' && !(options.isTyped && m.ownTurn));
  if (start < 0) return undefined;
  for (; start > 0; start -= 1) {
    const before = messages[start - 1]!;
    const isSameTurn = before.turnId !== undefined && before.turnId === messages[start]!.turnId;
    if (!isSameTurn && !(options.withSteered && before.isSteered)) break;
  }
  return { start, prompt: messages.slice(start).filter((m) => m.role === 'user' && !m.ownTurn).map((m) => m.content).join('\n\n') };
}

export function defineCommand(cmd: SlashCommandDef): SlashCommandDef {
  if (!cmd.name.trim() || !cmd.summary.trim() || !cmd.usage.trim()) {
    throw new Error(`Invalid slash command definition: "${cmd.name}"`);
  }
  return Object.freeze(cmd);
}

const SENSITIVE_FLAG_INLINE_RE = /(--(?:[a-z-]+-)?(?:token|api-key|password|passwd|passphrase|secret|private-key))(\s*=\s*|\s+)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\S+)/gi;

/**
 * The line as the input history keeps it: a message as it was written, a slash command without the
 * secret arguments and credential flags (including quoted multi-word values) it was given.
 */
export function redactCommandLineForHistory(line: string, registry: ReadonlyMap<string, SlashCommandDef>): string {
  const trimmed = line.trim();
  if (!trimmed.startsWith('/')) return trimmed;
  const flagRedacted = trimmed.replace(SENSITIVE_FLAG_INLINE_RE, (_m, flag: string, sep: string) =>
    sep.includes('=') ? `${flag}=[REDACTED]` : `${flag} [REDACTED]`,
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

function inProject(ctx: SlashCommandContext, projectId: string | undefined): string {
  const project = ctx.client.getState().projects.find((p) => p.id === projectId);
  return project ? `  in ${sanitizeDisplayText(project.name)}` : '';
}

async function callWithAutoEnable<T>(
  ctx: SlashCommandContext,
  moduleId: string,
  method: string,
  params: Record<string, unknown>,
): Promise<T> {
  if (ctx.sshActive) {
    throw new Error(
      `Refused invoking opt-in module "${moduleId}" (${method}) while --ssh remote-only isolation is active.`,
    );
  }
  try {
    return await ctx.client.call<T>(method, params);
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
    if (msg.includes('unknown rpc') || msg.includes('unknown method') || msg.includes('method not found')) {
      await ctx.client.call('modules.setEnabled', { moduleId, enabled: true });
      return ctx.client.call<T>(method, params);
    }
    throw err;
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
        if (filter === 'all') {
          const lines = commands.map((c) => `  /${c.name.padEnd(14)} ${c.summary} (${c.usage})`);
          ctx.write(`All GoodVibes Actions (${commands.length} — also searchable via Ctrl+K / /menu):\n${lines.join('\n')}\n`);
          return;
        }
        const list = filter
          ? commands.filter((c) => c.name === filter || c.aliases?.includes(filter))
          : commands.filter((c) => CORE_SLASH_COMMANDS.has(c.name));
        if (list.length === 0) {
          ctx.write(`No command matching "${sanitizeDisplayText(filter ?? '')}". Press Ctrl+K (or /menu) to search all actions.\n`);
          return;
        }
        const lines = list.map((c) => `  /${c.name.padEnd(12)} ${c.summary}`);
        const footer = filter
          ? ''
          : '\nShortcuts: Ctrl+K Palette/Modals · Ctrl+R History · Shift+Tab Mode · Ctrl+O Fleet · !cmd Shell (attached) · !!cmd Shell (local)\nRun `/help all` or press Ctrl+K to access sessions, auth, themes, modules, and personal ops.\n';
        ctx.write(`GoodVibes Core Slash Commands (${list.length}):\n${lines.join('\n')}\n${footer}`);
      },
    }),
    defineCommand({
      name: 'menu',
      aliases: ['palette'],
      category: 'system',
      summary: 'Open the menu (Ctrl+K)',
      usage: '/menu',
      async run(_args, ctx) {
        if (ctx.openPalette) {
          await ctx.openPalette();
        } else {
          ctx.write('Interactive palette requires a TTY. Run `/help all` to list all actions.\n');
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
        const title = args.join(' ').trim() || 'New terminal chat';
        const created = await ctx.client.call<SessionRecord>('session.create', {
          ...inStartFolder({ id: ctx.projectId, startIn: ctx.startIn }),
          title,
          ...(ctx.sshActive ? { driverId: 'native' } : {}),
        });
        ctx.setSessionId(created.id);
        ctx.refreshStatus?.();
        ctx.write(`Created and switched to session ${sanitizeDisplayText(created.id)} ("${sanitizeDisplayText(created.title)}").\n`);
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
        const sessions = ctx.client.getState().sessions;
        if (sessions.length === 0) { ctx.write('There are no chats yet.\n'); return; }
        const lines = sessions.map((s) =>
          `  ${s.id === ctx.sessionId ? '▸' : ' '} ${sanitizeDisplayText(s.id)}  [${sanitizeDisplayText(s.driverId)}]  ${sanitizeDisplayText(s.title)} (${sanitizeDisplayText(s.status)})`,
        );
        ctx.write(`Sessions:\n${lines.join('\n')}\n`);
      },
    }),
    defineCommand({
      name: 'switch',
      aliases: ['resume'],
      category: 'session',
      summary: 'Go to a chat by its ID',
      usage: '/switch <sessionId>',
      async run(args, ctx) {
        const id = args[0];
        if (!id) { ctx.write('Usage: /switch <sessionId>\n'); return; }
        const detail = await ctx.client.loadSessionDetail(id);
        const targetSess = detail?.session ?? ctx.client.getState().sessions.find((s) => s.id === id);
        if (ctx.sshActive && (!targetSess || targetSess.driverId !== 'native')) {
          const driverLabel = targetSess ? `"${sanitizeDisplayText(targetSess.driverId)}"` : 'unknown';
          ctx.write(`Refused switching to session ${sanitizeDisplayText(id)} (driver ${driverLabel}) while --ssh is active: only "native" driver sessions can run tools over SSH.\n`);
          return;
        }
        ctx.setSessionId(id);
        ctx.refreshStatus?.();
        ctx.write(`Switched to session ${sanitizeDisplayText(id)}.\n`);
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
        ctx.write(`Renamed session to "${sanitizeDisplayText(title)}".\n`);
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
        const targetId = targetIdArg ?? ctx.sessionId;
        const delRes = await ctx.client.call<{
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
        if (targetId === ctx.sessionId) {
          const fresh = await ctx.client.call<SessionRecord>('session.create', {
            ...inStartFolder({ id: ctx.projectId, startIn: ctx.startIn }),
            title: 'New terminal chat',
            ...(ctx.sshActive ? { driverId: 'native' } : {}),
          });
          ctx.setSessionId(fresh.id);
          ctx.refreshStatus?.();
          ctx.write(`Deleted session ${sanitizeDisplayText(targetId)} and switched to ${sanitizeDisplayText(fresh.id)}.\n`);
        } else {
          ctx.write(`Deleted session ${sanitizeDisplayText(targetId)}.\n`);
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
        ctx.setSessionId(forked.id);
        ctx.refreshStatus?.();
        ctx.write(`Forked into session ${sanitizeDisplayText(forked.id)} ("${sanitizeDisplayText(forked.title)}").\n`);
      },
    }),
    defineCommand({
      name: 'compact',
      category: 'session',
      summary: 'Shorten what the model reads of this chat, which you can take back',
      usage: '/compact [focus instructions]',
      async run(args, ctx) {
        const focus = args.join(' ').trim();
        const res = await ctx.client.call<{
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
        const res = await ctx.client.call<{ removedMessages: number }>('session.rewind', {
          sessionId: ctx.sessionId,
          upToMessageId: msgId,
        }, { idempotencyKey: newIdempotencyKey() });
        await ctx.client.loadSessionDetail(ctx.sessionId);
        ctx.write(`Rewound session (${res.removedMessages} messages removed).\n`);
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
        const turn = lastTurn(msgs, { withSteered: true, isTyped: false });
        if (!turn) {
          ctx.write('Nothing to undo.\n');
          return;
        }
        const undonePrompt = turn.prompt;
        const res = await ctx.client.call<{
          removedMessages: number;
          workspaceRestored?: boolean;
          restoredGroupId?: string;
          restoredRepos?: readonly string[];
        } & RestoreAnswer>('session.rewind', {
          sessionId: ctx.sessionId,
          ...backToBefore(msgs, turn.start),
          restoreWorkspace: !ctx.sshActive,
        }, { idempotencyKey: newIdempotencyKey() });
        // Nobody typed what a program went on with by itself, so there is nothing to send again.
        if (undonePrompt) ctx.pushUndoPrompt?.(undonePrompt);
        await ctx.client.loadSessionDetail(ctx.sessionId);
        const redoHint = undonePrompt ? ' Use /redo to resend.' : '';
        if (!ctx.sshActive && !res.workspaceRestored) {
          ctx.write(`Undid last turn (${res.removedMessages} messages removed; files were not restored because no git checkpoint exists for that turn).${redoHint}\n`);
        } else {
          ctx.write(`${formatUndoSummary(res, Boolean(ctx.sshActive))}${redoHint}\n${formatLeftAlone(res)}`);
        }
      },
    }),
    defineCommand({
      name: 'redo',
      category: 'session',
      summary: 'Send the message again that you took back',
      usage: '/redo',
      async run(_args, ctx) {
        const prompt = ctx.popUndoPrompt?.();
        if (!prompt) { ctx.write('Nothing to redo.\n'); return; }
        if (await sendFrom(ctx, 'turn.send', prompt, () => ctx.pushUndoPrompt?.(prompt))) ctx.write(`Re-sent undone prompt.\n`);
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
        const turn = lastTurn(msgs, { withSteered: false, isTyped: true });
        if (!turn) { ctx.write('No prior user prompt to retry.\n'); return; }
        const replacement = args.join(' ').trim();
        const prompt = replacement || turn.prompt;
        const rewound = await ctx.client.call<RestoreAnswer>('session.rewind', {
          sessionId: ctx.sessionId,
          ...backToBefore(msgs, turn.start),
          restoreWorkspace: !ctx.sshActive,
        }, { idempotencyKey: newIdempotencyKey() });
        await ctx.client.loadSessionDetail(ctx.sessionId);
        const leftAlone = formatLeftAlone(rewound);
        if (leftAlone) ctx.write(leftAlone);
        // The prompt is no longer in the conversation, so /redo has to know it when it can't be sent.
        const isSent = await sendFrom(ctx, 'turn.send', prompt, () => ctx.pushUndoPrompt?.(prompt));
        if (isSent) ctx.write(replacement ? 'Retrying with modified prompt...\n' : 'Retrying last prompt...\n');
      },
    }),
    defineCommand({
      name: 'steer',
      category: 'session',
      summary: 'Tell the agent something while it works',
      usage: '/steer <instruction>',
      async run(args, ctx) {
        const content = args.join(' ').trim();
        if (!content) { ctx.write('Usage: /steer <instruction>\n'); return; }
        if (await sendFrom(ctx, 'turn.steer', content)) ctx.write('Steered active turn.\n');
      },
    }),
    defineCommand({
      name: 'queue',
      category: 'session',
      summary: 'The messages that wait for the reply to end: see, change or delete them',
      usage: '/queue [list|edit <id> <text>|delete <id>]',
      complete: (a) => (a.length <= 1 ? ['list', 'edit', 'delete'] : []),
      async run(args, ctx) {
        if (args[0] === 'delete' && args[1]) {
          await ctx.client.call('queue.delete', { sessionId: ctx.sessionId, itemId: args[1] });
          ctx.write(`Removed queued item ${sanitizeDisplayText(args[1])}.\n`);
          return;
        }
        if (args[0] === 'edit' && args[1] && args.length >= 3) {
          await ctx.client.call('queue.edit', { sessionId: ctx.sessionId, itemId: args[1], content: args.slice(2).join(' ') });
          ctx.write(`Updated queued item ${sanitizeDisplayText(args[1])}.\n`);
          return;
        }
        const items = ctx.client.getState().queuedBySession[ctx.sessionId] ?? [];
        if (items.length === 0) { ctx.write('No queued follow-ups.\n'); return; }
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
        const res = await copyToClipboard(lastAssistant.content, ctx.cwd);
        if (res.outcome === 'copied') {
          ctx.write('Copied the last reply.\n');
        } else if (res.outcome === 'sent') {
          ctx.write('Gave the last reply to your terminal to copy.\n');
        } else {
          ctx.write('Could not copy the last reply: this computer has no program for the clipboard.\n');
        }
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
        ctx.write(`${stripAllAnsi(res.content)}\n`);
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
          title: 'New terminal chat',
          ...(ctx.sshActive ? { driverId: 'native' } : {}),
        });
        ctx.setSessionId(fresh.id);
        if (ctx.clearScreen) {
        ctx.clearScreen();
      } else {
        ctx.write('\x1b[2J\x1b[H');
      }
        ctx.refreshStatus?.();
        ctx.write(`Started fresh session ${sanitizeDisplayText(fresh.id)}.\n`);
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
        const open = ctx.toggleAgentPane();
        const res = await ctx.client.call<{ nodes: FleetNodeRecord[] }>('fleet.list', {});
        ctx.write(renderAgentCockpitPane(open, res.nodes, { approvals: ctx.client.getState().approvals, theme: ctx.getTheme?.() }));
      },
    }),
    defineCommand({
      name: 'fleet',
      category: 'fleet',
      summary: 'The agents that work right now (--all shows what runs in the background too)',
      usage: '/fleet [--all]',
      complete: (a) => (a.length <= 1 ? ['--all'] : []),
      async run(args, ctx) {
        const includeBackground = args.includes('--all');
        const res = await ctx.client.call<{ nodes: FleetNodeRecord[] }>('fleet.list', { includeBackground });
        ctx.write(renderAgentCockpitPane(true, res.nodes, { approvals: ctx.client.getState().approvals, theme: ctx.getTheme?.() }));
      },
    }),
    defineCommand({
      name: 'delegate',
      category: 'fleet',
      summary: 'Give a task to another agent that works beside this chat, on this machine or another one',
      usage: '/delegate [--node <nodeId>] [--capability <cap>...] [--no-fallback-local] <title> :: <prompt>',
      async run(args, ctx) {
        if (ctx.sshActive) {
          ctx.write('Refused /delegate while --ssh is active: local subagent delegation and worktrees are disabled to preserve SSH remote-only execution isolation.\n');
          return;
        }
        let targetNodeId: string | undefined;
        const requiredCapabilities: string[] = [];
        let fallbackLocal: boolean | undefined;
        const titleTokens: string[] = [];
        const promptTokens: string[] = [];
        let afterSep = false;
        for (let i = 0; i < args.length; i += 1) {
          const tok = args[i]!;
          if (afterSep) {
            promptTokens.push(tok);
            continue;
          }
          if (tok === '::') {
            afterSep = true;
            continue;
          }
          const inlineSep = tok.indexOf('::');
          if (inlineSep >= 0) {
            const before = tok.slice(0, inlineSep);
            const after = tok.slice(inlineSep + 2);
            if (before) titleTokens.push(before);
            if (after) promptTokens.push(after);
            afterSep = true;
            continue;
          }
          if (tok === '--node' && i + 1 < args.length) {
            targetNodeId = args[i + 1]!.trim() || undefined;
            i += 1;
            continue;
          }
          if (tok.startsWith('--node=')) {
            targetNodeId = tok.slice('--node='.length).trim() || undefined;
            continue;
          }
          if ((tok === '--capability' || tok === '--cap') && i + 1 < args.length) {
            for (const cap of args[i + 1]!.split(',')) {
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
        const prompt = promptTokens.join(' ').trim();
        if (!title || !prompt) {
          ctx.write('Usage: /delegate [--node <nodeId>] [--capability <cap>...] [--no-fallback-local] <title> :: <prompt>\n');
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
        const res = await ctx.client.call<{ sessionId: string; hostNodeId?: string }>('delegate.spawn', {
          projectId: ctx.projectId,
          parentSessionId: ctx.sessionId,
          title,
          prompt,
          ...(targetNodeId ? { targetNodeId } : {}),
          ...(placement ? { placement } : {}),
        });
        const nodeSuffix = res.hostNodeId ? ` on node ${sanitizeDisplayText(res.hostNodeId)}` : '';
        ctx.write(`Spawned subagent session ${sanitizeDisplayText(res.sessionId)}${nodeSuffix} ("${sanitizeDisplayText(title)}").\n`);
      },
    }),
    defineCommand({
      name: 'work',
      category: 'fleet',
      summary: 'Work contracts: tasks the agent works on until its criteria are met',
      usage: '/work [list|create <title> :: <goal>]',
      complete: (a) => (a.length <= 1 ? ['list', 'create'] : []),
      async run(args, ctx) {
        if (args[0] === 'create') {
          const raw = args.slice(1).join(' ');
          const sepIdx = raw.indexOf('::');
          const title = sepIdx >= 0 ? raw.slice(0, sepIdx).trim() : '';
          const goal = sepIdx >= 0 ? raw.slice(sepIdx + 2).trim() : '';
          if (!title || !goal) { ctx.write('Usage: /work create <title> :: <goal>\n'); return; }
          const created = await callWithAutoEnable<{ id: string; title: string }>(ctx, 'mod-contracts', 'contracts.create', {
            projectId: ctx.projectId,
            title,
            goal,
          });
          ctx.write(`Created work contract ${sanitizeDisplayText(created.id)} ("${sanitizeDisplayText(created.title)}").\n`);
          return;
        }
        if ((!args[0] || args[0] === 'list') && ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('work');
          return;
        }
        const pages = eachListPage(async (cursor) => {
          const { contracts, nextCursor } = await callWithAutoEnable<{
            contracts: Array<{ id: string; title: string; status: string }>; nextCursor?: string;
          }>(ctx, 'mod-contracts', 'contracts.list', cursor ? { cursor } : {});
          return { items: contracts, nextCursor };
        }, ({ id }) => id);
        let isNone = true;
        for await (const { items } of pages) {
          isNone &&= items.length === 0;
          for (const c of items) ctx.write(`  ${sanitizeDisplayText(c.id)}  [${sanitizeDisplayText(c.status)}]  ${sanitizeDisplayText(c.title)}\n`);
        }
        if (isNone) ctx.write('No work contracts.\n');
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
          ctx.write(`Refused switching to driver "${next}" while --ssh is active: only the "native" driver supports remote SSH tool execution.\n`);
          return;
        }
        await ctx.client.call('session.update', { sessionId: ctx.sessionId, driverId: next });
        await ctx.client.call('settings.set', { key: 'drivers.default', value: next }).catch(() => {});
        ctx.refreshStatus?.();
        ctx.write(`Session driver switched to "${next}".\n`);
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
          const authTag = d.authenticated ? ' [auth]' : '';
          ctx.write(`  ${d.installed ? '✓' : '·'} ${sanitizeDisplayText(d.id).padEnd(13)} ${sanitizeDisplayText(d.displayName ?? d.id)}${authTag}\n`);
        }
        const acpRes = await ctx.client.call<{ presets?: readonly DiscoveredAcpPreset[] }>('acp.agents.list', {}).catch(() => null);
        const presets = Array.isArray(acpRes?.presets) ? acpRes.presets : discoverAcpPresets();
        if (presets.length > 0) {
          ctx.write('  ACP Presets:\n');
          for (const preset of presets) {
            const cmd = [preset.binary, ...preset.args].join(' ');
            ctx.write(`  ${preset.installed ? '✓' : '·'} ${sanitizeDisplayText(preset.id).padEnd(16)} ${sanitizeDisplayText(preset.displayName)} (${sanitizeDisplayText(cmd)}) [${preset.installed ? 'installed' : 'missing'}]\n`);
          }
        }
      },
    }),
    defineCommand({
      name: 'model',
      aliases: ['models'],
      category: 'model',
      summary: 'Choose the model of this chat',
      usage: '/model [<provider/model|default>]',
      async run(args, ctx) {
        const model = args[0];
        if (!model) {
          if (ctx.openWorkspaceModal) {
            await ctx.openWorkspaceModal('model');
            return;
          }
          ctx.write('Usage: /model <provider/model|default>\n');
          return;
        }
        const notice = await setSessionModel(ctx.client, answeredSession(ctx), model === 'default' ? undefined : model);
        ctx.refreshStatus?.();
        ctx.write(model === 'default' ? 'This chat takes the model you chose for all chats.\n' : `"${sanitizeDisplayText(model)}" answers from now on.\n`);
        if (notice) ctx.write(`${notice}\n`);
      },
    }),
    defineCommand({
      name: 'effort',
      category: 'model',
      summary: 'Choose how much the model thinks before it answers',
      usage: `/effort [<${REASONING_EFFORTS.join('|')}>] (or a level the session's program offers)`,
      complete: (a) => (a.length <= 1 ? REASONING_EFFORTS : []),
      async run(args, ctx) {
        const eff = args[0];
        if (!eff && ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('effort');
          return;
        }
        const session = answeredSession(ctx);
        const levels = (await effortItems(ctx.client, session)).map((item) => item.id);
        if (!eff || !levels.includes(eff)) {
          ctx.write(levels.length > 0 ? `Usage: /effort <${levels.map(sanitizeDisplayText).join('|')}>\n` : 'This model has no thinking levels to choose from.\n');
          return;
        }
        await setSessionEffort(ctx.client, session, eff);
        ctx.write(`Reasoning effort set to "${sanitizeDisplayText(eff)}".\n`);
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
        const res = await ctx.client.call<{ providers: Array<{ id: string; displayName?: string; name?: string; configured: boolean; hold?: KeyHold; defaultModels?: readonly string[] }> }>('providers.list', {});
        const matched = res.providers.filter((p) => {
          const label = p.displayName ?? p.name ?? p.id;
          return !q || p.id.toLowerCase().includes(q) || label.toLowerCase().includes(q);
        });
        for (const p of matched.slice(0, 30)) {
          const label = p.displayName ?? p.name ?? p.id;
          const firstModel = p.defaultModels?.[0] ?? '';
          const hold = p.hold ? ` · ${keyHoldLine(p.hold)}` : '';
          ctx.write(`  [${p.configured ? 'on ' : 'off'}] ${sanitizeDisplayText(p.id).padEnd(20)} ${sanitizeDisplayText(label)} (${sanitizeDisplayText(firstModel)})${hold}\n`);
        }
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
          const res = await ctx.client.call<{ level: string; spec: { label: string; description: string } }>('autonomy.get', {});
          ctx.write(`Autonomy: ${res.spec.label} (${res.level}) — ${res.spec.description}\n`);
          ctx.write(`Levels: ${AUTONOMY_LEVEL_SPECS.map((s) => `${s.level} (${s.label})`).join(' | ')}\n`);
          return;
        }
        const level = parseAutonomyLevel(args[0]);
        if (!level) {
          ctx.write(`Usage: /autonomy <${AUTONOMY_LEVELS.join('|')}>\n`);
          return;
        }
        const res = await ctx.client.call<{ level: string; spec: { label: string }; permissionMode: PermissionMode }>('autonomy.set', { level });
        const appliedLevel = parseAutonomyLevel(res.level) ?? level;
        if (ctx.onAutonomyChanged) {
          await ctx.onAutonomyChanged(appliedLevel, res.permissionMode);
        } else {
          await ctx.onModeChanged?.(res.permissionMode);
        }
        ctx.refreshStatus?.();
        ctx.write(`Autonomy: ${res.spec.label} (${appliedLevel}).\n`);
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
        const modeRes = await ctx.client.call<{ mode?: PermissionMode } | null>('permissions.setMode', { mode });
        const appliedMode = modeRes?.mode ?? mode;
        await ctx.onModeChanged?.(appliedMode);
        ctx.refreshStatus?.();
        ctx.write(`Permission mode: ${appliedMode}.\n`);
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
            const pattern = args.slice(2).join(' ').trim();
            await ctx.client.call('permissions.neverRun.add', { pattern });
            ctx.write(`Added hard-deny never-run pattern "${sanitizeDisplayText(pattern)}".\n`);
            return;
          }
          if (args[1] === 'remove' && args[2]) {
            await ctx.client.call('permissions.neverRun.remove', { id: args[2] });
            ctx.write(`Removed never-run pattern ${sanitizeDisplayText(args[2])}.\n`);
            return;
          }
          if (ctx.openWorkspaceModal) {
            await ctx.openWorkspaceModal('permissions', { initialTab: 'never-run' });
            return;
          }
          const res = await ctx.client.call<{ patterns: Array<{ id: string; pattern: string; label?: string }> }>('permissions.neverRun.list', {});
          for (const p of res.patterns) ctx.write(`  ${sanitizeDisplayText(p.id)}  ${sanitizeDisplayText(p.pattern)}${p.label ? ` (${sanitizeDisplayText(p.label)})` : ''}\n`);
          return;
        }
        if (!args[0] && ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('permissions', { initialTab: 'rules' });
          return;
        }
        const st = ctx.client.getState();
        const rules = await ctx.client.call<{ rules: Array<{ id: string; toolName: string; action: string; scope: string }> }>('permissions.rules.list', {});
        const nr = await ctx.client.call<{ patterns: Array<{ id: string; pattern: string }> }>('permissions.neverRun.list', {});
        ctx.write(`Permission Mode: ${st.permissionMode} | Durable Rules: ${rules.rules.length} | Never-Run Patterns: ${nr.patterns.length}\n`);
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
            ? `Cleared untrusted-content exposure for session ${ctx.sessionId}.\n`
            : `Session ${ctx.sessionId} had no active untrusted-content exposure.\n`);
          return;
        }
        if (!args[0] && ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('permissions', { initialTab: 'exposure' });
          return;
        }
        const res = await ctx.client.call<{
          sessionId: string;
          exposures: Array<{ surface: string; origin: string; at: number }>;
        }>('exposure.list', { sessionId: ctx.sessionId });
        const exposures = res.exposures ?? [];
        if (exposures.length === 0) {
          ctx.write(`Session ${ctx.sessionId} has no untrusted external-content exposure.\n`);
          return;
        }
        ctx.write(`Session ${ctx.sessionId} is externally exposed (${exposures.length} origin${exposures.length === 1 ? '' : 's'}):\n`);
        for (const e of exposures) {
          ctx.write(`  - [${sanitizeDisplayText(e.surface)}] ${sanitizeDisplayText(e.origin)} (${new Date(e.at).toISOString()})\n`);
        }
        ctx.write('Run `/exposure clear` to explicitly reset exposure.\n');
      },
    }),
    defineCommand({
      name: 'rules',
      category: 'permissions',
      summary: 'The rules that allow or deny: see, add or remove one',
      usage: '/rules [list|add <allow|deny> <tool> [workspace|always]|revoke <id>]',
      complete: (a) => (a.length <= 1 ? ['list', 'add', 'revoke'] : a[0] === 'add' && a.length === 2 ? ['allow', 'deny'] : []),
      async run(args, ctx) {
        if (args[0] === 'revoke' && args[1]) {
          await ctx.client.call('permissions.rules.revoke', { id: args[1] });
          ctx.write(`Revoked permission rule ${sanitizeDisplayText(args[1])}.\n`);
          return;
        }
        if (args[0] === 'add' && (args[1] === 'allow' || args[1] === 'deny') && args[2]) {
          const scope = args[3] === 'always' ? 'always' : 'workspace';
          await ctx.client.call('permissions.rules.add', {
            scope,
            action: args[1],
            toolName: args[2],
            ...(scope === 'workspace' ? { workspaceRoot: ctx.cwd } : {}),
          });
          ctx.write(`Added ${args[1]} rule for "${sanitizeDisplayText(args[2])}" (${scope}).\n`);
          return;
        }
        if ((!args[0] || args[0] === 'list') && ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('permissions', { initialTab: 'rules' });
          return;
        }
        const res = await ctx.client.call<{ rules: Array<{ id: string; toolName: string; action: string; scope: string; commandPrefix?: string; pathPrefix?: string; covers?: string }> }>('permissions.rules.list', {});
        if (res.rules.length === 0) { ctx.write('No remembered permission rules.\n'); return; }
        for (const r of res.rules) {
          const about = r.commandPrefix ?? r.pathPrefix ?? r.covers;
          ctx.write(`  ${sanitizeDisplayText(r.id)}  ${sanitizeDisplayText(r.action).padEnd(5)} ${sanitizeDisplayText(r.toolName)} (${sanitizeDisplayText(r.scope)})${about ? ` ${sanitizeDisplayText(about)}` : ''}\n`);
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
      usage: '/deny <id>',
      async run(args, ctx) {
        const id = args[0];
        if (!id) { ctx.write('Usage: /deny <id>\n'); return; }
        await ctx.client.call('approval.resolve', { approvalId: id, approved: false });
        ctx.write(`Denied ${sanitizeDisplayText(id)}.\n`);
      },
    }),
    defineCommand({
      name: 'trust',
      category: 'permissions',
      summary: 'Trust a folder, this one when you name none',
      usage: '/trust [path]',
      async run(args, ctx) {
        const rawPath = args.join(' ').trim();
        const targetPath = rawPath ? resolve(ctx.cwd, rawPath) : ctx.cwd;
        await ctx.client.call('workspace.trust.set', { path: targetPath, trusted: true });
        ctx.write(`Trusted workspace: ${sanitizeDisplayText(targetPath)}\n`);
      },
    }),
    defineCommand({
      name: 'untrust',
      category: 'permissions',
      summary: 'Trust a folder no more, this one when you name none',
      usage: '/untrust [path]',
      async run(args, ctx) {
        const rawPath = args.join(' ').trim();
        const targetPath = rawPath ? resolve(ctx.cwd, rawPath) : ctx.cwd;
        await ctx.client.call('workspace.trust.set', { path: targetPath, trusted: false });
        ctx.write(`Untrusted workspace: ${sanitizeDisplayText(targetPath)}\n`);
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
          ctx.write('Refused /diff while --ssh is active: Git status/diff commands inspect the local repository, not the remote SSH workspace (run `!git status` or `!git diff` instead).\n');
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
          ctx.write('Refused /changes while --ssh is active: Git diff commands inspect the local repository, not the remote SSH workspace (run `!git diff` instead).\n');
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
      summary: 'Checkpoints of your files: keep one now, see them or bring one back',
      usage: '/checkpoint [create|list|restore <id>]',
      complete: (a) => (a.length <= 1 ? ['create', 'list', 'restore'] : []),
      async run(args, ctx) {
        if (ctx.sshActive) {
          ctx.write('Refused /checkpoint while --ssh is active: Git checkpoint commands operate on the local repository, not the remote SSH workspace.\n');
          return;
        }
        if (args[0] === 'list') {
          if (ctx.openWorkspaceModal) {
            await ctx.openWorkspaceModal('checkpoints');
            return;
          }
          const cps = ctx.client.getState().checkpointsBySession[ctx.sessionId] ?? [];
          ctx.write(formatMultiRepoCheckpointList(cps));
          return;
        }
        if (args[0] === 'restore' && args[1]) {
          const cps = ctx.client.getState().checkpointsBySession[ctx.sessionId] ?? [];
          const target = cps.find((c) => c.id === args[1] || c.commitSha.startsWith(args[1]!));
          if (!target) { ctx.write(`Checkpoint not found: ${sanitizeDisplayText(args[1])}\n`); return; }
          const res = await ctx.client.call<RestoreAnswer>('git.checkpoint.restore', { cwd: target.repoPath ?? ctx.cwd, checkpoint: target });
          ctx.write(`Restored checkpoint:${formatCheckpointLine(target)}\n${formatLeftAlone(res)}`);
          return;
        }
        const cp = await ctx.client.call<CheckpointRecord>('git.checkpoint.create', {
          cwd: ctx.cwd,
          sessionId: ctx.sessionId,
          turnNumber: ctx.nextCheckpointNum(),
        });
        ctx.write(`Checkpoint saved:${formatCheckpointLine(cp)}\n`);
      },
    }),
    defineCommand({
      name: 'rollback',
      category: 'workspace',
      summary: 'Bring the files back as they were at a checkpoint, by its ID',
      usage: '/rollback <checkpointId>',
      async run(args, ctx) {
        if (ctx.sshActive) {
          ctx.write('Refused /rollback while --ssh is active: Git checkpoint rollback operates on the local repository, not the remote SSH workspace.\n');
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
        const res = await ctx.client.call<RestoreAnswer>('git.checkpoint.restore', { cwd: target.repoPath ?? ctx.cwd, checkpoint: target });
        ctx.write(`Restored workspace to checkpoint:${formatCheckpointLine(target)}\n${formatLeftAlone(res)}`);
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
          ctx.write('Refused /worktrees while --ssh is active: Git worktree commands operate on the local repository, not the remote SSH workspace.\n');
          return;
        }
        if (args[0] === 'create' && args[1]) {
          const safe = toBranchName(args[1]);
          await ctx.client.call('git.worktree.create', { repoRoot: projectFolder(ctx), branchName: safe });
          ctx.write(`Created worktree for branch "${safe}".\n`);
          return;
        }
        if (args[0] === 'remove' && args[1]) {
          const worktree = { repoRoot: projectFolder(ctx), worktreePath: args[1] };
          const loss = await ctx.client.call<WorktreeLoss>('git.worktree.inspect', worktree);
          if (loss.lost.length > 0) {
            ctx.write(`This is only in ${sanitizeDisplayText(worktreeName(loss))}, so it was not removed:\n`);
            for (const line of loss.lost) ctx.write(`  ${sanitizeDisplayText(line)}\n`);
            ctx.write('The Worktrees screen (/worktrees) can remove it anyway.\n');
            return;
          }
          await ctx.client.call('git.worktree.remove', { ...worktree, confirmed: loss.state });
          ctx.write(`Removed ${sanitizeDisplayText(worktreeName(loss))}.\n`);
          return;
        }
        if ((!args[0] || args[0] === 'list') && ctx.openWorkspaceModal) {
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
            ctx.write(`Refused /modules ${args[0]} while --ssh is active: opt-in modules run locally and cannot be enabled or modified under remote-only SSH isolation.\n`);
            return;
          }
          await ctx.client.call('modules.setEnabled', { moduleId: args[1], enabled: args[0] === 'enable' });
          ctx.write(`Module "${sanitizeDisplayText(args[1])}" ${args[0]}d.\n`);
          return;
        }
        if (!args[0] && ctx.openWorkspaceModal) {
          if (ctx.sshActive) {
            ctx.write('Opt-in modules modal is disabled while --ssh remote-only isolation is active.\n');
            return;
          }
          await ctx.openWorkspaceModal('modules');
          return;
        }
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
            ctx.write('Refused /mcp import while --ssh is active: local MCP server import would spawn local processes outside the remote SSH workspace.\n');
            return;
          }
          const res = await ctx.client.call<McpImport>('mcp.servers.importProjectConfig', { workspaceRoot: ctx.cwd, waitForStart: false });
          ctx.write(`${mcpImportText(res)}\n${res.imported.length > 0 ? `${SEE_STARTS}\n` : ''}`);
          return;
        }
        if (args[0] === 'reconnect' && args[1]) {
          if (ctx.sshActive) {
            ctx.write('Refused /mcp reconnect while --ssh is active: local MCP server management is disabled under remote-only SSH isolation.\n');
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
            ctx.write('Refused /mcp remove while --ssh is active: local MCP server management is disabled under remote-only SSH isolation.\n');
            return;
          }
          await ctx.client.call('mcp.servers.remove', { id: args[1] });
          ctx.write(`Disconnected MCP server "${sanitizeDisplayText(args[1])}".\n`);
          return;
        }
        if (args[0] === 'add' && args[1] && args[2]) {
          if (ctx.sshActive) {
            ctx.write('Refused /mcp add while --ssh is active: local MCP servers would run on the local machine instead of the remote SSH workspace.\n');
            return;
          }
          const isHttp = /^https?:\/\//i.test(args[2]);
          const project = projectFolder(ctx);
          await ctx.client.call('mcp.servers.add', {
            id: args[1],
            project,
            ...(isHttp ? { transport: 'http', url: args[2] } : { transport: 'stdio', command: args.slice(2), cwd: project }),
            waitForStart: false,
          });
          ctx.write(`Saved MCP server "${sanitizeDisplayText(args[1])}" for this project. Starting… ${SEE_STARTS}\n`);
          return;
        }
        if (!args[0] && ctx.openWorkspaceModal) {
          if (ctx.sshActive) {
            ctx.write('Refused opening MCP workspace modal while --ssh is active: local MCP servers are disabled under remote-only SSH isolation.\n');
            return;
          }
          await ctx.openWorkspaceModal('mcp');
          return;
        }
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
          await ctx.client.call('secrets.set', { key: args[1], value: args.slice(2).join(' ') });
          ctx.write(`Stored encrypted secret "${sanitizeDisplayText(args[1])}".\n`);
          return;
        }
        if (args[0] === 'delete' && args[1]) {
          const res = await ctx.client.call<DeletedKey>('secrets.delete', { key: args[1] });
          const said = [res.deleted ? `Deleted secret "${args[1]}".` : undefined, deletedKeyNote(args[1], res)].filter(Boolean).join(' ');
          ctx.write(`${sanitizeDisplayText(said)}\n`);
          return;
        }
        const res = await ctx.client.call<{ secrets: Array<{ key: string; scope: string }> }>('secrets.list', {});
        if (res.secrets.length === 0) { ctx.write('No stored secrets.\n'); return; }
        for (const s of res.secrets) ctx.write(`  ${sanitizeDisplayText(s.key)} (${sanitizeDisplayText(s.scope)})\n`);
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
          let val: unknown = args.slice(2).join(' ');
          try { val = JSON.parse(String(val)); } catch { /* string */ }
          if (ctx.sshActive && isDisallowedSshDriverSetting(args[1], val)) {
            ctx.write(`Refused setting "${sanitizeDisplayText(args[1])}" while --ssh is active: only the "native" driver can execute tools over SSH.\n`);
            return;
          }
          if (ctx.sshActive && (args[1].toLowerCase() === 'modules.enabled' || args[1].toLowerCase().startsWith('modules.'))) {
            ctx.write(`Refused setting "${sanitizeDisplayText(args[1])}" while --ssh is active: opt-in modules cannot be modified under remote-only SSH isolation.\n`);
            return;
          }
          await ctx.client.call('settings.set', { key: args[1], value: val });
          ctx.write(`Updated setting "${sanitizeDisplayText(args[1])}".\n`);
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
          const raw = args.slice(1).join(' ');
          const sepIdx = raw.indexOf('::');
          const title = sepIdx >= 0 ? raw.slice(0, sepIdx).trim() : '';
          const content = sepIdx >= 0 ? raw.slice(sepIdx + 2).trim() : '';
          if (!title || !content) { ctx.write('Usage: /memory save <title> :: <content>\n'); return; }
          const saved = await callWithAutoEnable<{ id: string }>(ctx, 'mod-memory', 'memory.save', { title, content });
          ctx.write(`Saved memory ${sanitizeDisplayText(saved.id)}.\n`);
          return;
        }
        if (args[0] === 'delete' && args[1]) {
          await callWithAutoEnable(ctx, 'mod-memory', 'memory.delete', { id: args[1] });
          ctx.write(`Deleted memory ${sanitizeDisplayText(args[1])}.\n`);
          return;
        }
        const q = args[0] === 'search' ? args.slice(1).join(' ').trim() : (args[0] === 'list' ? '' : args.join(' ').trim());
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('memory', q ? { initialQuery: q } : undefined);
          return;
        }
        const memories = await readWholeList(async (offset) => {
          const res = await callWithAutoEnable<{ memories: Array<{ id: string; title: string; content: string }>; total?: number }>(
            ctx, 'mod-memory', q ? 'memory.search' : 'memory.list', q ? { query: q, limit: 100, offset } : { limit: 500, offset },
          );
          // A daemon up to 4.4.0 gives no total, and only the first ones
          return { items: res.memories, total: res.total ?? 0 };
        });
        if (memories.length === 0) { ctx.write('No memories found.\n'); return; }
        for (const m of memories) ctx.write(`  [${sanitizeDisplayText(m.id)}] ${sanitizeDisplayText(m.title)}: ${firstChars(sanitizeDisplayText(m.content), 100)}\n`);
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
          const raw = args.slice(1).join(' ');
          const sepIdx = raw.indexOf('::');
          const title = sepIdx >= 0 ? raw.slice(0, sepIdx).trim() : '';
          const body = sepIdx >= 0 ? raw.slice(sepIdx + 2).trim() : '';
          if (!title || !body) { ctx.write('Usage: /knowledge save <title> :: <body>\n'); return; }
          const n = await callWithAutoEnable<{ id: string }>(ctx, 'mod-knowledge', 'knowledge.upsertNode', { title, body });
          ctx.write(`Saved the entry ${sanitizeDisplayText(n.id)}.\n`);
          return;
        }
        if (args[0] === 'delete' && args[1]) {
          await callWithAutoEnable(ctx, 'mod-knowledge', 'knowledge.deleteNode', { id: args[1] });
          ctx.write(`Deleted the entry ${sanitizeDisplayText(args[1])}.\n`);
          return;
        }
        const query = args[0] === 'search' ? args.slice(1).join(' ').trim() : args.join(' ').trim();
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('knowledge', query ? { initialQuery: query } : undefined);
          return;
        }
        const { nodes } = await readKnowledge((method, params) => callWithAutoEnable(ctx, 'mod-knowledge', method, params), query, 0);
        if (nodes.length === 0) { ctx.write('No entries found.\n'); return; }
        for (const n of nodes) ctx.write(`  [${sanitizeDisplayText(n.id)}] ${sanitizeDisplayText(n.title)} (rev ${n.revision})\n`);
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
          const res = await callWithAutoEnable<{ skills: Array<{ id: string; name: string }> }>(ctx, 'mod-skills', 'skills.discover', { projectRoot: project });
          ctx.write(`Discovered ${res.skills.length} skill(s).\n`);
          return;
        }
        if (args[0] === 'read') {
          if (!args[1]) { ctx.write('Usage: /skills read <id>\n'); return; }
          const res = await callWithAutoEnable<{ content: string }>(ctx, 'mod-skills', 'skills.read', { id: args[1], project, allowUnapproved: true });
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
          const updated = await callWithAutoEnable<{ id?: string; reviewState?: string; enabled?: boolean }>(
            ctx,
            'mod-skills',
            'skills.governance',
            { ...patch, project },
          );
          const rev = sanitizeDisplayText(updated.reviewState ?? (act === 'approve' ? 'approved' : act === 'reject' ? 'rejected' : 'approved'));
          const en = updated.enabled === false ? 'disabled' : 'enabled';
          ctx.write(`Updated skill ${sanitizeDisplayText(updated.id ?? skillId)} [${rev}, ${en}].\n`);
          return;
        }
        if ((!args[0] || args[0] === 'list') && ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('skills');
          return;
        }
        if (args[0] && args[0] !== 'list') {
          ctx.write('Usage: /skills [list|discover|read <id>|approve <id>|reject <id>|enable <id>|disable <id>]\n');
          return;
        }
        const res = await callWithAutoEnable<{
          skills: Array<{ id: string; project?: string; name: string; description: string; reviewState?: string; enabled?: boolean }>;
        }>(ctx, 'mod-skills', 'skills.list', { project });
        if (res.skills.length === 0) { ctx.write('No skills discovered (run /skills discover).\n'); return; }
        for (const s of res.skills) {
          const rev = sanitizeDisplayText(s.reviewState ?? 'approved');
          const en = s.enabled === false ? 'disabled' : 'enabled';
          const where = s.project ? 'this project' : 'all projects';
          ctx.write(`  ${sanitizeDisplayText(s.id)} [${rev}, ${en}]  ${sanitizeDisplayText(s.name)} — ${sanitizeDisplayText(s.description)} (${where})\n`);
        }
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
          await callWithAutoEnable(ctx, 'mod-hooks', 'hooks.remove', { id: args[1] });
          ctx.write(`Removed hook ${sanitizeDisplayText(args[1])}.\n`);
          return;
        }
        if (args[0] === 'add') {
          const [, stage, toolPattern, action, ...rest] = wordsWithQuotes(args);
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
            ctx.write('Error: specify either --command or --http, not both.\n');
            return;
          }
          if (timeout === undefined) {
            ctx.write('Error: --timeout takes the seconds after which the hook is ended, such as --timeout 30.\n');
            return;
          }
          const runner: 'command' | 'http' | undefined = command ? 'command' : httpUrl ? 'http' : undefined;
          const message = msgParts.join(' ').trim()
            || (command ? `Command hook: ${command}` : httpUrl ? `HTTP hook: ${httpUrl}` : '');
          if (!message) {
            ctx.write('Usage: /hooks add <stage> <pattern> <action> [--command <cmd>|--http <url>] <msg...>\n');
            return;
          }
          const h = await callWithAutoEnable<{ id: string }>(ctx, 'mod-hooks', 'hooks.register', {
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
          ctx.write(`Registered ${runner ?? 'pattern'} hook ${sanitizeDisplayText(h.id)}.\n`);
          return;
        }
        if ((!args[0] || args[0] === 'list') && ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('hooks');
          return;
        }
        const res = await callWithAutoEnable<{
          rules?: Array<{ id: string; stage: string; toolPattern: string; action: string; runner?: string }>;
          hooks?: Array<{ id: string; stage: string; toolPattern: string; action: string; runner?: string }>;
        }>(ctx, 'mod-hooks', 'hooks.list', {});
        const rules = res.rules ?? res.hooks ?? [];
        if (rules.length === 0) { ctx.write('No lifecycle hooks registered.\n'); return; }
        for (const h of rules) {
          const runnerTag = h.runner && h.runner !== 'pattern' ? ` (${sanitizeDisplayText(h.runner)})` : '';
          ctx.write(`  ${sanitizeDisplayText(h.id)}  [${sanitizeDisplayText(h.stage)}]${runnerTag} ${sanitizeDisplayText(h.toolPattern)} -> ${sanitizeDisplayText(h.action)}\n`);
        }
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
          const started = await callWithAutoEnable<{ readonly runId: string; readonly status: string }>(
            ctx,
            'mod-workflows',
            'workflows.start',
            { workflowId, from: { sessionId: ctx.sessionId } },
          );
          if (!wait) {
            ctx.write(`Started workflow run ${sanitizeDisplayText(started.runId)} [${sanitizeDisplayText(started.status)}]\n`);
            return;
          }
          const finalRun = await waitForWorkflowRunCompletion(ctx.client, started.runId, started);
          ctx.write(`Workflow run ${sanitizeDisplayText(finalRun.runId)}: ${sanitizeDisplayText(finalRun.status)}\n`);
          return;
        }
        if (args[0] === 'runs') {
          const runs = await readWholeList(async (offset) => {
            const page = await callWithAutoEnable<{ runs: Array<{ runId: string; workflowId: string; status: string }>; total?: number }>(
              ctx, 'mod-workflows', 'workflows.runs', { limit: 500, offset, withOutput: false },
            );
            return { items: page.runs.map((r) => ({ ...r, id: r.runId })), total: page.total ?? page.runs.length };
          });
          if (runs.length === 0) { ctx.write('No workflow has run yet.\n'); return; }
          for (const r of runs) ctx.write(`  ${sanitizeDisplayText(r.runId)}  ${sanitizeDisplayText(r.workflowId)} [${sanitizeDisplayText(r.status)}]\n`);
          return;
        }
        if ((!args[0] || args[0] === 'list') && ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('workflows');
          return;
        }
        const res = await callWithAutoEnable<{ workflows: Array<{ id: string; name: string; projectId?: string }> }>(ctx, 'mod-workflows', 'workflows.list', {});
        if (res.workflows.length === 0) { ctx.write('No workflows defined.\n'); return; }
        for (const w of res.workflows) ctx.write(`  ${sanitizeDisplayText(w.id)}  ${sanitizeDisplayText(w.name)}${inProject(ctx, w.projectId)}\n`);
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
          await callWithAutoEnable(ctx, 'mod-schedules', 'schedules.toggle', { id: args[1], enabled: args[2] === 'on' });
          ctx.write(`Schedule ${sanitizeDisplayText(args[1])} ${args[2] === 'on' ? 'enabled' : 'disabled'}.\n`);
          return;
        }
        if (args[0] === 'delete' && args[1]) {
          await callWithAutoEnable(ctx, 'mod-schedules', 'schedules.delete', { id: args[1] });
          ctx.write(`Deleted schedule ${sanitizeDisplayText(args[1])}.\n`);
          return;
        }
        if ((!args[0] || args[0] === 'list') && ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('schedules');
          return;
        }
        const res = await callWithAutoEnable<{
          schedules: Array<ListedSchedule & { id: string; name: string; projectId?: string; enabled: boolean }>;
          defaultTimeZone?: string;
          areOn?: boolean;
        }>(ctx, 'mod-schedules', 'schedules.list', {});
        if (res.schedules.length === 0) { ctx.write('No schedules configured.\n'); return; }
        if (res.areOn === false) ctx.write(`  ${SCHEDULES_AND_WATCHERS.whenOff}\n`);
        for (const s of res.schedules) ctx.write(`  [${s.enabled ? 'on ' : 'off'}] ${sanitizeDisplayText(s.id)}  ${sanitizeDisplayText(scheduleTimeText(s, res.defaultTimeZone))}  ${sanitizeDisplayText(s.name)}${inProject(ctx, s.projectId)}\n`);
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
          await sendToChannel((method, params) => callWithAutoEnable(ctx, 'mod-channels', method, params), args[1], args.slice(2).join(' '));
          ctx.write(`Sent message to channel ${sanitizeDisplayText(args[1])}.\n`);
          return;
        }
        if ((!args[0] || args[0] === 'list') && ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('channels');
          return;
        }
        const res = await callWithAutoEnable<{ profiles: Array<{ id: string; kind: string; label: string; enabled: boolean }> }>(ctx, 'mod-channels', 'channels.listProfiles', {});
        if (res.profiles.length === 0) { ctx.write('No channels configured.\n'); return; }
        for (const c of res.profiles) ctx.write(`  [${c.enabled ? 'on ' : 'off'}] ${sanitizeDisplayText(c.id)} (${sanitizeDisplayText(c.kind)}) ${sanitizeDisplayText(c.label)}\n`);
      },
    }),
    defineCommand({
      name: 'templates',
      category: 'modules',
      summary: 'Prompt templates: see, fill in or delete one',
      usage: '/templates [list|render <nameOrId> [--project <projectId>] [k=v...]|delete <id>]',
      complete: (a) => (a.length <= 1 ? ['list', 'render', 'delete'] : []),
      async run(args, ctx) {
        const activeSessionProjectId =
          ctx.client.getState().sessions.find((s) => s.id === ctx.sessionId)?.projectId
          ?? ctx.projectId;
        if (args[0] === 'delete' && args[1]) {
          await callWithAutoEnable(ctx, 'mod-templates', 'templates.delete', { id: args[1] });
          ctx.write(`Deleted template ${sanitizeDisplayText(args[1])}.\n`);
          return;
        }
        if (args[0] === 'render' && args[1]) {
          const values: Record<string, string> = {};
          let explicitProjectId: string | undefined;
          const tail = args.slice(2);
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
          const res = await callWithAutoEnable<{ rendered: string }>(ctx, 'mod-templates', 'templates.render', {
            nameOrId: args[1],
            values,
            ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
          });
          ctx.write(`${stripAllAnsi(res.rendered)}\n`);
          return;
        }
        if ((!args[0] || args[0] === 'list') && ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('templates');
          return;
        }
        const res = await callWithAutoEnable<{
          templates: Array<{ id: string; name: string; scope?: string; projectId?: string; variables: readonly string[] }>;
        }>(ctx, 'mod-templates', 'templates.list', {
          ...(activeSessionProjectId ? { projectId: activeSessionProjectId } : {}),
        });
        if (res.templates.length === 0) { ctx.write('No templates saved.\n'); return; }
        for (const t of res.templates) {
          const scopeTag = t.scope === 'project' && t.projectId ? ` [project:${sanitizeDisplayText(t.projectId)}]` : '';
          ctx.write(`  ${sanitizeDisplayText(t.id)}  ${sanitizeDisplayText(t.name)}${scopeTag} (${t.variables.map(sanitizeDisplayText).join(', ') || 'no vars'})\n`);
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
          const p = await callWithAutoEnable<{ pageId: string; title: string; url: string }>(ctx, 'mod-browser', 'browser.open', { url: args[1], sessionId: ctx.sessionId });
          ctx.write(`Opened ${sanitizeDisplayText(p.pageId)}: ${sanitizeDisplayText(p.title)} (${sanitizeDisplayText(p.url)})\n`);
          return;
        }
        if (args[0] === 'close' && args[1]) {
          await callWithAutoEnable(ctx, 'mod-browser', 'browser.close', { pageId: args[1] });
          ctx.write(`Closed browser page ${sanitizeDisplayText(args[1])}.\n`);
          return;
        }
        if ((!args[0] || args[0] === 'list') && ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('browser');
          return;
        }
        const res = await callWithAutoEnable<{ pages: Array<{ pageId: string; title: string; url: string }> }>(ctx, 'mod-browser', 'browser.list', {});
        if (res.pages.length === 0) { ctx.write('No open browser pages.\n'); return; }
        for (const p of res.pages) ctx.write(`  ${sanitizeDisplayText(p.pageId)}  ${sanitizeDisplayText(p.title)} (${sanitizeDisplayText(p.url)})\n`);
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
          const res = await callWithAutoEnable<{ peers: Array<{ hostName?: string; dnsName?: string; online?: boolean }> }>(ctx, 'mod-tailscale', 'tailscale.peers', {});
          for (const p of res.peers) ctx.write(`  ${sanitizeDisplayText(p.hostName ?? p.dnsName ?? 'peer')} (${p.online ? 'online' : 'offline'})\n`);
          return;
        }
        const st = await callWithAutoEnable<{ backendState?: string; self?: { dnsName?: string; online?: boolean } }>(ctx, 'mod-tailscale', 'tailscale.status', {});
        ctx.write(`Tailscale: ${sanitizeDisplayText(st.backendState ?? 'unknown')} | Online: ${String(Boolean(st.self?.online))} | DNS: ${sanitizeDisplayText(st.self?.dnsName ?? '—')}\n`);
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
          await callWithAutoEnable(ctx, 'mod-ssh', 'ssh.hosts.list', {});
          const [{ commandInLines }, { onSshHost }, { runTypedCommand }] = await Promise.all([
            import('./cli/command-in-lines.ts'), import('./ssh-host-command.ts'), import('./typed-command.ts'),
          ]);
          await runTypedCommand({
            command: `/ssh ${args.join(' ')}`,
            sessionId: ctx.sessionId,
            dataDir: ctx.dataDir,
            isRemote: true,
            start: onSshHost(ctx.client, args[1], args.slice(2).join(' ')),
            view: ctx.commandView ?? commandInLines({ write: ctx.write, isAtLineStart: () => true, canDraw: false, isTyped: false, drawPrompt: () => {} }),
          });
          return;
        }
        if ((!args[0] || args[0] === 'list') && ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('ssh');
          return;
        }
        const res = await callWithAutoEnable<{ hosts: Array<{ id: string; label: string; username: string; host: string; port: number }> }>(ctx, 'mod-ssh', 'ssh.hosts.list', {});
        if (res.hosts.length === 0) { ctx.write('There are none yet. Add one in the web app under Places, Machines, SSH Hosts.\n'); return; }
        for (const h of res.hosts) ctx.write(`  ${sanitizeDisplayText(h.id)}  ${sanitizeDisplayText(h.label)} (${sanitizeDisplayText(h.username)}@${sanitizeDisplayText(h.host)}:${h.port})\n`);
      },
    }),
    defineCommand({
      name: 'cluster',
      category: 'modules',
      summary: 'The machines that share the work: see them, or which one a task would go to',
      usage: '/cluster [list|route <capability...>]',
      complete: (a) => (a.length <= 1 ? ['list', 'route'] : []),
      async run(args, ctx) {
        if (args[0] === 'route') {
          const res = await callWithAutoEnable<{ node: { id: string; label: string; endpoint: string } | null }>(ctx, 'mod-cluster', 'cluster.routeJob', {
            requiredCapabilities: args.slice(1),
          });
          ctx.write(res.node ? `Routed to ${sanitizeDisplayText(res.node.label)} (${sanitizeDisplayText(res.node.endpoint)})\n` : 'No matching healthy cluster node available.\n');
          return;
        }
        if ((!args[0] || args[0] === 'list') && ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('cluster');
          return;
        }
        const res = await callWithAutoEnable<{ nodes: Array<{ id: string; label: string; online: boolean; draining: boolean; loadScore: number }> }>(ctx, 'mod-cluster', 'cluster.listNodes', {});
        if (res.nodes.length === 0) { ctx.write('No cluster nodes registered.\n'); return; }
        for (const n of res.nodes) ctx.write(`  ${sanitizeDisplayText(n.id)}  ${sanitizeDisplayText(n.label)} [${n.online ? 'online' : 'stale'}${n.draining ? '/draining' : ''}] load=${n.loadScore}\n`);
      },
    }),
    defineCommand({
      name: 'bug',
      category: 'system',
      summary: 'Show what a report of a fault should say about this installation, without keys and passwords',
      usage: '/bug [note]',
      async run(args, ctx) {
        const note = args.join(' ').trim() || 'Generated via TUI /bug';
        const res = await callWithAutoEnable<{ bundle: Record<string, unknown> }>(ctx, 'mod-observe', 'support.bundle', { note });
        ctx.write(`${JSON.stringify(res.bundle, null, 2)}\n`);
      },
    }),
    defineCommand({
      name: 'login',
      category: 'model',
      summary: 'Sign in to a subscription or a program (ChatGPT, GitHub Copilot, Claude Code, Codex, Antigravity, ACP agents) or store an API key',
      usage: '/login [openai-codex|github-copilot|claude-code|codex|antigravity|<ACP agent>|<provider>|<ENV_KEY> <value>]',
      secretArgIndices: [1],
      complete: (a) => (a.length <= 1 ? ['openai-codex', 'github-copilot', 'claude-code', 'codex', 'antigravity', 'openai', 'anthropic', 'google', 'openrouter'] : []),
      async run(args, ctx) {
        const target = args[0]?.trim() || await readSignInProvider(ctx.client);
        if (!target) {
          await ctx.openWorkspaceModal?.('providers', { initialTab: 'subscriptions' });
          return;
        }
        const lower = target.toLowerCase();
        if (args[1]) {
          await ctx.client.call('secrets.set', { key: target, value: args.slice(1).join(' ') });
          ctx.write(`Stored encrypted credential "${sanitizeDisplayText(target)}".\n`);
          return;
        }
        const subscription = SUBSCRIPTION_LOGINS[lower];
        const program = subscription ? undefined : await namedProgram(ctx.client, programLoginName(lower)).catch(() => undefined);
        const { lines } = ctx;
        const isRemote = ctx.sshActive === true || lines?.isRemote() === true;
        if (lines && subscription) {
          await signInToSubscriptionInLines(ctx.client, subscription, lines, isRemote);
        } else if (lines && program) {
          await signInToProgramInLines(ctx.client, program, lines, isRemote);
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
        let pluginSummary = '';
        if (ctx.sshActive) {
          pluginSummary = 'plugins reload refused while --ssh is active; ';
        } else {
          try {
            const res = await ctx.client.call<Record<string, unknown>>('plugins.reload', {});
            const parsed = summarizePluginsReloadResponse(res);
            const detailParts: string[] = [];
            if (parsed.failedCount > 0) detailParts.push(`${parsed.failedCount} failed`);
            if (parsed.quarantinedCount > 0) detailParts.push(`${parsed.quarantinedCount} quarantined`);
            const statusExtras = detailParts.length > 0 ? `, ${detailParts.join(', ')}` : '';
            const detail = parsed.detail ? ` (${parsed.detail})` : '';
            pluginSummary = parsed.count !== undefined
              ? `plugins: ${parsed.count} reloaded${statusExtras}${detail}; `
              : `plugins reloaded${detail}; `;
          } catch (err) {
            const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
            if (!msg.includes('unknown rpc') && !msg.includes('unknown method') && !msg.includes('method not found')) {
              throw err;
            }
          }
        }
        const snap = await ctx.client.call<{ cursor?: number; sessions?: unknown[]; permissionMode?: string }>('shell.snapshot', {});
        await ctx.client.loadSessionDetail(ctx.sessionId).catch(() => {});
        await ctx.onPluginsReloaded?.();
        ctx.refreshStatus?.();
        ctx.write(`Reloaded live daemon state (${pluginSummary}cursor ${snap.cursor ?? 0}, ${snap.sessions?.length ?? 0} sessions, mode ${snap.permissionMode ?? ctx.client.getState().permissionMode}).\n`);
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
          void writeUpdate(call, writeLine).catch((err) => writeLine(`The update failed: ${err instanceof Error ? err.message : String(err)}`));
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
        await ctx.client.call('settings.set', { key: 'display.theme', value: next }).catch(() => {});
        ctx.refreshStatus?.();
        ctx.write(`Terminal theme set to "${sanitizeDisplayText(next)}".\n`);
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
        ctx.write(`Context: ${msgs.length} messages (~${est} tokens).\n`);
      },
    }),
    defineCommand({
      name: 'bookmarks',
      category: 'workspace',
      summary: 'What you bookmarked: read, copy or remove it',
      usage: '/bookmarks',
      async run(_args, ctx) {
        if (ctx.openWorkspaceModal) {
          await ctx.openWorkspaceModal('bookmarks');
          return;
        }
        ctx.write('Bookmarks are stored in ~/.goodvibes/v4/bookmarks.json.\n');
      },
    }),
    defineCommand({
      name: 'plugins',
      aliases: ['plugin'],
      category: 'modules',
      summary: 'Plugins: install, start, stop or remove one',
      usage: '/plugins [status|reload|unload <id>]',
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
          ctx.write('Refused switching hosts via /hosts while --ssh is active: remote-only SSH tool overrides are bound to the local isolated daemon.\n');
          return;
        }

        if (ctx.switchHost) {
          const switched = await switchOrPair(ctx, ctx.switchHost, target);
          if (!switched) return;
          const sessionSuffix = switched.switchedSessionId
            ? ` · session=${sanitizeDisplayText(switched.switchedSessionId)}`
            : '';
          ctx.write(
            `Switched active host from "${sanitizeDisplayText(switched.previousHostId)}" to "${sanitizeDisplayText(switched.host.id)}" (${sanitizeDisplayText(switched.host.url)}, tier=${switched.host.routeTier}, conn=${sanitizeDisplayText(switched.host.connection)}${sessionSuffix}).\n`,
          );
          ctx.refreshStatus?.();
          return;
        }

        ctx.write('Host switching via /hosts <target> requires an interactive CLI/TUI multi-host controller.\n');
      },
    }),
    defineCommand({
      name: 'status',
      category: 'system',
      summary: 'Whether GoodVibes is connected, its permission mode and its program',
      usage: '/status',
      run(_args, ctx) {
        const st = ctx.client.getState();
        ctx.write(`Connection: ${st.connection} | Cursor: ${st.cursor} | Mode: ${st.permissionMode} | Default Driver: ${st.defaultDriver} | Sessions: ${st.sessions.length}\n`);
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
    if (existsSync(join(cur, '.git'))) return true;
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

function topLevelScope(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/^\.\/+/, '');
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
    if (!lines || dataDir === undefined) throw new Error(`${err.message} Choose it under Hosts in the menu (Ctrl+K) to enter the code.`, { cause: err });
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
    ctx.write(`[wq] ${commitRunLine(run)}${lines ? ' Ctrl+C stops it.' : ''}\n`);
  });
  const made = (ctx.untilClosed ? Promise.race([commit, ctx.untilClosed.then(() => null)]) : commit).finally(() => { isOver = true; });
  let force = false;
  while (lines && !isOver) {
    await lines.untilStopped(async (stopped) => {
      await Promise.race([made.catch(() => {}), new Promise((go) => { stopped.addEventListener('abort', go, { once: true }); })]);
    });
    if (isOver) break;
    const answer: { readonly stopped: boolean } = await client.call('git.commit.stop', { cwd, force });
    if (answer.stopped && !force) ctx.write('[wq] Stopping the hook. Ctrl+C again ends it at once.\n');
    force ||= answer.stopped;
  }
  return made;
}

/**
 * Exact v3 `:wq` shared quit handler: checks for a Git repository, stages all changes,
 * builds a descriptive commit message, waits for commit completion, and exits.
 * Non-Git directories quit cleanly; commit failures report the error and keep the session open.
 */
export async function executeWriteQuit(ctx: WriteQuitContext): Promise<void> {
  if (ctx.sshActive) {
    ctx.write('[wq] Refused :wq while --ssh is active: local Git commit would target the local directory instead of the remote SSH workspace. Use /quit to exit.\n');
    return;
  }
  if (isOnThisComputer(ctx.client) && !isInsideGitRepo(ctx.cwd)) {
    ctx.exit();
    return;
  }
  try {
    const status = await ctx.client.call<{ files?: readonly WriteQuitStatusFile[]; dirty?: boolean }>('git.status', { cwd: ctx.cwd });
    const files = Array.isArray(status?.files) ? status.files : [];
    if (files.length === 0) {
      ctx.write('[wq] Working tree clean. Exiting without creating a commit.\n');
      ctx.exit();
      return;
    }
    if (files.some((f) => f.worktreeStatus !== ' ')) {
      ctx.write(`[wq] Staging changes in ${sanitizeDisplayText(ctx.cwd)}...\n`);
      await ctx.client.call('git.stage', { cwd: ctx.cwd, paths: ['.'] });
    }
    const changes = collectWriteQuitChanges(files);
    const message = buildWriteQuitCommitMessage(changes);
    ctx.write(`[wq] Committing ${changes.length} change${changes.length === 1 ? '' : 's'}: ${sanitizeDisplayText(message)}\n`);
    const result = await commitBeforeQuit(ctx, message);
    if (!result) {
      const note = '[wq] The commit goes on. GoodVibes says how it ended when you open it again.\n';
      ctx.write(note);
      ctx.exit(note);
      return;
    }
    const shortHash = typeof result?.sha === 'string' && result.sha.length > 0 ? result.sha.slice(0, 7) : 'unknown';
    const done = `[wq] Commit complete: ${commitDoneLine(result, `${shortHash} ${sanitizeDisplayText(message)}`)}\n`;
    if (result.hookOutput) ctx.write(`${stripAllAnsi(result.hookOutput)}\n`);
    ctx.write(done);
    ctx.exit(result.afterwards || result.hooksLeftOut ? done : undefined);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    ctx.write(`[wq] Commit failed: ${stripAllAnsi(msg).trim()}\n`);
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
