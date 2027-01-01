/** The usage history of the terminal: what it asks for, and what its keys and clicks do. */
import { join } from 'node:path';
import { whyNotDone } from '@goodvibes/client-runtime';
import {
  countUsageModel, draftedUsagePrice, joinUsage, lacksUsagePrices, loadUsagePrices, NO_USAGE_PRICES, saveUsagePrice, usagePriceDraft,
  usageView, type UsageMachine, type UsagePriceDraft, type UsagePriceWay, type UsageSaving,
} from '@goodvibes/client-runtime/usage-history';
import { usagePeriod, USAGE_PERIODS, type UsagePeriod } from '@goodvibes/contracts/usage';
import { readRegularPrivateFile, writePrivateJsonAtomic } from '../private-state-file.ts';
import { terminalTimeZone } from '../usage-text.ts';
import { sanitizeDisplayText } from './ansi-sanitize.ts';
import { enterSwitchedHost } from './modal-keys/hosts.ts';
import type { ModalKeyEvent, ModalNav } from './modal-keys/loaders.ts';
import { saysAway } from './modals/notice.ts';
import {
  selectedUsageLine, shownUsageTables, usageItems, usagePriceFields, USAGE_TABLES,
  type UsageChoice, type UsagePriceField, type UsagePriceForm, type UsageTable,
} from './modals/usage.ts';
import { openChat } from './open-chat.ts';
import type { ActiveWorkspaceModal, TuiSessionActions, TuiSessionState } from './tui-state.ts';
import { pressedInLine } from './text-input-line.ts';

type UsageModal = Extract<ActiveWorkspaceModal, { kind: 'usage' }>;

const choiceFile = (dataDir: string): string => join(dataDir, 'usage-view.json');

/** What was looked at last, also in a terminal before this one. */
function storedChoice(dataDir: string): UsageChoice {
  let stored: Partial<Record<keyof UsageChoice, unknown>> = {};
  try {
    const parsed: unknown = JSON.parse(readRegularPrivateFile(choiceFile(dataDir)) ?? '{}');
    if (parsed && typeof parsed === 'object') stored = parsed;
  } catch {
    // Something else wrote there; the first choice holds again.
  }
  const names = (value: unknown): string[] => Array.isArray(value) ? value.filter((name): name is string => typeof name === 'string') : [];
  return {
    measure: stored.measure === 'tokens' ? 'tokens' : 'cost',
    period: USAGE_PERIODS.find((period) => period === stored.period) ?? '30d',
    table: USAGE_TABLES.find((table) => table === stored.table) ?? 'totals',
    hiddenPrograms: names(stored.hiddenPrograms),
    hiddenMachines: names(stored.hiddenMachines),
  };
}

export function machinesOf(tui: TuiSessionState): readonly UsageMachine[] {
  return tui.deps.usageMachines?.() ?? [{ id: 'local', name: 'GoodVibes', client: tui.client, isReachable: true }];
}

/** Asks for the machines there are by now, and hands them over when they are others or one of them sleeps or has come back. */
export function followMachines(tui: TuiSessionState, before: () => readonly UsageMachine[], take: (machines: readonly UsageMachine[]) => void): void {
  void tui.deps.listHosts?.().then(() => {
    const machines = machinesOf(tui);
    if (machineKey(machines) !== machineKey(before())) take(machines);
  }).catch(() => {});
}

export function openUsageScreen(tui: TuiSessionState, actions: TuiSessionActions, period?: UsagePeriod): void {
  const choice = { ...storedChoice(tui.dataDir), ...(period ? { period } : {}) };
  const screen: UsageModal = {
    kind: 'usage', change: 0, choice, machines: [], states: [], request: usagePeriod(choice.period, Date.now(), terminalTimeZone()),
    usage: undefined, view: undefined, model: undefined, price: undefined, selectedIndex: 0, notice: undefined,
  };
  tui.activeWorkspaceModal = screen;
  const stop = tui.usage.subscribe(() => {
    if (tui.activeWorkspaceModal === screen) {
      showStates(tui, screen);
      draw(actions, screen);
      return;
    }
    stop();
    if (tui.activeWorkspaceModal?.kind !== 'usage') tui.usage.close();
  });
  askAll(tui, actions, screen);
}

