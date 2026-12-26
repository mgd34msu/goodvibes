/** The decision model in the settings. */
import { z } from 'zod';
import type { DriverId, ModuleContext, PermissionMode } from '@goodvibes/contracts';
import type { DaemonContext } from './daemon-context.ts';
import { DecisionModel } from './decision-model.ts';

const TargetSchema = z.object({
  address: z.string().trim().max(2048),
  model: z.string().trim().max(256),
  key: z.string().max(8192).nullable().optional(),
});

export function registerDecisionModelRpcs(
  ctx: ModuleContext,
  daemon: Pick<DaemonContext, 'sink' | 'secrets' | 'policy' | 'notifySettingChanged' | 'syncClusterSetting' | 'refreshJudgmentAndCalibration'>,
): void {
  const { sink, policy } = daemon;
  const decisionModel = new DecisionModel(sink, daemon.secrets);

  ctx.registerRpc({
    method: 'decision.model.get',
    riskClass: 'read',
    description: 'Where the decision model and its fallbacks are, and for which addresses there is a key',
    inputSchema: z.object({}).optional(),
    handler: async () => decisionModel.settings(),
  });

  ctx.registerRpc({
    method: 'decision.model.save',
    riskClass: 'admin',
    description: 'Store the address, model and key of the decision model and its fallbacks in one step',
    inputSchema: z.object({
      main: TargetSchema.optional(),
      fallbacks: z.array(TargetSchema).optional(),
      lowStakes: TargetSchema.optional(),
    }),
    handler: async (p) => {
      const changed = await decisionModel.save(p);
      await daemon.refreshJudgmentAndCalibration();
      for (const [setting, value] of changed) {
        daemon.notifySettingChanged(setting, value);
        daemon.syncClusterSetting(setting, value);
      }
      sink.commit([{
        event: {
          type: 'settings.updated',
          permissionMode: policy.clampPermissionMode(sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides')),
          autonomyLevel: policy.clampAutonomyLevel(sink.getAutonomyLevel()),
          defaultDriver: sink.getSetting<DriverId>('drivers.default', 'native'),
          providerDrivers: sink.getSetting<Record<string, DriverId>>('drivers.providers', {}),
        },
      }]);
      return decisionModel.settings();
    },
  });
}
