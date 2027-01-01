/** How well the decision model decides, as pages of the terminal app: how it was measured, what came of its decisions, and how many there may be. */
import { isUnknownMethod, whyNotDone, whyNotLoaded } from '@goodvibes/client-runtime';
import {
  DECISION_CHECK_WORDS as WORDS,
  DECISION_CHECKS,
  decisionKinds,
  lastDecisionsLine,
  limitAsTyped,
  measuredLine,
  missedKinds,
  otherLimits,
  VOLUME_SETTINGS,
  volumeNow,
  type DecisionCheck,
  type DecisionChecks,
  type DecisionKind,
  type DecisionVolume,
} from '@goodvibes/client-runtime/decision-checks';
import { MEASUREMENT_WORDS, MEASURING_MODULE } from '@goodvibes/client-runtime/measurements';
import { headed } from './page-components.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionState } from './tui-state.ts';

type Page = { readonly at: 'start' } | { readonly at: 'kind'; readonly name: string };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;

export const DECISION_CHECKS_TITLE = 'How well it decides';

const PARTS = Object.keys(DECISION_CHECKS) as DecisionCheck[];
/** They come from a part of GoodVibes that can be switched off. */
const OF_MEASURING: readonly DecisionCheck[] = ['results', 'changes', 'volume'];

class DecisionCheckScreen extends PagesScreen<Page> {
  readonly name = 'Decision model';
  private checks: Partial<DecisionChecks> = {};
  private problems: Partial<Record<DecisionCheck, string | undefined>> = {};
  private isOff = false;
  /** Counts the readings of each part; the newest is shown. */
  private readonly turns = new Map<DecisionCheck, number>();

  constructor(tui: TuiSessionState, renderNow: () => void, /** Leads back to where it was opened. */ private readonly goBack: () => void) {
    super(tui, renderNow, { at: 'start' });
  }

  begin(): void {
    this.show();
    this.loadAll();
  }

