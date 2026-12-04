/**
 * Process-lifecycle wiring for the TUI shell.
 *
 * Extracted from main() to keep the entrypoint under the architecture line-count
 * gate. `installProcessLifecycle` builds the terminal-restoring crash/termination
 * handlers and the graceful `exitApp` teardown, then returns them so main() can
 * register them on the exact same process/stdin/stdout listeners it used before.
 *
 * The synchronous terminal restore runs BEFORE the (possibly slow) async
 * shutdown. All asynchronous cleanup races a 3s hard timeout, the recovery
 * file is deleted only when the durable save completed,
 * signal exit codes are preserved (SIGHUP -> 129, otherwise 143; uncaught -> 1;
 * exitApp -> 0), a termination signal runs the same teardown as exitApp, and
 * repeated exit requests join one teardown promise.
 *
 * Some captured values are late-bound or mutable in main(): the InputHandler, the
 * render closure, and the terminal output guard are constructed AFTER this factory
 * runs (injected as thunks), while `recoveryInterval` and `stopSpokenOutputForExit`
 * are assigned later and read at exit time (injected as getters/setter). The
 * `unsubs` registry is shared by reference and drained on exit.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { flushActivityLogSync, logger, summarizeError } from '@goodvibes/engine/platform/platform/utils';
import { createTerminalLifecycle, ignoreGoneTerminalWrites, TERMINAL_ESCAPES } from '@goodvibes/engine/terminal-shell';
import { createErrorNoticeOwner, unavailableErrorLine, userErrorLine } from '../core/format-user-error.ts';
import { allowTerminalWrite } from '@goodvibes/engine/terminal-shell/terminal-output-guard';
import { buildPersistedSessionContext, deleteRecoveryFile } from '@/runtime/index.ts';
import { writeCrashSnapshotIfChanged } from './recovery-autosave.ts';
import type { SessionSurface } from '@/runtime/index.ts';
import {
  appendCrashRecord,
  buildCrashRecord,
  buildPersistedSessionContextFromFacts,
  CRASH_LOG_FILENAME,
  closeSessionHere,
  crashRecordLine,
} from '@goodvibes/engine/platform/platform/runtime/operations';
import { writeFatalLine } from '@goodvibes/engine/platform/platform/daemon';
import { GOODVIBES_TUI_SURFACE_ROOT } from '../config/surface.ts';
import { VERSION } from '../version.ts';
import type { BootstrapContext } from './bootstrap.ts';
import { ShutdownReleaseError } from '@goodvibes/engine/terminal-shell/ordered-shutdown';
import type { InputHandler } from '../input/handler.ts';
import type { ConversationMessageSnapshot } from '../core/conversation.ts';

/** Shutdown grace period before the "saving session…" line prints. Below this, exit stays quiet. */
const SAVE_NOTICE_AFTER_MS = 300;
/** Hard shutdown timeout, matches the pre-existing race below (was previously an inline literal). */
const SHUTDOWN_HARD_TIMEOUT_MS = 3000;

/**
 * Whether a recovery snapshot actually exists on disk for this session. A
 * snapshot is written only while the conversation holds something the store
 * does not, and never for an empty conversation, so a session with nothing
 * unsaved has no snapshot at all; the exit receipt must not claim otherwise.
 * Never throws: a stat failure just means "absent".
 */
function defaultRecoverySnapshotExists(surface: SessionSurface, sessionId: string): boolean {
  try {
    return existsSync(surface.recoveryFile(sessionId));
  } catch {
    return false;
  }
}

/** ANSI escape sequences used by the synchronous terminal restore. */
export interface ProcessLifecycleAnsi {
  readonly CLEAR_SCREEN: string;
  readonly ALT_SCREEN_EXIT: string;
  readonly PASTE_DISABLE: string;
  readonly KEYBOARD_EXT_DISABLE: string;
  readonly MOUSE_DISABLE: string;
  readonly CURSOR_SHOW: string;
  /** Disables terminal focus-event reporting (DECSET ?1004l), see main.ts FOCUS_ENABLE. */
  readonly FOCUS_DISABLE: string;
}

