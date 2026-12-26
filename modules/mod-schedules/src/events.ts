import { firstChars, SCHEDULE_NODE_PREFIX, type ModuleContext } from '@goodvibes/contracts';

export const MOD_SCHEDULES_OWNED_TABLES = [
  'mod_schedules',
  'mod_schedule_runs',
] as const;

export function publishScheduleStatusEvent(
  ctx: ModuleContext,
  schedule: { readonly id: string; readonly name: string },
  status: 'running' | 'idle' | 'done' | 'error',
): void {
  try {
    ctx.publishEvent?.({
      type: 'fleet.upserted',
      node: {
        id: SCHEDULE_NODE_PREFIX + schedule.id,
        kind: 'background-service',
        label: `Schedule ${firstChars(schedule.name, 120)} (${status})`,
        status,
        isBackgroundService: true,
        updatedAt: Date.now(),
      },
    });
  } catch {
    // Ignore publish errors during teardown or minimal test contexts
  }
}
