import type { ModuleContext } from '@goodvibes/contracts';

export const MOD_SCHEDULES_OWNED_TABLES = [
  'mod_schedules',
  'mod_schedule_runs',
] as const;

export function publishScheduleStatusEvent(
  ctx: ModuleContext,
  schedule: { readonly id: string; readonly name: string },
  status: 'running' | 'done' | 'error',
): void {
  try {
    ctx.publishEvent?.({
      type: 'fleet.upserted',
      node: {
        id: `svc_schedule_${schedule.id}`,
        kind: 'background-service',
        label: `Schedule ${schedule.name.slice(0, 120)} (${status})`,
        status,
        isBackgroundService: true,
        updatedAt: Date.now(),
      },
    });
  } catch {
    // Ignore publish errors during teardown or minimal test contexts
  }
}
