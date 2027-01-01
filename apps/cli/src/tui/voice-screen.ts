/** Which voice reads aloud and speaks in calls, as pages of the terminal app: the one of all other chats, or one of a speech service, and how fast. */
import {
  isUnknownMethod, readSpeechServices, SPEECH_WORDS, speechServiceName, VOICE_MODULE, whyNotDone, whyNotLoaded, type SpeechService,
} from '@goodvibes/client-runtime';
import {
  chosenVoiceName,
  findVoices,
  languagesOfVoices,
  readVoicesOf,
  speedName,
  unlistedVoice,
  VOICE_CHOICE_WORDS as WORDS,
  VOICE_SPEEDS,
  voiceAbout,
  voiceSample,
  type ChosenVoice,
} from '@goodvibes/client-runtime/speech-voices';
import { speechLanguage, type SpeechVoice, type SpeechVoices } from '@goodvibes/contracts';
import { languageName, languageOfTag } from '@goodvibes/contracts/text-language';
import { headed, KeptRows, switchedOff } from './page-components.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import { playSound } from './play-sound.ts';
import { openSpeechScreen } from './speech-screen.ts';
import type { TuiSessionState } from './tui-state.ts';

type Page = { readonly at: 'voices' | 'languages' | 'speed' } | { readonly at: 'voice'; readonly service: string; readonly voice: SpeechVoice };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;

export interface VoiceChoice {
  /** Null is the voice of all other chats, or what `unset` says. */
  readonly value: ChosenVoice | null;
  /** For a screen that has the speed in a row of its own. */
  readonly unset?: { readonly name: string; readonly about: string } | undefined;
  /** Saves it. What it throws is said on the screen. */
  readonly choose: (voice: ChosenVoice | null) => Promise<unknown>;
  readonly goBack: () => void;
}

interface ListOfService {
  readonly service: string;
  /** Missing until they are loaded. */
  readonly list?: SpeechVoices | undefined;
  readonly problem?: string | undefined;
}

const personsLanguage = (): string => speechLanguage(process.env['LC_ALL'] || process.env['LC_MESSAGES'] || process.env['LANG']) ?? 'en-US';

class VoiceScreen extends PagesScreen<Page> {
  readonly name = WORDS.title;
  private value: ChosenVoice | null;
  /** Of the services that are set up. Missing until that is known. */
  private services: readonly ListOfService[] | undefined;
  private known: readonly SpeechService[] = [];
  private problem: string | undefined;
  private isOff = false;
  /** Empty for all; missing as long as nobody has chosen one. */
  private language: string | undefined;
  private readonly rows = new Map<string, KeptRows<SpeechVoice>>();
  private playing: AbortController | undefined;
  private turn = 0;

  constructor(tui: TuiSessionState, renderNow: () => void, private readonly choice: VoiceChoice) {
    super(tui, renderNow, { at: 'voices' });
    this.value = choice.value;
  }

  begin(): void {
    this.show();
    void this.load();
  }

