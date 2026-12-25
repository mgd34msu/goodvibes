/** Models of the program that answers a session, and what can be set for them, as the terminal's pickers offer them. */
import {
  accountChoices,
  chooseModelOption,
  chooseProgramModel,
  groupProgramModels,
  hasAccountChoice,
  lastProgramModels,
  loadProgramAccounts,
  loadProgramModels,
  modelOptionsView,
  unlistedProgramModel,
  type AccountChoice,
  type GoodVibesClient,
  type ModelOptionsView,
  type ProgramChoice,
} from '@goodvibes/client-runtime';
import {
  acpSelection,
  findProgramModel,
  FIRST_ACCOUNT,
  holdsOnlyStarted,
  LEFT_TO_PROGRAM,
  PROGRAM_NAMES,
  REASONING_EFFORTS,
  THINKING_OPTION,
  type AutonomyLevel,
  type ProgramModels,
  type SessionRecord,
} from '@goodvibes/contracts';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';
import type { PickerItem } from './tui/palette.ts';

type Client = Pick<GoodVibesClient, 'call'>;
type AnsweredSession = Pick<SessionRecord, 'id' | 'driverId' | 'model' | 'options' | 'accountId'>;

const MODEL_ITEM = 'model:';
const ACCOUNT_ITEM = 'account:';
const OPTION_ITEM = 'option:';
const NOTE_ITEM = '__options-note';
const DEFAULT_ITEM = '__program-default';
export const OPTIONS_ITEM = '__model-options';
export const SIGN_IN_ITEM = '__program-sign-in';
export const REFRESH_ITEM = '__program-refresh';

/** The outside program that answers a session; undefined for GoodVibes' own agent. */
export function programOf(session: Pick<SessionRecord, 'driverId' | 'model' | 'accountId'>): ProgramChoice | undefined {
  if (session.driverId === 'native') return undefined;
  return {
    driverId: session.driverId,
    ...(session.driverId === 'acp' ? { acpAgentId: acpSelection(session.model).acpAgentId } : {}),
    accountId: session.accountId ?? FIRST_ACCOUNT,
  };
}

/** The name of the program, or of the account where it has more than one. */
export function programTitle(program: ProgramChoice, accounts: readonly AccountChoice[] = []): string {
  const account = accounts.length > 1 ? accounts.find(({ account: { id } }) => id === program.accountId)?.account : undefined;
  return sanitizeDisplayText(account?.name ?? program.acpAgentId ?? PROGRAM_NAMES[program.driverId]);
}

/** The accounts a conversation can be with, as the service sent them or, before that, as it says now. */
export async function sessionAccounts(client: GoodVibesClient, session: SessionRecord): Promise<readonly AccountChoice[]> {
  const program = programOf(session);
  if (!program) return [];
  const state = client.getState();
  const accounts = state.programAccounts
    ?? await loadProgramAccounts((method, params, options) => client.call(method, params, options)).then((list) => list.accounts, () => undefined);
  const hasBegun = (state.olderMessagesBySession?.[session.id] ?? 0) > 0
    || (state.messagesBySession[session.id] ?? []).some((message) => !holdsOnlyStarted(message));
  return accountChoices(accounts, { ...program, projectId: session.projectId, hasBegun });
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
  session: AnsweredSession,
  list: ProgramModels | undefined,
  isAsking: boolean,
  loadError?: string,
  accounts: readonly AccountChoice[] = [],
): PickerItem[] {
  const name = programTitle(program, accounts);
  // What is set belongs to the account the conversation is with.
  const isCurrent = program.accountId === (session.accountId ?? FIRST_ACCOUNT);
  const model = isCurrent ? session.model : undefined;
  const options = isCurrent ? modelOptionsView({ list, conversation: session, programName: name }) : undefined;
  const current = list ? findProgramModel(list.models, model) : undefined;
  const unlisted = unlistedProgramModel(list, model);
  const problem = loadError ?? list?.problem?.message;
  const inUse = (isInUse: boolean): string => (isInUse ? ' ✓' : '');
  const accountItems = !hasAccountChoice(accounts) ? [] : accounts.map(({ account, mark, blocked, note }): PickerItem => ({
    id: `${ACCOUNT_ITEM}${account.id}`,
    label: `${sanitizeDisplayText(`${mark ? `${mark}  ` : ''}${account.name}`)}${inUse(account.id === program.accountId)}`,
    category: 'Account',
    ...(blocked ?? note ? { detail: sanitizeDisplayText(blocked ?? note ?? '') } : {}),
  }));
  if (accounts.some(({ account, blocked }) => blocked && account.id === program.accountId)) return accountItems;
  return [
    ...accountItems,
    ...(list?.problem?.canSignIn ? [{ id: SIGN_IN_ITEM, label: `Sign in to ${name}`, category: name, detail: sanitizeDisplayText(problem ?? '') }] : []),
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
    { id: DEFAULT_ITEM, label: `${name}'s own default${inUse(isCurrent && !acpSelection(model).model)}`, category: name },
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

/** The account a picker item stands for. */
export function pickedAccount(item: PickerItem): string | undefined {
  return item.id.startsWith(ACCOUNT_ITEM) ? item.id.slice(ACCOUNT_ITEM.length) : undefined;
}

/**
 * Sets a session's model and keeps it for new sessions with the same program. GoodVibes' own agent keeps
 * its model apart from those of the programs. Without a model, the default of whoever answers runs. Gives a
 * line on what was set for the earlier model and the new one does not have.
 */
export async function setSessionModel(
  client: Client,
  session: AnsweredSession,
  model: string | undefined,
  accountId = session.accountId ?? FIRST_ACCOUNT,
): Promise<string | undefined> {
  const program = programOf(session);
  if (!program) {
    await client.call('session.update', { sessionId: session.id, model: model ?? null });
    await client.call('settings.set', { key: 'model.default', value: model ?? null });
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
    { ...program, accountId, ...(named.acpAgentId ? { acpAgentId: named.acpAgentId } : {}) },
    named.model,
    program.accountId,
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
  const list = await lastProgramModels((method, params, options) => client.call(method, params, options), program);
  return modelOptionsView({ list, conversation: session, programName: programTitle(program), autonomyLevel });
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
  return { ...session, options: [...(options ?? [])] };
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
  if (!programOf(session)) return REASONING_EFFORTS.map((level) => ({ id: level, label: level, category: 'Effort' }));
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
  else await client.call('settings.set', { key: 'model.reasoningEffort', value: level });
}
