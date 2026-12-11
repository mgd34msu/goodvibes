import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';

export interface PowerInhibitStatus {
  readonly active: boolean;
  readonly reason?: string | undefined;
  readonly backend: 'systemd-inhibit' | 'caffeinate' | 'none';
  readonly acquiredAt?: number | undefined;
}

export interface PowerSpawnHandle {
  kill(): void;
  readonly exited?: Promise<number> | undefined;
}

export type PowerSpawnFn = (argv: readonly string[]) => PowerSpawnHandle;

function detectPowerCommand(reason: string): { readonly backend: 'systemd-inhibit' | 'caffeinate' | 'none'; readonly argv: string[] } {
  const safeReason = reason.replace(/[^A-Za-z0-9 ._-]/g, ' ').trim().slice(0, 80) || 'GoodVibes active work';
  if (process.platform === 'darwin' && Bun.which('caffeinate')) {
    return { backend: 'caffeinate', argv: ['caffeinate', '-di'] };
  }
  if (process.platform === 'linux' && Bun.which('systemd-inhibit')) {
    return {
      backend: 'systemd-inhibit',
      argv: ['systemd-inhibit', '--what=idle:sleep', '--who=GoodVibes', `--why=${safeReason}`, '--mode=block', 'sleep', 'infinity'],
    };
  }
  return { backend: 'none', argv: [] };
}

export class PowerManager {
  private handle: PowerSpawnHandle | null = null;
  private statusState: PowerInhibitStatus = { active: false, backend: 'none' };
  private readonly activeLeases = new Map<string, string>();

  constructor(
    private readonly spawnFn: PowerSpawnFn = (argv) => {
      const proc = Bun.spawn([...argv], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
      return {
        exited: proc.exited,
        kill: () => {
          try { proc.kill('SIGTERM'); } catch { /* exited */ }
        },
      };
    },
    private readonly detectFn = detectPowerCommand,
  ) {}

  status(): PowerInhibitStatus {
    return this.statusState;
  }

  acquire(reason = 'GoodVibes active agent run', leaseId = 'operator:manual'): PowerInhibitStatus {
    const cleanReason = redactLocalText(reason.trim() || 'GoodVibes active agent run');
    this.activeLeases.set(leaseId, cleanReason);
    if (this.handle) {
      this.statusState = { ...this.statusState, reason: cleanReason };
      return this.statusState;
    }
    const detected = this.detectFn(cleanReason);
    if (detected.backend === 'none' || detected.argv.length === 0) {
      this.activeLeases.delete(leaseId);
      this.statusState = { active: false, backend: 'none', reason: 'No OS sleep inhibitor available on this platform' };
      return this.statusState;
    }
    const handle = this.spawnFn(detected.argv);
    this.handle = handle;
    this.statusState = {
      active: true,
      backend: detected.backend,
      reason: cleanReason,
      acquiredAt: Date.now(),
    };
    if (handle.exited) {
      void handle.exited.then(() => {
        if (this.handle === handle) {
          this.handle = null;
          this.activeLeases.clear();
          this.statusState = { active: false, backend: detected.backend };
        }
      }).catch(() => {
        if (this.handle === handle) {
          this.handle = null;
          this.activeLeases.clear();
          this.statusState = { active: false, backend: detected.backend };
        }
      });
    }
    return this.statusState;
  }

  release(leaseId?: string): PowerInhibitStatus {
    if (leaseId !== undefined) {
      this.activeLeases.delete(leaseId);
      if (this.activeLeases.size > 0) {
        return this.statusState;
      }
    } else {
      this.activeLeases.clear();
    }
    if (this.handle) {
      try { this.handle.kill(); } catch { /* ignore */ }
      this.handle = null;
    }
    this.statusState = { active: false, backend: this.statusState.backend };
    return this.statusState;
  }
}

export function createPowerModule(
  manager = new PowerManager(),
  onManagerReady?: (mgr: PowerManager | null) => void,
): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'mod-power',
      name: 'Power & Keep-Awake',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'OS sleep inhibition via systemd-inhibit (Linux) or caffeinate (macOS) during long-running agent runs',
      capabilities: ['power.status', 'power.acquire', 'power.release'],
    },
    setup(ctx) {
      onManagerReady?.(manager);
      ctx.registerRpc({
        method: 'power.status',
        riskClass: 'read',
        description: 'Inspect current OS sleep-inhibition state',
        inputSchema: z.object({}).optional(),
        handler: async () => manager.status(),
      });
      ctx.registerRpc({
        method: 'power.acquire',
        riskClass: 'admin',
        description: 'Acquire an OS sleep-inhibition lock so the machine stays awake during runs',
        inputSchema: z.object({ reason: z.string().trim().min(1).max(120).optional() }).optional(),
        handler: async (p) => manager.acquire(p?.reason),
      });
      ctx.registerRpc({
        method: 'power.release',
        riskClass: 'admin',
        description: 'Release the OS sleep-inhibition lock',
        inputSchema: z.object({}).optional(),
        handler: async () => manager.release(),
      });
    },
    dispose() {
      onManagerReady?.(null);
      manager.release();
    },
  });
}
