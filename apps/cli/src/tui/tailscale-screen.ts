/** Tailscale on the computer GoodVibes runs on, as pages of the terminal app: what is open to the person's own devices, and which there are. */
import { isUnknownMethod, whyNotDone, whyNotLoaded } from '@goodvibes/client-runtime';
import {
  aboutClosing,
  closeToTailscale,
  OPENINGS_READ_EVERY_MS,
  openToTailscale,
  portIn,
  portOfService,
  readOpenings,
  standsAs,
  tailscaleDeviceName,
  tailscaleText,
  TAILSCALE_MODULE,
  TAILSCALE_WORDS as WORDS,
  type TailscaleNetwork,
  type TailscaleOpening,
} from '@goodvibes/client-runtime/tailscale';
import { unrefTimer } from '@goodvibes/contracts';
import { failedNotice } from './modals/notice.ts';
import { askFirst, copyText, headed, switchedOff } from './page-components.ts';
import { PagesScreen, type ChangeKind, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page = { readonly at: 'start' | 'open' } | { readonly at: 'opening' | 'close'; readonly opening: TailscaleOpening };
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

const DEVICES = 'Your Tailscale devices';

class TailscaleScreen extends PagesScreen<Page> {
  readonly name = 'Tailscale';
  private network: TailscaleNetwork | undefined;
  private openings: readonly TailscaleOpening[] | undefined;
  private problem: { readonly what: string; readonly why: string } | undefined;
  private isOff = false;
  private port: string;
  /** Counts the readings; the newest is shown. */
  private turn = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'start' });
    this.port = String(portOfService(this.client.getActiveRoute()?.httpBaseUrl));
  }

  begin(): void {
    this.show();
    void this.load();
  }

  protected leave(): void {
    clearTimeout(this.timer);
    this.actions.closeModal(null);
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined) void this.load();
  }

  private async load(): Promise<void> {
    clearTimeout(this.timer);
    const turn = ++this.turn;
    const put = (change: () => void): void => { if (turn === this.turn) this.keepingRows(change); };
    let what = DEVICES;
    try {
      const network = await this.call('tailscale.status', {}) as TailscaleNetwork;
      put(() => {
        this.network = network;
        this.isOff = false;
      });
      what = 'The addresses that are open';
      const { open } = await readOpenings(this.call);
      put(() => {
        this.openings = open;
        this.problem = undefined;
      });
    } catch (err) {
      put(() => {
        this.isOff = isUnknownMethod(err);
        this.problem = this.isOff ? undefined : { what, why: whyNotLoaded(err) };
      });
    }
    this.lookLater(turn);
  }

  /** Reads again and again what is open, and the rest when Tailscale stands differently by that or gives no answer. */
  private async look(): Promise<void> {
    if (this.isOver()) return;
    const turn = ++this.turn;
    const isAway = (): boolean => this.client.getState().connection !== 'connected';
    const now = this.problem || isAway() ? undefined : await readOpenings(this.call).catch(() => undefined);
    if (turn !== this.turn) return;
    if (now && this.network && standsAs(this.network, now)) this.keepingRows(() => { this.openings = now.open; });
    else if (!isAway()) {
      await this.load();
      return;
    }
    this.lookLater(turn);
  }

  private lookLater(turn: number): void {
    if (turn !== this.turn || this.isOver() || this.isOff) return;
    this.timer = setTimeout(() => void this.look(), OPENINGS_READ_EVERY_MS);
    unrefTimer(this.timer);
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'start': return this.startView();
      case 'open': return this.openView();
      case 'opening': return this.openingView(page.opening);
      // It can have been closed elsewhere while it is asked about here
      case 'close': return this.openAt(page.opening)?.leadsTo !== page.opening.leadsTo ? this.openingView(page.opening) : askFirst({
        title: 'Close it to your Tailscale devices?',
        about: aboutClosing(page.opening.address),
        label: 'Close it',
        back: () => this.back(),
        act: () => this.change('Closing it', () => closeToTailscale(this.call, page.opening)),
      });
    }
  }

  private openAt({ address }: TailscaleOpening): TailscaleOpening | undefined {
    return this.openings?.find((one) => one.address === address);
  }

  private startView(): View {
    const { network, openings, problem, isOff } = this;
    if (isOff) return switchedOff(WORDS.isOff, () => this.switchOn());
    return {
      title: '',
      lines: [
        ...(network && problem?.what !== DEVICES ? [{ text: tailscaleText(network) }] : []),
        ...(problem
          ? [{ text: whyNotDone(`${problem.what} could not be loaded`, problem.why), isWarning: true }]
          : openings ? [] : [{ text: 'Loading…' }]),
      ],
      rows: [
        ...(problem ? [{ id: 'again', label: 'Try again', run: () => void this.load() }] : []),
        ...(network && this.mayDoEverything ? [{ id: 'open', label: 'Open GoodVibes on your Tailscale devices…', run: () => this.open({ at: 'open' }) }] : []),
        ...headed('Open to them now', (openings ?? []).map((opening) => ({
          id: `opening:${opening.address}`,
          label: opening.address,
          detail: opening.leadsTo ? `Leads to ${opening.leadsTo}` : '',
          // Beside a long address there is no room for more, and this has to be seen
          right: opening.isPublic ? 'public' : undefined,
          run: () => this.open({ at: 'opening', opening }),
        }))),
        ...headed(DEVICES, (network?.peers ?? []).map((device) => ({
          id: `device:${device.id}`, label: tailscaleDeviceName(device), right: device.online ? 'online' : 'offline', isMuted: !device.online,
        }))),
        ...(network?.peers.length === 0 ? [{ id: 'none', heading: DEVICES, label: WORDS.noDevices, isMuted: true }] : []),
      ],
    };
  }

  private openView(): View {
    return {
      title: 'Open GoodVibes on your Tailscale devices',
      lines: [{ text: WORDS.aboutOpening }],
      rows: [
        this.field({ id: 'port', label: WORDS.port, value: this.port, help: WORDS.aboutPort }, (text) => { this.port = text; }),
        {
          id: 'do',
          label: 'Open it to them',
          decides: true,
          run: () => {
            const port = portIn(this.port);
            if (port === undefined) this.say(failedNotice('A port is a number from 1 to 65535.'));
            else this.change('Opening it', () => openToTailscale(this.call, port));
          },
        },
      ],
    };
  }

  private openingView(before: TailscaleOpening): View {
    const { address } = before;
    const opening = this.openAt(before);
    if (!opening) return { title: 'Open to them', lines: [{ text: `${address} is closed.`, isWarning: true }], rows: [] };
    const { leadsTo, isPublic } = opening;
    return {
      title: 'Open to them',
      lines: [
        { text: address },
        ...(leadsTo ? [{ text: `It leads to ${leadsTo}.` }] : []),
        ...(isPublic ? [{ text: WORDS.isPublic, isWarning: true }] : []),
      ],
      rows: [
        { id: 'copy', label: 'Copy the address', run: () => copyText(this.tui, address, 'the address', (notice) => this.say(notice)) },
        ...(this.mayDoEverything ? [{ id: 'close', label: 'Close it', isDanger: true, run: () => this.open({ at: 'close', opening }) }] : []),
      ],
    };
  }

  private change(doing: string, act: () => Promise<string>): void {
    const back = this.backFromHere(this.screen.path.length - 1);
    this.work(doing, async () => {
      const said = await act();
      await this.load();
      back();
      return said;
    });
  }

  private switchOn(): void {
    this.work('Switching it on', async () => {
      await this.call('modules.setEnabled', { moduleId: TAILSCALE_MODULE, enabled: true });
      await this.load();
      return 'Tailscale is switched on in GoodVibes';
    });
  }
}

export function openTailscaleScreen(tui: TuiSessionState, actions: Actions): void {
  new TailscaleScreen(tui, actions).begin();
}
