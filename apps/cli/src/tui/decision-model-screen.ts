/**
 * The decision model as pages of the terminal app, opened from the settings: where it is, its key, what is
 * asked when it does not answer, and how well it decides. What is typed counts once Enter has saved it.
 */
import {
  anotherAddress,
  decisionDraft,
  decisionFallbacks,
  decisionTargetInput,
  loadDecisionModel,
  NEW_FALLBACK,
  saveDecisionModel,
  testDecisionModel,
  whyNotDone,
  whyNotLoaded,
  type DecisionChange,
  type TypedDecisionModel,
} from '@goodvibes/client-runtime';
import {
  DECISION_FORMAT_HELP,
  DECISION_FORMAT_NAMES,
  DECISION_FORMATS,
  decisionKeyOf,
  isAtServerOf,
  noDecisionKeyLine,
  type DecisionModelSettings,
  type DecisionTarget,
} from '@goodvibes/contracts';
import { DECISION_CHECKS_TITLE, openDecisionChecks } from './decision-check-screen.ts';
import type { SettingsModalEntry } from './modals.ts';
import { doneNotice, failedNotice } from './modals/notice.ts';
import { PagesScreen, stillDoing, type Row as PagesRow, type View as PagesView } from './pages.ts';
import { showThinkingLevel } from './thinking-level.ts';
import type { ActiveWorkspaceModal, TuiSessionActions, TuiSessionState } from './tui-state.ts';

/** One of the models: a number is the place of a fallback. */
type Spot = 'main' | 'lowStakes' | number;

interface FallbackPage {
  readonly at: 'fallback';
  index: number;
}

type DecisionPage =
  | { readonly at: 'main' }
  | { readonly at: 'lowStakes' }
  | FallbackPage
  | { readonly at: 'format'; readonly of: Spot }
  | { readonly at: 'remove'; readonly index: number };

/** What is done once a change was saved, and what is said then. `isStillHere`: the page it was made on is still shown, with nothing else being typed there. */
type Afterwards = (now: DecisionModelSettings, isStillHere: boolean) => string | undefined;

type SettingsScreen = Extract<ActiveWorkspaceModal, { kind: 'settings' }>;
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;

export const DECISION_MODEL_ENTRY = 'open:decision-model';

const nameOf = (spot: Spot): string => (spot === 'main' ? 'Decision model' : spot === 'lowStakes' ? 'Where little can go wrong' : `Fallback ${spot + 1}`);

function needsKey(settings: DecisionModelSettings, target: DecisionTarget): boolean {
  return isAtServerOf(target.address || settings.usual.address, settings.hosted) && decisionKeyOf(settings, target) === undefined;
}

function whereItIs(settings: DecisionModelSettings): string {
  const { main, usual } = settings;
  const address = main.address || usual.address;
  if (!main.address && needsKey(settings, main)) return 'not set';
  return URL.canParse(address) ? new URL(address).host : address;
}

/** Its row in the settings. */
export const decisionModelEntry = (settings: DecisionModelSettings | undefined): SettingsModalEntry => ({
  id: DECISION_MODEL_ENTRY,
  category: 'Autonomy',
  label: 'Decision Model',
  description: 'Decides at Medium and High what the agent may do without asking you. Its address, model, format, key and fallbacks, a test, and how well it decides.',
  kind: 'action',
  value: settings ? whereItIs(settings) : 'Open',
});

function showInSettings(screen: SettingsScreen, settings: DecisionModelSettings): void {
  const at = screen.entries.findIndex(({ id }) => id === DECISION_MODEL_ENTRY);
  if (at >= 0) screen.entries[at] = decisionModelEntry(settings);
}

class DecisionModelScreen extends PagesScreen<DecisionPage> {
  readonly name = 'Decision model';
  private settings: DecisionModelSettings | undefined;
  private problem: string | undefined;
  private isSaving = false;
  private lastRead = 0;

  constructor(
    tui: TuiSessionState,
    renderNow: () => void,
    /** Where Esc leads back to. */
    private readonly from: SettingsScreen,
  ) {
    super(tui, renderNow, { at: 'main' });
  }

