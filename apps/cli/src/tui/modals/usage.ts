/** How the usage history looks in the terminal. */
import {
  draftedUsagePrice, inColourOrder, isSameUsageRequest, usageAmount, usageColour, usageCostRemark, usageCount, usageDate, usageGaps, usageKinds,
  usageListedPrice, usageMachineLine, usageMeasureName, usageModelFacts, usageModelName, usageOfModel, usageProgramWords, usageShare,
  usageSlotName, usageSourceWords, usageSpeeds, usageText, usageTotals, usageUnpricedRemark, USAGE_PRICE_WAY_NAMES, USAGE_RATE_FIELDS,
  type JoinedUsage, type KnownUsagePrices, type UsageFact, type UsageMachine, type UsageMachineState, type UsageMeasure, type UsagePart,
  type UsagePriceDraft, type UsagePriceWay, type UsageSaving, type UsageSlotSum, type UsageView,
} from '@goodvibes/client-runtime/usage-history';
import { USAGE_PERIOD_NAMES, USAGE_PERIODS, type UsageFigures, type UsagePeriod, type UsageRequest } from '@goodvibes/contracts/usage';
import type { SurfaceLayer } from '../cell-grid.ts';
import {
  beginModal, clipText, drawList, drawTabs, finishModal, fitModalPresetHeight, inset, resolveKitTokens, scrollCountText, wrapLines,
  type KitHint, type KitInset, type KitRow, type ModalFrame, type SurfaceCanvas,
} from '../surface-kit.ts';
import type { TuiThemeTokens } from '../themes.ts';
import { cursorIn } from '../typed-line.ts';
import { getDisplayWidth } from '../width.ts';
import { sanitizeModalInput } from './layout.ts';

export const USAGE_TABLES = ['totals', 'programs', 'models', 'slots', 'projects', 'conversations', 'sources', 'machines'] as const;

export type UsageTable = (typeof USAGE_TABLES)[number];

/** What the user looks at. */
export interface UsageChoice {
  readonly measure: UsageMeasure;
  readonly period: UsagePeriod;
  readonly table: UsageTable;
  readonly hiddenPrograms: readonly string[];
  readonly hiddenMachines: readonly string[];
}

/** The price of a model while it is being written. */
export interface UsagePriceForm {
  readonly model: string;
  /** Missing until the machines have answered. */
  readonly known?: KnownUsagePrices | undefined;
  readonly draft: UsagePriceDraft;
  /** The id of the field that is being changed. */
  readonly field: string;
  /** The machines it is to be saved on. */
  readonly chosen: ReadonlySet<string>;
  readonly saving?: UsageSaving | undefined;
  readonly isSaving: boolean;
}

export interface UsageScreen {
  choice: UsageChoice;
  machines: readonly UsageMachine[];
  states: readonly UsageMachineState[];
  request: UsageRequest;
  usage: JoinedUsage | undefined;
  view: UsageView | undefined;
  /** The model whose details are shown. */
  model: string | undefined;
  price: UsagePriceForm | undefined;
  selectedIndex: number;
  notice: string | undefined;
}

interface UsageDetail {
  readonly text: string;
  /** Stands at the right. */
  readonly value?: string | undefined;
  readonly tone?: 'strong' | 'muted' | 'warning' | undefined;
  /** Its colour stands before the text. */
  readonly program?: string | undefined;
}

/** A row of a table, and everything there is to say of it. */
export interface UsageLine {
  readonly id: string;
  readonly isHeader?: boolean | undefined;
  readonly name: string;
  readonly beside?: string | undefined;
  readonly amount?: string | undefined;
  readonly share?: string | undefined;
  /** Parts of the whole width, one after the other; each in the colour of its program. */
  readonly bar?: ReadonlyArray<{ readonly part: number; readonly program?: string | undefined }> | undefined;
  readonly details: readonly UsageDetail[];
  readonly program?: string | undefined;
  readonly machine?: string | undefined;
  readonly isHidden?: boolean | undefined;
  readonly model?: string | undefined;
  readonly isLeftOut?: boolean | undefined;
  /** The conversation it opens. */
  readonly opens?: { readonly sessionId: string; readonly machineId: string } | undefined;
}

