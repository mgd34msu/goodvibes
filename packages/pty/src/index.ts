import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { defineModule, type GoodVibesModule, type SessionEvent } from '@goodvibes/contracts';
import { redactLocalText, StreamingSecretScrubber } from '@goodvibes/redaction';
import {
  assertSafeWorkspaceDir,
  assertWithinWorkspace,
  buildSanitizedEnv,
  type SandboxBackend,
  wrapContainedCommand,
} from '@goodvibes/sandbox';

export interface PtyAccessContext {
  /** Authenticated principal identity (e.g. `owner`, `device:<id>`, `session:<id>`). */
  readonly principalId?: string | undefined;
  /** Optional conversation/session binding for session-scoped principals or PTYs. */
  readonly sessionId?: string | undefined;
  /** True only for trusted owner / admin principals allowed to access any unscoped PTY. */
  readonly isAdmin?: boolean | undefined;
  /** Optional registered workspace roots permitted for non-admin callers. */
  readonly allowedWorkspaceRoots?: readonly string[] | undefined;
}

export interface PtySessionInfo {
  readonly ptyId: string;
  readonly cwd: string;
  readonly shell: string;
  readonly cols: number;
  readonly rows: number;
  readonly running: boolean;
  readonly isNativePty: boolean;
  readonly createdAt: number;
  readonly exitCode?: number | undefined;
  readonly sandboxBackend?: SandboxBackend | undefined;
  readonly containmentStatus?: 'active' | 'unavailable' | 'host' | undefined;
  readonly ownerPrincipalId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
}

export interface PtyManagerOptions {
  /**
   * Enforce OS-level containment (`bwrap` / Seatbelt / Landlock) for every PTY spawned by this manager.
   * Accepts a boolean or a live predicate (e.g. `() => policy.requiresOsContainment()`).
   * When true, `create()` fails closed with `ContainmentUnavailableError` if no OS sandbox backend is available.
   */
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  /** Prefer OS sandbox wrapping (`bwrap` / Seatbelt / Landlock) even when containment is not strictly required. */
  readonly useBubblewrap?: boolean | undefined;
  /** Require OS network namespace / sandbox isolation for spawned PTY shells. */
  readonly isolateNetwork?: boolean | undefined;
  /**
   * Optional live resolver returning the caller's principal/session/workspace context
   * (e.g. backed by `AsyncLocalStorage` in the daemon). When set, every PTY is bound to its
   * owner principal/session/workspace and cross-session / non-admin hijacking is rejected fail-closed.
   */
  readonly resolveCallerContext?: (() => PtyAccessContext | undefined) | undefined;
}

interface BunTerminalLike {
  write(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  close(): void;
}

interface VtScreenState {
  rows: string[][];
  row: number;
  col: number;
  savedRow?: number | undefined;
  savedCol?: number | undefined;
  lastChar: string;
}

interface EscapeStripState {
  pendingEsc?: boolean | undefined;
  pendingCsi?: string | undefined;
  pendingCharsetEsc?: '(' | ')' | undefined;
  inDangerousEscape?: boolean | undefined;
  inDangerousEscapeIsOsc?: boolean | undefined;
  dangerousEscapeSawEsc?: boolean | undefined;
  inC1Csi?: boolean | undefined;
  scrubber?: StreamingSecretScrubber | undefined;
  lineStartScrubber?: StreamingSecretScrubber | undefined;
  latestSecrets?: readonly string[] | undefined;
  vtPendingCr?: boolean | undefined;
  vtLineRaw?: string | undefined;
  vtLineEmitted?: string | undefined;
  vtLineVisibleLen?: number | undefined;
  vtLineHasEdit?: boolean | undefined;
  vtLinePushedToScrubber?: boolean | undefined;
  vtLineTruncated?: boolean | undefined;
  vtLineEvictedInPem?: boolean | undefined;
  vtLineEvictedQuoteChar?: '"' | "'" | undefined;
  vtLineEvictedQuoteEscaped?: boolean | undefined;
  vtLineStartInPemBlock?: boolean | undefined;
  vtInPemBlock?: boolean | undefined;
  vtCommittedTail?: string | undefined;
  vtOpenQuoteChar?: '"' | "'" | undefined;
  vtOpenQuoteEscaped?: boolean | undefined;
  vtPartialPending?: string | undefined;
  vtScreen?: VtScreenState | undefined;
  vtScreenUsedVerticalEdit?: boolean | undefined;
}

interface ActivePty {
  info: PtySessionInfo;
  proc: Bun.Subprocess;
  terminal?: BunTerminalLike | undefined;
  stdinPipe?: { write(data: string | Uint8Array): unknown; end?: () => unknown } | undefined;
  buffer: string;
  /** Retained for state shape compatibility; cross-chunk holdback is managed inside StreamingSecretScrubber. */
  rawTail: string;
  totalChars: number;
  scrubber?: StreamingSecretScrubber | undefined;
  lineStartScrubber?: StreamingSecretScrubber | undefined;
  latestSecrets?: readonly string[] | undefined;
  /** Cross-chunk escape and VT line-edit state for native PTY stream. */
  pendingEsc?: boolean | undefined;
  pendingCsi?: string | undefined;
  pendingCharsetEsc?: '(' | ')' | undefined;
  inDangerousEscape?: boolean | undefined;
  inDangerousEscapeIsOsc?: boolean | undefined;
  dangerousEscapeSawEsc?: boolean | undefined;
  inC1Csi?: boolean | undefined;
  vtPendingCr?: boolean | undefined;
  vtLineRaw?: string | undefined;
  vtLineEmitted?: string | undefined;
  vtLineVisibleLen?: number | undefined;
  vtLineHasEdit?: boolean | undefined;
  vtLinePushedToScrubber?: boolean | undefined;
  vtLineTruncated?: boolean | undefined;
  vtLineEvictedInPem?: boolean | undefined;
  vtLineEvictedQuoteChar?: '"' | "'" | undefined;
  vtLineEvictedQuoteEscaped?: boolean | undefined;
  vtLineStartInPemBlock?: boolean | undefined;
  vtInPemBlock?: boolean | undefined;
  vtCommittedTail?: string | undefined;
  vtOpenQuoteChar?: '"' | "'" | undefined;
  vtOpenQuoteEscaped?: boolean | undefined;
  vtPartialPending?: string | undefined;
  vtScreen?: VtScreenState | undefined;
  vtScreenUsedVerticalEdit?: boolean | undefined;
  /** True once any VT-edited line or vertical screen edit triggered redaction (prevents raw pre-`\r` leaks in `vtBuffer`). */
  hasRedactedVtEdit?: boolean | undefined;
  /** Active pipe reader cancellation callbacks so kill/exit can never hang drainPromise. */
  cancelReaders?: Array<() => void> | undefined;
  /** Active pipe drain promise so kill() can await cancellation before resolving. */
  drainPromise?: Promise<unknown> | undefined;
  /** Linux `/proc/<rootPid>/stat` starttime captured at spawn to prevent PID-reuse signaling. */
  rootStartTime?: string | undefined;
  /** POSIX session token captured at spawn on macOS/BSD (`ps -o sess=`) for session orphan reaping. */
  leaderSessionId?: string | undefined;
  /** True only when `proc.pid` is verified to own its own process group (`setsid` / `pgrp === pid`). */
  isProcessGroupLeader: boolean;
  /** Session orphans snapshotted as soon as `proc.exited` fires (before pipe drain completes). */
  exitOrphans?: TrackedProcess[] | undefined;
  /** Set synchronously as soon as proc.exited resolves (before pipe drain completes). */
  exited: boolean;
  /** Set synchronously at the start of kill() to suppress late output/exit events and archiving. */
  killed: boolean;
}

export interface PtyStreamingRedactionState {
  buffer: string;
  rawTail: string;
  totalChars: number;
  pendingEsc?: boolean | undefined;
  pendingCsi?: string | undefined;
  pendingCharsetEsc?: '(' | ')' | undefined;
  inDangerousEscape?: boolean | undefined;
  inDangerousEscapeIsOsc?: boolean | undefined;
  dangerousEscapeSawEsc?: boolean | undefined;
  inC1Csi?: boolean | undefined;
  scrubber?: StreamingSecretScrubber | undefined;
  lineStartScrubber?: StreamingSecretScrubber | undefined;
  latestSecrets?: readonly string[] | undefined;
  vtPendingCr?: boolean | undefined;
  vtLineRaw?: string | undefined;
  vtLineEmitted?: string | undefined;
  vtLineVisibleLen?: number | undefined;
  vtLineHasEdit?: boolean | undefined;
  vtLinePushedToScrubber?: boolean | undefined;
  vtLineTruncated?: boolean | undefined;
  vtLineEvictedInPem?: boolean | undefined;
  vtLineEvictedQuoteChar?: '"' | "'" | undefined;
  vtLineEvictedQuoteEscaped?: boolean | undefined;
  vtLineStartInPemBlock?: boolean | undefined;
  vtInPemBlock?: boolean | undefined;
  vtCommittedTail?: string | undefined;
  vtOpenQuoteChar?: '"' | "'" | undefined;
  vtOpenQuoteEscaped?: boolean | undefined;
  vtPartialPending?: string | undefined;
  vtScreen?: VtScreenState | undefined;
  vtScreenUsedVerticalEdit?: boolean | undefined;
  hasRedactedVtEdit?: boolean | undefined;
}

interface ExitedPtySnapshot {
  readonly info: PtySessionInfo;
  readonly buffer: string;
  readonly totalChars: number;
  readonly hasRedactedVtEdit?: boolean | undefined;
}

const ALLOWED_SHELL_BASENAMES = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ash', 'ksh', 'nu', 'pwsh']);
const BUSYBOX_SH_ALIASES = new Set(['sh', 'ash']);
const MAX_ACTIVE_PTY_SESSIONS = 16;
const MAX_ACTIVE_PTY_PER_PRINCIPAL = 4;
const MAX_ACTIVE_PTY_PER_SESSION = 4;
const MAX_EXITED_PTY_SNAPSHOTS = 32;
const MAX_EMIT_CHUNK_CHARS = 16 * 1024;
const MAX_PTY_WRITE_BYTES = 64 * 1024;
const DRAIN_AFTER_EXIT_TIMEOUT_MS = 2_000;
const KILL_GRACE_MS = 1_500;
const KILL_HARD_WAIT_MS = 3_000;

const SAFE_PTY_ENV_ALLOWLIST = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'COLORTERM',
  'LANG',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TZ',
  'EDITOR',
  'VISUAL',
  'PAGER',
  'PWD',
  'SHLVL',
  'HOSTNAME',
  'OSTYPE',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'COLUMNS',
  'LINES',
  'NO_COLOR',
  'FORCE_COLOR',
  'CLICOLOR',
  'CLICOLOR_FORCE',
]);
const SAFE_PTY_ENV_PREFIXES = ['LC_', 'XDG_'] as const;
const URL_EMBEDDED_CREDENTIAL_RE = /[a-z][a-z0-9+.-]*:\/\/[^:@/\s]+:[^@/\s]+@/i;

