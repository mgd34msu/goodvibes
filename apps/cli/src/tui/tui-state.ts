import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  agentsStartedBy,
  approvalsIn,
  cardsOfOtherChats,
  asKnownHere,
  askedElsewhereLine,
  backgroundWorkLine,
  elsewhereLine,
  endingLine,
  formatRunning,
  isOfService,
  isSameDay,
  isStopping,
  keptOfDeleted,
  modeOfChat,
  PluginRows,
  replyToStop,
  stopWaitingLabel,
  suggestedNextMessage,
  waitingLine,
  waitingWork,
  waitText,
  whyNotDone,
  type GoodVibesClient,
  type MailOnServer,
  type MessageHere,
  type ModelLists,
  type SessionSuspensionSummary,
} from '@goodvibes/client-runtime';
import type { TypedHost } from '@goodvibes/client-runtime/hosts';
import { failedAtTheEnd } from '@goodvibes/client-runtime/turn-failure';
import { UsageActivities, UsageHistories, type UsageMachine } from '@goodvibes/client-runtime/usage-history';
import {
  autonomyLevelToPermissionMode,
  codeBlocks,
  costText,
  endWord,
  MAX_SESSION_NOTE_CHARS,
  firstChars,
  isWrittenByUser,
  newestAsked,
  partsOf,
  partTexts,
  permissionModeToAutonomyLevel,
  sentParts,
  shownMessage,
  type AgentRunRecord,
  type ApprovalRecord,
  type AttachmentRecord,
  type AutonomyLevel,
  type CommitRun,
  type CommitState,
  type MessageRecord,
  type NextMessageSuggestion,
  type PermissionMode,
  type PinnedModels,
  type PluginQuestion,
  type ProgramServerRef,
  type HooksThatCannotRun,
  type RunningHook,
  type SessionNote,
  type SessionRecord,
} from '@goodvibes/contracts';
import { realPath } from '@goodvibes/sandbox';
import {
  loadSavedHostProfiles,
  type CliHostsListResult,
  type CliHostSummary,
  type CliHostSwitchResult,
  type RemovalByHost,
} from '../cli-hosts.ts';
import { redactCommandLineForHistory } from '../commands.ts';
import type {
  ResourceInspectorModalKind,
  SlashCommandContext,
  SlashCommandDef,
  WorkspaceModalKind,
  WorkspaceModalOptions,
} from '../commands.ts';
import type { Closing } from '../shutdown-sequence.ts';
import type { RenderedPluginPanelData } from '../plugin-command.ts';
import { programOf } from '../program-models.ts';
import { formatPluginPromptLines, pluginQuestionOver, type QuestionProgress } from '../plugin-ui-events.ts';
import type { EarlierPrompt } from '../prompt-history.ts';
import {
  arrivedMessages, rememberUnanswered, unansweredMessages, type FilesOnTheWay, type MessageHooks, type UnansweredMessage,
} from '../send-message.ts';
import { folderOfSession, folderOfSessionHere } from '../session-folder.ts';
import { withItNotice } from '../tui-helpers.ts';
import type { TakenBackMessage } from '../undone-messages.ts';
import type { CommandView, RunningCommand } from '../shell-command-runner.ts';
import { sanitizeDisplayText, sanitizeStyledAnsi, stripDangerousAnsi, withLinesAsTheyEnded } from './ansi-sanitize.ts';
import { probeTermCaps, type Line } from './cell-grid.ts';
import {
  ComposerBuffer, createPasteBurstGuard, isSamePaste, joinDrafts, unfoldPastes, withoutMessage, withTokens, type ComposerDraft, type PasteBlock,
} from './composer.ts';
import { withoutImages } from './draft-images.ts';
import {
  TerminalInputDecoder,
  TuiCompositor,
  userMessageRows,
  type CompositorModalState,
  type CompositorSearchState,
  type RunningKey,
  type ScreenFrame,
} from './compositor.ts';
import type { ContextUse } from './context-usage.ts';
import { AssistantHere } from './assistant-state.ts';
import { asideRows, type Aside } from './assistant-rows.ts';
import { DateReminders } from './date-reminders.ts';
import { EnteredLines, type EnteredLine } from './input-line-queue.ts';
import { messageFileRows } from './file-rows.ts';
import type { FileSearch } from './file-search.ts';
import { failedReplyRows } from './failure-card.ts';
import type { FolderInGit } from './git-changes.ts';
import { guideOfChat } from './model-guide.ts';
import type { CanAnswer } from '@goodvibes/client-runtime';
import { NO_MODEL_YET } from '@goodvibes/contracts';
import { bringNear, farReply, FarReply, hasProblem, placeReplies, SCREENS_AROUND, type FarLook } from './offscreen-replies.ts';
import type { FoundInMessages } from './session-list.ts';
import type { FrameSchedulerOptions, RenderPriority } from './frame-scheduler.ts';
import { KeybindingsManager } from './keybindings.ts';
import { forgetKept, keptOfChats, openKeptChats, type KeptChats } from './chat-drafts.ts';
import type { EnteredMessage, UnsentText } from './live-draft.ts';
import type { EditedMcpServer, McpForm } from './mcp-form.ts';
import { keyOfAction } from './modal-key-contexts.ts';
import { howToChoose, offeredRows, type OfferedLook } from './action-rows.ts';
import { JUST_SHOWN_MS, OnePress, RowsOnScreen } from './keypress-guard.ts';
import { browserRows, browserStepRows, OpenBrowsers } from './agent-browser-pages.ts';
import type {
  ChangedFileEntry,
  ChangesViewScope,
  CompactionHistoryEntry,
  DriverModalEntry,
  ExposureEntry,
  HostField,
  HostModalEntry,
  McpWorkspaceServerEntry,
  ModelCatalogEntry,
  ModelCategoryFilter,
  ModelGroupBy,
  ModuleModalEntry,
  NeverRunEntry,
  OnboardingField,
  OnboardingTopic,
  PermissionRuleEntry,
  PermissionsTab,
  PluginBundleSummaryEntry,
  PluginConfirmAction,
  PluginModalEntry,
  PluginPanelModalEntry,
  ProviderFilterTab,
  ProviderModalEntry,
  ProviderOAuthModalState,
  ProgramSignInView,
  ResourceInspectorItem,
  ChatScreen,
  SessionModalEntry,
  SettingsModalEntry,
  SubscriptionAuthKind,
} from './modals.ts';
import type { ConnectionScreen } from './connections.ts';
import type { ImportScreen } from './modals/import-conversations.ts';
import type { Mail, MailScreen } from './modals/mail.ts';
import type { PagedRows } from './paged-list.ts';
import type { PluginLogView } from './modals/plugin-log.ts';
import type { PanelReach, PluginStatusRow } from './modals/plugins-panels.ts';
import type { DecisionModelState } from './modals/settings.ts';
import type { UsageScreen } from './modals/usage.ts';
import type { PickerItem } from './palette.ts';
import {
  createBracketedPasteTrackerState,
  type BracketedPasteTrackerState,
  type TerminalPalette,
} from './palette-probe.ts';
import type { ChannelScreen } from './channel-screen.ts';
import type { ContractChangeScreen } from './contract-change.ts';
import type { PagesModal } from './pages.ts';
import type { ProgramAccountsScreen } from './program-accounts.ts';
import type { MarkdownRow } from './markdown-table.ts';
import { LongMarkdown } from './large-markdown.ts';
import { StreamingMarkdownRenderer } from './renderer.ts';
import { isRowGroup, type GroupLink, type RowGroup, type SelectedLook } from './row-group.ts';
import type { BlockStart } from './transcript-rows.ts';
import { BookmarkStore, movedPoint, SelectionManager, type ClipboardContent } from './selection-clipboard.ts';
import { signColumnsKey } from './sign-columns.ts';
import { SyntaxHighlighter } from './syntax-highlighter.ts';
import { isLongText, textGroups } from './text-chunks.ts';
import { ansiWrap, getThemeTokens, type TuiThemePalette } from './themes.ts';
import { linkBlock, selectTextRow, textRowBlock } from './tree-row.ts';
import { waitingCall, type AgentWork, type ReplyLook } from './reply-events.ts';
import type { TextOnItsWay } from './tool-outputs.ts';
import { countOf } from '@goodvibes/client-runtime/tool-call-text';
import { createTurnTree, forgetRows, paintTurnTree, updateTurnTree, type TurnTree, type TurnTreePaintContext } from './turn-tree.ts';
import {
  detectLaneGlyphMode,
  LANE_GLYPHS,
  WorkTreeFocusController,
  type PaintedWorkTreeBlock,
  type SessionView,
  type TreeRow,
} from './work-tree.ts';
import { isLine, markdownToTranscriptRow, type TranscriptRow } from './wrap-cache.ts';

export type { WorkspaceModalKind } from '../commands.ts';

export type ActiveWorkspaceModal =
  | ProgramAccountsScreen
  | ConnectionScreen
  | ChannelScreen
  | PagesModal
  | ContractChangeScreen
  | {
      readonly kind: 'context';
      readonly sessionId?: string | undefined;
      scrollBack: number;
    }
  | {
      readonly kind: 'compaction';
      readonly sessionId?: string | undefined;
      entries: readonly CompactionHistoryEntry[];
      /** Why the list could not be loaded. The other screens have the same. */
      problem?: string | undefined;
      selectedIndex: number;
    }
  | {
      readonly kind: 'changes';
      scope: ChangesViewScope;
      files: ChangedFileEntry[];
      /** The files marked as reviewed in the scopes that were left. */
      reviewedIn?: Partial<Record<ChangesViewScope, readonly ChangedFileEntry[]>> | undefined;
      /** The last commits, once they are known. */
      recentCommits?: readonly string[] | undefined;
      selectedIndex: number;
      diffScrollOffset: number;
      commentMode: boolean;
      /** What was typed about the file at `commentPath`. It is still there after Esc, as the commit message is. */
      commentDraft: string;
      commentPath?: string | undefined;
      commitMode: boolean;
      commitDraft: string;
      /** The hooks of this repository, and whether they run. */
      commitState?: CommitState | undefined;
      /** The commit that is being made. */
      commitRun?: CommitRun | undefined;
      /** What the hooks or Git printed about the last commit, until another file is looked at. */
      commitReport?: readonly string[] | undefined;
      isLoading?: boolean | undefined;
      /** Nothing was changed in the folder at all, whatever the view. */
      isClean?: boolean | undefined;
      /** Why the changes could not be read. */
      problem?: string | undefined;
      statusNotice?: string | undefined;
    }
  | {
      readonly kind: 'bookmarks';
      query: string;
      selectedIndex: number;
    }
  | {
      readonly kind: 'mcp';
      mode: 'browse' | 'form' | 'sign-in';
      codeDraft: string;
      programSignIn?: ProgramSignInView | undefined;
      servers: McpWorkspaceServerEntry[];
      /** Why the servers could not be read the last time. */
      problem?: string | undefined;
      query: string;
      selectedIndex: number;
      confirmRemoveId?: string | undefined;
      /** The server in the form; none while a new one is filled in. */
      editing?: EditedMcpServer | undefined;
      /** The place of the field in `mcpFormFields`. */
      formField: number;
      form: McpForm;
      statusNotice?: string | undefined;
    }
  | {
      readonly kind: 'model';
      readonly sessionId?: string | undefined;
      /** Chosen for new chats and agents, not for a chat. */
      readonly isForNew?: boolean | undefined;
      /** With which they begin until another one is chosen. */
      readonly modelOfNew?: string | undefined;
      models: readonly ModelCatalogEntry[];
      /** Those that are pinned and those chosen last. They have their places in `models`. */
      places?: PinnedModels | undefined;
      providerNames: Readonly<Record<string, string>>;
      selectedProvider: string | null;
      query: string;
      categoryFilter: ModelCategoryFilter;
      availableOnly: boolean;
      groupBy: ModelGroupBy;
      selectedIndex: number;
      refreshing: boolean;
      statusNotice?: string | undefined;
      /** Where the models are from, and which lists are missing. */
      lists: ModelLists;
      loadTicket: number;
    }
  | {
      readonly kind: 'providers';
      providers: ProviderModalEntry[];
      problem?: string | undefined;
      query: string;
      filter: ProviderFilterTab;
      selectedIndex: number;
      mode: 'browse' | 'set-key' | 'oauth-pending' | 'sign-in';
      keyDraft: string;
      codeDraft: string;
      setKeyTarget?: { readonly id: string; readonly displayName: string; readonly apiKeyEnv?: string | undefined } | undefined;
      oauthInfo?: ProviderOAuthModalState | undefined;
      programSignIn?: ProgramSignInView | undefined;
      showsEmail?: boolean | undefined;
      refreshing: boolean;
      statusNotice?: string | undefined;
      loadTicket: number;
    }
  | {
      readonly kind: 'drivers';
      readonly sessionId?: string | undefined;
      drivers: DriverModalEntry[];
      problem?: string | undefined;
      selectedIndex: number;
      statusNotice?: string | undefined;
    }
  | {
      /** An MCP server of a program's own settings that needs a sign-in. */
      readonly kind: 'program-server';
      readonly sessionId: string;
      readonly server: ProgramServerRef;
      selectedIndex: number;
      mode: 'browse' | 'sign-in';
      codeDraft: string;
      programSignIn?: ProgramSignInView | undefined;
      /** The id of the sign-in to it that runs on another device. */
      signInElsewhere?: string | undefined;
      statusNotice?: string | undefined;
    }
  | {
      readonly kind: 'permissions';
      readonly sessionId?: string | undefined;
      tab: PermissionsTab;
      rules: PermissionRuleEntry[];
      neverRun: NeverRunEntry[];
      exposures: ExposureEntry[];
      problems: Partial<Record<PermissionsTab, string | undefined>>;
      selectedIndex: number;
      addingNeverRun: boolean;
      neverRunDraft: string;
      statusNotice?: string | undefined;
    }
  | {
      readonly kind: 'inspector';
      readonly resourceKind: ResourceInspectorModalKind;
      readonly sessionId?: string | undefined;
      title: string;
      subtitle?: string | undefined;
      emptyMessage: string;
      primaryHint?: string | undefined;
      deleteHint?: string | undefined;
      /** This connection can't make a new one. */
      isOnlyShown?: boolean | undefined;
      items: ResourceInspectorItem[];
      /** In the list of hooks. */
      runningHooks?: readonly RunningHook[] | undefined;
      hooksThatCannotRun?: readonly HooksThatCannotRun[] | undefined;
      query: string;
      /** What the daemon found for a query, best match first, as far as it is read. */
      found?: { readonly query: string; readonly items: readonly ResourceInspectorItem[]; readonly total: number } | undefined;
      selectedIndex: number;
      /** The person has moved the selection or typed in the filter. */
      isTouched?: boolean | undefined;
      /** Since when another item stands under the selection, when the person didn't put it there. */
      cameUnderAt?: number | undefined;
      /** The entry the person just made. It is selected as soon as the list has it. */
      justMade?: string | undefined;
      /** The selected item is open to be read whole, from this row on. */
      readFrom?: number | undefined;
      statusNotice?: string | undefined;
    }
  | {
      readonly kind: 'setup';
      readonly sessionId?: string | undefined;
      topicIndex: number;
      selectedIndex: number;
      fieldsByTopic: Record<OnboardingTopic, OnboardingField[]>;
      /** The models the program in the Session Harness field can run, once they are known. */
      modelNames?: { readonly driverId: string; readonly names: readonly string[] } | undefined;
      pendingYoloConfirm?: boolean | undefined;
    }
  | {
      readonly kind: 'settings';
      readonly sessionId?: string | undefined;
      entries: SettingsModalEntry[];
      query: string;
      selectedIndex: number;
      topicIndex: number;
      focusRegion: 'topics' | 'rows';
      statusNotice?: string | undefined;
      pendingYoloConfirm?: boolean | undefined;
      providers?: ReadonlyArray<{ readonly id: string; readonly configured: boolean }> | undefined;
      mcpServerCount?: number | undefined;
      modulesEnabled?: number | undefined;
      modulesTotal?: number | undefined;
    }
  | {
      readonly kind: 'autonomy';
      selectedIndex: number;
      confirmingYolo: boolean;
    }
  | {
      readonly kind: 'theme';
      themes: readonly TuiThemePalette[];
      originalThemeId: string;
      selectedIndex: number;
    }
  | {
      readonly kind: 'sessions';
      sessions: SessionModalEntry[];
      /** The archived ones are shown instead of the others. */
      isArchive?: boolean | undefined;
      /** What the rows above the chats lead to. */
      screens: readonly ChatScreen[];
      query: string;
      selectedIndex: number;
      /** The chats whose messages hold the words of the search. */
      found?: FoundInMessages | undefined;
    }
  | ImportScreen
  | {
      readonly kind: 'modules';
      modules: ModuleModalEntry[];
      problem?: string | undefined;
      query: string;
      selectedIndex: number;
      statusNotice?: string | undefined;
    }
  | {
      readonly kind: 'plugins';
      plugins: PluginModalEntry[];
      bundles: PluginBundleSummaryEntry[];
      query: string;
      selectedIndex: number;
      confirmAction?: PluginConfirmAction | undefined;
      statusNotice?: string | undefined;
      /** Of the selected row, or of the one whose log is open. */
      log?: PluginLogView | undefined;
    }
  | {
      readonly kind: 'panels';
      /** The chat it was opened over. The pages work in its folder. */
      readonly sessionId: string;
      panels: PluginPanelModalEntry[];
      selectedPanelIndex: number;
      renderedPanel: RenderedPluginPanelData | null;
      /** Which one that is. */
      renderedKey?: string | undefined;
      /** Counts what was asked for: only the last answer is shown. */
      asked?: number | undefined;
      loading: boolean;
      error?: string | undefined;
      scrollOffset: number;
      /** Where the last drawing of the panel ended. */
      reach?: PanelReach | undefined;
      /** The panel whose next rows are on their way. */
      isReadingOnIn?: RenderedPluginPanelData | undefined;
      selectedActionIndex: number;
      activeTabId?: string | undefined;
      formEditing: boolean;
      formValues: Record<string, string | boolean>;
      /** A button that the plugin calls dangerous was pressed, and it is asked whether it is meant. */
      pressedDanger?: { readonly panelKey: string; readonly actionId: string; readonly label: string } | undefined;
      statusNotice?: string | undefined;
    }
  | {
      readonly kind: 'hosts';
      mode: 'browse' | 'form';
      hosts: HostModalEntry[];
      query: string;
      selectedIndex: number;
      confirmRemoveId?: string | undefined;
      statusNotice?: string | undefined;
      powerSummary?: string | undefined;
      formField: HostField;
      form: TypedHost;
      /** What was typed for a new host, while the form holds a saved one. */
      newHost?: TypedHost | undefined;
      /** The user wanted to go on with the host in the form, and does as soon as this computer is paired with it. */
      isWanted?: boolean | undefined;
      /** Runs while the form is being saved, which leaving it ends. */
      saving?: AbortController | undefined;
    }
  | (MailScreen & {
      readonly kind: 'mail';
      mails: PagedRows<Mail, readonly MailOnServer[]>;
      /** Goes up when something on it changes, which draws it again. */
      change: number;
      /** New mail is being fetched from the accounts. */
      isSyncing: boolean;
      readonly filesOnTheWay: Set<string>;
      /** Shows again what it was opened from. */
      readonly goBack: (() => void) | undefined;
    })
  | (UsageScreen & {
      readonly kind: 'usage';
      /** Goes up when something on it changes, which draws it again. */
      change: number;
    });