const factDetails = (facts: readonly UsageFact[]): UsageDetail[] => facts.flatMap(({ name, value, remark }): UsageDetail[] => [
  { text: name, value },
  ...(remark ? [{ text: remark, tone: 'muted' as const }] : []),
]);

function figureDetails(figures: UsageFigures): UsageDetail[] {
  const unpriced = usageUnpricedRemark(figures);
  return [
    { text: 'Cost', value: usageText('cost', figures) },
    { text: 'Requests', value: figures.requests.toLocaleString() },
    ...factDetails(usageTotals(figures)),
    ...(unpriced ? [{ text: unpriced, tone: 'warning' as const }] : []),
  ];
}

const title = (text: string): UsageDetail => ({ text, tone: 'strong' });

function partLines(header: string, parts: readonly UsagePart[], details: readonly UsageDetail[]): UsageLine[] {
  const whole = parts.reduce((sum, { amount }) => sum + amount, 0);
  if (parts.length === 0) return [];
  return [
    { id: `header:${header}`, isHeader: true, name: header, details: [] },
    ...parts.map(({ name, amount, text, remark }): UsageLine => ({
      id: `${header}:${name}`, name, amount: text, share: usageShare(amount, whole), bar: [{ part: whole > 0 ? amount / whole : 0 }],
      details: remark ? [{ text: `${name}: ${remark}` }, { text: '' }, ...details] : details,
    })),
  ];
}

/** Every day or hour, the latest first, also those in which nothing was used. */
function slotLines(slots: readonly UsageSlotSum[], measure: UsageMeasure, { request, names }: JoinedUsage): UsageLine[] {
  const top = Math.max(0, ...slots.map(({ figures }) => usageAmount(measure, figures)));
  return [...slots].reverse().map(({ at, figures, byProgram }): UsageLine => {
    const programs = inColourOrder([...byProgram].map(([program, used]) => ({ program, used })));
    return {
      id: `slot:${at}`,
      name: usageSlotName(at, request, true),
      amount: byProgram.size > 0 ? usageText(measure, figures) : '-',
      bar: programs.map(({ program, used }) => ({ program, part: top > 0 ? usageAmount(measure, used) / top : 0 })),
      details: [
        title(usageSlotName(at, request, true)),
        ...(byProgram.size === 0 ? [{ text: 'Nothing was used.' }] : [
          ...programs.map(({ program, used }) => ({ text: names.get(program) ?? program, value: usageText(measure, used), program })),
          { text: '' },
          ...figureDetails(figures),
        ]),
      ],
    };
  });
}

/** What is to be read of one model. */
function modelLines(model: string, { choice: { measure }, view }: UsageScreen, usage: JoinedUsage, hidden: ReadonlySet<string>): UsageLine[] {
  const { figures, speeds, slots } = usageOfModel(usage, model, hidden);
  const used = view?.models.find((known) => known.model === model)?.programs ?? [];
  const unpriced = usageUnpricedRemark(figures);
  const details = [
    title(usageModelName(model)),
    { text: `Used by ${used.map((program) => usage.names.get(program) ?? program).join(', ')}`, tone: 'muted' as const },
    { text: '' },
    ...factDetails(usageModelFacts(figures, view?.total ?? figures)),
    ...(unpriced ? [{ text: unpriced, tone: 'warning' as const }] : []),
  ];
  return [
    ...partLines('By kind', usageKinds(measure, figures), details),
    ...partLines('By speed', usageSpeeds(measure, speeds), details),
    { id: 'header:slots', isHeader: true, name: usage.request.by === 'hour' ? 'By hour' : 'By day', details: [] },
    ...slotLines(slots, measure, usage).map((line) => ({ ...line, details })),
  ];
}

