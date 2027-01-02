/**
 * Speaking with GoodVibes, as pages of the terminal app: what listens, writes down, answers and speaks, each chosen for itself,
 * and the services that do it with what each one needs.
 */
import {
  askOwnServers,
  isUnknownMethod,
  keyFieldHelp,
  ownServerLine,
  readNamesInEnvironment,
  readSpeechServices,
  removeOwnServer,
  saveOwnServer,
  saveSpeechService,
  SPEECH_WORDS as WORDS,
  speechServiceDoes,
  speechServiceName,
  speechServiceNeeds,
  speechServiceStands,
  VOICE_MODULE,
  whyNotDone,
  whyNotLoaded,
  type SpeechService,
} from '@goodvibes/client-runtime';
import { speedName, VOICE_SPEEDS } from '@goodvibes/client-runtime/speech-voices';
import {
  answeringPrograms,
  choicesFor,
  missingFor,
  modelsFor,
  otherService,
  otherVoice,
  PART_WORDS,
  readAcpAgents,
  readVoiceParts,
  saveVoiceParts,
  whyNotFor,
  type SpeechPart,
  type VoiceParts,
} from '@goodvibes/client-runtime/voice-pipeline';
import { speechLanguage, speechLanguageChoices, speechLanguageName, typedSecret, type SpeechVoice, type SpeechVoices } from '@goodvibes/contracts';
import { openAnsweringScreen } from './answering-screen.ts';
import { failedNotice } from './modals/notice.ts';
import { askFirst, headed, switchedOff } from './page-components.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';
import { openVoiceScreen } from './voice-screen.ts';

type WithModel = 'writer' | 'reader';
type Page =
  | { readonly at: 'services' | 'language' | 'early' | 'speed' }
  | { readonly at: 'part'; readonly part: SpeechPart }
  | { readonly at: 'model'; readonly part: WithModel }
  /** `part` is what it is set up for. */
  | { readonly at: 'service'; readonly id: string; readonly part?: SpeechPart | undefined }
  | { readonly at: 'server'; readonly id?: string | undefined; readonly part?: SpeechPart | undefined }
  | { readonly at: 'remove'; readonly id: string };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

const NOTHING = 'None is set up';
const ABOUT: Readonly<Record<SpeechPart, string>> = { listener: PART_WORDS.aboutListener, writer: PART_WORDS.aboutWriter, reader: PART_WORDS.aboutReader };
const AUTOMATIC = 'Automatic';

