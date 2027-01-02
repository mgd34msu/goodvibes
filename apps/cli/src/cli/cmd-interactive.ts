import {
  approvalChoices, approvalsIn, approvedText, listedChats, modeOfChat, scopeText, unofferedApprovalText, type ClientRuntimeState, type GoodVibesClient,
} from '@goodvibes/client-runtime';
import { formatRouteTierBadge } from '@goodvibes/client-runtime/hosts';
import {
  permissionModeToAutonomyLevel,
  type ApprovalRecord,
  type ApprovalScope,
  type AttachmentRecord,
  type AutonomyLevel,
  type PermissionMode,
  type ProgramCommands,
  type SessionRecord,
  type ShellSnapshot,
} from '@goodvibes/contracts';
import { followComputerZone, withUnseenNamed } from '@goodvibes/kernel';
import { runContained } from '@goodvibes/sandbox';
import {
  CLI_VERSION,
  emitUsageError,
  type ParsedCliArgs,
} from '../cli-args.ts';
import {
  createLiveSshPolicyEvaluator,
  createSshToolAuthorizer,
  modelFilesProblems,
} from '../cli-daemon-bootstrap.ts';
import {
  CliMultiHostController,
  savedHostsProblem,
  type createSwitchableGoodVibesClient,
  type RemovalByHost,
} from '../cli-hosts.ts';
import type { Closing } from '../shutdown-sequence.ts';
import {
  buildSlashCommandMap,
  createBuiltinSlashCommands,
  executeWriteQuit,
  type SlashCommandContext,
} from '../commands.ts';
import type { OpenHost } from '../host-connection.ts';
import { whyNoCommand } from '../restricted-connection.ts';
import { sendMessage, type FileToSend, type MessageHooks } from '../send-message.ts';
import { shellContext, ShellOutputs } from '../shell-command-context.ts';
import { withMentionedFiles, writeFilesOf } from '../file-mentions.ts';
import { historyProblem, loadCliHistory } from '../prompt-history.ts';
import {
  installSshToolOverrides,
  parseSshTarget,
  SshToolShimClient,
  type RemoteCommandResult,
} from '../ssh-remote.ts';
import {
  folderOfSession,
  folderOfSessionHere,
  inStartFolder,
  isOnThisComputer,
  lastChat,
  placeOfSession,
  placeOnHost,
  projectToStartIn,
  type StartedIn,
} from '../session-folder.ts';
import { TakenBackMessages } from '../undone-messages.ts';
import { sanitizeDisplayText } from '../tui/ansi-sanitize.ts';
import { lineAnswersCard, SCOPE_OF_KEY } from '../tui/approval-answer.ts';
import { forgetServiceHere, isKeptHere } from '../tui/chat-drafts.ts';
import { runFullScreenTuiSession } from '../tui/session-loop.ts';
import { HOST_OVER_SSH } from '../tui/settings-toggles.ts';
import { getAllTuiThemes, resolveTuiTheme } from '../tui/themes.ts';
import type { OpenedWindow } from '../tui/tui-state.ts';
import type { TypedAhead } from '../tui/key-input-buffer.ts';
import { runTypedCommand, type CommandStarter, type CommandView } from '../shell-command-runner.ts';
import { TerminalUsageMachines } from '../usage-machines.ts';
import { answerSoon, contextWindowOf, failureText } from '../command-failure-text.ts';
import { commandMeant } from '../command-typos.ts';
import { opensFullScreen, type DaemonSessionLifecycleState } from './cmd-daemon-relay.ts';
import {
  runInlineReplSession,
  type InteractiveMutableState,
} from './cmd-interactive-repl.ts';
import { tryInvokePluginSlashCommand, type CliRunOptions } from './cmd-mcp.ts';
import { leaveHost, removeEmptyChat, type WindowBeforeHost } from './default-host.ts';
import type { TypedLines } from './readline-paste.ts';

export interface RunInteractiveCliSessionInput {
  readonly options: CliRunOptions;
  readonly parsed: ParsedCliArgs;
  readonly cwd: string;
  readonly dataDir: string;
  readonly wsUrl: string;
  readonly token: string | undefined;
  readonly switchableClient: ReturnType<typeof createSwitchableGoodVibesClient>;
  readonly activeClient: GoodVibesClient;
  readonly snapshot: ShellSnapshot;
  readonly lifecycle: DaemonSessionLifecycleState;
  /** The saved host that `snapshot`, `project` and `session` are of; without it they are of this computer. */
  readonly startOn?: OpenHost | undefined;
  readonly project: StartedIn;
  readonly session: SessionRecord;
  /** The chat was made for this start. */
  readonly isNewChat: boolean;
  readonly activeAutonomyLevel: AutonomyLevel | undefined;
  readonly activeModeOverride: PermissionMode | undefined;
  readonly startNote?: string | undefined;
  readonly typedAhead?: TypedAhead | undefined;
  readonly typedLines?: TypedLines | undefined;
  /** Moves the window to the default host when that answers in time. */
  readonly followDefaultHost?: ((window: WindowBeforeHost) => Promise<void>) | undefined;
  /** Begins when the chat is closed. */
  readonly closing: Closing;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
}

