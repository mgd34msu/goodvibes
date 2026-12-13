import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { z } from 'zod';
import { defineModule, type GoodVibesModule, type SessionEvent } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafeWorkspaceDir, buildSanitizedEnv } from '@goodvibes/sandbox';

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
}

interface BunTerminalLike {
  write(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  close(): void;
}

interface ActivePty {
  info: PtySessionInfo;
  proc: Bun.Subprocess;
  terminal?: BunTerminalLike | undefined;
  stdinPipe?: { write(data: string | Uint8Array): unknown } | undefined;
  buffer: string;
  /** Bounded ephemeral overlap window (max 512 chars, cleared on exit/kill) for cross-chunk secret detection. */
  rawTail: string;
  totalChars: number;
  /** Cross-chunk escape state for stripping dangerous terminal control sequences (OSC/DCS/APC/PM/SOS). */
  pendingEsc?: boolean | undefined;
  inDangerousEscape?: boolean | undefined;
  dangerousEscapeSawEsc?: boolean | undefined;
}

export interface PtyStreamingRedactionState {
  buffer: string;
  rawTail: string;
  totalChars: number;
  pendingEsc?: boolean | undefined;
  inDangerousEscape?: boolean | undefined;
  dangerousEscapeSawEsc?: boolean | undefined;
}

interface ExitedPtySnapshot {
  readonly info: PtySessionInfo;
  readonly buffer: string;
  readonly totalChars: number;
}

const ALLOWED_SHELL_BASENAMES = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ash', 'ksh', 'nu', 'pwsh']);
const MAX_ACTIVE_PTY_SESSIONS = 16;
const MAX_EXITED_PTY_SNAPSHOTS = 32;

const DANGEROUS_ESCAPE_RE = /\x1b\][\s\S]*?(?:\x07|\x1b\\|\x9c|$)|\x1b[PX^_][\s\S]*?(?:\x1b\\|\x07|\x9c|$)|[\x90\x98\x9d\x9e\x9f][\s\S]*?(?:\x9c|\x07|\x1b\\|$)/g;
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_TWO_BYTE_RE = /\x1b(?:[()][A-Za-z0-9]|[@-Z\\-_])/g;
const UNSAFE_CTRL_RE = /[\x00-\x07\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

/**
 * Stateful streaming sanitizer that strips dangerous terminal control sequences
 * (OSC 52 clipboard/title injection, DCS/APC/PM/SOS payloads, and their 8-bit C1 forms)
 * even when split arbitrarily across chunk boundaries (e.g. `\x1b` at end of chunk 1 +
 * `]52;...` at start of chunk 2), while preserving printable text and benign SGR codes.
 */
function stripDangerousTerminalEscapesStreaming(
  state: Pick<PtyStreamingRedactionState, 'pendingEsc' | 'inDangerousEscape' | 'dangerousEscapeSawEsc'>,
  raw: string,
): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (state.inDangerousEscape) {
      if (state.dangerousEscapeSawEsc) {
        state.dangerousEscapeSawEsc = false;
        if (ch === '\\' || ch === '\x07' || ch === '\x9c') {
          state.inDangerousEscape = false;
        } else if (ch === '\x1b') {
          state.dangerousEscapeSawEsc = true;
        }
        continue;
      }
      if (ch === '\x07' || ch === '\x9c') {
        state.inDangerousEscape = false;
      } else if (ch === '\x1b') {
        state.dangerousEscapeSawEsc = true;
      }
      continue;
    }

    if (state.pendingEsc) {
      state.pendingEsc = false;
      if (ch === ']' || ch === 'P' || ch === 'X' || ch === '^' || ch === '_') {
        state.inDangerousEscape = true;
        state.dangerousEscapeSawEsc = false;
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
    if (ch === '\x9d' || ch === '\x90' || ch === '\x98' || ch === '\x9e' || ch === '\x9f') {
      state.inDangerousEscape = true;
      state.dangerousEscapeSawEsc = false;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Fixed-point VT/ANSI escape parser & sanitizer for buffered terminal output
 * (parity with `main`'s `gv-pty` `vte::Parser` + `sanitize_ansi_fixed_point`).
 * Eliminates raw escape injection (OSC, DCS, CSI, C0/C1 controls) and applies
 * carriage-return / backspace line editing cleanly.
 */
export function sanitizeTerminalOutput(raw: string): string {
  let clean = raw;
  for (let i = 0; i < 4; i += 1) {
    const next = clean
      .replace(/\x1b+(?=\x1b)/g, '')
      .replace(DANGEROUS_ESCAPE_RE, '')
      .replace(ANSI_CSI_RE, '')
      .replace(ANSI_TWO_BYTE_RE, '')
      .replace(UNSAFE_CTRL_RE, '');
    if (next === clean) break;
    clean = next;
  }
  // Apply basic VT line semantics (\r resets line column, \b deletes previous char on line)
  const lines: string[] = [];
  let current = '';
  let col = 0;
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i]!;
    if (ch === '\n') {
      lines.push(current);
      current = '';
      col = 0;
    } else if (ch === '\r') {
      col = 0;
    } else if (ch === '\b') {
      if (col > 0) {
        col -= 1;
        current = current.slice(0, col) + current.slice(col + 1);
      }
    } else if (ch === '\t') {
      const spaces = '    ';
      current = current.slice(0, col) + spaces + current.slice(col + spaces.length);
      col += spaces.length;
    } else {
      if (col >= current.length) {
        current += ch;
      } else {
        current = current.slice(0, col) + ch + current.slice(col + 1);
      }
      col += 1;
    }
  }
  if (current.length > 0 || lines.length === 0) {
    lines.push(current);
  }
  return lines.join('\n');
}

function validatePtyCwd(rawCwd: string): string {
  const resolved = resolve(rawCwd.trim());
  assertSafeWorkspaceDir(resolved, 'PTY working directory');
  return resolved;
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
  if (!candidate) return '/bin/sh';
  // Reject relative paths containing directory separators (e.g. `./sh`, `../bash`)
  if (candidate.includes('/') && !candidate.startsWith('/')) {
    throw new Error(`Relative PTY shell path is not allowed: "${candidate}"`);
  }
  const base = basename(candidate);
  if (!ALLOWED_SHELL_BASENAMES.has(base)) {
    throw new Error(`Unsupported PTY shell "${base}"; allowed shells: ${[...ALLOWED_SHELL_BASENAMES].join(', ')}`);
  }
  const located = candidate.startsWith('/') ? candidate : Bun.which(candidate);
  if (!located || !existsSync(located)) {
    if (explicit) {
      throw new Error(`PTY shell not found: "${candidate}"`);
    }
    return '/bin/sh';
  }
  let realShell: string;
  try {
    realShell = realpathSync(located);
  } catch {
    if (explicit) {
      throw new Error(`PTY shell could not be resolved: "${candidate}"`);
    }
    return '/bin/sh';
  }
  const realBase = basename(realShell);
  const etcShells = getEtcShells();
  const inTrustedDir = TRUSTED_SHELL_PREFIXES.some((p) => realShell.startsWith(p));
  if (!inTrustedDir && !etcShells.has(located) && !etcShells.has(realShell)) {
    throw new Error(`Refused untrusted PTY shell path: "${candidate}"`);
  }
  if (!ALLOWED_SHELL_BASENAMES.has(realBase) && !etcShells.has(realShell)) {
    throw new Error(`Unsupported resolved PTY shell "${realBase}"`);
  }
  return realShell;
}

/**
 * Pure incremental cross-chunk secret redactor for streaming PTY output.
 * Preserves trailing non-secret text when a secret spans chunk boundaries and
 * keeps `totalChars` strictly monotonic with emitted chunk lengths so live
 * `pty.output` offsets match `PtyStreamWriter`.
 */
export function applyStreamingChunkRedaction(
  state: PtyStreamingRedactionState,
  decoded: string,
  maxBufferChars: number,
  extraSecrets?: readonly string[],
): string {
  const safeDecoded = stripDangerousTerminalEscapesStreaming(state, decoded);
  if (!safeDecoded) return '';
  const rawBefore = state.rawTail;
  const redactedBefore = redactLocalText(rawBefore, extraSecrets);
  const combinedRaw = rawBefore + safeDecoded;
  const redactedCombined = redactLocalText(combinedRaw, extraSecrets);
  const singleChunk = redactLocalText(safeDecoded, extraSecrets);
  state.rawTail = combinedRaw.slice(-512);

  let emittedChunk: string;
  if (redactedCombined === redactedBefore + singleChunk) {
    state.buffer += singleChunk;
    state.totalChars += singleChunk.length;
    emittedChunk = singleChunk;
  } else {
    let p = 0;
    const maxP = Math.min(redactedBefore.length, redactedCombined.length);
    while (p < maxP && redactedBefore.charCodeAt(p) === redactedCombined.charCodeAt(p)) {
      p += 1;
    }
    const staleSuffix = redactedBefore.slice(p);
    const newSuffix = redactedCombined.slice(p);
    if (staleSuffix.length === 0) {
      state.buffer += newSuffix;
      state.totalChars += newSuffix.length;
      emittedChunk = newSuffix;
    } else if (state.buffer.endsWith(staleSuffix)) {
      state.buffer = state.buffer.slice(0, state.buffer.length - staleSuffix.length) + newSuffix;
      state.totalChars += newSuffix.length;
      emittedChunk = newSuffix;
    } else {
      state.buffer += newSuffix;
      state.totalChars += newSuffix.length;
      emittedChunk = newSuffix;
    }
  }
  if (state.buffer.length > maxBufferChars) {
    state.buffer = state.buffer.slice(-maxBufferChars);
  }
  return emittedChunk;
}

export class PtyManager {
  private readonly sessions = new Map<string, ActivePty>();
  private readonly exitedSessions = new Map<string, ExitedPtySnapshot>();
  private readonly maxBufferChars = 128 * 1024;

  constructor(
    private readonly emitEvent?: (event: SessionEvent) => void,
    private readonly secretValuesProvider?: () => readonly string[],
  ) {}

  private archiveExitedSession(ptyId: string, entry: ActivePty): void {
    this.exitedSessions.delete(ptyId);
    this.exitedSessions.set(ptyId, {
      info: entry.info,
      buffer: entry.buffer,
      totalChars: entry.totalChars,
    });
    while (this.exitedSessions.size > MAX_EXITED_PTY_SNAPSHOTS) {
      const oldestKey = this.exitedSessions.keys().next().value;
      if (oldestKey === undefined) break;
      this.exitedSessions.delete(oldestKey);
    }
  }

  create(input: {
    readonly cwd: string;
    readonly shell?: string | undefined;
    readonly cols?: number | undefined;
    readonly rows?: number | undefined;
    readonly forcePipe?: boolean | undefined;
  }): PtySessionInfo {
    if (this.sessions.size >= MAX_ACTIVE_PTY_SESSIONS) {
      throw new Error(`Maximum active PTY sessions (${MAX_ACTIVE_PTY_SESSIONS}) reached; close an existing terminal first.`);
    }
    const ptyId = `pty_${randomUUID().slice(0, 10)}`;
    const cwd = validatePtyCwd(input.cwd);
    const shell = validateShell(input.shell);
    const cols = Math.max(20, Math.min(400, Math.floor(input.cols ?? 120)));
    const rows = Math.max(5, Math.min(200, Math.floor(input.rows ?? 32)));
    const env = buildSanitizedEnv(process.env, { TERM: 'xterm-256color', COLUMNS: String(cols), LINES: String(rows) });
    const appendChunk = (entry: ActivePty, rawBytes: Uint8Array, decoder: TextDecoder): void => {
      const decoded = decoder.decode(rawBytes, { stream: true });
      if (!decoded) return;
      const emittedChunk = applyStreamingChunkRedaction(
        entry,
        decoded,
        this.maxBufferChars,
        this.secretValuesProvider?.(),
      );
      if (emittedChunk) {
        this.emitEvent?.({ type: 'pty.output', ptyId, chunk: emittedChunk, offset: entry.totalChars });
      }
    };

    let entry!: ActivePty;
    let isNativePty = false;
    let drainPromise: Promise<unknown> | undefined;

    const spawnPipeFallback = (): void => {
      const proc = Bun.spawn([shell], {
        cwd,
        env,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      entry = {
        info: { ptyId, cwd, shell, cols, rows, running: true, isNativePty: false, createdAt: Date.now() },
        proc,
        stdinPipe: proc.stdin,
        buffer: '',
        rawTail: '',
        totalChars: 0,
      };
      const pump = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
        const reader = stream.getReader();
        const streamDecoder = new TextDecoder();
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value) appendChunk(entry, value, streamDecoder);
          }
          const tail = streamDecoder.decode();
          if (tail) {
            const emittedChunk = applyStreamingChunkRedaction(
              entry,
              tail,
              this.maxBufferChars,
              this.secretValuesProvider?.(),
            );
            if (emittedChunk) {
              this.emitEvent?.({ type: 'pty.output', ptyId, chunk: emittedChunk, offset: entry.totalChars });
            }
          }
        } catch { /* stream closed */ } finally {
          reader.releaseLock();
        }
      };
      drainPromise = Promise.allSettled([pump(proc.stdout), pump(proc.stderr)]);
    };

    if (input.forcePipe) {
      spawnPipeFallback();
    } else {
      try {
        // Use Bun 1.3+ real kernel PTY (`/dev/pts/N`) with live resize & interactive signals
        const ptyDecoder = new TextDecoder();
        const proc = Bun.spawn([shell], {
          cwd,
          env,
          terminal: {
            cols,
            rows,
            data(_term: unknown, chunk: Uint8Array) {
              if (entry) appendChunk(entry, chunk, ptyDecoder);
            },
          },
        } as Parameters<typeof Bun.spawn>[1]);
        const term = (proc as unknown as { terminal?: BunTerminalLike }).terminal;
        isNativePty = Boolean(term);
        entry = {
          info: { ptyId, cwd, shell, cols, rows, running: true, isNativePty, createdAt: Date.now() },
          proc,
          terminal: term,
          buffer: '',
          rawTail: '',
          totalChars: 0,
        };
      } catch {
        spawnPipeFallback();
      }
    }

    this.sessions.set(ptyId, entry);
    void entry.proc.exited.then(async (code) => {
      if (drainPromise) {
        await drainPromise;
      }
      entry.info = { ...entry.info, running: false, exitCode: code };
      entry.rawTail = '';
      entry.pendingEsc = false;
      entry.inDangerousEscape = false;
      entry.dangerousEscapeSawEsc = false;
      try { entry.terminal?.close(); } catch { /* already closed */ }
      if (this.sessions.has(ptyId)) {
        this.archiveExitedSession(ptyId, entry);
        this.sessions.delete(ptyId);
      }
      this.emitEvent?.({ type: 'pty.exited', ptyId, exitCode: code });
    });
    return entry.info;
  }

  write(ptyId: string, data: string): void {
    const entry = this.sessions.get(ptyId);
    if (!entry || !entry.info.running) throw new Error(`PTY session not active: ${ptyId}`);
    if (entry.terminal) {
      entry.terminal.write(data);
    } else if (entry.stdinPipe) {
      entry.stdinPipe.write(data);
    }
  }

  resize(ptyId: string, cols: number, rows: number): PtySessionInfo {
    const entry = this.sessions.get(ptyId);
    if (!entry) throw new Error(`Unknown PTY session: ${ptyId}`);
    const safeCols = Math.max(20, Math.min(400, Math.floor(cols)));
    const safeRows = Math.max(5, Math.min(200, Math.floor(rows)));
    if (entry.terminal && entry.info.running) {
      try { entry.terminal.resize(safeCols, safeRows); } catch { /* exited */ }
    }
    entry.info = { ...entry.info, cols: safeCols, rows: safeRows };
    return entry.info;
  }

  readBuffer(ptyId: string): string {
    const raw = this.sessions.get(ptyId)?.buffer ?? this.exitedSessions.get(ptyId)?.buffer ?? '';
    return sanitizeTerminalOutput(redactLocalText(raw, this.secretValuesProvider?.()));
  }

  readBufferSnapshot(ptyId: string): { readonly buffer: string; readonly vtBuffer: string; readonly totalChars: number } {
    const entry = this.sessions.get(ptyId) ?? this.exitedSessions.get(ptyId);
    const redactedRaw = redactLocalText(entry?.buffer ?? '', this.secretValuesProvider?.());
    return {
      buffer: sanitizeTerminalOutput(redactedRaw),
      vtBuffer: stripDangerousTerminalEscapesStreaming({}, redactedRaw),
      totalChars: entry?.totalChars ?? 0,
    };
  }

  list(): PtySessionInfo[] {
    return [...this.sessions.values()].map((s) => s.info);
  }

  async kill(ptyId: string): Promise<void> {
    this.exitedSessions.delete(ptyId);
    const entry = this.sessions.get(ptyId);
    if (!entry) return;
    this.sessions.delete(ptyId);
    try { entry.proc.kill('SIGTERM'); } catch { /* already exited */ }
    const killTimer = setTimeout(() => {
      try { entry.proc.kill('SIGKILL'); } catch { /* already exited */ }
    }, 1_500);
    (killTimer as unknown as { unref?: () => void }).unref?.();
    try {
      await entry.proc.exited.catch(() => 0);
    } finally {
      clearTimeout(killTimer);
      try { entry.terminal?.close(); } catch { /* already closed */ }
    }
    entry.info = { ...entry.info, running: false };
    entry.rawTail = '';
    this.exitedSessions.delete(ptyId);
  }

  async killAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((id) => this.kill(id)));
    this.exitedSessions.clear();
  }
}

