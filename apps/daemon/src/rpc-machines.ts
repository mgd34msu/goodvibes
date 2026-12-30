/** The user's machines as a whole: the projects on all of them, and how one that is off is turned on. */
import type { ModuleContext } from '@goodvibes/contracts';
import { z } from 'zod';
import type { DaemonContext } from './daemon-context.ts';

export function registerMachineRpcs(ctx: ModuleContext, { assistantMachines }: Pick<DaemonContext, 'assistantMachines'>): void {
  ctx.registerRpc({
    method: 'projects.everywhere',
    riskClass: 'read',
    description: 'List the projects of all your machines, also of those that are off, with the machines each one is on',
    inputSchema: z.object({}).optional(),
    handler: async () => ({ projects: await assistantMachines.projects() }),
  });

  ctx.registerRpc({
    method: 'machines.wake',
    riskClass: 'admin',
    description: 'Turn on a machine of the group over the network, and say whether it came',
    inputSchema: z.object({ nodeId: z.string().min(1) }),
    handler: async (p, call) => assistantMachines.wake(p.nodeId, call?.signal),
  });
}
