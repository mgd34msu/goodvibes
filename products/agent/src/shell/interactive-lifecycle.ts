/**
 * Terminal lifecycle, paint window, exit guards, fault capture, resize/exit
 * sequencing, periodic self-update, and folder-trust prompt wiring for Agent.
 */
import type { ConfigManager } from '@goodvibes/engine/platform/platform/config';
import {
  buildPersistedSessionContextFromFacts,
  WorkspaceTrustDecisionUnsettledError,
} from '@goodvibes/engine/platform/platform/runtime/operations';
import { logger, summarizeError } from '@goodvibes/engine/platform/platform/utils';
import {
  allowTerminalWrite,
  createTerminalLifecycle,
  ignoreGoneTerminalWrites,
  installTerminalExitGuards,
  type installFullScreenTerminalOutputGuard,
} from '@goodvibes/engine/terminal-shell';
import {
  decodeFolderTrustChoice,
  FOLDER_TRUST_OPENS_ON,
  folderTrustCard,
  readFolderTrustFacts,
  settleFolderTrustOnOpen,
} from '@goodvibes/engine/terminal-shell/headless-command';
import type { InlineFrameController } from '@goodvibes/engine/terminal-shell/interactive-surface-helpers';
import { deleteRecoveryFile, type SessionSnapshot } from '@/runtime/index.ts';
import { conversationMessagesAsSessionRecords } from '../core/conversation-message-snapshot.ts';
import type { InputHandler } from '../input/handler.ts';
import type { BootstrapContext } from '../runtime/bootstrap.ts';
import { startPeriodicSelfUpdate } from '../runtime/periodic-update.ts';
import { createProcessFaultHandlers } from '../runtime/process-fault-capture.ts';
import { writeFatalLine } from '../utils/fatal-boot-write.ts';
import type { PendingPermissionState } from './blocking-input.ts';
import { runExitSequence } from './exit-sequence.ts';
import { buildShellSessionContinuityHints } from './session-continuity-hints.ts';
import { markFocusModeEnabled } from './terminal-focus-mode.ts';
import { createTerminalPaintWindow } from './terminal-paint-window.ts';

export interface AgentInteractiveLifecycleHandle {
  readonly terminalLifecycle: ReturnType<typeof createTerminalLifecycle>;
  readonly paintWindow: ReturnType<typeof createTerminalPaintWindow>;
  readonly terminalGuards: ReturnType<typeof installTerminalExitGuards>;
  readonly processFaults: ReturnType<typeof createProcessFaultHandlers>;
  readonly sigintHandler: () => void;
  readonly resizeHandler: () => void;
  readonly exitApp: (handOver?: () => number, exitCode?: number) => void;
  readonly terminalClosed: () => void;
  readonly isExiting: () => boolean;
  readonly buildCurrentSessionSnapshot: () => SessionSnapshot;
  readonly setTerminalOutputGuard: (guard: ReturnType<typeof installFullScreenTerminalOutputGuard>) => void;
}