const DANGEROUS_ESCAPE_RE = /\x1b\][\s\S]*?(?:\x07|\x1b\\|\x9c|$)|\x1b[PX^_][\s\S]*?(?:\x1b\\|\x9c|$)|[\x90\x98\x9d\x9e\x9f][\s\S]*?(?:\x9c|\x07|\x1b\\|$)/g;
const ANSI_CSI_RE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;
const ANSI_TWO_BYTE_RE = /\x1b(?:[()][A-Za-z0-9]|[@-Z\\-_])/g;
const UNSAFE_CTRL_RE = /[\x00-\x07\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
const MAX_VT_LINE_TRACK_CHARS = 8 * 1024;
const MIN_VT_COMMITTED_TAIL_CHARS = 8 * 1024;
const MAX_STREAM_VT_SCREEN_ROWS = 200;
const MAX_SANITIZE_VT_SCREEN_ROWS = 16_384;
const MAX_PENDING_CSI_BYTES = 64;
const VT_LINE_EDIT_CSI_RE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[ABCDEFGHIJKLMPSTXZ@`abdfsu]/;
const VT_LINE_EDIT_TWO_BYTE_RE = /\x1b[78DEM]/;
const VT_VERTICAL_SCREEN_RE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[ABEFHJLMSTdfsu]|\x1b[78DEM]/;
const PEM_BEGIN_LINE_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const PEM_END_LINE_RE = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const ASSIGN_KEY_PREFIX_SRC =
  '(?:["\'])?(?:[A-Za-z0-9_-]{0,48}[_-])?(?:api[_-]?key|password|passwd|passphrase|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|secret[_-]?key|signing[_-]?key|(?:set[_-])?cookie|(?:proxy[_-])?authorization|credentials?|secret|token)\\b(?:["\'])?\\s*[:=]\\s*';
const OPEN_ASSIGN_DQUOTE_RE = new RegExp(`${ASSIGN_KEY_PREFIX_SRC}("(?:\\\\[\\s\\S]|[^"\\\\])*\\\\?)$`, 'i');
const OPEN_ASSIGN_SQUOTE_RE = new RegExp(`${ASSIGN_KEY_PREFIX_SRC}('(?:\\\\[\\s\\S]|[^'\\\\])*\\\\?)$`, 'i');

function isDangerousC1Introducer(ch: string): boolean {
  return ch === '\x9d' || ch === '\x90' || ch === '\x98' || ch === '\x9e' || ch === '\x9f';
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Keep up to `maxChars` trailing UTF-16 code units without starting on an orphaned low surrogate. */
function sliceTailSafeUtf16(str: string, maxChars: number): string {
  if (str.length <= maxChars) return str;
  if (maxChars <= 0) return '';
  let start = str.length - maxChars;
  if (
    start > 0
    && start < str.length
    && isLowSurrogate(str.charCodeAt(start))
    && isHighSurrogate(str.charCodeAt(start - 1))
  ) {
    start += 1;
  }
  return str.slice(start);
}

/** Adjust a split boundary `end` within `[minEnd, str.length]` so a UTF-16 surrogate pair is never split. */
function adjustSplitIndexSafeUtf16(str: string, end: number, minEnd: number): number {
  if (
    end > minEnd
    && end < str.length
    && isHighSurrogate(str.charCodeAt(end - 1))
    && isLowSurrogate(str.charCodeAt(end))
  ) {
    return end - 1;
  }
  return end;
}

function isUnsafeStreamingCtrlCode(code: number): boolean {
  return (
    code <= 0x07
    || code === 0x0b
    || code === 0x0c
    || (code >= 0x0e && code <= 0x1a)
    || (code >= 0x1c && code <= 0x1f)
    || (code >= 0x7f && code <= 0x9f)
  );
}

function isPromiseLike(val: unknown): val is PromiseLike<unknown> {
  return val !== null && typeof val === 'object' && 'then' in val && typeof (val as { then?: unknown }).then === 'function';
}

function buildSafePtyEnv(
  baseEnv: Record<string, string | undefined>,
  overrides: Record<string, string | undefined>,
  extraSecrets?: readonly string[],
): Record<string, string> {
  const sanitized = buildSanitizedEnv(baseEnv);
  const filteredBase: Record<string, string> = {};
  const nonTrivialSecrets = (extraSecrets ?? []).filter((s) => s.length >= 6);
  for (const [k, v] of Object.entries(sanitized)) {
    const upper = k.toUpperCase();
    const allowed =
      SAFE_PTY_ENV_ALLOWLIST.has(upper)
      || SAFE_PTY_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
    if (!allowed) continue;
    if (URL_EMBEDDED_CREDENTIAL_RE.test(v)) continue;
    if (nonTrivialSecrets.some((sec) => v.includes(sec))) continue;
    if (redactLocalText(v, extraSecrets) !== v) continue;
    filteredBase[k] = v;
  }
  return buildSanitizedEnv(filteredBase, overrides);
}

/**
 * Stateful streaming sanitizer that strips dangerous terminal control sequences
 * (OSC 52 clipboard/title injection, DCS/APC/PM/SOS payloads, and their 8-bit C1 forms
 * including `\x90` DCS, `\x98` SOS, `\x9b` CSI, `\x9c` ST, `\x9d` OSC, `\x9e` PM, `\x9f` APC)
 * even when split arbitrarily across chunk boundaries or preceded by a stray ESC (`\x1b\x9d...`),
 * while preserving printable text and benign 7-bit SGR codes.
 */
function stripDangerousTerminalEscapesStreaming(
  state: EscapeStripState,
  raw: string,
): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    const code = ch.charCodeAt(0);

    if (state.inC1Csi) {
      if (code >= 0x20 && code <= 0x3f) {
        continue;
      }
      state.inC1Csi = false;
      if (code >= 0x40 && code <= 0x7e) {
        continue;
      }
      if (ch === '\x1b' || (code >= 0x80 && code <= 0x9f)) {
        i -= 1;
      }
      continue;
    }

    if (state.pendingCsi !== undefined) {
      if (code >= 0x20 && code <= 0x3f) {
        if (state.pendingCsi.length < MAX_PENDING_CSI_BYTES) {
          state.pendingCsi += ch;
        } else {
          // Overlong malformed CSI: discard prefix and drain remaining CSI bytes safely.
          state.pendingCsi = undefined;
          state.inC1Csi = true;
        }
        continue;
      }
      const prefix = state.pendingCsi;
      state.pendingCsi = undefined;
      if (code >= 0x40 && code <= 0x7e) {
        out += `${prefix}${ch}`;
        continue;
      }
      // Interrupted / malformed CSI: drop incomplete prefix and re-process this byte.
      i -= 1;
      continue;
    }

    if (state.pendingCharsetEsc !== undefined) {
      const designator = state.pendingCharsetEsc;
      state.pendingCharsetEsc = undefined;
      if (
        ch === '\x1b'
        || isDangerousC1Introducer(ch)
        || ch === '\x9b'
        || ch === '\x9c'
        || isUnsafeStreamingCtrlCode(code)
      ) {
        i -= 1;
        continue;
      }
      out += `\x1b${designator}${ch}`;
      continue;
    }

    if (state.inDangerousEscape) {
      if (state.dangerousEscapeSawEsc) {
        state.dangerousEscapeSawEsc = false;
        if (ch === '\\' || ch === '\x9c' || (ch === '\x07' && state.inDangerousEscapeIsOsc !== false)) {
          state.inDangerousEscape = false;
          state.inDangerousEscapeIsOsc = false;
        } else if (ch === '\x1b') {
          state.dangerousEscapeSawEsc = true;
        } else if (isDangerousC1Introducer(ch)) {
          state.inDangerousEscapeIsOsc = ch === '\x9d';
        }
        continue;
      }
      if (ch === '\x9c' || (ch === '\x07' && state.inDangerousEscapeIsOsc !== false)) {
        state.inDangerousEscape = false;
        state.inDangerousEscapeIsOsc = false;
      } else if (ch === '\x1b') {
        state.dangerousEscapeSawEsc = true;
      } else if (isDangerousC1Introducer(ch)) {
        state.inDangerousEscapeIsOsc = ch === '\x9d';
      }
      continue;
    }

    if (state.pendingEsc) {
      state.pendingEsc = false;
      if (ch === ']' || ch === 'P' || ch === 'X' || ch === '^' || ch === '_') {
        state.inDangerousEscape = true;
        state.inDangerousEscapeIsOsc = ch === ']';
        state.dangerousEscapeSawEsc = false;
        continue;
      }
      if (ch === '[') {
        // Buffer 7-bit CSI sequences until their final byte (0x40..0x7e) arrives so split
        // cursor-movement sequences across PTY read chunks never desync `vtScreen`.
        state.pendingCsi = '\x1b[';
        continue;
      }
      if (ch === '(' || ch === ')') {
        // Buffer 3-byte charset selection sequences (`\x1b(B`, `\x1b)0`) atomically across chunks.
        state.pendingCharsetEsc = ch;
        continue;
      }
      if (isDangerousC1Introducer(ch)) {
        // Under ECMA-48 / VT500, an 8-bit C1 introducer cancels ESC and starts DCS/SOS/OSC/PM/APC.
        state.inDangerousEscape = true;
        state.inDangerousEscapeIsOsc = ch === '\x9d';
        state.dangerousEscapeSawEsc = false;
        continue;
      }
      if (ch === '\x9b') {
        // 8-bit C1 CSI cancels pending ESC; strip the entire C1 CSI sequence.
        state.inC1Csi = true;
        continue;
      }
      if (ch === '\x9c' || isUnsafeStreamingCtrlCode(code)) {
        // Drop cancelled ESC and stray C0/DEL/C1 control byte (including ST `\x9c`).
        continue;
      }
      if (ch === '\x1b') {
        // Collapse consecutive ESC bytes so `\x1b\x1b]52;...` cannot smuggle a dangerous introducer
        state.pendingEsc = true;
        continue;
      }
      out += `\x1b${ch}`;
      continue;
    }

    if (ch === '\x1b') {
      state.pendingEsc = true;
      continue;
    }
    if (isDangerousC1Introducer(ch)) {
      state.inDangerousEscape = true;
      state.inDangerousEscapeIsOsc = ch === '\x9d';
      state.dangerousEscapeSawEsc = false;
      continue;
    }
    if (ch === '\x9b') {
      state.inC1Csi = true;
      continue;
    }
    if (ch === '\x9c' || isUnsafeStreamingCtrlCode(code)) {
      continue;
    }
    out += ch;
  }
  return out;
}

function createVtScreenState(): VtScreenState {
  return {
    rows: [[]],
    row: 0,
    col: 0,
    lastChar: '',
  };
}

function ensureVtScreenRow(screen: VtScreenState, targetRow: number, maxRows: number): void {
  if (targetRow < 0) {
    screen.row = 0;
    return;
  }
  while (screen.rows.length <= targetRow) {
    screen.rows.push([]);
    if (screen.rows.length > maxRows) {
      const overflow = screen.rows.length - maxRows;
      screen.rows.splice(0, overflow);
      targetRow = Math.max(0, targetRow - overflow);
      if (screen.savedRow !== undefined) {
        screen.savedRow = Math.max(0, screen.savedRow - overflow);
      }
      break;
    }
  }
  screen.row = Math.min(targetRow, screen.rows.length - 1);
}

function writeCharToVtScreen(screen: VtScreenState, ch: string): void {
  const rowArr = screen.rows[screen.row]!;
  if (screen.col >= MAX_VT_LINE_TRACK_CHARS) {
    return;
  }
  while (rowArr.length < screen.col) {
    rowArr.push(' ');
  }
  if (screen.col < rowArr.length) {
    rowArr[screen.col] = ch;
  } else {
    rowArr.push(ch);
  }
  screen.col += 1;
  screen.lastChar = ch;
}

function applyToVtScreen(
  screen: VtScreenState,
  raw: string,
  maxRows: number,
): { readonly touchedRows: ReadonlySet<number>; readonly movedVertically: boolean } {
  let clean = raw;
  for (let pass = 0; pass < 4; pass += 1) {
    const next = clean
      .replace(/\x1b+(?=\x1b)/g, '')
      .replace(DANGEROUS_ESCAPE_RE, '');
    if (next === clean) break;
    clean = next;
  }

  const touchedRows = new Set<number>();
  let movedVertically = false;
  ensureVtScreenRow(screen, screen.row, maxRows);

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i]!;
    const isC1Csi = ch === '\x9b';
    const is7BitCsi = ch === '\x1b' && clean[i + 1] === '[';
    if (isC1Csi || is7BitCsi) {
      let j = isC1Csi ? i + 1 : i + 2;
      let params = '';
      while (j < clean.length) {
        const code = clean.charCodeAt(j);
        if (code < 0x20 || code > 0x3f) break;
        params += clean[j]!;
        j += 1;
      }
      if (j < clean.length) {
        const finalCode = clean.charCodeAt(j);
        if (finalCode < 0x40 || finalCode > 0x7e) {
          // Malformed CSI interrupted by a non-final byte: drop CSI prefix and re-process byte at `j`.
          i = j - 1;
          continue;
        }
        const finalCh = clean[j]!;
        const paramParts = params.split(';');
        const firstParamRaw = paramParts[0] ?? '';
        const parsedParam = /^\d+$/.test(firstParamRaw) ? Number.parseInt(firstParamRaw, 10) : 0;
        const rowArr = screen.rows[screen.row]!;
        if (finalCh === 'A') {
          const steps = Math.max(1, parsedParam || 1);
          const nextRow = Math.max(0, screen.row - steps);
          if (nextRow !== screen.row) movedVertically = true;
          screen.row = nextRow;
          touchedRows.add(screen.row);
        } else if (finalCh === 'B') {
          const steps = Math.min(Math.max(1, parsedParam || 1), maxRows);
          const prevRow = screen.row;
          ensureVtScreenRow(screen, screen.row + steps, maxRows);
          if (screen.row !== prevRow) movedVertically = true;
          touchedRows.add(screen.row);
        } else if (finalCh === 'E') {
          const steps = Math.min(Math.max(1, parsedParam || 1), maxRows);
          const prevRow = screen.row;
          ensureVtScreenRow(screen, screen.row + steps, maxRows);
          screen.col = 0;
          if (screen.row !== prevRow) movedVertically = true;
          touchedRows.add(screen.row);
        } else if (finalCh === 'F') {
          const steps = Math.max(1, parsedParam || 1);
          const nextRow = Math.max(0, screen.row - steps);
          if (nextRow !== screen.row) movedVertically = true;
          screen.row = nextRow;
          screen.col = 0;
          touchedRows.add(screen.row);
        } else if (finalCh === 'C' || finalCh === 'a') {
          const steps = Math.min(Math.max(1, parsedParam || 1), MAX_VT_LINE_TRACK_CHARS);
          screen.col = Math.min(MAX_VT_LINE_TRACK_CHARS, screen.col + steps);
        } else if (finalCh === 'D') {
          const steps = Math.max(1, parsedParam || 1);
          screen.col = Math.max(0, screen.col - steps);
        } else if (finalCh === 'G' || finalCh === '`') {
          screen.col = Math.min(Math.max(0, (parsedParam || 1) - 1), MAX_VT_LINE_TRACK_CHARS);
        } else if (finalCh === 'd') {
          const targetRow = Math.min(Math.max(0, (parsedParam || 1) - 1), maxRows - 1);
          if (targetRow !== screen.row) movedVertically = true;
          ensureVtScreenRow(screen, targetRow, maxRows);
          touchedRows.add(screen.row);
        } else if (finalCh === 'H' || finalCh === 'f') {
          const rowRaw = paramParts[0] ?? '';
          const colRaw = paramParts[1] ?? '';
          const parsedRow = /^\d+$/.test(rowRaw) ? Number.parseInt(rowRaw, 10) : 1;
          const parsedCol = /^\d+$/.test(colRaw) ? Number.parseInt(colRaw, 10) : 1;
          const targetRow = Math.min(Math.max(0, (parsedRow || 1) - 1), maxRows - 1);
          if (targetRow !== screen.row) movedVertically = true;
          ensureVtScreenRow(screen, targetRow, maxRows);
          screen.col = Math.min(Math.max(0, (parsedCol || 1) - 1), MAX_VT_LINE_TRACK_CHARS);
          touchedRows.add(screen.row);
        } else if (finalCh === 's') {
          screen.savedRow = screen.row;
          screen.savedCol = screen.col;
        } else if (finalCh === 'u') {
          if (screen.savedRow !== undefined) {
            const targetRow = Math.min(Math.max(0, screen.savedRow), screen.rows.length - 1);
            if (targetRow !== screen.row) movedVertically = true;
            screen.row = targetRow;
            touchedRows.add(screen.row);
          }
          if (screen.savedCol !== undefined) {
            screen.col = Math.min(Math.max(0, screen.savedCol), MAX_VT_LINE_TRACK_CHARS);
          }
        } else if (finalCh === 'Z') {
          const steps = Math.min(Math.max(1, parsedParam || 1), Math.ceil(screen.col / 8) + 1);
          let targetCol = screen.col;
          for (let k = 0; k < steps && targetCol > 0; k += 1) {
            targetCol = Math.floor((targetCol - 1) / 8) * 8;
          }
          screen.col = targetCol;
        } else if (finalCh === 'I') {
          const steps = Math.min(Math.max(1, parsedParam || 1), Math.ceil(MAX_VT_LINE_TRACK_CHARS / 8));
          let targetCol = screen.col;
          for (let k = 0; k < steps && targetCol < MAX_VT_LINE_TRACK_CHARS; k += 1) {
            targetCol = Math.min((Math.floor(targetCol / 8) + 1) * 8, MAX_VT_LINE_TRACK_CHARS);
          }
          screen.col = targetCol;
        } else if (finalCh === 'K') {
          if (parsedParam === 0) {
            if (screen.col < rowArr.length) rowArr.length = screen.col;
          } else if (parsedParam === 1) {
            const end = Math.min(screen.col, rowArr.length);
            rowArr.splice(0, end);
            screen.col = 0;
          } else if (parsedParam === 2) {
            rowArr.length = 0;
          }
          touchedRows.add(screen.row);
        } else if (finalCh === 'J') {
          if (parsedParam === 0) {
            if (screen.col < rowArr.length) rowArr.length = screen.col;
            for (let r = screen.row + 1; r < screen.rows.length; r += 1) {
              screen.rows[r] = [];
              touchedRows.add(r);
            }
          } else if (parsedParam === 1) {
            for (let r = 0; r < screen.row; r += 1) {
              screen.rows[r] = [];
              touchedRows.add(r);
            }
            const end = Math.min(screen.col, rowArr.length);
            rowArr.splice(0, end);
            screen.col = 0;
          } else if (parsedParam === 2 || parsedParam === 3) {
            for (let r = 0; r < screen.rows.length; r += 1) {
              screen.rows[r] = [];
              touchedRows.add(r);
            }
          }
          touchedRows.add(screen.row);
        } else if (finalCh === 'P') {
          const delCount = Math.max(1, parsedParam || 1);
          if (screen.col < rowArr.length) {
            rowArr.splice(screen.col, delCount);
          }
          touchedRows.add(screen.row);
        } else if (finalCh === 'X') {
          const eraseCount = Math.min(Math.max(1, parsedParam || 1), Math.max(0, rowArr.length - screen.col));
          for (let k = 0; k < eraseCount; k += 1) {
            rowArr[screen.col + k] = ' ';
          }
          touchedRows.add(screen.row);
        } else if (finalCh === '@') {
          const insertCount = Math.min(
            Math.max(1, parsedParam || 1),
            Math.max(0, MAX_VT_LINE_TRACK_CHARS - rowArr.length),
          );
          while (rowArr.length < screen.col) rowArr.push(' ');
          if (insertCount > 0) {
            rowArr.splice(screen.col, 0, ...new Array<string>(insertCount).fill(' '));
          }
          touchedRows.add(screen.row);
        } else if (finalCh === 'b') {
          if (screen.lastChar) {
            const repCount = Math.min(
              Math.max(1, parsedParam || 1),
              Math.max(0, MAX_VT_LINE_TRACK_CHARS - screen.col),
            );
            for (let k = 0; k < repCount; k += 1) {
              writeCharToVtScreen(screen, screen.lastChar);
            }
            touchedRows.add(screen.row);
          }
        } else if (finalCh === 'L') {
          const count = Math.min(Math.max(1, parsedParam || 1), maxRows);
          for (let k = 0; k < count; k += 1) {
            screen.rows.splice(screen.row, 0, []);
          }
          if (screen.rows.length > maxRows) screen.rows.length = maxRows;
          movedVertically = true;
          touchedRows.add(screen.row);
        } else if (finalCh === 'M') {
          const count = Math.min(Math.max(1, parsedParam || 1), Math.max(1, screen.rows.length - screen.row));
          screen.rows.splice(screen.row, count);
          if (screen.rows.length === 0) screen.rows.push([]);
          if (screen.row >= screen.rows.length) screen.row = screen.rows.length - 1;
          movedVertically = true;
          touchedRows.add(screen.row);
        } else if (finalCh === 'S') {
          const count = Math.min(Math.max(1, parsedParam || 1), screen.rows.length);
          screen.rows.splice(0, count);
          if (screen.rows.length === 0) screen.rows.push([]);
          screen.row = Math.max(0, screen.row - count);
          movedVertically = true;
          touchedRows.add(screen.row);
        } else if (finalCh === 'T') {
          const count = Math.min(Math.max(1, parsedParam || 1), maxRows);
          for (let k = 0; k < count; k += 1) {
            screen.rows.unshift([]);
          }
          if (screen.rows.length > maxRows) screen.rows.length = maxRows;
          screen.row = Math.min(screen.rows.length - 1, screen.row + count);
          movedVertically = true;
          touchedRows.add(screen.row);
        }
        i = j;
        continue;
      }
      // Truncated CSI at EOF: drop all scanned parameter/intermediate bytes cleanly.
      i = j - 1;
      continue;
    }
    if (ch === '\x1b') {
      const next = clean[i + 1];
      if (next !== undefined) {
        if (next === '7') {
          screen.savedRow = screen.row;
          screen.savedCol = screen.col;
          i += 1;
          continue;
        }
        if (next === '8') {
          if (screen.savedRow !== undefined) {
            const targetRow = Math.min(Math.max(0, screen.savedRow), screen.rows.length - 1);
            if (targetRow !== screen.row) movedVertically = true;
            screen.row = targetRow;
            touchedRows.add(screen.row);
          }
          if (screen.savedCol !== undefined) {
            screen.col = Math.min(Math.max(0, screen.savedCol), MAX_VT_LINE_TRACK_CHARS);
          }
          i += 1;
          continue;
        }
        if (next === 'M') {
          const nextRow = Math.max(0, screen.row - 1);
          if (nextRow !== screen.row) movedVertically = true;
          screen.row = nextRow;
          touchedRows.add(screen.row);
          i += 1;
          continue;
        }
        if (next === 'D') {
          const prevRow = screen.row;
          ensureVtScreenRow(screen, screen.row + 1, maxRows);
          if (screen.row !== prevRow) movedVertically = true;
          touchedRows.add(screen.row);
          i += 1;
          continue;
        }
        if (next === 'E') {
          const prevRow = screen.row;
          ensureVtScreenRow(screen, screen.row + 1, maxRows);
          screen.col = 0;
          if (screen.row !== prevRow) movedVertically = true;
          touchedRows.add(screen.row);
          i += 1;
          continue;
        }
        if ((next === '(' || next === ')') && i + 2 < clean.length) {
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      continue;
    }

    if (ch === '\n') {
      ensureVtScreenRow(screen, screen.row + 1, maxRows);
      screen.col = 0;
      touchedRows.add(screen.row);
    } else if (ch === '\r') {
      screen.col = 0;
    } else if (ch === '\b') {
      if (screen.col > 0) {
        const rowArr = screen.rows[screen.row]!;
        if (screen.col <= rowArr.length) {
          rowArr.splice(screen.col - 1, 1);
        }
        screen.col -= 1;
        touchedRows.add(screen.row);
      }
    } else if (ch === '\t') {
      for (let k = 0; k < 4; k += 1) {
        writeCharToVtScreen(screen, ' ');
      }
      touchedRows.add(screen.row);
    } else {
      const code = ch.charCodeAt(0);
      if (
        code <= 0x07
        || code === 0x0b
        || code === 0x0c
        || (code >= 0x0e && code <= 0x1f)
        || (code >= 0x7f && code <= 0x9f)
      ) {
        continue;
      }
      writeCharToVtScreen(screen, ch);
      touchedRows.add(screen.row);
    }
  }

  return { touchedRows, movedVertically };
}