function sourceLines({ sources, countedOnce, names, leftOutModels, request }: JoinedUsage): UsageLine[] {
  const isOneMachine = new Set(sources.map(({ machineId }) => machineId)).size < 2;
  return [
    ...sources.map((source): UsageLine => {
      const { records, state, since } = usageSourceWords(source, request.timeZone);
      return {
        id: `source:${source.machineId} ${source.program}`,
        name: source.name, beside: isOneMachine ? undefined : source.machine, amount: state,
        details: [
          title(isOneMachine ? source.name : `${source.name} on ${source.machine}`),
          { text: 'Records', value: state },
          ...records.map((record) => ({ text: record, tone: 'muted' as const })),
          { text: 'Complete since', value: since },
          ...usageGaps([source], request).map((text) => ({ text, tone: 'warning' as const })),
          ...(countedOnce.includes(source.program)
            ? [{ text: `Several machines read the same records of ${names.get(source.program) ?? source.program}. They are counted once.` }] : []),
        ],
      };
    }),
    ...(leftOutModels.length > 0 ? [{ id: 'header:left', isHeader: true, name: 'Models left out of all figures', details: [] }] : []),
    ...leftOutModels.map((model): UsageLine => ({
      id: `left:${model}`, name: model, model, isLeftOut: true, details: [title(model), { text: 'It is left out of all figures.' }],
    })),
  ];
}

/** The rows of what is open. */
export function usageLines(screen: UsageScreen): readonly UsageLine[] {
  const { choice, usage, view, machines, states, model } = screen;
  const { measure, table } = choice;
  if (model !== undefined) return usage ? modelLines(model, screen, usage, new Set(choice.hiddenPrograms)) : [];
  if (table === 'machines') {
    return machines.map(({ id, name }): UsageLine => {
      const isHidden = choice.hiddenMachines.includes(id);
      const state = states.find((known) => known.id === id);
      const words = isHidden ? 'left out here' : state ? usageMachineLine(state) : '';
      return { id: `machine:${id}`, name, beside: words, machine: id, isHidden, details: [title(name), { text: words }] };
    });
  }
  if (!usage || !view) return [];
  if (table === 'sources') return sourceLines(usage);
  if (table === 'programs') {
    const whole = usageAmount(measure, view.total);
    return view.programs.map((sum): UsageLine => {
      const { program, name, figures, isHidden, isCounted } = sum;
      const { amount, beside } = usageProgramWords(measure, sum);
      const used = usageAmount(measure, figures);
      const isShown = isCounted && !isHidden;
      return {
        id: `program:${program}`, name, beside, amount, program, isHidden,
        ...(isShown ? { share: usageShare(used, whole), bar: [{ program, part: whole > 0 ? used / whole : 0 }] } : {}),
        details: [
          title(name),
          ...(isCounted ? [{ text: 'Conversations', value: sum.conversations.toLocaleString() }, ...figureDetails(figures)] : []),
          ...usageGaps(usage.sources.filter((source) => source.program === program), usage.request).map((text) => ({ text, tone: 'warning' as const })),
        ],
      };
    });
  }
  if (view.total.requests === 0) return [];

  const whole = usageAmount(measure, view.total);
  const amounts = (figures: UsageFigures): Pick<UsageLine, 'amount' | 'share' | 'bar'> => ({
    amount: usageText(measure, figures),
    share: usageShare(usageAmount(measure, figures), whole),
    bar: [{ part: whole > 0 ? usageAmount(measure, figures) / whole : 0 }],
  });
  switch (table) {
    case 'totals': {
      const details = [title('In the whole period'), ...figureDetails(view.total)];
      return [
        ...partLines('By kind', usageKinds(measure, view.total), details),
        ...partLines('By speed', usageSpeeds(measure, view.speeds), details),
      ];
    }
    case 'models':
      return view.models.map(({ model: name, programs, figures }): UsageLine => ({
        id: `model:${name}`, name: usageModelName(name), model: name, ...amounts(figures),
        beside: programs.map((program) => usage.names.get(program) ?? program).join(', '),
        details: [title(usageModelName(name)), ...figureDetails(figures)],
      }));
    case 'slots':
      return slotLines(view.slots, measure, usage);
    case 'projects':
      return view.projects.map(({ key, name, folders, conversations, figures }): UsageLine => ({
        id: `project:${key}`, name: name ?? 'No folder named', beside: folders.length > 1 ? `${folders.length} folders` : folders[0], ...amounts(figures),
        details: [
          title(name ?? 'No folder named'),
          ...folders.map((text) => ({ text, tone: 'muted' as const })),
          { text: 'Conversations', value: conversations.toLocaleString() },
          ...figureDetails(figures),
        ],
      }));
    case 'conversations':
      return view.conversations.map(({ id, sessionId, name, program, folder, lastAt, machineId, figures }): UsageLine => ({
        id: `conversation:${machineId} ${program} ${id}`, name, ...amounts(figures),
        beside: `${usage.names.get(program) ?? program}, ${usageDate(lastAt, usage.request.timeZone)}`,
        ...(sessionId ? { opens: { sessionId, machineId } } : {}),
        details: [
          title(name),
          { text: `${usage.names.get(program) ?? program}, ${new Date(lastAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`, tone: 'muted' },
          ...(folder ? [{ text: folder, tone: 'muted' as const }] : []),
          ...figureDetails(figures),
        ],
      }));
  }
}