export function isSessionScopedWorkspaceModal(wm: ActiveWorkspaceModal | null): boolean {
  if (!wm) return false;
  switch (wm.kind) {
    case 'permissions':
    case 'compaction':
    case 'context':
    case 'model':
    case 'drivers':
    case 'program-server':
    case 'settings':
    case 'setup':
    case 'sessions':
      return true;
    case 'inspector':
      return wm.resourceKind === 'checkpoints';
    default:
      return false;
  }
}

/** What stands under a reply that has ended. */
interface ReplyEnd {
  readonly usage?: MessageRecord['usage'];
  readonly word: ReturnType<typeof endWord>;
  readonly error?: string | undefined;
}

/** What is known of a message sent from here: what went out, and then its id. */
export interface SentPrompt {
  content?: string | undefined;
  messageId?: string | undefined;
}

export type TranscriptBlock =
  /** Text as it was shown; with a `replyId`, what has arrived so far of a reply that is all text. */
  | {
    readonly kind: 'lines';
    readonly lines: readonly TranscriptRow[];
    renderedCount: number;
    readonly replyId?: string | undefined;
    /** The command that is still writing this. */
    readonly command?: RunningCommand | undefined;
    /** The note of the session that says this. */
    readonly noteId?: string | undefined;
  }
  /** A message of the user's; with `sent`, one the session does not have yet. */
  | {
    readonly kind: 'card';
    /** The message, once the session has it. */
    readonly messageId?: string | undefined;
    readonly text: string;
    /** Which texts of files and outputs of commands it came with. */
    readonly withIt: string;
    /** The message, when it has files to open or save. */
    readonly withFiles?: MessageRecord | undefined;
    readonly sent?: SentPrompt | undefined;
    renderedCount: number;
    /** The rows of the text, and what they were made for. */
    drawn?: { readonly look: string; readonly rows: readonly TranscriptRow[] } | undefined;
  }
  /** The text of a reply that is all text; of a long one also while it is being written. Its rows are drawn when they come on the screen. */
  | {
    readonly kind: 'markdown';
    source: string;
    renderedCount: number;
    readonly replyId: string;
    long?: LongMarkdown | undefined;
    /** The reply as it is now, until its text is read for the next frame. */
    newest?: MessageRecord | undefined;
    /** When more of it is read, once that takes long. */
    readsAgainAt?: number | undefined;
  }
  /** A reply that did more than write: its rows are painted at render time, so it holds none of `transcriptLines`. */
  | { readonly kind: 'tree'; readonly tree: TurnTree; renderedCount: 0 }
  /** What stands above a message in the chat of the assistant, or in its place. */
  | { readonly kind: 'aside'; readonly aside: Aside; renderedCount: number }
  | { readonly kind: 'end'; readonly endOf: string; readonly end: ReplyEnd; renderedCount: number };

export interface FullScreenTuiController {
  readonly getLastFrame: () => ScreenFrame | null;
  readonly feedInput: (raw: string) => void;
  readonly openWorkspaceModal: (kind: WorkspaceModalKind, opts?: WorkspaceModalOptions) => Promise<void>;
  readonly exit: () => void;
}

/** Another host, and the chat that is shown there. */
export interface ChatOnHost {
  readonly host: CliHostSwitchResult;
  readonly id: string;
  readonly modeOverride: PermissionMode | undefined;
  readonly autonomyLevel: AutonomyLevel | undefined;
  /** What the host said when the chat was opened. */
  readonly said: string;
}

/** What a window can do that has just opened, before somebody uses it. */
export interface OpenedWindow {
  /** Something was typed, sent, opened or chosen in it, or it is closed. */
  readonly isUsed: () => boolean;
  readonly say: (text: string) => void;
  /** Sends the message from the command line that is still in the input as it was. */
  readonly sendPrompt: () => void;
  /** Has the window go to another host. It shows its name and its chat at the same time, and none of the lines that were said here. */
  readonly enter: (go: () => ChatOnHost) => void;
  /** Where a person chooses another host in it. */
  readonly howToChoose: string;
}

export interface PluginSlashCommandEntry {
  readonly name: string;
  readonly summary: string;
  readonly pluginId?: string | undefined;
}

export interface FullScreenTuiDeps {
  readonly client: GoodVibesClient;
  readonly cwd: string;
  readonly dataDir: string;
  readonly cliVersion: string;
  readonly initialSession: SessionRecord;
  readonly initialAgentPaneOpen: boolean;
  readonly initialScreen?: WorkspaceModalKind | undefined;
  readonly initialThemeId: string;
  readonly initialModeOverride: PermissionMode | undefined;
  readonly initialAutonomyLevel?: AutonomyLevel | undefined;
  readonly noColor: boolean;
  readonly quiet: boolean;
  readonly verbose: boolean;
  readonly sshActive?: boolean | undefined;
  /** How many tools the agent of the chat has; nothing when that could not be read. */
  readonly toolCount: number | undefined;
  readonly lastSessionId?: string | undefined;
  readonly initialHistory: readonly EarlierPrompt[];
  readonly commands: readonly SlashCommandDef[];
  readonly slashMap: ReadonlyMap<string, SlashCommandDef>;
  readonly initialPluginCommands?: readonly PluginSlashCommandEntry[] | undefined;
  readonly getEffectiveTheme: (themeId: string, probedMode?: 'light' | 'dark') => TuiThemePalette;
  readonly executeLine: (
    line: string,
    io: {
      /** Show text in the transcript, and keep it with the session. */
      readonly out: (s: string) => void;
      readonly errOut: (s: string) => void;
      /** The line goes out as a message, and then again with the id the message got. */
      readonly onSend?: ((content: string, messageId?: string) => void) | undefined;
      readonly messageHooks: MessageHooks;
      /** Keeps a message that was taken out of the chat of this line, to be sent again, until it has arrived. */
      readonly holdMessage: (message: TakenBackMessage) => MessageHooks;
      /** Runs what changes which messages the chat shows, when the line says so itself. */
      readonly sayingItself: <T>(change: () => Promise<T>) => Promise<T>;
      readonly commandView: CommandView;
      readonly getSessionId: () => string;
      readonly setSessionId: (id: string) => void;
      readonly getThemeId: () => string;
      readonly getTheme: () => TuiThemePalette;
      readonly setThemeId: (id: string) => void;
      readonly getModeOverride: () => PermissionMode | undefined;
      readonly setModeOverride: (m: PermissionMode | undefined) => void;
      readonly setAutonomyLevel: (lvl: AutonomyLevel, m?: PermissionMode) => void;
      readonly getAgentPaneOpen: () => boolean;
      readonly setAgentPaneOpen: (v: boolean) => void;
      readonly clearTranscript: () => void;
      readonly openPalette: () => Promise<void>;
      readonly openWorkspaceModal: (kind: WorkspaceModalKind, opts?: WorkspaceModalOptions) => Promise<void>;
      readonly confirmAction: (title: string, detail?: string) => Promise<boolean>;
      readonly getApprovalShownAt?: ((approvalId: string) => number | undefined) | undefined;
      readonly getVisibleApprovalId?: (() => string | undefined) | undefined;
      /** The card that a letter answers. */
      readonly getCard: () => ApprovalRecord | undefined;
      readonly refreshTools?: (() => Promise<void>) | undefined;
      readonly resetHostState?: (() => void) | undefined;
      readonly exitTui: () => void;
      /** Ends when the app is closed, whatever runs. */
      readonly untilClosed: Promise<void>;
    },
    attachments?: readonly AttachmentRecord[],
  ) => Promise<void>;
  /** Replaces the OS clipboard as what a paste key reads. */
  readonly readClipboard?: (() => Promise<ClipboardContent>) | undefined;
  /** Replaces the desktop as what opens a file; false when nothing could. */
  readonly openFile?: ((path: string) => boolean) | undefined;
  readonly initialPrompt?: string | undefined;
  /** Told what the window can do as long as nobody uses it. `initialPrompt` waits in the input then until it is sent from there. */
  readonly onOpen?: ((window: OpenedWindow) => void) | undefined;
  /** What was typed while the program started. */
  readonly typedAhead?: string | undefined;
  /** Said once in the open chat; it isn't kept with the session. */
  readonly startNote?: string | undefined;
  readonly onSessionChanged?: ((id: string) => void) | undefined;
  readonly onModeOverrideChanged?: ((mode: PermissionMode | undefined) => void) | undefined;
  readonly onAutonomyLevelChanged?: ((level: AutonomyLevel | undefined) => void) | undefined;
  readonly getActiveHostSummary?: (() => CliHostSummary | undefined) | undefined;
  readonly listHosts?: (() => Promise<CliHostsListResult>) | undefined;
  readonly switchHost?: ((target: string) => Promise<CliHostSwitchResult>) | undefined;
  /** To be told when another host has removed this computer. */
  readonly onRemovedByHost?: ((listener: (removal: RemovalByHost) => void) => void) | undefined;
  /** Every machine whose usage can be shown; without it only the one the terminal works on. */
  readonly usageMachines?: (() => readonly UsageMachine[]) | undefined;
  readonly buildCmdContext?: (() => SlashCommandContext) | undefined;
  /** Goes on after the app until whoever started it has tidied up. Without it the end of the app is the end. */
  readonly closing?: Closing | undefined;
  /** Optional testable I/O hooks (defaulting to `process.stdout`/`process.stdin`). */
  readonly writeStdout?: ((ansi: string) => void) | undefined;
  readonly getSize?: (() => { readonly cols: number; readonly rows: number }) | undefined;
  readonly subscribeStdin?: ((listener: (chunk: string) => void) => () => void) | undefined;
  readonly paletteProbeTimeoutMs?: number | undefined;
  readonly onReadyController?: ((ctrl: FullScreenTuiController) => void) | undefined;
  /** When `true`, flush renders synchronously (default for injectable test harnesses); `false` enables 16ms 60fps coalescing in live TTYs. */
  readonly syncRender?: boolean | undefined;
  /** Optional scheduler clock/timer hooks for deterministic frame-coalescing tests. */
  readonly frameSchedulerOptions?: Omit<FrameSchedulerOptions, 'syncRender'> | undefined;
}

/** Whether every change is drawn at once. */
export const drawsAtOnce = (deps: FullScreenTuiDeps): boolean =>
  deps.syncRender ?? Boolean(deps.onReadyController || deps.subscribeStdin || deps.writeStdout);

export interface RpcModelCatalogItem {
  readonly id: string;
  readonly bareModelName?: string | undefined;
  readonly provider: string;
  readonly displayName?: string | undefined;
  readonly family?: string | undefined;
  readonly pricingTier?: 'free' | 'paid' | 'subscription' | 'unknown' | undefined;
  readonly qualityTier?: 'frontier' | 'strong' | 'fast' | 'unknown' | undefined;
  readonly contextWindow?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly inputPerMTok?: number | undefined;
  readonly outputPerMTok?: number | undefined;
  readonly longRequests?: ModelCatalogEntry['longRequests'];
  readonly capabilities?: {
    readonly toolCalling?: boolean | undefined;
    readonly reasoning?: boolean | undefined;
    readonly multimodal?: boolean | undefined;
  } | undefined;
  readonly source?: 'live' | 'models.dev' | 'cache' | 'builtin' | 'synthetic' | undefined;
  readonly releaseDate?: string | undefined;
  readonly listedAt?: number | undefined;
  readonly available: boolean;
  readonly synthetic?: {
    readonly canonicalId: string;
    readonly backendCount: number;
    readonly configuredBackendCount: number;
    readonly backends: readonly { readonly id: string; readonly provider: string; readonly available: boolean }[];
  } | undefined;
}

export interface RpcModelCatalogResponse extends ModelLists {
  readonly models: readonly RpcModelCatalogItem[];
  readonly stale?: boolean | undefined;
  readonly refreshedProviders?: number | undefined;
  readonly modelsDevStatus?: string | undefined;
  readonly sources?: { readonly modelsDev?: number; readonly liveProviders?: number; readonly builtin?: number } | undefined;
}

export interface TuiSessionState extends KeptChats {
  readonly deps: FullScreenTuiDeps;
  readonly client: GoodVibesClient;
  readonly cwd: string;
  readonly dataDir: string;
  readonly commands: readonly SlashCommandDef[];
  readonly slashMap: ReadonlyMap<string, SlashCommandDef>;
  pluginCommands: PluginSlashCommandEntry[];
  readonly pluginRows: PluginRows<PluginStatusRow>;
  readonly writeStdout: (ansi: string) => void;
  readonly getSize: () => { readonly cols: number; readonly rows: number };

  activeSessionId: string;
  themeId: string;
  toolCount: number | undefined;
  activeModeOverride: PermissionMode | undefined;
  explicitAutonomyOverride: AutonomyLevel | undefined;
  sawSettingsUpdate: boolean;
  fleetPaneOpen: boolean;
  showThinking: boolean;
  showUsage: boolean;
  statusMessage: string | undefined;
  /** The large files that go before a message of a session. */
  sentFiles: { readonly sessionId: string; readonly files: FilesOnTheWay } | undefined;
  statusClearTimer: ReturnType<typeof setTimeout> | null;
  escapeFlushTimer: ReturnType<typeof setTimeout> | null;
  pasteTimeoutTimer: ReturnType<typeof setTimeout> | null;
  pendingYoloConfirmUntil: number;