export function createAgentInteractiveLifecycle(deps: {
  readonly stdin: NodeJS.ReadStream;
  readonly stdout: NodeJS.WriteStream;
  readonly ctx: BootstrapContext;
  readonly configManager: ConfigManager;
  readonly workingDir: string;
  readonly noAltScreen: boolean | undefined;
  readonly inlineMode: boolean;
  readonly inlineFrameController: InlineFrameController | null;
  readonly closeHerdr: () => Promise<void>;
  readonly unsubs: Array<() => void>;
  readonly getInput: () => InputHandler;
  readonly getPromptContentWidth: () => number;
  readonly getStopSpokenOutputForExit: () => (() => Promise<void>) | null;
  readonly stopAutonomy: () => void;
  readonly detachHostedSession: () => Promise<'none' | 'failed' | 'detached'>;
  readonly getShellCommandsRunning: () => number;
  readonly getPendingPermission: () => PendingPermissionState | null;
  readonly mainTurnBusy: () => boolean;
  readonly render: () => void;
  readonly onRestoreReady: (handBack: () => void) => void;
}): AgentInteractiveLifecycleHandle {
  const {
    stdin,
    stdout,
    ctx,
    configManager,
    workingDir,
    noAltScreen,
    inlineMode,
    inlineFrameController,
    closeHerdr,
    unsubs,
    getInput,
    getPromptContentWidth,
    getStopSpokenOutputForExit,
    stopAutonomy,
    detachHostedSession,
    getShellCommandsRunning,
    getPendingPermission,
    mainTurnBusy,
    render,
    onRestoreReady,
  } = deps;
  const { conversation, runtime, compositor, commandContext, uiServices, systemMessageRouter } = ctx;
  const { processManager } = ctx.services;

  const buildSessionContinuityHints = () =>
    buildShellSessionContinuityHints(
      uiServices.readModels.session.getSnapshot(),
      uiServices.readModels.tasks.getSnapshot(),
      uiServices.readModels.remote.getSnapshot(),
    );

  const buildCurrentSessionSnapshot = (): SessionSnapshot => {
    const messages = conversation.getMessageSnapshot();
    const persisted = buildPersistedSessionContextFromFacts(messages, conversation.getTitleSource(), buildSessionContinuityHints());
    return {
      messages: conversationMessagesAsSessionRecords(messages),
      timestamp: Date.now(),
      title: conversation.title,
      ...conversation.branchState(),
      tree: conversation.getSessionTree().toState(),
      ...persisted,
    };
  };

  let terminalOutputGuard: ReturnType<typeof installFullScreenTerminalOutputGuard> | undefined;
  // A closed window or hung-up pty ends the session through stdin, not as a crash.
  ignoreGoneTerminalWrites(stdout);

  const terminalLifecycle = createTerminalLifecycle({
    write: (data) => {
      stdout.write(data);
    },
    noAltScreen: Boolean(noAltScreen),
    inlineMode,
    // Off: the terminal keeps the mouse, so dragging selects text its own way.
    mouseCapture: configManager.get('display.mouseCapture') !== false,
    guardedWrite: allowTerminalWrite,
    disposeOutputGuard: () => terminalOutputGuard?.dispose(),
    setRawMode: (enabled) => stdin.setRawMode(enabled),
    getResumeArgv: () => (runtime.sessionId ? ['goodvibes-agent', '--working-dir', workingDir, '--resume', runtime.sessionId] : undefined),
  });

  const paintWindow = createTerminalPaintWindow({
    enter: () => {
      terminalLifecycle.enterTerminal();
      markFocusModeEnabled();
    },
    discardCompositorState: () => compositor.resetDiff(),
  });

  const terminalGuards = installTerminalExitGuards(terminalLifecycle, {
    restore: () => {
      paintWindow.close();
      inlineFrameController?.reset();
      terminalLifecycle.restoreTerminal();
    },
  });
  const handBackTerminal = terminalGuards.handBack;
  onRestoreReady(handBackTerminal);

  const sigintHandler = (): void => getInput().feed('\x03');
  const processFaults = createProcessFaultHandlers({
    notifyHigh: (message) => systemMessageRouter.high(message),
    render,
    shellPaths: ctx.services.shellPaths,
    activeSessionId: () => runtime.sessionId,
    // Hand the screen back first so the crash lines land on the user's own screen.
    restoreTerminal: handBackTerminal,
    exit: (code) => exitApp(undefined, code),
  });

  const resizeHandler = (): void => {
    getInput().setContentWidth(getPromptContentWidth());
    inlineFrameController?.onResize();
    compositor.resetDiff();
    render();
  };

  let exiting = false;
  const exitApp = (handOver?: () => number, exitCode = 0): void => {
    // Reentrancy guard: a second /exit or keypress during spoken-audio drain must not re-run teardown.
    if (exiting) return;
    exiting = true;
    runExitSequence<SessionSnapshot>(
      {
        closeHerdr,
        closePaintWindow: () => paintWindow.close(),
        stopSpokenOutput: () => getStopSpokenOutputForExit()?.(),
        unsubs,
        stopAutonomy,
        detachHostedSession,
        buildSnapshot: buildCurrentSessionSnapshot,
        buildMessagesSnapshot: () => ({
          messages: conversationMessagesAsSessionRecords(conversation.getMessageSnapshot()),
          timestamp: Date.now(),
          title: conversation.title,
          ...conversation.branchState(),
          tree: conversation.getSessionTree().toState(),
        }),
        shutdown: (saved) => ctx.shutdown(saved),
        sessionSaved: () => ctx.sessionSaved(),
        // Scoped to this session only: a clean save supersedes the live snapshot; an offered crash snapshot stays apart.
        removeRecoveryPoint: () => deleteRecoveryFile({ surface: ctx.services.surface }, runtime.sessionId),
        detach: () => {
          stdin.removeAllListeners('data');
          stdout.removeListener('resize', resizeHandler);
          process.removeListener('SIGINT', sigintHandler);
          stdin.removeListener('end', terminalClosed);
          stdin.removeListener('close', terminalClosed);
          processFaults.dispose();
        },
        restoreTerminal: () => {
          inlineFrameController?.reset();
          terminalLifecycle.restoreTerminal();
        },
        warn: (message, error) => logger.warn(message, { error: summarizeError(error) }),
        warnPlain: (message) => logger.warn(message),
        printToTerminal: writeFatalLine,
        exit: (code) => process.exit(code),
      },
      handOver,
      exitCode,
    );
  };

  const terminalClosed = (): void => exitApp();
  commandContext.exit = exitApp;
  commandContext.emitResumeToken = () => terminalLifecycle.emitResumeToken();

  // A long-running agent looks for a newer release too, installing at an idle moment and restarting in place.
  unsubs.push(
    startPeriodicSelfUpdate({
      configManager,
      services: ctx.services,
      exit: exitApp,
      userIsMidGesture: () => {
        const input = getInput();
        return (
          input.prompt.length > 0
          || input.surfaceModals.active
          || input.waitingForOwner
          || getShellCommandsRunning() > 0
          || getPendingPermission() !== null
        );
      },
      workRunningHere: () =>
        mainTurnBusy() || uiServices.readModels.agents.getSnapshot().active.length > 0 || processManager.list().some((entry) => !entry.done),
      sessionId: () => runtime.sessionId,
      notify: (line) => {
        systemMessageRouter.high(`[Update] ${line}`);
        render();
      },
    }),
  );

  return {
    terminalLifecycle,
    paintWindow,
    terminalGuards,
    processFaults,
    sigintHandler,
    resizeHandler,
    exitApp,
    terminalClosed,
    isExiting: () => exiting,
    buildCurrentSessionSnapshot,
    setTerminalOutputGuard: (guard) => {
      terminalOutputGuard = guard;
    },
  };
}