/** The rows that can be chosen. */
export const usageItems = (screen: UsageScreen): readonly UsageLine[] => usageLines(screen).filter(({ isHeader }) => !isHeader);

export function selectedUsageLine(screen: UsageScreen, lines = usageLines(screen)): UsageLine | undefined {
  const items = lines.filter(({ isHeader }) => !isHeader);
  return items[Math.max(0, Math.min(items.length - 1, screen.selectedIndex))];
}

/** The tables there are something to choose between. */
export function shownUsageTables({ machines }: UsageScreen): readonly UsageTable[] {
  return USAGE_TABLES.filter((table) => table !== 'machines' || machines.length > 1);
}

export interface UsagePriceField {
  readonly id: string;
  /** `choice`: left and right go through the models. */
  readonly kind: 'choice' | 'way' | 'text' | 'machine' | 'save';
  readonly name: string;
  readonly value?: string | undefined;
}

export function usagePriceFields({ model, draft, chosen, saving, isSaving }: UsagePriceForm, machines: readonly UsageMachine[]): readonly UsagePriceField[] {
  const way = (id: UsagePriceWay): UsagePriceField => ({ id: `way:${id}`, kind: 'way', name: `${draft.way === id ? '●' : '○'} ${USAGE_PRICE_WAY_NAMES[id]}` });
  const hasFailed = [...saving?.values() ?? []].some((error) => error !== undefined);
  return [
    { id: 'model', kind: 'choice', name: 'Model', value: model || 'Choose a model' },
    way('list'),
    way('rates'),
    ...(draft.way === 'rates' ? USAGE_RATE_FIELDS.map(({ key, name, isNeeded }): UsagePriceField => ({
      id: `rate:${key}`, kind: 'text', name: `  ${name}`, value: draft.rates[key] || (isNeeded ? '' : 'like input'),
    })) : []),
    way('sameAs'),
    ...(draft.way === 'sameAs' ? [{ id: 'sameAs', kind: 'text' as const, name: '  Name of the other model', value: draft.sameAs }] : []),
    ...(machines.length > 1 ? machines.map(({ id, name, isReachable }): UsagePriceField => ({
      id: `on:${id}`, kind: 'machine', name: `${chosen.has(id) ? '■' : '□'} Save it on ${name}`,
      value: !isReachable ? 'no connection' : saving?.has(id) ? saving.get(id) === undefined ? 'saved' : 'not saved' : undefined,
    })) : []),
    { id: 'save', kind: 'save', name: isSaving ? 'Saving…' : hasFailed ? 'Try again' : 'Save' },
  ];
}