  readonly liveHistory: EarlierPrompt[];
  readonly composer: ComposerBuffer;
  readonly decoder: TerminalInputDecoder;
  readonly pasteGuard: ReturnType<typeof createPasteBurstGuard>;
  readonly approvalPasteGuard: ReturnType<typeof createPasteBurstGuard>;
  readonly onePress: OnePress;
  readonly rowsOnScreen: RowsOnScreen;
  readonly syntaxHighlighter: SyntaxHighlighter;
  readonly selection: SelectionManager;
  kbSelCursor: { row: number; col: number } | null;
  readonly bookmarks: BookmarkStore;
  /** The messages on their way to their conversations. Replaced when it changes. */
  entered: readonly EnteredMessage[];
  readonly workTreeFocus: WorkTreeFocusController;
  /** The reply being written, by its message. */
  replyId: string | null;
  /**
   * What was fetched of agents: the work of older ones that were opened, and how those on other machines get on. One that
   * was asked for isn't asked for again as long as its row still lacks something.
   */
  readonly agentRuns: Map<string, AgentRunRecord>;
  readonly loadingAgents: Set<string>;
  readonly askedAgents: Set<string>;
  /** Messages that are or were in the transcript, by id. */
  readonly shownMessages: Set<string>;
  /** When the last of them was written. */
  shownDay: number | undefined;
  /** Notes that are in the transcript, so the daemon's copy of one is not shown again. */
  readonly shownNotes: Set<string>;
  /** The sessions an opened agent was reached from, to go back to. */
  readonly openedFrom: string[];
  /** What was being written in the sessions that were left. */
  readonly drafts: Map<string, ComposerDraft>;
  /** The service each shown session is on, and what was written there before, with the service that was for. */
  readonly openedOn: Map<string, { readonly service: string | undefined; readonly found?: { readonly text: string; readonly service: string | undefined } }>;
  /** Every tree in the transcript as last painted, one after the other, for keyboard focus. */
  cachedWorkTree: SelectableRows;
  /** What `blockStarts` gives, once it is known for the transcript as it was laid out last. */
  blockStarts: readonly BlockStart[] | undefined;
  /** The last frame left something for the next one, which is to be drawn in this many milliseconds. */
  drawsAgainIn: number | undefined;
  /** What turns were last painted with. */
  paintsWith: TurnTreePaintContext | undefined;
  /** Until when this frame paints replies only to search them, once it does. */
  searchesUntil: number | undefined;
  /** The row the mouse button went down on. */
  pressedTreeRow: string | undefined;
  workspaceModalCache?: {
    readonly key: string;
    readonly wmRef: ActiveWorkspaceModal;
    readonly layer: CompositorModalState;
  } | undefined;
  readonly compactionHistory: CompactionHistoryEntry[];
  readonly keybindings: KeybindingsManager;
  probedPalette: TerminalPalette | undefined;
  readonly compositor: TuiCompositor;

  readonly transcriptBlocks: TranscriptBlock[];
  readonly transcriptLines: TranscriptRow[];
  /** The reply whose text `mdStream` is drawing, and how much of it was drawn. */
  streamedReplyId: string | null;
  streamedRawMarkdown: string;
  /** Tool outputs being fetched, by row. */
  readonly loadingOutputs: Map<string, Promise<void>>;
  contextUse: ContextUse | undefined;
  /** What the conversation was like when `contextUse` was last asked for. */
  contextUseOf: string;
  isContextUseLoading: boolean;
  readonly mdStream: StreamingMarkdownRenderer;

  modal: CompositorModalState | null;
  activeWorkspaceModal: ActiveWorkspaceModal | null;
  modalResolve: ((picked: PickerItem | null) => void) | null;
  search: CompositorSearchState;
  /** The search over all chats that the service may be at. */
  chatSearch: FoundInMessages | undefined;
  readonly fileSearch: FileSearch;
  slashCompletionIndex: number;
  slashSelectionMoved: boolean;
  /** As the service last said it for the open chat; empty until then. */
  decisionModel: DecisionModelState;
  /** Whether GoodVibes' own agent has a model to answer with; undefined until the service has said it. */
  canAnswer: CanAnswer | undefined;
  /** What Git last said, which may be of the folder before; see `gitOfChat`. */
  git: FolderInGit | undefined;
  lastSlashQuery: string;
  turnStartedAt: number | null;
  /** Something was typed, sent, opened or chosen since the window opened. */
  isUsed: boolean;
  closed: boolean;
  spinnerInterval: ReturnType<typeof setInterval> | null;
  subscriptionPollTimer: ReturnType<typeof setInterval> | null;
  /** What the outside programs last said about their accounts, by program. */
  readonly programAccounts: Map<string, readonly ProviderModalEntry[]>;
  modelCatalogLoadSeq: number;
  hostGen: number;
  modalGen: number;
  sessionSwitchGen: number;
  changesLoadSeq: number;
  mcpLoadSeq: number;
  finishLoop: (() => void) | null;
  /** What was entered and has not ended. */
  readonly lines: EnteredLines;
  /** What was typed with `!` and runs now, by its chat. */
  readonly typedCommands: Map<string, RunningCommand>;
  /** Text shown here that is on its way to be kept with its chat. */
  readonly notesOnTheWay: Set<Promise<unknown>>;
  /** What is to be copied or saved and is still loading. */
  readonly textsOnTheWay: Set<TextOnItsWay>;
  paletteProbeListener: ((chunk: string) => void) | null;
  paletteProbeRunning: boolean;
  readonly pasteTrackerState: BracketedPasteTrackerState;
  readonly resolvingApprovalIds: Set<string>;
  shownApprovalId: string | undefined;
  shownApprovalAt: number;
  /** The card of another chat that was opened in this one, and the one that was put away last. */
  openedCardId: string | undefined;
  leftCardId: string | undefined;
  pendingApprovalScopeConfirm: {
    readonly approvalId: string;
    readonly scope: 'session' | 'workspace' | 'always';
    readonly armedAt: number;
    readonly expiresAt: number;
  } | null;
  /** The card that is being denied with a reason: the line typed now is that. */
  denialFor: string | undefined;
  /** The question that a typed line answers now, since when it can be read, and whether something else was being written when it came up. */
  asked: { readonly id: string; at: number; wasWriting: boolean } | undefined;
  /** The window that was drawn last, or its title. */
  shownWindow: ActiveWorkspaceModal | string | null;
  /** The question of a plugin that stands in the transcript to be answered. */
  shownPluginQuestion: PluginQuestion | undefined;
  isPluginAnswerOnTheWay: boolean;
  /** What is in the message box was begun as the answer to a question that is over. */
  isAnswerLeft: boolean;
  /** Answers typed so far to a card with several questions. */
  readonly questionProgress: QuestionProgress;
  /** The reply whose suggestion for the next message the user has put aside. */
  dismissedSuggestion: string | undefined;
  /** The failed reply that is being tried again, until that has begun. */
  retriedReply: string | undefined;
  /** The wait the person has ended, until the chat goes on. */
  endedWait: string | undefined;
  /** So many lines are changing which messages the chat shows, and say it themselves. */
  sayingItself: number;
  /** The usage history as the machines last gave it, also while its screen is closed. */
  readonly usage: UsageHistories;
  /** The same for what stands on the profile. */
  readonly activities: UsageActivities;
  readonly dateReminders: DateReminders;
  readonly assistant: AssistantHere;
  readonly openBrowsers: OpenBrowsers;
  /** What sessions used since they began, in a few words, and the one this was asked for after its last reply. */
  readonly conversationTotals: { askedFor: string | undefined; readonly known: Map<string, string> };
  /** Where agents that were started elsewhere are looked for, and what ends that. */
  watchedAgents: { readonly client: GoodVibesClient; readonly end: () => void } | undefined;
}

export interface TuiSessionActions {
  readonly renderNow: () => void;
  readonly scheduleRender?: ((priority?: RenderPriority) => void) | undefined;
  readonly setTransientStatus: (msg: string, ms?: number) => void;
  readonly syncSpinner: () => void;
  readonly stopSubscriptionPoll: () => void;
  readonly cancelSubscriptionAuth: (cancelRemote?: boolean) => void;
  readonly closeModal: (picked: PickerItem | null) => void;
  readonly openWorkspaceModal: (kind: WorkspaceModalKind, opts?: WorkspaceModalOptions) => Promise<void>;
  readonly refreshPluginCommands?: (() => Promise<void>) | undefined;
  readonly refreshOpenModelList?: (() => Promise<void>) | undefined;
  readonly openShortcutsModal: () => void;
  readonly openApprovalDetailModal: (approval: ApprovalRecord) => void;
  /** Sets the level picked in the open chat, or with `isGeneral` the one of all chats without one of their own. */
  readonly applyAutonomyLevel: (nextLvl: AutonomyLevel, isGeneral?: boolean) => Promise<void>;
  readonly triggerModelWorkspaceRefresh: (wm: Extract<ActiveWorkspaceModal, { kind: 'model' }>, force: boolean) => void;
  /** For this list, also while a page of one of its providers is open over it, or for the one on screen. */
  readonly loadProvidersForModal: (list?: Extract<ActiveWorkspaceModal, { kind: 'providers' }>) => Promise<ProviderModalEntry[]>;
  readonly startSubscriptionAuthFlow: (wm: Extract<ActiveWorkspaceModal, { kind: 'providers' }>, subProvider: SubscriptionAuthKind) => void;
  readonly openInBrowser: (url: string | undefined) => void;
  /** Leaves the screen to somebody else, with what the user types, until the returned function is called. */
  readonly lendTerminal: (onInput: (typed: string) => void, onResize: () => void) => () => void;
  /** Asks Git how it stands with the folder of the open chat. */
  readonly refreshGit: () => void;
  readonly followCommits: () => void;
  readonly refreshAutonomyFallback: () => void;
  /** Loads the chat anew. The notice comes when it is there, and so do the lines, below it. */
  readonly resyncActiveSession: (notice?: string, lines?: string) => void;
  readonly setThemeId: (id: string) => void;
  readonly setSessionId: (id: string) => void;
  readonly executeSlashLine: (line: string) => Promise<void>;
  readonly runWithSuspendedTty: (fn: () => void) => void;
  readonly completeComposerToken: () => void;
  readonly submitPromptText: (rawText: string, images?: readonly AttachmentRecord[]) => void;
  readonly submitComposer: () => void;
  readonly openCommandPalette: () => Promise<void>;
  readonly openHistorySearch: () => Promise<void>;
  readonly openBlockActionsModal: () => Promise<void>;
  readonly openExternalEditorNow: () => void;
  readonly copyActiveSelection: () => void;
}

/**
 * Fixed-point VT500 sanitizer preserving non-concealing SGR colors (`\x1b[...m`)
 * and validated OSC 8 hyperlinks while blocking nested escape smuggling, conceal (`\x1b[8m`),
 * private CSI (`\x1b[>4;2m`), DCS/PM/SOS/APC, unterminated OSC, C0/C1 controls, and bidi overrides.
 */
export function sanitizeTranscriptAnsi(raw: string): string {
  return sanitizeStyledAnsi(raw);
}

export function extractTranscriptActionBlocks(
  blocks: readonly TranscriptBlock[],
): Array<{ readonly id: string; readonly kind: 'code' | 'prose'; readonly label: string; readonly ext: string; readonly content: string }> {
  const out: Array<{ readonly id: string; readonly kind: 'code' | 'prose'; readonly label: string; readonly ext: string; readonly content: string }> = [];
  // Bookmarks are kept by these ids, so they name the message and stay the same wherever it stands in the chat.
  const replies = blocks.flatMap((blk) => {
    if (blk.kind === 'markdown') return [{ id: `prose:${blk.replyId}`, source: blk.source }];
    if (blk.kind !== 'tree') return [];
    return blk.tree.events.flatMap((ev) =>
      (ev.kind === 'row' || ev.kind === 'answer') && ev.markdown !== undefined ? [{ id: ev.id, source: ev.markdown }] : []);
  });
  for (const blk of replies) {
    if (!blk.source.trim()) continue;
    const firstLine = firstChars((blk.source.trim().split('\n', 1)[0] ?? '').replace(/\s+/g, ' '), 60);
    out.push({ id: blk.id, kind: 'prose', label: firstLine, ext: 'md', content: blk.source });
    for (const [at, { lang: named, code }] of codeBlocks(blk.source).entries()) {
      if (!code.trim()) continue;
      const lang = /^[a-z0-9+#_-]{1,20}$/.test(named) ? named : 'txt';
      const preview = firstChars(code.trim().split('\n', 1)[0] ?? '', 48) || lang;
      out.push({
        id: `${blk.id}:code:${at + 1}`,
        kind: 'code',
        label: `Code block (${lang}): ${preview}`,
        ext: lang === 'typescript' ? 'ts' : lang === 'javascript' ? 'js' : lang === 'python' ? 'py' : /^[a-z0-9]{1,8}$/.test(lang) ? lang : 'txt',
        content: `${code}\n`,
      });
    }
  }
  return out.reverse();
}

/**
 * Safely read a saved bookmark file inside `savedDir` (which legitimately resides under
 * `~/.goodvibes/v4/saved-blocks`, so `assertWithinWorkspace` must NOT be used on it).
 * Rejects `..` escapes, absolute escapes, symlinks along any segment, and non-regular files.
 */
export function readSafeSavedBookmarkFile(savedDir: string, savedPath: string): string {
  const declaredDir = resolve(savedDir);
  const declaredTarget = resolve(declaredDir, savedPath);
  const relFromDeclared = relative(declaredDir, declaredTarget);
  if (!relFromDeclared || relFromDeclared.startsWith('..') || isAbsolute(relFromDeclared)) {
    throw new Error('Bookmark path escapes saved-blocks directory');
  }
  const dirReal = realPath(declaredDir);
  const segments = relFromDeclared.split(sep).filter(Boolean);
  let cur = dirReal;
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      throw new Error('Bookmark path contains invalid traversal segment');
    }
    cur = join(cur, seg);
    const lst = lstatSync(cur);
    if (lst.isSymbolicLink()) {
      throw new Error('Bookmark path must not traverse or target a symlink');
    }
  }
  const finalStat = lstatSync(cur);
  if (!finalStat.isFile()) {
    throw new Error('Bookmark path must be a regular file');
  }
  const targetReal = realPath(cur);
  const relReal = relative(dirReal, targetReal);
  if (!relReal || relReal.startsWith('..') || isAbsolute(relReal)) {
    throw new Error('Bookmark realpath escapes saved-blocks directory');
  }
  return readFileSync(targetReal, 'utf8');
}

/** What an answer says of the lists, without the models themselves. */
export const modelListsOf = (answer: ModelLists | null): ModelLists =>
  ({ fetchedAt: answer?.fetchedAt, reports: answer?.reports, modelsDevProblem: answer?.modelsDevProblem });

export function mapRpcModelToEntry(m: RpcModelCatalogItem, curModel: string | undefined): ModelCatalogEntry {
  return {
    id: m.id,
    ...(m.bareModelName ? { bareModelName: m.bareModelName } : {}),
    provider: m.provider,
    ...(m.displayName ? { displayName: m.displayName } : {}),
    ...(m.family ? { family: m.family } : {}),
    ...(m.pricingTier ? { pricingTier: m.pricingTier } : {}),
    ...(m.qualityTier ? { qualityTier: m.qualityTier } : {}),
    ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
    ...(m.maxOutputTokens ? { maxOutputTokens: m.maxOutputTokens } : {}),
    ...(m.inputPerMTok !== undefined ? { inputPerMTok: m.inputPerMTok } : {}),
    ...(m.outputPerMTok !== undefined ? { outputPerMTok: m.outputPerMTok } : {}),
    ...(m.longRequests ? { longRequests: m.longRequests } : {}),
    ...(m.capabilities ? { capabilities: m.capabilities } : {}),
    ...(m.source ? { source: m.source } : {}),
    ...(m.releaseDate ? { releaseDate: m.releaseDate } : {}),
    ...(m.listedAt !== undefined ? { listedAt: m.listedAt } : {}),
    ...(m.synthetic ? { synthetic: m.synthetic } : {}),
    available: m.available,
    ...(m.id === curModel ? { isCurrent: true } : {}),
  };
}

