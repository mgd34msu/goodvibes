/** Models and thinking levels of the program that answers a session, as the terminal's pickers offer them. */
import {
  chooseProgramEffort,
  chooseProgramModel,
  groupProgramModels,
  loadProgramModels,
  programEffort,
  programEffortLevels,
  unlistedProgramModel,
  type GoodVibesClient,
  type ProgramChoice,
} from '@goodvibes/client-runtime';
import {
  acpSelection,
  effortLevelLabel,
  findProgramModel,
  PROGRAM_NAMES,
  REASONING_EFFORTS,
  type ProgramModels,
  type SessionRecord,
} from '@goodvibes/contracts';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';
import type { PickerItem } from './tui/palette.ts';

type Client = Pick<GoodVibesClient, 'call'>;
type AnsweredSession = Pick<SessionRecord, 'id' | 'driverId' | 'model'>;

const MODEL_ITEM = 'model:';
const DEFAULT_ITEM = '__program-default';
export const SIGN_IN_ITEM = '__program-sign-in';
export const REFRESH_ITEM = '__program-refresh';

/** The outside program that answers a session; undefined for GoodVibes' own agent. */
export function programOf(session: Pick<SessionRecord, 'driverId' | 'model'>): ProgramChoice | undefined {
  if (session.driverId === 'native') return undefined;
  return {
    driverId: session.driverId,
    ...(session.driverId === 'acp' ? { acpAgentId: acpSelection(session.model).acpAgentId } : {}),
  };
}

export function programTitle(program: ProgramChoice): string {
  return sanitizeDisplayText(program.acpAgentId ?? PROGRAM_NAMES[program.driverId]);
}

export function loadPrograms(
  client: Client,
  program: ProgramChoice,
  onList: (list: ProgramModels, isAsking: boolean) => void,
  forceRefresh = false,
): Promise<void> {
  return loadProgramModels((method, params, options) => client.call(method, params, options), program, onList, forceRefresh);
}

export function programModelItems(
  program: ProgramChoice,
  model: string | undefined,
  list: ProgramModels | undefined,
  isAsking: boolean,
  loadError?: string,
): PickerItem[] {
  const name = programTitle(program);
  const current = list ? findProgramModel(list.models, model) : undefined;
  const unlisted = unlistedProgramModel(list, model);
  const problem = loadError ?? list?.problem?.message;
  const inUse = (isInUse: boolean): string => (isInUse ? ' ✓' : '');
  return [
    ...(list?.problem?.canSignIn ? [{ id: SIGN_IN_ITEM, label: `Sign in to ${name}`, category: name, detail: sanitizeDisplayText(problem ?? '') }] : []),
    ...(unlisted
      ? [{
          id: `${MODEL_ITEM}${unlisted}`,
          label: `${sanitizeDisplayText(unlisted)} ✓`,
          category: name,
          detail: 'in use, but not among the models it lists for your account',
        }]
      : []),
    { id: DEFAULT_ITEM, label: `${name}'s own default${inUse(!acpSelection(model).model)}`, category: name },
    ...groupProgramModels(list?.models ?? []).flatMap((group) => group.models.map((listed) => ({
      id: `${MODEL_ITEM}${listed.id}`,
      label: `${sanitizeDisplayText(listed.displayName)}${inUse(listed.id === current?.id)}`,
      category: sanitizeDisplayText(group.name ?? name),
      ...(listed.id === listed.displayName ? {} : { detail: sanitizeDisplayText(listed.id) }),
    }))),
    {
      id: REFRESH_ITEM,
      label: isAsking ? `Asking ${name} for its models…` : problem ? 'Ask again' : 'Refresh this list',
      category: name,
      ...(problem ? { detail: `${sanitizeDisplayText(problem)}${list?.models.length ? ' This is the last list it gave.' : ''}` } : {}),
    },
  ];
}

/** The model a picker item stands for: a program's id, or none for its own default. Undefined for other items. */
export function pickedProgramModel(item: PickerItem): { readonly modelId: string | undefined } | undefined {
  if (item.id === DEFAULT_ITEM) return { modelId: undefined };
  return item.id.startsWith(MODEL_ITEM) ? { modelId: item.id.slice(MODEL_ITEM.length) } : undefined;
}

/**
 * Sets a session's model and keeps it for new sessions with the same program. GoodVibes' own agent keeps
 * its model apart from those of the programs. Without a model, the default of whoever answers runs.
 */
export async function setSessionModel(client: Client, session: AnsweredSession, model: string | undefined): Promise<void> {
  const program = programOf(session);
  if (!program) {
    await client.call('session.update', { sessionId: session.id, model: model ?? null });
    await client.call('settings.set', { key: 'model.default', value: model ?? null });
    return;
  }
  // `acp:gemini-cli/gemini-3-pro` typed by hand names the agent too.
  const named = program.driverId === 'acp' ? acpSelection(model) : { model };
  if (named.acpAgentId && !named.model) {
    await client.call('session.update', { sessionId: session.id, acpAgentId: named.acpAgentId });
    return;
  }
  await chooseProgramModel(
    (method, params) => client.call(method, params),
    session.id,
    named.acpAgentId ? { ...program, acpAgentId: named.acpAgentId } : program,
    named.model,
  );
}

/** The names of the models whoever answers can run: a program's own list, or GoodVibes' ready providers. */
export async function modelNames(client: Client, session: Pick<SessionRecord, 'driverId' | 'model'>): Promise<string[]> {
  const program = programOf(session);
  if (!program) {
    const catalog = await client.call<{ models?: ReadonlyArray<{ readonly id: string; readonly available: boolean }> }>('models.catalog', {});
    return (catalog.models ?? []).flatMap((model) => (model.available ? [model.id] : []));
  }
  let list: ProgramModels | undefined;
  await loadPrograms(client, program, (next) => { list = next; });
  return (list?.models ?? []).map((model) => model.id);
}

/** The thinking levels to choose from in a session, the one in use marked. */
export async function effortItems(client: Client, session: AnsweredSession): Promise<PickerItem[]> {
  const program = programOf(session);
  if (!program) return REASONING_EFFORTS.map((level) => ({ id: level, label: level, category: 'Effort' }));
  let list: ProgramModels | undefined;
  await new Promise<void>((resolve) => {
    void loadPrograms(client, program, (next) => {
      list = next;
      if (next.models.length > 0) resolve();
    }).then(resolve, () => resolve());
  });
  const model = findProgramModel(list?.models ?? [], session.model);
  const current = programEffort(model, list?.effort);
  return programEffortLevels(list, session.model).map((level) => ({
    id: level,
    label: `${sanitizeDisplayText(effortLevelLabel(model, level))}${level === current ? ' ✓' : ''}`,
    category: 'Effort',
  }));
}

export async function setSessionEffort(client: Client, session: AnsweredSession, level: string): Promise<void> {
  const program = programOf(session);
  if (program) await chooseProgramEffort((method, params) => client.call(method, params), program, level);
  else await client.call('settings.set', { key: 'model.reasoningEffort', value: level });
}