let isReadyForClosedTerminal = false;

/**
 * When a terminal is closed, reading and writing fail and the hangup signal comes. A window ends in its own way then:
 * it keeps what was typed and puts back what it had set for this run. Neither of the two may end the process before that.
 */
function getReadyForClosedTerminal(): void {
  if (isReadyForClosedTerminal) return;
  isReadyForClosedTerminal = true;
  for (const stream of [process.stdin, process.stdout, process.stderr]) stream.on('error', () => {});
  process.on('SIGHUP', () => {});
}

export async function runInteractiveCliSession(input: RunInteractiveCliSessionInput): Promise<number> {
  const {
    options,
    parsed,
    cwd,
    dataDir,
    wsUrl,
    token,
    switchableClient,
    activeClient,
    snapshot,
    lifecycle,
    project,
    session,
    out,
    errOut,
  } = input;
  const embeddedDaemon = lifecycle.embeddedDaemon;
  followComputerZone();

  const state: InteractiveMutableState = {
    startedIn: project,
    activeSessionId: session.id,
    activeAutonomyLevel: input.activeAutonomyLevel,
    activeModeOverride: input.activeModeOverride,
    agentPaneOpen: parsed.agentPane,
    themeId: 'goodvibes-dark',
    checkpointCounter: 0,
    activeConfirmDirectSshExec: null,
    pendingLineScopeConfirm: null,
  };

  // Over SSH, the project of a session only stands in for the one over there.
  const folderOf = (sessionId: string): string => (parsed.sshTarget ? cwd : folderOfSession(activeClient, sessionId, cwd));
  const folderHereOf = (sessionId: string): string => (parsed.sshTarget ? cwd : folderOfSessionHere(activeClient, sessionId, cwd));

  const hostController = new CliMultiHostController({
    client: switchableClient.getCurrent(),
    initialWsUrl: wsUrl,
    dataDir,
    token,
    renewAccess: lifecycle.renewAccess,
    isFullScreen: opensFullScreen({ options, parsed }),
    onClientSwapped: (nextClient) => {
      switchableClient.swap(nextClient);
      if (hostController.isOnInitialHost()) void lifecycle.config.tellAgain(nextClient);
    },
  });
  const problems = [
    ...(parsed.sshTarget ? modelFilesProblems(dataDir) : []),
    // The host where the chat should open may be among the saved ones.
    parsed.sshTarget || parsed.standalone ? undefined : savedHostsProblem(dataDir),
    historyProblem(dataDir),
  ];
  const startNotes = [input.startNote, ...problems.map((problem) => problem && sanitizeDisplayText(problem))].filter(Boolean);
  let stopNotingRemovals = (): void => {};
  /** For the window, once it is open. It may have happened before that. */
  const onRemovedByHost = (listener: (removal: RemovalByHost) => void): void => {
    hostController.onRemoved = listener;
    let wasRemoved = false;
    const look = ({ isRemoved }: ClientRuntimeState): void => {
      if (isRemoved && !wasRemoved) void hostController.noteRemoval();
      wasRemoved = isRemoved === true;
    };
    stopNotingRemovals = activeClient.subscribeState(look);
    look(activeClient.getState());
    if (!parsed.sshTarget && !parsed.standalone) void hostController.askSavedHosts(followDefaultHost !== undefined).catch(() => {});
  };
  if (input.startOn) hostController.moveTo(input.startOn).previous.dispose();
  if (parsed.resumeSessionId || parsed.continueLast) {
    await activeClient.loadSessionDetail(state.activeSessionId).catch(() => {});
  }
  const usageMachines = new TerminalUsageMachines(hostController);
  lifecycle.isStillOnBootstrapHost = () => hostController.isOnInitialHost();
  /** The window has moved to the default host, and what was made and set here for it goes. */
  let leaving: { readonly client: GoodVibesClient; readonly isOver: Promise<void> } | undefined;
  const followDefaultHost = input.followDefaultHost && ((window: OpenedWindow): void => {
    void input.followDefaultHost!({
      isUsed: () => window.isUsed() || !hostController.isOnInitialHost(),
      say: window.say,
      sendPrompt: window.sendPrompt,
      howToChoose: window.howToChoose,
      goOnThere: ({ opened, project: startedIn, session: { id }, activeModeOverride: modeOverride, activeAutonomyLevel: autonomyLevel }, said) => {
        window.enter(() => {
          const { previous, ...host } = hostController.moveTo(opened);
          state.startedIn = startedIn;
          leaving = { client: previous, isOver: leaveHost({ lifecycle, client: previous, session, isNewChat: input.isNewChat }) };
          return { host, id, modeOverride, autonomyLevel, said };
        });
        window.sendPrompt();
      },
    });
  });
  const switchInteractiveHost = async (
    target: string,
    onHostSwitched: (nextSid: string) => Promise<void> | void,
  ) => {
    if (parsed.sshTarget) {
      throw new Error(HOST_OVER_SSH);
    }
    let startedThere: StartedIn | undefined;
    let openThere: string | undefined;
    const switched = await hostController.switchHost(target, {
      getReady: async (client, there) => {
        const same = there.sessions.find((s) => s.id === state.activeSessionId);
        if (same) {
          if (same.projectId !== state.startedIn.id) startedThere = { id: same.projectId, path: folderOfSession(client, same.id, cwd) };
          return;
        }
        const last = lastChat(there);
        try {
          startedThere = await projectToStartIn(client, (await placeOnHost(client, there, cwd)).folder);
        } catch (err) {
          // It is only needed for a new chat.
          if (!last) throw err;
          startedThere = { id: last.projectId, path: folderOfSession(client, last.id, cwd) };
        }
        openThere = last?.id ?? (await client.call<SessionRecord>('session.create', inStartFolder(startedThere))).id;
      },
    });
    state.startedIn = startedThere ?? state.startedIn;
    const nextSid = openThere ?? state.activeSessionId;
    await activeClient.loadSessionDetail(nextSid).catch(() => {});
    // Always reset host-bound prompt/command/session state on every host switch,
    // even when the peer happens to share the same session ID.
    await onHostSwitched(nextSid);
    return {
      ...switched,
      ...(openThere ? { switchedSessionId: openThere } : {}),
    };
  };
  const savedThemeSetting = await activeClient.call<{ value: unknown }>('settings.get', { key: 'display.theme' }).catch(() => ({ value: null }));
  const allThemeIds = [...getAllTuiThemes(dataDir).map((t) => t.id), 'system', 'auto'];
  if (parsed.theme && !allThemeIds.includes(parsed.theme)) {
    return emitUsageError(`Invalid --theme "${parsed.theme}" (expected one of: ${allThemeIds.join(', ')})`, parsed.output, out, errOut);
  }
  state.themeId = parsed.theme
    ?? (typeof savedThemeSetting.value === 'string' && allThemeIds.includes(savedThemeSetting.value) ? savedThemeSetting.value : 'goodvibes-dark');
  const getEffectiveTheme = (tid: string = state.themeId, probedMode?: 'light' | 'dark') =>
    resolveTuiTheme(tid, parsed.noColor ? { ...process.env, NO_COLOR: '1' } : process.env, dataDir, probedMode);
  const takenBack = new TakenBackMessages();
  const shellOutputs = new ShellOutputs(dataDir);
  const commands = createBuiltinSlashCommands();
  const slashMap = buildSlashCommandMap(commands);
  const persistedHistory = loadCliHistory(dataDir);
  const prevSession = listedChats(snapshot).find((s) => s.id !== state.activeSessionId);
  const liveToolsRes = await activeClient.call<{ tools: unknown[] }>('tools.list', state.activeSessionId ? { sessionId: state.activeSessionId } : {}).catch(() => null);
  const liveToolCount = liveToolsRes?.tools.length;

  // Optional `--ssh [user@]host[:/path]` remote tool transport:
  // - Always overrides embedded daemon `ToolRegistry` (`read`, `write`, `edit`, `multi_edit`, `exec`, `glob`, `grep`)
  //   and unregisters local-only disk/shell tools (fail-closed: refuses to fall back to local tools!)
  // - Enforces persisted daemon PolicyGate & never-run rules, and NEVER bypasses `ask`-mode confirmation!
  // - Starts inside `try ... finally { await sshClient.close(); }` so startup failure never leaks an SSH process.
  let sshClient: SshToolShimClient | undefined;
  const evaluateSshPolicy = createLiveSshPolicyEvaluator(activeClient, {
    ...(options.standaloneDaemonOptions?.managedPolicy !== undefined
      ? { managedPolicy: options.standaloneDaemonOptions.managedPolicy }
      : {}),
    ...(options.standaloneDaemonOptions?.managedPolicyPath !== undefined
      ? { managedPolicyPath: options.standaloneDaemonOptions.managedPolicyPath }
      : {}),
  });
  let sshTargetDestination = '';
  /** A line was carried out in the chat the window was opened with. */
  let isChatUsed = false;
  const confirmDirectSshExec = async (summary: string): Promise<boolean> => {
    if (state.activeConfirmDirectSshExec) {
      return state.activeConfirmDirectSshExec(summary);
    }
    return false;
  };

  try {
  if (parsed.sshTarget) {
    if (!embeddedDaemon) {
      throw new Error(`--ssh ${parsed.sshTarget} did not start, since GoodVibes has no service of its own for it. Nothing ran on this computer instead.`);
    }
    const sshTargetParsed = parseSshTarget(parsed.sshTarget);
    sshTargetDestination = sshTargetParsed.destination;
    sshClient = new SshToolShimClient(
      sshTargetParsed,
      createSshToolAuthorizer({
        evaluateSshPolicy,
        getSessionId: () => state.activeSessionId,
        getMode: () => {
          const { permissionMode, sessions } = activeClient.getState();
          return modeOfChat({ permissionMode: state.activeModeOverride ?? permissionMode }, sessions.find(({ id }) => id === state.activeSessionId));
        },
        workspaceRoot: cwd,
        destination: sshTargetParsed.destination,
      }),
      {
        cwd,
        ...(options.sshSpawnImpl ? { spawnImpl: options.sshSpawnImpl } : {}),
      },
    );
    try {
      await sshClient.start();
      const { tools, policy, dataDir } = embeddedDaemon;
      // At the lowest level no model is asked, and what isn't simply allowed there is what a user or a model may be asked about.
      installSshToolOverrides(tools, sshClient, async (toolName, path) => (await policy.evaluate({
        sessionId: state.activeSessionId,
        workspaceRoot: cwd,
        toolName,
        riskClass: 'read',
        summary: `Reading ${path}`,
        targetPaths: [path],
        rawInput: { path },
        turnInputParty: { party: 'owner' },
        goodvibesHomes: [dataDir],
        mode: 'ask',
      })).action === 'ask');
    } catch (err) {
      await sshClient.close().catch(() => {});
      sshClient = undefined;
      throw new Error(
        `--ssh ${parsed.sshTarget} did not start: ${(err instanceof Error ? err.message : String(err)).replace(/\.$/, '')}. Nothing ran on this computer instead.`,
      );
    }
  }

  const lineApprovalFirstSeenAt = new Map<string, number>();

  /** Whether the agents work on the computer the files of the outputs are on. */
  const canReadHere = (): boolean => !sshClient && isOnThisComputer(activeClient);

  const startOverSsh = (ssh: SshToolShimClient, command: string): CommandStarter => (onPiece, signal) =>
    ssh.invokeTool('exec', { command }, signal, onPiece) as Promise<RemoteCommandResult>;

  const executeSharedInteractiveLine = async (
    line: string,
    hooks: {
      readonly out: (s: string) => void;
      readonly errOut: (s: string) => void;
      readonly onSend?: ((content: string, messageId?: string) => void) | undefined;
      readonly messageHooks: MessageHooks;
      readonly commandView: CommandView;
      readonly getSessionId: () => string;
      /** What the chat of this line has of its own as permission mode. */
      readonly getModeOverride: () => PermissionMode | undefined;
      readonly buildContext: () => SlashCommandContext;
      readonly getApprovalShownAt?: ((approvalId: string) => number | undefined) | undefined;
      readonly markApprovalShown?: ((approvalId: string, at: number) => void) | undefined;
      readonly sendAnswer?: (<T>(approvalId: string, answer: Promise<T>) => Promise<T>) | undefined;
      readonly getVisibleApprovalId?: (() => string | undefined) | undefined;
      readonly getCard: () => ApprovalRecord | undefined;
      /** Images pasted into this message. */
      readonly attachments?: readonly AttachmentRecord[] | undefined;
    },
  ): Promise<void> => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const curSid = hooks.getSessionId();
    if (curSid === session.id && !['/quit', '/exit'].includes(trimmed.toLowerCase())) isChatUsed = true;

    const pendingApproval = hooks.getCard();
    const isOfOther = pendingApproval !== undefined && approvalsIn([pendingApproval], curSid).length === 0;
    // A capital A or an o is an answer only where the card offers it; otherwise it is text.
    if (pendingApproval && lineAnswersCard(pendingApproval, trimmed)) {
      const now = Date.now();
      if (hooks.getVisibleApprovalId) {
        const visibleId = hooks.getVisibleApprovalId();
        if (visibleId !== pendingApproval.id) {
          hooks.out(
            'The question can\'t be seen at the moment. Close what lies over it or make the window larger, then answer.\n',
          );
          return;
        }
      }
      let shownAt: number;
      if (hooks.getApprovalShownAt) {
        const recorded = hooks.getApprovalShownAt(pendingApproval.id);
        if (recorded === undefined) {
          shownAt = now;
          hooks.markApprovalShown?.(pendingApproval.id, shownAt);
        } else {
          shownAt = recorded;
        }
      } else {
        const seenAt = lineApprovalFirstSeenAt.get(pendingApproval.id);
        if (seenAt === undefined) {
          shownAt = now;
          lineApprovalFirstSeenAt.set(pendingApproval.id, shownAt);
        } else {
          shownAt = seenAt;
        }
      }
      if (shownAt <= 0 || now - shownAt < 600) {
        hooks.out(`This question has only just come up. Read it, then enter "${trimmed}" once more.\n`);
        return;
      }
      const wanted = SCOPE_OF_KEY[trimmed];
      const isOnline = trimmed === 'o';
      if (wanted && !approvalChoices(pendingApproval).includes(wanted)) {
        hooks.out(`${unofferedApprovalText(pendingApproval, wanted)}\n`);
        return;
      }
      if (wanted && wanted !== 'once') {
        const targetScope = wanted;
        const curLineConfirm = state.pendingLineScopeConfirm;
        const sameArmed =
          curLineConfirm !== null
          && curLineConfirm.approvalId === pendingApproval.id
          && curLineConfirm.scope === targetScope
          && now <= curLineConfirm.expiresAt;
        if (!sameArmed) {
          state.pendingLineScopeConfirm = {
            approvalId: pendingApproval.id,
            scope: targetScope,
            armedAt: now,
            expiresAt: now + 5_000,
          };
          hooks.out(`Enter "${trimmed}" again within 5s to approve ${sanitizeDisplayText(pendingApproval.toolName)} ${scopeText(targetScope, isOfOther)} (or "n" to deny it).\n`);
          return;
        }
        if (now - curLineConfirm.armedAt < 250) {
          hooks.out(`That was too quick. Enter "${trimmed}" once more to approve it ${scopeText(targetScope, isOfOther)}.\n`);
          return;
        }
      }
      state.pendingLineScopeConfirm = null;
      lineApprovalFirstSeenAt.delete(pendingApproval.id);
      const answer = activeClient.call<{ scope?: ApprovalScope }>('approval.resolve', {
        approvalId: pendingApproval.id,
        approved: trimmed !== 'n',
        scope: wanted ?? 'once',
        ...(isOnline ? { allowNetworkOnce: true } : {}),
      });
      const res = await (hooks.sendAnswer?.(pendingApproval.id, answer) ?? answer);
      hooks.out(`${trimmed === 'n' ? 'Denied' : approvedText(res?.scope, isOfOther, isOnline)}: ${sanitizeDisplayText(pendingApproval.toolName)}\n`);
      return;
    }
    state.pendingLineScopeConfirm = null;

    // `!!cmd` runs locally WITHOUT attaching output to model context; `!cmd` attaches `<shell_context>` to next user turn
    if (trimmed.startsWith('!')) {
      const isLocalOnly = trimmed.startsWith('!!');
      const rawCmd = (isLocalOnly ? trimmed.slice(2) : trimmed.replace(/^!(?:shell\s+)?/, '')).trim();
      if (!rawCmd) { hooks.out('Usage: !<shell command> (attach to next prompt) or !!<shell command> (local only)\n'); return; }
      if (sshClient) {
        const level = activeClient.getState();
        const chat = level.sessions.find(({ id }) => id === curSid);
        const modeOverride = hooks.getModeOverride();
        const curMode = modeOfChat({ permissionMode: modeOverride ?? level.permissionMode }, chat);
        const isHigh = curMode === 'jev-decides' && (chat?.autonomyLevel ?? (modeOverride ? undefined : level.autonomyLevel)) === 'high';
        const dec = await evaluateSshPolicy({
          sessionId: curSid,
          toolName: 'ssh.exec',
          riskClass: 'exec',
          summary: `SSH remote exec on ${sshTargetDestination}`,
          workspaceRoot: cwd,
          mode: curMode,
          command: rawCmd,
          sandboxed: false,
          typedByUser: true,
          ...(isHigh || curMode === 'just-vibes' || curMode === 'yolo' ? { turnInputParty: { party: 'owner' as const } } : {}),
          rawInput: { command: rawCmd },
        });
        if (dec.action === 'deny') {
          throw new Error(`Not run on ${sshTargetDestination}: ${dec.reason}`);
        }
        if (dec.action === 'ask') {
          if (curMode === 'plan') {
            throw new Error(`Not run on ${sshTargetDestination}: in plan mode nothing runs there`);
          }
          const approved = await confirmDirectSshExec(`${sshTargetDestination}: ${withUnseenNamed(rawCmd)}`);
          if (!approved) {
            throw new Error(`Not run on ${sshTargetDestination}, as you chose`);
          }
        }
      }
      await runTypedCommand({
        command: rawCmd,
        sessionId: curSid,
        dataDir,
        isRemote: sshClient !== undefined,
        start: sshClient ? startOverSsh(sshClient, rawCmd) : async (onPiece, signal, folder) => {
          const { exitCode, newFileNotes } = await runContained(['sh', '-c', rawCmd], {
            cwd: folderHereOf(curSid),
            workspaceRoot: folderHereOf(curSid),
            onOutput: (piece) => onPiece(piece, 0),
            onErrorOutput: (piece) => onPiece(piece, 1),
            laterOutput: { folder },
            signal,
            typedByUser: true,
          });
          return { exitCode, note: newFileNotes?.join(' ') };
        },
        view: hooks.commandView,
        ...(isLocalOnly ? {} : {
          nextMessage: {
            outputs: shellOutputs,
            room: () => contextWindowOf(activeClient, curSid),
            note: parsed.quiet ? '' : '(This output goes along with your next message. With !! in front instead of ! it stays with you.)',
          },
        }),
      });
      return;
    }

    if (trimmed === ':wq') {
      await executeWriteQuit(hooks.buildContext());
      return;
    }
    if (trimmed === ':q') {
      const quitCmd = slashMap.get('quit');
      if (quitCmd) {
        await quitCmd.run([], hooks.buildContext());
      } else {
        hooks.buildContext().exit();
      }
      return;
    }

    if (trimmed.startsWith('/')) {
      const [cmdName, ...rest] = trimmed.slice(1).split(/\s+/);
      const typed = trimmed.slice(1 + (cmdName?.length ?? 0)).trim();
      const cmd = cmdName ? slashMap.get(cmdName.toLowerCase()) : undefined;
      const reach = activeClient.getState();
      const { rights } = reach;
      const why = cmd && whyNoCommand(reach, cmd.name);
      if (why) {
        hooks.out(`${why}\n`);
        return;
      }
      if (!cmd) {
        const handledByPlugin = cmdName && !parsed.sshTarget && !rights
          ? await tryInvokePluginSlashCommand({
              client: activeClient,
              cmdName,
              args: typed,
              sessionId: curSid,
              cwd: folderOf(curSid),
              out: hooks.out,
              errOut: hooks.errOut,
            })
          : false;
        if (handledByPlugin) return;
        // An outside program has commands of its own, and answers itself when it does not know one.
        const own = cmdName
          ? await activeClient.call<ProgramCommands>('session.commands', { sessionId: curSid }).catch(() => undefined)
          : undefined;
        if (!own?.program) {
          const meant = cmdName === undefined ? undefined : commandMeant(cmdName.toLowerCase(), slashMap);
          hooks.out(`Unknown command "/${sanitizeDisplayText(cmdName ?? '')}".${meant ? ` Did you mean /${meant}?` : ''} /menu searches the screens and actions, and /help lists the commands.\n`);
          return;
        }
      } else {
        await cmd.run(rest, { ...hooks.buildContext(), typed, commandView: hooks.commandView });
        return;
      }
    }

    // A program takes a command only as it was typed; the shell output waits for the next message.
    const isProgramCommand = trimmed.startsWith('/');
    let contentToSend = trimmed;
    let attachments: readonly FileToSend[] = hooks.attachments ?? [];
    if (!isProgramCommand) {
      const named = await withMentionedFiles(
        activeClient, curSid, trimmed, parsed.sshTarget ? undefined : folderHereOf(curSid), (note) => hooks.errOut(`${note}\n`),
      );
      contentToSend = named.content;
      attachments = [...attachments, ...named.attachments];
    }
    const canRead = canReadHere();
    const outputs = isProgramCommand ? [] : shellOutputs.take(curSid, canRead, () =>
      (activeClient.getState().messagesBySession[curSid] ?? []).flatMap(({ role, content }) => (role === 'user' ? [content] : [])));
    const content = [...outputs.map((output) => shellContext(output, canRead)), contentToSend].join('\n\n');
    hooks.onSend?.(content);
    await sendMessage(activeClient, 'turn.send', {
      sessionId: curSid,
      content,
      intoReply: true,
      ...(attachments.length > 0 ? { attachments } : {}),
    }, {
      ...hooks.messageHooks,
      onSent: (messageId) => {
        hooks.messageHooks.onSent?.(messageId);
        // With `onSend`, the message shown says which files it came with.
        if (hooks.onSend) hooks.onSend(content, messageId);
        else writeFilesOf(activeClient, curSid, messageId, hooks.out, Boolean(parsed.quiet));
      },
      onFailed: (err) => {
        // They go with the message when that is sent again.
        shellOutputs.putBack(curSid, outputs);
        hooks.messageHooks.onFailed(err);
      },
    });
  };

  if (options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY)) getReadyForClosedTerminal();

  if (opensFullScreen({ options, parsed })) {
    const initialPluginRes = parsed.sshTarget || activeClient.getState().rights
      ? null
      : await activeClient
          .call<{
            readonly commands?: ReadonlyArray<{ readonly name: string; readonly pluginId?: string; readonly description?: string }>;
          }>('plugins.list', {})
          .catch(() => null);
    const initialPluginCommands = Array.isArray(initialPluginRes?.commands)
      ? initialPluginRes.commands
          .filter((c): c is { readonly name: string; readonly pluginId?: string; readonly description?: string } => typeof c?.name === 'string' && c.name.trim().length > 0)
          .map((c) => ({
            name: c.name.trim().replace(/^\/+/, ''),
            summary: typeof c.description === 'string' && c.description.trim()
              ? c.description.trim()
              : (c.pluginId ? `Plugin command (${c.pluginId})` : 'Plugin command'),
            ...(c.pluginId ? { pluginId: c.pluginId } : {}),
          }))
      : [];
    let noteAfterExit: string | undefined;
    await runFullScreenTuiSession({
      client: activeClient,
      cwd,
      dataDir,
      cliVersion: CLI_VERSION,
      initialSession: session,
      initialAgentPaneOpen: state.agentPaneOpen,
      initialScreen: parsed.screen,
      initialThemeId: state.themeId,
      initialModeOverride: state.activeModeOverride,
      initialAutonomyLevel: state.activeAutonomyLevel,
      noColor: Boolean(parsed.noColor),
      quiet: Boolean(parsed.quiet),
      verbose: Boolean(parsed.verbose),
      sshActive: Boolean(parsed.sshTarget),
      toolCount: liveToolCount,
      lastSessionId: prevSession?.id,
      initialHistory: persistedHistory,
      commands,
      slashMap,
      initialPluginCommands,
      syncRender: false,
      getEffectiveTheme: (tid, probedMode) => resolveTuiTheme(tid, parsed.noColor ? { ...process.env, NO_COLOR: '1' } : process.env, dataDir, probedMode),
      executeLine: async (line, io, attachments) => {
        // Lines run beside each other while a command runs, so it stays set after this one.
        state.activeConfirmDirectSshExec = (summary) => io.confirmAction('Run This on the Other Computer?', summary);
        /** For the chat of this line. The screen passes on what it has now, when that is the chat it shows. */
        const setLevel = (autonomyLevel: AutonomyLevel, permissionMode: PermissionMode): void => {
          if (io.getModeOverride() !== undefined) io.setModeOverride(permissionMode);
          io.setAutonomyLevel(autonomyLevel, permissionMode);
        };
        try {
          await executeSharedInteractiveLine(line, {
            attachments,
            out: io.out,
            errOut: io.errOut,
            onSend: io.onSend,
            messageHooks: io.messageHooks,
            commandView: io.commandView,
            getSessionId: io.getSessionId,
            getModeOverride: io.getModeOverride,
            getApprovalShownAt: io.getApprovalShownAt,
            getVisibleApprovalId: io.getVisibleApprovalId,
            getCard: io.getCard,
            buildContext: () => ({
              client: activeClient,
              messageHooks: io.messageHooks,
              sessionId: io.getSessionId(),
              ...placeOfSession(activeClient, io.getSessionId(), state.startedIn),
              cwd: folderOf(io.getSessionId()),
              dataDir,
              sshActive: Boolean(parsed.sshTarget),
              nextCheckpointNum: () => ++state.checkpointCounter,
              write: io.out,
              toggleAgentPane: () => {
                const next = !io.getAgentPaneOpen();
                io.setAgentPaneOpen(next);
                return next;
              },
              setSessionId: (id) => {
                state.activeSessionId = id;
                state.activeModeOverride = undefined;
                state.activeAutonomyLevel = undefined;
                state.pendingLineScopeConfirm = null;
                io.setModeOverride(undefined);
                io.setSessionId(id);
              },
              getTheme: io.getTheme,
              setTheme: (nextTheme) => { state.themeId = nextTheme; io.setThemeId(nextTheme); },
              onModeChanged: (nextMode) => setLevel(permissionModeToAutonomyLevel(nextMode), nextMode),
              onAutonomyChanged: setLevel,
              takenBack,
              sayingItself: io.sayingItself,
              holdMessage: io.holdMessage,
              openPalette: io.openPalette,
              openWorkspaceModal: io.openWorkspaceModal,
              clearScreen: io.clearTranscript,
              onPluginsReloaded: async () => {
                await io.refreshTools?.();
              },
              listHosts: () => hostController.refreshFromClusterRoutes(),
              switchHost: (target) => switchInteractiveHost(target, async (nextSid) => {
                state.activeModeOverride = undefined;
                state.activeAutonomyLevel = undefined;
                io.resetHostState?.();
                io.setModeOverride(undefined);
                state.activeSessionId = nextSid;
                io.setSessionId(nextSid);
                await io.refreshTools?.();
              }),
              refreshStatus: () => {},
              exit: (note) => {
                noteAfterExit = note;
                io.exitTui();
              },
              untilClosed: io.untilClosed,
            }),
          });
        } catch (err) {
          // The app says why a message was not sent, and puts it back where it was written.
          if (io.onSend) throw err;
          io.errOut(`${failureText(err)}\n`);
        }
      },
      ...(parsed.prompt?.trim()
        ? { initialPrompt: parsed.prompt.trim() }
        : {}),
      startNote: startNotes.join('\n'),
      typedAhead: input.typedAhead?.handOver(),
      onOpen: followDefaultHost,
      onSessionChanged: (id) => {
        state.activeSessionId = id;
        state.activeModeOverride = undefined;
        state.activeAutonomyLevel = undefined;
      },
      onModeOverrideChanged: (mode) => {
        state.activeModeOverride = mode;
      },
      onAutonomyLevelChanged: (level) => {
        state.activeAutonomyLevel = level;
      },
      getActiveHostSummary: () => {
        const host = hostController.getActiveHostSummary();
        // The service is on this computer, and all the work is done on the other one.
        return sshTargetDestination ? { ...host, label: sshTargetDestination, routeTier: 'ssh' } : host;
      },
      listHosts: () => hostController.refreshFromClusterRoutes(),
      switchHost: (target) => switchInteractiveHost(target, async (nextSid) => {
        state.activeModeOverride = undefined;
        state.activeAutonomyLevel = undefined;
        state.activeSessionId = nextSid;
      }),
      onRemovedByHost,
      ...(parsed.sshTarget ? {} : { usageMachines: () => usageMachines.list() }),
      closing: input.closing,
    });
    if (noteAfterExit) out(noteAfterExit);
    return 0;
  }
    return await runInlineReplSession({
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
      isDumbTerm: process.env['TERM'] === 'dumb',
      state,
      hostController,
      onRemovedByHost,
      switchInteractiveHost,
      getEffectiveTheme,
      executeSharedInteractiveLine,
      takenBack,
      commands,
      slashMap,
      persistedHistory,
      out,
      errOut,
      startNote: [
        ...(input.startOn ? [`On ${sanitizeDisplayText(input.startOn.host.label)} (${formatRouteTierBadge(input.startOn.host.routeTier)})`] : []),
        ...startNotes,
      ].join('\n'),
      typedAhead: input.typedAhead?.handOver(),
      typedLines: input.typedLines,
      onOpen: followDefaultHost,
      closing: input.closing,
    });
  } finally {
    stopNotingRemovals();
    if (leaving) await answerSoon(leaving.client, leaving.isOver);
    else if (input.isNewChat && !isChatUsed && hostController.isOnInitialHost() && !isKeptHere(dataDir, session.id)) {
      await answerSoon(activeClient, removeEmptyChat(activeClient, session));
    }
    usageMachines.disconnect();
    hostController.dispose();
    if (sshClient) {
      try { await sshClient.close(); } catch { /* ignore */ }
    }
    // Its chats end with it, and nobody could ask for what was not sent in them.
    const passing = lifecycle.ephemeralStandaloneDir ? embeddedDaemon?.sink.serviceId : undefined;
    if (passing !== undefined) await forgetServiceHere(dataDir, passing);
  }
}