export function createInitialTuiState(deps: FullScreenTuiDeps): TuiSessionState {
  const { client, cwd, dataDir, commands, slashMap } = deps;
  const writeStdout = deps.writeStdout ?? ((ansi: string) => { process.stdout.write(ansi); });
  const getSize = deps.getSize ?? (() => ({
    cols: process.stdout.columns ?? 100,
    rows: process.stdout.rows ?? 30,
  }));

  const liveHistory = [...deps.initialHistory];
  const composer = new ComposerBuffer(liveHistory);
  const decoder = new TerminalInputDecoder();
  const pasteGuard = createPasteBurstGuard();
  const approvalPasteGuard = createPasteBurstGuard();
  const syntaxHighlighter = new SyntaxHighlighter();
  const selection = new SelectionManager();
  const bookmarks = new BookmarkStore(join(dataDir, 'bookmarks.json'), join(dataDir, 'saved-blocks'));
  const workTreeFocus = new WorkTreeFocusController();
  const keybindings = new KeybindingsManager(join(dataDir, 'keybindings.json'));
  keybindings.registerContext({
    id: 'composer',
    title: 'Composer & Navigation',
    global: true,
    actions: [
      { id: 'composer.line-start', label: 'Go to the start of the line', defaultBindings: ['ctrl+a', 'home'] },
      { id: 'composer.line-end', label: 'Go to the end of the line', defaultBindings: ['ctrl+e', 'end'] },
      { id: 'composer.undo', label: 'Take back what you typed last', defaultBindings: ['ctrl+z'] },
      { id: 'composer.paste', label: 'Paste text or an image', defaultBindings: ['ctrl+v', 'ctrl+shift+v', 'shift+insert'] },
      { id: 'secret.field', label: 'Go to the secret the agent asks for, and back', defaultBindings: ['ctrl+s'] },
      { id: 'composer.word-left', label: 'Go one word left', defaultBindings: ['alt+b', 'alt+left', 'ctrl+left'] },
      { id: 'composer.word-right', label: 'Go one word right', defaultBindings: ['alt+f', 'alt+right', 'ctrl+right'] },
      { id: 'scroll.page-up', label: 'Scroll the chat up by a page', defaultBindings: ['pageup'] },
      { id: 'scroll.page-down', label: 'Scroll the chat down by a page', defaultBindings: ['pagedown', 'alt+down'] },
      { id: 'scroll.bottom', label: 'Go to the end of the chat', defaultBindings: ['ctrl+end'] },
      { id: 'scroll.top', label: 'Go to the start of the chat', defaultBindings: ['ctrl+home'] },
      { id: 'blocks.actions', label: 'Copy, save or bookmark a reply or its code', defaultBindings: ['alt+a'] },
    ],
  });

  const baseCaps = probeTermCaps(process.stdout.isTTY ? process.stdout : undefined, process.env);
  const compositor = new TuiCompositor(
    writeStdout,
    getSize,
    deps.noColor ? { ...baseCaps, capability: 'none' } : baseCaps,
  );

  let state!: TuiSessionState;
  // In full-screen alt-screen compositor mode, NEVER write raw out-of-band Kitty/iTerm2 escape sequences
  // directly to stdout (doing so scrolls/corrupts the alt-screen buffer and desyncs `frontBuffer`).
  // Markdown already renders sanitized `[Image: <alt>]` placeholders inside the composited cell grid.
  const mdStream = new StreamingMarkdownRenderer(() => getTuiTheme(state), undefined, {
    syntaxHighlighter,
    inlineImages: false,
    isCodeOpen: () => false,
    terminalBg: () => state.probedPalette?.background,
  });

  state = {
    deps,
    client,
    cwd,
    dataDir,
    commands,
    slashMap,
    pluginCommands: deps.initialPluginCommands ? [...deps.initialPluginCommands] : [],
    pluginRows: new PluginRows(),
    writeStdout,
    getSize,
    activeSessionId: deps.initialSession.id,
    themeId: deps.initialThemeId,
    toolCount: deps.toolCount,
    activeModeOverride: deps.initialModeOverride,
    explicitAutonomyOverride: deps.initialAutonomyLevel,
    sawSettingsUpdate: false,
    fleetPaneOpen: deps.initialAgentPaneOpen,
    showThinking: deps.verbose,
    showUsage: !deps.quiet,
    statusMessage: undefined,
    sentFiles: undefined,
    statusClearTimer: null,
    escapeFlushTimer: null,
    pasteTimeoutTimer: null,
    pendingYoloConfirmUntil: 0,
    liveHistory,
    composer,
    decoder,
    pasteGuard,
    approvalPasteGuard,
    onePress: new OnePress(),
    rowsOnScreen: new RowsOnScreen(),
    syntaxHighlighter,
    selection,
    kbSelCursor: null,
    bookmarks,
    ...openKeptChats(dataDir, (sessionId) => unsentOf(state, sessionId, state.entered)),
    entered: [],
    workTreeFocus,
    replyId: null,
    agentRuns: new Map(),
    loadingAgents: new Set(),
    askedAgents: new Set(),
    shownMessages: new Set(),
    shownDay: undefined,
    shownNotes: new Set(),
    openedFrom: [],
    drafts: new Map(),
    openedOn: new Map(),
    cachedWorkTree: { lines: [], blocks: [] },
    blockStarts: undefined,
    drawsAgainIn: undefined,
    paintsWith: undefined,
    searchesUntil: undefined,
    pressedTreeRow: undefined,
    compactionHistory: [],
    keybindings,
    probedPalette: undefined,
    compositor,
    transcriptBlocks: [],
    transcriptLines: [],
    streamedReplyId: null,
    streamedRawMarkdown: '',
    loadingOutputs: new Map(),
    contextUse: undefined,
    contextUseOf: '',
    isContextUseLoading: false,
    mdStream,
    modal: null,
    activeWorkspaceModal: null,
    modalResolve: null,
    search: { active: false, query: '', matchIndex: 0 },
    chatSearch: undefined,
    fileSearch: { isAskingForMore: false },
    slashCompletionIndex: 0,
    slashSelectionMoved: false,
    decisionModel: {},
    canAnswer: undefined,
    git: undefined,
    lastSlashQuery: '',
    turnStartedAt: null,
    isUsed: false,
    closed: false,
    spinnerInterval: null,
    subscriptionPollTimer: null,
    programAccounts: new Map(),
    modelCatalogLoadSeq: 0,
    hostGen: 0,
    modalGen: 0,
    sessionSwitchGen: 0,
    changesLoadSeq: 0,
    mcpLoadSeq: 0,
    finishLoop: null,
    lines: new EnteredLines(client),
    typedCommands: new Map(),
    notesOnTheWay: new Set(),
    textsOnTheWay: new Set(),
    paletteProbeListener: null,
    paletteProbeRunning: false,
    pasteTrackerState: createBracketedPasteTrackerState(),
    resolvingApprovalIds: new Set(),
    shownApprovalId: undefined,
    shownApprovalAt: 0,
    openedCardId: undefined,
    leftCardId: undefined,
    pendingApprovalScopeConfirm: null,
    denialFor: undefined,
    asked: undefined,
    shownWindow: null,
    shownPluginQuestion: undefined,
    isPluginAnswerOnTheWay: false,
    isAnswerLeft: false,
    questionProgress: new Map(),
    dismissedSuggestion: undefined,
    retriedReply: undefined,
    endedWait: undefined,
    sayingItself: 0,
    usage: new UsageHistories(),
    activities: new UsageActivities(),
    dateReminders: new DateReminders(),
    assistant: new AssistantHere(),
    openBrowsers: new OpenBrowsers(),
    conversationTotals: { askedFor: undefined, known: new Map() },
    watchedAgents: undefined,
  };

  hydrateSessionFolds(state, state.activeSessionId);
  hydrateSessionTranscript(state);
  restoreSessionView(state);
  return state;
}

export function getTuiTheme(s: TuiSessionState): TuiThemePalette {
  return s.deps.getEffectiveTheme(s.themeId, s.probedPalette?.background ? s.probedPalette.mode : undefined);
}

export function getActiveSession(s: TuiSessionState): SessionRecord {
  return s.client.getState().sessions.find((sess) => sess.id === s.activeSessionId) ?? s.deps.initialSession;
}

/** The folder the open session works in. Over SSH, its project only stands in for the one over there. */
export function sessionFolder(s: TuiSessionState): string {
  return s.deps.sshActive ? s.cwd : folderOfSession(s.client, s.activeSessionId, s.cwd);
}

/** The folder for what this window itself runs and reads for the open session. */
export function sessionFolderHere(s: TuiSessionState): string {
  return s.deps.sshActive ? s.cwd : folderOfSessionHere(s.client, s.activeSessionId, s.cwd);
}

/** What Git says of the folder of the open chat, once it has answered. The folders of other computers aren't asked about. */
export const gitOfChat = (s: TuiSessionState): FolderInGit | undefined =>
  (s.git?.cwd === sessionFolder(s) && !getActiveSession(s).machine ? s.git : undefined);

export function isTurnRunning(s: TuiSessionState): boolean {
  const cur = getActiveSession(s);
  return cur.status === 'running' || cur.status === 'waiting_approval' || Boolean(cur.activeTurnId);
}

/** The card on screen: one of another chat as long as it is opened here, else the next one of this chat. */
export function shownCard(s: TuiSessionState): ApprovalRecord | undefined {
  const open = s.client.getState().approvals.filter((a) => !s.resolvingApprovalIds.has(a.id));
  return (s.openedCardId === undefined ? undefined : open.find(({ id }) => id === s.openedCardId)) ?? approvalsIn(open, s.activeSessionId)[0];
}

/** What other chats ask, beginning with the one that is opened next. */
export const cardsElsewhere = (s: TuiSessionState): readonly ApprovalRecord[] =>
  cardsOfOtherChats(s.client.getState().approvals, s.activeSessionId, s.leftCardId)
    .filter(({ id }) => id !== s.openedCardId && !s.resolvingApprovalIds.has(id));

/** Whether a secret is typed in the message box, as the answer to this card. */
const asksForSecret = (s: TuiSessionState, card: ApprovalRecord | undefined): boolean =>
  card?.questions?.[s.questionProgress.get(card.id)?.length ?? 0]?.secret === true;

/** Empties the message box at the press of a key. Undo brings the text back, unless it was typed for a secret. */
export function emptyComposer(s: TuiSessionState): void {
  if (asksForSecret(s, shownCard(s))) s.composer.clear();
  else s.composer.setValue('');
}

/** Puts the card of another chat back into its row; false when none is opened. */
export function putCardAway(s: TuiSessionState): boolean {
  const card = s.openedCardId === undefined ? undefined : shownCard(s);
  if (!card || card.id !== s.openedCardId) return false;
  // What is typed for a secret is hidden only as long as the question is there.
  if (asksForSecret(s, card)) s.composer.clear();
  s.openedCardId = undefined;
  s.leftCardId = card.id;
  return true;
}

/** The card on screen, when an external program asks a question with it. */
export function openQuestionCard(s: TuiSessionState): ApprovalRecord | undefined {
  const shown = shownCard(s);
  return shown?.questions?.length ? shown : undefined;
}

/** The card that is being denied with a reason, which is typed now. */
export function cardBeingDenied(s: TuiSessionState): ApprovalRecord | undefined {
  if (s.denialFor === undefined) return undefined;
  const shown = shownCard(s);
  return shown?.id === s.denialFor ? shown : undefined;
}

/** The questions of plugins, of which the first is answered now. None while an answer is on its way: the next one stands here after it. */
export function pluginQuestions(s: TuiSessionState): readonly PluginQuestion[] {
  return s.isPluginAnswerOnTheWay ? [] : s.client.getState().pluginScreen?.questions ?? [];
}

/** Puts the question of a plugin that is answered next at the end of the transcript. */
export function showPluginQuestion(s: TuiSessionState): void {
  s.shownPluginQuestion = pluginQuestions(s)[0];
  if (s.shownPluginQuestion) appendTextToTranscript(s, formatPluginPromptLines(s.shownPluginQuestion));
}

/** Whether what is typed now is an answer. It goes out as it is, also when it begins like a command. */
export function isAnswering(s: TuiSessionState): boolean {
  return pluginQuestions(s).length > 0 || openQuestionCard(s) !== undefined || cardBeingDenied(s) !== undefined;
}

/** To be called when another window may have come up. */
export function noteWindow(s: TuiSessionState): void {
  const shown = s.activeWorkspaceModal ?? s.modal?.title ?? (s.search.active ? 'search' : null);
  if (shown === s.shownWindow) return;
  s.shownWindow = shown;
  s.onePress.enter();
}

/** To be called when a question may have come up or gone. */
export function noteAsked(s: TuiSessionState): void {
  const isCovered = s.modal !== null || s.activeWorkspaceModal !== null || s.search.active;
  const shown = s.shownPluginQuestion;
  if (!s.isPluginAnswerOnTheWay && shown?.promptId !== pluginQuestions(s)[0]?.promptId) {
    if (shown) appendTextToTranscript(s, pluginQuestionOver(shown));
    if (shown && s.asked?.id === shown.promptId && !s.asked.wasWriting) s.isAnswerLeft = true;
    showPluginQuestion(s);
  }
  if (s.denialFor !== undefined && !cardBeingDenied(s)) {
    s.denialFor = undefined;
    s.isAnswerLeft = true;
  }
  if (s.composer.isEmpty()) s.isAnswerLeft = false;
  const id = pluginQuestions(s)[0]?.promptId ?? openQuestionCard(s)?.id ?? cardBeingDenied(s)?.id;
  if (id !== s.asked?.id) s.asked = id === undefined ? undefined : { id, at: Infinity, wasWriting: !s.composer.isEmpty() };
  if (!s.asked) return;
  if (isCovered) s.asked.at = Infinity;
  else if (s.asked.at === Infinity) s.asked.at = Date.now();
  if (s.composer.isEmpty()) s.asked.wasWriting = false;
}

/** Enter was not meant for the question: it has only just come up, or the text was begun before it did. Asked once, it is an answer then. */
export function isMeantForAnother(s: TuiSessionState): boolean {
  noteAsked(s);
  if (!s.asked || !(s.asked.wasWriting || (s.composer.isEmpty() && Date.now() - s.asked.at < JUST_SHOWN_MS))) return false;
  s.asked.wasWriting = false;
  return true;
}

/** The large files that go before the message just sent in the session on screen. */
export function shownFilesOnTheWay(s: TuiSessionState): FilesOnTheWay | undefined {
  return s.sentFiles?.sessionId === s.activeSessionId ? s.sentFiles.files : undefined;
}

/** What the session's program goes on with after its reply, as one line. */
export function shownBackgroundWork(s: TuiSessionState): string | undefined {
  return isTurnRunning(s) ? undefined : backgroundWorkLine(s.client.getState(), s.activeSessionId);
}

/** What a Stop or Pause of the session's agent has come to on another machine, as one line. */
export function shownElsewhere(s: TuiSessionState): string | undefined {
  const line = elsewhereLine(s.client.getState(), s.activeSessionId);
  return line && sanitizeDisplayText(line);
}

/** What is worked on for long, apart from replies. */
export interface WaitingLine {
  readonly text: string;
  /** The key that ends it now. `run` gives what is said when only the waiting for it ended. */
  readonly stops?: { readonly key: RunningKey; readonly run: () => string | undefined } | undefined;
}

function shownCommand(s: TuiSessionState, { command, startedAt, stop }: RunningCommand, others: number): WaitingLine {
  const whole = sanitizeDisplayText(command);
  const hasWaiting = s.lines.hasWaiting(s.activeSessionId);
  // All of the line fits in 80 columns.
  const most = hasWaiting ? 24 : 50;
  const name = whole.length > most ? `${firstChars(whole, most)}…` : whole;
  const files = shownFilesOnTheWay(s);
  // In an agent's session Esc goes back, and Ctrl+C stops the reply first.
  const key = files ? undefined : s.openedFrom.length === 0 ? 'esc' : isTurnRunning(s) ? undefined : 'ctrl+c';
  return {
    text: [
      `$ ${name}`,
      formatRunning(Date.now() - startedAt),
      ...(hasWaiting ? ['what you typed next waits'] : []),
      ...(others > 0 ? [`and ${others} more`] : []),
    ].join(' · '),
    ...(key ? { stops: { key: { key, does: 'stop' }, run: () => { stop(); return undefined; } } } : {}),
  };
}

/** The line about what takes long, with the key that ends it: a command typed with `!`, or what GoodVibes works on. */
export function shownWaiting(s: TuiSessionState): WaitingLine | undefined {
  const st = s.client.getState();
  const ending = endingLine(st);
  if (ending !== undefined) return { text: sanitizeDisplayText(ending) };
  const work = waitingWork(st.waitingCalls);
  const command = s.typedCommands.get(s.activeSessionId);
  if (command) return shownCommand(s, command, work.length);
  const [first, ...more] = work;
  if (!first) return undefined;
  const isEscFree = s.openedFrom.length === 0 && !isTurnRunning(s) && shownBackgroundWork(s) === undefined && shownFilesOnTheWay(s) === undefined;
  return {
    text: `${waitingLine(first, st.connection)}${more.length > 0 ? ` · and ${more.length} more` : ''}`,
    ...(isEscFree ? {
      stops: {
        key: { key: 'esc', does: stopWaitingLabel(first).toLowerCase() },
        run: () => s.client.stopCalls(first.callIds),
      },
    } : {}),
  };
}

/** Stops the running reply or, between two replies, what the program goes on with. */
export function stopActiveSession(s: TuiSessionState, setTransientStatus: (msg: string) => void): void {
  void s.client.call('turn.cancel', replyToStop(s.activeSessionId, getActiveSession(s).activeTurnId)).catch((err: unknown) => {
    setTransientStatus(sanitizeDisplayText(whyNotDone('The reply could not be stopped', err)));
  });
  // Another program can take some seconds, which the line above the composer shows.
  if (getActiveSession(s).driverId === 'native') setTransientStatus('You stopped the reply');
}

/** What the program expects the user to say next, while the message box is empty. */
export function offeredNextMessage(s: TuiSessionState): NextMessageSuggestion | undefined {
  if (!s.composer.isEmpty() || isTurnRunning(s)) return undefined;
  const suggestion = suggestedNextMessage(s.client.getState(), s.activeSessionId);
  return suggestion?.messageId === s.dismissedSuggestion ? undefined : suggestion;
}

/** Whether the open chat has a level of its own, as the service has it or as this terminal was started for it. */
export const hasOwnLevel = (s: TuiSessionState): boolean => getActiveSession(s).autonomyLevel !== undefined || s.activeModeOverride !== undefined;

/** The level of all chats without one of their own, which the settings show and change. */
export const getGeneralAutonomyLevel = (s: TuiSessionState): AutonomyLevel =>
  (hasOwnLevel(s) ? s.client.getState().autonomyLevel : getCurrentAutonomyLevel(s));

