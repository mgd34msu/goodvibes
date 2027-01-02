import { join } from 'node:path';
import { createInterface, emitKeypressEvents } from 'node:readline';
import {
  approvalChoices,
  approvalInOneLine,
  approvalsIn,
  cardsOfOtherChats,
  chatOfCard,
  approvedText,
  heldLevelText,
  isUnknownMethod,
  limitedLine,
  listedChats,
  modeOfChat,
  nameOfProgram,
  ofThisChat,
  programInList,
  replyToStop,
  scopeText,
  SECRET_WANTED,
  secretEndText,
  secretPromptIn,
  stateWords,
  unofferedApprovalText,
  whyNotDone,
  type GoodVibesClient,
  type LevelPicked,
} from '@goodvibes/client-runtime';
import { agentsNow, runningAgents } from '@goodvibes/client-runtime/agent-list';
import { formatRouteTierBadge } from '@goodvibes/client-runtime/hosts';
import {
  type ApprovalQuestion,
  type ApprovalRecord,
  type ApprovalScope,
  AUTONOMY_LEVELS,
  autonomyLevelToPermissionMode,
  costText,
  DRIVER_IDS,
  fileSizeText,
  firstChars,
  getAutonomyLevelSpec,
  isAtWork,
  MISSING_OWN_TURN_NOTE,
  NOTHING_SHOWN,
  PERMISSION_MODE_MEANINGS,
  PERMISSION_MODES,
  permissionModeToAutonomyLevel,
  pluginMessageIn,
  REASONING_CHOICES,
  shownMessage,
  withoutMiddle,
  type AttachmentRecord,
  type AutonomyLevel,
  type DriverId,
  type OneUseSecretPromptRecord,
  type PermissionMode,
  type PluginQuestion,
  type PluginScreen,
  type ProgramModels,
  type ProgramRef,
  type SessionRecord,
  type ShellSnapshot,
} from '@goodvibes/contracts';
import { copiedHomeText } from '@goodvibes/contracts/cloned-install';
import { isSwitchedOn } from '@goodvibes/contracts/module-start-failures';
import { ANSWER_BEGINS_ANEW, GivenText, type GivenPiece } from '@goodvibes/contracts/partial-answer-text';
import { followBegunCommits } from '../pending-commits.ts';
import {
  CLI_VERSION,
  createInlineLineCompleter,
  type ParsedCliArgs,
} from '../cli-args.ts';
import type { CliMultiHostController, RemovalByHost } from '../cli-hosts.ts';
import { chatSoFar, isSameSoFar } from './chat-so-far.ts';
import type { Closing } from '../shutdown-sequence.ts';
import {
  PARAMETERIZED_SLASH_COMMANDS,
  redactCommandLineForHistory,
  type SlashCommandContext,
  type SlashCommandDef,
  type WorkspaceModalKind,
  type WorkspaceModalOptions,
} from '../commands.ts';
import { COPIED_HOME_ABOUT, COPIED_HOME_ENTRY, copiedHomeChoices, decideOnCopy, noteCopiedHome } from '../cloned-install.ts';
import { hasMenuRow, keepChoice, whyNoScreen } from '../restricted-connection.ts';
import { mcpServerListText, type ListedMcpServer } from '../mcp-server-lines.ts';
import { moduleMark, moduleText, noteFailedModules, type ListedModule } from '../module-list.ts';
import {
  formatPluginNotifyLine,
  formatPluginPromptLines,
  formatQuestionLines,
  HIDDEN_QUESTION_HINT,
  isBesidePluginPrompt,
  isOwnText,
  newPluginLines,
  parsePluginPromptAnswer,
  pluginPromptAgain,
  pluginQuestionOver,
  QUESTION_HINT,
  takeQuestionLine,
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
import { findFilesHere, withMentionedFiles, writeFilesOf, type FilePage } from '../file-mentions.ts';
import { sendMessage, stopSending, unansweredMessage, wasSentHere, type MessageHooks } from '../send-message.ts';
import { placeOfSession, type StartedIn } from '../session-folder.ts';
import { StreamingDeltaDeduplicator } from '../stream-dedup.ts';
import type { TakenBackMessages } from '../undone-messages.ts';
import { otherMessagesText } from '../tree-and-checkpoints.ts';
import { InlineViewportRenderer, sanitizeTerminalPlainText } from '../tui/accessible.ts';
import { lineAnswersCard, SCOPE_OF_KEY } from '../tui/approval-answer.ts';
import { plainLines, sanitizeDisplayText, stripAllAnsi, stripDangerousAnsi } from '../tui/ansi-sanitize.ts';
import { createPasteBurstGuard, trackPasteFloodGuard } from '../tui/composer.ts';
import { describeChangesError, listChangedFiles } from '../tui/git-changes.ts';
import { emitToolResultImages, type InlineImagePayload } from '../tui/inline-images.ts';
import { JUST_SHOWN_MS, OnePress, PRESS_AGAIN_MS } from '../tui/keypress-guard.ts';
import { CHANGES_OVER_SSH, MCP_OVER_SSH, MODULE_SWITCH_OVER_SSH, PROGRAM_OVER_SSH, YOLO_QUESTION } from '../tui/settings-toggles.ts';
import { runInteractivePicker, type PickerItem } from '../tui/palette.ts';
import { pinnedFirst, readPinnedModels } from '../tui/pinned-models.ts';
import {
  renderAgentCockpitPane,
  renderApprovalCard,
  renderApprovalDetails,
  renderMarkdownAnsi,
  renderQueuedTray,
  renderStatusBar,
  statusInWords,
  type TuiStatusBarInfo,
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
import type { CommandView, RunningCommand } from '../shell-command-runner.ts';
import { failureText, noteWaiting, stopWaiting } from '../command-failure-text.ts';
import { GOES_TO_CHAT, isYes, isYesNo } from '../yes-no.ts';
import type { CliRunOptions } from './cmd-mcp.ts';
import { commandInLines, endsLine } from './plain-shell-output.ts';
import { longLinesOf } from './plain-line-input.ts';
import { isLineEditor, LinesTogether, PastesInLine, type TypedLines } from './readline-paste.ts';

/** After this the picker opens without the list of a program that is still starting. */
const MODELS_WAIT_MS = 15_000;
const AGENTS_NOT_READ = 'The agents could not be read';

/** What didn't work, and why. */
const failedLine = (what: string, err: unknown): string => `${sanitizeDisplayText(whyNotDone(what, err))}\n`;

export interface PendingLineScopeConfirm {
  readonly approvalId: string;
  readonly scope: 'session' | 'workspace' | 'always';
  readonly armedAt: number;
  readonly expiresAt: number;
}

/** The answer of `autonomy.set`. */
type LevelSet = LevelPicked & { readonly level?: AutonomyLevel; readonly permissionMode?: PermissionMode };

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
  readonly sendAnswer?: (<T>(approvalId: string, answer: Promise<T>) => Promise<T>) | undefined;
  readonly getVisibleApprovalId?: (() => string | undefined) | undefined;
  /** The card that a letter answers. */
  readonly getCard: () => ApprovalRecord | undefined;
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
  readonly liveToolCount: number | undefined;
  readonly isDumbTerm: boolean;
  readonly state: InteractiveMutableState;
  readonly hostController: CliMultiHostController;
  readonly onRemovedByHost: (listener: (removal: RemovalByHost) => void) => void;
  readonly switchInteractiveHost: (
    target: string,
    onHostSwitched: (nextSid: string) => Promise<void> | void,
  ) => Promise<Awaited<ReturnType<CliMultiHostController['switchHost']>> & { readonly switchedSessionId?: string | undefined }>;
  readonly getEffectiveTheme: (tid?: string, probedMode?: 'light' | 'dark') => TuiThemePalette;
  readonly executeSharedInteractiveLine: (line: string, hooks: ExecuteSharedInteractiveLineHooks) => Promise<void>;
  readonly takenBack: TakenBackMessages;
  readonly commands: readonly SlashCommandDef[];
  readonly slashMap: ReadonlyMap<string, SlashCommandDef>;
  readonly persistedHistory: readonly EarlierPrompt[];
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
  /** Said once under the status line. */
  readonly startNote?: string | undefined;
  /** What was typed before the chat was open. */
  readonly typedAhead?: string | undefined;
  readonly typedLines?: TypedLines | undefined;
  /** Told what the window can do as long as nobody uses it. */
  readonly onOpen?: ((window: OpenedWindow) => void) | undefined;
  /** Begins when the chat is closed. */
  readonly closing: Closing;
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
    takenBack,
    commands,
    slashMap,
    persistedHistory,
    closing,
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
  /** What stands in front of the line that is typed. A screen reader reads it out, so there it says who writes. */
  const linePrompt = inlineAccessible ? 'You: ' : 'gv> ';
  /** For a screen reader: nothing has been written since the prompt. */
  let isPromptLast = false;
  /** For a screen reader: the answer that is being written has begun with who gives it. */
  let isAnswerNamed = false;
  const inlineViewport = new InlineViewportRenderer({
    write: out,
    accessible: inlineAccessible,
    ...(isDumbTerm ? { syncedOutput: false } : {}),
  });
  const onInlineImage =
    !inlineAccessible && !parsed.noColor
      ? (payload: InlineImagePayload): void => {
          printAbove(() => {
            inlineViewport.clearInline();
            emitToolResultImages([payload], out, { accessible: false });
          });
        }
      : undefined;
  const mdStream = new StreamingMarkdownRenderer(() => getEffectiveTheme(state.themeId), undefined, {
    accessible: inlineAccessible,
    inlineImages: false,
    ...(onInlineImage ? { onInlineImage } : {}),
  });
  /** Takes the line that is being written off the screen, and gives back what draws it again. */
  let takeLineOff: (() => (() => void) | undefined) | undefined;
  /** What came while a menu is open, which has the screen until it is closed. */
  let behindMenu: Array<() => void> | undefined;
  /** The line that is being written stands below everything that is printed. */
  const printAbove = (print: () => void): void => {
    if (behindMenu) {
      behindMenu.push(print);
      return;
    }
    const drawLine = takeLineOff?.();
    print();
    drawLine?.();
  };
  /** What is written after the prompt of a screen reader begins on a line of its own. */
  const leavePrompt = (next: string): void => {
    if (isPromptLast && !isAtLineStart && !next.startsWith('\n')) out('\n');
    isPromptLast = false;
  };
  const writeInline = (chunk: string): void => {
    const clean = inlineAccessible ? sanitizeTerminalPlainText(chunk) : stripInlineColor ? stripAllAnsi(chunk) : stripDangerousAnsi(chunk);
    if (!clean) return;
    printAbove(() => {
      leavePrompt(clean);
      // Preserve inline prompts without a trailing newline (e.g. accessible picker prompt)
      if (!chunk.endsWith('\n')) {
        out(clean);
        return;
      }
      const lines = clean.replace(/\r\n?/g, '\n').split('\n').filter((l, i, arr) => !(i === arr.length - 1 && l === ''));
      inlineViewport.commitLines(lines);
    });
  };
  const writeInlineErr = (chunk: string): void => {
    if (!chunk) return;
    printAbove(() => {
      leavePrompt(chunk);
      errOut(inlineAccessible ? sanitizeTerminalPlainText(chunk) : stripInlineColor ? stripAllAnsi(chunk) : stripDangerousAnsi(chunk));
    });
  };
  /** Writes a part of the answer. */
  const writeReply = (text: string | undefined): void => {
    if (!text) return;
    if (inlineAccessible && !isAnswerNamed) writeInline('GoodVibes: ');
    isAnswerNamed = true;
    writeInline(text);
  };
  /** Writes what a command puts out, which is clean but for colors. After `\r` the terminal itself writes over the line. */
  const writeOutput = (text: string, isError: boolean): void => {
    const print = (): void => {
      // Its view draws the line again, once no more comes.
      takeLineOff?.();
      const shown = inlineAccessible || stripInlineColor ? text.split('\r').map(stripAllAnsi).join('\r') : text;
      leavePrompt(shown);
      (isError ? errOut : out)(shown);
    };
    if (behindMenu) behindMenu.push(print);
    else print();
  };

  const chatInUse = () => activeClient.getState().sessions.find(({ id }) => id === state.activeSessionId);
  const getInlineAutonomyLevel = (): AutonomyLevel => {
    const own = chatInUse()?.autonomyLevel;
    if (own) return own;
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
  /** What the service has set for the chat shows here at once. */
  const takeLevel = (level: AutonomyLevel, mode: PermissionMode): void => {
    if (state.activeModeOverride !== undefined) state.activeModeOverride = mode;
    state.activeAutonomyLevel = level;
  };

  let statusSaid: string | undefined;
  const printStatus = (): void => {
    if (parsed.quiet) return;
    const st = activeClient.getState();
    const s = st.sessions.find((x) => x.id === state.activeSessionId) ?? session;
    const status: TuiStatusBarInfo = {
      driverId: s.driverId,
      model: s.model,
      permissionMode: modeOfChat({ permissionMode: state.activeModeOverride ?? st.permissionMode }, chatInUse()),
      autonomyLevel: getInlineAutonomyLevel(),
      themeId: state.themeId,
      gitBranch: s.branchName,
      // The line comes when a reply has ended, which this chat's own row may only say a moment later.
      activeFleetCount: runningAgents(st.fleet).filter(({ sessionId }) => sessionId !== state.activeSessionId).length,
      pendingApprovals: approvalsIn(st.approvals, state.activeSessionId).length,
      queuedCount: (st.queuedBySession[state.activeSessionId] ?? []).length,
    };
    if (!inlineAccessible) {
      writeInline(renderStatusBar(status, getEffectiveTheme()));
      return;
    }
    // A screen reader reads all of it out, so it comes again only when something is different.
    const words = statusInWords(status);
    if (words !== statusSaid) writeInline(`${words}\n`);
    statusSaid = words;
  };

  if (!parsed.quiet && !inlineAccessible) {
    const cols = Math.max(40, process.stdout.columns ?? 92);
    const splashLines = renderSplashAnsi(cols, {
      workingDir: folderOf(session.id),
      model: session.model ?? 'default',
      provider: nameOfProgram(session.driverId),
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
    try {
      const nodes = await agentsNow(activeClient);
      writeInline(renderAgentCockpitPane(true, nodes.filter(isAtWork), { approvals: snapshot.approvals, theme: getEffectiveTheme() }));
    } catch (err) {
      state.agentPaneOpen = false;
      writeInlineErr(failedLine(AGENTS_NOT_READ, err));
    }
  }

  const INLINE_DATA_IMAGE_RE = /data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]{16,})/g;
  const inlineDeltaDedup = new StreamingDeltaDeduplicator();
  const activeTools = new Map<string, { label: string; startedAt: number }>();
  let streamedRawTurn = false;
  /** What stands here of the message that is being written. */
  let given = new GivenText();
  const writeAnswer = ({ text, isAnew }: GivenPiece): void => {
    if (isAnew) {
      writeInline(`${mdStream.flush()}\n${ansiWrap(getEffectiveTheme().muted, ANSWER_BEGINS_ANEW)}\n\n`);
      mdStream.reset();
    }
    writeReply(text && mdStream.push(text));
  };
  let inlineTurnActive = false;
  let pendingInlineUsage: string | null = null;
  const flushPendingInlineUsage = (): void => {
    if (!pendingInlineUsage) return;
    const usageLine = pendingInlineUsage;
    pendingInlineUsage = null;
    writeInline(usageLine);
  };
  /** What plugins showed when it was last written here. */
  let toldScreen: PluginScreen = NOTHING_SHOWN;
  /** The question of a plugin that stands here to be answered. */
  let toldQuestion: PluginQuestion | undefined;
  let isPluginAnswerOnTheWay = false;
  /** The question of a plugin that is answered now. The next one stands here once it is known what became of the answer. */
  const pluginQuestion = (): PluginQuestion | undefined =>
    isPluginAnswerOnTheWay ? undefined : activeClient.getState().pluginScreen?.questions[0];
  let onPluginQuestionOver: ((promptId: string) => void) | null = null;
  /** Writes what plugins show and ask now, and that a question is over. */
  const tellPluginScreen = (isPromptNext = false): void => {
    const now = activeClient.getState().pluginScreen ?? NOTHING_SHOWN;
    const lines = newPluginLines(toldScreen, now);
    toldScreen = now;
    const question = pluginQuestion();
    if (!isPluginAnswerOnTheWay && question?.promptId !== toldQuestion?.promptId) {
      if (toldQuestion) {
        lines.push(pluginQuestionOver(toldQuestion));
        onPluginQuestionOver?.(toldQuestion.promptId);
      }
      if (question) lines.push(formatPluginPromptLines(question));
      toldQuestion = question;
    }
    if (lines.length === 0) return;
    writeInline(`\n${lines.join('\n')}\n`);
    if (!isPromptNext) repaintPromptFn?.();
  };
  /** To be called before what is typed for a card that was not answered here is taken for something else. */
  let onCardOver: ((card: ApprovalRecord) => void) | null = null;
  const approvalShownAtById = new Map<string, number>();
  const questionProgress: QuestionProgress = new Map();
  /** The cards whose answer is on its way, and those the service has it for. */
  const answersOnTheWay = new Set<string>();
  const answeredHere = new Set<string>();
  const sendAnswer = async <T>(approvalId: string, answer: Promise<T>): Promise<T> => {
    answersOnTheWay.add(approvalId);
    try {
      const result = await answer;
      answeredHere.add(approvalId);
      approvalShownAtById.delete(approvalId);
      return result;
    } finally {
      answersOnTheWay.delete(approvalId);
    }
  };
  /** The card of another chat that was opened here, and the one that was put away last. */
  let openedCardId: string | undefined;
  let leftCardId: string | undefined;
  /** The cards of the open session, and before them one of another that was opened here. The first of them is answered next. */
  const openCards = (): readonly ApprovalRecord[] => {
    const open = activeClient.getState().approvals.filter((a) => !answeredHere.has(a.id));
    const here = approvalsIn(open, state.activeSessionId);
    const opened = openedCardId === undefined ? undefined : open.find(({ id }) => id === openedCardId);
    return opened && !here.includes(opened) ? [opened, ...here] : here;
  };
  const cardsElsewhere = (): readonly ApprovalRecord[] => cardsOfOtherChats(activeClient.getState().approvals, state.activeSessionId, leftCardId)
    .filter(({ id }) => id !== openedCardId && !answeredHere.has(id));
  const chatOf = (card: ApprovalRecord): string => sanitizeDisplayText(chatOfCard(card, activeClient.getState().sessions));
  const askedIn = (card: ApprovalRecord): string | undefined => (card.id === openedCardId ? chatOf(card) : undefined);
  /** What comes from a file can't know what other chats will ask. */
  const isAtTerminal = !options.stdin && process.stdin.isTTY;
  const toldCards = new Set<string>();
  /** Says what other chats ask, one line for each. */
  const tellCardsElsewhere = (cards: readonly ApprovalRecord[]): boolean => {
    const news = isAtTerminal ? cards.filter(({ id }) => !toldCards.has(id)) : [];
    if (news.length === 0) return false;
    for (const { id } of news) toldCards.add(id);
    const shown = news.slice(0, 3).map((card) => `${chatOf(card)} asks: ${firstChars(sanitizeDisplayText(approvalInOneLine(card)), 200)}`);
    const left = news.length - shown.length;
    writeInline(`\n${shown.join('\n')}${left > 0 ? `\nAnd ${left} more` : ''}\nPress Enter on an empty line to answer ${news.length > 1 ? 'them one by one' : 'it'}.\n`);
    return true;
  };
  /** An empty line opens what another chat asks, and puts it away again. */
  const turnToOtherChats = (): boolean => {
    const [shown] = openCards();
    if (shown && shown.id !== openedCardId) return false;
    if (shown) {
      openedCardId = lastCardId = undefined;
      leftCardId = shown.id;
      writeInline('\nPut away. It still waits for your answer.\n');
      return true;
    }
    const [next] = isAtTerminal ? cardsElsewhere() : [];
    openedCardId = next?.id;
    return next !== undefined;
  };
  /** The line belongs to the person: no reply runs, or it waits for an answer, and that may be half typed. */
  const isPersonsLine = (): boolean => !inlineTurnActive || openCards().length > 0;
  /** The card being answered, when an external program asks a question with it. */
  const openQuestionCard = (): ApprovalRecord | undefined => {
    const [shown] = openCards();
    return shown?.questions?.length ? shown : undefined;
  };
  const nextQuestionIndex = (card: ApprovalRecord): number => questionProgress.get(card.id)?.length ?? 0;
  /** The question of a card that is answered next. */
  const nextQuestion = (card: ApprovalRecord | undefined): ApprovalQuestion | undefined =>
    card?.questions?.[nextQuestionIndex(card)];
  // With `--accessible` everything that is typed into the line is shown, so a secret has a hidden field of its own.
  const isLineShown = inlineAccessible && !options.stdin && process.stdin.isTTY;
  const questionHint = (question: ApprovalQuestion | undefined): string =>
    `${question?.secret && isLineShown ? HIDDEN_QUESTION_HINT : QUESTION_HINT} Ctrl+C stops the turn.`;
  let lastCardId: string | undefined;
  /** The card written last, when another machine asks it. */
  let lastElsewhere: ApprovalRecord | undefined;
  /** Writes a card with the question that is open. The ones before it may have been answered already. */
  const writeCard = (card: ApprovalRecord): void => {
    lastCardId = card.id;
    lastElsewhere = card.elsewhere && card;
    writeInline(renderApprovalCard(card, getEffectiveTheme(), questionHint(nextQuestion(card)), nextQuestionIndex(card), inlineAccessible, askedIn(card)));
  };
  /** Writes the card that is answered next once more when another one stands below it, answered or not. */
  const writeNextCard = (): boolean => {
    const [next] = openCards();
    if (!next || next.id === lastCardId || answersOnTheWay.size > 0) return false;
    // Lines that come from a file were written for it before
    if (!options.stdin && process.stdin.isTTY) approvalShownAtById.set(next.id, Date.now());
    writeCard(next);
    return true;
  };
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
    openedCardId = leftCardId = undefined;
    tellCardsElsewhere(cardsElsewhere());
    for (const prompt of activeClient.getState().pendingSecretPrompts) {
      if (secretPromptIn([prompt], state.activeSessionId)) showSecretRequest(prompt);
    }
    const pending = openCards();
    if (pending.length === 0) return;
    const now = Date.now();
    // The first of them is answered first, so it comes last, right above the prompt.
    for (const a of pending.toReversed()) {
      if (!approvalShownAtById.has(a.id)) {
        approvalShownAtById.set(a.id, now);
      }
      writeCard(a);
    }
  };
  let repaintPromptFn: (() => void) | null = null;
  /** How many messages and commands are being carried out. The prompt comes again after each of them. */
  let linesRunning = 0;
  let inChatSince = performance.now();
  /** The replies printed as they came, and the messages printed whole. */
  const printedMessages = new Set<string>();
  /** A chat that was deleted elsewhere can't be gone on in. */
  let goOnInNewChat: (() => void) | undefined;
  const writeFiles = (files: readonly AttachmentRecord[] = []): void => {
    for (const { name, mimeType, sizeBytes } of files) {
      writeInline(`${ansiWrap(getEffectiveTheme().muted, `  ${mimeType.startsWith('image/') ? 'Picture' : 'File'} ${sanitizeDisplayText(name)}, ${fileSizeText(sizeBytes)}`)}\n`);
    }
  };
  const soFar = () => chatSoFar(activeClient.getState().messagesBySession[state.activeSessionId] ?? []);
  /** Writes the last message of the chat and its answer, as nothing of it stands here yet. */
  const writeSoFar = (): void => {
    const { asked, answer, running, others } = soFar();
    const theme = getEffectiveTheme();
    if (!parsed.quiet) {
      if (others > 0) writeInline(`${ansiWrap(theme.muted, others === 1 ? '1 earlier message is not shown here.' : `${others} earlier messages are not shown here.`)}\n`);
      if (asked) {
        writeInline(`${linePrompt}${plainLines(withoutMiddle(shownMessage(asked).trim(), 2_000, 'not shown')).join('\n')}\n`);
        writeFiles(asked.attachments);
      }
      const answered = stripDangerousAnsi(answer?.content ?? '').trim();
      if (answered) {
        writeInline(`${inlineAccessible ? 'GoodVibes: ' : ''}${renderMarkdownAnsi(answered, theme, undefined, { accessible: inlineAccessible, inlineImages: false })}\n`);
      }
      if (answer?.error) writeInline(`${ansiWrap(theme.danger, `Error: ${stripAllAnsi(answer.error)}`)}\n`);
      writeFiles(answer?.attachments);
    }
    // The rest of it comes in pieces.
    if (!running?.content || !chatInUse()?.activeTurnId) return;
    inlineTurnActive = true;
    streamedRawTurn = true;
    isAnswerNamed = false;
    given = new GivenText();
    printedMessages.add(running.id);
    writeAnswer(given.next(running.content));
  };
  /** So many commands are changing which messages the chat shows, and say it themselves. */
  let sayingItself = 0;
  /** What is said about a message that is not in the conversation at once. */
  const messageHooksFor = (typed: string): MessageHooks => {
    const sessionId = state.activeSessionId;
    const text = typed.trim();
    return {
      onPaused: () => writeInline('\nThis chat is paused. Your message goes out when you resume the chat in Fleet.\n'),
      onWaiting: () => {
        if (activeClient.getState().connection !== 'connected') writeInline('\nNo connection. Your message goes out once it is back.\n');
      },
      onFailed: (err) => {
        const reason = stripAllAnsi(err instanceof Error ? err.message : String(err)).replace(/\.$/, '');
        const start = sanitizeDisplayText(text.length > 80 ? `${firstChars(text, 80)}…` : text);
        writeInlineErr(unansweredMessage(activeClient, sessionId, text)
          ? `\n${whyNotDone(`No answer to "${start}"`, reason)}. If it is not in the conversation, send it again.\n`
          : `${failureText(err)}\n`);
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
  const noteBelow = (text: string): void => {
    writeInline(`\n${text}`);
    repaintPromptFn?.();
  };
  const stopNotingFailedModules = noteFailedModules(activeClient, noteBelow);
  const stopNotingCopiedHome = noteCopiedHome(activeClient, noteBelow);
  const unsubInlineEvents = activeClient.subscribeEvents((rawEnv) => {
    const env = inlineDeltaDedup.process(rawEnv);
    if (!env) return;
    const said = pluginMessageIn(env.event);
    if (said) {
      writeInline(`\n${formatPluginNotifyLine(said)}\n`);
      repaintPromptFn?.();
      return;
    }
    if ((activeClient.getState().pluginScreen ?? NOTHING_SHOWN) !== toldScreen) tellPluginScreen();
    if (env.event.type === 'settings.updated') {
      if (state.activeModeOverride === undefined) {
        state.activeAutonomyLevel = undefined;
      }
      return;
    }
    if (env.event.type === 'browser.asked') {
      writeInline(`\n${sanitizeDisplayText(env.event.text)}\nThe page opens in the web app: goodvibes web --open\n`);
      repaintPromptFn?.();
      return;
    }
    if (env.event.type === 'purchases.updated') {
      const { bankAsks } = env.event;
      // Its own chat says it itself.
      if (!bankAsks || bankAsks.sessionId === state.activeSessionId) return;
      writeInline(`\n${sanitizeDisplayText(bankAsks.text)}\n`);
      repaintPromptFn?.();
      return;
    }
    if (env.event.type === 'approvals.elsewhere') {
      const { approvals, secretPrompts } = env.event;
      const asked = secretPrompts.filter((prompt) => !requestsShown.has(prompt.id) && secretPromptIn([prompt], state.activeSessionId));
      for (const prompt of asked) showSecretRequest(prompt);
      const last = lastElsewhere;
      const isOver = last !== undefined && last.id === lastCardId && !answeredHere.has(last.id) && !answersOnTheWay.has(last.id)
        && !approvals.some(({ id }) => id === last.id);
      if (isOver) {
        onCardOver?.(last);
        lastElsewhere = undefined;
        writeInline('\nThis question is over.\n');
      }
      const hasTold = tellCardsElsewhere(cardsElsewhere());
      if (writeNextCard() || isOver || asked.length > 0 || hasTold) repaintPromptFn?.();
      return;
    }
    if (env.event.type === 'approval.requested' && approvalsIn([env.event.approval], state.activeSessionId).length === 0) {
      if (tellCardsElsewhere([env.event.approval])) repaintPromptFn?.();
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
    if (env.event.type === 'session.deleted' && env.event.sessionId === state.activeSessionId) {
      // Who deletes it with `/delete` gets a new one from that.
      if (sayingItself > 0) return;
      writeReply(mdStream.flush());
      writeInline('\nThe chat you were in was deleted.\n');
      goOnInNewChat?.();
      return;
    }
    const isOfOpenedCard = env.event.type === 'approval.resolved' && env.event.approval.id === openedCardId;
    if (env.sessionId && env.sessionId !== state.activeSessionId && !isOfOpenedCard) return;
    const theme = getEffectiveTheme();
    if (env.event.type === 'turn.files') {
      if (isPersonsLine()) writeInline('\n');
      writeFiles(env.event.attachments);
      if (isPersonsLine()) repaintPromptFn?.();
    } else if (env.event.type === 'message.upserted') {
      const { message } = env.event;
      // A message in between got no answer, and the reply goes on.
      if (message.role === 'assistant' && message.deliveryState === 'failed' && message.error && message.turnId !== undefined
        && message.turnId === chatInUse()?.activeTurnId) {
        printedMessages.add(message.id);
        writeReply(mdStream.flush());
        writeInlineErr(`\nError: ${stripAllAnsi(message.error)}\n`);
        if (isPersonsLine()) repaintPromptFn?.();
        return;
      }
      // Both times are those of the computer the service is on.
      const isNew = env.ts - message.createdAt < performance.now() - inChatSince;
      if (!isNew || message.deliveryState === 'streaming' || message.ownTurn || message.isSummary || printedMessages.has(message.id)) return;
      if (message.role === 'user' && wasSentHere(activeClient, message)) return;
      const text = stripDangerousAnsi(shownMessage(message)).trim();
      if (!text && !message.attachments?.length) return;
      printedMessages.add(message.id);
      writeReply(mdStream.flush());
      if (message.role === 'assistant') {
        writeInline(`\n${inlineAccessible ? 'GoodVibes: ' : ''}${renderMarkdownAnsi(text, theme, undefined, { accessible: inlineAccessible, inlineImages: false })}\n`);
      } else if (message.happened) {
        writeInline(`\n${ansiWrap(theme.muted, sanitizeDisplayText(text))}\n`);
      } else {
        writeInline(`\n${message.role === 'user' ? `${ansiWrap(theme.muted, 'You wrote elsewhere:')}\n` : ''}${plainLines(text).join('\n')}\n`);
      }
      writeFiles(message.attachments);
      if (isPersonsLine()) repaintPromptFn?.();
    } else if (env.event.type === 'turn.started') {
      const { userMessageId, assistantMessageId } = env.event;
      const isAgain = printedMessages.has(assistantMessageId);
      printedMessages.add(assistantMessageId);
      activeTools.clear();
      inlineTurnActive = true;
      pendingInlineUsage = null;
      if (isAgain) {
        if (parsed.verbose) writeInline('\n');
        if (streamedRawTurn) given.beginsAnew();
        return;
      }
      streamedRawTurn = false;
      isAnswerNamed = false;
      mdStream.reset();
      const asked = activeClient.getState().messagesBySession[state.activeSessionId]?.findLast((m) => m.id === userMessageId);
      if (asked?.ownTurn) writeInline(`\n${ansiWrap(theme.muted, sanitizeDisplayText(shownMessage(asked)))}\n`);
    } else if (env.event.type === 'session.updated' && env.event.branchSwitched) {
      if (sayingItself > 0) return;
      writeInline(`\n${ansiWrap(theme.muted, `${otherMessagesText(env.event.isShortened)}.`)}\n`);
      repaintPromptFn?.();
    } else if (env.event.type === 'session.rewound') {
      if (sayingItself > 0 || env.event.isOfReply) return;
      writeInline(`\n${ansiWrap(theme.muted, 'This chat went back to an earlier message.')}\n`);
      repaintPromptFn?.();
    } else if (env.event.type === 'session.noted' && env.event.note.id.startsWith(MISSING_OWN_TURN_NOTE)) {
      writeInline(`\n${ansiWrap(theme.danger, sanitizeDisplayText(env.event.note.text))}\n`);
    } else if (env.event.type === 'turn.thinking_delta') {
      inlineTurnActive = true;
      if (parsed.verbose) writeInline(stripAllAnsi(env.event.delta));
    } else if (env.event.type === 'turn.delta') {
      inlineTurnActive = true;
      const { assistantMessageId } = env.event;
      // Below what was written into the reply it goes on in another message.
      const before = streamedRawTurn && !printedMessages.has(assistantMessageId) ? mdStream.flush() : undefined;
      if (before !== undefined) writeReply(`${before}\n`);
      if (!streamedRawTurn || before !== undefined) given = new GivenText();
      streamedRawTurn = true;
      printedMessages.add(assistantMessageId);
      writeAnswer(given.next(env.event.delta));
    } else if (env.event.type === 'turn.tool_call') {
      inlineTurnActive = true;
      const flushed = mdStream.flush();
      writeReply(flushed);
      // Some agents name a call first and say what it does a moment later; it is printed once, and its result has the better words.
      const started = activeTools.has(env.event.tool.callId);
      activeTools.set(env.event.tool.callId, { label: env.event.tool.label, startedAt: env.event.tool.startedAt });
      if (!started) writeInline(`\n${renderToolCard(env.event.tool, theme)}`);
      if ((flushed || !started) && isPersonsLine()) repaintPromptFn?.();
    } else if (env.event.type === 'turn.tool_result') {
      const { callId, turnId } = env.event;
      // A command that went on after its reply ends later, and then only the reply knows it.
      const prev = activeTools.get(callId) ?? activeClient.getState().messagesBySession[state.activeSessionId]
        ?.flatMap((m) => (m.role === 'assistant' && m.turnId === turnId ? m.tools ?? [] : [])).find((tool) => tool.callId === callId);
      activeTools.delete(callId);
      if (isPersonsLine()) writeInline('\n');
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
      writeFiles(env.event.attachments);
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
          printAbove(() => {
            inlineViewport.clearInline();
            emitToolResultImages(imgs, out, { accessible: false });
          });
        }
      }
      if (isPersonsLine()) repaintPromptFn?.();
    } else if (env.event.type === 'approval.requested') {
      const { id } = env.event.approval;
      approvalShownAtById.set(id, Date.now());
      if (id === lastCardId) lastCardId = undefined;
      // After an answer that is on its way, the next card comes by itself
      if (answersOnTheWay.size > 0) return;
      if (!writeNextCard()) writeInline('\nOne more question waits here. It is shown once the one before it is answered.\n');
      repaintPromptFn?.();
    } else if (env.event.type === 'approval.resolved') {
      const { id, scope } = env.event.approval;
      if (isOfOpenedCard) openedCardId = undefined;
      if (typedSecret?.askedBy === id) {
        typedSecret.isOver = true;
        writeInline('\nThis question is over. Press Enter to go back.\n');
      } else {
        const isShownStill = id === lastCardId && !answeredHere.has(id) && !answersOnTheWay.has(id);
        if (isShownStill) onCardOver?.(env.event.approval);
        // An answer has a scope. Without one the reply ends, and all its cards with it.
        if (scope === undefined) return;
        if (isShownStill) writeInline('\nThis question is over.\n');
        if (writeNextCard() || isShownStill) repaintPromptFn?.();
      }
    } else if (env.event.type === 'queue.enqueued') {
      writeInline(renderQueuedTray(activeClient.getState().queuedBySession[state.activeSessionId] ?? [], theme));
      if (isPersonsLine() && linesRunning === 0) repaintPromptFn?.();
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
        if (printedMessages.has(env.event.assistantMessageId)) writeAnswer(given.rest(env.event.content));
        const tail = mdStream.flush();
        if (tail) writeReply(tail);
        else writeInline('\n');
      } else if (env.event.content) {
        writeReply(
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
      writeReply(mdStream.flush());
      streamedRawTurn = false;
      inlineTurnActive = false;
      mdStream.reset();
      flushPendingInlineUsage();
      writeInline(env.event.isSteered ? '\n' : env.event.isPaused ? '\n[Paused]\n' : env.event.isCutOff ? '\n[Cut off]\n' : '\n[Stopped]\n');
      repaintPromptFn?.();
    } else if (env.event.type === 'turn.failed') {
      activeTools.clear();
      writeReply(mdStream.flush());
      streamedRawTurn = false;
      inlineTurnActive = false;
      mdStream.reset();
      flushPendingInlineUsage();
      writeInlineErr(`\nError: ${stripAllAnsi(env.event.error)}\n`);
      repaintPromptFn?.();
    }
  });

  writeSoFar();
  // Render & seed grace-window timestamps for any pre-existing pending approvals on the active
  // session (e.g., `--resume`, `--continue`, or attaching to a session already waiting approval)
  renderWaitingRequests();
  tellPluginScreen();

  // If a positional prompt was passed to `goodvibes "<prompt>"`, dispatch it right away!
  if (parsed.prompt?.trim()) {
    const sessionId = state.activeSessionId;
    const folder = parsed.sshTarget ? undefined : folderHereOf(sessionId);
    const message = await withMentionedFiles(activeClient, sessionId, parsed.prompt.trim(), folder, (note) => writeInlineErr(`${note}\n`));
    await sendMessage(activeClient, 'turn.send', { sessionId, intoReply: true, ...message }, {
      ...messageHooksFor(parsed.prompt),
      onSent: (messageId) => writeFilesOf(activeClient, sessionId, messageId, writeInline, Boolean(parsed.quiet)),
    });
  }

  await new Promise<void>((resolveLoop) => {
    let rlClosed = false;
    let loopResolved = false;
    let modalActive = false;
    let pendingYoloConfirmUntil = 0;
    let pendingAccessibleLineResolver: ((line: string | null) => void) | null = null;
    /** A command waits for the next line, which is no message then. */
    let lineAsked: {
      readonly isHidden: boolean;
      /** It takes only yes or no. */
      readonly isYesNo: boolean;
      readonly take: (line: string | undefined) => void;
    } | undefined;
    /** What was typed at a question for yes or no and doesn't answer it. It goes to the chat after what is asked about. */
    const typedForChat: Array<{ readonly line: string; readonly enteredIn: number }> = [];
    /** Stops the command that is running, instead of the turn. */
    let runningCommand: AbortController | undefined;
    /** What was typed with `!` and runs now. */
    let shellCommand: RunningCommand | undefined;
    /** The line that is being typed is on the screen, with what stands in front of it. */
    let isLineDrawn = false;
    /** What was being typed when a menu opened. It is in the line again once the menu is closed. */
    let besideMenu: { readonly line: string; readonly cursor: number } | undefined;
    /** Nobody is here any more who could stop a command. */
    let hasLeft = false;
    const leave = (): void => {
      hasLeft = true;
      shellCommand?.stop();
    };
    let isEnded = (): void => {};
    const untilClosed = new Promise<void>((resolve) => { isEnded = resolve; });
    const queuedAccessibleLines: Array<{ readonly line: string; readonly askedThen?: string | null | undefined; readonly enteredIn: number }> = [];
    let processingAccessibleLine = false;

    // The whole list, not a first part of it: what is printed here isn't added to later.
    const listFiles = (query: string): Promise<FilePage> =>
      findFilesHere(activeClient, folderHereOf(state.activeSessionId), { query, limit: 25, wait: true }, new AbortController().signal);
    const completer = createInlineLineCompleter({
      ...(parsed.sshTarget ? {} : { findFiles: listFiles }),
      commands,
      slashMap,
      getApprovals: () => activeClient.getState().approvals,
      getReach: () => activeClient.getState(),
    });

    const isTyped = !options.stdin && process.stdin.isTTY;
    const longLines = isTyped ? longLinesOf(process.stdin) : undefined;
    // When its input ends, readline hands over what is in the line. In a terminal that is a line nobody has sent.
    let hasTerminalEnded = false;
    if (isTyped) process.stdin.once('end', () => { hasTerminalEnded = true; });
    const typedAhead = Buffer.from(input.typedAhead ?? '');
    if (typedAhead.length > 0) process.stdin.unshift(typedAhead);
    // In `--accessible` or `TERM=dumb` mode, disable Node readline terminal/ANSI output so screen readers
    // and dumb terminals never receive cursor-left/clear-line escape sequences.
    const rl = createInterface({
      input: options.stdin ?? process.stdin,
      ...(inlineAccessible ? { terminal: false } : { output: process.stdout, prompt: linePrompt, completer }),
      historySize: MAX_HISTORY_ENTRIES,
    });
    // Closing it on a terminal that is gone fails while it resets the keyboard, and it closes only when that is heard.
    rl.on('error', () => {});
    /** The question that a typed line answers now, since when it can be read, and whether something else was being written when it came up. */
    let asked: { readonly id: string; readonly isSecret: boolean; at: number; wasWriting: boolean } | undefined;
    /** To be called when a question may have come up or gone. */
    const noteAsked = (): void => {
      const card = openQuestionCard();
      const pluginPrompt = pluginQuestion();
      const id = pluginPrompt?.promptId ?? (card && `${card.id}:${nextQuestionIndex(card)}`);
      if (id !== asked?.id) {
        asked = id === undefined ? undefined : {
          id,
          // A plugin doesn't say when it asks for something secret.
          isSecret: pluginPrompt !== undefined || secretAsked(),
          at: Infinity,
          wasWriting: rl.line !== '' || besideMenu !== undefined || longLines?.isEmpty === false,
        };
      }
      if (!asked) return;
      if (modalActive) asked.at = Infinity;
      else if (asked.at === Infinity) asked.at = Date.now();
    };
    /** What is in the line was begun as the answer to a question that is over. Where nobody can see the line, it may have been. */
    let isAnswerLeft = false;
    /** That question was for a secret: the line stays hidden, and it goes nowhere. */
    let isSecretLeft = false;
    onPluginQuestionOver = (promptId) => {
      const isEmpty = rl.line === '' && longLines?.isEmpty !== false;
      isAnswerLeft = isTyped && (inlineAccessible && !longLines || (asked?.id === promptId && !asked.wasWriting && !isEmpty));
    };
    onCardOver = (card) => {
      const begun = (longLines?.begun ?? rl.line).trim();
      if (!isTyped || begun === '') return;
      const isForCard = card.questions?.length ? asked?.id === `${card.id}:${nextQuestionIndex(card)}` && !asked.wasWriting : lineAnswersCard(card, begun);
      isAnswerLeft ||= isForCard;
      isSecretLeft ||= isForCard && !inlineAccessible && nextQuestion(card)?.secret === true;
    };
    const questionNow = (): string | null => {
      noteAsked();
      return asked?.id ?? null;
    };
    const safePrompt = (): void => {
      if (!rlClosed && !modalActive) writeNextCard();
      noteAsked();
      if (rlClosed || modalActive || ((runningCommand || shellCommand) && !lineAsked)) return;
      if (inlineAccessible) {
        // While an answer is read out, the prompt would stand in the middle of it. It comes at the end.
        if (isPromptLast || (inlineTurnActive && openCards().length === 0 && pluginQuestion() === undefined)) return;
        writeInline(linePrompt);
        isPromptLast = true;
        isAnswerNamed = false;
        longLines?.showAgain();
      } else {
        rl.prompt(true);
      }
    };
    repaintPromptFn = safePrompt;

    const secretAsked = (): boolean => nextQuestion(openQuestionCard())?.secret === true;
    /** Whether the line answers a plugin. It isn't kept then: a plugin doesn't say when it asks for something secret. */
    const isPluginAnswer = (line: string): boolean => {
      const question = pluginQuestion();
      return question ? !isBesidePluginPrompt(question, line) : isAnswerLeft;
    };
    let pastes: PastesInLine | undefined;
    if (isLineEditor(rl)) {
      // A secret answer is typed hidden; readline writes everything it shows through this one method.
      const writeEcho = rl._writeToOutput.bind(rl);
      rl._writeToOutput = (text: string): void => {
        const isHidden = lineAsked ? lineAsked.isHidden : isSecretLeft || secretAsked();
        const prompt = text.startsWith(rl.getPrompt()) ? rl.getPrompt() : '';
        isLineDrawn ||= prompt !== '';
        writeEcho(isHidden ? `${prompt}${text.slice(prompt.length).replace(/[^\r\n]/g, '•')}` : text);
      };
      if (isTyped && !inlineAccessible) {
        const goOn = (): void => {
          if (rlClosed) return;
          process.stdin.setRawMode(true);
          rl.resume();
          rl.prompt(true);
        };
        pastes = new PastesInLine(rl, process.stdin, typedAhead.length, (text) => { process.stdout.write(text); }, persistedHistory);
        takeLineOff = () => {
          const wasDrawn = isLineDrawn;
          // What is typed while a command runs has nothing in front of it.
          if (rlClosed || !(wasDrawn || (rl.line !== '' && isAtLineStart))) return undefined;
          const { rows } = wasDrawn ? rl.getCursorPos() : { rows: 0 };
          process.stdout.write(`${rows > 0 ? `\x1b[${rows}A` : ''}\r\x1b[J`);
          isLineDrawn = false;
          rl.prevRows = 0;
          return () => { if (wasDrawn && isAtLineStart && !rlClosed && !modalActive) rl.prompt(true); };
        };
        const goOnAfterStop = (): void => {
          // What stands above the cursor now is no longer the line but what the shell has shown since.
          rl.prevRows = 0;
          goOn();
        };
        // On Ctrl+Z readline stops only this program. A script that started it goes on waiting then, and nobody has the terminal.
        rl.on('SIGTSTP', () => {
          rl.pause();
          process.stdin.setRawMode(false);
          process.off('SIGCONT', goOnAfterStop);
          process.once('SIGCONT', goOnAfterStop);
          process.kill(0, 'SIGTSTP');
          // Without a shell above it nothing stops, and the line is still there. After a stop SIGCONT is heard before this.
          setImmediate(goOn);
        });
      }
    }
    longLines?.on('typed', () => {
      if (!longLines.isEmpty) return;
      isAnswerLeft = false;
      if (asked) asked.wasWriting = false;
    });
    /** With `--accessible` a line comes once it is whole. */
    const linesTogether = isTyped && inlineAccessible
      ? new LinesTogether(process.stdin, () => {
          writeInline('\n[Not sent yet. Enter sends these lines together, Ctrl+C throws them away.]\n');
          safePrompt();
        })
      : undefined;
    /** Puts a text into the line, to be sent with Enter. */
    const putInLine = (text: string): void => {
      if (pastes) pastes.insert(text);
      else if (longLines && text.includes('\n')) linesTogether?.keep(text);
      else if (longLines) longLines.put(text);
      else rl.write(text);
    };
    const canPutInLine = !inlineAccessible || longLines !== undefined;
    /** Puts a text into the line that was chosen in a menu. What stood there comes back with the up arrow. */
    const putInsteadOfLine = (text: string): void => {
      if (rl.line !== '') takeBegun();
      putInLine(text);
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
    const invokePicker: typeof runInteractivePicker = async (pickerOpts) => {
      const stdin = options.stdin ? { stdin: options.stdin } : {};
      if (inlineAccessible) return rawInvokePicker({ ...pickerOpts, ...stdin, out: writeInline, readLine: readAccessibleLine });
      inlineViewport.clearInline();
      const waiting: Array<() => void> = [];
      behindMenu = waiting;
      try {
        return await rawInvokePicker({ ...pickerOpts, ...stdin, out });
      } finally {
        behindMenu = undefined;
        for (const print of waiting) printAbove(print);
      }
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
      // An answer that was begun may be for a question that is over by then.
      const mayBeAnswer = isAnswerLeft || asked?.wasWriting === false;
      besideMenu = rl.line === '' || mayBeAnswer ? undefined : { line: rl.line, cursor: rl.cursor };
      takeLineOff?.();
      // The line is emptied BEFORE detaching readline's stdin keypress listeners
      try { for (const name of ['e', 'u']) rl.write(null, { ctrl: true, name }); } catch { /* ignore */ }
      // That draws the prompt anew, and what comes up now would begin beside it.
      if (process.stdout.isTTY) process.stdout.write('\r\x1b[J');
      isLineDrawn = false;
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
          if (besideMenu && isLineEditor(rl)) Object.assign(rl, besideMenu);
          besideMenu = undefined;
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

    /** Whether a line answers a question for yes or no. Any other one is kept for the chat. */
    const answersYesNo = (line: string): boolean => {
      if (isYesNo(line)) return true;
      typedForChat.push({ line, enteredIn: stay });
      writeInline(`${GOES_TO_CHAT}\n`);
      return false;
    };

    const askLine = async (
      question: string,
      { isHidden = false, isYesNo: takesYesNo = false, signal }: {
        readonly isHidden?: boolean | undefined;
        readonly isYesNo?: boolean | undefined;
        readonly signal: AbortSignal;
      },
    ): Promise<string | undefined> => {
      if (signal.aborted) return undefined;
      if (inlineAccessible && isHidden && isTyped && queuedAccessibleLines.length === 0) return readHiddenLine(question, signal);
      const { promise, resolve } = Promise.withResolvers<string | undefined>();
      const giveUp = (): void => resolve(undefined);
      signal.addEventListener('abort', giveUp, { once: true });
      try {
        if (inlineAccessible) {
          const read = async (): Promise<void> => {
            writeInline(`${question}: `);
            const line = await readAccessibleLine();
            if (line !== null && takesYesNo && !answersYesNo(line) && !signal.aborted) await read();
            else resolve(line ?? undefined);
          };
          void read();
        } else {
          if (rlClosed) return undefined;
          lineAsked = {
            isHidden,
            isYesNo: takesYesNo,
            take: (line) => {
              if (line !== undefined && takesYesNo && !answersYesNo(line)) {
                safePrompt();
                return;
              }
              if (takesYesNo) {
                // What comes in the same moment as the answer is for the chat too, after what was typed before.
                lineAsked = undefined;
                sendTypedForChat();
              }
              resolve(line);
            },
          };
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
        if (!inlineAccessible) {
          rl.setPrompt(linePrompt);
          sendTypedForChat();
        }
      }
    };

    const lineTerminal: LineTerminal = {
      write: (text) => writeInline(text),
      ask: askLine,
      askYesNo: async (question, signal) => {
        const line = await askLine(question, { isYesNo: true, signal });
        return line === undefined ? undefined : isYes(line);
      },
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
          writeInlineErr(failedLine("That didn't reach the agent", err));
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
        items: programModelItems(program, answered, list, isStarting, activeClient.getState().rights, loadError),
        placeholder: 'Search the models',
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
            placeholder: 'Type to search',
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
        ? `"${sanitizeDisplayText(choice.modelId)}" answers from now on.\n`
        : `${programTitle(program)} takes the model it chooses itself.\n`);
      if (notice) writeInline(`${notice}\n`);
    };

    const openInlineWorkspaceSummary = async (
      kind: WorkspaceModalKind,
      opts?: WorkspaceModalOptions,
    ): Promise<void> => {
      const reach = activeClient.getState();
      // The settings are changed by their keys here, and there are none of those to change on such a connection.
      const why = whyNoScreen(reach, kind) ?? (reach.rights && kind === 'settings' ? limitedLine(reach.rights) : undefined);
      if (why) {
        writeInline(`${why}\n`);
        return;
      }
      if (kind === 'context') {
        const known = activeClient.getState().messagesBySession[state.activeSessionId];
        const msgs = known ?? (await activeClient.loadSessionDetail(state.activeSessionId)).messages;
        const totalChars = msgs.reduce((a, m) => a + m.content.length, 0);
        writeInline(`This chat has ${msgs.length} message${msgs.length === 1 ? '' : 's'}, about ${Math.ceil(totalChars / 4).toLocaleString()} tokens.\n`);
      } else if (kind === 'compaction') {
        try {
          const res = await activeClient.call<{ snapshots?: Array<{ snapshotId: string; trigger: string; messagesBefore: number; messagesAfter: number }> }>('compaction.snapshots', { sessionId: state.activeSessionId });
          const snaps = res.snapshots ?? [];
          writeInline(snaps.length === 0
            ? 'This chat was not shortened yet.\n'
            : `This chat was shortened ${snaps.length === 1 ? 'once' : `${snaps.length} times`}:\n${snaps.map((s) => `  - from ${s.messagesBefore} to ${s.messagesAfter} messages (${sanitizeDisplayText(s.snapshotId)})`).join('\n')}\n`);
        } catch (err) {
          writeInline(failedLine('Whether this chat was shortened could not be read', err));
        }
      } else if (kind === 'changes') {
        if (parsed.sshTarget) {
          writeInline(`${CHANGES_OVER_SSH}\n`);
          return;
        }
        writeInline(await listChangedFiles((method, params) => activeClient.call(method, params), folderOf(state.activeSessionId))
          .catch((err: unknown) => `${describeChangesError(err)}\n`));
      } else if (kind === 'bookmarks') {
        const store = new BookmarkStore(join(dataDir, 'bookmarks.json'), join(dataDir, 'saved-blocks'));
        const items = store.list();
        const problem = store.problem();
        writeInline(items.length === 0
          ? `Bookmarks: ${problem ?? 'none saved yet.'}\n`
          : `Bookmarks (${items.length}):\n${items.map((b) => `  - ${sanitizeDisplayText(b.label)} [${sanitizeDisplayText(b.key)}]${b.savedPath ? ` (${sanitizeDisplayText(b.savedPath)})` : ''}`).join('\n')}\n`);
      } else if (kind === 'mcp') {
        if (parsed.sshTarget) {
          writeInline(`${MCP_OVER_SSH}\n`);
          return;
        }
        try {
          const { servers } = await activeClient.call<{ servers: readonly ListedMcpServer[] }>('mcp.servers.list', {});
          writeInline(mcpServerListText(servers));
        } catch (err) {
          writeInline(failedLine('The MCP servers could not be read', err));
        }
      } else if (kind === 'model') {
        await runWithModalPaused(async () => {
          const program = programOf(activeSession());
          if (program) {
            await pickProgramModel(program);
            return;
          }
          let notRead: unknown;
          const [catRes, places] = await Promise.all([
            activeClient.call<{
              models: Array<{ id: string; provider: string; displayName?: string; available: boolean }>;
            }>('models.catalog', {}).catch((err: unknown) => {
              notRead = err;
              return null;
            }),
            readPinnedModels(activeClient),
          ]);
          let modelItems: PickerItem[] = [];
          if (catRes && Array.isArray(catRes.models) && catRes.models.length > 0) {
            modelItems = catRes.models.map((m) => ({
              id: m.id,
              label: m.id,
              category: m.available ? `${m.provider} ✓` : m.provider,
              ...(m.displayName && m.displayName !== m.id ? { detail: m.displayName } : {}),
            }));
          } else {
            try {
              const provRes = await activeClient.call<{ providers: Array<{ id: string; displayName?: string; name?: string; configured: boolean; defaultModels?: readonly string[] }> }>('providers.list', {});
              modelItems = provRes.providers.flatMap((p) => {
                const label = p.displayName ?? p.name;
                return (p.defaultModels ?? []).map((m) => ({
                  id: m,
                  label: m,
                  category: p.configured ? `${p.id} ✓` : p.id,
                  ...(label ? { detail: label } : {}),
                }));
              });
            } catch (err) {
              writeInline(failedLine('The models could not be read', err));
              return;
            }
            if (notRead !== undefined && !isUnknownMethod(notRead)) {
              writeInline(failedLine('Only some models of each provider are listed, because the whole list could not be read', notRead));
            }
          }
          const picked = await invokePicker({
            title: 'Models',
            items: places ? pinnedFirst(modelItems, places) : modelItems,
            whenEmpty: 'There are no models to choose from.',
            placeholder: 'Search by name…',
            theme: getEffectiveTheme(),
            out: writeInline,
            accessible: inlineAccessible,
          });
          if (picked) {
            await setSessionModel(activeClient, activeSession(), picked.id);
            printStatus();
            writeInline(`"${sanitizeDisplayText(picked.id)}" answers from now on.\n`);
          }
        });
      } else if (kind === 'settings') {
        writeInline('Read a setting with /settings get <key> and change it with /settings set <key> <value>. Without --inline there is a screen for them.\n');
      } else if (kind === 'autonomy') {
        try {
          const res = await activeClient.call<{ level: string; spec: { label: string; description: string } }>('autonomy.get', { sessionId: state.activeSessionId });
          writeInline(`Autonomy: ${res.spec.label}. ${res.spec.description}\n`);
        } catch (err) {
          writeInline(failedLine('The autonomy level could not be read', err));
        }
      } else if (kind === 'theme') {
        const lines = getAllTuiThemes(dataDir).map((t) => `  ${sanitizeDisplayText(t.id).padEnd(18)} ${sanitizeDisplayText(t.name)}`);
        writeInline(`Themes (plus "system" / "auto"):\n${lines.join('\n')}\n`);
      } else if (kind === 'sessions' && !opts?.initialQuery) {
        const { sessions, pendingSecretPrompts } = activeClient.getState();
        writeInline(sessions.length === 0 ? 'There are no chats yet.\n' : `Chats:\n${sessions.map((s) => `  ${s.id === state.activeSessionId ? '▸' : ' '} ${sanitizeDisplayText(s.id)} [${sanitizeDisplayText(nameOfProgram(s.driverId))}] ${sanitizeDisplayText(s.title)}${secretPromptIn(pendingSecretPrompts, s.id) ? ` · ${SECRET_WANTED}` : ''}`).join('\n')}\n`);
      } else if (kind === 'modules') {
        if (parsed.sshTarget) {
          writeInline(`${MODULE_SWITCH_OVER_SSH}\n`);
          return;
        }
        const res = await activeClient.call<{ modules: ListedModule[] }>('modules.list', {});
        writeInline(`Modules:\n${res.modules.map((m) => `  ${moduleMark(m)} ${sanitizeDisplayText(m.id)} — ${moduleText(m)}`).join('\n')}\n`);
      } else if (kind === 'help') {
        const helpCmd = slashMap.get('help');
        if (helpCmd) await helpCmd.run(['all'], buildCmdContext());
      } else if (kind === 'setup') {
        writeInline('Set GoodVibes up with /model, /driver, /autonomy, /theme and /settings. Without --inline there is a screen that leads you through.\n');
      } else {
        const cmdName =
          kind === 'checkpoints'
            ? 'checkpoint'
            : kind === 'sessions'
              ? 'search'
              : kind === 'permissions' && (opts?.initialTab === 'exposure' || opts?.initialTab === 'rules')
                ? opts.initialTab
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
        } else writeInline('There is a screen for this, but not with --inline.\n');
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
          if (!inlineAccessible && !lineAsked) rl.setPrompt(linePrompt);
        },
      };
    };

    const runLine = async (line: string): Promise<void> => {
      const waiting = line.trim() === 'd' && openCards()[0];
      if (waiting && !waiting.questions?.length) {
        writeInline(renderApprovalDetails(waiting, getEffectiveTheme(), inlineAccessible, askedIn(waiting)));
        return;
      }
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
        sendAnswer,
        getCard: () => openCards()[0],
      });
    };

    /** Clears host-scoped prompts and streaming/tool state without sending Host A's prompt cancels to Host B. */
    const enterHost = async (nextSid: string): Promise<void> => {
      toldScreen = NOTHING_SHOWN;
      toldQuestion = undefined;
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
      buildCmdContext().setSessionId(nextSid);
      tellPluginScreen();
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
        const before = soFar();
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
        inChatSince = performance.now();
        // A branch begins with what stands here already.
        if (!isSameSoFar(before, soFar())) writeSoFar();
        renderWaitingRequests();
      },
      getTheme: () => getEffectiveTheme(),
      setTheme: (nextTheme) => { state.themeId = nextTheme; },
      onModeChanged: (nextMode) => takeLevel(permissionModeToAutonomyLevel(nextMode), nextMode),
      onAutonomyChanged: takeLevel,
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
      sayingItself: async (change) => {
        sayingItself += 1;
        try {
          return await change();
        } finally {
          sayingItself -= 1;
        }
      },
      takenBack,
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
          title: `Run This on the Other Computer? ${summary}`,
          // What is typed is looked for in the ids too, so that `y` and `n` find their answer first.
          items: [
            { id: 'no', label: "Don't run it", category: 'No' },
            { id: 'yes', label: 'Run it this once', category: 'Yes' },
          ],
          theme: getEffectiveTheme(),
          out: writeInline,
          accessible: inlineAccessible,
        });
      });
      return choice?.id === 'yes';
    };

    const openCommandPaletteModal = async (): Promise<void> => {
      const pickedAction = await runWithModalPaused<
        { kind: 'run'; cmd: SlashCommandDef }
        | { kind: 'prefill'; text: string }
        | { kind: 'execLine'; line: string }
        | null
      >(async () => {
        const modalItems: PickerItem[] = [
          { id: '__modal:model', label: 'Models', category: 'Screen', detail: 'Choose the model that answers' },
          { id: '__modal:autonomy', label: 'Autonomy Level', category: 'Screen', detail: AUTONOMY_LEVELS.join(' · ') },
          { id: '__modal:driver', label: 'Programs', category: 'Screen', detail: 'Who answers in this chat: GoodVibes, Claude Code, Codex, OpenCode and others' },
          { id: '__modal:mode', label: 'Permission Mode', category: 'Screen', detail: PERMISSION_MODES.join(' · ') },
          { id: '__modal:effort', label: 'Reasoning Effort', category: 'Screen', detail: REASONING_CHOICES.join(' · ') },
          { id: '__modal:context', label: 'What the Model Reads', category: 'Screen', detail: 'How long this chat is' },
          { id: '__modal:compaction', label: 'Shortened Before', category: 'Screen', detail: 'When this chat was shortened, and by how much' },
          { id: '__modal:diff', label: 'Changes', category: 'Screen', detail: 'What was changed in the project' },
          { id: '__modal:bookmarks', label: 'Bookmarks', category: 'Screen', detail: 'The replies and pieces of code you saved' },
          { id: '__modal:mcp', label: 'MCP Servers', category: 'Screen', detail: 'Servers that bring tools along' },
          { id: '__modal:sessions', label: 'Chats', category: 'Screen', detail: 'Open another chat' },
          { id: '__modal:theme', label: 'Themes', category: 'Screen', detail: 'The colors of this app' },
          { id: '__modal:modules', label: 'Modules', category: 'Screen', detail: 'Switch parts of GoodVibes on and off' },
          { id: '__modal:fleet', label: 'Fleet', category: 'Screen', detail: 'The agents at work, and what waits for you' },
          ...(activeClient.getState().copiedHome ? [{ id: '__modal:copied-home', label: COPIED_HOME_ENTRY, category: 'Screen', detail: COPIED_HOME_ABOUT }] : []),
          { id: '__modal:setup', label: 'Setup (/setup)', category: 'Screen', detail: 'What matters at first: model, sign-in, autonomy and more' },
          { id: '__modal:shortcuts', label: 'Keys', category: 'Help', detail: 'The most useful keys' },
          ...commands.filter((c) => c.name !== 'menu').map((c) => ({
            id: `cmd:${c.name}`,
            label: `/${c.name}`,
            category: c.category,
            detail: c.summary,
          })),
        ].filter(({ id }) => hasMenuRow(activeClient.getState(), id, activeSession().driverId === 'native'));
        writeInline('\n');
        const picked = await invokePicker({
          title: 'Search and Actions',
          items: modalItems,
          placeholder: 'Search screens and /commands…',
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
        if (picked.id === '__modal:copied-home') {
          const { copiedHome } = activeClient.getState();
          if (!copiedHome) return null;
          const choices = copiedHomeChoices(copiedHome);
          writeInline(`${copiedHomeText(copiedHome)}\n`);
          const chosen = await invokePicker({
            title: COPIED_HOME_ENTRY,
            items: choices.map(({ id, label }) => ({ id, label, category: 'Choice' })),
            theme: getEffectiveTheme(),
            out: writeInline,
            accessible: inlineAccessible,
          });
          const choice = choices.find(({ id }) => id === chosen?.id);
          if (!choice) return null;
          await decideOnCopy(activeClient, choice).then(
            (said) => writeInline(`${said}\n`),
            (err: unknown) => writeInline(failedLine(`${COPIED_HOME_ENTRY} stays as it was`, err)),
          );
          return null;
        }
        if (picked.id === '__modal:shortcuts') {
          writeInline('Keys: Ctrl+K this menu · Ctrl+R search what you wrote before · Shift+Tab autonomy · Ctrl+O or F2 fleet · y/a/w/A/n answer when you are asked · d shows all of the question\n');
          return null;
        }
        if (picked.id === '__modal:autonomy') {
          const lvlPicked = await invokePicker({
            title: 'Autonomy Level',
            items: AUTONOMY_LEVELS.map((lvl) => ({
              id: lvl,
              label: lvl === 'yolo' ? 'YOLO!' : lvl === 'off' ? 'off (plans only)' : lvl,
              category: 'Autonomy',
              detail: `permission mode ${autonomyLevelToPermissionMode(lvl)}`,
            })),
            theme: getEffectiveTheme(),
            out: writeInline,
            accessible: inlineAccessible,
          });
          if (lvlPicked) {
            const nextLvl = lvlPicked.id as AutonomyLevel;
            if (nextLvl === 'yolo') {
              const confirmYolo = await invokePicker({
                title: YOLO_QUESTION,
                items: [
                  { id: 'cancel', label: 'Leave the level as it is', category: 'Safe' },
                  { id: 'confirm', label: 'Switch YOLO! on', category: 'Confirm' },
                ],
                theme: getEffectiveTheme(),
                out: writeInline,
                accessible: inlineAccessible,
              });
              if (!confirmYolo || confirmYolo.id !== 'confirm') {
                writeInline('The autonomy level stays as it was.\n');
                return null;
              }
            }
            const prevAutonomy = state.activeAutonomyLevel;
            const prevMode = state.activeModeOverride;
            try {
              const res = await activeClient.call<LevelSet | null>('autonomy.set', { level: nextLvl, sessionId: state.activeSessionId });
              const appliedLvl = res?.level ?? nextLvl;
              takeLevel(appliedLvl, res?.permissionMode ?? autonomyLevelToPermissionMode(appliedLvl));
              printStatus();
              const clampedNote = appliedLvl !== nextLvl ? `. The rules of your organization don't allow ${getAutonomyLevelSpec(nextLvl).label}` : '';
              writeInline(`${ofThisChat('Autonomy', res)}: ${getAutonomyLevelSpec(appliedLvl).label}${clampedNote}${heldLevelText(appliedLvl, res)}.\n`);
            } catch (err) {
              state.activeAutonomyLevel = prevAutonomy;
              state.activeModeOverride = prevMode;
              printStatus();
              writeInline(failedLine('The autonomy level stays as it was', err));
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
            writeInline(`${PROGRAM_OVER_SSH}\n`);
            return null;
          }
          await activeClient.refreshDrivers().catch(() => {});
          const { drivers } = activeClient.getState();
          const dPicked = await invokePicker({
            title: 'Who Answers in This Chat',
            items: DRIVER_IDS.map((id) => ({
              id,
              label: programInList(drivers, id),
              category: 'Program',
              detail: id === 'native' ? 'GoodVibes answers itself, with the models of your providers' : 'Answers with its own account and models',
            })),
            theme: getEffectiveTheme(),
            out: writeInline,
            accessible: inlineAccessible,
          });
          if (dPicked) {
            await activeClient.call('session.update', { sessionId: state.activeSessionId, driverId: dPicked.id as DriverId });
            let notKept = '';
            await keepChoice(activeClient, 'drivers.default', dPicked.id).catch((err: unknown) => {
              notKept = failedLine('Only in this chat: it could not be saved for new ones', err);
            });
            printStatus();
            writeInline(`${nameOfProgram(dPicked.id)} answers from now on.\n${notKept}`);
          }
          return null;
        }
        if (picked.id === '__modal:mode') {
          const modePicked = await invokePicker({
            title: 'Permission Mode',
            items: PERMISSION_MODES.map((m) => ({
              id: m,
              label: m,
              category: 'Mode',
              detail: PERMISSION_MODE_MEANINGS[m],
            })),
            theme: getEffectiveTheme(),
            out: writeInline,
            accessible: inlineAccessible,
          });
          if (modePicked) {
            const nextMode = modePicked.id as PermissionMode;
            if (nextMode === 'yolo') {
              const confirmYolo = await invokePicker({
                title: YOLO_QUESTION,
                items: [
                  { id: 'cancel', label: 'Leave the mode as it is', category: 'Safe' },
                  { id: 'confirm', label: 'Switch YOLO! on', category: 'Confirm' },
                ],
                theme: getEffectiveTheme(),
                out: writeInline,
                accessible: inlineAccessible,
              });
              if (!confirmYolo || confirmYolo.id !== 'confirm') {
                writeInline('The permission mode stays as it was.\n');
                return null;
              }
            }
            const prevAutonomy = state.activeAutonomyLevel;
            const prevMode = state.activeModeOverride;
            try {
              const modeRes = await activeClient.call<LevelPicked & { mode?: PermissionMode } | null>('permissions.setMode', { mode: nextMode, sessionId: state.activeSessionId });
              const appliedMode = modeRes?.mode ?? nextMode;
              const appliedAutonomy = permissionModeToAutonomyLevel(appliedMode);
              takeLevel(appliedAutonomy, appliedMode);
              printStatus();
              const clampedNote = appliedMode !== nextMode ? `. The rules of your organization don't allow ${nextMode}` : '';
              writeInline(`${ofThisChat('Permission mode', modeRes)}: ${appliedMode}${clampedNote}${heldLevelText(appliedAutonomy, modeRes)}.\n`);
            } catch (err) {
              state.activeAutonomyLevel = prevAutonomy;
              state.activeModeOverride = prevMode;
              printStatus();
              writeInline(failedLine('The permission mode stays as it was', err));
            }
          }
          return null;
        }
        if (picked.id === '__modal:effort') {
          const effPicked = await invokePicker({
            title: 'Reasoning Effort',
            items: await effortItems(activeClient, activeSession()),
            whenEmpty: 'This model has no thinking levels to choose from.',
            theme: getEffectiveTheme(),
            out: writeInline,
            accessible: inlineAccessible,
          });
          if (effPicked) {
            await setSessionEffort(activeClient, activeSession(), effPicked.id);
            writeInline(`Reasoning effort: ${effPicked.id || effPicked.label}.\n`);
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
          const sessions = listedChats(activeClient.getState());
          const sPicked = await invokePicker({
            title: 'Chats',
            items: sessions.map((s) => ({ id: s.id, label: s.title, category: nameOfProgram(s.driverId), detail: `${s.id} (${stateWords(s.status)})` })),
            whenEmpty: 'There are no chats yet.',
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
              writeInline(`${PROGRAM_OVER_SSH}\n`);
              return null;
            }
            buildCmdContext().setSessionId(sPicked.id);
            printStatus();
          }
          return null;
        }
        if (picked.id === '__modal:theme') {
          const tPicked = await invokePicker({
            title: 'Themes',
            items: [
              { id: 'auto', label: 'Light or dark, as your terminal is', category: 'Theme', detail: 'auto' },
              ...getAllTuiThemes(dataDir).map((t) => ({ id: t.id, label: t.name, category: 'Theme', detail: t.id })),
            ],
            theme: getEffectiveTheme(),
            out: writeInline,
            accessible: inlineAccessible,
          });
          if (tPicked) {
            state.themeId = tPicked.id;
            let notKept = '';
            await keepChoice(activeClient, 'display.theme', tPicked.id).catch((err: unknown) => {
              notKept = failedLine('Only until you close this window: it could not be saved', err);
            });
            printStatus();
            writeInline(`Theme: ${tPicked.label}.\n${notKept}`);
          }
          return null;
        }
        if (picked.id === '__modal:modules') {
          if (parsed.sshTarget) {
            writeInline(`${MODULE_SWITCH_OVER_SSH}\n`);
            return null;
          }
          const modRes = await activeClient.call<{ modules: ListedModule[] }>('modules.list', {});
          const mPicked = await invokePicker({
            title: 'Switch a Module On or Off',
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
              writeInline(`${moduleText(targetMod)}: switched ${isOn ? 'off' : 'on'}.\n`);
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
        putInsteadOfLine(pickedAction.text);
      }
    };

    const openHistorySearchModal = async (): Promise<void> => {
      const pickedAction = await runWithModalPaused<{ kind: 'prefill' | 'execLine'; line: string } | null>(async () => {
        writeInline('\n');
        const prompts = [...liveHistory];
        const picked = await invokePicker({
          title: 'What You Wrote Before',
          ...promptsToPick(prompts),
          whenEmpty: 'You have not written anything here yet.',
          placeholder: 'Search what you wrote',
          theme: getEffectiveTheme(),
          out: writeInline,
          accessible: inlineAccessible,
        });
        if (!picked) return null;
        const cleanLine = stripAllAnsi(textOfPrompt(prompts[Number(picked.id)] ?? ''));
        if (inlineAccessible) {
          writeInline(`Selected history: ${withoutMiddle(cleanLine, 2_000, 'not shown')}\n`);
          let answer: string | null;
          do {
            writeInline('Run this line? (y/N): ');
            answer = await readAccessibleLine();
          } while (answer !== null && !answersYesNo(answer));
          if (answer !== null && isYes(answer)) return { kind: 'execLine', line: cleanLine };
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
        putInsteadOfLine(pickedAction.line);
      }
    };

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
      const { rights } = activeClient.getState();
      if (rights) {
        writeInline(`\n${limitedLine(rights)}\n`);
        safePrompt();
        return;
      }
      const curIdx = AUTONOMY_LEVELS.indexOf(getInlineAutonomyLevel());
      const nextLevel = AUTONOMY_LEVELS[(curIdx + 1) % AUTONOMY_LEVELS.length]!;
      if (nextLevel === 'yolo' && Date.now() > pendingYoloConfirmUntil) {
        pendingYoloConfirmUntil = Date.now() + 5_000;
        onePress.spend(PRESS_AGAIN_MS);
        writeInline('\nWith YOLO! you are only asked about purchases. Press Shift+Tab again within 5s to switch it on.\n');
        safePrompt();
        return;
      }
      pendingYoloConfirmUntil = 0;
      const prevAutonomy = state.activeAutonomyLevel;
      const prevMode = state.activeModeOverride;
      void activeClient.call<LevelSet | null>('autonomy.set', { level: nextLevel, sessionId: state.activeSessionId })
        .then((res) => {
          const appliedLevel = res?.level ?? nextLevel;
          takeLevel(appliedLevel, res?.permissionMode ?? autonomyLevelToPermissionMode(appliedLevel));
          const clampedNote = appliedLevel !== nextLevel ? `. The rules of your organization don't allow ${getAutonomyLevelSpec(nextLevel).label}` : '';
          writeInline(`\n${ofThisChat('Autonomy', res)}: ${getAutonomyLevelSpec(appliedLevel).label}${clampedNote}${heldLevelText(appliedLevel, res)}.\n`);
        })
        .catch((err) => {
          state.activeAutonomyLevel = prevAutonomy;
          state.activeModeOverride = prevMode;
          writeInlineErr(`\n${failedLine('The autonomy level stays as it was', err)}`);
        })
        .finally(() => {
          printStatus();
          safePrompt();
        });
    };
    /**
     * The line before the key that is pressed now. Readline takes the keys that open a menu as well: Ctrl+P brings back
     * an earlier message, and Ctrl+K deletes what stands behind the cursor.
     */
    let beforeKey: { readonly line: string; readonly cursor: number; readonly historyIndex: number | undefined } | undefined;
    // Live keypress shortcuts on interactive TTY (case-sensitive grace-windowed y/o/a/w/n approval, d for all it says, Shift+Tab w/ 2-step yolo confirm, Ctrl+K/Ctrl+P palette, Ctrl+R history, Ctrl+O/F2 fleet)
    const onKeypress = (ch: string, key?: { name?: string; shift?: boolean; ctrl?: boolean; meta?: boolean }): void => {
      if (rlClosed || modalActive || lineAsked || pastes?.isComing || !key) return;
      inlineKeypressSeq += 1;
      const myKeypressSeq = inlineKeypressSeq;
      const now = Date.now();
      const pasteRes = ch ? trackPasteFloodGuard(inlineKeyPasteGuard, now) : { dispatch: !inlineKeyPasteGuard.suspended, showHintNow: false };
      // Case-sensitive, grace-windowed, paste-burst-protected single-key approval resolution when
      // composer line is empty and no plugin prompt is awaiting input. Persistent scopes (`a`/`w`/`A`) require 2-step confirm.
      const pendingApproval = openCards().find((a) => !answersOnTheWay.has(a.id));
      if (pendingApproval && !approvalShownAtById.has(pendingApproval.id)) {
        approvalShownAtById.set(pendingApproval.id, now);
      }
      const exactCh = ch || '';
      if (rl.line === '') {
        isAnswerLeft = isSecretLeft = false;
        if (asked) asked.wasWriting = false;
      }
      /** Several of them can have come at once from a key that is held down. */
      const isOnlyThisLetter = (): boolean => rl.line === exactCh.repeat(rl.line.length);
      const isLetterAlone = /^[yoawAnd]$/.test(exactCh) && !key.ctrl && !key.meta && (!key.shift || exactCh === 'A')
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
          || pluginQuestion() !== undefined
          || pendingApproval.questions?.length
          // A capital A or an o is an answer only where the card offers it; otherwise it is text.
          || (exactCh !== 'd' && !lineAnswersCard(pendingApproval, exactCh))
        ) return false;
        // Defer resolution to a microtask so synchronous multi-character paste chunks starting with
        // `y`/`a`/`w`/`A`/`n`/`d` advance `inlineKeypressSeq` / `rl.line` / `inlineKeyPasteGuard` and cancel it.
        const candidateApproval = pendingApproval;
        queueMicrotask(() => {
          if (
            rlClosed
            || modalActive
            || (!isLater && inlineKeypressSeq !== myKeypressSeq)
            || inlineKeyPasteGuard.suspended
            || (rl.line !== '' && rl.line !== exactCh)
            || answersOnTheWay.has(candidateApproval.id)
            || openCards().every((a) => a.id !== candidateApproval.id)
          ) {
            return;
          }
          if (exactCh === 'd') {
            pendingInlineScopeConfirm = null;
            onePress.spend();
            rl.write(null, { ctrl: true, name: 'u' });
            writeInline(renderApprovalDetails(candidateApproval, getEffectiveTheme(), inlineAccessible, askedIn(candidateApproval)));
            safePrompt();
            return;
          }
          const wanted = SCOPE_OF_KEY[exactCh];
          const isOnline = exactCh === 'o';
          if (wanted && !approvalChoices(candidateApproval).includes(wanted)) {
            rl.write(null, { ctrl: true, name: 'u' });
            writeInline(`\n${unofferedApprovalText(candidateApproval, wanted)}\n`);
            safePrompt();
            return;
          }
          if (wanted && wanted !== 'once') {
            const targetScope = wanted;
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
              writeInline(`\nPress "${exactCh}" again within 5s to approve ${sanitizeDisplayText(candidateApproval.toolName)} ${scopeText(targetScope, askedIn(candidateApproval) !== undefined)} (n to deny it).\n`);
              safePrompt();
              return;
            }
          }
          const spendAgain = onePress.spend();
          const isOfOther = askedIn(candidateApproval) !== undefined;
          pendingInlineScopeConfirm = null;
          rl.write(null, { ctrl: true, name: 'u' });
          void sendAnswer(candidateApproval.id, activeClient.call<{ scope?: ApprovalScope }>('approval.resolve', {
            approvalId: candidateApproval.id,
            approved: exactCh !== 'n',
            scope: wanted ?? 'once',
            ...(isOnline ? { allowNetworkOnce: true } : {}),
          })).then((res) => {
            writeInline(`\n${exactCh === 'n' ? 'Denied' : approvedText(res?.scope, isOfOther, isOnline)}: ${sanitizeDisplayText(candidateApproval.toolName)}\n`);
            safePrompt();
          }).catch((err) => {
            writeInlineErr(`\n${failedLine("Your answer didn't arrive", err)}`);
            safePrompt();
          }).finally(spendAgain);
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
      if (key.ctrl && beforeKey && isLineEditor(rl) && ['k', 'p', 'r'].includes(key.name ?? '')) {
        takeLineOff?.();
        Object.assign(rl, beforeKey);
      }
      if (key.ctrl && (key.name === 'k' || key.name === 'p')) {
        void openCommandPaletteModal().catch((err) => {
          writeInlineErr(`\n${failedLine("That didn't work", err)}`);
          safePrompt();
        });
        return;
      }
      if (key.ctrl && key.name === 'r') {
        void openHistorySearchModal().catch((err) => {
          writeInlineErr(`\n${failedLine('What you wrote before could not be read', err)}`);
          safePrompt();
        });
        return;
      }
      if (key.name === 'tab' && key.shift) {
        if (onePress.admits('shift+tab', cycleAutonomy)) cycleAutonomy();
      } else if ((key.ctrl && key.name === 'o') || key.name === 'f2') {
        state.agentPaneOpen = !state.agentPaneOpen;
        void agentsNow(activeClient)
          .then((nodes) => {
            writeInline(`\n${renderAgentCockpitPane(state.agentPaneOpen, nodes.filter(isAtWork), { approvals: activeClient.getState().approvals, theme: getEffectiveTheme() })}`);
            safePrompt();
          })
          .catch((err: unknown) => {
            state.agentPaneOpen = !state.agentPaneOpen;
            writeInlineErr(`\n${failedLine(AGENTS_NOT_READ, err)}`);
            safePrompt();
          });
      }
    };
    if (process.stdin.isTTY && !inlineAccessible) {
      emitKeypressEvents(process.stdin, rl);
      process.stdin.prependListener('keypress', () => {
        if (isLineEditor(rl)) beforeKey = { line: rl.line, cursor: rl.cursor, historyIndex: rl.historyIndex };
      });
      process.stdin.on('keypress', onKeypress);
    }

    // Redact sensitive slash command args immediately in readline history and persist
    rl.on('history', (history) => {
      const isForChat = lineAsked?.isYesNo === true && !isYesNo(history[0] ?? '');
      if (history[0] && !isForChat && (lineAsked || isSecretLeft || secretAsked() || isPluginAnswer(history[0]))) {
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
      // A reply goes on when its chat is closed
      if (!closing.hasBegun && (cur?.status === 'running' || cur?.status === 'waiting_approval' || cur?.activeTurnId)) {
        void activeClient.call('turn.cancel', replyToStop(state.activeSessionId, cur?.activeTurnId)).catch((err: unknown) => {
          writeInlineErr(`\n${failedLine('The reply could not be stopped', err)}`);
          safePrompt();
        });
        writeInline(cur?.driverId === 'native'
          ? '\n[Stopping the reply]\n'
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

    /** The line goes back to where it was typed, and goes out as `what` with the next Enter. */
    const giveBack = (line: string, why: string, what: string): void => {
      onePress.spend(PRESS_AGAIN_MS);
      const isLost = !canPutInLine && line.trim() !== '';
      writeInline(`${why}${isLost ? ', so this was not sent' : `. Press Enter again to ${what}`}.\n`);
      safePrompt();
      if (canPutInLine && line) putInLine(line);
    };
    /** The line was not meant for the question that has come up. */
    const askAgain = (line: string): void => {
      if (asked) asked.wasWriting = false;
      giveBack(line, 'A question has just come up', 'answer it');
    };
    /** An answer to a question that is over is no message for the chat. */
    const giveBackAnswer = (line: string): void => {
      isAnswerLeft = false;
      giveBack(line, 'The question is over', 'send this to the chat');
    };
    /** The line stays where it was written, to be corrected. */
    const correctLine = (line: string): void => {
      safePrompt();
      if (canPutInLine) putInLine(line);
    };
    /** `askedThen` is the question that was open when the line was entered. A line that was entered before any was is a message. */
    const processTuiLine = async (line: string, askedThen = questionNow()): Promise<void> => {
      const question = questionNow();
      if (askedThen && question && question !== askedThen) {
        askAgain(line);
        return;
      }
      if (askedThen && !question && isTyped && line.trim() !== '') {
        giveBackAnswer(line);
        return;
      }
      const isMessage = !askedThen;
      const activePrompt = isMessage ? undefined : pluginQuestion();
      if (activePrompt) {
        if (isBesidePluginPrompt(activePrompt, line)) {
          writeInline(`${pluginPromptAgain(activePrompt)}\n`);
          await processTuiLine(line, null);
          return;
        }
        const parsedAnswer = parsePluginPromptAnswer(activePrompt, line);
        if (parsedAnswer.invalidReason) {
          writeInline(`${parsedAnswer.invalidReason}\n`);
          correctLine(line);
          return;
        }
        const { promptId } = activePrompt;
        isPluginAnswerOnTheWay = true;
        let hasFailed = false;
        try {
          const { resolved } = await activeClient.call<{ readonly resolved: boolean }>('plugins.respondPrompt', {
            promptId,
            ...(parsedAnswer.cancelled ? { cancelled: true } : { value: parsedAnswer.value, cancelled: false }),
          });
          if (resolved) {
            toldQuestion = undefined;
            writeInline(parsedAnswer.cancelled ? '[The plugin got no answer]\n' : '[The plugin has your answer]\n');
          }
        } catch (err) {
          hasFailed = true;
          writeInlineErr(failedLine("Your answer didn't arrive", err));
        }
        isPluginAnswerOnTheWay = false;
        tellPluginScreen(true);
        // The question is still there, and so is what was typed.
        if (hasFailed && pluginQuestion()?.promptId === promptId) correctLine(line);
        else safePrompt();
        return;
      }
      const card = isMessage ? undefined : openQuestionCard();
      if (card && card.id === openedCardId && line.trim() === '' && !nextQuestion(card)?.secret) {
        turnToOtherChats();
        safePrompt();
        return;
      }
      if (card) {
        const step = await answerQuestion(card, line);
        if (!step) {
          safePrompt();
          return;
        }
        if (step.kind === 'invalid') {
          writeInline(`${step.reason}\n`);
          correctLine(line);
          return;
        }
        if (step.kind === 'next') {
          writeInline(`\n${formatQuestionLines(card, nextQuestionIndex(card)).join('\n')}\n${questionHint(nextQuestion(card))}\n`);
        } else {
          try {
            await sendAnswer(card.id, activeClient.call('approval.resolve', {
              approvalId: card.id,
              approved: step.approved,
              ...(step.answers ? { answers: step.answers } : {}),
            }));
            questionProgress.delete(card.id);
            writeInline(step.approved ? '[Answer sent]\n' : '[Question declined]\n');
          } catch (err) {
            writeInlineErr(failedLine("Your answer didn't arrive", err));
            // The question is still there, and so is what was typed.
            if (openQuestionCard()?.id === card.id) {
              correctLine(line);
              return;
            }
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
      if (line.trim() === '' && turnToOtherChats()) {
        safePrompt();
        return;
      }
      linesRunning += 1;
      try {
        await runLine(line);
      } catch (err) {
        writeInlineErr(`${failureText(err)}\n`);
      } finally {
        linesRunning -= 1;
      }
      safePrompt();
    };

    let lineChain: Promise<void> = Promise.resolve();
    /** Counts up when the window has to leave its host. What was entered there before doesn't go to the chat it is in then. */
    let stay = 0;
    /** The up arrow brings the line back. With `--accessible` there is none, so all of it has to be told. */
    const tellNotSent = (line: string): void => {
      const isWhole = inlineAccessible || line.length <= 80;
      writeInline(`[Not sent: ${sanitizeDisplayText(isWhole ? line : `${firstChars(line, 80)}…`)}]\n`);
    };
    const takeLine = (line: string, askedThen: string | null | undefined, enteredIn: number): Promise<void> => {
      if (enteredIn === stay) return processTuiLine(line, askedThen);
      tellNotSent(line);
      return Promise.resolve();
    };
    const finishLoop = (): void => {
      if (loopResolved) return;
      loopResolved = true;
      unsubInlineEvents();
      stopNotingWaiting();
      stopFollowingCommits();
      stopNotingFailedModules();
      stopNotingCopiedHome();
      process.stdin.off('keypress', onKeypress);
      closing.begin();
      rl.off('SIGINT', onSigint);
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
      process.off('SIGHUP', onSighup);
      typedHistory.finish();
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
        .then(() => takeLine(next.line, next.askedThen, next.enteredIn))
        .catch((err) => {
          writeInlineErr(`${failureText(err)}\n`);
        })
        .finally(() => {
          processingAccessibleLine = false;
          sendTypedForChat();
          if (queuedAccessibleLines.length > 0 && !pendingAccessibleLineResolver) {
            drainAccessibleLines();
          } else if (rlClosed && queuedAccessibleLines.length === 0) {
            finishLoop();
          }
        });
    };
    /** Takes a line after those that were entered before it. */
    const takeInTurn = (line: string, askedThen: string | null | undefined, enteredIn = stay): void => {
      lineChain = lineChain
        .then(() => takeLine(line, askedThen, enteredIn))
        .catch((err) => {
          writeInlineErr(`${failureText(err)}\n`);
          safePrompt();
        });
    };
    goOnInNewChat = () => {
      if (rlClosed) return;
      lineChain = lineChain
        .then(() => runLine('/new'))
        .catch((err: unknown) => writeInlineErr(`${failureText(err)}\n`))
        .then(safePrompt);
    };
    /** With `--accessible` a command reads its answers from the lines that wait, so these come only after it. */
    const sendTypedForChat = (): void => {
      const lines = typedForChat.splice(0);
      if (inlineAccessible) {
        if (isLineShown) for (const { line } of lines) typedHistory.add(line);
        queuedAccessibleLines.unshift(...lines.map((typed) => ({ ...typed, askedThen: null })));
      } else {
        for (const { line, enteredIn } of lines) takeInTurn(line, null, enteredIn);
      }
    };
    /** An answer the agent waits for. */
    const isAnswer = (line: string): boolean => {
      const text = line.trim();
      if (pluginQuestion()) return isPluginAnswer(line);
      return openQuestionCard() !== undefined
        || (text === '' && wantedSecret() !== undefined)
        || openCards().some((card) => lineAnswersCard(card, text));
    };
    /** Takes a line after those that were entered before it, also when a command still runs. */
    const queueLine = (line: string, askedThen: string | null | undefined): void => {
      if (!inlineAccessible) {
        takeInTurn(line, askedThen);
        return;
      }
      // Readline tells nothing of its history where the terminal edits the lines itself.
      if (isLineShown && !secretAsked() && !isPluginAnswer(line)) typedHistory.add(line);
      queuedAccessibleLines.push({ line, askedThen, enteredIn: stay });
      drainAccessibleLines();
    };
    let answers: Promise<void> = Promise.resolve();
    /** Only what the agent or a plugin waits for doesn't wait for a command that runs: it may be the command that asks. */
    const isTakenBesideCommand = (line: string, askedThen: string | null | undefined): boolean => {
      if ((!shellCommand && linesRunning === 0) || !isTyped) return false;
      if (isAnswer(line)) {
        answers = answers.then(() => processTuiLine(line, askedThen)).catch((err: unknown) => {
          writeInlineErr(`${failureText(err)}\n`);
        });
        return true;
      }
      const pluginPrompt = pluginQuestion();
      if (pluginPrompt) {
        writeInline(`${pluginPromptAgain(pluginPrompt)}\n`);
        queueLine(line, null);
        safePrompt();
        return true;
      }
      if (shellCommand && line.trim()) writeInline('[This waits until the command has ended.]\n');
      return false;
    };
    rl.on('line', (typed) => {
      if (hasTerminalEnded) return;
      isAtLineStart = true;
      isPromptLast = false;
      isLineDrawn = false;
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
      if (isSecretLeft) {
        isAnswerLeft = isSecretLeft = false;
        writeInline('The question is over, so this was not sent.\n');
        safePrompt();
        return;
      }
      // What comes from a file is written for the questions to come.
      const askedThen = isTyped ? questionNow() : undefined;
      if (isTyped && asked && (asked.wasWriting || (line.trim() === '' && Date.now() - asked.at < JUST_SHOWN_MS))) {
        askAgain(line);
        return;
      }
      if (isAnswerLeft && !askedThen && line.trim() !== '') {
        giveBackAnswer(line);
        return;
      }
      if (!isTakenBesideCommand(line, askedThen)) queueLine(line, askedThen);
    });
    rl.on('close', () => {
      rlClosed = true;
      linesTogether?.drop();
      lineAsked?.take(undefined);
      // The hidden field of `--accessible` reads by itself.
      if (typedSecret) runningCommand?.abort();
      if (isTyped) {
        leave();
        closing.begin();
        void closing.stopped.then(finishLoop);
      }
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
    /**
     * Takes what was not entered yet out of the line: it was for a chat of the host that is left. It is kept as what was
     * entered is, unless it may be the answer to a question for a secret, which was typed hidden.
     */
    const takeBegun = (): string => {
      const mayBeSecret = lineAsked?.isHidden === true || isAnswerLeft || (asked?.isSecret === true && !asked.wasWriting);
      const begun = inlineAccessible ? [linesTogether?.takeWaiting(), longLines?.takeLine()].filter(Boolean).join('\n') : rl.line;
      if (!inlineAccessible && begun) for (const name of ['e', 'u']) rl.write(null, { ctrl: true, name });
      if (mayBeSecret || begun.trim() === '') return '';
      const line = pastes?.unfold(begun) ?? begun;
      if (isLineEditor(rl)) rl.history?.unshift(redactCommandLineForHistory(begun, slashMap));
      typedHistory.add(line);
      return line;
    };
    /** What was entered on the host that is left isn't sent any more. */
    const leaveHost = async (): Promise<void> => {
      stay += 1;
      lineAsked?.take(undefined);
      await lineChain;
      const { host } = await switchInteractiveHost('local', enterHost);
      stay += 1;
      if (rlClosed) return;
      writeInline(`You are on ${sanitizeDisplayText(host.label)} (${formatRouteTierBadge(host.routeTier)}) now.\n`);
      printStatus();
    };
    input.onRemovedByHost(({ said, wasOpen, wasAsked, canGoBack, isForgotten }) => {
      const say = (text: string): void => {
        if (rlClosed) return;
        writeInlineErr(text);
        safePrompt();
      };
      isForgotten.catch((err: unknown) => say(failedLine('The key to it could not be deleted', err)));
      if (!(wasOpen || wasAsked) || rlClosed) return;
      const begun = canGoBack ? takeBegun() : '';
      writeInline(`\n${said}\n`);
      if (begun) tellNotSent(begun);
      if (canGoBack) lineChain = leaveHost().catch((err: unknown) => say(`${failureText(err)}\n`)).then(safePrompt);
      else safePrompt();
    });
    if (parsed.screen) {
      lineChain = openInlineWorkspaceSummary(parsed.screen)
        .catch((err: unknown) => writeInlineErr(`${failureText(err)}\n`))
        .then(safePrompt);
    } else {
      safePrompt();
    }
    if (input.typedLines) {
      const { messages, pasted } = input.typedLines;
      typedForChat.push(...messages.map((line) => ({ line, enteredIn: stay })));
      sendTypedForChat();
      drainAccessibleLines();
      if (pasted && linesTogether) linesTogether.keep(pasted);
      else if (pasted) putInLine(pasted);
    }
    if (input.onOpen) {
      let isUsed = Boolean(parsed.prompt?.trim());
      const typed: NodeJS.ReadableStream = options.stdin ?? process.stdin;
      typed.once(longLines ? 'typed' : 'data', () => { isUsed = true; });
      input.onOpen({
        // A terminal that edits the line itself has it until it is sent, so nobody knows here whether there is one.
        isUsed: () => isUsed || !canPutInLine || longLines?.isEmpty === false || rlClosed,
        say: (text) => {
          if (rlClosed) return;
          writeInline(`${text}\n`);
          safePrompt();
        },
        // That has been sent before this mode asks for a line.
        sendPrompt: () => {},
        enter: (go) => {
          const { host: { host }, id, modeOverride, autonomyLevel, said } = go();
          void enterHost(id);
          state.activeModeOverride = modeOverride;
          state.activeAutonomyLevel = autonomyLevel;
          void activeClient.loadSessionDetail(id).catch((err: unknown) => {
            writeInlineErr(`\n${failedLine('This chat could not be read', err)}`);
            safePrompt();
          });
          writeInline(`Now on ${sanitizeDisplayText(host.label)} (${formatRouteTierBadge(host.routeTier)})\n${said && `${said}\n`}`);
          printStatus();
          safePrompt();
        },
        howToChoose: 'Choose it with /hosts.',
      });
    }
  });
  return 0;
}