export interface ProcessLifecycleDeps {
  readonly stdin: NodeJS.ReadStream;
  readonly stdout: NodeJS.WriteStream;
  readonly ctx: BootstrapContext;
  /** Mirrors cli.flags.noAltScreen: whether the alt screen is exited on restore. */
  readonly noAltScreen: boolean;
  /** True for `--inline` / `--accessible` modes: preserves user scrollback and mouse scrolling. */
  readonly inlineMode?: boolean;
  /** Optional hook run on terminal resize before resetting compositor and re-rendering. */
  readonly onResize?: () => void;
  /** Optional synchronous hook run immediately before restoring the terminal on exit (e.g. clearing inline footer state). */
  readonly onBeforeRestore?: () => void;
  readonly ansi: ProcessLifecycleAnsi;
  /** Late-bound: the InputHandler is constructed after this factory runs. */
  readonly getInput: () => InputHandler;
  /** Late-bound: the render closure is defined after this factory runs. */
  readonly render: () => void;
  /** Late-bound: the terminal output guard is installed after this factory runs. */
  readonly getTerminalOutputGuard: () => { readonly dispose: () => void };
  readonly getPromptContentWidth: () => number;
  readonly buildSessionContinuityHints: () => Parameters<typeof buildPersistedSessionContextFromFacts>[2];
  /** Teardown registry shared with main(); drained on exit. */
  readonly unsubs: ReadonlyArray<() => void | Promise<void>>;
  readonly getRecoveryInterval: () => ReturnType<typeof setInterval> | null;
  readonly setRecoveryInterval: (value: ReturnType<typeof setInterval> | null) => void;
  readonly getStopSpokenOutputForExit: () => (() => void | Promise<void>) | null;
  /** Release terminal session reporting before the process leaves its pane. */
  readonly releaseSession?: () => Promise<void>;
  /** Overridable for tests; defaults to SAVE_NOTICE_AFTER_MS (300ms). */
  readonly saveNoticeAfterMs?: number;
  /** Overridable for tests; defaults to SHUTDOWN_HARD_TIMEOUT_MS (3000ms). */
  readonly shutdownHardTimeoutMs?: number;
  /** Maximum narration wait; never delays terminal restore or teardown. */
  readonly errorNoticeTimeoutMs?: number;
  /**
   * Overridable for tests; defaults to a real filesystem existence check
   * (defaultRecoverySnapshotExists). Never throws, a stat failure reads as
   * "absent" rather than taking the exit path down.
   */
  readonly recoverySnapshotExists?: (surface: SessionSurface, sessionId: string) => boolean;
  /** Overridable for tests; defaults to `<home>/.goodvibes/tui/crashes.jsonl`. */
  readonly crashLogPath?: string;
  /** Overridable for tests; defaults to a descriptor write the output guard cannot intercept. */
  readonly writeStderr?: (line: string) => void;
}

export interface ProcessLifecycleHandlers {
  /** The graceful teardown; `code` is the process exit code (0 when omitted). */
  readonly exitApp: (code?: number) => Promise<void>;
  readonly enterTerminal: () => void;
  readonly suspendTerminal: () => void;
  readonly restoreTerminal: () => void;
  /** Emit or refresh the OSC 7577 session-resume token for compatible terminal multiplexers. */
  readonly emitResumeToken: (argv?: readonly string[] | undefined) => void;
  /**
   * True once restoreTerminal has run. The compositor must never write another
   * frame after this: the terminal is back on the user's primary screen, and a
   * late cursor-positioned frame (async shutdown races, stray timers) would
   * paint over shell content and strand the prompt mid-screen.
   */
  readonly isTerminalRestored: () => boolean;
  readonly resizeHandler: () => void;
  readonly sigintHandler: () => void;
  readonly unhandledRejectionHandler: (reason: unknown) => void;
  readonly uncaughtExceptionHandler: (err: Error) => void;
  readonly terminationSignalHandler: (signal: NodeJS.Signals) => void;
  readonly exitListener: () => void;
}

