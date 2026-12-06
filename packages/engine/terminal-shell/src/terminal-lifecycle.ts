/**
 * terminal-lifecycle.ts, shared terminal enter/restore sequencing for GoodVibes
 * daemon front-ends.
 *
 * Both front-ends drive a full-screen terminal UI and must enter and later
 * restore the terminal identically. When these sequences diverge between them,
 * exit teardown leaves the wrong screen active or wipes the user's scrollback,
 * a defect class that recurs whenever the two copies drift. This module is the
 * single home for the escape sequences and the enter/restore ordering, so both
 * front-ends share one implementation.
 *
 * What lives here is only the terminal-state sequencing and the restored-state
 * gate. The graceful application shutdown (draining services, persisting
 * sessions, exit codes) is front-end-specific and stays in each app's own
 * process-lifecycle wiring; that wiring calls `restoreTerminal()` from this
 * module for the synchronous terminal hand-back.
 */

/**
 * The canonical control sequences the shell writes to enter and leave terminal
 * mode (alt screen, mouse, cursor, keyboard-extension, paste, and focus
 * reporting). Shared verbatim so the two front-ends cannot drift on the bytes.
 */
export const TERMINAL_ESCAPES = {
  ALT_SCREEN_ENTER: '\x1b[?1049h',
  ALT_SCREEN_EXIT: '\x1b[?1049l',
  MOUSE_ENABLE: '\x1b[?1000h\x1b[?1002h\x1b[?1006h',
  MOUSE_DISABLE: '\x1b[?1006l\x1b[?1002l\x1b[?1000l',
  CURSOR_HIDE: '\x1b[?25l',
  CURSOR_SHOW: '\x1b[?25h',
  // Retain xterm modifyOtherKeys support, and push/pop Kitty flags so a
  // calling terminal application gets its own keyboard mode back on exit.
  KEYBOARD_EXT_ENABLE: '\x1b[>4;2m\x1b[>1u',
  KEYBOARD_EXT_DISABLE: '\x1b[>4;0m\x1b[<u',
  PASTE_ENABLE: '\x1b[?2004h',
  PASTE_DISABLE: '\x1b[?2004l',
  FOCUS_ENABLE: '\x1b[?1004h',
  FOCUS_DISABLE: '\x1b[?1004l',
  /**
   * Clear viewport + home the cursor, WITHOUT ESC[3J. The 3J form wipes the
   * user's PRIMARY-screen scrollback on several emulators; the restore path
   * must never use it. Used by the no-alt-screen restore path.
   */
  CLEAR_VIEWPORT_HOME: '\x1b[2J\x1b[H',
} as const;

export type TerminalEscapes = typeof TERMINAL_ESCAPES;

/**
 * The subset of escape sequences the enter/restore paths compose. Defaults to
 * TERMINAL_ESCAPES; overridable only for tests that assert exact byte output.
 */
export interface TerminalSequenceSet {
  readonly ALT_SCREEN_ENTER: string;
  readonly ALT_SCREEN_EXIT: string;
  readonly MOUSE_ENABLE: string;
  readonly MOUSE_DISABLE: string;
  readonly CURSOR_HIDE: string;
  readonly CURSOR_SHOW: string;
  readonly KEYBOARD_EXT_ENABLE: string;
  readonly KEYBOARD_EXT_DISABLE: string;
  readonly PASTE_ENABLE: string;
  readonly PASTE_DISABLE: string;
  readonly FOCUS_ENABLE: string;
  readonly FOCUS_DISABLE: string;
  readonly CLEAR_VIEWPORT_HOME: string;
}

/**
 * The bytes written to enter terminal mode: alt screen (unless disabled),
 * clear + home (no 3J), cursor hidden, then the input modes. With `mouse`
 * false (`display.mouseCapture` off) the mouse is left to the terminal, so
 * dragging selects text the terminal's own way.
 */
export function buildEnterSequence(
  noAltScreen: boolean,
  escapes: TerminalSequenceSet = TERMINAL_ESCAPES,
  mouse = true,
  inlineMode = false,
): string {
  if (inlineMode) {
    // Inline / accessible mode preserves native terminal scrollback and mouse scrolling:
    // never switch to alt-screen, never clear the viewport, and never capture the mouse.
    return escapes.KEYBOARD_EXT_ENABLE
      + escapes.PASTE_ENABLE
      + escapes.FOCUS_ENABLE;
  }
  return (noAltScreen ? '' : escapes.ALT_SCREEN_ENTER)
    + escapes.CLEAR_VIEWPORT_HOME
    + escapes.CURSOR_HIDE
    + (mouse ? escapes.MOUSE_ENABLE : '')
    + escapes.KEYBOARD_EXT_ENABLE
    + escapes.PASTE_ENABLE
    + escapes.FOCUS_ENABLE;
}

