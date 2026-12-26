/** Reaching this computer from other devices, as pages of the terminal app: connecting one with a code, the paired ones, and the relay. */
import {
  aboutEndingCode,
  aboutRemovingDevice,
  aboutTakingBack,
  addressForDevices,
  CODE_SHOWN_MS,
  endRelayCode,
  lentLine,
  makePairingCode,
  makeRelayCode,
  PAIRING_WORDS,
  readLentDevices,
  readPairedDevices,
  readRelay,
  RELAY_WORDS,
  REMOTE_ACCESS_MODULE,
  removeDevice,
  renameDevice,
  rightsLine,
  saveRelayAddress,
  takeBackDevice,
  turnRelay,
  whyNotDone,
  whyNotLoaded,
  type PairedDevice,
  type RelayCode,
  type RelayStatus,
} from '@goodvibes/client-runtime';
import { unrefTimer, type LentDevice } from '@goodvibes/contracts';
import { withModule } from './modal-keys/loaders.ts';
import { failedNotice } from './modals/notice.ts';
import { askFirst, copyText, headed } from './page-parts.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page =
  | { readonly at: 'start' | 'pair' | 'made' }
  | { readonly at: 'device' | 'remove'; readonly device: PairedDevice }
  | { readonly at: 'takeBack'; readonly lent: LentDevice }
  | { readonly at: 'endCode'; readonly code: RelayCode };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

interface Made {
  readonly text: string;
  readonly picture: string;
  readonly about: string;
  readonly what: string;
}

/** The relay answers or goes away at any time, and doesn't tell. */
const RELAY_READ_MS = { connected: 5_000, connecting: 2_000 } as const;

const since = ({ createdAt }: PairedDevice): string => (createdAt === undefined ? '' : `Since ${new Date(createdAt).toLocaleDateString([], { dateStyle: 'medium' })}. `);