export function getCurrentPermissionMode(s: TuiSessionState): PermissionMode {
  return modeOfChat({ permissionMode: s.activeModeOverride ?? s.client.getState().permissionMode }, getActiveSession(s));
}

/** The level the open chat runs at. */
export function getCurrentAutonomyLevel(s: TuiSessionState): AutonomyLevel {
  const own = getActiveSession(s).autonomyLevel;
  if (own) return own;
  const st = s.client.getState();
  const effectiveMode = s.activeModeOverride ?? st.permissionMode;
  if (s.explicitAutonomyOverride && autonomyLevelToPermissionMode(s.explicitAutonomyOverride) === effectiveMode) {
    return s.explicitAutonomyOverride;
  }
  if (s.activeModeOverride !== undefined) {
    return permissionModeToAutonomyLevel(s.activeModeOverride);
  }
  return st.autonomyLevel ?? permissionModeToAutonomyLevel(effectiveMode);
}

export function hydrateSessionFolds(s: TuiSessionState, sessionId: string): void {
  s.workTreeFocus.resetFolds();
  for (const [key, val] of Object.entries(s.foldStore.loadForSession(sessionId))) {
    if (key.startsWith('fold:')) s.workTreeFocus.setFolded(key.slice(5), val);
    else s.workTreeFocus.setExpanded(key, val);
  }
}

export function persistSessionFolds(s: TuiSessionState, sessionId: string): void {
  const folds: Record<string, boolean> = {};
  for (const id of s.workTreeFocus.getExpandedIds()) folds[id] = true;
  for (const id of s.workTreeFocus.getFoldedIds()) folds[`fold:${id}`] = true;
  for (const id of s.workTreeFocus.getUnfoldedIds()) folds[`fold:${id}`] = false;
  s.files.order(s.foldStore.saveForSession(sessionId, folds), 'folds');
}

const NOTHING_WRITTEN: ComposerDraft = { text: '', cursor: 0, pasteBlocks: [] };

const draftText = ({ text, pasteBlocks }: ComposerDraft): string =>
  unfoldPastes(text, new Map(pasteBlocks.map((block) => [block.token, block])));
/**
 * A longer text stays in the files that it was written down in: the store of the folds is read and written as a whole. This is
 * also as much as GoodVibes 4.4.0 reads there.
 */
const MAX_STORED_CHARS = 8_000;
const isLongDraft = ({ text, pasteBlocks }: ComposerDraft): boolean =>
  pasteBlocks.reduce((chars, block) => chars + (block.earlier ? MAX_STORED_CHARS : block.content.length), text.length) > MAX_STORED_CHARS;

const STEER = /^\s*\/steer\s+/i;
/** The message that goes out when `line` is entered. */
const messageOf = (line: string): string => (STEER.test(line) ? line.trim().split(/\s+/).slice(1).join(' ') : line.trim());

/** How the messages without an answer were written, where that differs from their text. */
const typedAs = new WeakMap<UnansweredMessage, ComposerDraft>();
const typedLine = (message: UnansweredMessage): ComposerDraft => typedAs.get(message) ?? { text: message.text, cursor: 0, pasteBlocks: [] };

/** A line with the tokens that its pastes have in `draft`. Undefined when one of them isn't in there any more. */
function lineIn(draft: ComposerDraft, { text, pasteBlocks }: ComposerDraft): string | undefined {
  const tokens = new Map<string, string>();
  for (const block of pasteBlocks) {
    if (block.image || !text.includes(block.token)) continue;
    const token = draft.pasteBlocks.find((other) => isSamePaste(other, block))?.token;
    if (token === undefined) return undefined;
    tokens.set(block.token, token);
  }
  return withTokens(text, (token) => tokens.get(token));
}

/** The messages without an answer, with the texts that their tokens stand for. */
function messagesIn({ draft: { pasteBlocks }, unanswered }: UnsentText): readonly UnansweredMessage[] {
  return unanswered.map(({ key, text, before }) => {
    const typed = { text, cursor: 0, pasteBlocks };
    const message = { key, text: sentParts(messageOf(draftText(typed))).text.trim(), before };
    typedAs.set(message, typed);
    return message;
  });
}

/** As much as there can be of a command and of a secret behind it. */
const ENDS_CHARS = 1_000;
const pastesInCommands = new WeakMap<PasteBlock, { readonly ends: string; readonly hasSecret: boolean }>();

/** Looks through a paste in a command once: a draft is written down several times a second. */
function lookThrough(block: PasteBlock): { readonly ends: string; readonly hasSecret: boolean } {
  const known = pastesInCommands.get(block);
  if (known) return known;
  const { content } = block;
  const isShort = content.length <= 2 * ENDS_CHARS;
  const line = `/ ${content}`.trim();
  const looked = {
    ends: isShort ? content : `${content.slice(0, ENDS_CHARS)}\n${content.slice(-ENDS_CHARS)}`,
    hasSecret: !isShort && redactCommandLineForHistory(line, new Map()) !== line,
  };
  pastesInCommands.set(block, looked);
  return looked;
}