/**
 * Fixed-point VT/ANSI escape parser & sanitizer for buffered terminal output
 * (parity with `main`'s `gv-pty` `vte::Parser` + `sanitize_ansi_fixed_point`).
 * Simulates 2D VT cursor positioning, saved cursor (`\x1b[s`/`\x1b[u`, `\x1b7`/`\x1b8`),
 * line editing, and carriage-return/backspace semantics while eliminating all raw
 * escape injection (OSC, DCS, CSI, C0/C1 controls).
 */
export function sanitizeTerminalOutput(raw: string): string {
  const screen = createVtScreenState();
  applyToVtScreen(screen, raw, MAX_SANITIZE_VT_SCREEN_ROWS);
  let out = screen.rows.map((r) => r.join('')).join('\n');
  for (let i = 0; i < 4; i += 1) {
    const next = out
      .replace(/\x1b+(?=\x1b)/g, '')
      .replace(DANGEROUS_ESCAPE_RE, '')
      .replace(ANSI_CSI_RE, '')
      .replace(ANSI_TWO_BYTE_RE, '')
      .replace(UNSAFE_CTRL_RE, '');
    if (next === out) break;
    out = next;
  }
  return out;
}

function validatePtyCwd(rawCwd: string): string {
  const trimmed = rawCwd.trim();
  if (!trimmed) {
    throw new Error('PTY working directory cannot be empty.');
  }
  const resolved = resolve(trimmed);
  return assertSafeWorkspaceDir(resolved, 'PTY working directory');
}

function normalizeDimension(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
  label: string,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid PTY ${label}: expected a finite positive number, received ${String(value)}`);
  }
  return Math.max(min, Math.min(max, Math.floor(value)));
}

const TRUSTED_SHELL_PREFIXES = [
  '/bin/',
  '/usr/bin/',
  '/usr/local/bin/',
  '/opt/homebrew/bin/',
  '/run/current-system/sw/bin/',
  '/nix/store/',
];

function getEtcShells(): Set<string> {
  const out = new Set<string>();
  try {
    if (!existsSync('/etc/shells')) return out;
    for (const line of readFileSync('/etc/shells', 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      out.add(trimmed);
      try { out.add(realpathSync(trimmed)); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return out;
}

function validateShell(rawShell?: string): string {
  const explicit = Boolean(rawShell?.trim());
  const candidate = (rawShell?.trim() || process.env['SHELL'] || '/bin/sh').trim();
  const rejectOrFallback = (message: string): string => {
    if (explicit) {
      throw new Error(message);
    }
    return '/bin/sh';
  };
  if (!candidate) return '/bin/sh';
  if (candidate.includes('\0')) {
    return rejectOrFallback(`Invalid PTY shell path: "${candidate}"`);
  }
  // Reject relative paths containing directory separators (e.g. `./sh`, `../bash`)
  if (candidate.includes('/') && !candidate.startsWith('/')) {
    return rejectOrFallback(`Relative PTY shell path is not allowed: "${candidate}"`);
  }
  const base = basename(candidate);
  if (!ALLOWED_SHELL_BASENAMES.has(base)) {
    return rejectOrFallback(`Unsupported PTY shell "${base}"; allowed shells: ${[...ALLOWED_SHELL_BASENAMES].join(', ')}`);
  }
  const located = candidate.startsWith('/') ? candidate : Bun.which(candidate);
  if (!located || !existsSync(located)) {
    return rejectOrFallback(`PTY shell not found: "${candidate}"`);
  }
  const normalizedLocated = resolve(located);
  let canonicalLocated: string;
  let realShell: string;
  try {
    const realParent = realpathSync(dirname(normalizedLocated));
    canonicalLocated = join(realParent, basename(normalizedLocated));
    realShell = realpathSync(canonicalLocated);
  } catch {
    return rejectOrFallback(`PTY shell could not be resolved: "${candidate}"`);
  }
  const realBase = basename(realShell);
  const etcShells = getEtcShells();
  const inTrustedDir = TRUSTED_SHELL_PREFIXES.some((p) => realShell.startsWith(p));
  const locatedInTrustedDir = TRUSTED_SHELL_PREFIXES.some((p) => canonicalLocated.startsWith(p));
  if (!inTrustedDir && !etcShells.has(canonicalLocated) && !etcShells.has(realShell)) {
    return rejectOrFallback(`Refused untrusted PTY shell path: "${candidate}"`);
  }
  // Support BusyBox/Alpine where `/bin/sh` or `/bin/ash` is a symlink to `/bin/busybox`.
  // Preserve the canonicalized `canonicalLocated` (verified inside a trusted directory)
  // so BusyBox dispatches the `sh`/`ash` applet via argv[0] without traversal/TOCTOU risk.
  if (realBase === 'busybox' && BUSYBOX_SH_ALIASES.has(base) && (locatedInTrustedDir || etcShells.has(canonicalLocated))) {
    return canonicalLocated;
  }
  if (!ALLOWED_SHELL_BASENAMES.has(realBase) && !etcShells.has(realShell)) {
    return rejectOrFallback(`Unsupported resolved PTY shell "${realBase}"`);
  }
  return realShell;
}

function updatePemBlockState(initialInPem: boolean, text: string): boolean {
  let inPem = initialInPem;
  let pos = 0;
  while (pos < text.length) {
    const slice = text.slice(pos);
    const re = inPem ? PEM_END_LINE_RE : PEM_BEGIN_LINE_RE;
    const match = re.exec(slice);
    if (!match) break;
    inPem = !inPem;
    pos += match.index + match[0].length;
  }
  return inPem;
}

function hasOddTrailingBackslashes(text: string): boolean {
  let count = 0;
  for (let i = text.length - 1; i >= 0 && text.charCodeAt(i) === 92; i -= 1) {
    count += 1;
  }
  return (count & 1) === 1;
}

function detectOpenQuotedAssignment(text: string): { readonly quote: '"' | "'"; readonly escaped: boolean } | null {
  const dq = OPEN_ASSIGN_DQUOTE_RE.exec(text);
  const sq = OPEN_ASSIGN_SQUOTE_RE.exec(text);
  const hasDq = Boolean(dq && dq[1]);
  const hasSq = Boolean(sq && sq[1]);
  if (hasDq && hasSq) {
    // Earlier opener wins because an inner opposite quote is literal content inside the outer quote.
    if (dq!.index <= sq!.index) {
      return { quote: '"', escaped: hasOddTrailingBackslashes(dq![1]!) };
    }
    return { quote: "'", escaped: hasOddTrailingBackslashes(sq![1]!) };
  }
  if (hasDq) {
    return { quote: '"', escaped: hasOddTrailingBackslashes(dq![1]!) };
  }
  if (hasSq) {
    return { quote: "'", escaped: hasOddTrailingBackslashes(sq![1]!) };
  }
  return null;
}

function advanceOpenQuotedState(streamState: EscapeStripState, plainText: string): void {
  let remaining = plainText;
  if (streamState.vtOpenQuoteChar) {
    const quote = streamState.vtOpenQuoteChar;
    let escaped = streamState.vtOpenQuoteEscaped === true;
    let closedAt = -1;
    for (let i = 0; i < remaining.length; i += 1) {
      const ch = remaining[i]!;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === quote) {
        closedAt = i;
        break;
      }
    }
    if (closedAt === -1) {
      streamState.vtOpenQuoteEscaped = escaped;
      return;
    }
    streamState.vtOpenQuoteChar = undefined;
    streamState.vtOpenQuoteEscaped = false;
    remaining = remaining.slice(closedAt + 1);
  }
  const opened = detectOpenQuotedAssignment(remaining);
  if (opened) {
    streamState.vtOpenQuoteChar = opened.quote;
    streamState.vtOpenQuoteEscaped = opened.escaped;
  }
}

function createBoundScrubber(streamState: EscapeStripState): StreamingSecretScrubber {
  return new StreamingSecretScrubber({
    getSecretValues: () => streamState.latestSecrets ?? [],
  });
}

function ensureStreamScrubbers(
  streamState: EscapeStripState,
  extraSecrets?: readonly string[],
): { readonly scrubber: StreamingSecretScrubber; readonly lineStartScrubber: StreamingSecretScrubber } {
  streamState.latestSecrets = extraSecrets;
  if (!streamState.scrubber) {
    streamState.scrubber = createBoundScrubber(streamState);
  }
  if (!streamState.lineStartScrubber) {
    streamState.lineStartScrubber = createBoundScrubber(streamState);
  }
  return { scrubber: streamState.scrubber, lineStartScrubber: streamState.lineStartScrubber };
}

function compactVtLineRawIfNeeded(streamState: EscapeStripState): void {
  const raw = streamState.vtLineRaw ?? '';
  if (raw.length <= MAX_VT_LINE_TRACK_CHARS * 2) return;
  const simulated = simulateVtSingleLine(raw);
  if (simulated.length <= MAX_VT_LINE_TRACK_CHARS) {
    streamState.vtLineRaw = simulated;
    return;
  }
  let cut = simulated.length - MAX_VT_LINE_TRACK_CHARS;
  // Keep any PEM marker intact inside the retained suffix instead of splitting across `cut`.
  const pemWindowStart = Math.max(0, cut - 80);
  const pemWindowEnd = Math.min(simulated.length, cut + 80);
  const pemRel = simulated.slice(pemWindowStart, pemWindowEnd).indexOf('-----');
  if (pemRel !== -1) {
    const pemAbs = pemWindowStart + pemRel;
    if (pemAbs < cut) {
      cut = pemAbs;
    }
  }
  // Keep any `key = "` / `key = '` assignment opener intact inside the retained suffix.
  const assignWindowStart = Math.max(0, cut - 128);
  const assignWindow = simulated.slice(assignWindowStart, cut);
  const lastSep = Math.max(assignWindow.lastIndexOf('='), assignWindow.lastIndexOf(':'));
  if (lastSep !== -1) {
    cut = Math.max(0, assignWindowStart + lastSep - 64);
  }
  if (cut <= 0) {
    streamState.vtLineRaw = simulated;
    return;
  }
  const evicted = simulated.slice(0, cut);
  const kept = simulated.slice(cut);
  const baseInPem = streamState.vtLineTruncated
    ? (streamState.vtLineEvictedInPem ?? false)
    : (streamState.vtLineStartInPemBlock ?? false);
  const nextInPem = updatePemBlockState(baseInPem, evicted);
  streamState.vtLineEvictedInPem = nextInPem;
  if (!nextInPem) {
    const quoteTracker: EscapeStripState = {
      vtOpenQuoteChar: streamState.vtLineTruncated
        ? streamState.vtLineEvictedQuoteChar
        : streamState.vtOpenQuoteChar,
      vtOpenQuoteEscaped: streamState.vtLineTruncated
        ? streamState.vtLineEvictedQuoteEscaped
        : streamState.vtOpenQuoteEscaped,
    };
    advanceOpenQuotedState(quoteTracker, evicted);
    streamState.vtLineEvictedQuoteChar = quoteTracker.vtOpenQuoteChar;
    streamState.vtLineEvictedQuoteEscaped = quoteTracker.vtOpenQuoteEscaped;
  } else {
    streamState.vtLineEvictedQuoteChar = undefined;
    streamState.vtLineEvictedQuoteEscaped = false;
  }
  streamState.vtLineTruncated = true;
  streamState.vtLineRaw = kept;
}

function recordCommittedLine(
  streamState: EscapeStripState,
  committedLine: string,
  extraSecrets?: readonly string[],
): void {
  const hasLineTerminator = /\r?\n$/.test(committedLine);
  const lineBody = committedLine.replace(/\r?\n$/, '');
  const plain = simulateVtSingleLine(lineBody);
  const baseInPem = streamState.vtLineTruncated
    ? (streamState.vtLineEvictedInPem ?? false)
    : (streamState.vtLineStartInPemBlock ?? false);
  const nextInPem = updatePemBlockState(baseInPem, plain);
  streamState.vtLineStartInPemBlock = nextInPem;
  streamState.vtInPemBlock = nextInPem;
  if (!nextInPem) {
    if (streamState.vtLineTruncated) {
      streamState.vtOpenQuoteChar = streamState.vtLineEvictedQuoteChar;
      streamState.vtOpenQuoteEscaped = streamState.vtLineEvictedQuoteEscaped;
    }
    advanceOpenQuotedState(streamState, plain);
    // A trailing newline consumes any trailing backslash escape in StreamingSecretScrubber's
    // quoted-assignment swallow loop, so the next line never starts in escaped state.
    if (hasLineTerminator) {
      streamState.vtOpenQuoteEscaped = false;
    }
  } else {
    streamState.vtOpenQuoteChar = undefined;
    streamState.vtOpenQuoteEscaped = false;
  }
  let maxSecretLen = 0;
  if (extraSecrets) {
    for (const s of extraSecrets) {
      if (s.length > maxSecretLen) maxSecretLen = s.length;
    }
  }
  const tailCap = Math.max(MIN_VT_COMMITTED_TAIL_CHARS, maxSecretLen + 512);
  const nextTail = `${streamState.vtCommittedTail ?? ''}${committedLine}`;
  streamState.vtCommittedTail = sliceTailSafeUtf16(nextTail, tailCap);
}

function rebuildBackupLineStartScrubber(streamState: EscapeStripState): StreamingSecretScrubber {
  const backup = createBoundScrubber(streamState);
  const tail = streamState.vtCommittedTail ?? '';
  const tailPlain = tail.split(/\r?\n/).map((line) => simulateVtSingleLine(line)).join('\n');
  const tailOpenQuote = detectOpenQuotedAssignment(tailPlain);
  if (streamState.vtLineStartInPemBlock && !updatePemBlockState(false, tailPlain)) {
    backup.push('-----BEGIN PRIVATE KEY-----\n');
  } else if (streamState.vtOpenQuoteChar && tailOpenQuote?.quote !== streamState.vtOpenQuoteChar) {
    // Enter O(1)-memory multi-line quoted-assignment swallow mode for the true outer quote
    // before replaying the bounded tail (even when tail contains an inner opposite-quote assignment).
    backup.push(`secret=${streamState.vtOpenQuoteChar}${'x'.repeat(4200)}\n`);
  }
  if (tail.length > 0) {
    backup.push(tail);
  }
  return backup;
}

function appendRedactedToState(
  state: PtyStreamingRedactionState,
  emitted: string,
  maxBufferChars: number,
): string {
  if (!emitted) return '';
  state.buffer += emitted;
  state.totalChars += emitted.length;
  if (state.buffer.length > maxBufferChars) {
    state.buffer = sliceTailSafeUtf16(state.buffer, maxBufferChars);
  }
  return emitted;
}

/**
 * Simulate single-line VT line editing (`\b`, `\r`, `\t`, and CSI horizontal cursor/erase
 * sequences `C`/`D`/`G`/`K`/`P`) in O(N) time/memory to reconstruct the exact visible text
 * a terminal displays on the current line.
 */