/** Asks the machines there are now. */
function askAll(tui: TuiSessionState, actions: TuiSessionActions, screen: UsageModal): void {
  screen.machines = machinesOf(tui);
  ask(tui, screen);
  readPrices(tui, actions, screen);
  followUsageMachines(tui, actions);
}

/** The cluster may say that a machine sleeps or has come back. */
export function followUsageMachines(tui: TuiSessionState, actions: TuiSessionActions): void {
  const screen = tui.activeWorkspaceModal;
  if (screen?.kind !== 'usage') return;
  followMachines(tui, () => screen.machines, (machines) => {
    if (tui.activeWorkspaceModal !== screen) return;
    screen.machines = machines;
    ask(tui, screen);
    readPrices(tui, actions, screen);
    draw(actions, screen);
  });
}

/** The connection is back: what could not be asked is asked now. */
export function refreshUsage(tui: TuiSessionState, actions: TuiSessionActions): void {
  const screen = tui.activeWorkspaceModal;
  if (screen?.kind !== 'usage') return;
  if (saysAway(screen.notice)) screen.notice = undefined;
  askAll(tui, actions, screen);
}

const machineKey = (machines: readonly UsageMachine[]): string => machines.map(({ id, name, isReachable }) => `${id} ${name} ${isReachable}`).join('\n');

function draw(actions: TuiSessionActions, screen: UsageModal): void {
  screen.change += 1;
  actions.renderNow();
}

/** Asks the machines for the period up to now, which makes them read once more. */
function ask(tui: TuiSessionState, screen: UsageModal): void {
  screen.request = usagePeriod(screen.choice.period, Date.now(), terminalTimeZone());
  tui.usage.show(screen.machines.filter(({ id }) => !screen.choice.hiddenMachines.includes(id)), screen.request);
}

/** Works out what the answers come to. The row that is chosen stays chosen when it moves. */
function showStates(tui: TuiSessionState, screen: UsageModal): void {
  const before = selectedUsageLine(screen)?.id;
  screen.states = tui.usage.states();
  screen.usage = joinUsage(screen.states, screen.request);
  screen.view = screen.usage && usageView(screen.usage, screen.choice.measure, new Set(screen.choice.hiddenPrograms));
  const now = usageItems(screen).findIndex(({ id }) => id === before);
  if (now >= 0 && screen.selectedIndex > 0) screen.selectedIndex = now;
}