class SpeechScreen extends PagesScreen<Page> {
  readonly name = WORDS.title;
  private services: readonly SpeechService[] | undefined;
  private parts: VoiceParts | undefined;
  /** Of the service that speaks, for the name of the voice: some know theirs by a row of letters. */
  private voices: { readonly of: string; readonly list: readonly SpeechVoice[] } | undefined;
  /** Of the programs, for choosing what answers. */
  private agents: ReadonlyMap<string, string> = new Map();
  private problem: string | undefined;
  private isOff = false;
  private typed: Readonly<Record<string, string>> = {};
  /** The key of a server of the user's own is to go when it is saved. */
  private isKeyRemoved = false;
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
    // Without them only the programs GoodVibes knows itself are there to choose for
    void readAcpAgents(this.call).then((agents) => { this.agents = agents; }, () => {});
    // What is new of them comes as a change. Why one can't be used stands beside it.
    void askOwnServers(this.call).catch(() => {});
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined || kind === 'speech') void this.load();
  }

  protected override isFilledIn({ at }: Page): boolean {
    return (at === 'service' || at === 'server') && Object.values(this.typed).some(Boolean);
  }

  private async load(): Promise<void> {
    const turn = ++this.turn;
    const put = (change: () => void): void => { if (turn === this.turn) this.keepingRows(change); };
    try {
      const [services, parts] = await Promise.all([readSpeechServices(this.call), readVoiceParts(this.call)]);
      put(() => {
        this.services = services;
        this.parts = parts;
        this.problem = undefined;
        this.isOff = false;
      });
      void this.loadVoices(parts);
    } catch (err) {
      put(() => {
        this.isOff = isUnknownMethod(err);
        this.problem = this.isOff ? undefined : whyNotLoaded(err);
      });
    }
  }

  private async loadVoices({ reader, voice }: VoiceParts): Promise<void> {
    if (!reader || !voice || this.voices?.of === reader) return;
    const { voices } = await this.call('voice.voices', { provider: reader }).catch(() => ({ voices: [] })) as SpeechVoices;
    this.keepingRows(() => { this.voices = { of: reader, list: voices }; });
  }

  private voiceName({ reader, voice }: VoiceParts): string {
    const known = this.voices?.of === reader ? this.voices.list : [];
    return known.find((one) => one.voice === voice)?.name ?? voice;
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'services': return this.servicesView();
      case 'part': return this.partView(page.part);
      case 'model': return this.modelView(page.part);
      case 'language': return this.languageView();
      case 'early': return this.earlyView();
      case 'speed': return this.speedView();
      case 'service': return this.serviceView(page.id, page.part);
      case 'server': return this.serverView(page.id, page.part);
      case 'remove': return this.removeView(page.id);
    }
  }

  private servicesView(): View {
    const { services, parts, problem, isOff } = this;
    if (isOff) return switchedOff(WORDS.isOff, () => this.switchOn());
    return {
      title: '',
      lines: [
        ...(problem ? [{ text: whyNotDone('The speech services could not be loaded', problem), isWarning: true }] : services ? [{ text: PART_WORDS.about }] : [{ text: 'Loading…' }]),
      ],
      rows: [
        ...(problem ? [{ id: 'again', label: 'Try again', run: () => void this.load() }] : []),
        ...(services && parts ? headed(PART_WORDS.title, this.partRows(services, parts)) : []),
        ...headed('Services', [
          ...(services ?? []).map((service): Row => this.serviceRow(service)),
          ...(services && this.mayDoEverything ? [this.ownServerRow()] : []),
        ]),
      ],
    };
  }

  private serviceRow(service: SpeechService, part?: SpeechPart): Row {
    const { id, available, server } = service;
    return {
      id: `service:${id}`,
      label: speechServiceName(id, this.services),
      detail: server ? server.problem ?? ownServerLine(service) : speechServiceDoes(service),
      right: server ? undefined : speechServiceStands(service),
      isMuted: !server && !available,
      isWarning: server?.problem !== undefined,
      run: !this.mayDoEverything ? undefined : () => {
        this.typed = {};
        this.isKeyRemoved = false;
        this.open(server ? { at: 'server', id, part } : { at: 'service', id, part });
      },
    };
  }

  private ownServerRow(part?: SpeechPart): Row {
    return {
      id: 'own',
      label: `${WORDS.own}…`,
      detail: WORDS.aboutOwn,
      run: () => {
        this.typed = {};
        this.isKeyRemoved = false;
        this.open({ at: 'server', part });
      },
    };
  }

  private partRows(services: readonly SpeechService[], parts: VoiceParts): readonly Row[] {
    /** Without full rights it says how it stands, all in one row. */
    const leading = (row: Row, how: ReadonlyArray<string | false> = []): Row => (this.mayDoEverything
      ? { ...row, label: `${row.label}…` }
      : { ...row, run: undefined, right: [row.right, ...how].filter(Boolean).join(', ') });
    const row = (part: SpeechPart): Row => {
      const model = part === 'listener' ? '' : part === 'writer' ? parts.writingModel : parts.readingModel;
      const chosen = choicesFor(part, services, parts[part], NOTHING).find(({ id }) => id === parts[part]);
      return leading({
        id: `part:${part}`,
        label: PART_WORDS[part],
        detail: ABOUT[part],
        right: [chosen?.name, model].filter(Boolean).join(', '),
        run: () => this.open({ at: 'part', part }),
      }, part === 'writer' ? [parts.language !== '' && this.languageNow(parts)] : part === 'reader' ? [this.voiceName(parts), parts.speed !== 1 && speedName(parts.speed)] : []);
    };
    const answering = Object.keys(parts.answering).length;
    return [
      row('listener'),
      row('writer'),
      leading({
        id: 'answering',
        label: PART_WORDS.answering,
        detail: PART_WORDS.aboutAnswering,
        right: answering === 0 ? PART_WORDS.asInChat : `chosen for ${answering === 1 ? 'one program' : `${answering} programs`}`,
        run: () => this.openAnswering(parts),
      }),
      row('reader'),
      leading({ id: 'early', label: PART_WORDS.early, detail: PART_WORDS.aboutEarly, right: parts.early ? 'on' : 'off', run: () => this.open({ at: 'early' }, parts.early ? 0 : 1) }),
    ];
  }

  private partView(part: SpeechPart): View {
    const { services = [], parts } = this;
    if (!parts) return { title: PART_WORDS[part], lines: [{ text: 'Loading…' }], rows: [] };
    const chosen = parts[part];
    const problem = services.find(({ id }) => id === chosen)?.server?.problem;
    const models = part === 'listener' ? undefined : modelsFor(part, services, chosen);
    return {
      title: PART_WORDS[part],
      lines: [
        { text: ABOUT[part] },
        ...(part === 'listener' ? [{ text: PART_WORDS.noListener }] : []),
        ...(problem === undefined ? [] : [{ text: problem, isWarning: true }]),
      ],
      rows: [
        ...headed('Which one', choicesFor(part, services, chosen, NOTHING).map(({ id, name }): Row => ({
          id: `take:${id}`,
          label: name,
          right: id === chosen ? '✓' : undefined,
          run: () => { if (id !== chosen) this.change(otherService(part, id)); },
        }))),
        ...headed('How', [
          ...(models && part !== 'listener' ? [{
            id: 'model',
            label: `${PART_WORDS.model}…`,
            right: (part === 'writer' ? parts.writingModel : parts.readingModel) || PART_WORDS.usualModel,
            run: () => this.open({ at: 'model', part }),
          }] : []),
          ...(part === 'writer' ? [{
            id: 'language',
            label: `${PART_WORDS.language}…`,
            right: this.languageNow(parts),
            run: () => this.open({ at: 'language' }),
          }] : []),
          ...(part === 'reader' ? [
            { id: 'voice', label: `${PART_WORDS.voice}…`, right: this.voiceName(parts) || PART_WORDS.anyVoice, run: () => this.openVoice(parts) },
            { id: 'speed', label: `${PART_WORDS.speed}…`, right: speedName(parts.speed), run: () => this.open({ at: 'speed' }, Math.max(0, VOICE_SPEEDS.findIndex((speed) => speed === parts.speed))) },
          ] : []),
        ]),
        ...headed(`${PART_WORDS.add} another one`, [
          ...missingFor(part, services).map((service) => this.serviceRow(service, part)),
          this.ownServerRow(part),
        ]),
      ],
    };
  }

  private languageNow({ language }: VoiceParts): string {
    const tag = speechLanguage(language);
    return tag ? speechLanguageName(tag) : AUTOMATIC;
  }

  private modelView(part: WithModel): View {
    const { services = [], parts } = this;
    const which = part === 'writer' ? 'writingModel' : 'readingModel';
    const chosen = parts?.[which] ?? '';
    const models = (parts && modelsFor(part, services, parts[part])) ?? [];
    const take = (model: string): void => {
      this.back();
      this.change({ [which]: model });
    };
    return {
      title: `${PART_WORDS[part]}: ${PART_WORDS.model.toLowerCase()}`,
      lines: [],
      rows: [
        ...['', ...models, ...(chosen && !models.includes(chosen) ? [chosen] : [])].map((model): Row => ({
          id: `model:${model}`,
          label: model || PART_WORDS.usualModel,
          right: model === chosen ? '✓' : undefined,
          run: () => take(model),
        })),
        this.field({ id: 'other', label: PART_WORDS.otherModel, value: '', whenEmpty: 'type its name' }, (model) => { if (model) take(model); }),
      ],
    };
  }

  private languageView(): View {
    const chosen = speechLanguage(this.parts?.language) ?? '';
    const typed = this.screen.search.trim().toLowerCase();
    return {
      title: PART_WORDS.language,
      lines: [{ text: PART_WORDS.aboutLanguage }],
      search: this.screen.search,
      rows: [{ tag: '', name: AUTOMATIC }, ...speechLanguageChoices()].filter(({ name }) => name.toLowerCase().includes(typed)).map(({ tag, name }): Row => ({
        id: `language:${tag}`,
        label: name,
        right: tag === chosen ? '✓' : undefined,
        run: () => {
          this.back();
          this.change({ language: tag });
        },
      })),
    };
  }

  /** On a page of its own, as what it costs has to be read before it is switched on. */
  private earlyView(): View {
    return {
      title: PART_WORDS.early,
      lines: [{ text: PART_WORDS.aboutEarly }],
      rows: [true, false].map((early): Row => ({
        id: `early:${early}`,
        label: early ? 'On' : 'Off',
        right: early === this.parts?.early ? '✓' : undefined,
        run: () => {
          this.back();
          this.change({ early });
        },
      })),
    };
  }

  private speedView(): View {
    return {
      title: PART_WORDS.speed,
      lines: [],
      rows: VOICE_SPEEDS.map((speed): Row => ({
        id: `speed:${speed}`,
        label: speedName(speed),
        right: speed === this.parts?.speed ? '✓' : undefined,
        run: () => {
          this.back();
          this.change({ speed });
        },
      })),
    };
  }

  /** Comes back to this screen as it was. */
  private readonly comeBack = (): void => {
    this.show();
    void this.load();
  };

  private openVoice({ reader, voice, speed }: VoiceParts): void {
    openVoiceScreen(this.tui, this.renderNow, {
      value: voice && reader ? { service: reader, voice, ...(speed === 1 ? {} : { speed }) } : null,
      unset: { name: PART_WORDS.anyVoice, about: PART_WORDS.anyVoiceAbout },
      choose: async (chosen) => { if (this.parts) await this.save(otherVoice(this.parts, chosen ? { speed: this.parts.speed, ...chosen } : null)); },
      goBack: this.comeBack,
    });
  }

  private openAnswering({ answering }: VoiceParts): void {
    openAnsweringScreen(this.tui, this.renderNow, {
      programs: answeringPrograms(this.client.getState().drivers, this.agents, answering),
      value: answering,
      unset: PART_WORDS.asInChat,
      choose: (value) => this.save({ answering: value }),
      goBack: this.comeBack,
    });
  }

  private async save(change: Partial<VoiceParts>): Promise<void> {
    await saveVoiceParts(this.call, change);
    this.turn += 1;
    this.keepingRows(() => { if (this.parts) this.parts = { ...this.parts, ...change }; });
  }

  private change(change: Partial<VoiceParts>): void {
    this.work('Saving', async () => {
      await this.save(change);
      return 'Saved';
    });
  }

  private switchOn(): void {
    this.work('Switching it on', async () => {
      await this.call('modules.setEnabled', { moduleId: VOICE_MODULE, enabled: true });
      await this.load();
      return 'Voice is switched on';
    });
  }

  private serviceView(id: string, part: SpeechPart | undefined): View {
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
        { id: 'save', label: 'Save', decides: true, run: () => this.saveService(id, part) },
      ],
    };
  }

  private saveService(id: string, part: SpeechPart | undefined): void {
    const { typed } = this;
    if (!Object.values(typed).some((text) => text.trim())) {
      this.say(failedNotice('Fill it in first.'));
      return;
    }
    this.keep(part, async () => ({ id, said: await saveSpeechService(this.call, id, typed) }));
  }

  /** What was just set up for a part does it from now on, unless it can't. */
  private keep(part: SpeechPart | undefined, save: () => Promise<{ readonly id: string; readonly said: string }>): void {
    const { typed } = this;
    const back = this.backFromHere();
    this.work('Saving', async () => {
      const { id, said } = await save();
      if (this.typed === typed) this.typed = {};
      const why = part && await whyNotFor(this.call, part, id);
      if (part && why === undefined) await this.save(otherService(part, id));
      await this.load();
      if (!this.isFilledIn(this.page) && !this.screen.editor) back();
      return { said: [said, why].filter(Boolean).join(' '), isPartly: why !== undefined };
    });
  }

  private serverView(id: string | undefined, part: SpeechPart | undefined): View {
    const service = this.services?.find((one) => one.id === id);
    const { server } = service ?? {};
    const { typed } = this;
    const fill = (key: string) => (text: string): void => { this.typed = { ...this.typed, [key]: text }; };
    const hasKey = server?.hasKey === true && !this.isKeyRemoved;
    return {
      title: service?.name ?? WORDS.own,
      lines: [
        ...(service ? [] : [{ text: WORDS.aboutOwn }]),
        ...(server?.problem === undefined ? [] : [{ text: server.problem, isWarning: true }]),
        ...(service && ownServerLine(service) ? [{ text: `${service.name} ${ownServerLine(service)}` }] : []),
      ],
      rows: [
        this.field({ id: 'address', label: WORDS.ownAddress, value: typed['address'] ?? server?.address ?? '', help: `Such as ${WORDS.ownAddressExample}` }, fill('address')),
        this.field({ id: 'name', label: WORDS.ownName, value: typed['name'] ?? service?.name ?? '', help: WORDS.aboutOwnName, whenEmpty: 'if you like' }, fill('name')),
        this.field({ id: 'key', label: 'Key', value: typed['key'] ?? '', help: WORDS.aboutOwnKey, whenEmpty: hasKey ? 'not changed' : 'none', isSecret: true }, (text) => {
          this.isKeyRemoved = false;
          fill('key')(typedSecret(text));
        }),
        ...(hasKey && !typed['key'] ? [{ id: 'dropKey', label: 'Remove the Key', run: () => { this.isKeyRemoved = true; this.renderNow(); } }] : []),
        { id: 'save', label: 'Save', decides: true, run: () => this.saveServer(service, part) },
        ...(service ? [{ id: 'remove', label: 'Remove…', isDanger: true, run: () => this.open({ at: 'remove', id: service.id }) }] : []),
      ],
    };
  }

  private saveServer(service: SpeechService | undefined, part: SpeechPart | undefined): void {
    const { typed, isKeyRemoved } = this;
    const address = (typed['address'] ?? service?.server?.address ?? '').trim();
    if (!address) {
      this.say(failedNotice('It needs an address.'));
      return;
    }
    const name = typed['name'] ?? service?.name ?? '';
    const key = typed['key'] || (isKeyRemoved ? null : undefined);
    this.keep(part, async () => ({
      id: await saveOwnServer(this.call, { id: service?.id, address, name, key }),
      said: service ? 'Saved your speech server.' : 'Added your speech server.',
    }));
  }

  private removeView(id: string): View {
    return askFirst({
      title: `Remove ${speechServiceName(id, this.services)}?`,
      about: 'GoodVibes forgets its address and its key. The server itself stays as it is.',
      label: 'Remove it',
      back: () => this.back(),
      act: () => {
        const back = this.backFromHere(2);
        this.work('Removing', async () => {
          await removeOwnServer(this.call, id);
          await this.load();
          back();
          return 'Removed the speech server';
        });
      },
    });
  }
}

export function openSpeechScreen(tui: TuiSessionState, actions: Actions): void {
  new SpeechScreen(tui, actions).begin();
}