const DARK_COLOURS = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'];
const LIGHT_COLOURS = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'];

interface Paint {
  readonly cols: number;
  readonly rows: number;
  readonly isLight: boolean;
  readonly tokens?: TuiThemeTokens | undefined;
}

export function buildUsageModal(screen: UsageScreen, paint: Paint): SurfaceLayer {
  return screen.price ? buildPriceForm(screen, screen.price, paint) : buildTables(screen, paint);
}

/** Rows of pills, each group together; a pill that has no room begins a new row. Gives the row below them. */
function drawPills(
  canvas: SurfaceCanvas, y: number, l: number, r: number,
  groups: ReadonlyArray<ReadonlyArray<{ readonly id: string; readonly label: string; readonly active: boolean }>>,
): number {
  let x = l;
  let row = y;
  for (const group of groups) {
    if (x > l) x += 2;
    for (const pill of group) {
      if (x > l && x + getDisplayWidth(pill.label) + 2 > r + 1) {
        x = l;
        row += 1;
      }
      x = drawTabs(canvas, x, row, [pill], r);
    }
  }
  return row + 1;
}

function drawDetails(
  canvas: SurfaceCanvas, { l, r, top, bottom, bg }: KitInset, details: readonly UsageDetail[], colourOf?: (program: string) => string,
): void {
  const { tokens: t } = canvas;
  const width = r - l + 1;
  let y = top;
  for (const { text, value, tone, program } of details) {
    const fg = tone === 'warning' ? t.warning : tone === 'muted' ? t.textMuted : t.text;
    if (value !== undefined) {
      if (y > bottom) return;
      const x = program !== undefined && colourOf ? canvas.put(l, y, '■ ', { fg: colourOf(program), bg }) : l;
      const end = canvas.put(x, y, clipText(sanitizeModalInput(text), r - x + 1), { fg: t.textMuted, bg });
      const shown = clipText(sanitizeModalInput(value), width);
      // What has no room beside its name goes below it.
      if (end + 1 + getDisplayWidth(shown) > r + 1) y += 1;
      if (y > bottom) return;
      canvas.right(r, y, shown, { fg: t.text, bg, bold: true });
      y += 1;
      continue;
    }
    for (const line of wrapLines(sanitizeModalInput(text), width)) {
      if (y > bottom) return;
      canvas.put(l, y, line, { fg, bg, bold: tone === 'strong' });
      y += 1;
    }
  }
}

function drawLines(
  { canvas, tokens: t }: ModalFrame,
  lines: readonly UsageLine[],
  selected: UsageLine | undefined,
  area: { readonly top: number; readonly bottom: number; readonly x0: number; readonly x1: number },
  colourOf: (program: string) => string,
): string {
  const { top, bottom, x0, x1 } = area;
  const room = Math.max(0, bottom - top + 1);
  const at = selected ? lines.indexOf(selected) : 0;
  const start = Math.max(0, Math.min(lines.length - room, at - Math.floor(room / 2)));
  const shown = lines.slice(start, start + room);

  const widest = (texts: ReadonlyArray<string | undefined>): number => Math.max(0, ...texts.map((text) => getDisplayWidth(text ?? '')));
  const amountWidth = widest(lines.map(({ amount }) => amount));
  const shareWidth = widest(lines.map(({ share }) => share));
  const free = x1 - x0 + 1 - amountWidth - shareWidth;
  const barWidth = free < 36 || !lines.some(({ bar }) => bar) ? 0 : Math.floor(free * (lines.some(({ beside }) => beside) ? 0.25 : 0.45));

  drawList(canvas, {
    top, bottom, x0, x1,
    rows: shown.map((line, index): KitRow => line.isHeader ? { header: line.name, headerAsWritten: true } : {
      label: sanitizeModalInput(line.name),
      desc: line.beside ? sanitizeModalInput(line.beside) : undefined,
      right: [
        ' '.repeat(barWidth), (line.amount ?? '').padStart(amountWidth), ...(shareWidth > 0 ? [(line.share ?? '').padStart(shareWidth)] : []),
      ].join(' '),
      rightFg: t.text,
      selected: line === selected,
      muted: line.isHidden === true,
      ...(line.program !== undefined || line.machine !== undefined
        ? { mark: line.isHidden ? '□' : '■', markFg: line.program !== undefined ? colourOf(line.program) : t.brand } : {}),
      hitId: `usage-row:${lines.slice(0, start + index).filter(({ isHeader }) => !isHeader).length}`,
    }),
  });
  if (barWidth > 0) {
    const barX = x1 + 1 - (barWidth + 1 + amountWidth + (shareWidth > 0 ? shareWidth + 1 : 0));
    shown.forEach((line, index) => {
      let whole = 0;
      let x = 0;
      for (const { part, program } of line.bar ?? []) {
        whole += part;
        const end = Math.round(whole * barWidth);
        const fg = line === selected ? t.selectedListItemText : program !== undefined ? colourOf(program) : t.textMuted;
        // Little is still something.
        canvas.put(barX + x, top + index, whole > 0 && end === 0 ? '▏' : '█'.repeat(end - x), { fg });
        x = end;
      }
    });
  }
  const items = (some: readonly UsageLine[]): number => some.filter(({ isHeader }) => !isHeader).length;
  return scrollCountText(items(lines.slice(0, start)), items(lines.slice(start + room)));
}

