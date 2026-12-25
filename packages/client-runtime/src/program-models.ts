/**
 * The model list of an outside program, as every picker shows it: the last list at once, then the one
 * the program gives now, with the choice kept for that program alone.
 */
import {
  acpModel,
  acpSelection,
  findProgramModel,
  modelSettingKey,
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

/** The program's last list, however old. The program is only asked when it never gave one. */
export async function lastProgramModels(call: ProgramRpcCall, program: ProgramChoice): Promise<ProgramModels> {
  const params = programParams(program);
  const saved = await call('drivers.models', { ...params, saved: true }) as ProgramModels;
  if (saved.checkedAt !== undefined || saved.problem) return saved;
  return await call('drivers.models', params, { timeoutMs: PROGRAM_MODELS_TIMEOUT_MS }) as ProgramModels;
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
 * Sets a conversation's model and keeps it for this program; without one, the program's own default runs.
 * Gives a line on what was set for the earlier model and the new one does not have.
 */
export async function chooseProgramModel(
  call: ProgramRpcCall,
  sessionId: string,
  program: ProgramChoice,
  modelId: string | undefined,
): Promise<string | undefined> {
  const model = program.driverId === 'acp' && program.acpAgentId ? acpModel(program.acpAgentId, modelId) : modelId ?? null;
  const { notice } = await call('session.update', { sessionId, model }) as { readonly notice?: string };
  await call('settings.set', { key: modelSettingKey(program.driverId, program.acpAgentId), value: modelId ?? null });
  return notice;
}