  protected leave(): void {
    if (!this.isOver()) this.goBack();
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined) this.loadAll();
  }

  private loadAll(): void {
    for (const part of PARTS) void this.load(part);
  }

  private async load(part: DecisionCheck): Promise<void> {
    const turn = (this.turns.get(part) ?? 0) + 1;
    this.turns.set(part, turn);
    const { method, params } = DECISION_CHECKS[part];
    let found: Partial<DecisionChecks> = {};
    let problem: string | undefined;
    let isOff = false;
    try {
      found = { [part]: await this.call(method, params) } as Partial<DecisionChecks>;
    } catch (err) {
      isOff = OF_MEASURING.includes(part) && isUnknownMethod(err);
      problem = isOff ? undefined : whyNotLoaded(err);
    }
    if (this.turns.get(part) !== turn) return;
    this.keepingRows(() => {
      this.checks = { ...this.checks, ...found };
      this.problems = { ...this.problems, [part]: problem };
      if (OF_MEASURING.includes(part)) this.isOff = isOff;
    });
    // The rows don't come in their order.
    if (!this.isTouched && this.page.at === 'start') this.beginAt(0);
  }

  private kinds(): readonly DecisionKind[] | undefined {
    const { results, changes } = this.checks;
    return results && changes && decisionKinds(results, changes);
  }

  protected view(page: Page): View {
    return page.at === 'start' ? this.startView() : this.kindView(page.name);
  }

  private startView(): View {
    const { checks: { measured, last, volume }, problems, isOff } = this;
    const shown = isOff ? PARTS.filter((part) => !OF_MEASURING.includes(part)) : PARTS;
    const failed = shown.filter((part) => problems[part] !== undefined);
    const kinds = isOff ? undefined : this.kinds();
    const now = isOff || !volume ? undefined : volumeNow(volume);
    const lastLine = last && lastDecisionsLine(last, measured);
    return {
      title: DECISION_CHECKS_TITLE,
      lines: [
        // In a small window only the first ones are in sight.
        ...failed.map((part) => ({ text: whyNotDone(`${DECISION_CHECKS[part].what} could not be loaded`, problems[part]!), isWarning: true })),
        ...(now?.line ? [{ text: now.line, isWarning: !now.isWithin }] : []),
        ...(measured ? [{ text: measuredLine(measured) }, ...missedKinds(measured).map(({ name, line }) => ({ text: `${name}: ${line}`, isWarning: true }))] : []),
        ...(lastLine ? [{ text: lastLine }] : []),
        ...(isOff ? [{ text: MEASUREMENT_WORDS.isOff }] : kinds?.length === 0 ? [{ text: WORDS.isQuietWeek }] : []),
        ...(shown.some((part) => !this.checks[part] && problems[part] === undefined) ? [{ text: 'Loading…' }] : []),
      ],
      rows: [
        ...(failed.length > 0 ? [{ id: 'again', label: 'Try again', run: () => this.loadAll() }] : []),
        ...(isOff ? [{ id: 'measure', label: 'Switch measuring on', decides: true, run: () => this.switchOn() }] : []),
        ...(isOff || !volume ? [] : this.limitRows(volume)),
        ...headed(WORDS.week, (kinds ?? []).map((kind) => this.kindRow(kind))),
      ],
    };
  }

  private limitRows(volume: DecisionVolume): readonly Row[] {
    const { isTold } = volumeNow(volume);
    const most = this.limitRow('most', WORDS.most, WORDS.mostHelp);
    return [
      {
        id: 'tell',
        label: WORDS.tell,
        right: isTold ? 'on' : 'off',
        decides: true,
        run: () => {
          if (volume.settings.budgets.length === 0) most.run?.(undefined);
          else this.save({ enabled: !isTold }, isTold ? WORDS.isNotTold : WORDS.isTold);
        },
      },
      most,
      this.limitRow('hours', WORDS.hours),
      ...headed('Other limits', otherLimits(volume).map(({ name, most: atMost }): Row => ({ id: `limit ${name}`, label: name, right: atMost, isMuted: true }))),
    ];
  }

  private limitRow(which: 'most' | 'hours', label: string, help?: string): Row {
    const { volume } = this.checks;
    const before = volume ? limitAsTyped(volume, {})[which] : '';
    // The other limit may be changed while this one is typed in
    const typed = (text: string) => this.checks.volume && limitAsTyped(this.checks.volume, { [which]: text });
    return {
      id: which,
      label,
      right: before || 'no limit',
      run: () => this.edit({
        label,
        help,
        before,
        problemOf: (text) => typed(text)?.problem,
        save: (_, text) => {
          this.screen.editor = undefined;
          const next = typed(text);
          if (next && next[which] !== before) this.save(next.settings, next.said);
          else this.renderNow();
        },
      }),
    };
  }

  private save(settings: Record<string, unknown>, said: string): void {
    this.work('Saving', async () => {
      await this.call(VOLUME_SETTINGS, settings);
      await this.load('volume');
      return said;
    });
  }

  private kindRow({ name, times, right, isTooLow, remark }: DecisionKind): Row {
    return {
      id: `kind ${name}`,
      label: name,
      ...(remark ? { detail: remark } : {}),
      right: `${times.toLocaleString()} ${times === 1 ? 'time' : 'times'}${right === undefined ? '' : `, ${right} right`}`,
      isDanger: isTooLow,
      run: () => this.open({ at: 'kind', name }),
    };
  }

  private kindView(name: string): View {
    const kind = this.kinds()?.find((one) => one.name === name);
    if (!kind) return { title: name, lines: [{ text: WORDS.isQuietWeek }], rows: [] };
    const { times, checked, right, needed, isTooLow, remark } = kind;
    return {
      title: name,
      lines: [
        ...(remark ? [{ text: `${remark.charAt(0).toUpperCase()}${remark.slice(1)}.`, isWarning: true }] : []),
        { text: `${WORDS.week}:` },
        { text: `${WORDS.times}: ${times.toLocaleString()}` },
        { text: `${WORDS.checked}: ${checked.toLocaleString()}` },
        ...(right === undefined ? [] : [{ text: `${WORDS.right}: ${right}`, isWarning: isTooLow }]),
        ...(needed === undefined ? [] : [{ text: `${WORDS.needed}: ${needed}` }]),
      ],
      rows: [],
    };
  }

  private switchOn(): void {
    this.work('Switching it on', async () => {
      await this.call('modules.setEnabled', { moduleId: MEASURING_MODULE, enabled: true });
      await Promise.all(OF_MEASURING.map((part) => this.load(part)));
      return 'Measuring is switched on';
    });
  }
}

export function openDecisionChecks(tui: TuiSessionState, renderNow: () => void, goBack: () => void): void {
  new DecisionCheckScreen(tui, renderNow, goBack).begin();
}