function choose(tui: TuiSessionState, actions: TuiSessionActions, screen: UsageModal, changed: Partial<UsageChoice>): void {
  screen.choice = { ...screen.choice, ...changed };
  screen.notice = undefined;
  if (changed.table !== undefined) screen.selectedIndex = 0;
  try {
    writePrivateJsonAtomic(choiceFile(tui.dataDir), JSON.stringify(screen.choice), 'usage view');
  } catch (err) {
    screen.notice = `This choice is not kept: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (changed.period !== undefined || changed.hiddenMachines !== undefined) ask(tui, screen);
  else showStates(tui, screen);
  draw(actions, screen);
}

function nextOf<T>(all: readonly T[], one: T, step = 1): T {
  return all[(Math.max(0, all.indexOf(one)) + step + all.length) % all.length]!;
}

const toggled = (names: readonly string[], name: string): string[] => names.includes(name) ? names.filter((other) => other !== name) : [...names, name];

function wrongOnes(saving: UsageSaving): string | undefined {
  const wrong = [...saving.values()].filter((error) => error !== undefined);
  return wrong.length > 0 ? wrong.join('; ') : undefined;
}

/** Leaves a model out of all figures on every machine, or counts it again. */
function countModel(tui: TuiSessionState, actions: TuiSessionActions, screen: UsageModal, model: string, isCounted: boolean): void {
  const machines = screen.machines.filter(({ id, isReachable }) => isReachable && !screen.choice.hiddenMachines.includes(id));
  void countUsageModel(machines, model, isCounted).then((saving) => {
    if (tui.activeWorkspaceModal !== screen) return;
    const wrong = wrongOnes(saving);
    screen.notice = wrong ? `Not saved on every machine: ${wrong}`
      : isCounted ? `${model} counts again.` : `${model} is left out of all figures. Sources has it, to count it again.`;
    if (!wrong && !isCounted) screen.model = undefined;
    ask(tui, screen);
    draw(actions, screen);
  });
}

/** Another machine becomes the one the terminal works on, as it does from the list of hosts. */
function openConversation(
  tui: TuiSessionState, actions: TuiSessionActions, screen: UsageModal, name: string, opens: { readonly sessionId: string; readonly machineId: string },
): void {
  const { sessionId, machineId } = opens;
  const title = sanitizeDisplayText(name);
  const fail = (err: unknown): void => {
    if (tui.closed) return;
    const words = whyNotDone(`"${title}" could not be opened`, err);
    if (tui.activeWorkspaceModal === screen) screen.notice = words;
    else actions.setTransientStatus(words);
    draw(actions, screen);
  };
  const machine = screen.machines.find(({ id }) => id === machineId);
  const isHere = machine?.client === tui.client || tui.deps.getActiveHostSummary?.()?.id === machineId || screen.machines.length < 2;
  if (isHere) {
    actions.closeModal(null);
    void openChat(tui, actions, { id: sessionId, title: name });
    return;
  }
  const { switchHost } = tui.deps;
  if (!switchHost || tui.deps.sshActive) {
    fail(new Error(`it is on ${machine?.name ?? machineId}, and this terminal stays on its machine`));
    return;
  }
  screen.notice = `Going to ${machine?.name ?? machineId}…`;
  draw(actions, screen);
  void switchHost(machineId).then((result) => {
    if (tui.closed) return;
    actions.closeModal(null);
    enterSwitchedHost(tui, actions, result);
    void openChat(tui, actions, { id: sessionId, title: name });
  }).catch(fail);
}

export function handleUsageKey(tui: TuiSessionState, actions: TuiSessionActions, screen: UsageModal, ev: ModalKeyEvent, nav: ModalNav): void {
  if (screen.price) {
    handlePriceKey(tui, actions, screen, screen.price, ev, nav);
    return;
  }
  const { choice } = screen;
  const items = usageItems(screen);
  const line = selectedUsageLine(screen);
  const move = (index: number): void => {
    screen.selectedIndex = Math.max(0, Math.min(items.length - 1, index));
    screen.notice = undefined;
    draw(actions, screen);
  };
  if (nav === 'move-up') return move(screen.selectedIndex - 1);
  if (nav === 'move-down') return move(screen.selectedIndex + 1);
  if (ev.name === 'pageup') return move(screen.selectedIndex - 10);
  if (ev.name === 'pagedown') return move(screen.selectedIndex + 10);
  if (ev.name === 'home') return move(0);
  if (ev.name === 'end') return move(items.length - 1);
  if (screen.model === undefined && (ev.name === 'tab' || nav === 'move-left' || nav === 'move-right')) {
    const isBack = nav === 'move-left' || (ev.name === 'tab' && ev.shift === true);
    choose(tui, actions, screen, { table: nextOf(shownUsageTables(screen), choice.table, isBack ? -1 : 1) });
    return;
  }
  if (nav === 'choose') {
    if (screen.model !== undefined || !line) return;
    if (line.isLeftOut && line.model !== undefined) countModel(tui, actions, screen, line.model, true);
    else if (line.model !== undefined) {
      screen.model = line.model;
      screen.selectedIndex = 0;
      draw(actions, screen);
    } else if (line.opens) openConversation(tui, actions, screen, line.name, line.opens);
    else if (line.program !== undefined || line.machine !== undefined) toggleLine(tui, actions, screen);
    return;
  }
  if (ev.ctrl || ev.alt) return;
  if (ev.name === 'space' || ev.char === ' ') {
    toggleLine(tui, actions, screen);
    return;
  }
  const model = screen.model ?? line?.model;
  switch (ev.char) {
    case 'c':
      choose(tui, actions, screen, { measure: choice.measure === 'cost' ? 'tokens' : 'cost' });
      return;
    case 'd':
      choose(tui, actions, screen, { period: nextOf(USAGE_PERIODS, choice.period) });
      return;
    case 'r':
      screen.notice = undefined;
      askAll(tui, actions, screen);
      draw(actions, screen);
      return;
    case 'p':
      openPrice(tui, actions, screen, line?.isLeftOut ? '' : model ?? '');
      return;
    case 'x':
      if (model) countModel(tui, actions, screen, model, line?.isLeftOut === true);
      return;
  }
}

function toggleLine(tui: TuiSessionState, actions: TuiSessionActions, screen: UsageModal): void {
  const line = selectedUsageLine(screen);
  const { hiddenPrograms, hiddenMachines } = screen.choice;
  if (line?.program !== undefined) choose(tui, actions, screen, { hiddenPrograms: toggled(hiddenPrograms, line.program) });
  else if (line?.machine !== undefined) choose(tui, actions, screen, { hiddenMachines: toggled(hiddenMachines, line.machine) });
}

/** One step back; false when there is none and the screen closes. */
export function leaveUsagePart(actions: TuiSessionActions, screen: UsageModal): boolean {
  if (screen.price) screen.price = undefined;
  else if (screen.model !== undefined) {
    const { model } = screen;
    screen.model = undefined;
    screen.selectedIndex = Math.max(0, usageItems(screen).findIndex((line) => line.model === model));
  } else return false;
  screen.notice = undefined;
  draw(actions, screen);
  return true;
}

function openPrice(tui: TuiSessionState, actions: TuiSessionActions, screen: UsageModal, model: string): void {
  const draft = usagePriceDraft(NO_USAGE_PRICES, '');
  const form: UsagePriceForm = {
    model, draft, asRead: draft, field: model ? 'way:rates' : 'model', isSaving: false,
    chosen: new Set(screen.machines.filter(({ isReachable }) => isReachable).map(({ id }) => id)),
  };
  screen.price = form;
  draw(actions, screen);
  readPrices(tui, actions, screen);
}

/** Fills the open form with the prices that it lacks. What was typed there before stays, and so does a field that was gone to. */
function readPrices(tui: TuiSessionState, actions: TuiSessionActions, screen: UsageModal): void {
  if (!screen.price || !lacksUsagePrices(screen.price.known)) return;
  void loadUsagePrices(screen.machines, screen.price.known).then((known) => {
    if (tui.activeWorkspaceModal !== screen || !screen.price || !lacksUsagePrices(screen.price.known)) return;
    const { model, draft: now, asRead, field } = screen.price;
    if (now !== asRead) return changePrice(actions, screen, { known });
    const draft = usagePriceDraft(known, model);
    const isThere = usagePriceFields({ ...screen.price, draft }, screen.machines).some(({ id }) => id === field);
    changePrice(actions, screen, { known, draft, asRead: draft, ...(field === `way:${asRead.way}` || !isThere ? { field: `way:${draft.way}` } : {}) });
  });
}

function changePrice(actions: TuiSessionActions, screen: UsageModal, changed: Partial<UsagePriceForm>): void {
  if (!screen.price) return;
  screen.price = { ...screen.price, ...changed };
  draw(actions, screen);
}

function savePrice(tui: TuiSessionState, actions: TuiSessionActions, screen: UsageModal, form: UsagePriceForm): void {
  const { known, draft, model, chosen, saving, isSaving } = form;
  const drafted = draftedUsagePrice(draft, model);
  // With one machine nothing is asked about where it is saved
  const savedOn = screen.machines.length > 1 ? screen.machines.filter(({ id }) => chosen.has(id)) : screen.machines;
  if (!known || isSaving || 'lacks' in drafted || savedOn.length === 0) return;
  const failed = screen.machines.filter(({ id }) => saving?.get(id) !== undefined);
  changePrice(actions, screen, { isSaving: true });
  void saveUsagePrice(failed.length > 0 ? failed : savedOn, model, drafted.price).then((now) => {
    if (tui.activeWorkspaceModal !== screen) return;
    const together = new Map([...saving ?? [], ...now]);
    if (wrongOnes(together) === undefined) {
      screen.price = undefined;
      screen.notice = `The price of ${model} is saved.`;
    } else changePrice(actions, screen, { isSaving: false, saving: together });
    ask(tui, screen);
    draw(actions, screen);
  });
}

function handlePriceKey(
  tui: TuiSessionState, actions: TuiSessionActions, screen: UsageModal, form: UsagePriceForm, ev: ModalKeyEvent, nav: ModalNav,
): void {
  const { draft, known, model } = form;
  const fields = usagePriceFields(form, screen.machines);
  const field = fields.find(({ id }) => id === form.field) ?? fields[0]!;
  if (ev.ctrl && ev.name === 's') return savePrice(tui, actions, screen, form);
  if (nav === 'move-up' || nav === 'move-down' || ev.name === 'tab') {
    const isBack = nav === 'move-up' || (ev.name === 'tab' && ev.shift === true);
    return changePrice(actions, screen, { field: nextOf(fields, field, isBack ? -1 : 1).id });
  }
  const write = (text: (before: string) => string): void => {
    if (field.id === 'sameAs') return changePrice(actions, screen, { draft: { ...draft, sameAs: text(draft.sameAs) } });
    const rate = field.id.slice('rate:'.length) as keyof UsagePriceDraft['rates'];
    changePrice(actions, screen, { draft: { ...draft, rates: { ...draft.rates, [rate]: text(draft.rates[rate]) } } });
  };
  if ((nav === 'move-left' || nav === 'move-right') && !ev.ctrl && !ev.alt && !field.id.startsWith('rate:') && known && known.models.length > 0) {
    const step = nav === 'move-left' ? -1 : 1;
    if (field.kind === 'choice') {
      const next = model === '' ? known.models.at(step > 0 ? 0 : -1)! : nextOf(known.models, model, step);
      const asRead = usagePriceDraft(known, next);
      changePrice(actions, screen, { model: next, draft: asRead, asRead, saving: undefined });
    } else if (field.id === 'sameAs') {
      const others = known.models.filter((name) => name !== model);
      if (others.length > 0) write((before) => others.includes(before) ? nextOf(others, before, step) : others.find((name) => name.includes(before)) ?? others[0]!);
    }
    return;
  }
  const isSpace = ev.name === 'space' || ev.char === ' ';
  if (nav === 'choose' || (isSpace && field.kind !== 'text')) return usePriceField(tui, actions, screen, form, field);
  if (field.kind !== 'text') return;
  const press = pressedInLine(screen, ev);
  if (press) write(press);
}

function usePriceField(tui: TuiSessionState, actions: TuiSessionActions, screen: UsageModal, form: UsagePriceForm, field: UsagePriceField): void {
  if (field.kind === 'save') return savePrice(tui, actions, screen, form);
  if (field.kind === 'way') return changePrice(actions, screen, { field: field.id, draft: { ...form.draft, way: field.id.slice('way:'.length) as UsagePriceWay } });
  if (field.kind === 'machine') {
    const id = field.id.slice('on:'.length);
    const isReachable = screen.machines.some((machine) => machine.id === id && machine.isReachable);
    return changePrice(actions, screen, { field: field.id, ...(isReachable ? { chosen: new Set(toggled([...form.chosen], id)) } : {}) });
  }
  const fields = usagePriceFields(form, screen.machines);
  changePrice(actions, screen, { field: nextOf(fields, field).id });
}

/** A click on something of the screen; false when it was not on one of its targets. */
export function handleUsageHit(tui: TuiSessionState, actions: TuiSessionActions, hitId: string): boolean {
  const screen = tui.activeWorkspaceModal;
  if (screen?.kind !== 'usage') return false;
  const [kind, ...rest] = hitId.split(':');
  const id = rest.join(':');
  if (kind === 'usage-field' && screen.price) {
    const field = usagePriceFields(screen.price, screen.machines).find((known) => known.id === id);
    if (!field) return false;
    if (field.kind === 'choice' || field.kind === 'text') changePrice(actions, screen, { field: id });
    else usePriceField(tui, actions, screen, screen.price, field);
    return true;
  }
  if (kind === 'usage-row') {
    const isSecond = screen.selectedIndex === Number(id);
    screen.selectedIndex = Number(id);
    screen.notice = undefined;
    // The first click shows what there is to say of the row, the next one does what Enter does.
    if (isSecond) handleUsageKey(tui, actions, screen, { kind: 'key', name: 'return' }, 'choose');
    else draw(actions, screen);
    return true;
  }
  const [what, value] = rest;
  if (kind !== 'tab') return false;
  if (what === 'measure') choose(tui, actions, screen, { measure: value === 'tokens' ? 'tokens' : 'cost' });
  else if (what === 'period') choose(tui, actions, screen, { period: USAGE_PERIODS.find((period) => period === value) ?? '30d' });
  else if (what === 'table') choose(tui, actions, screen, { table: USAGE_TABLES.find((table): table is UsageTable => table === value) ?? 'totals' });
  else return false;
  return true;
}