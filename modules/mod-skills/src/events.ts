import type { ModuleContext } from '@goodvibes/contracts';

export const MOD_SKILLS_OWNED_TABLES = [
  'mod_skills',
  'mod_skill_blobs',
  'mod_skill_ledger',
  'mod_skill_bundles',
  'mod_skill_proposals',
  'mod_skill_settled_texts',
  'mod_skill_choices',
] as const;

export function publishSkillsCatalogEvent(
  ctx: ModuleContext,
  action: string,
  enabledCount: number,
): void {
  try {
    ctx.publishEvent?.({
      type: 'fleet.upserted',
      node: {
        id: 'svc_skills_registry',
        kind: 'background-service',
        label: `Skills catalog (${action}: ${enabledCount} enabled)`,
        status: 'idle',
        isBackgroundService: true,
        updatedAt: Date.now(),
      },
    });
  } catch {
    // Ignore publish errors during teardown or minimal test contexts
  }
}