/** Nothing in place of a draft with a secret, which must not be written down. */
function withoutSecret(s: TuiSessionState, draft: ComposerDraft): ComposerDraft {
  const { text } = draft;
  // Only a command can have one, and a paste at the beginning can hold a command.
  if (!/^\s*[/[]/.test(text)) return draft;
  const pastes = new Map(draft.pasteBlocks.map((block) => [block.token, block]));
  const begin = withTokens(text, (token) => {
    const block = pastes.get(token);
    return block && (block.earlier?.begin ?? block.content).trimStart().slice(0, ENDS_CHARS);
  });
  if (!begin.trimStart().startsWith('/')) return draft;
  const looked = new Map([...pastes].filter(([token]) => text.includes(token)).map(([token, block]) => [token, lookThrough(block)]));
  const line = withTokens(text, (token) => looked.get(token)?.ends);
  const hasSecret = [...looked.values()].some((paste) => paste.hasSecret) || redactCommandLineForHistory(line, s.slashMap) !== line.trim();
  return hasSecret ? NOTHING_WRITTEN : draft;
}

/** The service that what is written in a session is for: the one it is open on, once something was changed. */
function serviceOf(s: TuiSessionState, sessionId: string, text: string): string | undefined {
  const opened = s.openedOn.get(sessionId);
  return opened?.found?.text === text ? opened.found.service : opened?.service;
}

/** What is being written in a session now. */
const writtenIn = (s: TuiSessionState, sessionId: string): ComposerDraft =>
  (sessionId === s.activeSessionId ? s.composer.getWritten() : s.drafts.get(sessionId)) ?? NOTHING_WRITTEN;

/** `/steer` at the beginning would take in the messages after it as well. */
function asOneDraft(drafts: readonly ComposerDraft[]): ComposerDraft {
  const isOne = drafts.filter(({ text }) => text.trim()).length < 2;
  return joinDrafts(isOne ? drafts : drafts.map((one) => ({ ...one, text: one.text.replace(STEER, '') })));
}

/**
 * A message could not be sent: it is being written again, with those entered behind it in the same chat, so that none of
 * them goes out before it, and in front of what is being written there now. Returns the lines of all of them.
 */
export function takeBackEntered(s: TuiSessionState, line: EnteredLine, draft: ComposerDraft): readonly EnteredLine[] {
  const { sessionId } = line;
  const at = s.entered.findIndex((message) => message.line === line);
  const behind = at < 0 ? [] : s.entered.slice(at + 1).filter((message) => message.sessionId === sessionId);
  const lines = [line, ...behind.map((message) => message.line)];
  const written = writtenIn(s, sessionId);
  const all = asOneDraft([draft, ...behind.map((message) => message.draft), written]);
  // The cursor stays where it is in what is being written.
  const next = written.text.trim() ? { ...all, cursor: Math.max(0, all.text.length - written.text.length + written.cursor) } : all;
  s.entered = s.entered.filter((message) => !lines.includes(message.line));
  if (sessionId === s.activeSessionId) {
    s.composer.setDraft(next);
    // It is no answer to the question that is open.
    if (s.asked) s.asked.wasWriting = true;
  } else {
    keepDraft(s, sessionId, next);
  }
  noteUnsent(s);
  return lines;
}

/** What a session holds that is not in its conversation: the messages in `entered` and what is being written, as one text. */
function unsentOf(s: TuiSessionState, sessionId: string, entered: readonly EnteredMessage[]): UnsentText {
  const own = entered.filter((message) => message.sessionId === sessionId);
  const draft = asOneDraft([...own.map((message) => message.draft), writtenIn(s, sessionId)].map((one) => withoutSecret(s, one)));
  const unanswered = [...unansweredMessages(s.client, sessionId), ...own.flatMap((message) => message.unanswered ?? [])];
  return {
    draft,
    unanswered: [...new Map(unanswered.map((message) => [message.key, message])).values()].flatMap((message) => {
      const text = lineIn(draft, typedLine(message));
      const isIn = text !== undefined && withoutImages(draft.text).includes(withoutImages(text.replace(STEER, '')).trim());
      return isIn ? [{ key: message.key, text, before: message.before }] : [];
    }),
    service: serviceOf(s, sessionId, draft.text),
  };
}

/** Keep what is being written in a session, also for when the app starts again. */
export function keepDraft(
  s: TuiSessionState,
  sessionId: string,
  draft: ComposerDraft,
  { scroll, top }: Pick<SessionView, 'scroll' | 'top'> = s.foldStore.loadView(sessionId),
): void {
  s.drafts.set(sessionId, draft);
  // As long as the app runs, the messages that were entered are on their way.
  const unsent = unsentOf(s, sessionId, s.closed ? s.entered : []);
  const isLong = isLongDraft(unsent.draft);
  const stored = isLong ? NOTHING_WRITTEN : unsent.draft;
  const text = draftText(stored);
  const wasOnlyShown = !isLong && s.foldStore.isUntouched(sessionId, text);
  const keepLive = s.live.keep(sessionId, unsent);
  const saveView = s.foldStore.saveView(sessionId, { scroll, top, draft: text, unanswered: isLong ? [] : messagesIn(unsent), service: unsent.service });
  // It goes from the place where it was once it is at the new one, and stays there when that can't be written.
  s.files.order(function* () {
    if (isLong) yield* keepLive(undefined);
    yield* saveView();
    // Another window has left something else in this chat. That comes back first, and this after it.
    const isThere = (s.foldStore.loadView(sessionId).draft ?? '') === text;
    if (isThere) yield* s.draftImages.save(sessionId, stored, () => s.foldStore.kept().map((one) => one.sessionId));
    if (!isLong) yield* keepLive(isThere || wasOnlyShown ? text : undefined);
  });
}

/** Remember how far the session on screen is scrolled and what is being written in it. */
export function keepSessionView(s: TuiSessionState): void {
  const top = s.compositor.topPlace();
  // A note of the app isn't there the next time.
  keepDraft(s, s.activeSessionId, s.composer.getWritten(), { scroll: s.compositor.getScrollOffset(), top: typeof top?.block === 'string' ? top : undefined });
}

/** Keep everything that is not sent when the app is closed. Returns the sessions with messages on their way, to be kept again once those are there. */
export function keepAllUnsent(s: TuiSessionState, before: readonly string[] = []): readonly string[] {
  s.live.flush();
  s.unsentMails.flush();
  keepSessionView(s);
  const sessionIds = [...new Set([...before, ...s.entered.map(({ sessionId }) => sessionId)])];
  for (const sessionId of sessionIds) if (sessionId !== s.activeSessionId) keepDraft(s, sessionId, writtenIn(s, sessionId));
  // The app can be ended by force while it is closing.
  s.files.finish();
  return sessionIds;
}

function noteOpenedOn(s: TuiSessionState, sessionId: string, textIsFor: string | undefined): void {
  const { text } = unsentOf(s, sessionId, []).draft;
  s.openedOn.set(sessionId, { service: s.client.getState().serviceId, ...(text ? { found: { text, service: textIsFor } } : {}) });
}

/** The app went to another service that has the session on screen too. What is in the input came along. */
export function goOnOnOtherService(s: TuiSessionState): void {
  const { activeSessionId: sessionId } = s;
  noteOpenedOn(s, sessionId, serviceOf(s, sessionId, unsentOf(s, sessionId, []).draft.text));
}

/** Go on where the session on screen was left. */
export function restoreSessionView(s: TuiSessionState): void {
  const { activeSessionId: sessionId } = s;
  const before = s.drafts.get(sessionId);
  // One that was only shown here is as another window has left it meanwhile.
  const isStill = (draft: ComposerDraft): boolean => s.foldStore.isUntouched(sessionId, draftText(draft));
  const own = before && (isLongDraft(before) || !isStill(before)) ? before : undefined;
  const { scroll = 0, top, draft: kept = '', unanswered = [], service: keptFor } = own ? s.foldStore.loadView(sessionId) : s.foldStore.takeView(sessionId);
  if (scroll > 0 && top) s.compositor.goTo(top, scroll);
  else s.compositor.setScrollOffset(scroll);
  const left = own ? undefined : s.live.take(sessionId, kept);
  const shown = own ?? left?.draft ?? (before && isStill(before) ? before : undefined);
  s.composer.setDraft(shown ?? s.draftImages.load(sessionId, kept));
  noteOpenedOn(s, sessionId, left ? left.service : keptFor);
  for (const message of left ? messagesIn(left) : unanswered) rememberUnanswered(s.client, sessionId, message);
  if (!own && !left) {
    const keepLive = s.live.keep(sessionId, unsentOf(s, sessionId, []));
    s.files.order(() => keepLive(kept));
  }
  dropArrivedDrafts(s);
}

/** Take a message out of the input again that was put back there without an answer, and has arrived after all. */
export function dropArrivedDrafts(s: TuiSessionState): void {
  const read = (line: string): string => withoutImages(messageOf(line)).trim();
  for (const { sessionId, message } of arrivedMessages(s.client)) {
    const draft = writtenIn(s, sessionId);
    const line = lineIn(draft, typedLine(message));
    const left = line === undefined ? undefined : withoutMessage(draft, read(line), read);
    if (!left) continue;
    if (sessionId === s.activeSessionId) s.composer.setDraft(left);
    keepDraft(s, sessionId, left);
  }
}

const forgetDrafts = (s: TuiSessionState, sessionIds: readonly string[]): void => {
  for (const id of sessionIds) s.drafts.delete(id);
};
const knowsOtherServices = (s: TuiSessionState): boolean => loadSavedHostProfiles(s.dataDir).length > 0;

/** The service says that this session is deleted. */
export async function forgetDraft(s: TuiSessionState, sessionId: string): Promise<void> {
  try {
    // What is on its way to the disk goes as well.
    await s.files.soFar();
    const { serviceId } = s.client.getState();
    const hasOthers = knowsOtherServices(s);
    forgetDrafts(s, forgetKept(s, keptOfChats(s).filter((one) => one.sessionId === sessionId && isOfService(serviceId, one, hasOthers))));
  } catch { /* the next start tries again */ }
}

/** Asks for the sessions that were deleted while no app was there to hear of it. */
export async function forgetDeletedSessions(s: TuiSessionState): Promise<void> {
  try {
    await s.files.soFar();
    const gone = await keptOfDeleted(s.client, keptOfChats(s), knowsOtherServices(s));
    if (!s.closed) forgetDrafts(s, forgetKept(s, gone.filter(({ sessionId }) => sessionId !== s.activeSessionId)));
  } catch { /* an older service can't say */ }
}

/** To be called after each frame, and at once when a message is entered or goes out. */
export function noteUnsent(s: TuiSessionState): void {
  s.live.look(s.activeSessionId, s.composer.getDisplayText(), s.entered);
}

/** Has all of it on the disk at once. For the last moment of the app, and before it is stopped. */
export function noteUnsentNow(s: TuiSessionState): void {
  noteUnsent(s);
  s.live.flush();
  s.unsentMails.flush();
  s.files.finish();
}

/** Notes what has become of the message that was entered with `line`. Undefined when there is nothing left to do for it. */
export function noteEntered(s: TuiSessionState, line: EnteredLine, change: Partial<EnteredMessage> | undefined): void {
  const entered = s.entered.find((message) => message.line === line);
  if (!entered) return;
  if (change?.unanswered) typedAs.set(change.unanswered, entered.draft);
  s.entered = s.entered.flatMap((message) => (message.line !== line ? [message] : change ? [{ ...message, ...change }] : []));
  noteUnsent(s);
}

export function transcriptTrees(s: TuiSessionState): TurnTree[] {
  return s.transcriptBlocks.flatMap((b) => (b.kind === 'tree' ? [b.tree] : []));
}

/** The messages of the session on screen. */
function activeMessages(s: TuiSessionState): readonly MessageHere[] {
  return s.client.getState().messagesBySession[s.activeSessionId] ?? [];
}

const hasEnded = (m: MessageRecord): boolean => m.deliveryState !== 'streaming';

/** Whether a reply has ended, and all of its text is here. */
const isWhole = (m: MessageHere): boolean => hasEnded(m) && !m.isTextOnItsWay;

/** The reply with which one goes on that was cut off or has failed, in the messages it is written in. */
function goingOnWith(reply: MessageRecord, messages: readonly MessageHere[]): MessageHere[] {
  if (reply.deliveryState !== 'cancelled' && reply.deliveryState !== 'failed') return [];
  const asked = messages.find((m) => m.role === 'user' && m.createdAt > reply.createdAt && m.turnId !== undefined && m.turnId !== reply.turnId);
  return asked?.happened?.goesOn ? messages.filter((m) => m.role === 'assistant' && m.turnId === asked.turnId) : [];
}

/** Reads what is known of an agent: what arrived of it live, or else what was read back of it. */
function agentWorkReader(s: TuiSessionState): (sessionId: string) => AgentWork | undefined {
  const st = s.client.getState();
  const sessions = new Map(st.sessions.map((x) => [x.id, x]));
  const runs = new Map((st.agentRunsBySession?.[s.activeSessionId] ?? []).map((r) => [r.sessionId, r]));
  return (sessionId) => {
    const session = sessions.get(sessionId);
    const run = s.agentRuns.get(sessionId) ?? runs.get(sessionId);
    if (!session && !run) return undefined;
    // Once its chat on another machine is loaded, all that happens there is told here, and what was read of it before is older.
    const isTold = session !== undefined && !session.machine?.isAway && st.loadedSessions?.[sessionId] === true;
    // Only its first reply, and what goes on with that, was work for this session, and it may not be among the messages that are here.
    const known = run?.machine && isTold ? [] : run?.messages ?? [];
    // The machine it works on has a chat of its own for it. What is here of the one that can't be reached is older than that.
    const messages = known[0] && known[0].sessionId !== sessionId ? undefined : st.messagesBySession[sessionId];
    const here = messages?.find((m) => m.role === 'assistant');
    const first = known[0] ?? (here && (run?.finishedAt === undefined || (hasEnded(here) && here.createdAt <= run.finishedAt)) ? here : undefined);
    // It goes on in a further message below each that was written into it.
    const turns = new Set([...first ? [first] : [], ...known].flatMap(({ turnId }) => turnId ?? []));
    const live = first ? (messages ?? []).filter((m) => m.role === 'assistant' && (m.id === first.id || (m.turnId !== undefined && turns.has(m.turnId)))) : [];
    const reply = [
      ...known.map((m) => {
        const now = live.find(({ id }) => id === m.id);
        return now && (hasEnded(now) || !hasEnded(m)) ? now : m;
      }),
      ...live.filter(({ id }) => !known.some((m) => m.id === id)),
    ];
    for (let last = reply.at(-1); last;) {
      const more = goingOnWith(last, messages ?? []);
      reply.push(...more);
      last = more.at(-1);
    }
    const last = reply.at(-1);
    const isRunning = last ? !hasEnded(last) : (run?.status ?? 'running') === 'running';
    const isElsewhere = !isTold && (run?.machine ?? session?.machine) !== undefined;
    const machine = isRunning && !isTold ? run?.machine ?? session?.machine : undefined;
    const asksUser = session?.status === 'waiting_approval' || (!isTold && run?.machine?.asksUser);
    return {
      title: session?.title ?? run!.title,
      task: run?.task ?? messages?.find((m) => m.role === 'user')?.content,
      startedAt: session?.createdAt ?? run?.startedAt,
      reply: reply.map((message) => ({ message, thinking: st.thinkingByMessage[message.id] ?? message.thinking ?? '' })),
      run,
      holds: machine?.isAway ? 'out of reach' : asksUser ? 'waiting for you' : undefined,
      // One that was cut off can go on there.
      ...(isElsewhere && (isRunning || (last ? last.isCutOff : run?.isCutOff)) ? { isUntold: true } : {}),
      ...(machine?.isAway ? { awayOn: machine.name } : {}),
    };
  };
}

/** Looks for the agents that a session has started no more than once. */
function agentsReader(s: TuiSessionState): NonNullable<ReplyLook['agentsOf']> {
  const st = s.client.getState();
  const known = new Map<string, ReturnType<NonNullable<ReplyLook['agentsOf']>>>();
  return (sessionId) => {
    let agents = known.get(sessionId);
    if (!agents) {
      const here = agentsStartedBy(st, sessionId);
      const elsewhere = (st.agentRunsBySession?.[sessionId] ?? []).filter((run) => run.machine && !here.some(({ id }) => id === run.sessionId));
      agents = [...here, ...elsewhere.map((run) => ({ id: run.sessionId, title: run.title })).reverse()];
      known.set(sessionId, agents);
    }
    return agents;
  };
}

/** Bring the trees up to date with the messages they show and the agents working for them. */
function refreshTrees(s: TuiSessionState): void {
  const trees = transcriptTrees(s);
  if (trees.length === 0) return;
  const st = s.client.getState();
  const messages = activeMessages(s);
  const at = new Map(messages.map((m, i) => [m.id, i]));
  const lastAsked = messages.findLastIndex(isWrittenByUser);
  const session = getActiveSession(s);
  const workOf = agentWorkReader(s);
  const agentsOf = agentsReader(s);
  for (const tree of trees) {
    const i = at.get(tree.id);
    if (i === undefined) continue;
    const message = asKnownHere(messages[i]!, session);
    readReply(s, tree, message, () => updateTurnTree(tree, message, {
      model: session.model ?? session.driverId,
      thinking: st.thinkingByMessage[message.id] ?? message.thinking ?? '',
      showThinking: s.showThinking,
      isPast: hasEnded(message) && i < lastAsked,
      programServers: st.programServers,
      waiting: hasEnded(message) ? undefined : st.approvals.map(waitingCall).join(' '),
      workOf,
      agentsOf,
      ...(session.assistant ? { startedBy: s.assistant.name } : {}),
    }));
  }
}

/** Reading a reply that takes longer than this is noticed when every frame does it. */
const QUICK_MS = 5;

/**
 * Read what has come of a reply. Of one with many megabytes that takes a while each time, so while more
 * of it comes, that is done a fifth of the time at most, and what the user does comes in between.
 */
function readReply(s: TuiSessionState, shown: { readsAgainAt?: number | undefined }, m: MessageRecord, read: () => void): void {
  const from = performance.now();
  const rest = (shown.readsAgainAt ?? 0) - from;
  if (rest > 0 && !hasEnded(m)) {
    s.drawsAgainIn = Math.min(s.drawsAgainIn ?? rest, rest);
    return;
  }
  read();
  const took = performance.now() - from;
  shown.readsAgainAt = took > QUICK_MS && !drawsAtOnce(s.deps) ? from + 5 * took : 0;
}

/**
 * Put blocks where the ones `isOld` picks are, or else after the block at `after`, or at the end.
 * Only `next` is drawn; the rows of all others stay as they are.
 */
function putBlock(s: TuiSessionState, next: TranscriptBlock | undefined, isOld?: (b: TranscriptBlock) => boolean, after = -1): void {
  const { transcriptBlocks: blocks, transcriptLines: lines } = s;
  const add = (block: TranscriptBlock, rows: readonly TranscriptRow[]): void => {
    blocks.push(block);
    for (const row of rows) lines.push(row);
  };
  const firstOld = isOld ? blocks.findIndex(isOld) : -1;
  if (firstOld < 0 && (!next || after < 0 || after === blocks.length - 1)) {
    if (next) add(next, drawBlock(s, next));
    return;
  }
  const at = firstOld >= 0 ? firstOld : after + 1;
  let row = 0;
  for (let i = 0; i < at; i += 1) row += blocks[i]!.renderedCount;
  // Drawing a block that is there already changes how many rows it has.
  const behind = blocks.splice(at).map((block) => ({ block, count: block.renderedCount }));
  const theirs = lines.splice(row);
  if (next) add(next, drawBlock(s, next));
  row = 0;
  for (const { block, count } of behind) {
    if (!isOld?.(block)) add(block, theirs.slice(row, row + count));
    row += count;
  }
}

const isReplyBlock = (id: string) => (b: TranscriptBlock): boolean =>
  b.kind === 'tree' ? b.tree.id === id : (b.kind === 'lines' || b.kind === 'markdown') && b.replyId === id;

function stopStream(s: TuiSessionState): void {
  s.streamedReplyId = null;
  s.streamedRawMarkdown = '';
  s.mdStream.reset();
}

/** What a reply that is all text says. */
const replyText = (m: MessageRecord): string => [...partTexts(partsOf(m), m.content).values()].join('\n\n');

/** Take over what has come of the replies since the last frame: many pieces of a long one can come between two. */
function readNewestText(s: TuiSessionState): void {
  for (const block of s.transcriptBlocks.filter((b) => b.kind === 'markdown' && b.newest !== undefined)) {
    if (block.kind !== 'markdown' || !block.newest) continue;
    const { newest } = block;
    readReply(s, block, newest, () => {
      const text = replyText(newest);
      block.newest = undefined;
      if (text === block.source) return;
      block.source = text;
      putBlock(s, block, (b) => b === block);
    });
  }
}

/** Draw what is new of a reply that is all text so far. */
function streamReply(s: TuiSessionState, id: string, text: string): void {
  if (s.streamedReplyId !== id || !text.startsWith(s.streamedRawMarkdown)) {
    stopStream(s);
    if (!text) return;
    s.streamedReplyId = id;
    putBlock(s, { kind: 'lines', lines: [], renderedCount: 0, replyId: id }, isReplyBlock(id));
  }
  const rows = s.mdStream.pushRows(text.slice(s.streamedRawMarkdown.length));
  s.streamedRawMarkdown = text;
  if (rows.length === 0) return;
  const lines = markdownTranscriptRows(s, rows);
  putBlock(s, { kind: 'lines', lines, renderedCount: lines.length, replyId: id }, undefined, s.transcriptBlocks.findLastIndex(isReplyBlock(id)));
}

/** Show a reply as it is now: text on its own as it is written, and everything else, such as files it has, as a tree. */
function showReply(s: TuiSessionState, m: MessageRecord, isOver: boolean, tree = createTurnTree(m.id)): void {
  const wasShown = s.shownMessages.has(m.id);
  const isIts = isReplyBlock(m.id);
  const isEnd = (b: TranscriptBlock): boolean => b.kind === 'end' && b.endOf === m.id;
  // The newest reply is asked for most.
  const shown = wasShown ? s.transcriptBlocks.findLast((b) => isIts(b)) : undefined;
  const known = wasShown ? s.transcriptBlocks.findLast(isEnd) : undefined;
  // What was cleared does not come back.
  const isGone = !shown && isOver && wasShown && s.replyId !== m.id;
  if (isGone && !known) return;
  s.shownMessages.add(m.id);
  const parts = partsOf(m);
  if (isGone || shown?.kind === 'tree') {
    // There is only its end, or it is drawn from the message.
  } else if (parts.some((p) => p.kind !== 'text') || m.attachments?.length) {
    if (s.streamedReplyId === m.id) stopStream(s);
    putBlock(s, { kind: 'tree', tree, renderedCount: 0 }, shown && isIts);
  } else if (shown?.kind === 'markdown' && shown.long) {
    shown.newest = m;
  } else {
    const text = replyText(m);
    if (!isOver && !isLongText(text)) {
      streamReply(s, m.id, text);
    } else if (shown?.kind !== 'markdown' || shown.source !== text) {
      if (s.streamedReplyId === m.id) stopStream(s);
      if (text.trim()) putBlock(s, { kind: 'markdown', source: text, renderedCount: 0, replyId: m.id }, shown && isIts);
    }
  }
  if (!isOver) {
    s.replyId = m.id;
    return;
  }
  showReplyEnd(s, m, known);
  if (s.replyId === m.id) s.replyId = null;
}

/** Show how a reply ended below it. `known` is the end that stands there now. */
function showReplyEnd(s: TuiSessionState, m: MessageRecord, known: TranscriptBlock | undefined): void {
  const end: ReplyEnd = {
    ...(m.usage ? { usage: m.usage } : {}),
    word: endWord(m),
    ...(m.error ? { error: m.error } : {}),
  };
  if (known?.kind !== 'end' || known.end.usage !== end.usage || known.end.word !== end.word || known.end.error !== end.error) {
    putBlock(s, { kind: 'end', endOf: m.id, end, renderedCount: 0 }, known && ((b) => b === known), s.transcriptBlocks.findLastIndex(isReplyBlock(m.id)));
  }
}

/** What a reply used stands below the part of it that goes on, and no longer below the one before. */
function moveUsage(s: TuiSessionState, messages: readonly MessageRecord[], newest: MessageRecord | undefined): void {
  if (newest?.turnId === undefined) return;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (m.role !== 'assistant') continue;
    if (m.turnId !== newest.turnId) return;
    if (m === newest || m.usage) continue;
    const known = s.transcriptBlocks.findLast((b) => b.kind === 'end' && b.endOf === m.id);
    if (known?.kind === 'end' && known.end.usage) showReplyEnd(s, m, known);
  }
}

type CardBlock = Extract<TranscriptBlock, { kind: 'card' }>;

/** Show a message of the user's, in place of the card it had while it was being sent from here. */
function showUserMessage(s: TuiSessionState, m: MessageRecord): void {
  s.shownMessages.add(m.id);
  const sent = sentParts(m.content);
  const { text } = sent;
  // The service adds the files that are named in the text.
  const own = s.transcriptBlocks.findLast((b) => b.kind === 'card' && b.sent !== undefined
    && (b.sent.messageId === undefined ? b.sent.content !== undefined && sentParts(b.sent.content).text === text : b.sent.messageId === m.id));
  if (own) putBlock(s, undefined, (b) => b === own);
  const drawn = own?.kind === 'card' && own.text === text ? own.drawn : undefined;
  putBlock(s, {
    kind: 'card', messageId: m.id, text, withIt: withItNotice(sent), renderedCount: 0,
    ...(m.attachments?.length ? { withFiles: m } : {}), ...(drawn ? { drawn } : {}),
  });
}

/** Show why the program went on by itself, where the user's message stands otherwise. */
function showOwnTurn(s: TuiSessionState, m: MessageRecord): void {
  s.shownMessages.add(m.id);
  appendTextToTranscript(s, `\n${ansiWrap(getTuiTheme(s).muted, sanitizeDisplayText(shownMessage(m)))}\n`);
}

/** Show that the messages before this are shortened for the model; opened, the row shows what the model reads instead. */
function showSummary(s: TuiSessionState, m: MessageRecord, tree = createTurnTree(m.id)): void {
  s.shownMessages.add(m.id);
  putBlock(s, { kind: 'tree', tree, renderedCount: 0 });
}

/** Show what is about to be sent from here. */
export function showSentPrompt(s: TuiSessionState, text: string): SentPrompt {
  const sent: SentPrompt = {};
  putBlock(s, { kind: 'card', text, withIt: '', sent, renderedCount: 0 });
  return sent;
}

/** `sent` goes out as `content`, or did and is now the message `messageId`. */
export function updateSentPrompt(s: TuiSessionState, sent: SentPrompt, content: string, messageId?: string): void {
  sent.content = content;
  sent.messageId = messageId;
  const card = s.transcriptBlocks.find((b): b is CardBlock => b.kind === 'card' && b.sent === sent);
  if (!card) return;
  const waiting = s.client.getState().queuedBySession[s.activeSessionId] ?? [];
  if (messageId !== undefined && (s.shownMessages.has(messageId) || waiting.some(({ id }) => id === messageId))) {
    // It came back worded differently before its id was known here, or waits for the reply to end and stands with the others that do.
    putBlock(s, undefined, (b) => b === card);
    return;
  }
  const withIt = withItNotice(sentParts(content));
  if (withIt !== card.withIt) putBlock(s, { ...card, withIt }, (b) => b === card);
}

/** A message that was not sent, or waits for its turn, is no longer shown in the chat. */
export function dropSentPrompt(s: TuiSessionState, sent: SentPrompt | string): void {
  const card = s.transcriptBlocks.find((b) => b.kind === 'card' && b.sent && (b.sent === sent || b.sent.messageId === sent));
  if (card) putBlock(s, undefined, (b) => b === card);
}

/** Show the messages that came since the last one shown, whoever sent them, and bring the replies up to date. */
export function syncMessages(s: TuiSessionState): void {
  const messages = activeMessages(s);
  let shown = messages.length;
  while (shown > 0 && !s.shownMessages.has(messages[shown - 1]!.id)) shown -= 1;
  const newestAt = messages.findLastIndex((m) => m.role === 'assistant');
  const newest = messages[newestAt];
  const before = s.replyId !== null && s.replyId !== newest?.id ? messages.find((m) => m.id === s.replyId) : undefined;
  if (before) showReply(s, before, true);
  if (newest && newestAt < shown) showReply(s, newest, isWhole(newest));
  for (const m of messages.slice(shown)) showMessage(s, m, newest);
  moveUsage(s, messages, newest);
}

