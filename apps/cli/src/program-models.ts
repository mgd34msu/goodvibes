/** Models of the program that answers a session, and what can be set for them, as the terminal's pickers offer them. */
import {
  chooseModelOption,
  chooseProgramModel,
  chooseReasoningEffort,
  groupProgramModels,
  lastProgramModels,
  limitedLine,
  loadProgramModels,
  modelOptionsView,
  unlistedProgramModel,
  type GoodVibesClient,
  type ModelOptionsView,
} from '@goodvibes/client-runtime';
import {
  acpSelection,
  findProgramModel,
  LEFT_TO_PROGRAM,
  modelSettingKey,
  PROGRAM_NAMES,
  REASONING_CHOICES,
  THINKING_OPTION,
  type AutonomyLevel,
  type DriverId,
  type LimitedRights,
  type ProgramModels,
  type ProgramRef,
  type SessionRecord,
} from '@goodvibes/contracts';
import { keepChoice } from './restricted-connection.ts';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';
import type { PickerItem } from './tui/palette.ts';

type Client = Pick<GoodVibesClient, 'call' | 'getState'>;
type AnsweredSession = Pick<SessionRecord, 'id' | 'driverId' | 'model' | 'options' | 'reasoningEffort'>;

/** So long who wants to choose sees nothing, before it is said why. */
const OPTIONS_WAIT_MS = 15_000;
const MODEL_ITEM = 'model:';
const OPTION_ITEM = 'option:';
const NOTE_ITEM = '__options-note';
const DEFAULT_ITEM = '__program-default';
export const OPTIONS_ITEM = '__model-options';
export const SIGN_IN_ITEM = '__program-sign-in';
export const REFRESH_ITEM = '__program-refresh';

/** The outside program that answers a session; undefined for GoodVibes' own agent. */
export function programOf(session: Pick<SessionRecord, 'driverId' | 'model'>): ProgramRef | undefined {
  if (session.driverId === 'native') return undefined;
  return {
    driverId: session.driverId,
    ...(session.driverId === 'acp' ? { acpAgentId: acpSelection(session.model).acpAgentId } : {}),
  };
}

export function programTitle({ driverId, acpAgentId }: ProgramRef): string {
  return sanitizeDisplayText(acpAgentId ?? PROGRAM_NAMES[driverId]);
}

export function loadPrograms(
  client: Client,
  program: ProgramRef,
  onList: (list: ProgramModels, isAsking: boolean) => void,
  forceRefresh = false,
): Promise<void> {
  return loadProgramModels((method, params, options) => client.call(method, params, options), program, onList, forceRefresh);
}

export function programModelItems(
  program: ProgramRef,
  session: AnsweredSession,
  list: ProgramModels | undefined,
  isAsking: boolean,
  rights: LimitedRights | undefined,
  loadError?: string,
): PickerItem[] {
  const name = programTitle(program);
  const options = modelOptionsView({ list, conversation: session, programName: name });
  const current = list ? findProgramModel(list.models, session.model) : undefined;
  const unlisted = unlistedProgramModel(list, session.model);
  const problem = loadError ?? list?.problem?.message;
  const inUse = (isInUse: boolean): string => (isInUse ? ' ✓' : '');
  return [
    ...(list?.problem?.canSignIn && rights === undefined ? [{ id: SIGN_IN_ITEM, label: `Sign in to ${name}`, category: name, detail: sanitizeDisplayText(problem ?? '') }] : []),
    ...(options
      ? [{
          id: OPTIONS_ITEM,
          label: 'Model options…',
          category: name,
          detail: sanitizeDisplayText([options.summary, options.isFast ? 'fast' : ''].filter(Boolean).join(', ')),
        }]
      : []),
    ...(unlisted
      ? [{
          id: `${MODEL_ITEM}${unlisted}`,
          label: `${sanitizeDisplayText(unlisted)} ✓`,
          category: name,
          detail: 'in use, but not among the models it lists for your account',
        }]
      : []),
    { id: DEFAULT_ITEM, label: `${name}'s own default${inUse(!acpSelection(session.model).model)}`, category: name },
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
      ...(problem ? { detail: `${sanitizeDisplayText(problem)}${list?.models.length ? ' This is the last list it gave.' : ''}` }
        : isAsking ? { detail: 'choose this to start it again' } : {}),
    },
  ];
}