function simulateVtSingleLine(raw: string): string {
  let clean = raw;
  for (let pass = 0; pass < 4; pass += 1) {
    const next = clean
      .replace(/\x1b+(?=\x1b)/g, '')
      .replace(DANGEROUS_ESCAPE_RE, '');
    if (next === clean) break;
    clean = next;
  }
  const left: string[] = [];
  const right: string[] = [];
  let savedCol: number | undefined;
  let lastPrintedChar = '';
  const moveCursorToCol = (targetCol: number): void => {
    const clamped = Math.min(Math.max(0, targetCol), MAX_VT_LINE_TRACK_CHARS);
    while (left.length > clamped) {
      right.push(left.pop()!);
    }
    while (left.length < clamped) {
      if (right.length > 0) left.push(right.pop()!);
      else left.push(' ');
    }
  };
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i]!;
    const isC1Csi = ch === '\x9b';
    const is7BitCsi = ch === '\x1b' && clean[i + 1] === '[';
    if (isC1Csi || is7BitCsi) {
      let j = isC1Csi ? i + 1 : i + 2;
      let params = '';
      while (j < clean.length) {
        const code = clean.charCodeAt(j);
        if (code < 0x20 || code > 0x3f) break;
        params += clean[j]!;
        j += 1;
      }
      if (j < clean.length) {
        const finalCode = clean.charCodeAt(j);
        if (finalCode < 0x40 || finalCode > 0x7e) {
          i = j - 1;
          continue;
        }
        const finalCh = clean[j]!;
        const firstParamRaw = params.split(';', 1)[0] ?? '';
        const parsedParam = /^\d+$/.test(firstParamRaw) ? Number.parseInt(firstParamRaw, 10) : 0;
        if (finalCh === 'D') {
          const steps = Math.min(Math.max(1, parsedParam || 1), left.length);
          for (let k = 0; k < steps; k += 1) {
            right.push(left.pop()!);
          }
        } else if (finalCh === 'C' || finalCh === 'a') {
          const steps = Math.min(Math.max(1, parsedParam || 1), MAX_VT_LINE_TRACK_CHARS);
          for (let k = 0; k < steps; k += 1) {
            if (right.length > 0) left.push(right.pop()!);
            else if (left.length < MAX_VT_LINE_TRACK_CHARS) left.push(' ');
          }
        } else if (finalCh === 'G' || finalCh === '`') {
          moveCursorToCol((parsedParam || 1) - 1);
        } else if (finalCh === 'H' || finalCh === 'f') {
          const paramParts = params.split(';');
          const colRaw = paramParts[1] ?? '';
          const parsedCol = /^\d+$/.test(colRaw) ? Number.parseInt(colRaw, 10) : 1;
          moveCursorToCol((parsedCol || 1) - 1);
        } else if (finalCh === 'E' || finalCh === 'F') {
          moveCursorToCol(0);
        } else if (finalCh === 's') {
          savedCol = left.length;
        } else if (finalCh === 'u') {
          if (savedCol !== undefined) {
            moveCursorToCol(savedCol);
          }
        } else if (finalCh === 'Z') {
          // CBT: Cursor Backward Tabulation to previous 8-column tab stops.
          const steps = Math.min(Math.max(1, parsedParam || 1), Math.ceil(left.length / 8) + 1);
          let targetCol = left.length;
          for (let k = 0; k < steps && targetCol > 0; k += 1) {
            targetCol = Math.floor((targetCol - 1) / 8) * 8;
          }
          while (left.length > targetCol) {
            right.push(left.pop()!);
          }
        } else if (finalCh === 'I') {
          // CHT: Cursor Horizontal Tabulation forward to next 8-column tab stops.
          const steps = Math.min(Math.max(1, parsedParam || 1), Math.ceil(MAX_VT_LINE_TRACK_CHARS / 8));
          let targetCol = left.length;
          for (let k = 0; k < steps && targetCol < MAX_VT_LINE_TRACK_CHARS; k += 1) {
            targetCol = Math.min((Math.floor(targetCol / 8) + 1) * 8, MAX_VT_LINE_TRACK_CHARS);
          }
          moveCursorToCol(targetCol);
        } else if (finalCh === 'K' || finalCh === 'J') {
          if (parsedParam === 0) {
            right.length = 0;
          } else if (parsedParam === 1) {
            left.length = 0;
          } else if (parsedParam === 2 || (finalCh === 'J' && parsedParam === 3)) {
            left.length = 0;
            right.length = 0;
          }
        } else if (finalCh === 'P') {
          const delCount = Math.min(Math.max(1, parsedParam || 1), right.length);
          for (let k = 0; k < delCount; k += 1) {
            right.pop();
          }
        } else if (finalCh === 'X') {
          const eraseCount = Math.min(Math.max(1, parsedParam || 1), right.length);
          for (let k = 0; k < eraseCount; k += 1) {
            right[right.length - 1 - k] = ' ';
          }
        } else if (finalCh === '@') {
          const insertCount = Math.min(
            Math.max(1, parsedParam || 1),
            Math.max(0, MAX_VT_LINE_TRACK_CHARS - (left.length + right.length)),
          );
          for (let k = 0; k < insertCount; k += 1) {
            right.push(' ');
          }
        } else if (finalCh === 'b') {
          if (lastPrintedChar) {
            const repCount = Math.min(
              Math.max(1, parsedParam || 1),
              Math.max(0, MAX_VT_LINE_TRACK_CHARS - left.length),
            );
            for (let k = 0; k < repCount; k += 1) {
              if (right.length > 0) right.pop();
              left.push(lastPrintedChar);
            }
          }
        }
        i = j;
        continue;
      }
      i = j - 1;
      continue;
    }
    if (ch === '\x1b') {
      const next = clean[i + 1];
      if (next !== undefined) {
        if (next === '7') {
          savedCol = left.length;
          i += 1;
          continue;
        }
        if (next === '8') {
          if (savedCol !== undefined) {
            moveCursorToCol(savedCol);
          }
          i += 1;
          continue;
        }
        if (next === 'E') {
          moveCursorToCol(0);
          i += 1;
          continue;
        }
        if ((next === '(' || next === ')') && i + 2 < clean.length) {
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      continue;
    }
    if (ch === '\r') {
      while (left.length > 0) {
        right.push(left.pop()!);
      }
    } else if (ch === '\b') {
      if (left.length > 0) {
        left.pop();
      }
    } else if (ch === '\t') {
      for (let k = 0; k < 4; k += 1) {
        if (right.length > 0) right.pop();
        if (left.length < MAX_VT_LINE_TRACK_CHARS) left.push(' ');
      }
      lastPrintedChar = ' ';
    } else {
      const code = ch.charCodeAt(0);
      if (
        (code <= 0x07)
        || code === 0x0b
        || code === 0x0c
        || (code >= 0x0e && code <= 0x1f)
        || (code >= 0x7f && code <= 0x9f)
      ) {
        continue;
      }
      if (right.length > 0) right.pop();
      left.push(ch);
      lastPrintedChar = ch;
    }
  }
  let out = left.join('');
  if (right.length > 0) {
    right.reverse();
    out += right.join('');
  }
  return out;
}

function resetVtLineState(streamState: EscapeStripState): void {
  streamState.vtLineRaw = '';
  streamState.vtLineEmitted = '';
  streamState.vtLineVisibleLen = 0;
  streamState.vtLineHasEdit = false;
  streamState.vtLinePushedToScrubber = false;
  streamState.vtLineTruncated = false;
  streamState.vtLineEvictedInPem = false;
  streamState.vtLineEvictedQuoteChar = undefined;
  streamState.vtLineEvictedQuoteEscaped = false;
  streamState.vtPartialPending = '';
}