/** Shows the replies whose text only came after their end. `before`: the messages as they were until now. */
export function showLateTexts(s: TuiSessionState, before: readonly MessageHere[] | undefined): void {
  const messages = activeMessages(s);
  if (!before || before === messages) return;
  const late = new Set(before.flatMap(({ id, isTextOnItsWay }) => (isTextOnItsWay ? [id] : [])));
  if (late.size === 0) return;
  const come = messages.filter(({ id, isTextOnItsWay }) => late.has(id) && !isTextOnItsWay);
  if (come.length === 0) return;
  const newest = messages.findLast((m) => m.role === 'assistant');
  if (come.every((m) => m === newest)) syncMessages(s);
  // The next reply stands below it already.
  else hydrateSessionTranscript(s);
}

/** In the chat of the assistant a day begins with its first message, and what nobody asked for says what it is about. */
function showAside(s: TuiSessionState, { id, createdAt, unasked, happened }: MessageRecord): void {
  const isNewDay = getActiveSession(s).assistant === true && (s.shownDay === undefined || !isSameDay(s.shownDay, createdAt));
  s.shownDay = createdAt;
  if (isNewDay || unasked || happened) putBlock(s, { kind: 'aside', aside: { messageId: id, at: createdAt, isNewDay, unasked, happened }, renderedCount: 0 });
}

function showMessage(s: TuiSessionState, m: MessageHere, newest: MessageRecord | undefined, tree?: TurnTree): void {
  showAside(s, m);
  if (m.happened) s.shownMessages.add(m.id);
  else if (m.ownTurn) showOwnTurn(s, m);
  else if (m.isSummary) showSummary(s, m, tree);
  else if (m.role === 'user') showUserMessage(s, m);
  else if (m.role === 'assistant') showReply(s, m, isWhole(m) || m !== newest, tree);
  else s.shownMessages.add(m.id);
}

/** The theme's and terminal's colours as text, and how the terminal draws signs. */
export const themeKeyOf = (s: TuiSessionState, theme: TuiThemePalette): string => [...Object.values(theme), s.probedPalette?.background, signColumnsKey()].join(' ');

/** The selected look of reply rows, kept so an unchanged screen is made of unchanged rows. */
const selectedRows = new WeakMap<Line, { readonly themeKey: string; readonly line: Line }>();

/** The rows of the transcript that can be selected, and what each stands for. */
export interface SelectableRows {
  readonly lines: ReadonlyArray<TreeRow | GroupLink>;
  readonly blocks: readonly PaintedWorkTreeBlock[];
}

/** A group that may have rows to select which aren't known, and before which row of `SelectableRows` it stands. */
interface HidingGroup {
  readonly group: RowGroup;
  readonly before: number;
}

/** The replies that are on the screen or up to `around` rows from it, as they stood in the last frame. */
function repliesAround(s: TuiSessionState, trees: readonly TurnTree[], around: number): ReadonlySet<TurnTree> {
  const { from, to } = s.compositor.itemsAround(around);
  const ids = new Set((s.blockStarts ?? []).flatMap(({ id, item }, i, all) => (item < to && (all[i + 1]?.item ?? Infinity) > from ? [id] : [])));
  return new Set(trees.filter((tree) => ids.has(tree.id)));
}

/** Has the replies around the screen there row by row, and the others as one group each. */
function placeAroundScreen(s: TuiSessionState, { cols, focus }: TurnTreePaintContext): void {
  const trees = transcriptTrees(s);
  if (trees.length === 0) return;
  const { rows } = s.getSize();
  // Then they take as many rows as before.
  s.compositor.settleAround(SCREENS_AROUND * rows, (from, by) => moveSelectedRows(s, from, by));
  const near = repliesAround(s, trees, SCREENS_AROUND * rows);
  placeReplies(trees, near, { cols, focusedId: focus.getFocusedId(), newestRows: (SCREENS_AROUND + 1) * rows });
}

/** Whether the screen got to a reply that stood there as one group. Its rows can't be selected or opened before the next frame. */
export function hasFarReplyOnScreen(s: TuiSessionState): boolean {
  return [...repliesAround(s, transcriptTrees(s), 0)].some((tree) => tree.isFar);
}

export function isInFarReply(s: TuiSessionState, historyRow: number): boolean {
  return s.compositor.getLastFrame()?.historyLines.itemOf(historyRow) instanceof FarReply;
}

/** The row of `cachedWorkTree` that the key for it goes to: the lowest on the screen, or else the last one above it. `draw` draws a frame. */
export function rowToSelect(s: TuiSessionState, draw: () => void): number | undefined {
  const visible = lastVisibleTreeRow(s);
  if (visible !== undefined) return visible;
  const trees = new Map<unknown, TurnTree>(transcriptTrees(s).map((tree) => [tree.id, tree]));
  const { to } = s.compositor.itemsAround(0);
  const above = trees.get(s.blockStarts?.findLast(({ id, item }) => item < to && trees.has(id))?.id);
  if (above?.isFar) {
    bringNear(above);
    draw();
  }
  const frame = s.compositor.getLastFrame();
  const { blocks, lines } = s.cachedWorkTree;
  return blocks.findLast(({ startRow }) => {
    const line = lines[startRow];
    const at = !line || isRowGroup(line) ? -1 : s.compositor.rowOf(line);
    return at >= 0 && at < (frame?.scrollTop ?? 0) + (frame?.transcriptHeight ?? 0);
  })?.startRow;
}

/** For the key that goes to the next thing that failed. True when that is in a reply which is there row by row only with the next frame. */
export function bringNextProblem(s: TuiSessionState): boolean {
  const trees = transcriptTrees(s);
  const { blocks } = s.cachedWorkTree;
  const focusedAt = blocks.findIndex(({ id }) => id === s.workTreeFocus.getFocusedId());
  const treeOf = new Map(trees.flatMap((tree, i) => tree.painted.blocks.map(({ id }) => [id, i] as const)));
  const last = blocks.slice(0, focusedAt + 1).findLast(({ id }) => treeOf.has(id));
  const at = last ? treeOf.get(last.id)! : -1;
  if (blocks.slice(focusedAt + 1).some(({ id, problem }) => problem && treeOf.get(id) === at)) return false;
  for (const tree of [...trees.slice(at + 1), ...trees.slice(0, at + 1)]) {
    if (!tree.isFar) {
      if (tree.painted.blocks.some(({ problem }) => problem)) return false;
    } else if (s.paintsWith && hasProblem(tree)) {
      // It can be in an agent that is folded.
      const isThere = paintTurnTree(tree, s.paintsWith).blocks.some(({ problem }) => problem);
      if (isThere) bringNear(tree);
      else forgetRows(tree);
      if (isThere) return true;
    }
  }
  return false;
}

/**
 * The transcript in order: its text lines, with each turn's painted rows where the turn happened.
 * `cachedWorkTree` gets the rows of it that can be selected.
 */
export function layoutTranscript(s: TuiSessionState, ctx: TurnTreePaintContext): readonly TranscriptRow[] {
  s.drawsAgainIn = undefined;
  s.searchesUntil = undefined;
  s.paintsWith = ctx;
  refreshTrees(s);
  readNewestText(s);
  placeAroundScreen(s, ctx);
  const until = performance.now() + LOOK_MS;
  let laid = layOut(s, ctx);
  while (showNextLinks(s, laid.hiding, ctx, until)) laid = layOut(s, ctx);
  return laid.rows;
}

/** How long one frame draws parts of long texts only to find rows to select in them. The next one goes on with it. */
const LOOK_MS = 25;

/** Whether there is time in this frame to paint one more reply that is only searched. The next frame goes on with them. */
function canSearchFarReply(s: TuiSessionState): boolean {
  if (drawsAtOnce(s.deps)) return true;
  const now = performance.now();
  s.searchesUntil ??= now + LOOK_MS;
  if (now < s.searchesUntil) return true;
  s.drawsAgainIn = 0;
  return false;
}

/** Draws groups until the next row to select above and below the selected one is known, for the keys that go there. True when that showed new ones. */
function showNextLinks(s: TuiSessionState, hiding: readonly HidingGroup[], { focus, cols }: TurnTreePaintContext, until: number): boolean {
  const { blocks } = s.cachedWorkTree;
  const id = focus.getFocusedId();
  const at = hiding.length > 0 && id !== undefined ? blocks.findIndex((b) => b.id === id) : -1;
  if (at < 0) return false;
  const row = blocks[at]!.startRow;
  const last = blocks[at - 1]?.startRow ?? -1;
  const next = blocks[at + 1]?.startRow ?? Infinity;
  const showsLink = (groups: readonly HidingGroup[]): boolean => {
    for (const { group } of groups) {
      if (group instanceof FarReply) {
        bringNear(group.tree);
        return true;
      }
      if (!group.hidesLinks()) continue;
      if (performance.now() > until) {
        s.drawsAgainIn = 0;
        return false;
      }
      group.rows(cols);
      if (group.links().length > 0) return true;
    }
    return false;
  };
  const isAbove = showsLink(hiding.filter(({ before }) => before > last && before <= row).reverse());
  const isBelow = showsLink(hiding.filter(({ before }) => before > row && before <= next));
  return isAbove || isBelow;
}

/** The reply that failed, while it is the last of the chat and nothing goes on there since: something can be done about it. */
function replyToMendNow(s: TuiSessionState): string | undefined {
  const failed = failedAtTheEnd(activeMessages(s));
  if (!failed || failed.id === s.retriedReply || isTurnRunning(s)) return undefined;
  return s.entered.some(({ sessionId }) => sessionId === s.activeSessionId) ? undefined : failed.id;
}

/** What the open chat waits for now, unless the person has just let it go on. */
function openWait(s: TuiSessionState): SessionSuspensionSummary | undefined {
  const wait = getActiveSession(s).status === 'suspended' ? s.client.getState().suspendedBySession?.[s.activeSessionId] : undefined;
  return wait?.suspensionId === s.endedWait ? undefined : wait;
}

/** The rows at the end of a chat that waits, with which it goes on at once. */
function waitRows(s: TuiSessionState, look: OfferedLook, key: string): readonly Line[] {
  const wait = openWait(s);
  if (!wait) return [];
  const rowsOf = offeredRows({ replyId: wait.suspensionId, reason: waitText(wait) }, look);
  return [...rowsOf('Go on now', 'go-on'), ...rowsOf(howToChoose(1, key))];
}

/** The last steps in the browser. */
const lastInBrowser = (blocks: readonly TranscriptBlock[]): TranscriptBlock | undefined =>
  blocks.findLast((block) => block.kind === 'tree' && block.tree.events.some((ev) => ev.kind === 'bead' && ev.isInBrowser));

function layOut(s: TuiSessionState, ctx: TurnTreePaintContext): { readonly rows: readonly TranscriptRow[]; readonly hiding: readonly HidingGroup[] } {
  const hiding: HidingGroup[] = [];
  const failedReply = replyToMendNow(s);
  const offeredLook: OfferedLook = { theme: ctx.theme, isPlain: s.deps.noColor, cols: ctx.cols };
  const focusKey = keyOfAction(s.keybindings, 'work-tree.focus');
  const toBrowser = browserStepRows(s, offeredLook);
  const inBrowser = toBrowser.length > 0 ? lastInBrowser(s.transcriptBlocks) : undefined;
  const guide = guideOfChat(s, {
    failed: failedReply === undefined ? undefined : activeMessages(s).find(({ id }) => id === failedReply),
    isEmpty: s.transcriptBlocks.length === 0 && s.transcriptLines.length === 0,
  }, offeredLook, focusKey);
  const wayOn = [...(inBrowser ? [] : toBrowser), ...waitRows(s, offeredLook, focusKey), ...browserRows(s, offeredLook, focusKey), ...guide];
  const canSelect = (row: TranscriptRow): row is Line =>
    isLine(row) && (row[0]?.opens ?? row[0]?.folds ?? row[0]?.offers?.way ?? row[0]?.file ?? row[0]?.about) !== undefined;
  const mayHaveLinks = (row: TranscriptRow): boolean => (isRowGroup(row) ? row.links().length > 0 || row.hidesLinks() : canSelect(row));
  s.blockStarts = undefined;
  if (wayOn.length === 0 && !s.transcriptBlocks.some((b) => b.kind === 'tree') && !s.transcriptLines.some(mayHaveLinks)) {
    s.cachedWorkTree = { lines: [], blocks: [] };
    return { rows: s.transcriptLines, hiding };
  }
  const rows: TranscriptRow[] = [];
  const starts: BlockStart[] = [];
  const treeLines: Array<TreeRow | GroupLink> = [];
  const treeBlocks: PaintedWorkTreeBlock[] = [];
  let textRow = 0;
  const timesSeen = new Map<string, number>();
  const farLook: FarLook = { paintsWith: () => s.paintsWith ?? ctx, canSearch: () => canSearchFarReply(s) };
  const selectedLook: SelectedLook = {
    look: ctx.themeKey,
    paint: (line) => selectTextRow(line, LANE_GLYPHS[detectLaneGlyphMode()].focusBar, getThemeTokens(ctx.theme)),
  };
  const pushLinks = (group: RowGroup): void => {
    if (group.hidesLinks()) hiding.push({ group, before: treeLines.length });
    let selected: number | undefined;
    for (const link of group.links()) {
      const block = linkBlock(link, link.name, treeLines.length, group.ownerId);
      if (block.id === ctx.focus.getFocusedId()) selected = link.at;
      treeBlocks.push(block);
      treeLines.push(link);
    }
    group.select(selected, selectedLook);
  };
  const pushSelectable = (line: Line): void => {
    const { opens, folds, offers, file, about } = line[0]!;
    const source = (opens ?? folds)?.id ?? about?.messageId ?? (file ? `${file.messageId}:${file.fileId}` : `${offers?.replyId}:${offers?.way}`);
    const nth = (timesSeen.get(source) ?? 0) + 1;
    timesSeen.set(source, nth);
    const block = textRowBlock(line, `${source}:${nth}`, treeLines.length)!;
    let shown = line;
    if (ctx.focus.getFocusedId() === block.id) {
      const known = selectedRows.get(line);
      shown = known?.themeKey === ctx.themeKey ? known.line : selectedLook.paint(line);
      selectedRows.set(line, { themeKey: ctx.themeKey, line: shown });
    }
    treeBlocks.push(block);
    treeLines.push(shown);
    rows.push(shown);
  };
  const pushText = (count: number): void => {
    for (const end = Math.min(s.transcriptLines.length, textRow + count); textRow < end; textRow += 1) {
      const row = s.transcriptLines[textRow]!;
      const offers = isLine(row) ? row[0]?.offers : undefined;
      if (offers && offers.replyId !== failedReply) continue;
      if (canSelect(row)) {
        pushSelectable(row);
        continue;
      }
      rows.push(row);
      if (isRowGroup(row)) pushLinks(row);
    }
  };
  for (const block of s.transcriptBlocks) {
    if (block.kind !== 'tree') {
      noteStart(starts, block, rows.length);
      pushText(block.renderedCount);
      continue;
    }
    if (block.tree.isFar) {
      const hasGap = rows.at(-1) === '';
      if (hasGap) rows.pop();
      noteStart(starts, block, rows.length);
      const group = farReply(block.tree, ctx.cols, hasGap, farLook);
      forgetRows(block.tree);
      rows.push(group);
      hiding.push({ group, before: treeLines.length });
      continue;
    }
    const painted = paintTurnTree(block.tree, ctx);
    // The names of the columns stand on the blank row above the turn when there is one.
    if (painted.columnNames && rows.at(-1) === '') rows.pop();
    noteStart(starts, block, rows.length);
    if (painted.columnNames) rows.push(painted.columnNames);
    // Rows to select inside a group come after it, so the rows below have other numbers than in the turn.
    const numbers: number[] = [];
    const firstLink = treeBlocks.length;
    for (const line of painted.lines) {
      numbers.push(treeLines.length);
      rows.push(line);
      treeLines.push(line);
      if (isRowGroup(line)) pushLinks(line);
    }
    const links = treeBlocks.splice(firstLink);
    const own = painted.blocks.map((b) => ({
      ...b,
      startRow: numbers[b.startRow]!,
      endRow: numbers[b.endRow]!,
      ...(b.moreRow !== undefined ? { moreRow: numbers[b.moreRow]! } : {}),
    }));
    for (const b of links.length > 0 ? [...own, ...links].sort((x, y) => x.startRow - y.startRow) : own) treeBlocks.push(b);
    if (block === inBrowser) for (const row of toBrowser) pushSelectable(row);
  }
  for (const row of wayOn) {
    if (canSelect(row)) pushSelectable(row);
    else rows.push(row);
  }
  s.cachedWorkTree = { lines: treeLines, blocks: treeBlocks };
  s.blockStarts = starts;
  return { rows, hiding };
}

/** A reply can take several blocks while it is written, and other ones afterwards. */
function noteStart(starts: BlockStart[], block: TranscriptBlock, item: number): void {
  const known = block.kind === 'tree' ? block.tree.id
    : block.kind === 'card' ? block.messageId
      : block.kind === 'aside' ? block.aside.messageId
        : block.kind === 'end' ? `end:${block.endOf}` : block.replyId;
  const id = known ?? block;
  if (starts.at(-1)?.id !== id) starts.push({ id, item });
}

