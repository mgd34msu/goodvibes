import { join } from 'node:path';
import { createInterface, emitKeypressEvents } from 'node:readline';
import {
  approvalChoices,
  approvedText,
  SECRET_WANTED,
  secretEndText,
  secretPromptIn,
  unofferedApprovalText,
  type GoodVibesClient,
} from '@goodvibes/client-runtime';
import {
  type ApprovalQuestion,
  type ApprovalRecord,
  type ApprovalScope,
  AUTONOMY_LEVELS,
  autonomyLevelToPermissionMode,
  costText,
  DRIVER_IDS,
  MISSING_OWN_TURN_NOTE,
  PERMISSION_MODES,
  permissionModeToAutonomyLevel,
  REASONING_EFFORTS,
  shownMessage,
  withoutMiddle,
  type AutonomyLevel,
  type DriverId,
  type FleetNodeRecord,
  type OneUseSecretPromptRecord,
  type PermissionMode,
  type ProgramModels,
  type ProgramRef,
  type SessionRecord,
  type ShellSnapshot,
} from '@goodvibes/contracts';
import { isSwitchedOn } from '@goodvibes/contracts/failed-modules';
import { followBegunCommits } from '../begun-commits.ts';
import {
  CLI_VERSION,
  createInlineLineCompleter,
  type ParsedCliArgs,
} from '../cli-args.ts';
import { formatRouteTierBadge, type CliMultiHostController } from '../cli-hosts.ts';
import {
  PARAMETERIZED_SLASH_COMMANDS,
  redactCommandLineForHistory,
  type SlashCommandContext,
  type SlashCommandDef,
  type WorkspaceModalKind,
  type WorkspaceModalOptions,
} from '../commands.ts';
import { mcpServerListText, type ListedMcpServer } from '../mcp-server-lines.ts';
import { moduleMark, moduleText, noteFailedModules, type ListedModule } from '../module-list.ts';
import {
  formatPluginNotifyLine,
  formatPluginPromptLines,
  formatQuestionLines,
  HIDDEN_QUESTION_HINT,
  isOwnText,
  parsePluginNotifyEvent,
  parsePluginPromptAnswer,
  parsePluginPromptEvent,
  QUESTION_HINT,
  takeQuestionLine,
  type ParsedPluginPromptEvent,
  type QuestionProgress,
  type QuestionStep,
} from '../plugin-ui-events.ts';
import { isReachedOverSsh, type LineTerminal } from '../program-login.ts';
import { MAX_HISTORY_ENTRIES, promptsToPick, textOfPrompt, TypedHistory, type EarlierPrompt } from '../prompt-history.ts';
import { readHiddenSecretFromTty } from '../subcommands.ts';
import {
  effortItems,
  loadPrograms,
  OPTIONS_ITEM,
  pickedProgramModel,
  pickModelOptions,
  programModelItems,
  programOf,
  programTitle,
  REFRESH_ITEM,
  setSessionEffort,
  setSessionModel,
  SIGN_IN_ITEM,
} from '../program-models.ts';
import { sendMessage, stopSending, unansweredMessage, type MessageHooks } from '../send-message.ts';
import { placeOfSession, type StartedIn } from '../session-folder.ts';
import { StreamingDeltaDeduplicator } from '../stream-dedup.ts';
import { InlineViewportRenderer, sanitizeTerminalPlainText } from '../tui/accessible.ts';
import { sanitizeDisplayText, stripAllAnsi, stripDangerousAnsi } from '../tui/ansi-sanitize.ts';
import { createPasteBurstGuard, trackPasteFloodGuard } from '../tui/composer.ts';
import { describeChangesError, listChangedFiles } from '../tui/git-changes.ts';
import { emitToolResultImages, type InlineImagePayload } from '../tui/inline-images.ts';
import { JUST_SHOWN_MS, OnePress, PRESS_AGAIN_MS } from '../tui/one-press.ts';
import { runInteractivePicker, type PickerItem } from '../tui/palette.ts';
import {
  renderAgentCockpitPane,
  renderApprovalCard,
  renderMarkdownAnsi,
  renderQueuedTray,
  renderStatusBar,
  renderToolCard,
  StreamingMarkdownRenderer,
} from '../tui/renderer.ts';
import { BookmarkStore } from '../tui/selection-clipboard.ts';
import { renderSplashAnsi } from '../tui/splash.ts';
import {
  ansiWrap,
  getAllTuiThemes,
  isLightTuiTheme,
  type TuiThemePalette,
} from '../tui/themes.ts';
import type { OpenedWindow } from '../tui/tui-state.ts';
import { expandAtFileMentions } from '../tui-helpers.ts';
import type { CommandView, RunningCommand } from '../typed-command.ts';
import { failureText, noteWaiting, stopWaiting } from '../waiting-note.ts';
import type { CliRunOptions } from './cmd-mcp.ts';
import { commandInLines, endsLine } from './command-in-lines.ts';
import { isLineEditor, LinesTogether, PastesInLine } from './pasted-lines.ts';

/** After this the picker opens without the list of a program that is still starting. */
const MODELS_WAIT_MS = 15_000;

export interface PendingLineScopeConfirm {
  readonly approvalId: string;
  readonly scope: 'session' | 'workspace' | 'always';
  readonly armedAt: number;
  readonly expiresAt: number;
}

export interface InteractiveMutableState {
  /** The project and the folder in it that the window works in. */
  startedIn: StartedIn;
  activeSessionId: string;
  activeAutonomyLevel: AutonomyLevel | undefined;
  activeModeOverride: PermissionMode | undefined;
  agentPaneOpen: boolean;
  themeId: string;
  checkpointCounter: number;
  activeConfirmDirectSshExec: ((summary: string) => Promise<boolean>) | null;
  pendingLineScopeConfirm: PendingLineScopeConfirm | null;
}

export interface ExecuteSharedInteractiveLineHooks {
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
  readonly messageHooks: MessageHooks;
  readonly commandView: CommandView;
  readonly getSessionId: () => string;
  readonly getModeOverride: () => PermissionMode | undefined;
  readonly buildContext: () => SlashCommandContext;
  readonly getApprovalShownAt?: ((approvalId: string) => number | undefined) | undefined;
  readonly markApprovalShown?: ((approvalId: string, at: number) => void) | undefined;
  readonly onApprovalResolved?: ((approvalId: string) => void) | undefined;
  readonly getVisibleApprovalId?: (() => string | undefined) | undefined;
}

export interface InlineReplSessionInput {
  readonly options: CliRunOptions;
  readonly parsed: ParsedCliArgs;
  readonly folderOf: (sessionId: string) => string;
  /** For what runs in this window itself. */
  readonly folderHereOf: (sessionId: string) => string;
  readonly dataDir: string;
  readonly activeClient: GoodVibesClient;
  readonly snapshot: ShellSnapshot;
  readonly session: SessionRecord;
  readonly prevSession: SessionRecord | undefined;
  readonly liveToolCount: number;
  readonly isDumbTerm: boolean;
  readonly state: InteractiveMutableState;
  readonly hostController: CliMultiHostController;
  readonly switchInteractiveHost: (
    target: string,
    onHostSwitched: (nextSid: string | undefined) => Promise<void> | void,
  ) => Promise<Awaited<ReturnType<CliMultiHostController['switchHost']>> & { readonly switchedSessionId?: string | undefined }>;
  readonly getEffectiveTheme: (tid?: string, probedMode?: 'light' | 'dark') => TuiThemePalette;
  readonly executeSharedInteractiveLine: (line: string, hooks: ExecuteSharedInteractiveLineHooks) => Promise<void>;
  readonly undoStack: string[];
  readonly commands: readonly SlashCommandDef[];
  readonly slashMap: ReadonlyMap<string, SlashCommandDef>;
  readonly persistedHistory: readonly EarlierPrompt[];
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
  /** Said once under the status line. */
  readonly startNote?: string | undefined;
  /** What was typed before the chat was open. */
  readonly typedAhead?: string | undefined;
  /** Told what the window can do as long as nobody uses it. */
  readonly onOpen?: ((window: OpenedWindow) => void) | undefined;
}