const TABLE_NAMES: Readonly<Record<Exclude<UsageTable, 'slots'>, string>> = {
  totals: 'Totals', programs: 'Programs', models: 'Models', projects: 'Projects', conversations: 'Conversations', sources: 'Sources', machines: 'Machines',
};

function tableHints(screen: UsageScreen, line: UsageLine | undefined): readonly KitHint[] {
  const { choice: { measure }, model } = screen;
  const priced = model !== undefined ? model : line?.isLeftOut ? undefined : line?.model;
  return [
    ...(model === undefined ? [['tab', 'table'] as const] : []),
    ['c', measure === 'cost' ? 'tokens' : 'cost'],
    ['d', 'period'],
    ...(line?.program !== undefined || line?.machine !== undefined ? [['space', line.isHidden ? 'count again' : 'leave out here'] as const] : []),
    ...(model === undefined && line?.model !== undefined && !line.isLeftOut ? [['⏎', 'details'] as const] : []),
    ...(line?.opens ? [['⏎', 'open'] as const] : []),
    ...(priced ? [['p', 'price'] as const, ['x', 'leave out everywhere'] as const] : [['p', 'prices'] as const]),
    ...(line?.isLeftOut ? [['x', 'count again'] as const] : []),
    ['r', 'read again'],
    ['esc', model === undefined ? 'close' : 'back'],
  ];
}