const SHELL_PROMPT_PATH_AFTER_COLON_RE = /^\s*(?:~\/|\/)[^\r\n]*[$#%>]\s+$/;

/**
 * Find the earliest index in an unterminated line segment (`segBody`, no `\n` yet) where a
 * secret-like assignment value or obfuscated token begins so a subsequent chunk's `\b` /
 * `\x1b[D` / `\x1b[P` edit cannot retroactively turn an already-emitted decoy string
 * (e.g. `passXword=SuperSecretValue123456` or `ghXp_...`) into a leaked secret.
 * Preserves immediate emission of interactive prompts (`$ `, `prompt> `, `prefix:`) and short text.
 */
function findPartialLineHoldbackStart(segBody: string, priorLineRaw: string): number {
  const priorPlain = priorLineRaw.replace(ANSI_CSI_RE, '').replace(ANSI_TWO_BYTE_RE, '');
  const priorAssignIdx = Math.max(priorPlain.lastIndexOf('='), priorPlain.lastIndexOf(':'));
  if (priorAssignIdx !== -1) {
    const afterPrior = `${priorPlain.slice(priorAssignIdx + 1)}${segBody.replace(ANSI_CSI_RE, '').replace(ANSI_TWO_BYTE_RE, '')}`;
    if (afterPrior.trim().length > 0 && !SHELL_PROMPT_PATH_AFTER_COLON_RE.test(afterPrior)) {
      return 0;
    }
  }

  let earliestHold = segBody.length;
  let tokenStartRaw = -1;
  let tokenVisible = '';

  const flushToken = (): void => {
    if (tokenStartRaw !== -1 && tokenVisible.length >= 10) {
      const hasDigit = /\d/.test(tokenVisible);
      const hasPunct = /[_+/\-.]/.test(tokenVisible);
      const hasMixedCase = /[a-z]/.test(tokenVisible) && /[A-Z]/.test(tokenVisible);
      if (hasDigit || hasPunct || hasMixedCase) {
        if (tokenStartRaw < earliestHold) {
          earliestHold = tokenStartRaw;
        }
      }
    }
    tokenStartRaw = -1;
    tokenVisible = '';
  };

  for (let i = 0; i < segBody.length; i += 1) {
    const ch = segBody[i]!;
    if (ch === '\x1b') {
      const next = segBody[i + 1];
      if (next === '[') {
        let j = i + 2;
        while (j < segBody.length) {
          const code = segBody.charCodeAt(j);
          if (code >= 0x40 && code <= 0x7e) break;
          j += 1;
        }
        i = j < segBody.length ? j : segBody.length - 1;
        continue;
      }
      if (next !== undefined) {
        i += (next === '(' || next === ')') ? 2 : 1;
        continue;
      }
      continue;
    }

    if (ch === '=' || ch === ':') {
      // Hold back non-empty values right after `=` or `:` (preserving the `key=` / `prefix:` prefix),
      // while allowing classic shell prompts like `user@host:~/proj$ ` to emit immediately.
      let valStart = i + 1;
      while (valStart < segBody.length && (segBody[valStart] === ' ' || segBody[valStart] === '\t')) {
        valStart += 1;
      }
      if (valStart < segBody.length) {
        const restPlain = segBody.slice(i + 1).replace(ANSI_CSI_RE, '').replace(ANSI_TWO_BYTE_RE, '');
        if (!(ch === ':' && SHELL_PROMPT_PATH_AFTER_COLON_RE.test(restPlain))) {
          if (valStart < earliestHold) {
            earliestHold = valStart;
          }
        }
      }
      flushToken();
      continue;
    }

    if (ch === ' ' || ch === '\t') {
      flushToken();
      continue;
    }

    if (tokenStartRaw === -1) {
      tokenStartRaw = i;
    }
    tokenVisible += ch;
  }
  flushToken();

  return earliestHold;
}

function emitSingleLineOverwrite(prevVisibleLen: number, targetWithEnding: string): string {
  const endingMatch = /\r?\n$/.exec(targetWithEnding);
  const ending = endingMatch ? endingMatch[0] : '';
  const body = ending ? targetWithEnding.slice(0, -ending.length) : targetWithEnding;
  if (body.length === 0 && ending.length === 0) {
    return prevVisibleLen > 0 ? `\r${' '.repeat(prevVisibleLen)}\r` : '';
  }
  const padLen = Math.max(0, prevVisibleLen - simulateVtSingleLine(body).length);
  return `\r${body}${' '.repeat(padLen)}${ending}`;
}

function emitEditedScrubberOutput(
  streamState: EscapeStripState,
  redacted: string,
): string {
  const prevEmitted = streamState.vtLineEmitted ?? '';
  const prevVisibleLen = streamState.vtLineVisibleLen ?? 0;
  if (prevEmitted.length === 0) {
    return redacted;
  }
  if (redacted.startsWith(prevEmitted)) {
    return redacted.slice(prevEmitted.length);
  }
  const lastNl = prevEmitted.lastIndexOf('\n');
  if (lastNl !== -1) {
    const priorPrefix = prevEmitted.slice(0, lastNl + 1);
    const curPrev = prevEmitted.slice(lastNl + 1);
    if (redacted.startsWith(priorPrefix)) {
      const curRedacted = redacted.slice(priorPrefix.length);
      if (curPrev.length === 0) return curRedacted;
      if (curRedacted.startsWith(curPrev)) return curRedacted.slice(curPrev.length);
      return emitSingleLineOverwrite(simulateVtSingleLine(curPrev).length, curRedacted);
    }
  }
  return emitSingleLineOverwrite(prevVisibleLen, redacted);
}

function isVtScreenAtFreshBottomLine(screen: VtScreenState): boolean {
  const lastRowIdx = screen.rows.length - 1;
  return (
    lastRowIdx >= 0
    && screen.row === lastRowIdx
    && screen.col === 0
    && (screen.rows[lastRowIdx]?.length ?? 0) === 0
  );
}

/**
 * Pure incremental cross-chunk secret redactor for streaming PTY output.
 * Uses `StreamingSecretScrubber` holdback plus stateful cross-chunk VT line-editing
 * tracking (`\b`, standalone `\r`, and CSI cursor-edit sequences) with a line-start
 * checkpoint scrubber so cross-line secrets (multi-line assignments, multi-line exact
 * vault secrets, payment cards, and concatenated PEM private keys) NEVER leak across
 * VT line edits into live `pty.output` events or persisted SQLite `EventSink` rows,
 * while keeping `totalChars` strictly monotonic and aligned with `state.buffer`.
 */
export function applyStreamingChunkRedaction(
  state: PtyStreamingRedactionState,
  decoded: string,
  maxBufferChars: number,
  extraSecrets?: readonly string[],
  escapeState?: EscapeStripState,
  scrubberOverride?: StreamingSecretScrubber,
): string {
  const streamState: EscapeStripState = escapeState ?? state;
  state.latestSecrets = extraSecrets;
  streamState.latestSecrets = extraSecrets;

  let safeDecoded = stripDangerousTerminalEscapesStreaming(streamState, decoded);
  if (!safeDecoded) return '';

  if (streamState.vtPendingCr) {
    streamState.vtPendingCr = false;
    safeDecoded = `\r${safeDecoded}`;
  }
  if (safeDecoded.endsWith('\r')) {
    streamState.vtPendingCr = true;
    safeDecoded = safeDecoded.slice(0, -1);
  }
  if (!safeDecoded) return '';

  // Maintain a bounded 2D VT screen buffer so vertical cursor movements (`\x1b[1A`, `\x1b[1B`,
  // `\x1b[1E`, `\x1b[1F`, `\x1b[r;cH`, `\x1b[d`, `\x1b[L`/`M`/`S`/`T`, `\x1bM`, or cross-line
  // `\x1b[s`/`\x1b[u` and `\x1b7`/`\x1b8`) cannot assemble or reveal secrets across rows,
  // including when the vertical move and the secret completion arrive in separate chunks.
  if (!streamState.vtScreen) {
    streamState.vtScreen = createVtScreenState();
  }
  const screenUpdate = applyToVtScreen(streamState.vtScreen, safeDecoded, MAX_STREAM_VT_SCREEN_ROWS);
  if (screenUpdate.movedVertically || VT_VERTICAL_SCREEN_RE.test(safeDecoded)) {
    streamState.vtScreenUsedVerticalEdit = true;
  }
  const vtScreenNeedsCheck = screenUpdate.movedVertically || streamState.vtScreenUsedVerticalEdit === true;
  const returnedToFreshBottom =
    safeDecoded.endsWith('\n') && isVtScreenAtFreshBottomLine(streamState.vtScreen);
  if (vtScreenNeedsCheck) {
    const screenText = streamState.vtScreen.rows.map((r) => r.join('')).join('\n');
    const redactedScreenText = redactLocalText(screenText, extraSecrets);
    let anyTouchedRowRedacted = redactedScreenText !== screenText;
    const redactedRowsOut: string[] = [];
    const sortedTouched = [...screenUpdate.touchedRows].sort((a, b) => a - b);
    for (const rIdx of sortedTouched) {
      const rowText = (streamState.vtScreen.rows[rIdx] ?? []).join('');
      const redactedRow = redactLocalText(rowText, extraSecrets);
      if (redactedRow !== rowText) {
        anyTouchedRowRedacted = true;
      }
    }
    if (anyTouchedRowRedacted) {
      state.hasRedactedVtEdit = true;
      const redactedAllRows = redactedScreenText.split('\n');
      for (let r = 0; r < streamState.vtScreen.rows.length; r += 1) {
        const replacement = redactLocalText(redactedAllRows[r] ?? '', extraSecrets);
        streamState.vtScreen.rows[r] = [...replacement];
      }
      for (const rIdx of sortedTouched) {
        const redactedRow = (streamState.vtScreen.rows[rIdx] ?? []).join('');
        if (redactedRow.length > 0) {
          redactedRowsOut.push(redactedRow);
        }
      }
      const trailingNl = safeDecoded.endsWith('\n') ? '\n' : '';
      const replacementOut = redactedRowsOut.length > 0
        ? `\r${redactedRowsOut.join('\n')}${trailingNl}`
        : `\r[REDACTED]${trailingNl}`;
      recordCommittedLine(streamState, replacementOut, extraSecrets);
      resetVtLineState(streamState);
      if (returnedToFreshBottom) {
        streamState.vtScreenUsedVerticalEdit = false;
      }
      if (!scrubberOverride) {
        streamState.scrubber = rebuildBackupLineStartScrubber(streamState);
        streamState.lineStartScrubber = rebuildBackupLineStartScrubber(streamState);
      }
      state.rawTail = '';
      return appendRedactedToState(state, replacementOut, maxBufferChars);
    }
  }

  let totalEmitted = '';
  let segStart = 0;
  while (segStart <= safeDecoded.length) {
    const nlIdx = safeDecoded.indexOf('\n', segStart);
    const hasNewline = nlIdx !== -1;
    let segBody: string;
    let lineEnding: string;
    if (hasNewline) {
      if (nlIdx > segStart && safeDecoded[nlIdx - 1] === '\r') {
        segBody = safeDecoded.slice(segStart, nlIdx - 1);
        lineEnding = '\r\n';
      } else {
        segBody = safeDecoded.slice(segStart, nlIdx);
        lineEnding = '\n';
      }
      segStart = nlIdx + 1;
    } else {
      segBody = safeDecoded.slice(segStart);
      lineEnding = '';
      segStart = safeDecoded.length + 1;
    }

    if (!segBody && !lineEnding) {
      break;
    }

    const priorLineRaw = streamState.vtLineRaw ?? '';
    streamState.vtLineRaw = `${priorLineRaw}${segBody}`;
    const hasEditInSeg =
      segBody.includes('\b')
      || segBody.includes('\r')
      || streamState.vtScreenUsedVerticalEdit === true
      || VT_LINE_EDIT_CSI_RE.test(streamState.vtLineRaw)
      || VT_LINE_EDIT_TWO_BYTE_RE.test(streamState.vtLineRaw);
    if (!lineEnding && streamState.vtLineRaw.length > MAX_VT_LINE_TRACK_CHARS * 2) {
      compactVtLineRawIfNeeded(streamState);
    }

    if (!streamState.vtLineHasEdit && !hasEditInSeg) {
      const scrubbers = scrubberOverride ? null : ensureStreamScrubbers(streamState, extraSecrets);
      const activeScrubber = scrubberOverride ?? scrubbers!.scrubber;
      if (lineEnding) {
        const piece = `${streamState.vtPartialPending ?? ''}${segBody}${lineEnding}`;
        streamState.vtPartialPending = '';
        const emitted = activeScrubber.push(piece);
        const committedLine = `${streamState.vtLineRaw}${lineEnding}`;
        const wasTruncated = streamState.vtLineTruncated === true;
        recordCommittedLine(streamState, committedLine, extraSecrets);
        if (scrubbers) {
          if (wasTruncated) {
            streamState.lineStartScrubber = rebuildBackupLineStartScrubber(streamState);
          } else {
            scrubbers.lineStartScrubber.push(committedLine);
          }
        }
        resetVtLineState(streamState);
        totalEmitted += emitted;
      } else {
        let toPushNow = '';
        if (streamState.vtPartialPending && streamState.vtPartialPending.length > 0) {
          streamState.vtPartialPending += segBody;
          if (streamState.vtPartialPending.length > MAX_VT_LINE_TRACK_CHARS) {
            const rawOverflowLen = streamState.vtPartialPending.length - MAX_VT_LINE_TRACK_CHARS;
            const overflowLen = adjustSplitIndexSafeUtf16(streamState.vtPartialPending, rawOverflowLen, 1);
            toPushNow = streamState.vtPartialPending.slice(0, overflowLen);
            streamState.vtPartialPending = streamState.vtPartialPending.slice(overflowLen);
          }
        } else {
          const holdStart = findPartialLineHoldbackStart(segBody, priorLineRaw);
          if (holdStart < segBody.length) {
            toPushNow = segBody.slice(0, holdStart);
            streamState.vtPartialPending = segBody.slice(holdStart);
          } else {
            toPushNow = segBody;
          }
        }
        const emitted = toPushNow ? activeScrubber.push(toPushNow) : '';
        if (toPushNow) {
          streamState.vtLinePushedToScrubber = true;
        }
        if (streamState.vtLineRaw.includes('-----') || streamState.vtLineStartInPemBlock || streamState.vtLineEvictedInPem) {
          const baseInPem = streamState.vtLineTruncated
            ? (streamState.vtLineEvictedInPem ?? false)
            : (streamState.vtLineStartInPemBlock ?? false);
          streamState.vtInPemBlock = updatePemBlockState(
            baseInPem,
            simulateVtSingleLine(streamState.vtLineRaw),
          );
        }
        if (emitted) {
          const nextEmitted = sliceTailSafeUtf16(`${streamState.vtLineEmitted ?? ''}${emitted}`, MAX_VT_LINE_TRACK_CHARS);
          streamState.vtLineEmitted = nextEmitted;
          streamState.vtLineVisibleLen = Math.max(
            streamState.vtLineVisibleLen ?? 0,
            simulateVtSingleLine(nextEmitted).length,
          );
        }
        totalEmitted += emitted;
      }
    } else {
      streamState.vtLineHasEdit = true;
      streamState.vtPartialPending = '';
      const plainLine = simulateVtSingleLine(streamState.vtLineRaw);
      if (plainLine.includes('-----') || streamState.vtLineStartInPemBlock || streamState.vtLineEvictedInPem) {
        const baseInPem = streamState.vtLineTruncated
          ? (streamState.vtLineEvictedInPem ?? false)
          : (streamState.vtLineStartInPemBlock ?? false);
        streamState.vtInPemBlock = updatePemBlockState(baseInPem, plainLine);
      }
      if (lineEnding) {
        const finalInput = `${plainLine}${lineEnding}`;
        const wasTruncated = streamState.vtLineTruncated === true;
        const evictedInPem = streamState.vtLineEvictedInPem === true;
        const evictedQuote = streamState.vtLineEvictedQuoteChar;
        const startInPem = streamState.vtLineStartInPemBlock === true;
        const startQuote = streamState.vtOpenQuoteChar;
        let redacted: string;
        if (scrubberOverride) {
          redacted = scrubberOverride.push(finalInput);
          recordCommittedLine(streamState, finalInput, extraSecrets);
        } else {
          const { scrubber, lineStartScrubber } = ensureStreamScrubbers(streamState, extraSecrets);
          if (!streamState.vtLinePushedToScrubber) {
            // Zero bytes of this edited line were pushed to `scrubber` yet, so both live scrubbers
            // retain exact cross-line state from every preceding line without rebuilding.
            if (wasTruncated) {
              if (evictedInPem && !startInPem) {
                scrubber.push('-----BEGIN PRIVATE KEY-----\n');
              } else if (evictedQuote && evictedQuote !== startQuote) {
                scrubber.push(`secret=${evictedQuote}${'x'.repeat(4200)}\n`);
              }
            }
            redacted = scrubber.push(finalInput);
            recordCommittedLine(streamState, finalInput, extraSecrets);
            if (wasTruncated) {
              streamState.lineStartScrubber = rebuildBackupLineStartScrubber(streamState);
            } else {
              lineStartScrubber.push(finalInput);
            }
          } else {
            // Earlier partial bytes of this line were pushed to `scrubber` before the edit arrived.
            // Push the reconstructed visible line through the clean `lineStartScrubber` checkpoint,
            // promote it to `scrubber`, and re-hydrate a fresh backup checkpoint scrubber.
            if (wasTruncated) {
              if (evictedInPem && !startInPem) {
                lineStartScrubber.push('-----BEGIN PRIVATE KEY-----\n');
              } else if (evictedQuote && evictedQuote !== startQuote) {
                lineStartScrubber.push(`secret=${evictedQuote}${'x'.repeat(4200)}\n`);
              }
            }
            redacted = lineStartScrubber.push(finalInput);
            streamState.scrubber = lineStartScrubber;
            recordCommittedLine(streamState, finalInput, extraSecrets);
            streamState.lineStartScrubber = rebuildBackupLineStartScrubber(streamState);
          }
        }
        if (redacted !== finalInput) {
          state.hasRedactedVtEdit = true;
        }
        totalEmitted += emitEditedScrubberOutput(streamState, redacted);
        resetVtLineState(streamState);
      }
    }

    if (!hasNewline) break;
  }

  if (returnedToFreshBottom) {
    streamState.vtScreenUsedVerticalEdit = false;
  }
  state.rawTail = '';
  return appendRedactedToState(state, totalEmitted, maxBufferChars);
}

/**
 * Flush any held-back non-secret tail from the streaming scrubber when a stream
 * or PTY process reaches EOF.
 */
export function flushStreamingChunkRedaction(
  state: PtyStreamingRedactionState,
  maxBufferChars: number,
  extraSecrets?: readonly string[],
  scrubberOverride?: StreamingSecretScrubber,
  escapeState?: EscapeStripState,
): string {
  const streamState: EscapeStripState = escapeState ?? state;
  state.latestSecrets = extraSecrets;
  streamState.latestSecrets = extraSecrets;
  // Drop any truncated trailing escape/CSI/charset sequences at EOF so they never leak raw fragments.
  streamState.pendingEsc = false;
  streamState.pendingCsi = undefined;
  streamState.pendingCharsetEsc = undefined;
  streamState.inC1Csi = false;
  streamState.inDangerousEscape = false;
  streamState.inDangerousEscapeIsOsc = false;
  streamState.dangerousEscapeSawEsc = false;
  let totalFlushed = '';

  if (streamState.vtScreenUsedVerticalEdit && streamState.vtScreen) {
    const screenText = streamState.vtScreen.rows.map((r) => r.join('')).join('\n');
    const redactedScreenText = redactLocalText(screenText, extraSecrets);
    if (redactedScreenText !== screenText) {
      state.hasRedactedVtEdit = true;
      const activeRowText = (streamState.vtScreen.rows[streamState.vtScreen.row] ?? []).join('');
      const redactedActiveRow = redactLocalText(activeRowText, extraSecrets);
      const redactedAllRows = redactedScreenText.split('\n');
      const replacementRow = redactLocalText(redactedAllRows[streamState.vtScreen.row] ?? redactedActiveRow, extraSecrets);
      totalFlushed += replacementRow.length > 0 ? `\r${replacementRow}` : '\r[REDACTED]';
      resetVtLineState(streamState);
      streamState.vtPendingCr = false;
      streamState.vtCommittedTail = '';
      streamState.vtLineStartInPemBlock = false;
      streamState.vtInPemBlock = false;
      streamState.vtOpenQuoteChar = undefined;
      streamState.vtOpenQuoteEscaped = false;
      streamState.vtScreen = undefined;
      streamState.vtScreenUsedVerticalEdit = false;
      state.rawTail = '';
      return appendRedactedToState(state, totalFlushed, maxBufferChars);
    }
  }

  if (streamState.vtLineHasEdit) {
    const pendingCr = streamState.vtPendingCr ? '\r' : '';
    streamState.vtPendingCr = false;
    streamState.vtPartialPending = '';
    const plainLine = simulateVtSingleLine(`${streamState.vtLineRaw ?? ''}${pendingCr}`);
    if (scrubberOverride) {
      const redacted = scrubberOverride.push(plainLine) + scrubberOverride.flush();
      if (redacted !== plainLine) {
        state.hasRedactedVtEdit = true;
      }
      totalFlushed += emitEditedScrubberOutput(streamState, redacted);
    } else {
      const { scrubber, lineStartScrubber } = ensureStreamScrubbers(streamState, extraSecrets);
      const cleanScrubber = streamState.vtLinePushedToScrubber ? lineStartScrubber : scrubber;
      if (streamState.vtLineTruncated) {
        if (streamState.vtLineEvictedInPem && !streamState.vtLineStartInPemBlock) {
          cleanScrubber.push('-----BEGIN PRIVATE KEY-----\n');
        } else if (streamState.vtLineEvictedQuoteChar && streamState.vtLineEvictedQuoteChar !== streamState.vtOpenQuoteChar) {
          cleanScrubber.push(`secret=${streamState.vtLineEvictedQuoteChar}${'x'.repeat(4200)}\n`);
        }
      }
      const redacted = cleanScrubber.push(plainLine) + cleanScrubber.flush();
      if (redacted !== plainLine) {
        state.hasRedactedVtEdit = true;
      }
      totalFlushed += emitEditedScrubberOutput(streamState, redacted);
      streamState.scrubber = cleanScrubber;
      streamState.lineStartScrubber = undefined;
    }
    resetVtLineState(streamState);
  } else {
    const scrubber = scrubberOverride ?? streamState.scrubber;
    const partialPending = streamState.vtPartialPending ?? '';
    streamState.vtPartialPending = '';
    if (partialPending) {
      const activeScrubber = scrubber ?? ensureStreamScrubbers(streamState, extraSecrets).scrubber;
      totalFlushed += activeScrubber.push(partialPending);
    }
    const effectiveScrubber = scrubberOverride ?? streamState.scrubber;
    if (streamState.vtPendingCr) {
      streamState.vtPendingCr = false;
      if (effectiveScrubber) {
        totalFlushed += effectiveScrubber.push('\r');
      } else {
        totalFlushed += '\r';
      }
    }
    if (effectiveScrubber) {
      totalFlushed += effectiveScrubber.flush();
    }
    if (!scrubberOverride) {
      streamState.lineStartScrubber = undefined;
    }
    resetVtLineState(streamState);
  }

  streamState.vtCommittedTail = '';
  streamState.vtLineStartInPemBlock = false;
  streamState.vtInPemBlock = false;
  streamState.vtOpenQuoteChar = undefined;
  streamState.vtOpenQuoteEscaped = false;
  streamState.vtScreen = undefined;
  streamState.vtScreenUsedVerticalEdit = false;
  state.rawTail = '';
  return appendRedactedToState(state, totalFlushed, maxBufferChars);
}

/**
 * Collect descendant PIDs on Linux via `/proc/<pid>/task/*\/children` (bottom-up)
 * so child subtrees spawned inside pipe-fallback shells are terminated cleanly.
 */
function collectLinuxDescendantPids(rootPid: number): number[] {
  if (process.platform !== 'linux' || !Number.isInteger(rootPid) || rootPid <= 1) return [];
  const visited = new Set<number>([rootPid, process.pid]);
  const order: number[] = [];
  const walk = (pid: number): void => {
    let tids: string[];
    try {
      tids = readdirSync(`/proc/${pid}/task`);
    } catch {
      return;
    }
    for (const tid of tids) {
      let raw: string;
      try {
        raw = readFileSync(`/proc/${pid}/task/${tid}/children`, 'utf8');
      } catch {
        continue;
      }
      for (const token of raw.trim().split(/\s+/)) {
        if (!token) continue;
        const childPid = Number.parseInt(token, 10);
        if (!Number.isInteger(childPid) || childPid <= 1 || visited.has(childPid)) continue;
        visited.add(childPid);
        walk(childPid);
        order.push(childPid);
      }
    }
  };
  walk(rootPid);
  return order;
}

interface LinuxProcStatInfo {
  readonly pgrp?: number | undefined;
  readonly sid?: number | undefined;
  readonly startTime?: string | undefined;
}

function readLinuxProcStat(pid: number): LinuxProcStatInfo | undefined {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 1) return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeIdx = stat.lastIndexOf(')');
    if (closeIdx < 0) return undefined;
    const fields = stat.slice(closeIdx + 1).trim().split(/\s+/);
    // Field 3 (state) is fields[0]; field 5 (pgrp) is fields[2]; field 6 (session) is fields[3]; field 22 (starttime) is fields[19].
    const pgrp = Number.parseInt(fields[2] ?? '', 10);
    const sid = Number.parseInt(fields[3] ?? '', 10);
    const startTime = fields[19] || undefined;
    return {
      ...(Number.isInteger(pgrp) && pgrp > 0 ? { pgrp } : {}),
      ...(Number.isInteger(sid) && sid > 0 ? { sid } : {}),
      ...(startTime !== undefined ? { startTime } : {}),
    };
  } catch {
    return undefined;
  }
}

function readLinuxProcStartTime(pid: number): string | undefined {
  return readLinuxProcStat(pid)?.startTime;
}

export interface TrackedProcess {
  readonly pid: number;
  readonly startTime?: string | undefined;
}

export interface PosixPsRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly sess?: string | undefined;
}

function collectPosixPsRows(): PosixPsRow[] {
  if (process.platform === 'win32' || process.platform === 'linux') return [];
  try {
    const withSess = Bun.spawnSync(['ps', '-axo', 'pid=,ppid=,pgid=,sess='], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
    });
    if (withSess.exitCode === 0) {
      const text = new TextDecoder().decode(withSess.stdout);
      const rows: PosixPsRow[] = [];
      for (const rawLine of text.split(/\r?\n/)) {
        const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(rawLine);
        if (!m) continue;
        const pid = Number.parseInt(m[1]!, 10);
        const ppid = Number.parseInt(m[2]!, 10);
        const pgid = Number.parseInt(m[3]!, 10);
        const sess = m[4]!;
        if (Number.isInteger(pid) && pid > 1) {
          rows.push({ pid, ppid, pgid, ...(sess && sess !== '0' ? { sess } : {}) });
        }
      }
      if (rows.length > 0) return rows;
    }
    const res = Bun.spawnSync(['ps', '-axo', 'pid=,ppid=,pgid='], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
    });
    if (res.exitCode !== 0) return [];
    const text = new TextDecoder().decode(res.stdout);
    const rows: PosixPsRow[] = [];
    for (const rawLine of text.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(rawLine);
      if (!m) continue;
      const pid = Number.parseInt(m[1]!, 10);
      const ppid = Number.parseInt(m[2]!, 10);
      const pgid = Number.parseInt(m[3]!, 10);
      if (Number.isInteger(pid) && pid > 1) {
        rows.push({ pid, ppid, pgid });
      }
    }
    return rows;
  } catch {
    return [];
  }
}

