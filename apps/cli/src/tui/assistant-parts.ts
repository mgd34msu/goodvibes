/** What the setup of the assistant and its settings have in common in the terminal app: what it looks at, its briefing, and what goes to which channel. */
import {
  ASSISTANT_WORDS, CHANNEL_GETS, channelGets, channelKindName, figureChoiceName, isUnknownMethod, loadAssistantSources, lookedAtParts, withChannel,
  type AssistantFigureLook, type AssistantSources, type ChannelGets, type LookedAt, type MessagingChannel,
} from '@goodvibes/client-runtime';
import type { AssistantChannel, AssistantLook, AssistantLooksAt } from '@goodvibes/contracts';
import { openCalendarScreen } from './calendar-screen.ts';
import { openMailboxes } from './mailboxes.ts';
import type { Field, Row as PagesRow, View as PagesView } from './pages.ts';
import type { TuiSessionState } from './tui-state.ts';
import { openWatchedChecks } from './watched-checks-screen.ts';

type Row = PagesRow<unknown>;
type View = PagesView<unknown>;

/** The page these rows stand on. */
interface PartsPage {
  readonly tui: TuiSessionState;
  readonly renderNow: () => void;
  /** Shows it again, after something else stood in its place. */
  readonly showAgain: () => void;
  readonly work: (doing: string, work: () => Promise<string>) => void;
  readonly keepingRows: (change: () => void) => void;
}

const EYES: Readonly<Record<AssistantFigureLook['eyes'], string>> = {
  dots: 'small eyes', wide: 'eyes wide open', happy: 'happy eyes', sleepy: 'sleepy eyes', wink: 'winks', stars: 'stars for eyes',
};

/** "Round, blue, happy eyes, glasses" */
export const lookText = (look: AssistantLook): string => (look.kind === 'picture'
  ? 'A picture of your own'
  : [figureChoiceName(look.shape), look.color, EYES[look.eyes], ...(look.extra === 'none' ? [] : [look.extra])].join(', '));

/** A sentence beside the name of a row, as all others of the terminal app. */
export const rowText = (sentence: string): string => sentence.replace(/\.$/, '');

export class AssistantParts {
  private sources: AssistantSources | undefined;
  /** They are read, or can't be. */
  private isLookedUp = false;
  /** Undefined until they are read. */
  private channels: readonly MessagingChannel[] | undefined;

  constructor(private readonly page: PartsPage) {}

  /** What can't be read is missing here, and the page that it belongs to says why. */
  async load(): Promise<void> {
    const { client } = this.page.tui;
    await Promise.all([
      loadAssistantSources(client).catch(() => this.sources).then((sources) => this.page.keepingRows(() => {
        this.sources = sources;
        this.isLookedUp = true;
      })),
      client.call<{ readonly profiles: readonly MessagingChannel[] }>('channels.listProfiles', {})
        // Channels are switched off until the first one is set up
        .then(({ profiles }) => profiles, (err: unknown) => { if (isUnknownMethod(err)) return []; throw err; })
        .then((channels) => this.page.keepingRows(() => { this.channels = channels; })),
    ].map((reading) => reading.catch(() => {})));
  }

  looksAtRows(chosen: AssistantLooksAt, change: (chosen: AssistantLooksAt) => void): readonly Row[] {
    return lookedAtParts(this.sources).flatMap((one): readonly Row[] => {
      const { part, name, text, offModule, connect } = one;
      const isOn = chosen[part] && offModule === undefined;
      return [
        {
          id: `looks:${part}`,
          label: name,
          detail: rowText(text),
          // Before it is known what is switched off, it would say the wrong thing
          right: this.isLookedUp ? (isOn ? 'on' : 'off') : '',
          run: () => (isOn ? change({ ...chosen, [part]: false }) : this.turnOn(one, () => change({ ...chosen, [part]: true }))),
        },
        ...(connect && this.sources ? [{ id: `connect:${part}`, label: `${connect}…`, run: () => this.connect(part) }] : []),
      ];
    });
  }

  private turnOn({ name, offModule }: LookedAt, change: () => void): void {
    if (offModule === undefined) {
      change();
      return;
    }
    this.page.work('Switching it on', async () => {
      await this.page.tui.client.call('modules.setEnabled', { moduleId: offModule, enabled: true });
      change();
      await this.load();
      return `${name} is switched on`;
    });
  }

  private connect(part: LookedAt['part']): void {
    const { tui, renderNow } = this.page;
    const back = (): void => {
      this.page.showAgain();
      void this.load();
    };
    if (part === 'mail') openMailboxes(tui, renderNow, back);
    else if (part === 'calendar') openCalendarScreen(tui, { renderNow, closeModal: back }, { at: 'calendars' });
    else openWatchedChecks(tui, renderNow, back);
  }

  /** One for each, with what it gets. Nothing as long as there is no channel. */
  channelRows(chosen: readonly AssistantChannel[], open: (channel: MessagingChannel) => void): readonly Row[] {
    return (this.channels ?? []).map((channel) => ({
      id: `channel:${channel.id}`,
      label: channel.label,
      detail: `${channelKindName(channel.kind)}${channel.enabled ? '' : ', switched off'}`,
      right: getsName(channelGets(chosen, channel.id)),
      run: () => open(channel),
    }));
  }

  get hasNoChannel(): boolean {
    return this.channels?.length === 0;
  }
}

const getsName = (gets: ChannelGets): string => CHANNEL_GETS.find(([choice]) => choice === gets)?.[1] ?? '';

export const channelView = ({ id, label }: MessagingChannel, chosen: readonly AssistantChannel[], choose: (chosen: AssistantChannel[]) => void): View => ({
  title: label,
  lines: [{ text: 'What it writes by itself comes to your phone, and here as well:' }],
  rows: CHANNEL_GETS.map(([gets, name]) => ({
    id: gets,
    label: name,
    right: channelGets(chosen, id) === gets ? '✓' : undefined,
    run: () => choose(withChannel(chosen, id, gets)),
  })),
});

/** Whether there is a briefing, and when. Switched on again, it comes when it came `last`. */
export const briefingRows = (
  time: string | null,
  last: string,
  field: (field: Field, save: (text: string) => void) => Row,
  change: (time: string | null) => void,
): readonly Row[] => [
  { id: 'briefing', label: ASSISTANT_WORDS.briefing, detail: ASSISTANT_WORDS.aboutBriefing, right: time === null ? 'off' : 'on', run: () => change(time === null ? last : null) },
  ...(time === null ? [] : [field({
    id: 'briefing-time',
    label: 'Time of the briefing',
    value: time,
    help: 'Such as 08:00.',
    problemOf: (text) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(text.trim()) ? undefined : 'The time is written like 08:00'),
  }, change)]),
];
