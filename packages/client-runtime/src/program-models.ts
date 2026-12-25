/**
 * The model list of an outside program, as every picker shows it: the last list at once, then the one
 * the program gives now, with the choice kept for that program alone.
 */
import {
  acpModel,
  acpSelection,
  effortSettingKey,
  findProgramModel,
  modelSettingKey,
  offeredEffort,
  REASONING_EFFORTS,
  type DriverId,
  type ProgramModel,
  type ProgramModels,
} from '@goodvibes/contracts/programs';

/** The program that answers a conversation, and for ACP which agent. */
export interface ProgramChoice {
  readonly driverId: DriverId;
  readonly acpAgentId?: string | undefined;
}

export type ProgramRpcCall = (
  method: string,
  params: Record<string, unknown>,
  options?: { readonly timeoutMs?: number | undefined; readonly idempotencyKey?: string | undefined },
) => Promise<unknown>;

/** An ACP agent may take a minute to give its list. */
const PROGRAM_MODELS_TIMEOUT_MS = 90_000;

function programParams(program: ProgramChoice): Record<string, unknown> {
  return { driverId: program.driverId, ...(program.acpAgentId ? { acpAgentId: program.acpAgentId } : {}) };
}

/** Hands over the list known now and, when it is due or asked for, the one the program gives. */
export async function loadProgramModels(
  call: ProgramRpcCall,
  program: ProgramChoice,
  onList: (list: ProgramModels, isAsking: boolean) => void,
  forceRefresh = false,
): Promise<void> {
  const params = programParams(program);
  const saved = await call('drivers.models', { ...params, saved: true }) as ProgramModels;
  const isAsking = forceRefresh || saved.stale;
  onList(saved, isAsking);
  if (!isAsking) return;
  const list = await call(
    'drivers.models',
    { ...params, ...(forceRefresh ? { forceRefresh: true } : {}) },
    { timeoutMs: PROGRAM_MODELS_TIMEOUT_MS },
  ) as ProgramModels;
  onList(list, false);
}

export interface ProgramModelGroup {
  /** Whose models these are, for a program that offers several providers' models. */
  readonly name?: string | undefined;
  readonly models: readonly ProgramModel[];
}

/** The models that fit a search, in the program's own order, together per provider. */
export function groupProgramModels(models: readonly ProgramModel[], query = ''): ProgramModelGroup[] {
  const needle = query.trim().toLowerCase();
  const groups = new Map<string, { name: string | undefined; models: ProgramModel[] }>();
  for (const model of models) {
    const provider = model.providerName ?? model.providerId;
    if (needle && ![model.id, model.displayName, provider ?? ''].some((text) => text.toLowerCase().includes(needle))) continue;
    const key = model.providerId ?? provider ?? '';
    const group = groups.get(key);
    if (group) group.models.push(model);
    else groups.set(key, { name: provider, models: [model] });
  }
  return [...groups.values()];
}

/** The conversation's model when the program's list for this account doesn't have it. */
export function unlistedProgramModel(list: ProgramModels | undefined, model: string | undefined): string | undefined {
  if (!list || list.models.length === 0) return undefined;
  const asked = acpSelection(model).model?.trim();
  return asked && !findProgramModel(list.models, model) ? asked : undefined;
}

/**
 * The thinking levels to choose from: the model's own; all that the program's models have while it doesn't
 * say which one runs; and GoodVibes' when it gives none at all.
 */
export function programEffortLevels(list: ProgramModels | undefined, model: string | undefined): readonly string[] {
  const models = list?.models ?? [];
  const listed = findProgramModel(models, model);
  if (listed) return listed.effortLevels ?? [];
  // The longest list first, so that the levels stay in the program's order.
  const levels = models.map(({ effortLevels = [] }) => effortLevels).sort((a, b) => b.length - a.length).flat();
  return levels.length > 0 ? [...new Set(levels)] : REASONING_EFFORTS;
}

/** The thinking level a model runs at when `effort` is asked for. */
export function programEffort(model: ProgramModel | undefined, effort: string | undefined): string | undefined {
  return offeredEffort(effort, model?.effortLevels) ?? model?.defaultEffort;
}

/** Sets a conversation's model and keeps it for this program; without one, the program's own default runs. */
export async function chooseProgramModel(
  call: ProgramRpcCall,
  sessionId: string,
  program: ProgramChoice,
  modelId: string | undefined,
): Promise<void> {
  const model = program.driverId === 'acp' && program.acpAgentId ? acpModel(program.acpAgentId, modelId) : modelId ?? null;
  await call('session.update', { sessionId, model });
  await call('settings.set', { key: modelSettingKey(program.driverId, program.acpAgentId), value: modelId ?? null });
}

export async function chooseProgramEffort(call: ProgramRpcCall, program: ProgramChoice, effort: string): Promise<void> {
  await call('settings.set', { key: effortSettingKey(program.driverId, program.acpAgentId), value: effort });
}