  protected leave(): void {
    if (this.isOver()) return;
    if (this.settings) showInSettings(this.from, this.settings);
    this.tui.activeWorkspaceModal = this.from;
    showThinkingLevel(this.tui);
    this.renderNow();
  }

  async read(): Promise<void> {
    const at = ++this.lastRead;
    try {
      const settings = await loadDecisionModel(this.call);
      if (at !== this.lastRead) return;
      this.keepingRows(() => {
        this.settings = settings;
        this.problem = undefined;
      });
    } catch (err) {
      if (at !== this.lastRead) return;
      this.problem = whyNotDone('Its settings could not be loaded', whyNotLoaded(err));
      if (!this.isOver()) this.renderNow();
    }
  }

  private target(spot: Spot): DecisionTarget | undefined {
    if (!this.settings) return undefined;
    return spot === 'main' ? this.settings.main : spot === 'lowStakes' ? this.settings.lowStakes : this.settings.fallbacks[spot];
  }

  /** The line that is typed in stays open until the service has taken it. */
  private store(typed: TypedDecisionModel, then?: Afterwards): void {
    const { settings, screen: { path } } = this;
    if (!settings) return;
    const from = path.at(-1);
    const close = this.closeOnceTaken();
    if (this.isSaving) {
      this.say(stillDoing());
      return;
    }
    this.isSaving = true;
    // Looking up a name can take a while.
    this.say('Saving…');
    this.attempt(async () => {
      try {
        const now = await saveDecisionModel(this.call, settings, typed);
        this.lastRead += 1;
        this.settings = now;
        if (this.isOver()) return;
        close();
        this.say(doneNotice(['Saved.', then?.(now, path.at(-1) === from && !this.screen.editor)].filter(Boolean).join(' ')));
      } finally {
        this.isSaving = false;
      }
    });
  }

  private change(spot: Spot, change: DecisionChange, then?: Afterwards): void {
    if (!this.settings) return;
    this.store(
      typeof spot === 'number'
        ? { fallbacks: decisionFallbacks(this.settings, {}).map((one, index) => (index === spot ? { ...one, ...change } : one)) }
        : spot === 'main' ? { main: change } : { lowStakes: change },
      then,
    );
  }

  /** A field that is typed in; Enter with nothing changed closes it. */
  private ask(field: { readonly label: string; readonly help: string; readonly before: string; readonly isNeeded?: boolean }, save: (text: string) => void): void {
    const { label, help, before, isNeeded } = field;
    this.edit({
      label,
      help,
      before,
      problemOf: isNeeded ? (text) => (text.trim() ? undefined : `${label} is empty.`) : undefined,
      save: (_, typed) => {
        const text = typed.trim();
        if (text === before) this.screen.editor = undefined;
        else save(text);
      },
    });
  }

  private askAddress(spot: Spot, { usual }: DecisionModelSettings, before: DecisionTarget): void {
    this.ask({
      label: 'Address',
      help: spot === 'main'
        ? `On this computer, in your network or on the internet. Empty: ${usual.address}`
        : spot === 'lowStakes' ? 'Empty: the decision model is asked there too.' : 'Example: http://localhost:8080',
      before: before.address,
      isNeeded: typeof spot === 'number',
    }, (address) => this.change(spot, anotherAddress(before, address, spot === 'main' ? usual.address : ''), (_, isStillHere) => {
      if (isStillHere && !this.target(spot)) this.back();
      return undefined;
    }));
  }

  private askKey(spot: Spot, settings: DecisionModelSettings, target: DecisionTarget): void {
    const has = decisionKeyOf(settings, target);
    this.edit({
      label: 'Key',
      help: has === undefined
        ? noDecisionKeyLine(settings, target.address)
        : has.variable === undefined ? 'Stored encrypted. It is used instead of the one there is.' : `Now from ${has.variable}. A key you type is used instead.`,
      isHidden: true,
      before: '',
      save: (_, text) => {
        if (text.trim()) this.change(spot, { key: text.trim() });
        else this.screen.editor = undefined;
      },
    });
  }