export function createPtyModule(manager: PtyManager): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'pty',
      name: 'Integrated Terminal (PTY)',
      version: '4.0.0-alpha.1',
      kind: 'core',
      description: 'Real kernel pseudo-terminal sessions with live SIGWINCH resize embedded in WebUI, Desktop, and CLI',
      capabilities: ['pty.create', 'pty.write', 'pty.resize', 'pty.buffer', 'pty.list', 'pty.kill'],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'pty.create',
        riskClass: 'exec',
        description: 'Start a new interactive terminal session',
        inputSchema: z.object({ cwd: z.string().min(1), shell: z.string().optional(), cols: z.number().int().positive().optional(), rows: z.number().int().positive().optional() }),
        handler: async (p) => manager.create(p),
      });
      ctx.registerRpc({
        method: 'pty.write',
        riskClass: 'exec',
        description: 'Write input to an interactive terminal',
        inputSchema: z.object({ ptyId: z.string().min(1), data: z.string() }),
        handler: async (p) => {
          manager.write(p.ptyId, p.data);
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'pty.resize',
        riskClass: 'read',
        description: 'Resize a terminal session (issues real PTY SIGWINCH)',
        inputSchema: z.object({ ptyId: z.string().min(1), cols: z.number().int().positive(), rows: z.number().int().positive() }),
        handler: async (p) => manager.resize(p.ptyId, p.cols, p.rows),
      });
      ctx.registerRpc({
        method: 'pty.buffer',
        riskClass: 'read',
        description: 'Read buffered terminal output',
        inputSchema: z.object({ ptyId: z.string().min(1) }),
        handler: async (p) => manager.readBufferSnapshot(p.ptyId),
      });
      ctx.registerRpc({
        method: 'pty.list',
        riskClass: 'read',
        description: 'List active terminal sessions',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ sessions: manager.list() }),
      });
      ctx.registerRpc({
        method: 'pty.kill',
        riskClass: 'exec',
        description: 'Terminate a terminal session',
        inputSchema: z.object({ ptyId: z.string().min(1) }),
        handler: async (p) => {
          await manager.kill(p.ptyId);
          return { ok: true };
        },
      });
    },
    dispose: async () => {
      await manager.killAll();
    },
  });
}