export async function runInlineReplSession(input: InlineReplSessionInput): Promise<number> {
  const {
    options,
    parsed,
    folderOf,
    folderHereOf,
    dataDir,
    activeClient,
    snapshot,
    session,
    prevSession,
    liveToolCount,
    isDumbTerm,
    state,
    hostController,
    switchInteractiveHost,
    getEffectiveTheme,
    executeSharedInteractiveLine,
    undoStack,
    commands,
    slashMap,
    persistedHistory,
  } = input;
  /** Whether what was written last has ended its line. */
  let isAtLineStart = true;
  const out = (text: string): void => {
    isAtLineStart = endsLine(text) ?? isAtLineStart;
    input.out(text);
  };
  const errOut = (text: string): void => {
    isAtLineStart = endsLine(text) ?? isAtLineStart;
    input.errOut(text);
  };

  const inlineAccessible = Boolean(parsed.accessible || isDumbTerm);
  const stripInlineColor = Boolean(parsed.noColor || process.env['NO_COLOR'] || isDumbTerm);
  const inlineViewport = new InlineViewportRenderer({
    write: out,
    accessible: inlineAccessible,
    ...(isDumbTerm ? { syncedOutput: false } : {}),
  });
  const onInlineImage =
    !inlineAccessible && !parsed.noColor
      ? (payload: InlineImagePayload): void => {
          inlineViewport.clearInline();
          emitToolResultImages([payload], out, { accessible: false });
        }
      : undefined;
  const mdStream = new StreamingMarkdownRenderer(() => getEffectiveTheme(state.themeId), undefined, {
    accessible: inlineAccessible,
    inlineImages: false,
    ...(onInlineImage ? { onInlineImage } : {}),
  });
  /** The line that is being written is drawn anew under what was printed since. */
  let onPrinted: (() => void) | undefined;
  const writeInline = (chunk: string): void => {
    if (!chunk) return;
    onPrinted?.();
    if (inlineAccessible) {
      const clean = sanitizeTerminalPlainText(chunk);
      if (!clean) return;
      // Preserve inline prompts without a trailing newline (e.g. accessible picker prompt)
      if (!chunk.endsWith('\n')) {
        out(clean);
        return;
      }
      const lines = clean.replace(/\r\n?/g, '\n').split('\n').filter((l, i, arr) => !(i === arr.length - 1 && l === ''));
      inlineViewport.commitLines(lines);
    } else {
      const clean = stripInlineColor ? stripAllAnsi(chunk) : stripDangerousAnsi(chunk);
      if (!clean) return;
      if (!chunk.endsWith('\n')) {
        out(clean);
        return;
      }
      const lines = clean.replace(/\r\n?/g, '\n').split('\n').filter((l, i, arr) => !(i === arr.length - 1 && l === ''));
      inlineViewport.commitLines(lines);
    }
  };
  const writeInlineErr = (chunk: string): void => {
    if (!chunk) return;
    onPrinted?.();
    if (inlineAccessible) {
      errOut(sanitizeTerminalPlainText(chunk));
    } else {
      errOut(stripInlineColor ? stripAllAnsi(chunk) : stripDangerousAnsi(chunk));
    }
  };
  /** Writes what a command puts out, which is clean but for colors. After `\r` the terminal itself writes over the line. */
  const writeOutput = (text: string, isError: boolean): void => {
    onPrinted?.();
    const shown = inlineAccessible || stripInlineColor ? text.split('\r').map(stripAllAnsi).join('\r') : text;
    (isError ? errOut : out)(shown);
  };

  const getInlineAutonomyLevel = (): AutonomyLevel => {
    const st = activeClient.getState();
    const effectiveMode = state.activeModeOverride ?? st.permissionMode;
    if (state.activeAutonomyLevel && autonomyLevelToPermissionMode(state.activeAutonomyLevel) === effectiveMode) {
      return state.activeAutonomyLevel;
    }
    if (state.activeModeOverride !== undefined) {
      return permissionModeToAutonomyLevel(state.activeModeOverride);
    }
    return st.autonomyLevel ?? permissionModeToAutonomyLevel(effectiveMode);
  };

  const printStatus = (): void => {
    if (parsed.quiet) return;
    const st = activeClient.getState();
    const s = st.sessions.find((x) => x.id === state.activeSessionId) ?? session;
    writeInline(
      renderStatusBar(
        {
          driverId: s.driverId,
          model: s.model,
          permissionMode: state.activeModeOverride ?? st.permissionMode,
          autonomyLevel: getInlineAutonomyLevel(),
          themeId: state.themeId,
          gitBranch: s.branchName,
          activeFleetCount: st.fleet.filter((n) => !n.isBackgroundService && n.status === 'running').length,
          pendingApprovals: st.approvals.filter((a) => a.sessionId === state.activeSessionId).length,
          queuedCount: (st.queuedBySession[state.activeSessionId] ?? []).length,
        },
        getEffectiveTheme(),
      ),
    );
  };

  if (!parsed.quiet && !inlineAccessible) {
    const cols = Math.max(40, process.stdout.columns ?? 92);
    const splashLines = renderSplashAnsi(cols, {
      workingDir: folderOf(session.id),
      model: session.model ?? 'default',
      provider: session.driverId,
      toolCount: liveToolCount,
      lastSessionId: prevSession?.id,
      version: CLI_VERSION,
      noColor: stripInlineColor,
      isLightTheme: isLightTuiTheme(getEffectiveTheme()),
    });
    out(`${splashLines.join('\n')}\n\n`);
  } else if (inlineAccessible && !parsed.quiet) {
    writeInline(`GoodVibes v4 (${CLI_VERSION}) — Accessible screen-reader mode\n`);
  }
  printStatus();
  if (input.startNote) writeInline(`${input.startNote}\n`);
  if (state.agentPaneOpen) {
    const f = await activeClient.call<{ nodes: FleetNodeRecord[] }>('fleet.list', {});
    writeInline(renderAgentCockpitPane(true, f.nodes, { approvals: snapshot.approvals, theme: getEffectiveTheme() }));
  }

  const INLINE_DATA_IMAGE_RE = /data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]{16,})/g;
  const inlineDeltaDedup = new StreamingDeltaDeduplicator();
  const activeTools = new Map<string, { label: string; startedAt: number }>();
  let streamedRawTurn = false;
  let inlineTurnActive = false;
  let pendingInlineUsage: string | null = null;
  const flushPendingInlineUsage = (): void => {
    if (!pendingInlineUsage) return;
    const usageLine = pendingInlineUsage;
    pendingInlineUsage = null;
    writeInline(usageLine);
  };
  const pendingPluginPrompts: ParsedPluginPromptEvent[] = [];
  const approvalShownAtById = new Map<string, number>();
  const questionProgress: QuestionProgress = new Map();
  /** The card being answered, when an external program asks a question with it. */
  const openQuestionCard = (): ApprovalRecord | undefined => {
    const shown = activeClient.getState().approvals.find((a) => a.sessionId === state.activeSessionId);
    return shown?.questions?.length ? shown : undefined;
  };
  /** The question of a card that is answered next. */
  const nextQuestion = (card: ApprovalRecord | undefined): ApprovalQuestion | undefined =>
    card?.questions?.[questionProgress.get(card.id)?.length ?? 0];
  // With `--accessible` the terminal itself shows what is typed into the line, so a secret has a hidden field of its own.
  const isLineShown = inlineAccessible && !options.stdin && process.stdin.isTTY;
  const questionHint = (question: ApprovalQuestion | undefined): string =>
    `${question?.secret && isLineShown ? HIDDEN_QUESTION_HINT : QUESTION_HINT} Ctrl+C stops the turn.`;
  /** The secrets this window says the agent wants, by the id of the request. */
  const requestsShown = new Map<string, string>();
  /** Requests answered here of which the client's state doesn't know yet that they are over. */
  const answeredSecrets = new Set<string>();
  /** The request or the card whose secret is being typed. */
  let typedSecret: { readonly askedBy: string; isOver: boolean } | undefined;
  const wantedSecret = (): OneUseSecretPromptRecord | undefined => secretPromptIn(
    activeClient.getState().pendingSecretPrompts.filter(({ id }) => !answeredSecrets.has(id)),
    state.activeSessionId,
  );
  const showSecretRequest = (prompt: OneUseSecretPromptRecord): void => {
    const label = sanitizeDisplayText(prompt.label);
    requestsShown.set(prompt.id, label);
    const about = prompt.description ? ` · ${sanitizeDisplayText(prompt.description)}` : '';
    writeInline(`\nSecret wanted: ${label}${about}\nPress Enter on an empty line to type it, hidden.\n`);
  };
  /** Shows what the open session waits for: approvals, answers and secrets. */
  const renderWaitingRequests = (): void => {
    for (const prompt of activeClient.getState().pendingSecretPrompts) {
      if (secretPromptIn([prompt], state.activeSessionId)) showSecretRequest(prompt);
    }
    const pending = activeClient.getState().approvals.filter((a) => a.sessionId === state.activeSessionId);
    if (pending.length === 0) return;
    const theme = getEffectiveTheme();
    const now = Date.now();
    for (const a of pending) {
      if (!approvalShownAtById.has(a.id)) {
        approvalShownAtById.set(a.id, now);
      }
      writeInline(renderApprovalCard(a, theme, questionHint(a.questions?.[0])));
    }
  };
  let repaintPromptFn: (() => void) | null = null;
  /** What is said about a message that is not in the conversation at once. */
  const messageHooksFor = (typed: string): MessageHooks => {
    const sessionId = state.activeSessionId;
    const text = typed.trim();
    return {
      onWaiting: () => {
        if (activeClient.getState().connection !== 'connected') writeInline('\nNo connection. Your message goes out once it is back.\n');
      },
      onFailed: (err) => {
        const reason = stripAllAnsi(err instanceof Error ? err.message : String(err));
        const start = sanitizeDisplayText(text.length > 80 ? `${text.slice(0, 80)}…` : text);
        writeInlineErr(unansweredMessage(activeClient, sessionId, text)
          ? `\nNo answer to "${start}": ${reason}. If it is not in the conversation, send it again.\n`
          : `Error: ${reason}\n`);
        repaintPromptFn?.();
      },
    };
  };
  const stopNotingWaiting = noteWaiting(activeClient, (text) => {
    writeInlineErr(`\n${text}`);
    repaintPromptFn?.();
  });
  let stopFollowingCommits = (): void => {};
  /** For the commits on this computer whose app was closed before they ended. */
  const followCommits = (): void => {
    stopFollowingCommits();
    if (parsed.sshTarget) return;
    stopFollowingCommits = followBegunCommits(dataDir, activeClient, (note, isError) => {
      (isError ? writeInlineErr : writeInline)(`\n${note}\n`);
      repaintPromptFn?.();
    });
  };
  followCommits();
  const stopNotingFailedModules = noteFailedModules(activeClient, (text) => {
    writeInline(`\n${text}`);
    repaintPromptFn?.();
  });
  const unsubInlineEvents = activeClient.subscribeEvents((rawEnv) => {
    const env = inlineDeltaDedup.process(rawEnv);
    if (!env) return;
    const pluginNotify = parsePluginNotifyEvent(env.event);
    if (pluginNotify) {
      writeInline(`\n${formatPluginNotifyLine(pluginNotify)}\n`);
      repaintPromptFn?.();
      return;
    }
    const pluginPrompt = parsePluginPromptEvent(env.event);
    if (pluginPrompt) {
      if (!pendingPluginPrompts.some((p) => p.promptId === pluginPrompt.promptId)) {
        pendingPluginPrompts.push(pluginPrompt);
        if (pendingPluginPrompts.length === 1) {
          writeInline(`\n${formatPluginPromptLines(pluginPrompt)}\n`);
          repaintPromptFn?.();
        }
      }
      return;
    }
    if (env.event.type === 'settings.updated') {
      if (state.activeModeOverride === undefined) {
        state.activeAutonomyLevel = undefined;
      }
      return;
    }
    if (env.event.type === 'secret_prompt.requested') {
      const { prompt } = env.event;
      if (prompt.status !== 'pending' || requestsShown.has(prompt.id) || !secretPromptIn([prompt], state.activeSessionId)) return;
      showSecretRequest(prompt);
      repaintPromptFn?.();
      return;
    }
    if (env.event.type === 'secret_prompt.resolved') {
      const { promptId, status } = env.event;
      const label = requestsShown.get(promptId);
      requestsShown.delete(promptId);
      answeredSecrets.delete(promptId);
      if (label === undefined) return;
      const isTyping = typedSecret?.askedBy === promptId;
      if (isTyping && typedSecret) typedSecret.isOver = true;
      writeInline(`\n${label}: ${secretEndText(status)}.${isTyping ? ' Press Enter to go back to your message.' : ''}\n`);
      repaintPromptFn?.();
      return;
    }
    if (env.sessionId && env.sessionId !== state.activeSessionId) return;
    const theme = getEffectiveTheme();
    if (env.event.type === 'turn.started') {
      activeTools.clear();
      streamedRawTurn = false;
      inlineTurnActive = true;
      pendingInlineUsage = null;
      mdStream.reset();
      const { userMessageId } = env.event;
      const asked = activeClient.getState().messagesBySession[state.activeSessionId]?.findLast((m) => m.id === userMessageId);
      if (asked?.ownTurn) writeInline(`\n${ansiWrap(theme.muted, sanitizeDisplayText(shownMessage(asked)))}\n`);
    } else if (env.event.type === 'session.updated' && env.event.branchSwitched) {
      writeInline(`\n${ansiWrap(theme.muted, 'Switched to another branch of this session.')}\n`);
      repaintPromptFn?.();
    } else if (env.event.type === 'session.noted' && env.event.note.id.startsWith(MISSING_OWN_TURN_NOTE)) {
      writeInline(`\n${ansiWrap(theme.danger, sanitizeDisplayText(env.event.note.text))}\n`);
    } else if (env.event.type === 'turn.thinking_delta') {
      inlineTurnActive = true;
      if (parsed.verbose) writeInline(stripAllAnsi(env.event.delta));
    } else if (env.event.type === 'turn.delta') {
      inlineTurnActive = true;
      streamedRawTurn = true;
      const rendered = mdStream.push(env.event.delta);
      if (rendered) writeInline(rendered);
    } else if (env.event.type === 'turn.tool_call') {
      inlineTurnActive = true;
      const flushed = mdStream.flush();
      if (flushed) writeInline(flushed);
      // Some agents name a call first and say what it does a moment later; it is printed once, and its result has the better words.
      const started = activeTools.has(env.event.tool.callId);
      activeTools.set(env.event.tool.callId, { label: env.event.tool.label, startedAt: env.event.tool.startedAt });
      if (!started) writeInline(`\n${renderToolCard(env.event.tool, theme)}`);
    } else if (env.event.type === 'turn.tool_result') {
      const prev = activeTools.get(env.event.callId);
      activeTools.delete(env.event.callId);
      writeInline(renderToolCard({
        callId: env.event.callId,
        toolName: env.event.callId,
        label: prev?.label ?? env.event.callId,
        status: env.event.status,
        detail: env.event.detail,
        error: env.event.error,
        startedAt: prev?.startedAt ?? env.event.finishedAt,
        finishedAt: env.event.finishedAt,
      }, theme));
      // Inline non-accessible mode is the safe surface for raw Kitty/iTerm2 tool-result images
      const rawDetail = env.event.detail ?? '';
      if (!inlineAccessible && !parsed.noColor && rawDetail.includes('data:image/')) {
        const imgs: Array<{ readonly mediaType: string; readonly base64: string; readonly alt: string }> = [];
        INLINE_DATA_IMAGE_RE.lastIndex = 0;
        let imgM: RegExpExecArray | null;
        while ((imgM = INLINE_DATA_IMAGE_RE.exec(rawDetail)) !== null) {
          imgs.push({ mediaType: imgM[1]!, base64: imgM[2]!, alt: prev?.label ?? env.event.callId });
        }
        if (imgs.length > 0) {
          inlineViewport.clearInline();
          emitToolResultImages(imgs, out, { accessible: false });
        }
      }
    } else if (env.event.type === 'approval.requested') {
      approvalShownAtById.set(env.event.approval.id, Date.now());
      writeInline(renderApprovalCard(env.event.approval, theme, questionHint(env.event.approval.questions?.[0])));
      repaintPromptFn?.();
    } else if (env.event.type === 'approval.resolved' && typedSecret?.askedBy === env.event.approval.id) {
      typedSecret.isOver = true;
      writeInline('\nThis question is over. Press Enter to go back.\n');
    } else if (env.event.type === 'queue.enqueued') {
      writeInline(renderQueuedTray(activeClient.getState().queuedBySession[state.activeSessionId] ?? [], theme));
    } else if (env.event.type === 'turn.usage') {
      if (!parsed.quiet) {
        const u = env.event.usage;
        const cost = costText(u);
        const usageLine = `\n[usage: ${u.inputTokens} in / ${u.outputTokens} out${cost ? ` · ${cost}` : ''}]\n`;
        if (inlineTurnActive) {
          pendingInlineUsage = usageLine;
        } else {
          writeInline(usageLine);
        }
      }
    } else if (env.event.type === 'turn.completed') {
      activeTools.clear();
      if (streamedRawTurn) {
        const tail = mdStream.flush();
        if (tail) writeInline(tail);
        else writeInline('\n');
      } else if (env.event.content) {
        writeInline(
          `${renderMarkdownAnsi(env.event.content, theme, undefined, {
            accessible: inlineAccessible,
            inlineImages: false,
            ...(onInlineImage ? { onInlineImage } : {}),
          })}\n`,
        );
      } else {
        writeInline('\n');
      }
      streamedRawTurn = false;
      inlineTurnActive = false;
      mdStream.reset();
      flushPendingInlineUsage();
      printStatus();
      repaintPromptFn?.();
    } else if (env.event.type === 'turn.cancelled') {
      activeTools.clear();
      const tail = mdStream.flush();
      if (tail) writeInline(tail);
      streamedRawTurn = false;
      inlineTurnActive = false;
      mdStream.reset();
      flushPendingInlineUsage();
      writeInline(env.event.isSteered ? '\n' : env.event.isPaused ? '\n[Paused]\n' : '\n[Turn cancelled]\n');
      repaintPromptFn?.();
    } else if (env.event.type === 'turn.failed') {
      activeTools.clear();
      const tail = mdStream.flush();
      if (tail) writeInline(tail);
      streamedRawTurn = false;
      inlineTurnActive = false;
      mdStream.reset();
      flushPendingInlineUsage();
      writeInlineErr(`\nError: ${stripAllAnsi(env.event.error)}\n`);
      repaintPromptFn?.();
    }
  });

  // Render & seed grace-window timestamps for any pre-existing pending approvals on the active
  // session (e.g., `--resume`, `--continue`, or attaching to a session already waiting approval)
  renderWaitingRequests();

  // If a positional prompt was passed to `goodvibes "<prompt>"`, dispatch it right away!
  if (parsed.prompt?.trim()) {
    let promptToSend = parsed.prompt.trim();
    if (parsed.sshTarget) {
      if (/(?:^|\s)@[A-Za-z0-9._/-]+/.test(promptToSend)) {
        writeInlineErr('Local @file expansion is disabled while --ssh is active; ask the model to read remote files instead.\n');
      }
    } else {
      const expanded = expandAtFileMentions(promptToSend, folderHereOf(state.activeSessionId));
      for (const w of expanded.warnings) writeInlineErr(`${w}\n`);
      promptToSend = expanded.expanded;
    }
    await sendMessage(activeClient, 'turn.send', { sessionId: state.activeSessionId, content: promptToSend }, messageHooksFor(parsed.prompt));
  }

  await new Promise<void>((resolveLoop) => {
    let rlClosed = false;
    let loopResolved = false;
    let modalActive = false;
    let pendingYoloConfirmUntil = 0;
    let pendingAccessibleLineResolver: ((line: string | null) => void) | null = null;
    /** A command waits for the next line, which is no message then. */
    let lineAsked: { readonly isHidden: boolean; readonly take: (line: string | undefined) => void } | undefined;
    /** Stops the command that is running, instead of the turn. */
    let runningCommand: AbortController | undefined;
    /** What was typed with `!` and runs now. */
    let shellCommand: RunningCommand | undefined;
    /** Its name stands in front of the line that is being typed. */
    let isShellPromptShown = false;
    /** Nobody is here any more who could stop a command. */
    let hasLeft = false;
    const leave = (): void => {
      hasLeft = true;
      shellCommand?.stop();
    };
    let isEnded = (): void => {};
    const untilClosed = new Promise<void>((resolve) => { isEnded = resolve; });
    const queuedAccessibleLines: Array<{ readonly line: string; readonly askedThen?: string | null | undefined }> = [];
    let processingAccessibleLine = false;

    const completer = createInlineLineCompleter({
      getCwd: () => folderHereOf(state.activeSessionId),
      commands,
      slashMap,
      sshActive: Boolean(parsed.sshTarget),
      getApprovals: () => activeClient.getState().approvals,
    });

    const isTyped = !options.stdin && process.stdin.isTTY;
    // When its input ends, readline hands over what is in the line. In a terminal that is a line nobody has sent.
    let hasTerminalEnded = false;
    if (isTyped) process.stdin.once('end', () => { hasTerminalEnded = true; });
    const typedAhead = Buffer.from(input.typedAhead ?? '');
    if (typedAhead.length > 0) process.stdin.unshift(typedAhead);
    // In `--accessible` or `TERM=dumb` mode, disable Node readline terminal/ANSI output so screen readers
    // and dumb terminals never receive cursor-left/clear-line escape sequences.
    const rl = createInterface({
      input: options.stdin ?? process.stdin,
      ...(inlineAccessible ? { terminal: false } : { output: process.stdout, prompt: 'gv> ', completer }),
      historySize: MAX_HISTORY_ENTRIES,
    });
    // Closing it on a terminal that is gone fails while it resets the keyboard, and it closes only when that is heard.
    rl.on('error', () => {});
    /** The question that a typed line answers now, since when it can be read, and whether something else was being written when it came up. */
    let asked: { readonly id: string; at: number; wasWriting: boolean } | undefined;
    /** To be called when a question may have come up or gone. */
    const noteAsked = (): void => {
      const card = openQuestionCard();
      const id = pendingPluginPrompts[0]?.promptId ?? (card && `${card.id}:${questionProgress.get(card.id)?.length ?? 0}`);
      if (id !== asked?.id) asked = id === undefined ? undefined : { id, at: Infinity, wasWriting: Boolean(rl.line) };
      if (!asked) return;
      if (modalActive) asked.at = Infinity;
      else if (asked.at === Infinity) asked.at = Date.now();
    };
    const questionNow = (): string | null => {
      noteAsked();
      return asked?.id ?? null;
    };
    const safePrompt = (): void => {
      noteAsked();
      if (rlClosed || modalActive || ((runningCommand || shellCommand) && !lineAsked)) return;
      if (inlineAccessible) {
        writeInline('gv> ');
      } else {
        rl.prompt(true);
      }
    };
    repaintPromptFn = safePrompt;

    const secretAsked = (): boolean => nextQuestion(openQuestionCard())?.secret === true;
    let pastes: PastesInLine | undefined;
    if (isLineEditor(rl)) {
      // A secret answer is typed hidden; readline writes everything it shows through this one method.
      const writeEcho = rl._writeToOutput.bind(rl);
      rl._writeToOutput = (text: string): void => {
        const isHidden = lineAsked ? lineAsked.isHidden : secretAsked();
        const prompt = text.startsWith(rl.getPrompt()) ? rl.getPrompt() : '';
        writeEcho(isHidden ? `${prompt}${text.slice(prompt.length).replace(/[^\r\n]/g, '•')}` : text);
      };
      if (isTyped && !inlineAccessible) {
        pastes = new PastesInLine(rl, process.stdin, typedAhead.length, (text) => { process.stdout.write(text); }, persistedHistory);
        onPrinted = () => {
          if (isShellPromptShown) process.stdout.write(`${rl.prevRows ? `\x1b[${rl.prevRows}A` : ''}\r\x1b[J`);
          isShellPromptShown = false;
          rl.prevRows = 0;
        };
        // Readline stops reading when the program goes on after Ctrl+Z.
        rl.on('SIGCONT', () => rl.resume());
      }
    }
    /** The terminal itself shows and edits the line of `--accessible`, and hands it over whole. */
    const linesTogether = isTyped && inlineAccessible
      ? new LinesTogether(process.stdin, () => {
          writeInline('\n[Not sent yet. Enter sends these lines together, Ctrl+C throws them away.]\n');
          safePrompt();
        })
      : undefined;
    /** Puts a text into the line, to be sent with Enter. */
    const putInLine = (text: string): void => {
      if (pastes) pastes.insert(text);
      else rl.write(text);
    };

    const readAccessibleLine = (): Promise<string | null> => {
      if (queuedAccessibleLines.length > 0) {
        return Promise.resolve(queuedAccessibleLines.shift()!.line);
      }
      if (rlClosed) {
        return Promise.resolve(null);
      }
      return new Promise<string | null>((resolve) => {
        pendingAccessibleLineResolver = resolve;
        rl.resume();
      });
    };

    const rawInvokePicker = options.pickerImpl ?? runInteractivePicker;
    const invokePicker: typeof runInteractivePicker = (pickerOpts) => {
      if (!inlineAccessible) {
        inlineViewport.clearInline();
      }
      return rawInvokePicker({
        ...pickerOpts,
        out: inlineAccessible ? writeInline : out,
        ...(options.stdin ? { stdin: options.stdin } : {}),
        ...(inlineAccessible ? { readLine: readAccessibleLine } : {}),
      });
    };

    const runWithModalPaused = async <T>(fn: () => Promise<T>): Promise<T> => {
      if (modalActive) return fn();
      modalActive = true;
      noteAsked();
      if (inlineAccessible) {
        try {
          return await fn();
        } finally {
          modalActive = false;
        }
      }
      // Clear any stray partial line (e.g. from Ctrl+P) BEFORE detaching readline's stdin keypress listeners
      try { rl.write(null, { ctrl: true, name: 'u' }); } catch { /* ignore */ }
      rl.pause();
      const savedKeypress = process.stdin.isTTY
        ? (process.stdin.rawListeners('keypress') as Array<(...args: unknown[]) => void>)
        : [];
      if (process.stdin.isTTY) {
        process.stdin.removeAllListeners('keypress');
      }
      try {
        return await fn();
      } finally {
        modalActive = false;
        if (!rlClosed) {
          if (process.stdin.isTTY) {
            for (const listener of savedKeypress) {
              process.stdin.on('keypress', listener as (...args: unknown[]) => void);
            }
          }
          rl.resume();
          safePrompt();
        }
      }
    };

    /** Reads without showing what is typed, where the terminal itself would show it. */
    const readHiddenLine = async (question: string, signal: AbortSignal): Promise<string | undefined> => {
      const { stdin } = process;
      // Readline listens to the same input, and would take the answer for a message.
      const listeners = stdin.rawListeners('data') as Array<(...args: unknown[]) => void>;
      stdin.removeAllListeners('data');
      try {
        return await readHiddenSecretFromTty(question, writeInline, stdin, signal, true) ?? undefined;
      } finally {
        for (const listener of listeners) stdin.on('data', listener);
        if (!rlClosed) stdin.resume();
      }
    };

    const askLine: LineTerminal['ask'] = async (question, { isHidden = false, signal }) => {
      if (signal.aborted) return undefined;
      if (inlineAccessible && isHidden && isTyped && queuedAccessibleLines.length === 0) return readHiddenLine(question, signal);
      const { promise, resolve } = Promise.withResolvers<string | undefined>();
      const giveUp = (): void => resolve(undefined);
      signal.addEventListener('abort', giveUp, { once: true });
      try {
        if (inlineAccessible) {
          writeInline(`${question}: `);
          void readAccessibleLine().then((line) => resolve(line ?? undefined));
        } else {
          if (rlClosed) return undefined;
          lineAsked = { isHidden, take: resolve };
          rl.setPrompt(`${question}: `);
          safePrompt();
        }
        return await promise;
      } finally {
        signal.removeEventListener('abort', giveUp);
        if (signal.aborted) {
          pendingAccessibleLineResolver = null;
          if (lineAsked && !rlClosed) {
            rl.write(null, { ctrl: true, name: 'u' });
            writeInline('\n');
          }
        }
        lineAsked = undefined;
        if (!inlineAccessible) rl.setPrompt('gv> ');
      }
    };

    const lineTerminal: LineTerminal = {
      write: (text) => writeInline(text),
      ask: askLine,
      choose: async (title, choices) => (await runWithModalPaused(() => invokePicker({
        title,
        items: choices,
        theme: getEffectiveTheme(),
        out: writeInline,
        accessible: inlineAccessible,
      })))?.id,
      untilStopped: async (work) => {
        const stop = new AbortController();
        runningCommand = stop;
        try {
          await work(stop.signal);
        } finally {
          runningCommand = undefined;
        }
      },
      isClosed: () => rlClosed,
      isRemote: () => isReachedOverSsh() || activeClient.getActiveRoute()?.kind !== 'loopback',
    };

    /** Reads a secret hidden: `null` when the person refuses, nothing when what asked for it is over. */
    const typeHidden = async (askedBy: string, label: string, keys: string): Promise<string | null | undefined> => {
      const field = { askedBy, isOver: false };
      let value: string | undefined;
      typedSecret = field;
      writeInline(`${keys}\n`);
      await lineTerminal.untilStopped(async (signal) => {
        value = await askLine(label, { isHidden: true, signal });
      });
      typedSecret = undefined;
      return field.isOver || rlClosed ? undefined : value ?? null;
    };

    /** Takes a line as the answer to a question of another program. Nothing when no answer has been given yet. */
    const answerQuestion = async (card: ApprovalRecord, line: string): Promise<QuestionStep | undefined> => {
      const question = nextQuestion(card);
      const isEmpty = line.trim() === '';
      if (!question?.secret || !isLineShown || (!isEmpty && !isOwnText(question, line))) {
        return takeQuestionLine(card, questionProgress, line);
      }
      if (!isEmpty) {
        writeInline(`Not sent, because the answer is a secret. ${HIDDEN_QUESTION_HINT}\n`);
        return undefined;
      }
      const isOptional = question.required === false;
      const typed = await typeHidden(card.id, 'the answer', `Enter alone ${isOptional ? 'leaves it empty' : 'goes back'}, Ctrl+C declines.`);
      if (typed === undefined || (typed === '' && !isOptional)) return undefined;
      return typed === null ? takeQuestionLine(card, questionProgress, 'n') : takeQuestionLine(card, questionProgress, typed, true);
    };

    /** Lets the person type a secret the agent asked for. */
    const typeSecret = async (prompt: OneUseSecretPromptRecord): Promise<void> => {
      const value = await typeHidden(prompt.id, sanitizeDisplayText(prompt.label), 'Enter alone goes back to your message, Ctrl+C refuses.');
      if (value === undefined) return;
      if (value !== '') {
        answeredSecrets.add(prompt.id);
        requestsShown.delete(prompt.id);
        try {
          if (value === null) await activeClient.call('secretPrompt.cancel', { promptId: prompt.id });
          else await activeClient.call('secretPrompt.submit', { promptId: prompt.id, value });
          writeInline(value === null ? '[Refused]\n' : '[Secret sent]\n');
        } catch (err) {
          answeredSecrets.delete(prompt.id);
          writeInlineErr(`That didn't reach the agent: ${stripAllAnsi(err instanceof Error ? err.message : String(err))}\n`);
        }
      }
      const next = wantedSecret();
      if (next) showSecretRequest(next);
    };

    const liveHistory = [...persistedHistory];
    const typedHistory = new TypedHistory(liveHistory, dataDir, slashMap);

    const activeSession = (): SessionRecord => activeClient.getState().sessions.find((s) => s.id === state.activeSessionId) ?? session;

    /** Offers the models an outside program lists: the last list when there is one, or else the one it gives now. */
    const pickProgramModel = async (program: ProgramRef, forceRefresh = false): Promise<void> => {
      const answered = activeSession();
      let list: ProgramModels | undefined;
      let loadError: string | undefined;
      let isStarting = true;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, MODELS_WAIT_MS);
        const show = (): void => {
          isStarting = false;
          clearTimeout(timer);
          resolve();
        };
        void loadPrograms(activeClient, program, (next, isAsking) => {
          list = next;
          if (!isAsking || (!forceRefresh && next.models.length > 0)) show();
        }, forceRefresh).catch((err: unknown) => {
          loadError = err instanceof Error ? err.message : String(err);
          show();
        });
      });
      const picked = await invokePicker({
        title: `${programTitle(program)}: models of your account`,
        items: programModelItems(program, answered, list, isStarting, loadError),
        placeholder: 'Filter models...',
        theme: getEffectiveTheme(),
        out: writeInline,
        accessible: inlineAccessible,
      });
      if (!picked) return;
      if (picked.id === REFRESH_ITEM) return pickProgramModel(program, true);
      if (picked.id === SIGN_IN_ITEM) {
        writeInline(`Sign in with /login ${sanitizeDisplayText(program.acpAgentId ?? program.driverId)}\n`);
        return;
      }
      if (picked.id === OPTIONS_ITEM) {
        await pickModelOptions({
          client: activeClient,
          session: answered,
          autonomyLevel: getInlineAutonomyLevel(),
          pick: (title, items) => invokePicker({
            title,
            items,
            placeholder: 'Filter options...',
            theme: getEffectiveTheme(),
            out: writeInline,
            accessible: inlineAccessible,
          }),
          say: (line) => writeInline(`${line}.\n`),
        });
        return;
      }
      const choice = pickedProgramModel(picked);
      if (!choice) return;
      const notice = await setSessionModel(activeClient, answered, choice.modelId);
      printStatus();
      writeInline(choice.modelId
        ? `Session model set to "${sanitizeDisplayText(choice.modelId)}".\n`
        : `${programTitle(program)} uses its own default model.\n`);
      if (notice) writeInline(`${notice}\n`);
    };

    const openInlineWorkspaceSummary = async (
      kind: WorkspaceModalKind,
      opts?: WorkspaceModalOptions,
    ): Promise<void> => {
      if (kind === 'context') {
        const msgs = activeClient.getState().messagesBySession[state.activeSessionId] ?? [];
        const totalChars = msgs.reduce((a, m) => a + m.content.length, 0);
        writeInline(`Context Inspector: ${msgs.length} message(s), ~${Math.ceil(totalChars / 4)} tokens.\n`);
      } else if (kind === 'compaction') {
        const res = await activeClient.call<{ snapshots?: Array<{ snapshotId: string; trigger: string; messagesBefore: number; messagesAfter: number }> }>('compaction.snapshots', { sessionId: state.activeSessionId }).catch(() => ({ snapshots: [] }));
        const snaps = res.snapshots ?? [];
        writeInline(snaps.length === 0
          ? 'Compaction History: no snapshots recorded yet.\n'
          : `Compaction History (${snaps.length}):\n${snaps.map((s) => `  - ${sanitizeDisplayText(s.snapshotId)} [${sanitizeDisplayText(s.trigger)}] ${s.messagesBefore}→${s.messagesAfter} msgs`).join('\n')}\n`);
      } else if (kind === 'changes') {
        if (parsed.sshTarget) {
          writeInline('Local Git changes/diff are disabled while --ssh is active (run `!git status` or `!git diff` for the remote repository).\n');
          return;
        }
        writeInline(await listChangedFiles((method, params) => activeClient.call(method, params), folderOf(state.activeSessionId))
          .catch((err: unknown) => `${describeChangesError(err)}\n`));
      } else if (kind === 'bookmarks') {
        const store = new BookmarkStore(join(dataDir, 'bookmarks.json'), join(dataDir, 'saved-blocks'));
        const items = store.list();
        writeInline(items.length === 0
          ? 'Bookmarks: none saved yet.\n'
          : `Bookmarks (${items.length}):\n${items.map((b) => `  - ${sanitizeDisplayText(b.label)} [${sanitizeDisplayText(b.key)}]${b.savedPath ? ` (${sanitizeDisplayText(b.savedPath)})` : ''}`).join('\n')}\n`);
      } else if (kind === 'mcp') {
        if (parsed.sshTarget) {
          writeInline('Local MCP servers are disabled while --ssh remote-only isolation is active.\n');
          return;
        }
        try {
          const { servers } = await activeClient.call<{ servers: readonly ListedMcpServer[] }>('mcp.servers.list', {});
          writeInline(mcpServerListText(servers));
        } catch (err) {
          writeInline(`The MCP servers could not be read: ${sanitizeDisplayText(err instanceof Error ? err.message : String(err))}\n`);
        }
      } else if (kind === 'model') {
        await runWithModalPaused(async () => {
          const program = programOf(activeSession());
          if (program) {
            await pickProgramModel(program);
            return;
          }
          const catRes = await activeClient.call<{
            models: Array<{ id: string; provider: string; displayName?: string; available: boolean }>;
          }>('models.catalog', {}).catch(() => null);
          let modelItems: PickerItem[] = [];
          if (catRes && Array.isArray(catRes.models) && catRes.models.length > 0) {
            modelItems = catRes.models.map((m) => ({
              id: m.id,
              label: m.id,
              category: m.available ? `${m.provider} ✓` : m.provider,
              ...(m.displayName && m.displayName !== m.id ? { detail: m.displayName } : {}),
            }));
          } else {
            const provRes = await activeClient.call<{ providers: Array<{ id: string; displayName?: string; name?: string; configured: boolean; defaultModels?: readonly string[] }> }>('providers.list', {}).catch(() => ({ providers: [] }));
            modelItems = provRes.providers.flatMap((p) => {
              const label = p.displayName ?? p.name;
              return (p.defaultModels ?? []).map((m) => ({
                id: m,
                label: m,
                category: p.configured ? `${p.id} ✓` : p.id,
                ...(label ? { detail: label } : {}),
              }));
            });
          }
          const picked = await invokePicker({
            title: 'Model Workspace',
            items: modelItems,
            placeholder: 'Filter models (e.g. gpt-5, claude, gemini, ollama)...',
            theme: getEffectiveTheme(),
            out: writeInline,
            accessible: inlineAccessible,
          });
          if (picked) {
            await setSessionModel(activeClient, activeSession(), picked.id);
            printStatus();
            writeInline(`Session model set to "${sanitizeDisplayText(picked.id)}".\n`);
          }
        });
      } else if (kind === 'settings') {
        writeInline('Settings: use /settings get <key> or /settings set <key> <value>, or run without --inline for the interactive Settings modal.\n');
      } else if (kind === 'autonomy') {
        const res = await activeClient.call<{ level: string; spec: { label: string; description: string } }>('autonomy.get', {}).catch(() => null);
        writeInline(res ? `Autonomy: ${res.spec.label} (${res.level}) — ${res.spec.description}\n` : 'Autonomy: use /autonomy <off|low|medium|high|max|yolo>.\n');
      } else if (kind === 'theme') {
        const lines = getAllTuiThemes(dataDir).map((t) => `  ${sanitizeDisplayText(t.id).padEnd(18)} ${sanitizeDisplayText(t.name)}`);
        writeInline(`Themes (plus "system" / "auto"):\n${lines.join('\n')}\n`);
      } else if (kind === 'sessions' && !opts?.initialQuery) {
        const { sessions, pendingSecretPrompts } = activeClient.getState();
        writeInline(sessions.length === 0 ? 'No sessions found.\n' : `Sessions:\n${sessions.map((s) => `  ${s.id === state.activeSessionId ? '▸' : ' '} ${sanitizeDisplayText(s.id)} [${sanitizeDisplayText(s.driverId)}] ${sanitizeDisplayText(s.title)}${secretPromptIn(pendingSecretPrompts, s.id) ? ` · ${SECRET_WANTED}` : ''}`).join('\n')}\n`);
      } else if (kind === 'modules') {
        if (parsed.sshTarget) {
          writeInline('Opt-in modules are disabled while --ssh remote-only isolation is active.\n');
          return;
        }
        const res = await activeClient.call<{ modules: ListedModule[] }>('modules.list', {});
        writeInline(`Modules:\n${res.modules.map((m) => `  ${moduleMark(m)} ${sanitizeDisplayText(m.id)} — ${moduleText(m)}`).join('\n')}\n`);
      } else if (kind === 'help') {
        const helpCmd = slashMap.get('help');
        if (helpCmd) await helpCmd.run(['all'], buildCmdContext());
      } else if (kind === 'setup') {
        writeInline('Onboarding & Setup: use /model, /driver, /autonomy, /theme, or /settings (or run without --inline for the full-screen wizard).\n');
      } else {
        const cmdName =
          kind === 'checkpoints'
            ? 'checkpoint'
            : kind === 'sessions'
              ? 'search'
              : kind === 'permissions' && opts?.initialTab === 'exposure'
                ? 'exposure'
                : kind;
        const cmd = slashMap.get(cmdName);
        if (cmd) {
          const fallbackArgs =
            kind === 'checkpoints'
              ? ['list']
              : kind === 'permissions' && opts?.initialTab === 'never-run'
                ? ['never-run', 'list']
                : opts?.initialQuery
                  ? [opts.initialQuery]
                  : [];
          await cmd.run(fallbackArgs, { ...buildCmdContext(), openWorkspaceModal: undefined });
        }
      }
    };

    const commandView = (): CommandView => {
      const view = commandInLines({
        write: writeOutput,
        isAtLineStart: () => isAtLineStart,
        canDraw: !inlineAccessible && !options.stdout && process.stdout.isTTY,
        isTyped,
        drawPrompt: (label) => {
          if (rlClosed || modalActive || lineAsked) return;
          rl.setPrompt(label);
          rl.prompt(true);
          isShellPromptShown = true;
        },
      });
      return {
        ...view,
        onStart: (running) => {
          shellCommand = running;
          view.onStart(running);
          if (hasLeft) running.stop();
        },
        onEnd: (running, note) => {
          view.onEnd(running, note);
          shellCommand = undefined;
          if (!inlineAccessible && !lineAsked) rl.setPrompt('gv> ');
        },
      };
    };

    const runLine = async (line: string): Promise<void> => {
      const messageHooks = messageHooksFor(line);
      await executeSharedInteractiveLine(line, {
        out: writeInline,
        errOut: writeInlineErr,
        messageHooks,
        commandView: commandView(),
        getSessionId: () => state.activeSessionId,
        getModeOverride: () => state.activeModeOverride,
        buildContext: () => ({ ...buildCmdContext(), messageHooks }),
        getApprovalShownAt: (id) => approvalShownAtById.get(id),
        markApprovalShown: (id, at) => { approvalShownAtById.set(id, at); },
        onApprovalResolved: (id) => { approvalShownAtById.delete(id); },
      });
    };

    /** Clears host-scoped prompts and streaming/tool state without sending Host A's prompt cancels to Host B. */
    const enterHost = async (nextSid: string | undefined): Promise<void> => {
      pendingPluginPrompts.length = 0;
      approvalShownAtById.clear();
      state.activeModeOverride = undefined;
      state.activeAutonomyLevel = undefined;
      streamedRawTurn = false;
      inlineTurnActive = false;
      pendingInlineUsage = null;
      activeTools.clear();
      inlineDeltaDedup.reset();
      mdStream.reset();
      followCommits();
      if (nextSid) {
        buildCmdContext().setSessionId(nextSid);
      } else {
        renderWaitingRequests();
      }
      await activeClient.call<{ tools?: unknown[] }>('tools.list', {}).catch(() => null);
    };

    const buildCmdContext = (): SlashCommandContext => ({
      client: activeClient,
      sessionId: state.activeSessionId,
      ...placeOfSession(activeClient, state.activeSessionId, state.startedIn),
      cwd: folderOf(state.activeSessionId),
      dataDir,
      sshActive: Boolean(parsed.sshTarget),
      nextCheckpointNum: () => ++state.checkpointCounter,
      write: writeInline,
      toggleAgentPane: () => { state.agentPaneOpen = !state.agentPaneOpen; return state.agentPaneOpen; },
      setSessionId: (id) => {
        state.activeSessionId = id;
        state.activeModeOverride = undefined;
        state.activeAutonomyLevel = undefined;
        state.pendingLineScopeConfirm = null;
        streamedRawTurn = false;
        inlineTurnActive = false;
        pendingInlineUsage = null;
        activeTools.clear();
        inlineDeltaDedup.reset();
        mdStream.reset();
        renderWaitingRequests();
      },
      getTheme: () => getEffectiveTheme(),
      setTheme: (nextTheme) => { state.themeId = nextTheme; },
      onModeChanged: async (nextMode) => {
        const mappedAutonomy = permissionModeToAutonomyLevel(nextMode);
        const prevMode = state.activeModeOverride;
        const prevAutonomy = state.activeAutonomyLevel;
        if (prevMode !== undefined) {
          try {
            await activeClient.call('session.setOverrides', {
              sessionId: state.activeSessionId,
              permissionMode: nextMode,
              autonomyLevel: mappedAutonomy,
            });
            state.activeModeOverride = nextMode;
          } catch (err) {
            state.activeModeOverride = prevMode;
            state.activeAutonomyLevel = prevAutonomy;
            throw err;
          }
        }
        state.activeAutonomyLevel = mappedAutonomy;
      },
      onAutonomyChanged: async (nextLvl, nextMode) => {
        const prevMode = state.activeModeOverride;
        const prevAutonomy = state.activeAutonomyLevel;
        if (prevMode !== undefined) {
          try {
            await activeClient.call('session.setOverrides', {
              sessionId: state.activeSessionId,
              permissionMode: nextMode,
              autonomyLevel: nextLvl,
            });
            state.activeModeOverride = nextMode;
          } catch (err) {
            state.activeModeOverride = prevMode;
            state.activeAutonomyLevel = prevAutonomy;
            throw err;
          }
        }
        state.activeAutonomyLevel = nextLvl;
      },
      openPalette: openCommandPaletteModal,
      openWorkspaceModal: openInlineWorkspaceSummary,
      lines: lineTerminal,
      onPluginsReloaded: async () => {
        await activeClient.call<{ tools?: unknown[] }>('tools.list', {}).catch(() => null);
      },
      listHosts: () => hostController.refreshFromClusterRoutes(),
      switchHost: (target) => switchInteractiveHost(target, enterHost),
      clearScreen: () => {
        inlineViewport.clearInline();
        if (!inlineAccessible) out('\x1b[2J\x1b[H');
      },
      pushUndoPrompt: (p) => { undoStack.push(p); },
      popUndoPrompt: () => undoStack.pop(),
      refreshStatus: printStatus,
      untilClosed,
      exit: () => {
        rlClosed = true;
        queuedAccessibleLines.length = 0;
        if (pendingAccessibleLineResolver) {
          const resolve = pendingAccessibleLineResolver;
          pendingAccessibleLineResolver = null;
          resolve(null);
        }
        rl.close();
      },
    });

    state.activeConfirmDirectSshExec = async (summary: string): Promise<boolean> => {
      const choice = await runWithModalPaused(async () => {
        writeInline('\n');
        return invokePicker({
          title: `SSH Policy Ask: ${summary}`,
          items: [
            { id: 'deny', label: 'Deny — cancel remote SSH command', category: 'Safe' },
            { id: 'allow', label: 'Allow — run once on remote host', category: 'Confirm' },
          ],
          theme: getEffectiveTheme(),
          out: writeInline,
          accessible: inlineAccessible,
        });
      });
      return choice?.id === 'allow';
    };

    const openCommandPaletteModal = async (): Promise<void> => {
      const pickedAction = await runWithModalPaused<
        { kind: 'run'; cmd: SlashCommandDef }
        | { kind: 'prefill'; text: string }
        | { kind: 'execLine'; line: string }
        | null
      >(async () => {
        const modalItems: PickerItem[] = [
          { id: '__modal:model', label: 'Model Workspace', category: 'Modal', detail: 'Choose from configured provider models' },
          { id: '__modal:autonomy', label: 'Autonomy Level Dial', category: 'Modal', detail: AUTONOMY_LEVELS.join(' · ') },
          { id: '__modal:driver', label: 'Switch Harness / Driver', category: 'Modal', detail: 'Native, Claude Code, Codex, OpenCode, Muse, ACP' },
          { id: '__modal:mode', label: 'Switch Permission Mode', category: 'Modal', detail: PERMISSION_MODES.join(' · ') },
          { id: '__modal:effort', label: 'Set Reasoning Effort', category: 'Modal', detail: REASONING_EFFORTS.join(' · ') },
          { id: '__modal:context', label: 'Context Inspector', category: 'Modal', detail: 'Inspect token budget and active messages' },
          { id: '__modal:compaction', label: 'Compaction Preview & History', category: 'Modal', detail: 'Inspect compaction snapshots' },
          { id: '__modal:diff', label: 'Changes & Diff Review', category: 'Modal', detail: 'Inspect working tree diff' },
          { id: '__modal:bookmarks', label: 'Bookmarks & Saved Blocks', category: 'Modal', detail: 'List saved transcript bookmarks' },
          { id: '__modal:mcp', label: 'MCP Workspace', category: 'Modal', detail: 'Configured MCP servers & tools' },
          { id: '__modal:sessions', label: 'Switch Session / Branch', category: 'Modal', detail: 'Interactive session & branch picker' },
          { id: '__modal:theme', label: 'Choose Terminal Theme', category: 'Modal', detail: 'Bundled + custom themes' },
          { id: '__modal:modules', label: 'Toggle Opt-In Modules', category: 'Modal', detail: 'Enable or disable platform modules' },
          { id: '__modal:fleet', label: 'Toggle Fleet & Approvals Cockpit', category: 'Modal', detail: 'Active subagents & pending approvals' },
          { id: '__modal:setup', label: 'Onboarding Wizard (/setup)', category: 'Modal', detail: 'Configure providers, harness, autonomy, and theme' },
          { id: '__modal:shortcuts', label: 'Keyboard Shortcuts', category: 'Help', detail: 'View key shortcuts' },
          ...commands.filter((c) => c.name !== 'menu').map((c) => ({
            id: `cmd:${c.name}`,
            label: `/${c.name}`,
            category: c.category,
            detail: c.summary,
          })),
        ];
        writeInline('\n');
        const picked = await invokePicker({
          title: 'GoodVibes Command Palette & Modals',
          items: modalItems,
          placeholder: 'Type to search actions, modals, modules...',
          theme: getEffectiveTheme(),
          out: writeInline,
          accessible: inlineAccessible,
        });
        if (!picked) return null;
        if (picked.id === '__modal:context') { await openInlineWorkspaceSummary('context'); return null; }
        if (picked.id === '__modal:compaction') { await openInlineWorkspaceSummary('compaction'); return null; }
        if (picked.id === '__modal:bookmarks') { await openInlineWorkspaceSummary('bookmarks'); return null; }
        if (picked.id === '__modal:mcp') { await openInlineWorkspaceSummary('mcp'); return null; }
        if (picked.id === '__modal:setup') { await openInlineWorkspaceSummary('setup'); return null; }
        if (picked.id === '__modal:shortcuts') {
          writeInline('Shortcuts: Ctrl+K Palette · Ctrl+R History · Shift+Tab Autonomy · Ctrl+O/F2 Fleet · y/a/w/A/n Approvals\n');
          return null;
        }
        if (picked.id === '__modal:autonomy') {
          const lvlPicked = await invokePicker({
            title: 'Set Autonomy Level',
            items: AUTONOMY_LEVELS.map((lvl) => ({
              id: lvl,
              label: lvl === 'yolo' ? 'YOLO!' : lvl === 'off' ? 'off (plan-only)' : lvl,
              category: 'Autonomy',
              detail: `maps to ${autonomyLevelToPermissionMode(lvl)}`,
            })),
            theme: getEffectiveTheme(),
            out: writeInline,
            accessible: inlineAccessible,
          });
          if (lvlPicked) {
            const nextLvl = lvlPicked.id as AutonomyLevel;
            if (nextLvl === 'yolo') {
              const confirmYolo = await invokePicker({
                title: 'Confirm YOLO! Autonomy (skips confirmations; never-run still enforced)',
                items: [
                  { id: 'cancel', label: 'Cancel — keep current autonomy level', category: 'Safe' },
                  { id: 'confirm', label: 'Enable YOLO! autonomy', category: 'Confirm' },
                ],
                theme: getEffectiveTheme(),
                out: writeInline,
                accessible: inlineAccessible,
              });
              if (!confirmYolo || confirmYolo.id !== 'confirm') {
                writeInline('Cancelled YOLO! autonomy switch.\n');
                return null;
              }
            }
            const prevAutonomy = state.activeAutonomyLevel;
            const prevMode = state.activeModeOverride;
            try {
              const res = await activeClient.call<{ level?: AutonomyLevel; permissionMode?: PermissionMode } | null>('autonomy.set', { level: nextLvl });
              const appliedLvl = res?.level ?? nextLvl;
              const appliedMode = res?.permissionMode ?? autonomyLevelToPermissionMode(appliedLvl);
              if (state.activeModeOverride !== undefined) {
                await activeClient.call('session.setOverrides', {
                  sessionId: state.activeSessionId,
                  permissionMode: appliedMode,
                  autonomyLevel: appliedLvl,
                });
                state.activeModeOverride = appliedMode;
              }
              state.activeAutonomyLevel = appliedLvl;
              printStatus();
              const clampedNote = appliedLvl !== nextLvl ? ` (clamped by policy from "${nextLvl}")` : '';
              writeInline(`Autonomy set to "${appliedLvl}" (${appliedMode})${clampedNote}.\n`);
            } catch (err) {
              state.activeAutonomyLevel = prevAutonomy;
              state.activeModeOverride = prevMode;
              printStatus();
              writeInline(`Failed to set autonomy to "${nextLvl}": ${err instanceof Error ? err.message : String(err)}\n`);
            }
          }
          return null;
        }
        if (picked.id === '__modal:model') {
          await openInlineWorkspaceSummary('model');
          return null;
        }
        if (picked.id === '__modal:driver') {
          if (parsed.sshTarget) {
            writeInline('Driver switching is locked to "native" while --ssh is active (external harnesses run tools locally).\n');
            return null;
          }
          const dPicked = await invokePicker({
            title: 'Switch Session Harness / Driver',
            items: DRIVER_IDS.map((id) => ({
              id,
              label: id,
              category: 'Harness',
              detail: id === 'native' ? 'Default GoodVibes Native engine' : `External CLI harness (${id})`,
            })),
            theme: getEffectiveTheme(),
            out: writeInline,
            accessible: inlineAccessible,
          });
          if (dPicked) {
            await activeClient.call('session.update', { sessionId: state.activeSessionId, driverId: dPicked.id as DriverId });
            await activeClient.call('settings.set', { key: 'drivers.default', value: dPicked.id }).catch(() => {});
            printStatus();
            writeInline(`Session driver set to "${dPicked.id}".\n`);
          }
          return null;
        }
        if (picked.id === '__modal:mode') {
          const modePicked = await invokePicker({
            title: 'Switch Permission Mode',
            items: PERMISSION_MODES.map((m) => ({
              id: m,
              label: m,
              category: 'Mode',
              detail: m === 'yolo' ? 'Skips confirmations (never-run still enforced)' : m === 'jev-decides' ? 'System One decision model' : m,
            })),
            theme: getEffectiveTheme(),
            out: writeInline,
            accessible: inlineAccessible,
          });
          if (modePicked) {
            const nextMode = modePicked.id as PermissionMode;
            if (nextMode === 'yolo') {
              const confirmYolo = await invokePicker({
                title: 'Confirm YOLO Mode (skips confirmations; never-run still enforced)',
                items: [
                  { id: 'cancel', label: 'Cancel — keep current permission mode', category: 'Safe' },
                  { id: 'confirm', label: 'Enable YOLO mode', category: 'Confirm' },
                ],
                theme: getEffectiveTheme(),
                out: writeInline,
                accessible: inlineAccessible,
              });
              if (!confirmYolo || confirmYolo.id !== 'confirm') {
                writeInline('Cancelled YOLO mode switch.\n');
                return null;
              }
            }
            const prevAutonomy = state.activeAutonomyLevel;
            const prevMode = state.activeModeOverride;
            try {
              const modeRes = await activeClient.call<{ mode?: PermissionMode } | null>('permissions.setMode', { mode: nextMode });
              const appliedMode = modeRes?.mode ?? nextMode;
              const appliedAutonomy = permissionModeToAutonomyLevel(appliedMode);
              if (state.activeModeOverride !== undefined) {
                await activeClient.call('session.setOverrides', {
                  sessionId: state.activeSessionId,
                  permissionMode: appliedMode,
                  autonomyLevel: appliedAutonomy,
                });
                state.activeModeOverride = appliedMode;
              }
              state.activeAutonomyLevel = appliedAutonomy;
              printStatus();
              const clampedNote = appliedMode !== nextMode ? ` (clamped by policy from "${nextMode}")` : '';
              writeInline(`Permission mode set to "${appliedMode}"${clampedNote}.\n`);
            } catch (err) {
              state.activeAutonomyLevel = prevAutonomy;
              state.activeModeOverride = prevMode;
              printStatus();
              writeInline(`Failed to set permission mode to "${nextMode}": ${err instanceof Error ? err.message : String(err)}\n`);
            }
          }
          return null;
        }
        if (picked.id === '__modal:effort') {
          const effPicked = await invokePicker({
            title: 'Set Reasoning Effort',
            items: await effortItems(activeClient, activeSession()),
            theme: getEffectiveTheme(),
            out: writeInline,
            accessible: inlineAccessible,
          });
          if (effPicked) {
            await setSessionEffort(activeClient, activeSession(), effPicked.id);
            writeInline(`Reasoning effort set to "${effPicked.id}".\n`);
          }
          return null;
        }
        if (picked.id === '__modal:diff') {
          const diffCmd = slashMap.get('diff');
          return diffCmd ? { kind: 'run', cmd: diffCmd } : null;
        }
        if (picked.id === '__modal:fleet') {
          const fleetCmd = slashMap.get('fleet');
          return fleetCmd ? { kind: 'run', cmd: fleetCmd } : null;
        }
        if (picked.id === '__modal:sessions') {
          const sessions = activeClient.getState().sessions;
          const sPicked = await invokePicker({
            title: 'Switch Session / Branch',
            items: sessions.map((s) => ({ id: s.id, label: s.title, category: s.driverId, detail: `${s.id} (${s.status})` })),
            theme: getEffectiveTheme(),
            out: writeInline,
            accessible: inlineAccessible,
          });
          if (sPicked) {
            const detail = await activeClient.loadSessionDetail(sPicked.id);
            const targetSess = detail?.session
              ?? activeClient.getState().sessions.find((s) => s.id === sPicked.id)
              ?? sessions.find((s) => s.id === sPicked.id);
            if (parsed.sshTarget && (!targetSess || targetSess.driverId !== 'native')) {
              const driverLabel = targetSess ? `"${sanitizeDisplayText(targetSess.driverId)}"` : 'unknown';
              writeInline(`Refused switching to session "${sanitizeDisplayText(sPicked.id)}" (driver ${driverLabel}) while --ssh is active: only "native" sessions are permitted.\n`);
              return null;
            }
            buildCmdContext().setSessionId(sPicked.id);
            printStatus();
          }
          return null;
        }
        if (picked.id === '__modal:theme') {
          const tPicked = await invokePicker({
            title: 'Choose Terminal Theme',
            items: [
              { id: 'auto', label: 'Auto (System / OSC Palette)', category: 'Theme', detail: 'auto' },
              ...getAllTuiThemes(dataDir).map((t) => ({ id: t.id, label: t.name, category: 'Theme', detail: t.id })),
            ],
            theme: getEffectiveTheme(),
            out: writeInline,
            accessible: inlineAccessible,
          });
          if (tPicked) {
            state.themeId = tPicked.id;
            await activeClient.call('settings.set', { key: 'display.theme', value: tPicked.id }).catch(() => {});
            printStatus();
            writeInline(`Terminal theme set to "${tPicked.id}".\n`);
          }
          return null;
        }
        if (picked.id === '__modal:modules') {
          if (parsed.sshTarget) {
            writeInline('Refused toggling opt-in modules while --ssh remote-only isolation is active.\n');
            return null;
          }
          const modRes = await activeClient.call<{ modules: ListedModule[] }>('modules.list', {});
          const mPicked = await invokePicker({
            title: 'Toggle Opt-In Module',
            items: modRes.modules.filter((m) => !m.builtIn).map((m) => ({
              id: m.id,
              label: `${moduleMark(m)} ${moduleText(m)}`,
              category: 'Module',
              detail: m.id,
            })),
            theme: getEffectiveTheme(),
            out: writeInline,
            accessible: inlineAccessible,
          });
          if (mPicked) {
            const targetMod = modRes.modules.find((m) => m.id === mPicked.id);
            if (targetMod) {
              const isOn = isSwitchedOn(targetMod);
              await activeClient.call('modules.setEnabled', { moduleId: targetMod.id, enabled: !isOn });
              writeInline(`${isOn ? 'Disabled' : 'Enabled'} module "${targetMod.id}".\n`);
            }
          }
          return null;
        }
        if (picked.id.startsWith('cmd:')) {
          const cmdName = picked.id.slice(4);
          const cmd = slashMap.get(cmdName);
          if (!cmd) return null;
          if (PARAMETERIZED_SLASH_COMMANDS.has(cmd.name)) {
            if (inlineAccessible) {
              const prefix = `/${cmd.name} `;
              writeInline(`Arguments for ${prefix.trim()} (blank to cancel): `);
              const argLine = await readAccessibleLine();
              if (argLine === null || !argLine.trim()) {
                writeInline('Cancelled.\n');
                return null;
              }
              return { kind: 'execLine', line: `${prefix}${argLine.trim()}` };
            }
            return { kind: 'prefill', text: `/${cmd.name} ` };
          }
          return { kind: 'run', cmd };
        }
        return null;
      });
      if (pickedAction?.kind === 'run') {
        await pickedAction.cmd.run([], buildCmdContext());
        if (!inlineAccessible) safePrompt();
      } else if (pickedAction?.kind === 'execLine') {
        await runLine(pickedAction.line);
        if (!inlineAccessible) safePrompt();
      } else if (pickedAction?.kind === 'prefill' && !inlineAccessible) {
        putInLine(pickedAction.text);
      }
    };

    const openHistorySearchModal = async (): Promise<void> => {
      const pickedAction = await runWithModalPaused<{ kind: 'prefill' | 'execLine'; line: string } | null>(async () => {
        writeInline('\n');
        const prompts = [...liveHistory];
        const picked = await invokePicker({
          title: 'Reverse History Search (Ctrl+R)',
          ...promptsToPick(prompts),
          placeholder: 'Search previous prompts & commands...',
          theme: getEffectiveTheme(),
          out: writeInline,
          accessible: inlineAccessible,
        });
        if (!picked) return null;
        const cleanLine = stripAllAnsi(textOfPrompt(prompts[Number(picked.id)] ?? ''));
        if (inlineAccessible) {
          writeInline(`Selected history: ${withoutMiddle(cleanLine, 2_000, 'not shown')}\nRun this line? (y/N): `);
          const confirm = await readAccessibleLine();
          if (confirm && /^(y|yes)$/i.test(confirm.trim())) {
            return { kind: 'execLine', line: cleanLine };
          }
          writeInline('Cancelled.\n');
          return null;
        }
        return { kind: 'prefill', line: cleanLine };
      });
      if (pickedAction?.kind === 'execLine') {
        await runLine(pickedAction.line);
        if (!inlineAccessible) safePrompt();
      } else if (pickedAction?.kind === 'prefill' && !inlineAccessible) {
        // Load into prompt buffer for inspection/editing before pressing Enter
        putInLine(pickedAction.line);
      }
    };

    const resolvingApprovalIds = new Set<string>();
    const inlineKeyPasteGuard = createPasteBurstGuard();
    let inlineKeypressSeq = 0;
    let pendingInlineScopeConfirm: {
      readonly approvalId: string;
      readonly scope: 'session' | 'workspace' | 'always';
      readonly expiresAt: number;
    } | null = null;
    const onePress = new OnePress();
    /** Shift+Tab: the next level of autonomy. */
    const cycleAutonomy = (): void => {
      const curIdx = AUTONOMY_LEVELS.indexOf(getInlineAutonomyLevel());
      const nextLevel = AUTONOMY_LEVELS[(curIdx + 1) % AUTONOMY_LEVELS.length]!;
      if (nextLevel === 'yolo' && Date.now() > pendingYoloConfirmUntil) {
        pendingYoloConfirmUntil = Date.now() + 5_000;
        onePress.spend(PRESS_AGAIN_MS);
        writeInline('\n[Warning] Entering YOLO! autonomy skips confirmations. Press Shift+Tab again within 5s to confirm.\n');
        safePrompt();
        return;
      }
      pendingYoloConfirmUntil = 0;
      const prevAutonomy = state.activeAutonomyLevel;
      const prevMode = state.activeModeOverride;
      void activeClient.call<{ level?: AutonomyLevel; permissionMode?: PermissionMode } | null>('autonomy.set', { level: nextLevel })
        .then(async (res) => {
          const appliedLevel = res?.level ?? nextLevel;
          const appliedMode = res?.permissionMode ?? autonomyLevelToPermissionMode(appliedLevel);
          if (state.activeModeOverride !== undefined) {
            await activeClient.call('session.setOverrides', {
              sessionId: state.activeSessionId,
              permissionMode: appliedMode,
              autonomyLevel: appliedLevel,
            });
            state.activeModeOverride = appliedMode;
          }
          state.activeAutonomyLevel = appliedLevel;
          const clampedNote = appliedLevel !== nextLevel ? ` (clamped by policy from ${nextLevel})` : '';
          writeInline(`\n[Autonomy cycled to ${appliedLevel} (${appliedMode})${clampedNote}]\n`);
        })
        .catch((err) => {
          state.activeAutonomyLevel = prevAutonomy;
          state.activeModeOverride = prevMode;
          writeInlineErr(`\nAutonomy switch error: ${err instanceof Error ? err.message : String(err)}\n`);
        })
        .finally(() => {
          printStatus();
          safePrompt();
        });
    };
    // Live keypress shortcuts on interactive TTY (case-sensitive grace-windowed y/a/w/n approval, Shift+Tab w/ 2-step yolo confirm, Ctrl+K/Ctrl+P palette, Ctrl+R history, Ctrl+O/F2 fleet)
    const onKeypress = (ch: string, key?: { name?: string; shift?: boolean; ctrl?: boolean; meta?: boolean }): void => {
      if (rlClosed || modalActive || lineAsked || pastes?.isComing || !key) return;
      inlineKeypressSeq += 1;
      const myKeypressSeq = inlineKeypressSeq;
      const now = Date.now();
      const pasteRes = ch ? trackPasteFloodGuard(inlineKeyPasteGuard, now) : { dispatch: !inlineKeyPasteGuard.suspended, showHintNow: false };
      // Case-sensitive, grace-windowed, paste-burst-protected single-key approval resolution when
      // composer line is empty and no plugin prompt is awaiting input. Persistent scopes (`a`/`w`/`A`) require 2-step confirm.
      const pendingApproval = activeClient.getState().approvals.find(
        (a) => a.sessionId === state.activeSessionId && !resolvingApprovalIds.has(a.id),
      );
      if (pendingApproval && !approvalShownAtById.has(pendingApproval.id)) {
        approvalShownAtById.set(pendingApproval.id, now);
      }
      const exactCh = ch || '';
      if (asked && rl.line === '') asked.wasWriting = false;
      /** Several of them can have come at once from a key that is held down. */
      const isOnlyThisLetter = (): boolean => rl.line === exactCh.repeat(rl.line.length);
      const isLetterAlone = /^[yawAn]$/.test(exactCh) && !key.ctrl && !key.meta && (!key.shift || exactCh === 'A')
        && (rl.line.length < 2 || onePress.isSpent(exactCh)) && isOnlyThisLetter();
      /** Whether the letter answers the approval that waits. */
      const answer = (isLater = false): boolean => {
        const shownAt = pendingApproval ? (approvalShownAtById.get(pendingApproval.id) ?? 0) : 0;
        if (
          !pendingApproval
          || (rl.line !== '' && rl.line !== exactCh)
          || shownAt === 0
          || Date.now() - shownAt < JUST_SHOWN_MS
          || !pasteRes.dispatch
          || pendingPluginPrompts.length > 0
          || pendingApproval.questions?.length
          // A capital A is an answer only where the card offers always; otherwise it is text.
          || (exactCh === 'A' && !approvalChoices(pendingApproval).includes('always'))
        ) return false;
        // Defer resolution to a microtask so synchronous multi-character paste chunks starting with
        // `y`/`a`/`w`/`A`/`n` advance `inlineKeypressSeq` / `rl.line` / `inlineKeyPasteGuard` and cancel it.
        const candidateApproval = pendingApproval;
        queueMicrotask(() => {
          if (
            rlClosed
            || modalActive
            || (!isLater && inlineKeypressSeq !== myKeypressSeq)
            || inlineKeyPasteGuard.suspended
            || (rl.line !== '' && rl.line !== exactCh)
            || resolvingApprovalIds.has(candidateApproval.id)
            || activeClient.getState().approvals.every((a) => a.id !== candidateApproval.id || a.sessionId !== state.activeSessionId)
          ) {
            return;
          }
          const wanted = exactCh === 'y' ? 'once' : exactCh === 'a' ? 'session' : exactCh === 'w' ? 'workspace' : exactCh === 'A' ? 'always' : undefined;
          if (wanted && !approvalChoices(candidateApproval).includes(wanted)) {
            rl.write(null, { ctrl: true, name: 'u' });
            writeInline(`\n${unofferedApprovalText(candidateApproval, wanted)}\n`);
            safePrompt();
            return;
          }
          if (wanted && wanted !== 'once') {
            const targetScope = wanted;
            const lasting = targetScope === 'always' ? 'lasting' : `persistent ${targetScope}`;
            const confirmNow = Date.now();
            const curConfirm = pendingInlineScopeConfirm;
            const sameArmed =
              curConfirm !== null
              && curConfirm.approvalId === candidateApproval.id
              && curConfirm.scope === targetScope
              && confirmNow <= curConfirm.expiresAt;
            if (!sameArmed) {
              pendingInlineScopeConfirm = {
                approvalId: candidateApproval.id,
                scope: targetScope,
                expiresAt: confirmNow + 5_000,
              };
              onePress.spend(PRESS_AGAIN_MS);
              rl.write(null, { ctrl: true, name: 'u' });
              writeInline(`\nPress "${exactCh}" again within 5s to confirm ${lasting} approval for "${sanitizeDisplayText(candidateApproval.toolName)}" (n to deny).\n`);
              safePrompt();
              return;
            }
          }
          const spendAgain = onePress.spend();
          pendingInlineScopeConfirm = null;
          resolvingApprovalIds.add(candidateApproval.id);
          rl.write(null, { ctrl: true, name: 'u' });
          void activeClient.call<{ scope?: ApprovalScope }>('approval.resolve', {
            approvalId: candidateApproval.id,
            approved: exactCh !== 'n',
            scope: wanted ?? 'once',
          }).then((res) => {
            writeInline(`\nResolved approval ${candidateApproval.id} (${exactCh === 'n' ? 'denied' : approvedText(res?.scope).toLowerCase()}).\n`);
            safePrompt();
          }).catch((err) => {
            writeInlineErr(`\nApproval error: ${err instanceof Error ? err.message : String(err)}\n`);
            safePrompt();
          }).finally(() => {
            spendAgain();
            resolvingApprovalIds.delete(candidateApproval.id);
            approvalShownAtById.delete(candidateApproval.id);
          });
        });
        return true;
      };
      const pressed = key.shift && key.name === 'tab' ? 'shift+tab' : exactCh || key.name || '';
      if (isLetterAlone) {
        const later = (): void => {
          if (answer(true)) return;
          // It was the first letter of a text.
          rl.write(null, { ctrl: true, name: 'a' });
          rl.write(exactCh);
          rl.write(null, { ctrl: true, name: 'e' });
        };
        if (!onePress.admits(pressed, later)) {
          queueMicrotask(() => {
            if (rl.line !== '' && isOnlyThisLetter()) rl.write(null, { ctrl: true, name: 'u' });
          });
          return;
        }
        if (answer()) return;
      } else if (pressed !== 'shift+tab') {
        onePress.begin(pressed);
      }
      if (pendingInlineScopeConfirm) {
        pendingInlineScopeConfirm = null;
      }
      if (key.ctrl && (key.name === 'k' || key.name === 'p')) {
        void openCommandPaletteModal().catch((err) => {
          writeInlineErr(`\nPalette error: ${err instanceof Error ? err.message : String(err)}\n`);
          safePrompt();
        });
        return;
      }
      if (key.ctrl && key.name === 'r') {
        void openHistorySearchModal().catch((err) => {
          writeInlineErr(`\nHistory search error: ${err instanceof Error ? err.message : String(err)}\n`);
          safePrompt();
        });
        return;
      }
      if (key.name === 'tab' && key.shift) {
        if (onePress.admits('shift+tab', cycleAutonomy)) cycleAutonomy();
      } else if ((key.ctrl && key.name === 'o') || key.name === 'f2') {
        state.agentPaneOpen = !state.agentPaneOpen;
        void activeClient.call<{ nodes: FleetNodeRecord[] }>('fleet.list', {})
          .then((f) => {
            writeInline(`\n${renderAgentCockpitPane(state.agentPaneOpen, f.nodes, { approvals: activeClient.getState().approvals, theme: getEffectiveTheme() })}`);
            safePrompt();
          })
          .catch(() => {});
      }
    };
    if (process.stdin.isTTY && !inlineAccessible) {
      emitKeypressEvents(process.stdin, rl);
      process.stdin.on('keypress', onKeypress);
    }

    // Redact sensitive slash command args immediately in readline history and persist
    rl.on('history', (history) => {
      if (history[0] && (lineAsked || secretAsked())) {
        history.shift();
        return;
      }
      if (history[0]) {
        typedHistory.add(pastes?.unfold(history[0]) ?? history[0]);
        history[0] = redactCommandLineForHistory(history[0], slashMap);
      }
    });

    const onSigint = (): void => {
      if (linesTogether?.drop()) {
        writeInline('\n[Thrown away]\n');
        safePrompt();
        return;
      }
      if (modalActive) {
        if (inlineAccessible && pendingAccessibleLineResolver) {
          const resolve = pendingAccessibleLineResolver;
          pendingAccessibleLineResolver = null;
          writeInline('\n[Cancelled]\n');
          resolve(null);
        }
        return;
      }
      if (runningCommand) {
        runningCommand.abort();
        return;
      }
      if (shellCommand) {
        shellCommand.stop();
        return;
      }
      const st = activeClient.getState();
      const cur = st.sessions.find((s) => s.id === state.activeSessionId);
      if (cur?.status === 'running' || cur?.status === 'waiting_approval' || Boolean(cur?.activeTurnId)) {
        void activeClient.call('turn.cancel', { sessionId: state.activeSessionId }).catch(() => {});
        writeInline(cur?.driverId === 'native'
          ? '\n[Interrupted active turn]\n'
          : '\n[Stopping. Press Ctrl+C again to end the program at once.]\n');
        safePrompt();
      } else if (!stopWaiting(activeClient)) {
        rl.close();
      }
    };
    const onSigterm = (): void => { isEnded(); leave(); rl.close(); };
    const onSighup = onSigterm;

    rl.on('SIGINT', onSigint);
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
    process.on('SIGHUP', onSighup);

    /** The line was not meant for the question that has come up. It goes back to where it was typed. */
    const askAgain = (line: string): void => {
      if (asked) asked.wasWriting = false;
      onePress.spend(PRESS_AGAIN_MS);
      const isLost = inlineAccessible && line.trim() !== '';
      writeInline(`A question has just come up${isLost ? ', so this was not sent' : '. Press Enter again to answer it'}.\n`);
      safePrompt();
      if (!inlineAccessible && line) putInLine(line);
    };
    /** `askedThen` is the question that was open when the line was entered. A line that was entered before any was is a message. */
    const processTuiLine = async (line: string, askedThen = questionNow()): Promise<void> => {
      const question = questionNow();
      if (askedThen && question && question !== askedThen) {
        askAgain(line);
        return;
      }
      const isMessage = !askedThen;
      if (!isMessage && pendingPluginPrompts.length > 0) {
        const activePrompt = pendingPluginPrompts[0]!;
        const parsedAnswer = parsePluginPromptAnswer(activePrompt, line);
        if (parsedAnswer.invalidReason) {
          writeInline(`${parsedAnswer.invalidReason}\n`);
          safePrompt();
          return;
        }
        pendingPluginPrompts.shift();
        try {
          await activeClient.call('plugins.respondPrompt', {
            promptId: activePrompt.promptId,
            ...(parsedAnswer.cancelled ? { cancelled: true } : { value: parsedAnswer.value, cancelled: false }),
          });
          writeInline(parsedAnswer.cancelled ? '[Cancelled plugin prompt]\n' : '[Responded to plugin prompt]\n');
        } catch (err) {
          writeInlineErr(`Plugin prompt response failed: ${stripAllAnsi(err instanceof Error ? err.message : String(err))}\n`);
        }
        if (pendingPluginPrompts.length > 0) {
          writeInline(`\n${formatPluginPromptLines(pendingPluginPrompts[0]!)}\n`);
        }
        safePrompt();
        return;
      }
      const card = isMessage ? undefined : openQuestionCard();
      if (card) {
        const step = await answerQuestion(card, line);
        if (!step) {
          safePrompt();
          return;
        }
        if (step.kind === 'invalid') {
          writeInline(`${step.reason}\n`);
        } else if (step.kind === 'next') {
          const index = questionProgress.get(card.id)?.length ?? 0;
          const question = card.questions![index]!;
          writeInline(`\n${formatQuestionLines(question, index, card.questions!.length).join('\n')}\n${questionHint(question)}\n`);
        } else {
          try {
            await activeClient.call('approval.resolve', {
              approvalId: card.id,
              approved: step.approved,
              ...(step.answers ? { answers: step.answers } : {}),
            });
            approvalShownAtById.delete(card.id);
            writeInline(step.approved ? '[Answer sent]\n' : '[Question declined]\n');
          } catch (err) {
            writeInlineErr(`Answer failed: ${stripAllAnsi(err instanceof Error ? err.message : String(err))}\n`);
          }
        }
        safePrompt();
        return;
      }
      const prompt = line.trim() === '' ? wantedSecret() : undefined;
      if (prompt) {
        await typeSecret(prompt);
        safePrompt();
        return;
      }
      try {
        await runLine(line);
      } catch (err) {
        writeInlineErr(`${failureText(err)}\n`);
      }
      safePrompt();
    };

    let lineChain: Promise<void> = Promise.resolve();
    const finishLoop = (): void => {
      if (loopResolved) return;
      loopResolved = true;
      unsubInlineEvents();
      stopNotingWaiting();
      stopFollowingCommits();
      stopNotingFailedModules();
      while (pendingPluginPrompts.length > 0) {
        const unanswered = pendingPluginPrompts.shift()!;
        void activeClient.call('plugins.respondPrompt', { promptId: unanswered.promptId, cancelled: true }).catch(() => {});
      }
      process.stdin.off('keypress', onKeypress);
      rl.off('SIGINT', onSigint);
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
      process.off('SIGHUP', onSighup);
      typedHistory.save();
      void stopSending(activeClient).finally(resolveLoop);
    };
    const drainAccessibleLines = (): void => {
      if (!inlineAccessible) return;
      if (processingAccessibleLine || pendingAccessibleLineResolver) return;
      const next = queuedAccessibleLines.shift();
      if (next === undefined) {
        if (rlClosed) void lineChain.finally(finishLoop);
        return;
      }
      processingAccessibleLine = true;
      lineChain = lineChain
        .then(() => processTuiLine(next.line, next.askedThen))
        .catch((err) => {
          writeInlineErr(`Error: ${stripAllAnsi(err instanceof Error ? err.message : String(err))}\n`);
        })
        .finally(() => {
          processingAccessibleLine = false;
          if (queuedAccessibleLines.length > 0 && !pendingAccessibleLineResolver) {
            drainAccessibleLines();
          } else if (rlClosed && queuedAccessibleLines.length === 0) {
            finishLoop();
          }
        });
    };
    /** An answer the agent waits for. */
    const isAnswer = (line: string): boolean => {
      const text = line.trim();
      return pendingPluginPrompts.length > 0
        || openQuestionCard() !== undefined
        || (text === '' && wantedSecret() !== undefined)
        || (/^[yawAn]$/.test(text) && activeClient.getState().approvals.some((a) => a.sessionId === state.activeSessionId));
    };
    /** Only what the agent waits for doesn't wait for a command that runs. */
    const isTakenBesideCommand = (line: string): boolean => {
      if (!shellCommand || !isTyped) return false;
      if (isAnswer(line)) {
        void processTuiLine(line).catch((err: unknown) => {
          writeInlineErr(`Error: ${stripAllAnsi(err instanceof Error ? err.message : String(err))}\n`);
        });
        return true;
      }
      if (line.trim()) writeInline('[This waits until the command has ended.]\n');
      return false;
    };
    rl.on('line', (typed) => {
      if (hasTerminalEnded) return;
      isAtLineStart = true;
      isShellPromptShown = false;
      const line = linesTogether ? linesTogether.take(typed) : pastes?.unfold(typed) ?? typed;
      if (line === undefined) return;
      if (inlineAccessible) {
        if (pendingAccessibleLineResolver) {
          const resolve = pendingAccessibleLineResolver;
          pendingAccessibleLineResolver = null;
          resolve(line);
          return;
        }
      } else if (lineAsked) {
        lineAsked.take(line);
        return;
      }
      // What comes from a file is written for the questions to come.
      const askedThen = isTyped ? questionNow() : undefined;
      if (isTyped && asked && (asked.wasWriting || (line.trim() === '' && Date.now() - asked.at < JUST_SHOWN_MS))) {
        askAgain(line);
        return;
      }
      if (isTakenBesideCommand(line)) return;
      if (inlineAccessible) {
        // Readline tells nothing of its history where the terminal edits the lines itself.
        if (isLineShown && !secretAsked()) typedHistory.add(line);
        queuedAccessibleLines.push({ line, askedThen });
        drainAccessibleLines();
        return;
      }
      lineChain = lineChain
        .then(() => processTuiLine(line, askedThen))
        .catch((err) => {
          writeInlineErr(`Error: ${stripAllAnsi(err instanceof Error ? err.message : String(err))}\n`);
          safePrompt();
        });
    });
    rl.on('close', () => {
      rlClosed = true;
      linesTogether?.drop();
      lineAsked?.take(undefined);
      // The hidden field of `--accessible` reads by itself.
      if (typedSecret) runningCommand?.abort();
      if (isTyped) leave();
      if (pendingAccessibleLineResolver) {
        const resolve = pendingAccessibleLineResolver;
        pendingAccessibleLineResolver = null;
        resolve(null);
      }
      if (inlineAccessible) {
        if (!processingAccessibleLine && queuedAccessibleLines.length === 0) {
          void lineChain.finally(finishLoop);
        }
      } else {
        void lineChain.finally(finishLoop);
      }
    });
    safePrompt();
    if (input.onOpen) {
      let isUsed = Boolean(parsed.prompt?.trim());
      (options.stdin ?? process.stdin).once('data', () => { isUsed = true; });
      input.onOpen({
        // The terminal itself has the line of `--accessible` until it is sent, so nobody knows here whether there is one.
        isUsed: () => isUsed || inlineAccessible || rlClosed,
        say: (text) => {
          if (rlClosed) return;
          writeInline(`${text}\n`);
          safePrompt();
        },
        // That has been sent before this mode asks for a line.
        sendPrompt: () => {},
        enter: ({ host }, { id, modeOverride, autonomyLevel }) => {
          void enterHost(id);
          state.activeModeOverride = modeOverride;
          state.activeAutonomyLevel = autonomyLevel;
          void activeClient.loadSessionDetail(id).catch(() => {});
          writeInline(`Now on ${sanitizeDisplayText(host.label)} (${formatRouteTierBadge(host.routeTier)})\n`);
          printStatus();
          safePrompt();
        },
        howToChoose: 'Choose it with /hosts.',
      });
    }
  });
  return 0;
}