  private addFallback(settings: DecisionModelSettings): void {
    this.ask({
      label: 'Address of the fallback',
      help: 'On this computer, in your network or on the internet. Example: http://localhost:8080',
      before: '',
    }, (address) => {
      const index = settings.fallbacks.length;
      this.store({ fallbacks: [...decisionFallbacks(settings, {}), decisionDraft({ ...NEW_FALLBACK, address })] }, (now, isStillHere) => {
        const added = now.fallbacks[index];
        const isWithoutKey = added !== undefined && needsKey(now, added);
        if (isStillHere) this.open({ at: 'fallback', index }, isWithoutKey ? this.targetRows(index, now, added).findIndex(({ id }) => id === 'key') : 0);
        return isWithoutKey ? noDecisionKeyLine(now, address) : undefined;
      });
    });
  }

  private move(page: FallbackPage, by: 1 | -1, settings: DecisionModelSettings): void {
    const { index } = page;
    const next = [...decisionFallbacks(settings, {})];
    next.splice(index + by, 0, ...next.splice(index, 1));
    this.store({ fallbacks: next }, () => {
      page.index = index + by;
      return `It is fallback ${page.index + 1} now.`;
    });
  }

  private test(spot: Spot, { main }: DecisionModelSettings, target: DecisionTarget): void {
    const { page } = this;
    const asked = JSON.stringify(target);
    this.say('Testing…');
    this.attemptHere(async () => {
      const model = target.model || (spot === 'lowStakes' ? main.model : '');
      const { works, message } = await testDecisionModel(this.call, decisionTargetInput(decisionDraft({ ...target, model })));
      // What came of it counts for what was asked, and stands where the test was started.
      if (this.page === page && JSON.stringify(this.target(spot)) === asked) this.say(works ? doneNotice(message) : failedNotice(message));
    });
  }

  private openChecks(): void {
    openDecisionChecks(this.tui, this.renderNow, () => {
      this.show();
      void this.read();
    });
  }

  private targetRows(spot: Spot, settings: DecisionModelSettings, target: DecisionTarget): readonly Row[] {
    const { main, usual } = settings;
    const usualModel = (spot === 'lowStakes' && main.model) || usual.model;
    const has = decisionKeyOf(settings, target);
    const isRemovable = has !== undefined && (has.variable === undefined || target.keyName !== undefined);
    return [
      { id: 'test', label: 'Test it', decides: true, run: () => this.test(spot, settings, target) },
      { id: 'address', label: 'Address', right: target.address || usual.address, run: () => this.askAddress(spot, settings, target) },
      {
        id: 'model',
        label: 'Model',
        right: target.model || usualModel,
        run: () => this.ask({ label: 'Model', help: `Its name as the server takes it. Empty: ${usualModel}`, before: target.model }, (model) => this.change(spot, { model })),
      },
      { id: 'format', label: 'Format', right: DECISION_FORMAT_NAMES[target.format], run: () => this.open({ at: 'format', of: spot }, DECISION_FORMATS.indexOf(target.format)) },
      {
        id: 'key',
        label: 'Key',
        right: has === undefined ? (needsKey(settings, target) ? 'missing' : 'none') : has.variable === undefined ? 'stored' : `from ${has.variable}`,
        run: () => this.askKey(spot, settings, target),
      },
      ...(isRemovable ? [{ id: 'no-key', label: 'Use it without a key', decides: true, run: () => this.change(spot, { isKeyRemoved: true }) }] : []),
    ];
  }

  private mainView(settings: DecisionModelSettings): View {
    const { fallbackReason, decisionModelFails } = this.tui.decisionModel;
    return {
      title: '',
      lines: [
        ...(this.problem ? [{ text: this.problem, isWarning: true }] : []),
        { text: 'At Medium and High it decides what the agent may do without asking you.' },
        ...(fallbackReason ? [{ text: fallbackReason, isWarning: decisionModelFails }] : []),
      ],
      rows: [
        ...this.targetRows('main', settings, settings.main),
        ...(settings.lowStakes ? [{ id: 'low-stakes', label: `${nameOf('lowStakes')}…`, right: settings.lowStakes.address, run: () => this.open({ at: 'lowStakes' }) }] : []),
        ...settings.fallbacks.map(({ address, model }, index): Row => ({
          id: `fallback-${index}`,
          label: `${nameOf(index)}…`,
          detail: model,
          right: address,
          run: () => this.open({ at: 'fallback', index }),
        })),
        { id: 'add', label: 'Add a fallback…', run: () => this.addFallback(settings) },
        { id: 'checks', label: `${DECISION_CHECKS_TITLE}…`, run: () => this.openChecks() },
      ],
    };
  }