export function installProcessLifecycle(deps: ProcessLifecycleDeps): ProcessLifecycleHandlers {
  const {
    stdin,
    stdout,
    ctx,
    noAltScreen,
    ansi,
    getInput,
    render,
    getTerminalOutputGuard,
    getPromptContentWidth,
    buildSessionContinuityHints,
    unsubs,
    getRecoveryInterval,
    setRecoveryInterval,
    getStopSpokenOutputForExit,
    saveNoticeAfterMs = SAVE_NOTICE_AFTER_MS,
    shutdownHardTimeoutMs = SHUTDOWN_HARD_TIMEOUT_MS,
    recoverySnapshotExists = defaultRecoverySnapshotExists,
  } = deps;

  // Cleanup and its diagnostics must not prevent an independent owner from
  // releasing resources, or strand the terminal before the final process exit.
  const reportCleanupError = (phase: string, error: unknown): void => {
    const failures: unknown[] = error instanceof AggregateError ? error.errors : [error];
    for (const failure of failures) {
      try { logger.debug(`${phase} error during process cleanup (non-fatal)`, { error: summarizeError(failure) }); } catch { /* best-effort */ }
    }
  };
  const bestEffort = (phase: string, cleanup: () => void): void => {
    try { cleanup(); } catch (error) { reportCleanupError(phase, error); }
  };

  const resolveCrashLogPath = (): string =>
    deps.crashLogPath ?? join(ctx.services.homeDirectory, '.goodvibes', GOODVIBES_TUI_SURFACE_ROOT, CRASH_LOG_FILENAME);
  // The durable trace of a fault: a record in the bounded crash log that support
  // tooling reads. Synchronous and best-effort, it must never cost the exit or
  // the notices that follow it.
  const recordCrash = (kind: 'uncaughtException' | 'unhandledRejection', thrown: unknown): { readonly path: string; readonly written: boolean } | null => {
    try {
      const record = buildCrashRecord(kind, thrown, {
        version: VERSION,
        surface: GOODVIBES_TUI_SURFACE_ROOT,
        sessionId: ctx.runtime?.sessionId ?? null,
      });
      const path = resolveCrashLogPath();
      return { path, written: appendCrashRecord(path, record) };
    } catch (error) {
      reportCleanupError('crash record', error);
      return null;
    }
  };

  const sigintHandler = (): void => getInput().feed('\x03');
  const rejectionNotices = createErrorNoticeOwner(deps.errorNoticeTimeoutMs);
  let noticesClosed = false;
  let _unhandledRejectionCount = 0;
  let _unhandledRejectionWindowStart = Date.now();
  const unhandledRejectionHandler = (reason: unknown): void => {
    recordCrash('unhandledRejection', reason);
    if (noticesClosed) return;
    const now = Date.now();
    if (now - _unhandledRejectionWindowStart > 10000) {
      _unhandledRejectionCount = 0;
      _unhandledRejectionWindowStart = now;
    }
    _unhandledRejectionCount++;
    const msg = summarizeError(reason);
    if (_unhandledRejectionCount > 3) {
      // A cascading failure supersedes earlier pending individual readings.
      rejectionNotices.cancel();
      bestEffort('rejection logging', () => logger.error('CRITICAL: cascading unhandled rejections; consider restarting', {
        count: _unhandledRejectionCount,
        windowMs: now - _unhandledRejectionWindowStart,
        error: String(reason),
      }));
      bestEffort('critical error notice', () => ctx.systemMessageRouter.high(
        `[Critical] Multiple errors detected (${_unhandledRejectionCount} in 10s). If the issue persists, please restart. Latest: ${msg}`,
        'error'
      ));
      bestEffort('critical error render', render);
    } else {
      const sessionId = ctx.runtime?.sessionId;
      bestEffort('rejection logging', () => logger.error('unhandledRejection', { error: String(reason), stack: reason instanceof Error ? reason.stack : undefined }));
      rejectionNotices.enqueue(reason, 'tui.unhandled-rejection', {
        isCurrent: () => !noticesClosed && ctx.runtime?.sessionId === sessionId,
        deliver: (classified) => {
          let line: string;
          if (classified === null) {
            // Missing/rejecting judgment is an unavailable reading, never
            // evidence that the provider or GoodVibes caused this failure.
            line = `[Error] ${unavailableErrorLine(reason)}`;
          } else if (classified.kind !== 'generic') {
            line = `[Error] ${userErrorLine(classified)}`;
          } else {
            const record = typeof reason === 'object' && reason !== null ? reason as Record<string, unknown> : {};
            const providerShaped = typeof record['provider'] === 'string' || typeof record['statusCode'] === 'number' || typeof record['status'] === 'number';
            line = providerShaped
              ? `[Error] Unexpected error: ${msg}. Retry your last message, or switch models with /model.`
              : `[Error] Unexpected error: ${msg}. This is a GoodVibes bug, not a provider failure; if it repeats, restart the session.`;
          }
          ctx.systemMessageRouter.high(line, 'error');
          render();
        },
      });
    }
  };
  const resizeHandler = (): void => {
    getInput().setContentWidth(getPromptContentWidth());
    deps.onResize?.();
    ctx.compositor.resetDiff();
    render();
  };

  // Terminal enter/restore sequencing is the byte-identical seam both daemon
  // front-ends share, so it lives in @goodvibes/engine/terminal-shell and this
  // wiring delegates startup, editor suspension and final restore to it, so
  // every keyboard-mode push has exactly one pop. The graceful shutdown below
  // (draining services, persisting sessions, exit codes) is TUI-specific and
  // stays local, calling restoreTerminal() for the synchronous hand-back.
  //
  // The injected `ansi` restore sequences are mapped onto the package's escape
  // set so the exact bytes the TUI has always emitted are preserved. The no-alt
  // exit deliberately uses the package's CLEAR_VIEWPORT_HOME ('\x1b[2J\x1b[H',
  // no ESC[3J), never ansi.CLEAR_SCREEN, which carries the scrollback-wiping 3J.
  // A closed window or hung-up pty ends the session through stdin, not as a crash.
  ignoreGoneTerminalWrites(stdout);
  const terminalLifecycle = createTerminalLifecycle({
    write: (data) => { stdout.write(data); },
    noAltScreen,
    inlineMode: deps.inlineMode === true,
    // Off: the terminal keeps the mouse, so dragging selects text its own way.
    mouseCapture: ctx.services.configManager.get('display.mouseCapture') !== false,
    guardedWrite: allowTerminalWrite,
    disposeOutputGuard: () => bestEffort('terminal output guard disposal', () => getTerminalOutputGuard().dispose()),
    setRawMode: (enabled) => bestEffort('terminal raw mode reset', () => stdin.setRawMode(enabled)),
    getResumeArgv: () => {
      const sid = ctx.runtime?.sessionId || ctx.sessionId;
      if (!sid) return undefined;
      const wd = ctx.services.configManager.getWorkingDirectory();
      return wd
        ? ['goodvibes', '--working-dir', wd, '--resume', sid]
        : ['goodvibes', '--resume', sid];
    },
    escapes: {
      ...TERMINAL_ESCAPES,
      ALT_SCREEN_EXIT: ansi.ALT_SCREEN_EXIT,
      PASTE_DISABLE: ansi.PASTE_DISABLE,
      KEYBOARD_EXT_DISABLE: ansi.KEYBOARD_EXT_DISABLE,
      MOUSE_DISABLE: ansi.MOUSE_DISABLE,
      CURSOR_SHOW: ansi.CURSOR_SHOW,
      FOCUS_DISABLE: ansi.FOCUS_DISABLE,
    },
  });
  // Idempotent, synchronous-only terminal restore. Safe to call from process.on('exit'),
  // signal handlers, uncaughtException, and exitApp. Disposes the output guard AFTER the
  // restore write so a crash stack reaches the real stderr instead of being suppressed.
  const restoreTerminal = (): void => {
    noticesClosed = true;
    rejectionNotices.dispose();
    bestEffort('inline cleanup before terminal restore', () => deps.onBeforeRestore?.());
    bestEffort('terminal restore write', () => terminalLifecycle.restoreTerminal());
  };

  let sessionRelease: Promise<void> | undefined;
  const releaseSession = (): Promise<void> => {
    if (sessionRelease) return sessionRelease;
    try {
      sessionRelease = Promise.resolve(deps.releaseSession?.()).catch((error) => reportCleanupError('session release', error));
    } catch (error) {
      reportCleanupError('session release', error);
      sessionRelease = Promise.resolve();
    }
    return sessionRelease;
  };
  let releaseExitScheduled = false;
  const exitAfterRelease = (code: number): void => {
    if (releaseExitScheduled) return;
    releaseExitScheduled = true;
    if (!deps.releaseSession) { process.exit(code); return; }
    let deadline: ReturnType<typeof setTimeout> | undefined;
    void Promise.race([releaseSession(), new Promise<void>((resolve) => { deadline = setTimeout(resolve, shutdownHardTimeoutMs); })])
      .finally(() => { clearTimeout(deadline); process.exit(code); });
  };

  // A crash never reaches ctx.shutdown, and a signal or graceful shutdown can
  // lose its deadline: write the recovery snapshot first, synchronously, so the
  // next launch can restore the in-flight turn. Only when the conversation
  // changed since its last write (a store save or a snapshot): otherwise what
  // is on disk already holds it, and exit costs no extra copy.
  const writeExitRecoverySnapshot = (): void => bestEffort('exit recovery snapshot', () => {
    writeCrashSnapshotIfChanged({
      conversation: ctx.conversation,
      sessionId: ctx.runtime.sessionId,
      surface: ctx.services.surface,
      buildSessionContinuityHints,
      moment: 'EXIT',
    });
  });

  const uncaughtExceptionHandler = (err: Error): void => {
    const crashLog = recordCrash('uncaughtException', err);
    restoreTerminal();
    writeExitRecoverySnapshot();
    bestEffort('uncaughtException logging', () => logger.error('uncaughtException: terminal restored, exiting', { error: summarizeError(err), stack: err.stack }));
    // The line naming the crash is the only record of it. process.exit does not
    // drain the activity log's buffer, so it goes to disk here rather than
    // relying on the exit hook that also runs, the crash log is worth stating
    // the intent for at the site that produces it.
    bestEffort('activity log flush', flushActivityLogSync);
    // The terminal is back on the user's own screen, so these lines survive the
    // exit instead of vanishing with the alternate screen. A descriptor write is
    // out of the full-screen output guard's reach.
    bestEffort('crash stderr', () => {
      const writeStderr = deps.writeStderr ?? writeFatalLine;
      writeStderr(`goodvibes crashed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      if (crashLog) writeStderr(crashRecordLine(crashLog.path, crashLog.written));
    });
    exitAfterRelease(1);
  };
  const terminationSignalHandler = (signal: NodeJS.Signals): void => {
    restoreTerminal();
    writeExitRecoverySnapshot();
    bestEffort('termination signal logging', () => logger.error(`Received ${signal}: terminal restored, exiting`, {}));
    bestEffort('activity log flush', flushActivityLogSync);
    // The full teardown: ! commands, /test runs and task-lifetime processes run in their own process groups, so
    // the terminal's hangup never reaches them; the unsubscribes and ctx.shutdown stop them. A repeated signal
    // joins the same teardown.
    void exitApp(signal === 'SIGHUP' ? 129 : 143);
  };
  const exitListener = (): void => { restoreTerminal(); void releaseSession(); };

  const performExit = async (code: number): Promise<void> => {
    writeExitRecoverySnapshot();
    // Start each owner in order, attach rejection handlers immediately, and let
    // asynchronous drains finish together after the synchronous terminal hand-back.
    const drains: Promise<void>[] = [];
    const startCleanup = (phase: string, cleanup: () => void | Promise<void>): void => {
      try {
        drains.push(Promise.resolve(cleanup()).catch((error) => reportCleanupError(phase, error)));
      } catch (error) {
        reportCleanupError(phase, error);
      }
    };
    // Already-playing speech may finish while other cleanup proceeds; queued
    // speech is dropped by stopForExit. The shared deadline bounds every drain.
    startCleanup('session release', releaseSession);
    startCleanup('spoken output drain', () => getStopSpokenOutputForExit()?.());
    unsubs.forEach((fn, index) => startCleanup(`unsubscribe ${index}`, fn));
    let interval: ReturnType<typeof setInterval> | null = null;
    bestEffort('recovery interval lookup', () => { interval = getRecoveryInterval(); });
    if (interval !== null) bestEffort('recovery interval clear', () => clearInterval(interval!));
    bestEffort('recovery interval reset', () => setRecoveryInterval(null));
    bestEffort('stdin listener removal', () => { stdin.removeAllListeners('data'); });
    bestEffort('resize listener removal', () => { stdout.removeListener('resize', resizeHandler); });
    bestEffort('SIGINT listener removal', () => { process.removeListener('SIGINT', sigintHandler); });
    bestEffort('rejection listener removal', () => { process.removeListener('unhandledRejection', unhandledRejectionHandler); });
    // Return the terminal before any asynchronous cleanup is awaited.
    restoreTerminal();
    let shutdownOk = false;
    let beforeDeadline = true;
    const saveNoticeTimer = setTimeout(() => {
      if (ctx.sessionSaved?.()) return; // saved; only releases are still running
      bestEffort('save progress notice', () => { stdout.write('saving session…\n'); });
    }, saveNoticeAfterMs);
    let shutdownTimer: ReturnType<typeof setTimeout> | undefined;
    startCleanup('ctx.shutdown', async () => {
      // If the snapshot itself fails, keep recovery rather than overwrite a
      // durable session with fabricated empty data. Optional metadata failure
      // still allows the intact conversation to reach the durable save.
      const snapshot = ctx.conversation.toJSON() as { messages: Array<ConversationMessageSnapshot>; timestamp?: number };
      let persisted: Awaited<ReturnType<typeof buildPersistedSessionContext>> = {};
      try {
        persisted = await buildPersistedSessionContext(snapshot.messages, ctx.conversation.getTitleSource(), buildSessionContinuityHints());
      } catch (error) {
        reportCleanupError('session continuity', error);
      }
      // A late metadata result must not start new shutdown work after exit.
      if (!beforeDeadline) return;
      try {
        await ctx.shutdown({ ...snapshot, ...persisted });
      } catch (error) {
        // The session was saved; only releasing another owner failed. Say so in
        // the log, but do not treat the save as incomplete or keep recovery.
        if (!(error instanceof ShutdownReleaseError)) throw error;
        reportCleanupError('resource release', error);
      }
      shutdownOk = beforeDeadline;
    });
    try {
      await Promise.race([
        Promise.all(drains),
        new Promise<void>((resolve) => { shutdownTimer = setTimeout(resolve, shutdownHardTimeoutMs); }),
      ]);
    } finally {
      beforeDeadline = false;
      clearTimeout(saveNoticeTimer);
      clearTimeout(shutdownTimer);
    }
    // The save runs before every release, so a release still waiting on a slow
    // daemon at the deadline does not mean the session was lost.
    if (!shutdownOk && ctx.sessionSaved?.()) shutdownOk = true;
    // Recovery is removed only after the durable save confirms success.
    // Each finalizer is independent: a recovery or session-lock failure cannot skip
    // the log flush or process exit, and a logging failure cannot stop exit.
    if (shutdownOk) {
      bestEffort('recovery removal', () => deleteRecoveryFile({ surface: ctx.services.surface }, ctx.runtime.sessionId));
    } else {
      bestEffort('recovery receipt', () => {
        const kept = recoverySnapshotExists(ctx.services.surface, ctx.runtime.sessionId);
        stdout.write(kept
          ? 'exit before save completed: a recovery snapshot was kept for next launch\n'
          : 'exit before save completed: no recovery snapshot had been written yet\n');
      });
    }
    bestEffort('session lock release', () => closeSessionHere(ctx.services.surface, ctx.runtime.sessionId));
    bestEffort('activity log flush', flushActivityLogSync);
    process.exit(code);
  };

  let exitPromise: Promise<void> | undefined;
  const exitApp = (code = 0): Promise<void> => {
    if (exitPromise) return exitPromise;
    let resolveExit!: () => void;
    let rejectExit!: (error: unknown) => void;
    // Publish ownership before invoking a cleanup callback: one can reenter
    // exitApp synchronously, and every caller must wait for this same drain.
    exitPromise = new Promise<void>((resolve, reject) => { resolveExit = resolve; rejectExit = reject; });
    void performExit(code).then(resolveExit, rejectExit);
    return exitPromise;
  };

  return {
    exitApp,
    enterTerminal: terminalLifecycle.enterTerminal,
    suspendTerminal: terminalLifecycle.suspendTerminal,
    restoreTerminal,
    emitResumeToken: terminalLifecycle.emitResumeToken,
    isTerminalRestored: terminalLifecycle.isTerminalRestored,
    resizeHandler,
    sigintHandler,
    unhandledRejectionHandler,
    uncaughtExceptionHandler,
    terminationSignalHandler,
    exitListener,
  };
}