function buildTables(screen: UsageScreen, { cols, rows, isLight, tokens: given }: Paint): SurfaceLayer {
  const t = resolveKitTokens(given, isLight);
  const { choice, states, machines, request, usage, view, model, notice } = screen;
  const { measure, period, table } = choice;
  const lines = usageLines(screen);
  const selected = selectedUsageLine(screen, lines);
  const [only] = states;
  const unfinished = states.filter(({ status }) => status !== 'done');
  const frame = beginModal(cols, rows, {
    title: 'Usage',
    crumbs: model === undefined ? [] : [sanitizeModalInput(usageModelName(model))],
    sub: states.length > 1 ? `${states.length} machines` : only ? usageMachineLine(only) : undefined,
    hints: tableHints(screen, selected),
    height: fitModalPresetHeight(rows, 'workspace'),
    center: true,
    tokens: t,
    isLight,
  });
  const { canvas, l, r, top } = frame;
  const width = r - l + 1;
  const isTall = frame.bottom - top >= 20;
  const bottom = notice ? frame.bottom - 1 : frame.bottom;
  const say = (y: number, text: string, fg: string, most: number): number => {
    const wrapped = wrapLines(sanitizeModalInput(text), width);
    const shown = wrapped.length > most ? [...wrapped.slice(0, most - 1), wrapped.slice(most - 1).join(' ')] : wrapped;
    shown.forEach((line, index) => canvas.put(l, y + index, clipText(line, width), { fg }));
    return y + shown.length;
  };

  let y = drawPills(canvas, top, l, r, [
    (['cost', 'tokens'] as const).map((id) => ({ id: `measure:${id}`, label: id === 'cost' ? 'Cost' : 'Tokens', active: id === measure })),
    USAGE_PERIODS.map((id) => ({ id: `period:${id}`, label: width < 58 ? id : USAGE_PERIOD_NAMES[id], active: id === period })),
  ]);
  if (isTall) y += 1;

  if (states.length > 1) {
    const shown = unfinished.slice(0, isTall ? 3 : 1);
    for (const state of shown) y = say(y, `${state.name}: ${usageMachineLine(state)}`, t.textMuted, 1);
    if (unfinished.length > shown.length) y = say(y, `${unfinished.length - shown.length} more machines are not ready; see Machines.`, t.textMuted, 1);
  }
  if (machines.length > 0 && states.length === 0) y = say(y, 'No machine is chosen.', t.text, 1);

  const isOld = usage !== undefined && !isSameUsageRequest(usage.request, request);
  if (usage && view) {
    const total = model === undefined ? view.total : usageOfModel(usage, model, new Set(choice.hiddenPrograms)).figures;
    const x = canvas.put(l, y, usageText(measure, total), { fg: isOld ? t.textFaint : t.text, bold: true });
    const counts = [...(model === undefined ? [usageCount(view.conversationCount, 'conversation')] : []), usageCount(total.requests, 'request')];
    const words = isOld ? `Asking for ${USAGE_PERIOD_NAMES[period]}. These are the figures of before.`
      : total.requests === 0 ? `Nothing was used in ${USAGE_PERIOD_NAMES[period]}.`
        : `${usageMeasureName(measure, total)} in ${USAGE_PERIOD_NAMES[period]}, ${counts.join(', ')}`;
    canvas.put(x + 2, y, clipText(words, r - x - 1), { fg: t.textMuted });
    y += 1;
    const cost = measure === 'cost' ? usageCostRemark(total) : undefined;
    if (cost) y = say(y, cost, t.textMuted, isTall ? 2 : 1);
    const unpriced = measure === 'cost' ? usageUnpricedRemark(total) : undefined;
    if (unpriced) y = say(y, `! ${unpriced}`, t.warning, isTall ? 2 : 1);
    const gaps = model === undefined && table !== 'sources' ? usageGaps(usage.sources, usage.request) : [];
    const shown = isTall ? gaps.slice(0, gaps.length > 2 ? 1 : 2) : [];
    for (const gap of shown) y = say(y, `! ${gap}`, t.warning, 1);
    if (gaps.length > shown.length) y = say(y, `! ${usageCount(gaps.length - shown.length, shown.length > 0 ? 'more remark' : 'remark')} under Sources.`, t.warning, 1);
  }
  if (isTall) y += 1;

  if (model === undefined) {
    y = drawPills(canvas, y, l, r, [shownUsageTables(screen).map((id) => ({
      id: `table:${id}`, label: id === 'slots' ? request.by === 'hour' ? 'Hours' : 'Days' : TABLE_NAMES[id], active: id === table,
    }))]);
    if (isTall) y += 1;
  }

  const colourOf = (program: string): string => {
    const colour = usageColour(program, view?.programs ?? []);
    return colour === undefined ? t.textMuted : (isLight ? LIGHT_COLOURS : DARK_COLOURS)[colour]!;
  };
  const room = bottom - y + 1;
  if (room > 0 && lines.length > 0) {
    const isWide = !canvas.compact && width >= 72;
    const below = isWide || room < 12 ? 0 : Math.min(10, Math.floor(room * 0.45));
    const x1 = isWide ? l + Math.floor(width * 0.6) : r;
    frame.hintRight = drawLines(frame, lines, selected, { top: y, bottom: below > 0 ? bottom - below - 1 : bottom, x0: l, x1 }, colourOf);
    if (selected && isWide && room >= 4) {
      drawDetails(canvas, inset(canvas, x1 + 4, y, r - x1 - 3, room), selected.details, colourOf);
    } else if (selected && below > 0) {
      drawDetails(canvas, inset(canvas, l, bottom - below + 1, width, below), selected.details, colourOf);
    }
  }
  if (notice) canvas.put(l, frame.bottom, clipText(sanitizeModalInput(notice), width), { fg: t.warning, bold: true });
  return finishModal(frame);
}