function readPosixSessionIdForPid(pid: number): string | undefined {
  if (process.platform === 'win32' || process.platform === 'linux' || !Number.isInteger(pid) || pid <= 1) {
    return undefined;
  }
  try {
    const res = Bun.spawnSync(['ps', '-o', 'sess=', '-p', String(pid)], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
    });
    if (res.exitCode !== 0) return undefined;
    const token = new TextDecoder().decode(res.stdout).trim();
    return token && token !== '0' ? token : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Accept an initial POSIX session token captured at spawn ONLY when verified distinct from
 * GoodVibes's own session ID (`ownSess`). Immediately after `Bun.spawn`, a `setsid`/`perl`
 * wrapper may not have called `setsid()` yet and still reports `ownSess`; returning `undefined`
 * defers session lookup to live `ps` rows once `setsid()` has executed.
 */
export function resolveIsolatedPosixLeaderSessionId(
  candidateSess: string | undefined,
  ownSess: string | undefined,
): string | undefined {
  if (!candidateSess || candidateSess === '0') return undefined;
  if (!ownSess || ownSess === '0') return undefined;
  return candidateSess !== ownSess ? candidateSess : undefined;
}

function readIsolatedPosixSessionIdForPid(pid: number): string | undefined {
  if (process.platform === 'win32' || process.platform === 'linux' || !Number.isInteger(pid) || pid <= 1) {
    return undefined;
  }
  const ownSess = readPosixSessionIdForPid(process.pid);
  if (!ownSess) return undefined;
  const candidateSess = readPosixSessionIdForPid(pid);
  return resolveIsolatedPosixLeaderSessionId(candidateSess, ownSess);
}

function wrapPipeFallbackWithSetsid(
  spawnArgv: readonly string[],
  sandboxedWithBwrap: boolean,
): { readonly argv: readonly string[]; readonly isolatedSession: boolean } {
  if (sandboxedWithBwrap || process.platform === 'win32') {
    return { argv: spawnArgv, isolatedSession: false };
  }
  const setsidBin = Bun.which('setsid');
  if (setsidBin) {
    return {
      argv: process.platform === 'linux' ? [setsidBin, '--', ...spawnArgv] : [setsidBin, ...spawnArgv],
      isolatedSession: true,
    };
  }
  const perlBin = Bun.which('perl');
  if (perlBin) {
    return {
      argv: [perlBin, '-MPOSIX', '-e', 'POSIX::setsid(); exec { $ARGV[0] } @ARGV or exit 127', '--', ...spawnArgv],
      isolatedSession: true,
    };
  }
  if (process.platform === 'linux') {
    const python3Bin = Bun.which('python3');
    if (python3Bin) {
      return {
        argv: [python3Bin, '-c', 'import os,sys; os.setsid(); os.execvp(sys.argv[1], sys.argv[1:])', ...spawnArgv],
        isolatedSession: true,
      };
    }
  }
  return { argv: spawnArgv, isolatedSession: false };
}

function collectBsdDescendantPids(rootPid: number): number[] {
  if (process.platform === 'win32' || process.platform === 'linux' || !Number.isInteger(rootPid) || rootPid <= 1) {
    return [];
  }
  const rows = collectPosixPsRows();
  if (rows.length === 0) return [];
  const childrenByParent = new Map<number, number[]>();
  for (const row of rows) {
    let list = childrenByParent.get(row.ppid);
    if (!list) {
      list = [];
      childrenByParent.set(row.ppid, list);
    }
    list.push(row.pid);
  }
  const visited = new Set<number>([rootPid, process.pid]);
  const order: number[] = [];
  const walk = (pid: number): void => {
    const children = childrenByParent.get(pid);
    if (!children) return;
    for (const childPid of children) {
      if (!Number.isInteger(childPid) || childPid <= 1 || visited.has(childPid)) continue;
      visited.add(childPid);
      walk(childPid);
      order.push(childPid);
    }
  };
  walk(rootPid);
  return order;
}

export function selectBsdSessionOrphansFromRows(
  rows: readonly PosixPsRow[],
  sessionLeaderPid: number,
  ownPid: number,
  leaderSessionId?: string,
): TrackedProcess[] {
  if (rows.length === 0 || !Number.isInteger(sessionLeaderPid) || sessionLeaderPid <= 1) {
    return [];
  }
  const ownSess = rows.find((r) => r.pid === ownPid)?.sess;
  const validInitialLeaderSess =
    leaderSessionId && leaderSessionId !== '0' && leaderSessionId !== ownSess
      ? leaderSessionId
      : undefined;
  const resolvedLeaderSess =
    validInitialLeaderSess
    ?? rows.find((r) => r.pid === sessionLeaderPid)?.sess;
  const safeLeaderSess =
    resolvedLeaderSess && resolvedLeaderSess !== '0' && resolvedLeaderSess !== ownSess
      ? resolvedLeaderSess
      : undefined;
  const childrenByParent = new Map<number, number[]>();
  const seeds: number[] = [];
  for (const row of rows) {
    let list = childrenByParent.get(row.ppid);
    if (!list) {
      list = [];
      childrenByParent.set(row.ppid, list);
    }
    list.push(row.pid);
    const matchesPgid = row.pgid === sessionLeaderPid;
    const matchesSess = safeLeaderSess !== undefined && row.sess === safeLeaderSess;
    if ((matchesPgid || matchesSess) && row.pid !== ownPid && row.pid !== sessionLeaderPid) {
      seeds.push(row.pid);
    }
  }
  const visited = new Set<number>([sessionLeaderPid, ownPid]);
  const order: TrackedProcess[] = [];
  const walk = (pid: number): void => {
    const children = childrenByParent.get(pid);
    if (children) {
      for (const childPid of children) {
        if (!Number.isInteger(childPid) || childPid <= 1 || visited.has(childPid)) continue;
        visited.add(childPid);
        walk(childPid);
        order.push({ pid: childPid });
      }
    }
  };
  for (const seedPid of seeds) {
    if (visited.has(seedPid)) continue;
    visited.add(seedPid);
    walk(seedPid);
    order.push({ pid: seedPid });
  }
  return order;
}

function collectBsdSessionOrphans(sessionLeaderPid: number, leaderSessionId?: string): TrackedProcess[] {
  if (process.platform === 'win32' || process.platform === 'linux' || !Number.isInteger(sessionLeaderPid) || sessionLeaderPid <= 1) {
    return [];
  }
  const rows = collectPosixPsRows();
  return selectBsdSessionOrphansFromRows(rows, sessionLeaderPid, process.pid, leaderSessionId);
}

function snapshotProcessSubtree(rootPid: number, expectedRootStartTime?: string): TrackedProcess[] {
  if (process.platform === 'linux') {
    if (expectedRootStartTime !== undefined && readLinuxProcStartTime(rootPid) !== expectedRootStartTime) {
      return [];
    }
    const pids = collectLinuxDescendantPids(rootPid);
    return pids.map((pid) => {
      const startTime = readLinuxProcStartTime(pid);
      return startTime !== undefined ? { pid, startTime } : { pid };
    });
  }
  if (process.platform !== 'win32') {
    return collectBsdDescendantPids(rootPid).map((pid) => ({ pid }));
  }
  return [];
}

function collectSessionOrphans(
  sessionLeaderPid: number,
  leaderStartTime?: string,
  leaderSessionId?: string,
): TrackedProcess[] {
  if (process.platform === 'linux') {
    return collectLinuxSessionOrphans(sessionLeaderPid, leaderStartTime);
  }
  if (process.platform !== 'win32') {
    return collectBsdSessionOrphans(sessionLeaderPid, leaderSessionId);
  }
  return [];
}

function isLinuxRootPidRecycled(rootPid: number | undefined, rootStartTime: string | undefined): boolean {
  if (process.platform !== 'linux' || typeof rootPid !== 'number' || rootPid <= 1 || rootStartTime === undefined) {
    return false;
  }
  const currentStart = readLinuxProcStartTime(rootPid);
  return currentStart !== undefined && currentStart !== rootStartTime;
}

/**
 * Collect surviving processes on Linux belonging to a PTY session or process group
 * (`sid === sessionLeaderPid || pgrp === sessionLeaderPid`) whose starttime is >= `leaderStartTime`,
 * enabling safe orphan reaping on both native PTYs and `setsid`-wrapped pipe-fallback shells even
 * after the root shell exits.
 */
function collectLinuxSessionOrphans(sessionLeaderPid: number, leaderStartTime?: string): TrackedProcess[] {
  if (process.platform !== 'linux' || !Number.isInteger(sessionLeaderPid) || sessionLeaderPid <= 1) {
    return [];
  }
  let leaderStartBig: bigint | undefined;
  if (leaderStartTime && /^\d+$/.test(leaderStartTime)) {
    leaderStartBig = BigInt(leaderStartTime);
  }
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return [];
  }
  const out: TrackedProcess[] = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number.parseInt(name, 10);
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || pid === sessionLeaderPid) continue;
    const st = readLinuxProcStat(pid);
    if (!st || (st.sid !== sessionLeaderPid && st.pgrp !== sessionLeaderPid)) continue;
    if (leaderStartBig !== undefined && st.startTime && /^\d+$/.test(st.startTime)) {
      if (BigInt(st.startTime) < leaderStartBig) continue;
    }
    out.push(st.startTime !== undefined ? { pid, startTime: st.startTime } : { pid });
  }
  return out;
}

