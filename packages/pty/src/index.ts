import { randomUUID } from 'node:crypto';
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
  readonly createdAt: number;
  readonly exitCode?: number | undefined;
}

interface ActivePty {
  info: PtySessionInfo;
  proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>;
  buffer: string;
}

export class PtyManager {
  private readonly sessions = new Map<string, ActivePty>();
  private readonly maxBufferChars = 128 * 1024;

  constructor(private readonly emitEvent?: (event: SessionEvent) => void) {}

  create(input: { readonly cwd: string; readonly shell?: string | undefined; readonly cols?: number | undefined; readonly rows?: number | undefined }): PtySessionInfo {
    const ptyId = `pty_${randomUUID().slice(0, 10)}`;
    const shell = input.shell ?? process.env['SHELL'] ?? '/bin/sh';
    const cols = input.cols ?? 120;
    const rows = input.rows ?? 32;
    const proc = Bun.spawn([shell], {
      cwd: input.cwd,
      env: buildSanitizedEnv(process.env, { TERM: 'xterm-256color', COLUMNS: String(cols), LINES: String(rows) }),
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const entry: ActivePty = {
      info: { ptyId, cwd: input.cwd, shell, cols, rows, running: true, createdAt: Date.now() },
      proc,
      buffer: '',
    };
    this.sessions.set(ptyId, entry);

    const pump = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value) continue;
          const chunk = redactLocalText(decoder.decode(value, { stream: true }));
          entry.buffer += chunk;
          if (entry.buffer.length > this.maxBufferChars) {
            entry.buffer = entry.buffer.slice(-this.maxBufferChars);
          }
          this.emitEvent?.({ type: 'pty.output', ptyId, chunk });
        }
      } finally {
        reader.releaseLock();
      }
    };
    void pump(proc.stdout);
    void pump(proc.stderr);
    void proc.exited.then((code) => {
      entry.info = { ...entry.info, running: false, exitCode: code };
      this.emitEvent?.({ type: 'pty.exited', ptyId, exitCode: code });
      this.sessions.delete(ptyId);
    });
    return entry.info;
  }

  write(ptyId: string, data: string): void {
    const entry = this.sessions.get(ptyId);
    if (!entry || !entry.info.running) throw new Error(`PTY session not active: ${ptyId}`);
    entry.proc.stdin.write(data);
  }

  resize(ptyId: string, cols: number, rows: number): PtySessionInfo {
    const entry = this.sessions.get(ptyId);
    if (!entry) throw new Error(`Unknown PTY session: ${ptyId}`);
    entry.info = { ...entry.info, cols, rows };
    return entry.info;
  }

  readBuffer(ptyId: string): string {
    return this.sessions.get(ptyId)?.buffer ?? '';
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
    }
    entry.info = { ...entry.info, running: false };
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
      description: 'Interactive terminal sessions embedded in WebUI, Desktop, and CLI',
      capabilities: ['pty.create', 'pty.write', 'pty.resize', 'pty.kill'],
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
        description: 'Resize a terminal session',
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
