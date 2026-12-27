/** Sending what GoodVibes measures to a program of the person's own, or saving it as a file, as pages of the terminal app. */
import { isUnknownMethod, whyNotDone, whyNotLoaded } from '@goodvibes/client-runtime';
import {
  lastTryLine,
  MEASURED_TIMES,
  MEASUREMENT_WORDS as WORDS,
  measurementsFileName,
  MEASURING_MODULE,
  saveSending,
  sendingAsTyped,
  sendNow,
  sentLine,
  type SendingStatus,
  type TypedSending,
} from '@goodvibes/client-runtime/measurements';
import { typedSecret, unrefTimer } from '@goodvibes/contracts';
import { failedNotice } from './modals/notice.ts';
import { switchedOff } from './page-parts.ts';
import { PagesScreen, type ChangeKind, type View as PagesView } from './pages.ts';
import { saveToDownloads } from './received-files.ts';
import { collapseHome } from './splash.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page = { readonly at: 'start' | 'file' };
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

class MeasurementScreen extends PagesScreen<Page> {
  readonly name = 'Measurements';
  private status: SendingStatus | undefined;
  private problem: string | undefined;
  private isOff = false;
  /** Counts the readings; the newest is shown. */
  private turn = 0;
  /** The notice of the last sending that did not get everything through. */
  private notSent: string | undefined;

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'start' });
  }

  begin(): void {
    this.show();
    void this.load();
    // What waits is sent by itself, and the program that takes it can go away or come back at any time.
    let isReading = false;
    const timer = setInterval(() => {
      if (this.isOver()) {
        clearInterval(timer);
      } else if (this.status?.enabled && !isReading) {
        isReading = true;
        void this.load().finally(() => { isReading = false; });
      }
    }, 5_000);
    unrefTimer(timer);
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined) void this.load();
  }

  private put(status: SendingStatus): void {
    this.turn += 1;
    const isFirst = this.status === undefined;
    this.keepingRows(() => {
      this.status = status;
      this.problem = undefined;
      this.isOff = false;
      // What could not be sent has arrived since.
      if (status.lastError === undefined && this.screen.statusNotice === this.notSent) this.screen.statusNotice = undefined;
    });
    // Until then there was only the last row.
    if (isFirst && !this.isTouched && this.page.at === 'start') this.beginAt(0);
  }

  private async load(): Promise<void> {
    const turn = ++this.turn;
    try {
      const status = await this.call('observe.otlp.status', {}) as SendingStatus;
      if (turn === this.turn) this.put(status);
    } catch (err) {
      if (turn !== this.turn) return;
      this.keepingRows(() => {
        this.isOff = isUnknownMethod(err);
        this.problem = this.isOff ? undefined : whyNotLoaded(err);
      });
    }
  }

  protected view({ at }: Page): View {
    return at === 'start' ? this.startView() : this.fileView();
  }

  private startView(): View {
    const { status, problem, isOff } = this;
    if (isOff) return switchedOff(WORDS.isOff, () => this.switchOn());
    return {
      title: '',
      lines: [
        // In a small window only the first ones are in sight.
        ...(status?.lastError ? [{ text: lastTryLine(status.lastError), isWarning: true }] : []),
        ...(status?.enabled ? [{ text: sentLine(status) }] : []),
        ...(problem ? [{ text: whyNotDone('The settings for sending could not be loaded', problem), isWarning: true }] : status ? [] : [{ text: 'Loading…' }]),
        { text: WORDS.about },
      ],
      rows: [
        ...(problem ? [{ id: 'again', label: 'Try again', run: () => void this.load() }] : []),
        ...(status ? this.sendingRows(status) : []),
        { id: 'file', label: 'Save as a file…', run: () => this.open({ at: 'file' }) },
      ],
    };
  }

  private sendingRows(status: SendingStatus): View['rows'] {
    const { enabled: isOn, endpoint, serviceName, headerIsFor } = status;
    const { hasKey, keyHelp } = sendingAsTyped(status, {});
    return [
      { id: 'on', label: WORDS.switch, right: isOn ? 'on' : 'off', decides: true, run: () => this.turnSending(status) },
      this.field({ id: 'address', label: 'Address', value: endpoint, help: `For example ${WORDS.example}` }, (address) => {
        if (address || !isOn) this.save(status, { address });
        else this.say(failedNotice('Stop sending first, then remove the address.'));
      }),
      this.field({ id: 'key', label: 'Key', value: '', whenEmpty: hasKey ? 'stored' : headerIsFor === undefined ? 'none' : `stored for ${headerIsFor}`, help: keyHelp, isSecret: true }, (key) => {
        if (key) this.save(status, { key: typedSecret(key) });
      }),
      ...(headerIsFor === undefined ? [] : [{ id: 'noKey', label: 'Remove the key', isDanger: true, decides: true, run: () => this.save(status, { key: null }) }]),
      this.field({ id: 'name', label: WORDS.name, value: serviceName }, (name) => { if (name) this.save(status, { name }); }),
      ...(isOn ? [{ id: 'now', label: 'Send now', decides: true, run: () => this.sendNow() }] : []),
    ];
  }

  private save(status: SendingStatus, typed: TypedSending, isOn = status.enabled, said = 'Saved'): void {
    this.work('Saving', async () => {
      this.put(await saveSending(this.call, status, typed, isOn));
      return said;
    });
  }

  private turnSending(status: SendingStatus): void {
    if (status.enabled) {
      this.save(status, {}, false, WORDS.isNotSent);
      return;
    }
    if (status.endpoint) {
      this.save(status, {}, true, WORDS.isOn);
      return;
    }
    this.edit({
      label: 'Address',
      help: `For example ${WORDS.example}`,
      before: '',
      save: (_, text) => {
        if (!text.trim()) return;
        this.screen.editor = undefined;
        this.save(status, { address: text }, true, WORDS.isOn);
      },
    });
  }

  private sendNow(): void {
    this.work('Sending', async () => {
      const { status, said, problem } = await sendNow(this.call);
      this.put(status);
      if (problem !== undefined) {
        this.notSent = failedNotice(problem);
        throw new Error(problem);
      }
      return said;
    });
  }

  private fileView(): View {
    return {
      title: 'Save as a file',
      lines: [{ text: 'It goes into your Downloads folder.' }],
      rows: MEASURED_TIMES.map(([hours, time]) => ({
        id: String(hours),
        label: `The use of ${time}`,
        run: () => this.work('Saving', async () => {
          const content = await this.call('observe.exportOtlp', { windowHours: hours });
          return `Saved as ${collapseHome(await saveToDownloads(measurementsFileName(hours), Buffer.from(JSON.stringify(content, null, 2))))}`;
        }),
      })),
    };
  }

  private switchOn(): void {
    this.work('Switching it on', async () => {
      await this.call('modules.setEnabled', { moduleId: MEASURING_MODULE, enabled: true });
      await this.load();
      return 'Measuring is switched on';
    });
  }
}

export function openMeasurementScreen(tui: TuiSessionState, actions: Actions): void {
  new MeasurementScreen(tui, actions).begin();
}