function isSameProcessAlive(procInfo: TrackedProcess): boolean {
  if (procInfo.pid <= 1 || procInfo.pid === process.pid) return false;
  if (process.platform === 'linux' && procInfo.startTime !== undefined) {
    const currentStart = readLinuxProcStartTime(procInfo.pid);
    if (currentStart !== procInfo.startTime) return false;
  }
  try {
    process.kill(procInfo.pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isRootProcessStillSame(
  proc: Bun.Subprocess,
  rootStartTime: string | undefined,
  exited: boolean,
): boolean {
  if (exited) return false;
  const pid = proc.pid;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
    return false;
  }
  if (process.platform === 'linux' && rootStartTime !== undefined) {
    return readLinuxProcStartTime(pid) === rootStartTime;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isProcessGroupAlive(pgid: number): boolean {
  if (process.platform === 'win32' || !Number.isInteger(pgid) || pgid <= 1 || pgid === process.pid) {
    return false;
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function signalTrackedProcesses(tracked: readonly TrackedProcess[], signal: NodeJS.Signals): void {
  for (const desc of tracked) {
    if (!isSameProcessAlive(desc)) continue;
    try { process.kill(desc.pid, signal); } catch { /* already exited */ }
  }
}

interface SignalSubtreeOptions {
  readonly extraTracked?: readonly TrackedProcess[] | undefined;
  readonly rootStartTime?: string | undefined;
  readonly rootAliveAndSame: boolean;
  readonly isProcessGroupLeader: boolean;
}

function signalProcessSubtree(
  proc: Bun.Subprocess,
  signal: NodeJS.Signals,
  opts: SignalSubtreeOptions,
): void {
  const pid = proc.pid;
  if (process.platform !== 'win32' && typeof pid === 'number' && pid > 1) {
    const merged = new Map<number, TrackedProcess>();
    if (opts.extraTracked) {
      for (const item of opts.extraTracked) {
        merged.set(item.pid, item);
      }
    }
    if (opts.rootAliveAndSame) {
      for (const item of snapshotProcessSubtree(pid, opts.rootStartTime)) {
        if (!merged.has(item.pid)) {
          merged.set(item.pid, item);
        }
      }
    }
    // Terminate verified descendants first (bottom-up) so pipe-mode grandchildren cannot hold pipes open
    signalTrackedProcesses([...merged.values()], signal);
    // Signal the entire process group ONLY when the root process is still the original live
    // process group leader (never after rootPid exited/reaped to eliminate PID-reuse hazard).
    if (opts.rootAliveAndSame && opts.isProcessGroupLeader && pid !== process.pid) {
      const liveStat = process.platform === 'linux' ? readLinuxProcStat(pid) : undefined;
      if (process.platform !== 'linux' || liveStat?.pgrp === pid) {
        try { process.kill(-pid, signal); } catch { /* ignore if not pgid leader */ }
      }
    }
  }
  if (opts.rootAliveAndSame) {
    try { proc.kill(signal); } catch { /* already exited */ }
  }
}

function findContainingWorkspaceRoot(targetPath: string, roots: readonly string[]): string | undefined {
  for (const root of roots) {
    const trimmed = root.trim();
    if (!trimmed) continue;
    try {
      const safeRoot = assertSafeWorkspaceDir(trimmed, 'allowed workspace root');
      assertWithinWorkspace(safeRoot, targetPath);
      return safeRoot;
    } catch {
      // Try next allowed root
    }
  }
  return undefined;
}

function waitWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<boolean>((resolveWait) => {
    let settled = false;
    const finish = (completed: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolveWait(completed);
    };
    timer = setTimeout(() => finish(false), timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    void promise.then(() => finish(true), () => finish(true));
  });
}

interface KillingPtyEntry {
  readonly promise: Promise<void>;
  readonly info: PtySessionInfo;
  readonly ownerPrincipalId?: string | undefined;
  readonly sessionId?: string | undefined;
}

export class PtyManager {
  private readonly sessions = new Map<string, ActivePty>();
  private readonly killing = new Map<string, KillingPtyEntry>();
  private readonly exitingCleanups = new Set<Promise<void>>();
  private readonly exitedSessions = new Map<string, ExitedPtySnapshot>();
  private readonly maxBufferChars = 128 * 1024;

  constructor(
    private readonly emitEvent?: (event: SessionEvent) => void,
    private readonly secretValuesProvider?: () => readonly string[],
    private readonly options?: PtyManagerOptions | undefined,
  ) {}

  private resolveCaller(accessContext?: PtyAccessContext): PtyAccessContext | undefined {
    return accessContext ?? this.options?.resolveCallerContext?.();
  }

  private canAccessPty(info: PtySessionInfo, caller: PtyAccessContext | undefined): boolean {
    if (!caller) return true;
    const callerSessionId = caller.sessionId?.trim() || undefined;
    const callerPrincipalId = caller.principalId?.trim() || undefined;
    if (callerSessionId !== undefined) {
      if (info.sessionId !== callerSessionId) return false;
      if (caller.isAdmin === true) return true;
    } else if (caller.isAdmin === true) {
      return true;
    }
    // Non-admin principals must strictly own the PTY (fail closed on unowned/admin PTYs).
    if (!callerPrincipalId || !info.ownerPrincipalId || info.ownerPrincipalId !== callerPrincipalId) {
      return false;
    }
    if (info.sessionId !== undefined && info.sessionId !== callerSessionId) {
      return false;
    }
    if (caller.allowedWorkspaceRoots !== undefined) {
      if (findContainingWorkspaceRoot(info.cwd, caller.allowedWorkspaceRoots) === undefined) {
        return false;
      }
      if (
        info.workspaceRoot !== undefined
        && findContainingWorkspaceRoot(info.workspaceRoot, caller.allowedWorkspaceRoots) === undefined
      ) {
        return false;
      }
    }
    return true;
  }

  private assertPtyAccess(info: PtySessionInfo, caller: PtyAccessContext | undefined, action: string): void {
    if (!this.canAccessPty(info, caller)) {
      throw new Error(`Forbidden: PTY session "${info.ptyId}" is not accessible for ${action}`);
    }
  }

  private archiveExitedSession(ptyId: string, entry: ActivePty): void {
    this.exitedSessions.delete(ptyId);
    this.exitedSessions.set(ptyId, {
      info: entry.info,
      buffer: entry.buffer,
      totalChars: entry.totalChars,
      ...(entry.hasRedactedVtEdit ? { hasRedactedVtEdit: true } : {}),
    });
    while (this.exitedSessions.size > MAX_EXITED_PTY_SNAPSHOTS) {
      const oldestKey = this.exitedSessions.keys().next().value;
      if (oldestKey === undefined) break;
      this.exitedSessions.delete(oldestKey);
    }
  }

  private safeEmitEvent(event: SessionEvent): void {
    if (!this.emitEvent) return;
    try {
      this.emitEvent(event);
    } catch {
      // Isolate event sink / listener errors so PTY FDs, slots, and orphan cleanup never leak.
    }
  }

  private emitBoundedChunks(ptyId: string, prevTotalChars: number, emittedChunk: string): void {
    if (!emittedChunk || !this.emitEvent) return;
    if (emittedChunk.length <= MAX_EMIT_CHUNK_CHARS) {
      this.safeEmitEvent({ type: 'pty.output', ptyId, chunk: emittedChunk, offset: prevTotalChars + emittedChunk.length });
      return;
    }
    let currentOffset = prevTotalChars;
    let pos = 0;
    while (pos < emittedChunk.length) {
      const rawEnd = Math.min(pos + MAX_EMIT_CHUNK_CHARS, emittedChunk.length);
      const end = adjustSplitIndexSafeUtf16(emittedChunk, rawEnd, pos + 1);
      const slice = emittedChunk.slice(pos, end);
      currentOffset += slice.length;
      this.safeEmitEvent({ type: 'pty.output', ptyId, chunk: slice, offset: currentOffset });
      pos = end;
    }
  }

  create(
    input: {
      readonly cwd: string;
      readonly shell?: string | undefined;
      readonly cols?: number | undefined;
      readonly rows?: number | undefined;
      readonly forcePipe?: boolean | undefined;
      readonly requireOsContainment?: boolean | undefined;
      readonly useBubblewrap?: boolean | undefined;
      readonly isolateNetwork?: boolean | undefined;
      readonly sessionId?: string | undefined;
      readonly workspaceRoot?: string | undefined;
    },
    accessContext?: PtyAccessContext,
  ): PtySessionInfo {
    const activeTotal = this.sessions.size + this.killing.size;
    if (activeTotal >= MAX_ACTIVE_PTY_SESSIONS) {
      throw new Error(`Maximum active PTY sessions (${MAX_ACTIVE_PTY_SESSIONS}) reached; close an existing terminal first.`);
    }
    const caller = this.resolveCaller(accessContext);
    const requestedSessionId = input.sessionId?.trim() || undefined;
    const callerSessionId = caller?.sessionId?.trim() || undefined;
    const ownerPrincipalId = caller?.principalId?.trim() || undefined;
    const isNonAdminCaller = caller !== undefined && caller.isAdmin !== true;

    if (isNonAdminCaller && !ownerPrincipalId) {
      throw new Error('Forbidden: non-admin PTY creation requires an authenticated principal identity');
    }
    if (callerSessionId !== undefined && requestedSessionId !== undefined && requestedSessionId !== callerSessionId) {
      throw new Error(`Forbidden: cannot create PTY bound to another session "${requestedSessionId}"`);
    }
    if (isNonAdminCaller && callerSessionId === undefined && requestedSessionId !== undefined) {
      throw new Error('Forbidden: non-admin callers without session binding cannot bind a PTY to an explicit sessionId');
    }
    const boundSessionId = callerSessionId ?? (isNonAdminCaller ? undefined : requestedSessionId);

    // Enforce per-principal and per-session active caps (counting in-flight kills) so a single
    // non-admin principal or session cannot exhaust global MAX_ACTIVE_PTY_SESSIONS.
    if (isNonAdminCaller && ownerPrincipalId !== undefined) {
      let principalCount = 0;
      for (const s of this.sessions.values()) {
        if (s.info.ownerPrincipalId === ownerPrincipalId) principalCount += 1;
      }
      for (const k of this.killing.values()) {
        if (k.ownerPrincipalId === ownerPrincipalId) principalCount += 1;
      }
      if (principalCount >= MAX_ACTIVE_PTY_PER_PRINCIPAL) {
        throw new Error(
          `Maximum active PTY sessions per principal (${MAX_ACTIVE_PTY_PER_PRINCIPAL}) reached; close an existing terminal first.`,
        );
      }
      if (boundSessionId !== undefined) {
        let sessionCount = 0;
        for (const s of this.sessions.values()) {
          if (s.info.sessionId === boundSessionId) sessionCount += 1;
        }
        for (const k of this.killing.values()) {
          if (k.sessionId === boundSessionId) sessionCount += 1;
        }
        if (sessionCount >= MAX_ACTIVE_PTY_PER_SESSION) {
          throw new Error(
            `Maximum active PTY sessions per session (${MAX_ACTIVE_PTY_PER_SESSION}) reached; close an existing terminal first.`,
          );
        }
      }
    }

    const ptyId = `pty_${randomUUID().slice(0, 10)}`;
    const cwd = validatePtyCwd(input.cwd);
    const shell = validateShell(input.shell);
    const cols = normalizeDimension(input.cols, 120, 20, 400, 'cols');
    const rows = normalizeDimension(input.rows, 32, 5, 200, 'rows');

    let boundWorkspaceRoot: string | undefined;
    if (input.workspaceRoot !== undefined && input.workspaceRoot.trim().length > 0) {
      const safeWsRoot = assertSafeWorkspaceDir(input.workspaceRoot, 'PTY workspaceRoot');
      assertWithinWorkspace(safeWsRoot, cwd);
      boundWorkspaceRoot = safeWsRoot;
    }
    if (caller && caller.isAdmin !== true && caller.allowedWorkspaceRoots !== undefined) {
      const matchedRoot = findContainingWorkspaceRoot(cwd, caller.allowedWorkspaceRoots);
      if (matchedRoot === undefined) {
        throw new Error(`Forbidden: PTY working directory "${cwd}" is outside allowed workspaces`);
      }
      if (
        boundWorkspaceRoot !== undefined
        && findContainingWorkspaceRoot(boundWorkspaceRoot, caller.allowedWorkspaceRoots) === undefined
      ) {
        throw new Error(`Forbidden: PTY workspaceRoot "${boundWorkspaceRoot}" is outside allowed workspaces`);
      }
      boundWorkspaceRoot ??= matchedRoot;
    }
    boundWorkspaceRoot ??= cwd;

    const managerRequiresContainment =
      typeof this.options?.requireOsContainment === 'function'
        ? Boolean(this.options.requireOsContainment())
        : Boolean(this.options?.requireOsContainment);
    // Monotonic containment: per-call options may tighten containment, never weaken policy/manager containment.
    const requireContainment = managerRequiresContainment || Boolean(input.requireOsContainment);
    const isolateNetwork = Boolean(this.options?.isolateNetwork) || Boolean(input.isolateNetwork);
    const useBubblewrap =
      requireContainment
      || isolateNetwork
      || Boolean(this.options?.useBubblewrap)
      || Boolean(input.useBubblewrap);

    // Always route through wrapContainedCommand; fails closed with ContainmentUnavailableError
    // whenever boundary === 'required' and no OS sandbox backend (bwrap/seatbelt/landlock) is available.
    const wrapped = wrapContainedCommand([shell], {
      cwd,
      useBubblewrap,
      boundary: requireContainment ? 'required' : 'host-allowed',
      isolateNetwork,
    });
    const spawnArgv = wrapped.cmd;

    const env = buildSafePtyEnv(
      process.env,
      { TERM: 'xterm-256color', COLUMNS: String(cols), LINES: String(rows) },
      this.secretValuesProvider?.(),
    );

    const emitDecoded = (
      entry: ActivePty,
      decoded: string,
      escapeState?: EscapeStripState,
      scrubberOverride?: StreamingSecretScrubber,
    ): void => {
      if (!decoded || entry.killed) return;
      const prevTotal = entry.totalChars;
      const emittedChunk = applyStreamingChunkRedaction(
        entry,
        decoded,
        this.maxBufferChars,
        this.secretValuesProvider?.(),
        escapeState,
        scrubberOverride,
      );
      if (emittedChunk && !entry.killed) {
        this.emitBoundedChunks(ptyId, prevTotal, emittedChunk);
      }
    };

    const emitFlush = (
      entry: ActivePty,
      escapeState?: EscapeStripState,
      scrubberOverride?: StreamingSecretScrubber,
    ): void => {
      if (entry.killed) return;
      const prevTotal = entry.totalChars;
      const flushed = flushStreamingChunkRedaction(
        entry,
        this.maxBufferChars,
        this.secretValuesProvider?.(),
        scrubberOverride,
        escapeState,
      );
      if (flushed && !entry.killed) {
        this.emitBoundedChunks(ptyId, prevTotal, flushed);
      }
    };

    let entry!: ActivePty;
    let isNativePty = false;
    let drainPromise: Promise<unknown> | undefined;
    let nativeDecoder: TextDecoder | undefined;

    const ownershipFields = {
      ...(ownerPrincipalId !== undefined ? { ownerPrincipalId } : {}),
      ...(boundSessionId !== undefined ? { sessionId: boundSessionId } : {}),
      ...(boundWorkspaceRoot !== undefined ? { workspaceRoot: boundWorkspaceRoot } : {}),
    };

    const spawnPipeFallback = (): void => {
      // Wrap non-bwrap POSIX pipe-fallback shells in a new session (`setsid`, or `perl`/`python3`
      // `POSIX::setsid()` / `os.setsid()` fallback on macOS/BSD and minimal Linux hosts) so they own
      // a dedicated session/process group and background children can be safely reaped on exit/kill.
      const wrappedPipe = wrapPipeFallbackWithSetsid(spawnArgv, wrapped.sandboxedWithBwrap);
      const proc = Bun.spawn([...wrappedPipe.argv], {
        cwd,
        env,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const rootStat = typeof proc.pid === 'number' && proc.pid > 1 ? readLinuxProcStat(proc.pid) : undefined;
      const leaderSessionId = typeof proc.pid === 'number' && proc.pid > 1 ? readIsolatedPosixSessionIdForPid(proc.pid) : undefined;
      const isProcessGroupLeader =
        typeof proc.pid === 'number'
        && proc.pid > 1
        && proc.pid !== process.pid
        && (wrappedPipe.isolatedSession || rootStat?.pgrp === proc.pid);
      const cancelReaders: Array<() => void> = [];
      entry = {
        info: {
          ptyId,
          cwd,
          shell,
          cols,
          rows,
          running: true,
          isNativePty: false,
          createdAt: Date.now(),
          sandboxBackend: wrapped.sandboxBackend,
          containmentStatus: wrapped.containmentStatus,
          ...ownershipFields,
        },
        proc,
        stdinPipe: proc.stdin,
        buffer: '',
        rawTail: '',
        totalChars: 0,
        cancelReaders,
        ...(rootStat?.startTime !== undefined ? { rootStartTime: rootStat.startTime } : {}),
        ...(leaderSessionId !== undefined ? { leaderSessionId } : {}),
        isProcessGroupLeader,
        exited: false,
        killed: false,
      };
      const pump = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
        const reader = stream.getReader();
        const streamDecoder = new TextDecoder();
        // Dedicated per-stream escape/VT state and scrubbers so stdout/stderr interleaving never corrupts either stream.
        const streamEscapeState: EscapeStripState = {};
        let cancelled = false;
        cancelReaders.push(() => {
          cancelled = true;
          try { void reader.cancel().catch(() => {}); } catch { /* ignore */ }
        });
        try {
          while (!cancelled && !entry.killed) {
            const { value, done } = await reader.read();
            if (done || cancelled || entry.killed) break;
            if (value) {
              const decoded = streamDecoder.decode(value, { stream: true });
              emitDecoded(entry, decoded, streamEscapeState);
            }
          }
          if (!cancelled && !entry.killed) {
            const tail = streamDecoder.decode();
            if (tail) {
              emitDecoded(entry, tail, streamEscapeState);
            }
            emitFlush(entry, streamEscapeState);
          }
        } catch {
          // Stream closed or cancelled during teardown; flush any safe tail only if not explicitly killed
          if (!cancelled && !entry.killed) {
            try { emitFlush(entry, streamEscapeState); } catch { /* ignore */ }
          }
        } finally {
          try { reader.releaseLock(); } catch { /* already released */ }
        }
      };
      drainPromise = Promise.allSettled([pump(proc.stdout), pump(proc.stderr)]);
      entry.drainPromise = drainPromise;
    };

    if (input.forcePipe) {
      spawnPipeFallback();
    } else {
      let nativeProc: Bun.Subprocess | undefined;
      try {
        // Use Bun 1.3+ real kernel PTY (`/dev/pts/N`) with live resize & interactive signals
        const ptyDecoder = new TextDecoder();
        nativeDecoder = ptyDecoder;
        const proc = Bun.spawn(spawnArgv, {
          cwd,
          env,
          terminal: {
            cols,
            rows,
            data(_term: unknown, chunk: Uint8Array) {
              if (!entry || entry.killed) return;
              try {
                const decoded = ptyDecoder.decode(chunk, { stream: true });
                emitDecoded(entry, decoded);
              } catch {
                // Isolate callback errors so native PTY stream never crashes the host process.
              }
            },
          },
        } as Parameters<typeof Bun.spawn>[1]);
        nativeProc = proc;
        const term = (proc as unknown as { terminal?: BunTerminalLike }).terminal;
        if (!term) {
          // Native PTY handle unavailable — terminate unusable process and fall back to contained pipe mode
          const failedStat = typeof proc.pid === 'number' && proc.pid > 1 ? readLinuxProcStat(proc.pid) : undefined;
          signalProcessSubtree(proc, 'SIGKILL', {
            rootStartTime: failedStat?.startTime,
            rootAliveAndSame: isRootProcessStillSame(proc, failedStat?.startTime, false),
            isProcessGroupLeader: typeof proc.pid === 'number' && proc.pid > 1 && proc.pid !== process.pid && failedStat?.pgrp === proc.pid,
          });
          nativeProc = undefined;
          nativeDecoder = undefined;
          spawnPipeFallback();
        } else {
          isNativePty = true;
          const rootStat = typeof proc.pid === 'number' && proc.pid > 1 ? readLinuxProcStat(proc.pid) : undefined;
          const leaderSessionId = typeof proc.pid === 'number' && proc.pid > 1 ? readIsolatedPosixSessionIdForPid(proc.pid) : undefined;
          entry = {
            info: {
              ptyId,
              cwd,
              shell,
              cols,
              rows,
              running: true,
              isNativePty,
              createdAt: Date.now(),
              sandboxBackend: wrapped.sandboxBackend,
              containmentStatus: wrapped.containmentStatus,
              ...ownershipFields,
            },
            proc,
            terminal: term,
            buffer: '',
            rawTail: '',
            totalChars: 0,
            ...(rootStat?.startTime !== undefined ? { rootStartTime: rootStat.startTime } : {}),
            ...(leaderSessionId !== undefined ? { leaderSessionId } : {}),
            isProcessGroupLeader: true,
            exited: false,
            killed: false,
          };
        }
      } catch {
        if (nativeProc) {
          const failedStat = typeof nativeProc.pid === 'number' && nativeProc.pid > 1 ? readLinuxProcStat(nativeProc.pid) : undefined;
          signalProcessSubtree(nativeProc, 'SIGKILL', {
            rootStartTime: failedStat?.startTime,
            rootAliveAndSame: isRootProcessStillSame(nativeProc, failedStat?.startTime, false),
            isProcessGroupLeader: typeof nativeProc.pid === 'number' && nativeProc.pid > 1 && nativeProc.pid !== process.pid && failedStat?.pgrp === nativeProc.pid,
          });
        }
        nativeDecoder = undefined;
        spawnPipeFallback();
      }
    }

    this.sessions.set(ptyId, entry);
    const onProcessExited = async (code: number): Promise<void> => {
      // Immediately mark exited and non-running before awaiting pipe drain so concurrent write()/resize()
      // cannot write to a dead pipe during the drain window.
      entry.exited = true;
      entry.info = { ...entry.info, running: false, exitCode: code };
      try {
        const endRes = entry.stdinPipe?.end?.();
        if (isPromiseLike(endRes)) {
          void Promise.resolve(endRes).catch(() => {});
        }
      } catch { /* ignore */ }
      const rootPid = entry.proc.pid;
      // Snapshot session/PGID orphans immediately upon exit (before pipe drain timeout) so
      // both normal-exit cleanup and a concurrent kill() see them with verified starttimes.
      if (
        !isLinuxRootPidRecycled(rootPid, entry.rootStartTime)
        && entry.isProcessGroupLeader
        && typeof rootPid === 'number'
        && rootPid > 1
      ) {
        const earlyOrphans = collectSessionOrphans(rootPid, entry.rootStartTime, entry.leaderSessionId);
        if (earlyOrphans.length > 0) {
          entry.exitOrphans = earlyOrphans;
        }
      }
      try {
        if (entry.killed) {
          return;
        }
        if (drainPromise) {
          const drained = await waitWithTimeout(drainPromise, DRAIN_AFTER_EXIT_TIMEOUT_MS);
          if (!drained && entry.cancelReaders) {
            for (const cancel of entry.cancelReaders) {
              cancel();
            }
            await waitWithTimeout(drainPromise, 250);
          }
        }
        if (entry.killed) {
          return;
        }
        if (nativeDecoder) {
          try {
            const tail = nativeDecoder.decode();
            if (tail) emitDecoded(entry, tail);
          } catch { /* ignore */ }
        }
        try {
          emitFlush(entry);
        } catch { /* ignore */ }
      } finally {
        entry.info = { ...entry.info, running: false, exitCode: code };
        entry.rawTail = '';
        entry.pendingEsc = false;
        entry.inDangerousEscape = false;
        entry.inDangerousEscapeIsOsc = false;
        entry.dangerousEscapeSawEsc = false;
        entry.inC1Csi = false;
        entry.vtPendingCr = false;
        entry.vtLineRaw = '';
        entry.vtLineEmitted = '';
        entry.vtLineVisibleLen = 0;
        entry.vtLineHasEdit = false;
        entry.vtInPemBlock = false;
        try { entry.terminal?.close(); } catch { /* already closed */ }
        if (!entry.killed) {
          // Reap any orphaned background descendants that outlived a normal shell exit — on both
          // native PTYs and setsid-wrapped pipe-fallback shells (Linux and macOS/BSD).
          const orphanMap = new Map<number, TrackedProcess>();
          if (entry.exitOrphans) {
            for (const item of entry.exitOrphans) {
              orphanMap.set(item.pid, item);
            }
          }
          if (
            !isLinuxRootPidRecycled(rootPid, entry.rootStartTime)
            && entry.isProcessGroupLeader
            && typeof rootPid === 'number'
            && rootPid > 1
          ) {
            for (const item of collectSessionOrphans(rootPid, entry.rootStartTime, entry.leaderSessionId)) {
              if (!orphanMap.has(item.pid)) orphanMap.set(item.pid, item);
            }
          }
          for (const existing of [...orphanMap.values()]) {
            if (isSameProcessAlive(existing)) {
              for (const desc of snapshotProcessSubtree(existing.pid, existing.startTime)) {
                if (!orphanMap.has(desc.pid)) orphanMap.set(desc.pid, desc);
              }
            }
          }
          const initialOrphans = [...orphanMap.values()];
          if (initialOrphans.length > 0) {
            const orphanCleanup = (async () => {
              signalTrackedProcesses(initialOrphans, 'SIGTERM');
              const deadline = Date.now() + 250;
              while (Date.now() < deadline && initialOrphans.some((o) => isSameProcessAlive(o))) {
                await new Promise<void>((r) => {
                  const t = setTimeout(r, 25);
                  (t as unknown as { unref?: () => void }).unref?.();
                });
              }
              // Re-scan after the SIGTERM grace window in case an orphan trapped SIGTERM and
              // spawned a new child before exiting.
              if (
                !isLinuxRootPidRecycled(rootPid, entry.rootStartTime)
                && entry.isProcessGroupLeader
                && typeof rootPid === 'number'
                && rootPid > 1
              ) {
                for (const item of collectSessionOrphans(rootPid, entry.rootStartTime, entry.leaderSessionId)) {
                  if (!orphanMap.has(item.pid)) orphanMap.set(item.pid, item);
                }
              }
              for (const existing of [...orphanMap.values()]) {
                if (isSameProcessAlive(existing)) {
                  for (const desc of snapshotProcessSubtree(existing.pid, existing.startTime)) {
                    if (!orphanMap.has(desc.pid)) orphanMap.set(desc.pid, desc);
                  }
                }
              }
              const finalOrphans = [...orphanMap.values()];
              if (finalOrphans.some((o) => isSameProcessAlive(o))) {
                signalTrackedProcesses(finalOrphans, 'SIGKILL');
              }
            })().catch(() => {});
            this.exitingCleanups.add(orphanCleanup);
            void orphanCleanup.finally(() => {
              this.exitingCleanups.delete(orphanCleanup);
            });
          }
          if (this.sessions.has(ptyId)) {
            this.archiveExitedSession(ptyId, entry);
            this.sessions.delete(ptyId);
          }
          this.safeEmitEvent({ type: 'pty.exited', ptyId, exitCode: code });
        }
      }
    };
    void entry.proc.exited.then(onProcessExited, () => onProcessExited(-1)).catch(() => {});
    return entry.info;
  }

  getSessionInfo(ptyId: string, accessContext?: PtyAccessContext): PtySessionInfo | undefined {
    const caller = this.resolveCaller(accessContext);
    const entry = this.sessions.get(ptyId)?.info ?? this.exitedSessions.get(ptyId)?.info;
    if (!entry) return undefined;
    this.assertPtyAccess(entry, caller, 'inspect');
    return entry;
  }

  write(ptyId: string, data: string, accessContext?: PtyAccessContext): void {
    const caller = this.resolveCaller(accessContext);
    const entry = this.sessions.get(ptyId);
    if (!entry) throw new Error(`PTY session not active: ${ptyId}`);
    this.assertPtyAccess(entry.info, caller, 'write');
    if (!entry.info.running || entry.exited || entry.killed) {
      throw new Error(`PTY session not active: ${ptyId}`);
    }
    const byteLen = Buffer.byteLength(data, 'utf8');
    if (byteLen > MAX_PTY_WRITE_BYTES) {
      throw new Error(`PTY write payload exceeds maximum size (${byteLen} > ${MAX_PTY_WRITE_BYTES} bytes)`);
    }
    if (entry.terminal) {
      try {
        entry.terminal.write(data);
      } catch (err) {
        throw new Error(`PTY session write failed (${ptyId}): ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (entry.stdinPipe) {
      try {
        const res = entry.stdinPipe.write(data);
        if (isPromiseLike(res)) {
          void Promise.resolve(res).catch(() => {});
        }
      } catch (err) {
        throw new Error(`PTY session write failed (${ptyId}): ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      throw new Error(`PTY session has no writable input stream: ${ptyId}`);
    }
  }

  resize(ptyId: string, cols: number, rows: number, accessContext?: PtyAccessContext): PtySessionInfo {
    const caller = this.resolveCaller(accessContext);
    const entry = this.sessions.get(ptyId);
    if (!entry) throw new Error(`Unknown PTY session: ${ptyId}`);
    this.assertPtyAccess(entry.info, caller, 'resize');
    const safeCols = normalizeDimension(cols, entry.info.cols, 20, 400, 'cols');
    const safeRows = normalizeDimension(rows, entry.info.rows, 5, 200, 'rows');
    if (entry.terminal && entry.info.running && !entry.exited && !entry.killed) {
      try { entry.terminal.resize(safeCols, safeRows); } catch { /* exited */ }
    }
    entry.info = { ...entry.info, cols: safeCols, rows: safeRows };
    return entry.info;
  }

  readBuffer(ptyId: string, accessContext?: PtyAccessContext): string {
    const caller = this.resolveCaller(accessContext);
    const entry = this.sessions.get(ptyId) ?? this.exitedSessions.get(ptyId);
    if (entry) {
      this.assertPtyAccess(entry.info, caller, 'readBuffer');
    }
    const secrets = this.secretValuesProvider?.();
    const raw = entry?.buffer ?? '';
    return redactLocalText(sanitizeTerminalOutput(redactLocalText(raw, secrets)), secrets);
  }

  readBufferSnapshot(
    ptyId: string,
    accessContext?: PtyAccessContext,
  ): { readonly buffer: string; readonly vtBuffer: string; readonly totalChars: number } {
    const caller = this.resolveCaller(accessContext);
    const entry = this.sessions.get(ptyId) ?? this.exitedSessions.get(ptyId);
    if (entry) {
      this.assertPtyAccess(entry.info, caller, 'readBuffer');
    }
    const secrets = this.secretValuesProvider?.();
    const redactedRaw = redactLocalText(entry?.buffer ?? '', secrets);
    const plainBefore = sanitizeTerminalOutput(redactedRaw);
    const plainBuffer = redactLocalText(plainBefore, secrets);
    const vtBuffer = entry?.hasRedactedVtEdit || plainBefore !== plainBuffer
      ? plainBuffer
      : redactLocalText(stripDangerousTerminalEscapesStreaming({}, redactedRaw), secrets);
    return {
      buffer: plainBuffer,
      vtBuffer,
      totalChars: entry?.totalChars ?? 0,
    };
  }

  list(accessContext?: PtyAccessContext): PtySessionInfo[] {
    const caller = this.resolveCaller(accessContext);
    return [...this.sessions.values()]
      .filter((s) => this.canAccessPty(s.info, caller))
      .map((s) => s.info);
  }

  async kill(ptyId: string, accessContext?: PtyAccessContext): Promise<void> {
    const caller = this.resolveCaller(accessContext);
    const activeEntry = this.sessions.get(ptyId);
    const inflightKill = this.killing.get(ptyId);
    const exitedEntry = this.exitedSessions.get(ptyId);
    if (activeEntry) {
      this.assertPtyAccess(activeEntry.info, caller, 'kill');
    } else if (inflightKill) {
      this.assertPtyAccess(inflightKill.info, caller, 'kill');
    } else if (exitedEntry) {
      this.assertPtyAccess(exitedEntry.info, caller, 'kill');
    }

    if (inflightKill) {
      await inflightKill.promise;
      return;
    }
    this.exitedSessions.delete(ptyId);
    const entry = this.sessions.get(ptyId);
    if (!entry) return;
    // Mark killed synchronously so concurrent write(), pump(), and proc.exited callbacks
    // immediately suppress all output, exit events, and archiving.
    entry.killed = true;
    entry.info = { ...entry.info, running: false };
    this.sessions.delete(ptyId);

    const killPromise = (async () => {
      try {
        const endRes = entry.stdinPipe?.end?.();
        if (isPromiseLike(endRes)) {
          void Promise.resolve(endRes).catch(() => {});
        }
      } catch { /* ignore */ }
      if (entry.cancelReaders) {
        for (const cancel of entry.cancelReaders) {
          cancel();
        }
      }
      const rootPid = entry.proc.pid;
      const rootAliveBefore = isRootProcessStillSame(entry.proc, entry.rootStartTime, entry.exited);
      const rootPidRecycledBefore = isLinuxRootPidRecycled(rootPid, entry.rootStartTime);
      // Snapshot descendant PIDs + Linux starttimes BEFORE SIGTERM while rootPid is still
      // verified to be the original process, plus any same-session/PGID processes.
      const trackedMap = new Map<number, TrackedProcess>();
      if (entry.exitOrphans) {
        for (const item of entry.exitOrphans) {
          trackedMap.set(item.pid, item);
        }
      }
      if (rootAliveBefore && typeof rootPid === 'number' && rootPid > 1) {
        if (entry.leaderSessionId === undefined) {
          const liveLeaderSess = readIsolatedPosixSessionIdForPid(rootPid);
          if (liveLeaderSess !== undefined) {
            entry.leaderSessionId = liveLeaderSess;
          }
        }
        for (const item of snapshotProcessSubtree(rootPid, entry.rootStartTime)) {
          trackedMap.set(item.pid, item);
        }
      }
      if (!rootPidRecycledBefore && entry.isProcessGroupLeader && typeof rootPid === 'number' && rootPid > 1) {
        for (const item of collectSessionOrphans(rootPid, entry.rootStartTime, entry.leaderSessionId)) {
          if (!trackedMap.has(item.pid)) trackedMap.set(item.pid, item);
        }
      }
      const trackedDescendants = [...trackedMap.values()];
      signalProcessSubtree(entry.proc, 'SIGTERM', {
        extraTracked: trackedDescendants,
        rootStartTime: entry.rootStartTime,
        rootAliveAndSame: rootAliveBefore,
        isProcessGroupLeader: entry.isProcessGroupLeader,
      });
      const exitedGracefully = rootAliveBefore
        ? await waitWithTimeout(entry.proc.exited.catch(() => 0), KILL_GRACE_MS)
        : true;

      // Only re-scan `/proc/<rootPid>` or signal `-rootPid` if rootPid has NOT exited and its
      // starttime still matches (eliminating PID-reuse kill hazards after reaping).
      // HOWEVER, always re-scan session/PGID orphans (with PID-reuse starttime checks) and
      // descendants of any still-live tracked children even when the root exited during the
      // SIGTERM grace period (e.g. a shell that traps SIGTERM, forks a background child, and exits).
      const rootAliveAfter = !exitedGracefully && isRootProcessStillSame(entry.proc, entry.rootStartTime, entry.exited);
      const rootPidRecycledAfter = isLinuxRootPidRecycled(rootPid, entry.rootStartTime);
      if (rootAliveAfter && typeof rootPid === 'number' && rootPid > 1) {
        for (const item of snapshotProcessSubtree(rootPid, entry.rootStartTime)) {
          if (!trackedMap.has(item.pid)) trackedMap.set(item.pid, item);
        }
      }
      if (!rootPidRecycledAfter && entry.isProcessGroupLeader && typeof rootPid === 'number' && rootPid > 1) {
        for (const item of collectSessionOrphans(rootPid, entry.rootStartTime, entry.leaderSessionId)) {
          if (!trackedMap.has(item.pid)) trackedMap.set(item.pid, item);
        }
      }
      for (const existing of [...trackedMap.values()]) {
        if (isSameProcessAlive(existing)) {
          for (const desc of snapshotProcessSubtree(existing.pid, existing.startTime)) {
            if (!trackedMap.has(desc.pid)) trackedMap.set(desc.pid, desc);
          }
        }
      }
      const allTracked = [...trackedMap.values()];
      const anyDescendantAlive = allTracked.some((desc) => isSameProcessAlive(desc));
      const pgidAlive = rootAliveAfter && entry.isProcessGroupLeader && typeof rootPid === 'number' && isProcessGroupAlive(rootPid);

      if (rootAliveAfter || anyDescendantAlive || pgidAlive) {
        signalProcessSubtree(entry.proc, 'SIGKILL', {
          extraTracked: allTracked,
          rootStartTime: entry.rootStartTime,
          rootAliveAndSame: rootAliveAfter,
          isProcessGroupLeader: entry.isProcessGroupLeader,
        });
        if (rootAliveAfter) {
          await waitWithTimeout(entry.proc.exited.catch(() => 0), KILL_HARD_WAIT_MS);
        }
        // Final straggler sweep in case a child forked during SIGKILL dispatch
        if (
          !isLinuxRootPidRecycled(rootPid, entry.rootStartTime)
          && entry.isProcessGroupLeader
          && typeof rootPid === 'number'
          && rootPid > 1
        ) {
          const stragglers = collectSessionOrphans(rootPid, entry.rootStartTime, entry.leaderSessionId).filter((p) => isSameProcessAlive(p));
          if (stragglers.length > 0) {
            signalTrackedProcesses(stragglers, 'SIGKILL');
          }
        }
      }
      if (entry.drainPromise) {
        await waitWithTimeout(entry.drainPromise, 250);
      }
      try { entry.terminal?.close(); } catch { /* already closed */ }
      entry.info = { ...entry.info, running: false };
      entry.rawTail = '';
      entry.scrubber = undefined;
      this.exitedSessions.delete(ptyId);
    })();

    this.killing.set(ptyId, {
      promise: killPromise,
      info: entry.info,
      ...(entry.info.ownerPrincipalId !== undefined ? { ownerPrincipalId: entry.info.ownerPrincipalId } : {}),
      ...(entry.info.sessionId !== undefined ? { sessionId: entry.info.sessionId } : {}),
    });
    try {
      await killPromise;
    } finally {
      this.killing.delete(ptyId);
    }
  }

  async killAll(): Promise<void> {
    const activeIds = [...this.sessions.keys()];
    const inflight = [...this.killing.values()].map((k) => k.promise);
    const exiting = [...this.exitingCleanups];
    await Promise.all([
      ...activeIds.map((id) => this.kill(id, { isAdmin: true })),
      ...inflight,
      ...exiting,
    ]);
    this.exitedSessions.clear();
  }
}

export interface CreatePtyModuleOptions {
  /** Optional caller principal/session/workspace resolver forwarded to `PtyManager` on every RPC call. */
  readonly resolveCallerContext?: (() => PtyAccessContext | undefined) | undefined;
}

export function createPtyModule(manager: PtyManager, options?: CreatePtyModuleOptions): GoodVibesModule {
  const caller = (): PtyAccessContext | undefined => options?.resolveCallerContext?.();
  return defineModule({
    manifest: {
      id: 'pty',
      name: 'Integrated Terminal (PTY)',
      version: '4.0.0',
      kind: 'core',
      description: 'Real kernel pseudo-terminal sessions with live SIGWINCH resize embedded in WebUI, Desktop, and CLI',
      capabilities: ['pty.create', 'pty.write', 'pty.resize', 'pty.buffer', 'pty.list', 'pty.kill'],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'pty.create',
        riskClass: 'exec',
        description: 'Start a new interactive terminal session',
        inputSchema: z.object({
          cwd: z.string().min(1),
          shell: z.string().optional(),
          cols: z.number().int().positive().optional(),
          rows: z.number().int().positive().optional(),
          sessionId: z.string().min(1).optional(),
        }),
        handler: async (p) => manager.create(p, caller()),
      });
      ctx.registerRpc({
        method: 'pty.write',
        riskClass: 'exec',
        description: 'Write input to an interactive terminal',
        inputSchema: z.object({ ptyId: z.string().min(1), data: z.string().max(MAX_PTY_WRITE_BYTES) }),
        handler: async (p) => {
          manager.write(p.ptyId, p.data, caller());
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'pty.resize',
        riskClass: 'write',
        description: 'Resize a terminal session (issues real PTY SIGWINCH)',
        inputSchema: z.object({ ptyId: z.string().min(1), cols: z.number().int().positive(), rows: z.number().int().positive() }),
        handler: async (p) => manager.resize(p.ptyId, p.cols, p.rows, caller()),
      });
      ctx.registerRpc({
        method: 'pty.buffer',
        riskClass: 'read',
        description: 'Read buffered terminal output',
        inputSchema: z.object({ ptyId: z.string().min(1) }),
        handler: async (p) => manager.readBufferSnapshot(p.ptyId, caller()),
      });
      ctx.registerRpc({
        method: 'pty.list',
        riskClass: 'read',
        description: 'List active terminal sessions',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ sessions: manager.list(caller()) }),
      });
      ctx.registerRpc({
        method: 'pty.kill',
        riskClass: 'exec',
        description: 'Terminate a terminal session',
        inputSchema: z.object({ ptyId: z.string().min(1) }),
        handler: async (p) => {
          await manager.kill(p.ptyId, caller());
          return { ok: true };
        },
      });
    },
    dispose: async () => {
      await manager.killAll();
    },
  });
}
