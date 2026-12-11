import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { defineModule, type GoodVibesModule, type SessionEvent } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { buildSanitizedEnv } from '@goodvibes/sandbox';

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
}

const ALLOWED_SHELL_BASENAMES = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ash', 'ksh', 'nu', 'pwsh']);
const FORBIDDEN_PTY_ROOTS = new Set(['/', '/etc', '/usr', '/bin', '/sbin', '/proc', '/sys', '/dev', '/boot', '/root']);
const FORBIDDEN_PTY_PREFIXES = ['/etc/', '/usr/', '/bin/', '/sbin/', '/proc/', '/sys/', '/dev/', '/boot/', '/root/'];

function resolveSymlinks(target: string, hops = 0): string {
  if (hops > 32) return target;
  const abs = resolve(target);
  try {
    return realpathSync(abs);
  } catch {
    try {
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        const linkTarget = readlinkSync(abs);
        return resolveSymlinks(resolve(resolveSymlinks(dirname(abs), hops), linkTarget), hops + 1);
      }
    } catch { /* non-existent */ }
    const parent = dirname(abs);
    if (parent === abs) return abs;
    const leaf = abs.slice(parent.length).replace(/^\/+/, '');
    const rp = resolveSymlinks(parent, hops);
    return leaf ? join(rp, leaf) : rp;
  }
}

function validatePtyCwd(rawCwd: string): string {
  const resolved = resolve(rawCwd.trim());
  const real = resolveSymlinks(resolved);
  for (const c of [resolved, real]) {
    if (!c || FORBIDDEN_PTY_ROOTS.has(c) || FORBIDDEN_PTY_PREFIXES.some((p) => c.startsWith(p))) {
      throw new Error(`Refused restricted PTY working directory: "${resolved}"`);
    }
  }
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
  const resolvedCandidate = candidate.startsWith('/') ? candidate : (Bun.which(candidate) ?? '/bin/sh');
  if (!existsSync(resolvedCandidate)) {
    return '/bin/sh';
  }
  let realShell: string;
  try {
    realShell = realpathSync(resolvedCandidate);
  } catch {
    return '/bin/sh';
  }
  const realBase = basename(realShell);
  const etcShells = getEtcShells();
  const inTrustedDir = TRUSTED_SHELL_PREFIXES.some((p) => realShell.startsWith(p));
  if (!inTrustedDir && !etcShells.has(resolvedCandidate) && !etcShells.has(realShell)) {
    throw new Error(`Refused untrusted PTY shell path: "${candidate}"`);
  }
  if (!ALLOWED_SHELL_BASENAMES.has(realBase) && !etcShells.has(realShell)) {
    throw new Error(`Unsupported resolved PTY shell "${realBase}"`);
  }
  return realShell;
}

export class PtyManager {
  private readonly sessions = new Map<string, ActivePty>();
  private readonly maxBufferChars = 128 * 1024;

  constructor(private readonly emitEvent?: (event: SessionEvent) => void) {}

  create(input: { readonly cwd: string; readonly shell?: string | undefined; readonly cols?: number | undefined; readonly rows?: number | undefined }): PtySessionInfo {
    if (this.sessions.size >= 16) {
      throw new Error('Maximum active PTY sessions (16) reached; close an existing terminal first.');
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
      const rawBefore = entry.rawTail;
      const redactedBefore = redactLocalText(rawBefore);
      const combinedRaw = rawBefore + decoded;
      const redactedCombined = redactLocalText(combinedRaw);
      const singleChunk = redactLocalText(decoded);
      entry.rawTail = combinedRaw.slice(-512);

      let emittedChunk: string;
      if (redactedCombined === redactedBefore + singleChunk) {
        entry.buffer += singleChunk;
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
          entry.buffer += newSuffix;
          emittedChunk = newSuffix;
        } else if (entry.buffer.endsWith(staleSuffix)) {
          entry.buffer = entry.buffer.slice(0, entry.buffer.length - staleSuffix.length) + newSuffix;
          emittedChunk = '[REDACTED]';
        } else {
          emittedChunk = '[REDACTED]';
          entry.buffer += emittedChunk;
        }
      }
      if (entry.buffer.length > this.maxBufferChars) {
        entry.buffer = entry.buffer.slice(-this.maxBufferChars);
      }
      if (emittedChunk) {
        this.emitEvent?.({ type: 'pty.output', ptyId, chunk: emittedChunk });
      }
    };

    let entry!: ActivePty;
    let isNativePty = false;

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
      };
    } catch {
      // Fallback to pipes on platforms without kernel PTY support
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
        } catch { /* stream closed */ } finally {
          reader.releaseLock();
        }
      };
      void pump(proc.stdout);
      void pump(proc.stderr);
    }

    this.sessions.set(ptyId, entry);
    void entry.proc.exited.then((code) => {
      entry.info = { ...entry.info, running: false, exitCode: code };
      entry.rawTail = '';
      try { entry.terminal?.close(); } catch { /* already closed */ }
      this.emitEvent?.({ type: 'pty.exited', ptyId, exitCode: code });
      this.sessions.delete(ptyId);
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
    return redactLocalText(this.sessions.get(ptyId)?.buffer ?? '');
  }

  list(): PtySessionInfo[] {
    return [...this.sessions.values()].map((s) => s.info);
  }

  async kill(ptyId: string): Promise<void> {
    const entry = this.sessions.get(ptyId);
    if (!entry) return;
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
    this.sessions.delete(ptyId);
  }

  async killAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((id) => this.kill(id)));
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
        handler: async (p) => ({ buffer: manager.readBuffer(p.ptyId) }),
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
