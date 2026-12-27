/** The services that write down speech and read answers aloud, as pages of the terminal app: what each one needs, and which one reads. */
import {
  chooseReadingVoice,
  isUnknownMethod,
  keyFieldHelp,
  readNamesInEnvironment,
  readReadingVoice,
  readSpeechServices,
  saveSpeechService,
  SPEECH_WORDS as WORDS,
  speechServiceDoes,
  speechServiceName,
  speechServiceNeeds,
  speechServiceStands,
  VOICE_MODULE,
  whyNotDone,
  whyNotLoaded,
  type ReadingVoice,
  type SpeechService,
} from '@goodvibes/client-runtime';
import { typedSecret } from '@goodvibes/contracts';
import { failedNotice } from './modals/notice.ts';
import { switchedOff } from './page-parts.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page = { readonly at: 'services' | 'reader' } | { readonly at: 'service'; readonly id: string };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

class SpeechScreen extends PagesScreen<Page> {
  readonly name = WORDS.title;
  private services: readonly SpeechService[] | undefined;
  private reading: ReadingVoice | undefined;
  private problem: string | undefined;
  private isOff = false;
  private typed: Readonly<Record<string, string>> = {};
  /** The keys that are taken from the environment GoodVibes was started with. */
  private inEnvironment: readonly string[] = [];
  /** Counts the readings; the newest is shown. */
  private turn = 0;

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'services' });
  }

  begin(): void {
    this.show();
    void this.load();
    void readNamesInEnvironment(this.call).then((names) => this.keepingRows(() => { this.inEnvironment = names; }));
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined) void this.load();
  }

  protected override isFilledIn({ at }: Page): boolean {
    return at === 'service' && Object.values(this.typed).some(Boolean);
  }

  private async load(): Promise<void> {
    const turn = ++this.turn;
    const put = (change: () => void): void => { if (turn === this.turn) this.keepingRows(change); };
    try {
      const [services, reading] = await Promise.all([readSpeechServices(this.call), readReadingVoice(this.call)]);
      put(() => {
        this.services = services;
        this.reading = reading;
        this.problem = undefined;
        this.isOff = false;
      });
    } catch (err) {
      put(() => {
        this.isOff = isUnknownMethod(err);
        this.problem = this.isOff ? undefined : whyNotLoaded(err);
      });
    }
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'services': return this.servicesView();
      case 'service': return this.serviceView(page.id);
      case 'reader': return this.readerView();
    }
  }

  private servicesView(): View {
    const { services, reading, problem, isOff } = this;
    if (isOff) return switchedOff(WORDS.isOff, () => this.switchOn());
    return {
      title: '',
      lines: [
        { text: WORDS.about },
        ...(problem ? [{ text: whyNotDone('The speech services could not be loaded', problem), isWarning: true }] : services ? [] : [{ text: 'Loading…' }]),
      ],
      rows: [
        ...(problem ? [{ id: 'again', label: 'Try again', run: () => void this.load() }] : []),
        ...(services ?? []).map((service, at): Row => ({
          id: `service:${service.id}`,
          heading: at === 0 ? 'Services' : undefined,
          label: speechServiceName(service.id),
          detail: speechServiceDoes(service),
          right: speechServiceStands(service),
          isMuted: !service.available,
          run: () => {
            this.typed = {};
            this.open({ at: 'service', id: service.id });
          },
        })),
        ...(reading ? this.readingRows(reading) : []),
      ],
    };
  }

  private readingRows({ service, voice }: ReadingVoice): readonly Row[] {
    return [
      {
        id: 'reader',
        heading: 'Reading aloud',
        label: WORDS.reader,
        right: service ? speechServiceName(service) : WORDS.anyReader,
        run: () => this.open({ at: 'reader' }, Math.max(0, this.readers().indexOf(service))),
      },
      this.field({ id: 'voice', label: WORDS.voice, value: voice, whenEmpty: 'fits the language of the text' }, (name) => this.choose('voice', name)),
    ];
  }

  /** The empty one stands for the first that is ready. */
  private readonly readers = (): readonly string[] => ['', ...(this.services ?? []).filter(({ supportsTts }) => supportsTts).map(({ id }) => id)];

  private readerView(): View {
    return {
      title: WORDS.reader,
      lines: [],
      rows: this.readers().map((id): Row => ({
        id: `reader:${id}`,
        label: id ? speechServiceName(id) : WORDS.anyReader,
        right: id === this.reading?.service ? '✓' : undefined,
        run: () => {
          this.back();
          this.choose('service', id);
        },
      })),
    };
  }

  private choose(which: keyof ReadingVoice, value: string): void {
    this.work('Saving', async () => {
      await chooseReadingVoice(this.call, which, value);
      this.turn += 1;
      this.keepingRows(() => { if (this.reading) this.reading = { ...this.reading, [which]: value }; });
      return 'Saved the voice';
    });
  }

  private switchOn(): void {
    this.work('Switching it on', async () => {
      await this.call('modules.setEnabled', { moduleId: VOICE_MODULE, enabled: true });
      await this.load();
      return 'Voice is switched on';
    });
  }

  private serviceView(id: string): View {
    const needs = speechServiceNeeds(id);
    return {
      title: speechServiceName(id),
      lines: needs.length > 1 ? [{ text: 'What is left empty stays as it is stored.' }] : [],
      rows: [
        ...needs.map((field) => {
          const { key, label, isSecret = false } = field;
          return this.field(
            {
              id: key,
              label,
              value: this.typed[key] ?? '',
              help: keyFieldHelp(field, this.inEnvironment),
              whenEmpty: this.services?.some((service) => service.id === id && service.available) ? 'not changed' : 'missing',
              isSecret,
            },
            (text) => { this.typed = { ...this.typed, [key]: isSecret ? typedSecret(text) : text }; },
          );
        }),
        { id: 'save', label: 'Save', decides: true, run: () => this.save(id) },
      ],
    };
  }

  private save(id: string): void {
    const { typed } = this;
    if (!Object.values(typed).some((text) => text.trim())) {
      this.say(failedNotice('Fill it in first.'));
      return;
    }
    this.work('Saving', async () => {
      const said = await saveSpeechService(this.call, id, typed);
      if (this.typed === typed) this.typed = {};
      await this.load();
      if (!this.isOver() && this.page.at === 'service' && !this.isFilledIn(this.page) && !this.screen.editor) this.back();
      return said;
    });
  }
}

export function openSpeechScreen(tui: TuiSessionState, actions: Actions): void {
  new SpeechScreen(tui, actions).begin();
}
