/** Sending what GoodVibes measures to a program of the person's own, saving it as a file, and adding use that it did not see, as pages of the terminal app. */
import { isUnknownMethod, listedChats, nameOfProgram, whyNotDone, whyNotLoaded } from '@goodvibes/client-runtime';
import {
  addUse,
  isTokenCount,
  lastTryLine,
  MEASURED_TIMES,
  MEASUREMENT_WORDS as WORDS,
  measurementsFileName,
  MEASURING_MODULE,
  NO_USE,
  saveSending,
  sendNow,
  sentLine,
  typedUseOf,
  USE_BY_HAND_WORDS,
  type SendingStatus,
  type TypedSending,
  type TypedUse,
} from '@goodvibes/client-runtime/measurements';
import { typedSecret, unrefTimer, type SessionRecord } from '@goodvibes/contracts';
import { DRIVER_IDS } from '@goodvibes/contracts/programs';
import { failedNotice } from './modals/notice.ts';
import { foundRows, switchedOff } from './page-components.ts';
import { PagesScreen, type ChangeKind, type View as PagesView } from './pages.ts';
import { saveToDownloads } from './file-downloads.ts';
import { collapseHome } from './splash.ts';
import { getActiveSession, type TuiSessionActions, type TuiSessionState } from './tui-state.ts';

type Page = { readonly at: 'start' | 'file' | 'use' | 'chat' | 'program' };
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
  /** Use that is added by hand, and its chat: the open one until another is chosen. */
  private use = NO_USE;
  private chatId: string;

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'start' });
    this.chatId = getActiveSession(tui).id;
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

  protected override isFilledIn({ at }: Page): boolean {
    const { program, model, sent, received } = this.use;
    return at === 'use' && Boolean(program ?? model ?? (sent || received));
  }

  protected override drop(): void {
    this.use = NO_USE;
  }

  protected view({ at }: Page): View {
    switch (at) {
      case 'start': return this.startView();
      case 'file': return this.fileView();
      case 'use': return this.useView();
      case 'chat': return this.chatView();
      case 'program': return this.programView();
    }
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
        { id: 'use', label: `${USE_BY_HAND_WORDS.title}…`, run: () => this.open({ at: 'use' }) },
      ],
    };
  }

  private sendingRows(status: SendingStatus): View['rows'] {
    const { enabled: isOn, endpoint, serviceName, hasKey } = status;
    if (!this.mayDoEverything) {
      return [
        { id: 'on', label: WORDS.switch, right: isOn ? 'on' : 'off' },
        ...(endpoint ? [{ id: 'address', label: 'Address', right: endpoint }] : []),
      ];
    }
    return [
      { id: 'on', label: WORDS.switch, right: isOn ? 'on' : 'off', decides: true, run: () => this.turnSending(status) },
      this.field({ id: 'address', label: 'Address', value: endpoint, help: `For example ${WORDS.example}` }, (address) => {
        if (address || !isOn) this.save({ address });
        else this.say(failedNotice('Stop sending first, then remove the address.'));
      }),
      this.field({ id: 'key', label: 'Key', value: '', whenEmpty: hasKey ? 'stored' : 'none', help: WORDS.aboutKey, isSecret: true }, (key) => {
        if (key) this.save({ key: typedSecret(key) });
      }),
      ...(hasKey ? [{ id: 'noKey', label: 'Remove the key', isDanger: true, decides: true, run: () => this.save({ key: null }) }] : []),
      this.field({ id: 'name', label: WORDS.name, value: serviceName }, (name) => { if (name) this.save({ name }); }),
      ...(isOn ? [{ id: 'now', label: 'Send now', decides: true, run: () => this.sendNow() }] : []),
    ];
  }

  private save(typed: TypedSending, isOn?: boolean, said = 'Saved'): void {
    this.work('Saving', async () => {
      this.put(await saveSending(this.call, typed, isOn));
      return said;
    });
  }

  private turnSending(status: SendingStatus): void {
    if (status.enabled) {
      this.save({}, false, WORDS.isNotSent);
      return;
    }
    if (status.endpoint) {
      // Switched on for the address that is shown
      this.save({ address: status.endpoint }, true, WORDS.isOn);
      return;
    }
    this.edit({
      label: 'Address',
      help: `For example ${WORDS.example}`,
      before: '',
      save: (_, text) => {
        if (!text.trim()) return;
        this.screen.editor = undefined;
        this.save({ address: text }, true, WORDS.isOn);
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

  private get chats(): readonly SessionRecord[] {
    return listedChats(this.client.getState());
  }

  private useView(): View {
    const { use } = this;
    const chat = this.chats.find(({ id }) => id === this.chatId);
    const { program, model } = typedUseOf(use, chat);
    const count = (id: 'sent' | 'received'): View['rows'][number] => this.field({
      id, label: USE_BY_HAND_WORDS[id], value: use[id], problemOf: (text) => (text.trim() === '' || isTokenCount(text) ? undefined : 'Not a whole number'),
    }, (text) => { this.use = { ...this.use, [id]: text }; });
    return {
      title: USE_BY_HAND_WORDS.title,
      lines: [],
      rows: [
        { id: 'chat', label: 'Chat', detail: chat?.title ?? 'missing', run: () => this.open({ at: 'chat' }, Math.max(0, this.chats.findIndex(({ id }) => id === this.chatId))) },
        { id: 'program', label: 'Program', detail: nameOfProgram(program), run: () => this.open({ at: 'program' }, DRIVER_IDS.indexOf(program)) },
        this.field({ id: 'model', label: 'Model', value: model }, (text) => { this.use = { ...this.use, model: text || undefined }; }),
        count('sent'),
        count('received'),
        { id: 'add', label: USE_BY_HAND_WORDS.add, decides: true, run: () => this.add(use, chat) },
      ],
    };
  }

  private chatView(): View {
    const { search } = this.screen;
    return {
      title: 'Chat it belongs to',
      lines: [],
      search,
      rows: foundRows(this.chats.map(({ id, title }) => ({
        id,
        label: title,
        run: () => {
          this.chatId = id;
          // They are those of the chat again.
          this.use = { ...this.use, program: undefined, model: undefined };
          this.back();
        },
      })), search),
    };
  }

  private programView(): View {
    return {
      title: 'Program that was used',
      lines: [],
      rows: DRIVER_IDS.map((program) => ({
        id: program,
        label: nameOfProgram(program),
        run: () => {
          this.use = { ...this.use, program };
          this.back();
        },
      })),
    };
  }

  private add(use: TypedUse, chat: SessionRecord | undefined): void {
    if (!chat || !typedUseOf(use, chat).isComplete) {
      this.say('It needs a chat, a model, and how many tokens were sent and received.');
      return;
    }
    this.work('Adding it', async () => {
      const said = await addUse(this.call, use, chat);
      if (this.use === use) this.use = NO_USE;
      return said;
    });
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