/**
 * Install the folder-trust card on `trustPromptRef` and settle folder trust at
 * startup using the same rules and card wording as the terminal app.
 */
export function installAgentFolderTrustOnOpen(deps: {
  readonly ctx: BootstrapContext;
  readonly configManager: ConfigManager;
  readonly workingDir: string;
  readonly homeDirectory: string;
  readonly input: InputHandler;
  readonly render: () => void;
}): void {
  const { ctx, configManager, workingDir, homeDirectory, input, render } = deps;
  const { commandContext } = ctx;
  ctx.services.trustPromptRef.requestTrustDecision = () =>
    new Promise((resolve, reject) => {
      const { title, items } = folderTrustCard(
        readFolderTrustFacts(workingDir, homeDirectory, String(configManager.get('tools.hooksFile') ?? '')),
      );
      ctx.services.trustPromptRef.awaitingOwner = true;
      input.openSelection(
        title,
        items,
        { allowSearch: false, primaryVerbLabel: 'Choose', unprompted: true, preSelectId: FOLDER_TRUST_OPENS_ON },
        (result) => {
          ctx.services.trustPromptRef.awaitingOwner = false;
          const level = decodeFolderTrustChoice(result?.item.id ?? null);
          if (level === null) reject(new WorkspaceTrustDecisionUnsettledError());
          else resolve(level);
          render();
        },
      );
    });
  void settleFolderTrustOnOpen(
    commandContext.workspace?.workspaceTrustManager,
    ctx.services.requestTrustDecision,
    () => readFolderTrustFacts(workingDir, homeDirectory, String(configManager.get('tools.hooksFile') ?? '')),
    (line) => commandContext.print(line),
  );
}
