/** Tailscale on the computer GoodVibes runs on, as pages of the terminal app: what is open to the person's own devices, and which there are. */
import { isUnknownMethod, whyNotDone, whyNotLoaded } from '@goodvibes/client-runtime';
import {
  aboutClosing,
  closeToTailscale,
  openToTailscale,
  portIn,
  portOfService,
  readOpenings,
  tailscaleDeviceName,
  tailscaleText,
  TAILSCALE_MODULE,
  TAILSCALE_WORDS as WORDS,
  type TailscaleNetwork,
  type TailscaleOpening,
} from '@goodvibes/client-runtime/tailscale';
import { failedNotice } from './modals/notice.ts';
import { askFirst, copyText, headed, switchedOff } from './page-parts.ts';
import { PagesScreen, type ChangeKind, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page = { readonly at: 'start' | 'open' } | { readonly at: 'opening' | 'close'; readonly opening: TailscaleOpening };
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

class TailscaleScreen extends PagesScreen<Page> {
  readonly name = 'Tailscale';
  private network: TailscaleNetwork | undefined;
  private openings: readonly TailscaleOpening[] | undefined;
  private problem: string | undefined;
  private isOff = false;
  private port: string;
  /** Counts the readings; the newest is shown. */
  private turn = 0;

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'start' });
    this.port = String(portOfService(this.client.getActiveRoute()?.httpBaseUrl));
  }

  begin(): void {
    this.show();
    void this.load();
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined) void this.load();
  }

  private async load(): Promise<void> {
    const turn = ++this.turn;
    const put = (change: () => void): void => { if (turn === this.turn) this.keepingRows(change); };
    try {
      const network = await this.call('tailscale.status', {}) as TailscaleNetwork;
      put(() => {
        this.network = network;
        this.isOff = false;
      });
      const openings = await readOpenings(this.call);
      put(() => {
        this.openings = openings;
        this.problem = undefined;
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
      case 'start': return this.startView();
      case 'open': return this.openView();
      case 'opening': return this.openingView(page.opening);
      case 'close': return askFirst({
        title: 'Close it to your Tailscale devices?',
        about: aboutClosing(page.opening.address),
        label: 'Close it',
        back: () => this.back(),
        act: () => this.change('Closing it', () => closeToTailscale(this.call, page.opening)),
      });
    }
  }

  private startView(): View {
    const { network, openings, problem, isOff } = this;
    if (isOff) return switchedOff(WORDS.isOff, () => this.switchOn());
    return {
      title: '',
      lines: [
        ...(network ? [{ text: tailscaleText(network) }] : []),
        ...(problem
          ? [{ text: whyNotDone(network ? 'The addresses that are open could not be loaded' : 'Your Tailscale devices could not be loaded', problem), isWarning: true }]
          : openings ? [] : [{ text: 'Loading…' }]),
      ],
      rows: [
        ...(problem ? [{ id: 'again', label: 'Try again', run: () => void this.load() }] : []),
        ...(network ? [{ id: 'open', label: 'Open GoodVibes on your Tailscale devices…', run: () => this.open({ at: 'open' }) }] : []),
        ...headed('Open to them now', (openings ?? []).map((opening) => ({
          id: `opening:${opening.address}`,
          label: opening.address,
          detail: opening.leadsTo ? `Leads to ${opening.leadsTo}` : '',
          // Beside a long address there is no room for more, and this has to be seen
          right: opening.isPublic ? 'public' : undefined,
          run: () => this.open({ at: 'opening', opening }),
        }))),
        ...headed('Your Tailscale devices', (network?.peers ?? []).map((device) => ({
          id: `device:${device.id}`, label: tailscaleDeviceName(device), right: device.online ? 'online' : 'offline', isMuted: !device.online,
        }))),
        ...(network?.peers.length === 0 ? [{ id: 'none', heading: 'Your Tailscale devices', label: WORDS.noDevices, isMuted: true }] : []),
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

  private openingView(opening: TailscaleOpening): View {
    const { address, leadsTo, isPublic } = opening;
    if (this.openings && !this.openings.some((one) => one.address === address)) {
      return { title: 'Open to them', lines: [{ text: `${address} is closed.`, isWarning: true }], rows: [] };
    }
    return {
      title: 'Open to them',
      lines: [
        { text: address },
        ...(leadsTo ? [{ text: `It leads to ${leadsTo}.` }] : []),
        ...(isPublic ? [{ text: WORDS.isPublic, isWarning: true }] : []),
      ],
      rows: [
        { id: 'copy', label: 'Copy the address', run: () => copyText(this.tui, address, 'the address', (notice) => this.say(notice)) },
        { id: 'close', label: 'Close it', isDanger: true, run: () => this.open({ at: 'close', opening }) },
      ],
    };
  }

  private change(doing: string, act: () => Promise<string>): void {
    this.work(doing, async () => {
      const said = await act();
      await this.load();
      const pages = this.screen.path.length - 1;
      if (!this.isOver() && pages > 0) this.back(pages);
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