/**
 * The bytes written to hand the terminal back: input modes off, then the
 * screen switch, then cursor-show LAST so visibility applies to the screen the
 * shell prompt lands on.
 *
 * Alt-screen path: just leave the alt screen, 1049l restores the primary
 * screen and cursor exactly as they were at launch. Clearing first is
 * pointless (the alt screen is discarded) and actively harmful: a clear with
 * ESC[3J wipes the PRIMARY scrollback on several emulators even when issued
 * from the alt screen.
 *
 * No-alt path: the compositor painted over the primary screen, so clear the
 * viewport and home the cursor, but WITHOUT 3J, the user's scrollback is
 * theirs.
 */
export function buildExitSequence(
  noAltScreen: boolean,
  escapes: TerminalSequenceSet = TERMINAL_ESCAPES,
  inlineMode = false,
): string {
  if (inlineMode) {
    // Inline / accessible mode never clears viewport or disables mouse capture we never enabled.
    return escapes.PASTE_DISABLE + escapes.KEYBOARD_EXT_DISABLE + escapes.FOCUS_DISABLE + escapes.CURSOR_SHOW;
  }
  const exitScreen = noAltScreen ? escapes.CLEAR_VIEWPORT_HOME : escapes.ALT_SCREEN_EXIT;
  return escapes.PASTE_DISABLE + escapes.KEYBOARD_EXT_DISABLE + escapes.MOUSE_DISABLE + escapes.FOCUS_DISABLE
    + exitScreen + escapes.CURSOR_SHOW;
}

/** Allowlist of POSIX shell-safe token characters that need no single-quoting in OSC 7577. */
const OSC_7577_SAFE_TOKEN = /^[A-Za-z0-9_./:=+-]+$/;

/**
 * Build an OSC 7577 terminal session-resume sequence for compatible multiplexers
 * (such as Rex). Strips C0/C1 control bytes and POSIX single-quotes every token
 * outside the strict safe-character allowlist (`[A-Za-z0-9_./:=+-]`) so shell
 * metacharacters (`;`, `|`, `&`, `$(...)`, backticks, quotes, redirects, globs,
 * whitespace) cannot inject commands. Terminated by BEL (`\x07`).
 */