/** The row of the settings for it. */
export const NEW_MODEL_ENTRY = 'open:new-model';
export const AUTOMATIC_MODEL_ENTRY = 'open:new-model-automatic';
export const AGENT_MODELS_ENTRY = 'open:agent-models';
export const BACKUP_MODELS_ENTRY = 'open:backup-models';
export const DIFFICULTY_MODELS_ENTRY = 'open:models-by-difficulty';

/** The program that new chats and agents begin with. An ACP agent has models of its own, so none can be set for all of them. */
export const programOfNewChats = (client: Pick<GoodVibesClient, 'getState'>): DriverId | undefined => {
  const { defaultDriver } = client.getState();
  return defaultDriver === 'acp' ? undefined : defaultDriver;
};

export const newChatsBeginWith = (model: string): string => `New chats and agents begin with ${sanitizeDisplayText(model)}`;

/** What new chats and agents begin with; nothing leaves it to GoodVibes or to the program. */
export const setModelOfNewChats = (client: Client, driverId: DriverId, model: string | undefined): Promise<unknown> =>
  client.call('settings.set', { key: modelSettingKey(driverId), value: model ?? null });

/** The model a picker item stands for: a program's id, or none for its own default. Undefined for other items. */
export function pickedProgramModel(item: PickerItem): { readonly modelId: string | undefined } | undefined {
  if (item.id === DEFAULT_ITEM) return { modelId: undefined };
  return item.id.startsWith(MODEL_ITEM) ? { modelId: item.id.slice(MODEL_ITEM.length) } : undefined;
}

/**
 * Sets a session's model and keeps it for new sessions with the same program. GoodVibes' own agent keeps
 * its model apart from those of the programs. Without a model, the default of whoever answers runs. Gives a
 * line on what was set for the earlier model and the new one does not have.
 */
export async function setSessionModel(client: Client, session: AnsweredSession, model: string | undefined): Promise<string | undefined> {
  const program = programOf(session);
  if (!program) {
    await client.call('session.update', { sessionId: session.id, model: model ?? null });
    await keepChoice(client, 'model.default', model ?? null);
    return undefined;
  }
  // `acp:gemini-cli/gemini-3-pro` typed by hand names the agent too.
  const named = program.driverId === 'acp' ? acpSelection(model) : { model };
  if (named.acpAgentId && !named.model) {
    await client.call('session.update', { sessionId: session.id, acpAgentId: named.acpAgentId });
    return undefined;
  }
  const notice = await chooseProgramModel(
    (method, params) => client.call(method, params),
    session.id,
    { ...program, ...(named.acpAgentId ? { acpAgentId: named.acpAgentId } : {}) },
    named.model,
    client.getState().rights === undefined,
  );
  return notice && sanitizeDisplayText(notice);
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

/** What can be set for a session's model; undefined for GoodVibes' own agent and where there is nothing. */
async function loadSessionOptions(
  client: Client,
  session: AnsweredSession,
  autonomyLevel?: AutonomyLevel,
): Promise<ModelOptionsView | undefined> {
  const program = programOf(session);
  if (!program) return undefined;
  const programName = programTitle(program);
  const asked = lastProgramModels((method, params, options) => client.call(method, params, options), program);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    // The service goes on asking, so the list is there once the program has started.
    timer = setTimeout(() => reject(new Error(`${programName} has not answered yet. Try again in a moment.`)), OPTIONS_WAIT_MS);
  });
  try {
    return modelOptionsView({ list: await Promise.race([asked, late]), conversation: session, programName, autonomyLevel });
  } finally {
    clearTimeout(timer);
  }
}