  protected leave(): void {
    this.playing?.abort();
    if (!this.isOver()) this.choice.goBack();
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined || kind === 'speech') void this.load();
  }

  private async load(): Promise<void> {
    const turn = ++this.turn;
    const put = (change: () => void): void => { if (turn === this.turn) this.keepingRows(change); };
    try {
      const known = await readSpeechServices(this.call);
      const ready = known.filter(({ supportsTts, available }) => supportsTts && available);
      put(() => {
        this.known = known;
        this.isOff = false;
        this.problem = undefined;
        this.services = ready.map(({ id }) => ({ service: id, list: this.services?.find(({ service }) => service === id)?.list }));
      });
      await Promise.all(ready.map(async ({ id }) => {
        const read = await readVoicesOf(this.call, id).then((list) => ({ list }), (err: unknown) => ({ problem: whyNotLoaded(err) }));
        put(() => { this.services = this.services?.map((one) => (one.service === id ? { ...one, ...read } : one)); });
      }));
    } catch (err) {
      put(() => {
        this.isOff = isUnknownMethod(err);
        this.problem = this.isOff ? undefined : whyNotLoaded(err);
      });
    }
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'voices': return this.voicesView();
      case 'languages': return this.languagesView();
      case 'speed': return this.speedView();
      case 'voice': return this.voiceView(page.service, page.voice);
    }
  }

  private readonly nameOf = (service: string): string => speechServiceName(service, this.known);

  private languages(): ReturnType<typeof languagesOfVoices> {
    return languagesOfVoices((this.services ?? []).flatMap(({ list }) => list?.voices ?? []));
  }

  private languageNow(): string {
    const own = languageOfTag(personsLanguage());
    return this.language ?? (this.languages().some(({ language }) => language === own) ? own : '');
  }

  private voicesView(): View {
    const { services, problem, value } = this;
    if (this.isOff) return switchedOff(SPEECH_WORDS.isOff, () => this.switchOn());
    const typed = this.screen.search;
    const language = this.languageNow();
    const isUnderWay = services?.some((one) => !one.list && !one.problem) ?? !problem;
    const problems = [
      ...(problem ? [whyNotDone('The speech services could not be loaded', problem)] : []),
      ...(services ?? []).flatMap((one) => (one.problem ? [whyNotDone(`The voices of ${this.nameOf(one.service)} could not be loaded`, one.problem)] : [])),
    ];
    const name = typed.trim();
    const found = [
      ...(services ?? []).flatMap((one) => this.rowsOf(one, language, typed)),
      ...(name ? (services ?? []).flatMap(({ service, list }) => (list && !list.areAll && !list.voices.some(({ voice }) => voice === name)
        ? headed(this.nameOf(service), [this.rowOf(service, unlistedVoice(name), language)]) : [])) : []),
    ];
    const own: readonly Row[] = typed ? [] : [
      { id: 'others', label: this.choice.unset?.name ?? WORDS.asOthers, detail: this.choice.unset?.about ?? WORDS.asOthersAbout, right: value === null ? '✓' : undefined, run: () => this.choose(null) },
      ...(value ? [
        { id: 'chosen', label: chosenVoiceName(value, this.voicesOf(value.service), this.known), right: '✓', run: () => this.open({ at: 'voice', service: value.service, voice: this.voiceOf(value) }) },
        ...(this.choice.unset ? [] : [
          { id: 'speed', label: WORDS.speed, right: speedName(value.speed ?? 1), run: () => this.open({ at: 'speed' }, Math.max(0, VOICE_SPEEDS.findIndex((speed) => speed === (value.speed ?? 1)))) },
        ]),
      ] : []),
      ...(services?.some(({ list }) => list) ? [{ id: 'language', label: WORDS.language, right: language ? languageName(language) : WORDS.anyLanguage, run: () => this.open({ at: 'languages' }) }] : []),
    ];
    return {
      title: '',
      lines: [
        ...problems.map((text) => ({ text, isWarning: true })),
        ...(services?.length === 0 ? [{ text: WORDS.noService }] : []),
        ...(isUnderWay ? [{ text: 'Loading…' }] : []),
        ...(typed && found.length === 0 && !isUnderWay ? [{ text: WORDS.none }] : []),
      ],
      search: services && services.length > 0 ? typed : undefined,
      rows: [
        ...own,
        ...(services?.length === 0 ? [{ id: 'setUp', label: 'Set Up a Speech Service', run: () => this.openServices() }] : []),
        ...(problems.length > 0 && !typed ? [{ id: 'again', label: 'Try again', run: () => void this.load() }] : []),
        ...found,
      ],
    };
  }

  private openServices(): void {
    openSpeechScreen(this.tui, {
      renderNow: this.renderNow,
      closeModal: () => {
        this.show();
        void this.load();
      },
    });
  }

  private rowsOf({ service, list }: ListOfService, language: string, typed: string): readonly Row[] {
    if (!list) return [];
    const kept = this.rows.get(service) ?? new KeptRows<SpeechVoice>();
    this.rows.set(service, kept);
    const { value } = this;
    const rows = kept.of(
      findVoices(list.voices, language, typed, personsLanguage()),
      `${language} ${value?.service === service ? value.voice : ''}`,
      (voice) => this.rowOf(service, voice, language),
    );
    return headed(this.nameOf(service), rows);
  }

  private rowOf(service: string, voice: SpeechVoice, language: string): Row {
    const { value } = this;
    return {
      id: `${service}:${voice.voice}`,
      label: voice.name,
      detail: voiceAbout(voice, language),
      right: value?.service === service && value.voice === voice.voice ? '✓' : undefined,
      run: () => this.open({ at: 'voice', service, voice }),
    };
  }

  private readonly voicesOf = (service: string): readonly SpeechVoice[] | undefined => this.services?.find((one) => one.service === service)?.list?.voices;

  private voiceOf({ service, voice }: ChosenVoice): SpeechVoice {
    return this.voicesOf(service)?.find((one) => one.voice === voice) ?? unlistedVoice(voice);
  }

  private languagesView(): View {
    const now = this.languageNow();
    const typed = this.screen.search.toLowerCase();
    return {
      title: WORDS.language,
      lines: [],
      search: this.screen.search,
      rows: [{ language: '', name: WORDS.anyLanguage }, ...this.languages()]
        .filter(({ name }) => name.toLowerCase().includes(typed))
        .map(({ language, name }): Row => ({
          id: `language:${language}`,
          label: name,
          right: language === now ? '✓' : undefined,
          run: () => {
            this.language = language;
            this.back();
          },
        })),
    };
  }

  private speedView(): View {
    const { value } = this;
    return {
      title: WORDS.speed,
      lines: [],
      rows: VOICE_SPEEDS.map((speed): Row => ({
        id: `speed:${speed}`,
        label: speedName(speed),
        right: speed === (value?.speed ?? 1) ? '✓' : undefined,
        run: () => {
          this.back();
          if (value) this.choose({ service: value.service, voice: value.voice, ...(speed === 1 ? {} : { speed }) });
        },
      })),
    };
  }

  private voiceView(service: string, voice: SpeechVoice): View {
    const { value } = this;
    const isChosen = value?.service === service && value.voice === voice.voice;
    const speed = value?.speed ?? 1;
    return {
      title: voice.name,
      lines: [{ text: [this.nameOf(service), voiceAbout(voice, this.languageNow())].filter(Boolean).join(': ') }],
      rows: [
        this.playing
          ? { id: 'hear', label: 'Stop', run: () => this.playing?.abort() }
          : { id: 'hear', label: WORDS.hear, run: () => this.hear(service, voice, speed) },
        isChosen
          ? { id: 'take', label: 'It is the chosen voice', right: '✓', isMuted: true, run: () => this.back() }
          : {
            id: 'take',
            label: 'Use This Voice',
            run: () => {
              this.back();
              this.choose({ service, voice: voice.voice, ...(speed === 1 ? {} : { speed }) });
            },
          },
      ],
    };
  }

  private hear(service: string, voice: SpeechVoice, speed: number): void {
    const stopper = new AbortController();
    this.playing = stopper;
    this.say('One moment…');
    void this.call('voice.synthesize', voiceSample(service, voice, this.languageNow(), personsLanguage()), { signal: stopper.signal }).then(async (answer) => {
      if (stopper.signal.aborted || this.isOver()) return;
      this.say(undefined);
      const hadSpeed = await playSound(answer as { readonly mimeType: string; readonly audioBase64: string }, speed, stopper.signal);
      if (!hadSpeed) this.say(`It was played at its normal speed: mpv or FFmpeg is needed here to hear it at ${speedName(speed)}.`);
    }).catch((err: unknown) => {
      if (!stopper.signal.aborted && !this.isOver()) this.sayFailure(err);
    }).finally(() => {
      if (this.playing === stopper) this.playing = undefined;
      if (!this.isOver()) this.renderNow();
    });
  }

  private choose(value: ChosenVoice | null): void {
    this.work('Saving', async () => {
      await this.choice.choose(value);
      this.keepingRows(() => { this.value = value; });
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
}

/** Shows the voices to choose from, and gives the screen back with `goBack`. */
export function openVoiceScreen(tui: TuiSessionState, renderNow: () => void, choice: VoiceChoice): void {
  new VoiceScreen(tui, renderNow, choice).begin();
}