export function buildOsc7577ResumeSequence(argv: readonly string[]): string {
  const safeArgs = argv
    .map((arg) => arg.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '').trim())
    .filter((arg) => arg.length > 0)
    .map((arg) => (OSC_7577_SAFE_TOKEN.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`));
  if (safeArgs.length === 0) return '';
  return `\x1b]7577;${safeArgs.join(' ')}\x07`;
}

/** Clear any previously advertised OSC 7577 resume token on clean exit. */
export function buildOsc7577ClearSequence(): string {
  return '\x1b]7577;\x07';
}

export interface TerminalLifecycleDeps {
  /** Raw write to the terminal output stream (typically stdout.write bound). */
  readonly write: (data: string) => void;
  /**
   * Whether the alt screen is skipped. Mirrors the front-end's --no-alt-screen
   * flag: when true, enter never switches to the alt screen and restore clears
   * the primary viewport (without 3J) instead of leaving the alt screen.
   */
  readonly noAltScreen: boolean;
  /**
   * True for `--inline` / `--accessible` main-screen modes: skips viewport clearing
   * and mouse capture on enter/exit so user scrollback is never clobbered.
   */
  readonly inlineMode?: boolean | undefined;
  /** Whether the program takes the mouse (`display.mouseCapture`, read at start); true when absent. */
  readonly mouseCapture?: boolean | undefined;
  /**
   * Wrap the restore write so it is not suppressed by an output guard. When a
   * front-end installs a stdout guard, restore must still reach the real
   * terminal. Defaults to calling the write directly.
   */
  readonly guardedWrite?: (write: () => void) => void;
  /**
   * Dispose the front-end's terminal output guard, if any. Called AFTER the
   * restore write so a crash stack reaches the real stderr instead of being
   * suppressed by the guard. No-op by default.
   */
  readonly disposeOutputGuard?: () => void;
  /**
   * Set raw mode on the input stream. Called last during restore; wrapped in a
   * try/catch because stdin may not be a TTY. No-op by default.
   */
  readonly setRawMode?: (enabled: boolean) => void;
  /** Escape sequences; defaults to the shared TERMINAL_ESCAPES. */
  readonly escapes?: TerminalSequenceSet;
  /** Optional supplier for the OSC 7577 terminal session-resume command (e.g. `['goodvibes', '--resume', sessionId]`). */
  readonly getResumeArgv?: (() => readonly string[] | undefined) | undefined;
}

export interface TerminalLifecycle {
  /**
   * Compose and write the enter sequence: alt-screen (unless noAltScreen),
   * clear + home, hide cursor, then enable mouse / keyboard-extension / paste /
   * focus reporting. Repeated calls are ignored until suspendTerminal; calls
   * after the final restore are ignored permanently.
   */
  readonly enterTerminal: () => void;
  /** Temporarily hand back the screen and keyboard modes to an external editor. */
  readonly suspendTerminal: () => void;
  /**
   * Idempotent, synchronous-only terminal restore. Safe to call from
   * process 'exit', signal handlers, uncaughtException, and the graceful exit
   * path. Disposes the output guard AFTER the restore write so a crash stack
   * still reaches the real stderr.
   */
  readonly restoreTerminal: () => void;
  /** Emit or refresh the OSC 7577 session-resume token for compatible terminal multiplexers. */
  readonly emitResumeToken: (argv?: readonly string[] | undefined) => void;
  /**
   * True once restoreTerminal has run. The compositor must never write another
   * frame after this: the terminal is back on the user's primary screen, and a
   * late cursor-positioned frame (async shutdown races, stray timers) would
   * paint over shell content and strand the prompt mid-screen. Wire the render
   * scheduler's `isReleased` to this.
   */
  readonly isTerminalRestored: () => boolean;
}

/**
 * Build the shared terminal lifecycle around a front-end's injected terminal
 * I/O. Behavior mirrors the reference front-end exactly: enter switches to the
 * alt screen (unless disabled) and enables the input modes; restore leaves the
 * alt screen (or clears the primary viewport without 3J), shows the cursor on
 * the screen the shell prompt lands on, then hands input back.
 */
export function createTerminalLifecycle(deps: TerminalLifecycleDeps): TerminalLifecycle {
  const escapes = deps.escapes ?? TERMINAL_ESCAPES;
  const guardedWrite = deps.guardedWrite ?? ((write: () => void): void => write());
  const disposeOutputGuard = deps.disposeOutputGuard ?? ((): void => {});
  const setRawMode = deps.setRawMode ?? ((): void => {});

  let terminalActive = false;
  let terminalRestored = false;
  let resumeTokenEmitted = false;
  const emitResumeToken = (argv?: readonly string[] | undefined): void => {
    if (!terminalActive || terminalRestored) return;
    const resolved = argv ?? deps.getResumeArgv?.();
    if (!resolved || resolved.length === 0) return;
    const seq = buildOsc7577ResumeSequence(resolved);
    if (!seq) return;
    resumeTokenEmitted = true;
    guardedWrite(() => deps.write(seq));
  };
  const inlineMode = deps.inlineMode === true;
  const enterTerminal = (): void => {
    if (terminalActive || terminalRestored) return;
    const resumeArgv = deps.getResumeArgv?.();
    const resumeSeq = resumeArgv && resumeArgv.length > 0 ? buildOsc7577ResumeSequence(resumeArgv) : '';
    if (resumeSeq) resumeTokenEmitted = true;
    guardedWrite(() => deps.write(buildEnterSequence(deps.noAltScreen, escapes, deps.mouseCapture !== false, inlineMode) + resumeSeq));
    terminalActive = true;
  };

  const suspendTerminal = (): void => {
    // In particular, never pop the caller's Kitty stack before we pushed a
    // mode, or pop it a second time if shutdown happens in an external editor.
    if (!terminalActive) return;
    terminalActive = false;
    const clearResume = resumeTokenEmitted ? buildOsc7577ClearSequence() : '';
    resumeTokenEmitted = false;
    guardedWrite(() => deps.write(clearResume + buildExitSequence(deps.noAltScreen, escapes, inlineMode)));
  };

  const restoreTerminal = (): void => {
    if (terminalRestored) return;
    terminalRestored = true;
    try {
      if (terminalActive) {
        suspendTerminal();
      } else {
        resumeTokenEmitted = false;
      }
    } finally {
      // Dispose the guard AFTER the restore write so a crash stack reaches the
      // real stderr instead of being suppressed by the guard.
      try { disposeOutputGuard(); } finally {
        try { setRawMode(false); } catch { /* input stream may not be a TTY */ }
      }
    }
  };

  return {
    enterTerminal,
    suspendTerminal,
    restoreTerminal,
    emitResumeToken,
    isTerminalRestored: () => terminalRestored,
  };
}

/**
 * A terminal that has gone away (its window closed, its pty hung up) answers
 * every write with EIO or EPIPE, which the output stream raises as an 'error'
 * event after the write call returned, so no try around the write sees it.
 * Without a listener that event is an uncaught exception: closing the window
 * would end the session with a crash record and a "crashed" line. The session
 * ends through stdin's end instead. Any other stream error is raised as before.
 */
export function ignoreGoneTerminalWrites(stream: {
  on(event: 'error', listener: (error: Error) => void): unknown;
}): void {
  stream.on('error', (error) => {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EIO' || code === 'EPIPE') return;
    throw error;
  });
}
