import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { afterAskingGit, untilSandboxIsKnown } from '@goodvibes/sandbox';
import { type PtyAccessContext, PtyManager } from './manager.ts';

export interface CreatePtyModuleOptions {
  /** Optional caller principal/session/workspace resolver forwarded to `PtyManager` on every RPC call. */
  readonly resolveCallerContext?: (() => PtyAccessContext | undefined) | undefined;
}

export function createPtyModule(manager: PtyManager, options?: CreatePtyModuleOptions): GoodVibesModule {
  const caller = (): PtyAccessContext | undefined => options?.resolveCallerContext?.();
  return defineModule({
    manifest: {
      id: 'pty',
      name: 'Terminal',
      version: '4.4.0',
      kind: 'core',
      description: 'Shells in the web and desktop app',
      capabilities: ['pty.create', 'pty.write', 'pty.resize', 'pty.buffer', 'pty.list', 'pty.kill'],
    },
    setup(ctx) {
      manager.onListChanged = () => ctx.listChanged?.('terminals');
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
        handler: async (p) => {
          await untilSandboxIsKnown();
          return afterAskingGit(() => manager.create(p, caller()));
        },
      });
      ctx.registerRpc({
        method: 'pty.write',
        riskClass: 'exec',
        description: 'Write input to an interactive terminal. Answers with the size it has, which another window can have changed',
        inputSchema: z.object({ ptyId: z.string().min(1), data: z.string() }),
        handler: async (p) => {
          const { cols, rows } = manager.write(p.ptyId, p.data, caller());
          return { ok: true, cols, rows };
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
        description: 'List the terminals: those that are open, and those that have ended and were not closed',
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