  private fallbackView(page: FallbackPage, settings: DecisionModelSettings, target: DecisionTarget): View {
    const { index } = page;
    const isFirst = index === 0;
    const isLast = index === settings.fallbacks.length - 1;
    return {
      title: nameOf(index),
      lines: [{ text: 'The fallbacks are asked in their order when the decision model does not answer.' }],
      rows: [
        ...this.targetRows(index, settings, target),
        { id: 'up', label: 'Ask it earlier', isMuted: isFirst, ...(isFirst ? {} : { run: () => this.move(page, -1, settings) }) },
        { id: 'down', label: 'Ask it later', isMuted: isLast, ...(isLast ? {} : { run: () => this.move(page, 1, settings) }) },
        { id: 'remove', label: 'Remove it…', isDanger: true, run: () => this.open({ at: 'remove', index }) },
      ],
    };
  }

  private formatView(spot: Spot, target: DecisionTarget): View {
    const shown = DECISION_FORMATS[this.screen.selectedIndex] ?? target.format;
    return {
      title: `${nameOf(spot)}: format`,
      lines: [{ text: DECISION_FORMAT_HELP[shown] }],
      rows: DECISION_FORMATS.map((format): Row => ({
        id: format,
        label: DECISION_FORMAT_NAMES[format],
        ...(format === target.format ? { right: '✓' } : {}),
        run: () => {
          this.back();
          if (format !== target.format) this.change(spot, { format });
        },
      })),
    };
  }

  private removeView(index: number, settings: DecisionModelSettings, { address, model }: DecisionTarget): View {
    return {
      title: `Remove fallback ${index + 1}?`,
      lines: [{ text: `${address} is no longer asked when the decision model does not answer. Its key stays stored.` }],
      rows: [
        { id: 'keep', label: 'Leave it as it is', run: () => this.back() },
        {
          // Another one can come to its place
          id: `remove ${address} ${model}`,
          label: 'Remove',
          isDanger: true,
          decides: true,
          run: () => {
            this.back(2);
            this.store({ fallbacks: decisionFallbacks(settings, {}).filter((_, at) => at !== index) });
          },
        },
      ],
    };
  }

  protected view(page: DecisionPage): View {
    const { settings } = this;
    if (!settings) return { title: '', lines: [this.problem ? { text: this.problem, isWarning: true } : { text: 'Loading…' }], rows: [] };
    if (page.at === 'main') return this.mainView(settings);
    const spot = page.at === 'lowStakes' ? page.at : page.at === 'format' ? page.of : page.index;
    const target = this.target(spot);
    if (!target) return { title: nameOf(spot), lines: [{ text: 'It was removed.' }], rows: [] };
    switch (page.at) {
      case 'lowStakes':
        return { title: nameOf(spot), lines: [{ text: 'Asked there instead of the decision model.' }], rows: this.targetRows(spot, settings, target) };
      case 'fallback':
        return this.fallbackView(page, settings, target);
      case 'format':
        return this.formatView(spot, target);
      case 'remove':
        return this.removeView(page.index, settings, target);
    }
  }
}

export function openDecisionModel(tui: TuiSessionState, { renderNow }: Pick<TuiSessionActions, 'renderNow'>, from: SettingsScreen): void {
  const screen = new DecisionModelScreen(tui, renderNow, from);
  screen.show();
  void screen.read();
}

/** The settings have changed, here or elsewhere, or may have while there was no connection. */
export function refreshDecisionModel(tui: TuiSessionState, { renderNow }: Pick<TuiSessionActions, 'renderNow'>): void {
  const open = tui.activeWorkspaceModal;
  if (open instanceof DecisionModelScreen) {
    void open.read();
  } else if (open?.kind === 'settings') {
    void loadDecisionModel((method, params) => tui.client.call(method, params)).then((settings) => {
      if (tui.closed || tui.activeWorkspaceModal !== open) return;
      showInSettings(open, settings);
      renderNow();
    }, () => {});
  }
}
