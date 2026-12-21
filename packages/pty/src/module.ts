import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { MAX_PTY_WRITE_BYTES, type PtyAccessContext, PtyManager } from './manager.ts';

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
      version: '4.1.1',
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