/** From which row of the last `layoutTranscript` on each block stands there. */
export function blockStarts(s: TuiSessionState): readonly BlockStart[] {
  if (s.blockStarts) return s.blockStarts;
  let item = 0;
  const starts: BlockStart[] = [];
  for (const block of s.transcriptBlocks) {
    noteStart(starts, block, item);
    item += block.renderedCount;
  }
  s.blockStarts = starts;
  return starts;
}

/** A row of `cachedWorkTree` as it stands on the screen, while it is drawn. */
export function shownTreeRow(s: TuiSessionState, row: number): Line | undefined {
  const line = s.cachedWorkTree.lines[row];
  if (line === undefined || isRowGroup(line)) return undefined;
  return Array.isArray(line) ? line : line.group.shown(line.at);
}

/** The rows from this one on have other numbers now; what is selected goes with them. */
export function moveSelectedRows(s: TuiSessionState, from: number, by: number): void {
  s.selection.moveRows(from, by);
  s.kbSelCursor = movedPoint(s.kbSelCursor, from, by);
}

/** Bring a row of `cachedWorkTree` into view, wherever its turn sits in the transcript. */
export function scrollToTreeRow(s: TuiSessionState, row: number): void {
  const line = s.cachedWorkTree.lines[row];
  const frame = s.compositor.getLastFrame();
  if (!line || isRowGroup(line) || !frame) return;
  const at = s.compositor.rowOf(line);
  // A row that is already on screen stays where it is.
  if (at < 0 || (at >= frame.scrollTop && at < frame.scrollTop + frame.transcriptHeight)) return;
  // What stands around it then is drawn first: that can take more or fewer rows than was thought.
  s.compositor.settleBetween(at - frame.transcriptHeight, at + frame.transcriptHeight, (from, by) => moveSelectedRows(s, from, by));
  s.compositor.scrollToHistoryRow(s.compositor.rowOf(line));
}

/** The number of a drawn row in `cachedWorkTree`, or -1. */
function numberOf({ lines }: SelectableRows, line: Line): number {
  const at = lines.findIndex((row) => row === line || (!isRowGroup(row) && !Array.isArray(row) && row.group.shown(row.at) === line));
  return at >= 0 ? at : lines.findIndex((row) => isRowGroup(row) && row.has(line));
}

/** The lowest row of `cachedWorkTree` that is on screen. */
export function lastVisibleTreeRow(s: TuiSessionState): number | undefined {
  const frame = s.compositor.getLastFrame();
  if (!frame || s.cachedWorkTree.lines.length === 0) return undefined;
  for (let at = Math.min(frame.historyLines.length, frame.scrollTop + frame.transcriptHeight) - 1; at >= Math.max(0, frame.scrollTop); at -= 1) {
    const row = treeRowAt(s, at);
    if (row >= 0) return row;
  }
  return undefined;
}

/** Which row of `cachedWorkTree` is at a transcript row, or -1. */
export function treeRowAt(s: TuiSessionState, historyRow: number): number {
  const line = historyRow < 0 ? undefined : s.compositor.getLastFrame()?.historyLines.at(historyRow);
  return line ? numberOf(s.cachedWorkTree, line) : -1;
}

/** The row of a turn's work under a transcript row, if there is one there. */
export function treeBlockAt(s: TuiSessionState, historyRow: number): PaintedWorkTreeBlock | undefined {
  const row = treeRowAt(s, historyRow);
  return row < 0 ? undefined : s.cachedWorkTree.blocks.find((b) => row >= b.startRow && row <= b.endRow);
}

/**
 * The key that stops the reply that runs in the session. In an agent's session Esc goes back to where it was opened from,
 * and beside a command typed with `!` it stops that.
 */
export function stopKey(s: TuiSessionState): 'esc' | 'ctrl+c' {
  return s.openedFrom.length > 0 || s.typedCommands.has(s.activeSessionId) ? 'ctrl+c' : 'esc';
}

/** What is going on right now, for the line above the composer. */
export function describeRunning(s: TuiSessionState): string {
  if (isStopping(s.client.getState(), s.activeSessionId)) {
    return `Stopping… Press ${stopKey(s) === 'esc' ? 'Esc' : 'Ctrl+C'} again to end the program at once`;
  }
  const elsewhere = shownElsewhere(s) ?? askedElsewhereLine(s.client.getState().rights, getActiveSession(s));
  if (elsewhere) return elsewhere;
  let calls = 0;
  const agents = new Set<string>();
  for (const tree of transcriptTrees(s)) {
    if (!isTreeRunning(tree)) continue;
    for (const ev of tree.events) {
      if (ev.kind === 'bead' && ev.status === 'running' && ev.id.startsWith('tool:')) calls += 1;
      else if ((ev.kind === 'spawn' || ev.kind === 'bead') && ev.agentId && ev.elapsedMs === undefined) agents.add(ev.agentId);
    }
  }
  return [
    calls > 0 ? `${calls} running` : 'Thinking…',
    agents.size > 0 ? countOf(agents.size, 'agent') : undefined,
  ].filter(Boolean).join(' · ');
}

/** Something in a drawn reply is still going on: an agent can work on after the turn that started it. */
export const isTreeRunning = (tree: TurnTree): boolean => (tree.painted.live?.length ?? 0) > 0;

export function pushRenderedLines(s: TuiSessionState, raw: string, isError = false, allowOsc8 = false): string[] {
  const inColour = isError ? inErrorColour(s) : undefined;
  // Strip untrusted OSC 8 hyperlinks by default (preventing `!cmd` / plugin / external output
  // from injecting spoofed clickable hyperlinks); preserve validated OSC 8 only for trusted markdown renders.
  const clean = allowOsc8 ? sanitizeTranscriptAnsi(raw.replace(/\r\n?/g, '\n')) : stripDangerousAnsi(withLinesAsTheyEnded(raw));
  const pieces = clean.split('\n');
  if (pieces.length > 1 && pieces[pieces.length - 1] === '') pieces.pop();
  return inColour ? pieces.map(inColour) : pieces;
}

function inErrorColour(s: TuiSessionState): (line: string) => string {
  const { danger } = getTuiTheme(s);
  return (line) => ansiWrap(danger, line);
}

/** Text that is no reply, as rows. */
function textRows(s: TuiSessionState, raw: string, isError = false): readonly TranscriptRow[] {
  if (!isLongText(raw)) return pushRenderedLines(s, raw, isError);
  const inColour = isError ? inErrorColour(s) : (line: string): string => line;
  const { cols } = s.getSize();
  const text = withLinesAsTheyEnded(raw);
  return textGroups(
    text.endsWith('\n') ? text.slice(0, -1) : text,
    'text',
    { cols, width: Math.max(2, cols - 4), text: stripDangerousAnsi },
    (piece) => stripDangerousAnsi(piece).split('\n').map(inColour),
  );
}

function markdownTranscriptRows(s: TuiSessionState, rows: readonly MarkdownRow[]): TranscriptRow[] {
  const cols = s.getSize().cols;
  return rows.flatMap((row) => (row.table || row.opens || row.code ? [markdownToTranscriptRow(row, cols)] : pushRenderedLines(s, row.text, false, true)));
}

/** Counts the long texts that belong to no reply, to tell them apart. */
let longTexts = 0;

function renderMarkdownBlock(s: TuiSessionState, block: Extract<TranscriptBlock, { kind: 'markdown' }>): readonly TranscriptRow[] {
  const { cols } = s.getSize();
  const columns = Math.max(40, cols - 4);
  const theme = getTuiTheme(s);
  const options = {
    syntaxHighlighter: s.syntaxHighlighter,
    inlineImages: false,
    isCodeOpen: (id: string) => s.workTreeFocus.getExpandedIds().has(id),
    terminalBg: () => s.probedPalette?.background,
  };
  block.long ??= new LongMarkdown(block.replyId ?? `text:${longTexts += 1}`);
  return block.long.rows(block.source, { cols, columns, theme, themeKey: themeKeyOf(s, theme), options });
}

function cardRows(s: TuiSessionState, block: CardBlock): readonly TranscriptRow[] {
  const theme = getTuiTheme(s);
  const { cols } = s.getSize();
  const look = `${cols} ${themeKeyOf(s, theme)}`;
  if (block.drawn?.look !== look) block.drawn = { look, rows: userMessageRows(block.text, cols, theme, s.deps.noColor, 'message') };
  const card = block.drawn.rows;
  const files = block.withFiles ? messageFileRows(block.withFiles, theme, s.deps.noColor, cols) : [];
  const gap = files.length > 0 && card.at(-1) === '' ? [''] : [];
  return files.length > 0 || block.withIt
    ? [...card.slice(0, card.length - gap.length), ...files, ...gap, ...(block.withIt ? pushRenderedLines(s, block.withIt) : [])]
    : card;
}

/** The rows a block takes in `transcriptLines`. */
function drawBlock(s: TuiSessionState, block: TranscriptBlock): readonly TranscriptRow[] {
  const rows = ((): readonly TranscriptRow[] => {
    switch (block.kind) {
      case 'lines': return block.lines;
      case 'markdown': return renderMarkdownBlock(s, block);
      case 'card': return cardRows(s, block);
      case 'end': return drawReplyEnd(s, block);
      case 'aside': return asideRows(block.aside, { theme: getTuiTheme(s), isPlain: s.deps.noColor, cols: s.getSize().cols });
      case 'tree': return [];
    }
  })();
  block.renderedCount = rows.length;
  return rows;
}

function drawReplyEnd(s: TuiSessionState, { endOf, end: { usage, word, error } }: Extract<TranscriptBlock, { kind: 'end' }>): readonly TranscriptRow[] {
  const theme = getTuiTheme(s);
  const failedRows = (reason: string): readonly TranscriptRow[] => {
    return failedReplyRows({
      id: endOf,
      reason,
      isOfProgram: programOf(getActiveSession(s)) !== undefined,
      canRetry: newestAsked(activeMessages(s)) !== undefined,
      isLimited: s.client.getState().rights !== undefined,
      key: keyOfAction(s.keybindings, 'work-tree.focus'),
    }, theme, s.deps.noColor, s.getSize().cols);
  };
  const cost = usage && costText(usage);
  return [
    ...(usage && s.showUsage ? [ansiWrap(theme.muted, `[usage: ${usage.inputTokens} in / ${usage.outputTokens} out${cost ? ` · ${cost}` : ''}]`)] : []),
    ...(word === 'cancelled' || word === 'cut off' ? [ansiWrap(theme.warning, word === 'cancelled' ? '[Stopped]' : '[Cut off]')] : []),
    // What can be done about that stands at the end of the chat.
    ...(word === 'failed' && error === NO_MODEL_YET ? ['', `  ${ansiWrap(theme.muted, 'Nothing could answer this yet.')}`, ''] : word === 'failed' && error ? failedRows(error) : ['']),
  ];
}

export function rebuildTranscriptLines(s: TuiSessionState): void {
  s.transcriptLines.length = 0;
  for (const block of s.transcriptBlocks) for (const row of drawBlock(s, block)) s.transcriptLines.push(row);
}

/** Whether replies show their thinking opened, and what they used. */
export function setReplyDetails(s: TuiSessionState, showThinking: boolean, showUsage: boolean): void {
  s.showThinking = showThinking;
  if (s.showUsage === showUsage) return;
  s.showUsage = showUsage;
  rebuildTranscriptLines(s);
}

export function appendTextToTranscript(s: TuiSessionState, raw: string, isError = false): void {
  const lines = textRows(s, raw, isError);
  putBlock(s, { kind: 'lines', lines, renderedCount: lines.length });
}

function keepNote(s: TuiSessionState, note: { readonly sessionId: string; readonly id: string; readonly text: string; readonly tone: 'plain' | 'error' }): void {
  // The text is on screen either way; it is only missing after the session is opened again.
  const { text } = note;
  const chars = MAX_SESSION_NOTE_CHARS - 64;
  const isLong = text.length > MAX_SESSION_NOTE_CHARS;
  const kept: Promise<unknown> = s.client.call('session.note', isLong
    ? { ...note, text: `${firstChars(text, chars)}\n… ${(text.length - chars).toLocaleString('en-US')} characters not kept …` }
    : note).catch(() => {}).finally(() => s.notesOnTheWay.delete(kept));
  s.notesOnTheWay.add(kept);
}

/** Show text that no message holds, and have the session keep it so it is there when the session is opened again. */
export function showNote(
  s: TuiSessionState,
  text: string,
  isError = false,
  id: string = crypto.randomUUID(),
  sessionId = s.activeSessionId,
): void {
  if (sessionId === s.activeSessionId) {
    if (s.shownNotes.has(id)) return;
    s.shownNotes.add(id);
    appendTextToTranscript(s, text, isError);
    // Said below by the key that ended the waiting, and now by the command that was waited for
    if (s.statusMessage === text.trim()) s.statusMessage = undefined;
  }
  if (/\S/.test(text)) keepNote(s, { sessionId, id, text, tone: isError ? 'error' : 'plain' });
}

/** Says what the open chat waits for, once for each wait. */
export function tellOfWait(s: TuiSessionState, wait = openWait(s)): void {
  if (wait) showNote(s, sanitizeDisplayText(waitText(wait)), false, `wait:${wait.suspensionId}`);
}

function putCommand(s: TuiSessionState, running: RunningCommand, text: string, hasEnded: boolean): void {
  const lines = textRows(s, text);
  putBlock(
    s,
    { kind: 'lines', lines, renderedCount: lines.length, ...(hasEnded ? {} : { command: running }) },
    (b) => b.kind === 'lines' && b.command === running,
  );
}

const commandText = (running: RunningCommand, shown?: number, note = ''): string =>
  [`$ ${running.command}`, running.text(shown).replace(/\n$/, ''), note].filter(Boolean).join('\n');

/** Show what the command that runs in the session on screen has written so far. */
export function showRunningCommand(s: TuiSessionState): void {
  const running = s.typedCommands.get(s.activeSessionId);
  if (running) putCommand(s, running, commandText(running), false);
}

/** Show how a command has ended, and have its session keep it with as much of its output as a note holds. */
export function showEndedCommand(s: TuiSessionState, sessionId: string, running: RunningCommand, note: string): void {
  const id = crypto.randomUUID();
  if (sessionId === s.activeSessionId) {
    s.shownNotes.add(id);
    putCommand(s, running, commandText(running, undefined, note), true);
  }
  const room = Math.max(4096, MAX_SESSION_NOTE_CHARS - running.command.length - note.length - 1024);
  keepNote(s, { sessionId, id, text: commandText(running, room, note), tone: 'plain' });
}

/** Show a note that came from the daemon, unless it was shown from here. One that says something else now changes where it is. */
export function showKeptNote(s: TuiSessionState, { id, text, tone }: SessionNote): void {
  const isIt = (b: TranscriptBlock): boolean => b.kind === 'lines' && b.noteId === id;
  if (s.shownNotes.has(id) && !s.transcriptBlocks.some(isIt)) return;
  s.shownNotes.add(id);
  const lines = textRows(s, text, tone === 'error');
  putBlock(s, { kind: 'lines', lines, renderedCount: lines.length, noteId: id }, isIt);
}

/** Draw what has arrived of the running reply again, for a terminal that changed size under it. */
export function redrawStreamedReply(s: TuiSessionState): void {
  const { streamedReplyId: id, streamedRawMarkdown: text } = s;
  if (id === null) return;
  stopStream(s);
  streamReply(s, id, text);
}

export function resetMidStreamBuffers(s: TuiSessionState): void {
  s.turnStartedAt = null;
  s.replyId = null;
  stopStream(s);
}

/** Draw the session on screen from what is kept of it: its messages, what they started, and the text shown between them. */
export function hydrateSessionTranscript(s: TuiSessionState): void {
  s.workTreeFocus.leaveFocus();
  s.selection.clear();
  s.kbSelCursor = null;
  const trees = new Map(transcriptTrees(s).map((t) => [t.id, t]));
  s.transcriptBlocks.length = 0;
  s.transcriptLines.length = 0;
  s.replyId = null;
  stopStream(s);
  s.shownMessages.clear();
  s.shownDay = undefined;
  s.shownNotes.clear();
  s.askedAgents.clear();
  for (const tree of trees.values()) {
    if (tree.failed.size === 0) continue;
    tree.failed.clear();
    tree.version += 1;
  }
  const messages = activeMessages(s);
  const notes = s.client.getState().notesBySession?.[s.activeSessionId] ?? [];
  const showNotes = (after: string | undefined): void => {
    for (const note of notes) if (note.afterMessageId === after) showKeptNote(s, note);
  };
  const newest = messages.findLast((m) => m.role === 'assistant');
  showNotes(undefined);
  for (const m of messages) {
    showMessage(s, m, newest, trees.get(m.id));
    if (m === newest && !hasEnded(m)) s.turnStartedAt = m.createdAt;
    showNotes(m.id);
  }
  // It may have begun while no terminal showed the chat.
  tellOfWait(s);
  showRunningCommand(s);
  showPluginQuestion(s);
}