/** The screen of a model's options: each with its choices, and the switches after them. */
function optionItems(view: ModelOptionsView): PickerItem[] {
  const mark = (isOn: boolean): string => (isOn ? ' ✓' : '');
  return [
    ...(view.note ? [{ id: NOTE_ITEM, label: sanitizeDisplayText(view.note), category: 'Options' }] : []),
    ...view.groups.flatMap((group) => group.rows.map((row): PickerItem => {
      const detail = group.blocked ?? row.blocked ?? row.detail;
      return {
        id: `${OPTION_ITEM}${JSON.stringify([group.id, row.value])}`,
        label: `${sanitizeDisplayText(row.label)}${row.isDefault && row.value !== null ? ' (default)' : ''}${mark(row.isOn)}`,
        category: sanitizeDisplayText(group.name),
        ...(detail ? { detail: sanitizeDisplayText(detail) } : {}),
      };
    })),
    ...view.switches.map((option): PickerItem => ({
      id: `${OPTION_ITEM}${JSON.stringify([option.id, !option.isOn])}`,
      label: `${sanitizeDisplayText(option.name)}: ${option.isOn ? 'on' : 'off'}`,
      category: 'On or off',
      ...(option.detail ? { detail: sanitizeDisplayText(option.detail) } : {}),
    })),
  ];
}

/**
 * Sets what a line of that screen stands for and gives the session as it is then. Throws, with the reason,
 * for a line that cannot be picked now.
 */
async function setPickedOption(client: Client, session: AnsweredSession, view: ModelOptionsView, item: PickerItem): Promise<AnsweredSession> {
  if (!item.id.startsWith(OPTION_ITEM)) return session;
  const [id, value] = JSON.parse(item.id.slice(OPTION_ITEM.length)) as [string, string | boolean | null];
  const group = view.groups.find((known) => known.id === id);
  const blocked = group?.blocked ?? group?.rows.find((row) => row.value === value)?.blocked;
  if (blocked) throw new Error(blocked);
  const options = await chooseModelOption((method, params) => client.call(method, params), session.id, id, value);
  return { ...session, options: [...(options ?? [])], ...(id === THINKING_OPTION ? { reasoningEffort: undefined } : {}) };
}

/** Shows the options of a session's model on one screen, which comes back after each change until it is closed. */
export async function pickModelOptions(ui: {
  readonly client: Client;
  readonly session: AnsweredSession;
  readonly autonomyLevel: AutonomyLevel;
  /** Shows the screen; nothing when it is closed or its session has gone. */
  readonly pick: (title: string, items: readonly PickerItem[], selectedIndex: number) => Promise<PickerItem | null>;
  readonly say: (line: string) => void;
}): Promise<void> {
  const { client, autonomyLevel, pick, say } = ui;
  let { session } = ui;
  let selectedIndex = 0;
  for (;;) {
    const view = await loadSessionOptions(client, session, autonomyLevel);
    if (!view) {
      say('This model has no options to choose from');
      return;
    }
    const items = optionItems(view);
    const picked = await pick('Model options', items, selectedIndex);
    if (!picked) return;
    selectedIndex = Math.max(0, items.indexOf(picked));
    try {
      session = await setPickedOption(client, session, view, picked);
    } catch (err) {
      say(sanitizeDisplayText(err instanceof Error ? err.message : String(err)));
    }
  }
}

/** The thinking levels to choose from in a session, the one in use marked. */
export async function effortItems(client: Client, session: AnsweredSession): Promise<PickerItem[]> {
  if (!programOf(session)) {
    const { rights, reasoningEffort } = client.getState();
    if (rights) throw new Error(`${limitedLine(rights)} How much GoodVibes' own agent thinks is a setting for all of them.`);
    const inUse = session.reasoningEffort ?? reasoningEffort ?? 'auto';
    return REASONING_CHOICES.map((level) => ({
      id: level,
      label: `${level}${level === inUse ? ' ✓' : ''}`,
      category: 'Effort',
      ...(level === 'auto' ? { detail: 'Up to the model' } : {}),
    }));
  }
  const group = (await loadSessionOptions(client, session))?.groups.find(({ id }) => id === THINKING_OPTION);
  if (group?.blocked) throw new Error(group.blocked);
  return (group?.rows ?? []).map((row) => ({
    id: row.value ?? LEFT_TO_PROGRAM,
    label: `${sanitizeDisplayText(row.label)}${row.isOn ? ' ✓' : ''}`,
    category: 'Effort',
  }));
}

export async function setSessionEffort(client: Client, session: AnsweredSession, level: string): Promise<void> {
  if (programOf(session)) await chooseModelOption((method, params) => client.call(method, params), session.id, THINKING_OPTION, level);
  else await chooseReasoningEffort((method, params) => client.call(method, params), level, session);
}
