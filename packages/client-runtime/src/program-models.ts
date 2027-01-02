/**
 * The model list of an outside program, as every picker shows it: the last list at once, then the one
 * the program gives now, with the choice kept for that program alone.
 */
import {
  acpModel,
  acpSelection,
  findProgramModel,
  modelSettingKey,
  type ProgramModel,
  type ProgramModels,
  type ProgramRef,
} from '@goodvibes/contracts/programs';
import type { SessionRecord } from '@goodvibes/contracts';
import { whyNotDone } from './connection-errors.ts';
import type { GoodVibesRpcCallOptions } from './rpc-error.ts';

export type ProgramRpcCall = (
  method: string,
  params: Record<string, unknown>,
  options?: Pick<GoodVibesRpcCallOptions, 'timeoutMs' | 'idempotencyKey' | 'isShown' | 'signal'>,
) => Promise<unknown>;

/** What names a program in a request. */
export function programParams({ driverId, acpAgentId }: ProgramRef): Record<string, unknown> {
  return { driverId, ...(acpAgentId ? { acpAgentId } : {}) };
}

/**
 * Hands over the list known now and, when it is due or asked for, the one the program gives as soon as it
 * has started and answered. `forceRefresh` starts a program again that has not answered yet.
 */
export async function loadProgramModels(
  call: ProgramRpcCall,
  program: ProgramRef,
  onList: (list: ProgramModels, isAsking: boolean) => void,
  forceRefresh = false,
): Promise<void> {
  const params = programParams(program);
  const saved = await call('drivers.models', { ...params, saved: true }) as ProgramModels;
  const isAsking = forceRefresh || saved.stale;
  onList(saved, isAsking);
  if (!isAsking) return;
  const list = await call('drivers.models', { ...params, ...(forceRefresh ? { forceRefresh: true } : {}) }) as ProgramModels;
  onList(list, false);
}

/**
 * The program's last list, however old. The program is only asked when it never gave one.
 * `withHidden`: also the models the user hid, for the page on which that is changed.
 */
export async function lastProgramModels(call: ProgramRpcCall, program: ProgramRef, withHidden = false): Promise<ProgramModels> {
  const params = { ...programParams(program), ...(withHidden ? { hidden: true } : {}) };
  const saved = await call('drivers.models', { ...params, saved: true }) as ProgramModels;
  if (saved.checkedAt !== undefined || saved.problem) return saved;
  return await call('drivers.models', params) as ProgramModels;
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

/** The conversation's model when the program's list doesn't have it. */
export function unlistedProgramModel(list: ProgramModels | undefined, model: string | undefined): string | undefined {
  if (!list || list.models.length === 0) return undefined;
  const asked = acpSelection(model).model?.trim();
  return asked && !findProgramModel(list.models, model) ? asked : undefined;
}

/**
 * Sets a conversation's model; without one, the program's own default runs. It is kept for the program's next
 * conversations too, except on a connection that may use this one but not the settings (`isKept`).
 * Gives a line on what was set for the earlier model and the new one does not have.
 */
export async function chooseProgramModel(
  call: ProgramRpcCall,
  sessionId: string,
  { driverId, acpAgentId }: ProgramRef,
  modelId: string | undefined,
  isKept = true,
): Promise<string | undefined> {
  const model = driverId === 'acp' && acpAgentId ? acpModel(acpAgentId, modelId) : modelId ?? null;
  const { notice } = await call('session.update', { sessionId, model }) as { readonly notice?: string };
  if (isKept) await call('settings.set', { key: modelSettingKey(driverId, acpAgentId), value: modelId ?? null });
  return notice;
}

/** Whether a list has a model that was typed. True also while there is no list to look in. */
async function isListedModel(call: ProgramRpcCall, { driverId, acpAgentId }: ProgramRef, model: string): Promise<boolean> {
  if (driverId !== 'native') {
    const { models } = await lastProgramModels(call, { driverId, acpAgentId }, true);
    return models.length === 0 || findProgramModel(models, model) !== undefined;
  }
  const { models } = await call('models.catalog', {}) as { readonly models: ReadonlyArray<{ readonly id: string; readonly rawId: string }> };
  const typed = model.toLowerCase();
  // `anthropic:name` is the same as `anthropic/name`, and `multi/name` stands for the one that is billed in some way.
  const names = [typed, typed.replace(':', '/')];
  return typed === 'auto' || models.length === 0
    || models.some(({ id, rawId }) => names.includes(id.toLowerCase()) || rawId.toLowerCase() === typed || (typed.startsWith('multi/') && id.startsWith(`${typed}-`)));
}

/** What is missing before GoodVibes' own agent can answer with a model: the provider of it is not set up. Undefined when nothing is, or nobody can say. */
export const whyModelCant = (call: ProgramRpcCall, model: string): Promise<string | undefined> =>
  call('models.canAnswer', { model }).then((said) => (said as { readonly why?: string } | undefined)?.why, () => undefined);

/**
 * Takes a model whose name was typed in a chat. `default` is the one that new chats begin with, which stays as it is; any other
 * is kept for the program's next chats too, like a picked one. Gives what there is to say about it.
 */
export async function takeTypedModel(call: ProgramRpcCall, sessionId: string, typed: string, isKept = true): Promise<string> {
  const isDefault = typed.toLowerCase() === 'default';
  const { driverId, model, notice } = await call('session.update', { sessionId, ...(isDefault ? { defaultModel: true } : { model: typed }) }) as
    Pick<SessionRecord, 'driverId' | 'model'> & { readonly notice?: string };
  const { acpAgentId, model: name } = driverId === 'acp' ? acpSelection(model) : { model };
  const lines: string[] = [];
  if (isDefault) lines.push(`This chat now uses the model that new chats begin with${name ? `: ${name}` : ''}.`);
  else if (name) {
    const program = { driverId, acpAgentId };
    const [notSaved, isKnown, whyNot] = await Promise.all([
      // The program may not be able to run it at all, which is said here.
      isKept ? call('settings.set', { key: modelSettingKey(driverId, acpAgentId), value: name }).then(() => undefined, (err: unknown) => whyNotDone(`This chat has the model "${typed}" now, but new ones won't`, err)) : undefined,
      isListedModel(call, program, name).catch(() => true),
      driverId === 'native' ? whyModelCant(call, name) : undefined,
    ]);
    lines.push(notSaved ?? (whyNot ? `The model is "${typed}" from now on.` : `"${typed}" answers from now on.`));
    if (whyNot) lines.push(whyNot);
    else if (!isKnown) lines.push("GoodVibes doesn't know this model. If no answer comes, check its name.");
  } else lines.push(`"${typed}" answers from now on.`);
  if (notice) lines.push(notice);
  return lines.join(' ');
}