function buildPriceForm(screen: UsageScreen, form: UsagePriceForm, { cols, rows, isLight, tokens: given }: Paint): SurfaceLayer {
  const { machines } = screen;
  const t = resolveKitTokens(given, isLight);
  const { model, known, draft, field, saving } = form;
  const fields = usagePriceFields(form, machines);
  const frame = beginModal(cols, rows, {
    title: 'Price of a model',
    hints: [['↑↓', 'field'], ...(field === 'model' || field === 'sameAs' ? [['←→', 'model']] satisfies KitHint[] : []), ['⏎', 'choose'], ['ctrl+s', 'save'], ['esc', 'back']],
    height: fitModalPresetHeight(rows, 'workspace'),
    center: true,
    tokens: t,
    isLight,
  });
  const { canvas, l, r, top, bottom } = frame;
  const width = r - l + 1;
  const isWide = !canvas.compact && width >= 72;
  const drafted = draftedUsagePrice(draft, model);
  const failed = machines.filter(({ id }) => saving?.get(id) !== undefined);
  const others = known && draft.way === 'sameAs'
    ? known.models.filter((name) => name !== model && name.toLowerCase().includes(draft.sameAs.trim().toLowerCase())) : [];
  const details: UsageDetail[] = [
    ...(!known ? [{ text: 'Asking for the prices…', tone: 'muted' as const }]
      : model === '' ? [] : [title(model), { text: usageListedPrice(known, model), tone: 'muted' as const }]),
    ...(known && 'lacks' in drafted ? [{ text: '' }, { text: drafted.lacks }] : []),
    ...failed.map(({ id, name }) => ({ text: `Not saved on ${name}: ${saving?.get(id)}`, tone: 'warning' as const })),
    ...(others.length > 0 ? [{ text: '' }, title('Models'), ...others.map((text) => ({ text, tone: 'muted' as const }))] : []),
  ];
  const below = isWide ? 0 : Math.max(0, Math.min(8, bottom - top + 1 - fields.length - 1));
  const x1 = isWide ? l + Math.floor(width * 0.6) : r;
  const list = drawList(canvas, {
    top, bottom: below > 3 ? bottom - below - 1 : bottom, x0: l, x1,
    rows: fields.map(({ id, kind, name, value }): KitRow => {
      const isSelected = id === field;
      const typed = kind === 'text' && isSelected ? id === 'sameAs' ? draft.sameAs : draft.rates[id.slice(5) as keyof UsagePriceDraft['rates']] : undefined;
      const shown = kind === 'choice' ? `◀ ${value} ▶` : value;
      return {
        label: sanitizeModalInput(name), right: shown === undefined ? undefined : sanitizeModalInput(shown), rightFg: t.text,
        ...(typed === undefined ? {} : { typed: { text: typed, cursor: cursorIn(screen, typed) } }),
        selected: isSelected, bold: kind === 'save', hitId: `usage-field:${id}`,
      };
    }),
  });
  frame.hintRight = scrollCountText(list.above, list.below);
  if (isWide) drawDetails(canvas, inset(canvas, x1 + 4, top, r - x1 - 3, bottom - top + 1), details);
  else if (below > 3) drawDetails(canvas, inset(canvas, l, bottom - below + 1, width, below), details);
  return finishModal(frame);
}