class RemoteScreen extends PagesScreen<Page> {
  readonly name = 'Remote Access';
  private devices: readonly PairedDevice[] | undefined;
  /** A device sees only itself. */
  private isOnlyOwn = false;
  private devicesProblem: string | undefined;
  private relay: { readonly status: RelayStatus; readonly codes: readonly RelayCode[] } | undefined;
  private relayProblem: string | undefined;
  /** The devices the agent may use. */
  private lent: readonly LentDevice[] | undefined;
  private lentProblem: string | undefined;
  /** Where another device opens this computer. */
  private address: string;
  private mayDoAll = true;
  private made: Made | undefined;
  private readonly turns = { devices: 0, relay: 0, lent: 0 };
  private relayTimer: ReturnType<typeof setTimeout> | undefined;
  private madeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'start' });
    const route = this.client.getActiveRoute();
    // A relay shows no pages, so nothing can be opened at its address.
    this.address = (route && route.kind !== 'relay' && addressForDevices(route.httpBaseUrl ?? route.url)?.address) || '';
  }

  begin(): void {
    this.show();
    void this.loadDevices();
    void this.loadLent();
    void this.loadRelay();
    void this.findAddress();
  }

  protected leave(): void {
    clearTimeout(this.relayTimer);
    clearTimeout(this.madeTimer);
    this.actions.closeModal(null);
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind !== undefined && kind !== 'devices') return;
    void this.loadDevices();
    void this.loadLent();
    // The codes of a device end with it.
    void this.loadRelay();
  }

  private async read<T>(part: 'devices' | 'relay' | 'lent', ask: () => Promise<T>, put: (answer: T | undefined, problem: string | undefined) => void): Promise<void> {
    const turn = ++this.turns[part];
    const { answer, problem } = await withModule(this.tui, REMOTE_ACCESS_MODULE, ask)
      .then((found) => ({ answer: found, problem: undefined }), (err: unknown) => ({ answer: undefined, problem: whyNotLoaded(err) }));
    if (turn === this.turns[part]) this.keepingRows(() => put(answer, problem));
  }

  private loadDevices(): Promise<void> {
    return this.read('devices', () => readPairedDevices(this.call), (answer, problem) => {
      this.devicesProblem = problem;
      if (!answer) return;
      this.devices = answer.devices;
      this.isOnlyOwn = answer.isOnlyOwn === true;
    });
  }

  private loadLent(): Promise<void> {
    return this.read('lent', () => readLentDevices(this.call), (answer, problem) => {
      this.lentProblem = problem;
      this.lent = answer ?? this.lent;
    });
  }

  private async loadRelay(): Promise<void> {
    await this.read('relay', () => readRelay(this.call), (answer, problem) => {
      this.relayProblem = problem;
      this.relay = answer ?? this.relay;
    });
    clearTimeout(this.relayTimer);
    if (this.isOver() || !this.relay?.status.enabled) return;
    this.relayTimer = setTimeout(() => { if (!this.isOver()) void this.loadRelay(); }, RELAY_READ_MS[this.relay.status.status === 'registered' ? 'connected' : 'connecting']);
    unrefTimer(this.relayTimer);
  }

  /** The one at Cloudflare, when there is one: other devices reach it from everywhere. */
  private async findAddress(): Promise<void> {
    const before = this.address;
    const { value } = await this.client.call<{ value?: unknown }>('settings.get', { key: 'remote.cloudflareHostname' }).catch(() => ({ value: undefined }));
    if (typeof value === 'string' && value && this.address === before) this.keepingRows(() => { this.address = `https://${value}`; });
  }

  private change(doing: string, act: () => Promise<string>): void {
    this.work(doing, async () => {
      try {
        return await withModule(this.tui, REMOTE_ACCESS_MODULE, act);
      } finally {
        void this.loadDevices();
        void this.loadLent();
        void this.loadRelay();
      }
    });
  }

  private toStart(): void {
    const pages = this.screen.path.length - 1;
    if (!this.isOver() && pages > 0) this.back(pages);
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'start': return this.startView();
      case 'pair': return this.pairView();
      case 'made': return this.madeView();
      case 'device': return this.deviceView(page.device);
      case 'remove': return askFirst({
        title: `Remove "${page.device.name}"?`,
        about: aboutRemovingDevice(page.device.name),
        label: 'Remove it',
        back: () => this.back(),
        act: () => this.change('Removing it', async () => {
          const said = await removeDevice(this.call, page.device);
          this.toStart();
          return said;
        }),
      });
      case 'takeBack': return askFirst({
        title: `Stop lending "${page.lent.name}"?`,
        about: aboutTakingBack(page.lent.name),
        label: 'Stop it',
        back: () => this.back(),
        act: () => this.change('Stopping it', async () => {
          const said = await takeBackDevice(this.call, page.lent);
          this.toStart();
          return said;
        }),
      });
      case 'endCode': return askFirst({
        title: 'End this code?',
        about: aboutEndingCode(this.nameOf(page.code)),
        label: 'End it',
        back: () => this.back(),
        act: () => this.change('Ending it', async () => {
          const said = await endRelayCode(this.call, page.code.id);
          this.toStart();
          return said;
        }),
      });
    }
  }

  private readonly nameOf = ({ deviceId, name }: RelayCode): string => this.devices?.find(({ id }) => id === deviceId)?.name ?? name;

  private startView(): View {
    const { devices, devicesProblem, lent, lentProblem, relay, relayProblem } = this;
    const { enabled: isOn = false, relayUrl = '', words } = relay?.status ?? {};
    const reads = [
      [devices, devicesProblem, 'The paired devices', () => this.loadDevices()],
      [lent, lentProblem, 'The devices the agent may use', () => this.loadLent()],
      [relay, relayProblem, 'The relay', () => this.loadRelay()],
    ] as const;
    return {
      title: '',
      lines: [
        { text: 'Use GoodVibes on this computer from a phone or another computer.' },
        ...(reads.some(([found, problem]) => !found && problem === undefined) ? [{ text: 'Loading…' }] : []),
        ...reads.flatMap(([, problem, what]) => (problem === undefined ? [] : [{ text: whyNotDone(`${what} could not be loaded`, problem), isWarning: true }])),
        ...(this.isOnlyOwn ? [{ text: 'Here you see only this device. The others are shown on the computer GoodVibes runs on.' }] : []),
        ...(isOn && words ? [{ text: words }] : []),
        ...(relay && !isOn ? [{ text: RELAY_WORDS.about }] : []),
      ],
      rows: [
        ...(reads.every(([, problem]) => problem === undefined) ? [] : [{
          id: 'again', label: 'Try again', run: () => reads.forEach(([, problem, , load]) => { if (problem !== undefined) void load(); }),
        }]),
        { id: 'pair', label: 'Connect a phone or another computer…', run: () => this.open({ at: 'pair' }) },
        ...headed('Paired devices', (devices ?? []).map((device) => ({
          id: `device:${device.id}`, label: device.name, detail: `${since(device)}${rightsLine(device.scopes)}`, run: () => this.open({ at: 'device', device }),
        }))),
        ...headed('Devices the agent may use', (lent ?? []).map((device) => ({
          id: `lent:${device.deviceId}`, label: `Stop lending "${device.name}"`, detail: lentLine(device), isDanger: true, run: () => this.open({ at: 'takeBack', lent: device }),
        }))),
        ...(relay ? headed('Through a relay', [
          { id: 'relay', label: 'Reach this computer through a relay', right: isOn ? 'on' : 'off', run: () => this.turn(!isOn, relayUrl) },
          {
            id: 'relayUrl', label: 'Address of the relay', right: relayUrl || 'missing', run: () => this.typeRelay(relayUrl, (address) => {
              this.change('Saving it', async () => {
                await saveRelayAddress(this.call, address);
                return 'Saved the address of the relay.';
              });
            }),
          },
          ...(isOn ? [{ id: 'relayNew', label: 'Connect a new device through it…', run: () => this.connectThroughRelay(relayUrl) }] : []),
        ]) : []),
        ...headed('Codes for the relay', (relay?.codes ?? []).map((code) => ({
          id: `code:${code.id}`, label: `End the code of "${this.nameOf(code)}"`, isDanger: true, run: () => this.open({ at: 'endCode', code }),
        }))),
      ],
    };
  }

  private typeRelay(before: string, save: (address: string) => void): void {
    this.edit({
      label: 'Address of the relay',
      help: `For example ${RELAY_WORDS.example}. ${RELAY_WORDS.own} ${RELAY_WORDS.ownCommand}`,
      before,
      save: (_, text) => {
        this.screen.editor = undefined;
        save(text.trim());
        this.renderNow();
      },
    });
  }

  private turn(on: boolean, relayUrl: string): void {
    const now = (): void => this.change('Changing it', () => turnRelay(this.call, on));
    if (!on || relayUrl) {
      now();
      return;
    }
    this.typeRelay('', (address) => {
      if (address) this.change('Changing it', async () => {
        await saveRelayAddress(this.call, address);
        return turnRelay(this.call, true);
      });
    });
  }

  private connectThroughRelay(relayUrl: string, device?: PairedDevice): void {
    this.change('Making the code', async () => {
      const { text, ascii, pairingCode, said } = await makeRelayCode(this.call, relayUrl, device);
      this.showMade({
        text,
        picture: ascii,
        about: `On that device, open GoodVibes in the browser, choose "Relay", and scan this or paste the text.${pairingCode ? ` The pairing code it asks for is ${pairingCode}` : ''}`,
        what: 'the code',
      });
      return said;
    });
  }

  private showMade(made: Made): void {
    clearTimeout(this.madeTimer);
    this.made = made;
    this.madeTimer = setTimeout(() => this.keepingRows(() => { this.made = undefined; }), CODE_SHOWN_MS);
    unrefTimer(this.madeTimer);
    if (!this.isOver() && this.page.at !== 'made') this.open({ at: 'made' });
  }

  private pairView(): View {
    const typed = addressForDevices(this.address);
    return {
      title: 'Connect a phone or another computer',
      lines: [
        { text: PAIRING_WORDS.address },
        ...(typed?.warning ? [{ text: typed.warning, isWarning: true }] : []),
      ],
      rows: [
        this.field({ id: 'address', label: 'Address of this computer', value: this.address, help: 'For example https://my-computer.example.ts.net' }, (text) => { this.address = text; }),
        {
          id: 'rights',
          label: 'What it may do',
          right: this.mayDoAll ? 'everything you can' : 'only read and write in chats',
          run: () => {
            this.mayDoAll = !this.mayDoAll;
            this.renderNow();
          },
        },
        {
          id: 'show',
          label: 'Show a code',
          decides: true,
          run: () => {
            if (!typed) {
              this.say(failedNotice(PAIRING_WORDS.noAddress));
              return;
            }
            this.change('Making the code', async () => {
              const { code, url, ascii } = await makePairingCode(this.call, typed.address, this.mayDoAll);
              this.showMade({
                text: url,
                picture: ascii,
                about: `Scan it with that device, or open the link there. Where GoodVibes already asks for a pairing code, enter ${code}`,
                what: 'the link',
              });
              return PAIRING_WORDS.code;
            });
          },
        },
      ],
    };
  }

  private madeView(): View {
    const { made } = this;
    if (!made) return { title: 'Code', lines: [{ text: 'The code no longer works. Go back and make a new one.', isWarning: true }], rows: [] };
    return {
      title: 'Code',
      lines: [{ text: made.about }],
      written: made,
      rows: [{ id: 'copy', label: `Copy ${made.what}`, run: () => copyText(this.tui, made.text, made.what, (notice) => this.say(notice)) }],
    };
  }

  private deviceView(shown: PairedDevice): View {
    const device = this.devices?.find(({ id }) => id === shown.id);
    if (!device) return { title: shown.name, lines: [{ text: 'This device is not paired any more.', isWarning: true }], rows: [] };
    const { enabled: isOn = false, relayUrl = '' } = this.relay?.status ?? {};
    return {
      title: device.name,
      lines: [{ text: `${since(device)}${rightsLine(device.scopes)}` }],
      rows: [
        {
          id: 'name',
          label: 'Rename it',
          run: () => this.edit({
            label: `New name for "${device.name}"`,
            before: device.name,
            save: (_, text) => {
              if (!text.trim()) return;
              this.screen.editor = undefined;
              this.change('Renaming it', () => renameDevice(this.call, device, text));
            },
          }),
        },
        ...(isOn ? [{ id: 'relay', label: 'Connect it through the relay…', run: () => this.connectThroughRelay(relayUrl, device) }] : []),
        { id: 'remove', label: 'Remove it', isDanger: true, run: () => this.open({ at: 'remove', device }) },
      ],
    };
  }
}

export function openRemoteScreen(tui: TuiSessionState, actions: Actions): void {
  new RemoteScreen(tui, actions).begin();
}
