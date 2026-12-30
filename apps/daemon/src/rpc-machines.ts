/** The user's machines as a whole: the projects on all of them, how one that is off is turned on, and how a device gets to each. */
import type { ModuleContext } from '@goodvibes/contracts';
import { z } from 'zod';
import { requestPrincipalStorage } from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';

export function registerMachineRpcs(
  ctx: ModuleContext, { assistantMachines, waysToMachines }: Pick<DaemonContext, 'assistantMachines' | 'waysToMachines'>,
): void {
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

  ctx.registerRpc({
    method: 'machines.ways',
    riskClass: 'read',
    description: 'Say how the paired device that asks gets to each machine of the group, for when the one it is connected to is off',
    inputSchema: z.object({ knownCodes: z.record(z.string(), z.string()).optional() }),
    handler: async ({ knownCodes = {} }) => {
      const caller = requestPrincipalStorage.getStore();
      // A machine that is connected as one of the user's other computers has no device of its own.
      const isDevice = caller?.kind === 'device' && caller.peerCeiling === undefined;
      return { machines: isDevice ? await waysToMachines.forDevice(caller.deviceId, knownCodes) : [] };
    },
  });
}
