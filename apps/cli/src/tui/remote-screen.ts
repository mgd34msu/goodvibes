/**
 * Reaching this computer from other devices, as pages of the terminal app: connecting one with a code, the paired ones, the
 * relay, and the addresses of the person's own web server.
 */
import {
  aboutEndingCode,
  aboutRemovingDevice,
  aboutTakingBack,
  addressForDevices,
  CODE_SHOWN_MS,
  endRelayCode,
  isRefused,
  lentLine,
  makePairingCode,
  makeRelayCode,
  PAIRING_WORDS,
  readDeviceAddresses,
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
import {
  aboutRemovingAddress,
  addOwnAddress,
  OWN_ADDRESS_WORDS,
  readOwnAddresses,
  removeOwnAddress,
  type OwnAddress,
} from '@goodvibes/client-runtime/own-addresses';
import {
  aboutEndingAccessKey,
  aboutRemovingPasskey,
  ACCESS_KEY_WORDS,
  endAccessKey,
  letMakePasskey,
  makeAccessKey,
  PASSKEY_WORDS,
  passkeyLine,
  readAccessKeys,
  readPasskeys,
  removePasskey,
  replaceAccessKey,
  sinceDay,
  withAccessKey,
  type AccessKey,
  type MadeAccessKey,
  type Passkey,
} from '@goodvibes/client-runtime/own-keys';
import { unrefTimer, type LentDevice } from '@goodvibes/contracts';
import { withModule } from './modal-keys/loaders.ts';
import { failedNotice } from './modals/notice.ts';
import { askFirst, copyText, headed } from './page-parts.ts';
import { PagesScreen, type ChangeKind, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page =
  | { readonly at: 'start' | 'pair' | 'addresses' | 'passkeys' | 'keys' }
  /** `gone` stands there once the code or key is no longer shown. `key` is the one that is shown, when it is a key. */
  | { readonly at: 'made'; readonly title: string; readonly gone: string; readonly key?: AccessKey | undefined }
  | { readonly at: 'device' | 'remove'; readonly device: PairedDevice }
  | { readonly at: 'takeBack'; readonly lent: LentDevice }
  | { readonly at: 'endCode'; readonly code: RelayCode }
  | { readonly at: 'removeAddress'; readonly address: string }
  | { readonly at: 'removePasskey'; readonly passkey: Passkey }
  | { readonly at: 'key' | 'newKey' | 'endKey'; readonly key: AccessKey };
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

interface Made {
  readonly text: string;
  readonly picture?: string | undefined;
  readonly about: string;
  readonly what: string;
}

/** The relay answers or goes away at any time, and doesn't tell. */
const RELAY_READ_MS = { connected: 5_000, connecting: 2_000 } as const;

const since = ({ createdAt }: PairedDevice): string => (createdAt === undefined ? '' : `Since ${new Date(createdAt).toLocaleDateString([], { dateStyle: 'medium' })}. `);

/** The page of a key that was ended or replaced meanwhile, also in another window. */
const ended = (title: string): View => ({ title, lines: [{ text: ACCESS_KEY_WORDS.ended, isWarning: true }], rows: [] });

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
  /** Those of the person's own web server. */
  private addresses: readonly OwnAddress[] | undefined;
  private addressesProblem: string | undefined;
  private passkeys: readonly Passkey[] | undefined;
  private passkeysProblem: string | undefined;
  /** The keys other programs reach GoodVibes with. */
  private keys: readonly AccessKey[] | undefined;
  private keysProblem: string | undefined;
  /** Only the computer GoodVibes runs on shows them. */
  private areKeysElsewhere = false;
  private readonly turns = { devices: 0, relay: 0, lent: 0, addresses: 0, passkeys: 0, keys: 0 };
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
    this.loadAll();
    void this.findAddress();
  }

  private loadAll(): void {
    void this.loadDevices();
    void this.loadLent();
    // The codes and the passkeys of a device end with it.
    void this.loadRelay();
    void this.loadPasskeys();
    void this.loadAddresses();
    void this.loadKeys();
  }

  protected leave(): void {
    clearTimeout(this.relayTimer);
    clearTimeout(this.madeTimer);
    this.actions.closeModal(null);
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined || kind === 'devices') this.loadAll();
    else if (kind === 'passkeys') void this.loadPasskeys();
    else if (kind === 'accessKeys') void this.loadKeys();
    else if (kind === 'allowedOrigins') void this.loadAddresses();
  }

  private async read<T>(
    part: keyof typeof this.turns,
    ask: () => Promise<T>,
    put: (answer: T | undefined, problem: string | undefined, err?: unknown) => void,
  ): Promise<void> {
    const turn = ++this.turns[part];
    const { answer, problem, err } = await withModule(this.tui, REMOTE_ACCESS_MODULE, ask).then(
      (found) => ({ answer: found, problem: undefined, err: undefined }),
      (why: unknown) => ({ answer: undefined, problem: whyNotLoaded(why), err: why }),
    );
    if (turn === this.turns[part]) this.keepingRows(() => put(answer, problem, err));
  }

  private loadAddresses(): Promise<void> {
    return this.read('addresses', () => readOwnAddresses(this.call), (answer, problem) => {
      this.addressesProblem = problem;
      this.addresses = answer ?? this.addresses;
    });
  }

  private loadPasskeys(): Promise<void> {
    return this.read('passkeys', () => readPasskeys(this.call), (answer, problem) => {
      this.passkeysProblem = problem;
      this.passkeys = answer ?? this.passkeys;
    });
  }

  private loadKeys(): Promise<void> {
    return this.read('keys', () => readAccessKeys(this.call), (answer, problem, err) => {
      this.areKeysElsewhere = isRefused(err, 'FORBIDDEN');
      this.keysProblem = this.areKeysElsewhere ? undefined : problem;
      this.keys = answer ?? this.keys;
      // That it was made or copied is nothing to say any more about a key that no longer works
      const { page } = this;
      if ('key' in page && page.key && this.isEnded(page.key)) this.screen.statusNotice = undefined;
    });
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

  /** This app may have it at one that only this computer can open. */
  private async findAddress(): Promise<void> {
    const before = this.address;
    const [best] = await readDeviceAddresses(this.call, before).catch(() => []);
    if (best !== undefined && this.address === before) this.keepingRows(() => { this.address = best; });
  }

  private change(doing: string, act: () => Promise<string>): void {
    this.work(doing, async () => {
      try {
        return await withModule(this.tui, REMOTE_ACCESS_MODULE, act);
      } finally {
        this.loadAll();
      }
    });
  }

  private toStart(): void {
    const pages = this.screen.path.length - 1;
    if (!this.isOver() && pages > 0) this.back(pages);
  }

  /** Back to the list that was changed. */
  private toList(at: 'addresses' | 'passkeys' | 'keys'): void {
    const { path } = this.screen;
    const pages = path.length - 1 - path.findIndex(({ page }) => page.at === at);
    if (!this.isOver() && pages > 0 && pages < path.length) this.back(pages);
  }

  private isEnded(key: AccessKey): boolean {
    return this.keys !== undefined && !this.keys.some(({ id }) => id === key.id);
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'start': return this.startView();
      case 'pair': return this.pairView();
      case 'made': return page.key && this.isEnded(page.key) ? ended(page.title) : this.madeView(page.title, page.gone);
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
      case 'addresses': return this.addressesView();
      case 'removeAddress': return this.removeAddressView(page.address);
      case 'passkeys': return this.passkeysView();
      case 'removePasskey': return askFirst({
        title: `Remove the passkey "${page.passkey.label}"?`,
        about: aboutRemovingPasskey(page.passkey),
        label: 'Remove it',
        back: () => this.back(),
        act: () => this.change('Removing it', async () => {
          const { said } = await removePasskey(this.call, page.passkey);
          this.toList('passkeys');
          return said;
        }),
      });
      case 'keys': return this.keysView();
      case 'key': return this.keyView(page.key);
      case 'newKey': return this.isEnded(page.key) ? ended(page.key.surface) : askFirst({
        title: `Make a new key for ${page.key.surface}?`,
        about: aboutEndingAccessKey(page.key, true),
        label: 'Make it',
        back: () => this.back(),
        act: () => this.change('Making it', async () => {
          const { made, said } = await replaceAccessKey(this.call, page.key);
          this.toList('keys');
          this.showKey(made, page.key);
          return said;
        }),
      });
      case 'endKey': return this.isEnded(page.key) ? ended(page.key.surface) : askFirst({
        title: `End the key for ${page.key.surface}?`,
        about: aboutEndingAccessKey(page.key, false),
        label: 'End it',
        back: () => this.back(),
        act: () => this.change('Ending it', async () => {
          const { said } = await endAccessKey(this.call, page.key);
          this.toList('keys');
          return said;
        }),
      });
    }
  }

  private addressesView(): View {
    return {
      title: OWN_ADDRESS_WORDS.title,
      lines: [{ text: OWN_ADDRESS_WORDS.about }],
      rows: [
        ...(this.addresses ?? []).map(({ address, isPreview }) => ({
          id: `address:${address}`,
          label: `Remove ${address}`,
          detail: isPreview ? OWN_ADDRESS_WORDS.isPreview : undefined,
          isDanger: true,
          run: () => this.open({ at: 'removeAddress', address }),
        })),
        {
          id: 'add',
          label: 'Add an address…',
          run: () => this.edit({
            label: OWN_ADDRESS_WORDS.field,
            help: `For example ${OWN_ADDRESS_WORDS.example}`,
            before: '',
            enter: 'add it',
            save: (_, text) => {
              if (!text.trim()) return;
              const { editor } = this.screen;
              this.change('Adding it', async () => {
                const said = await addOwnAddress(this.call, text);
                // What was typed stays when it isn't taken
                if (this.screen.editor === editor) this.screen.editor = undefined;
                return said;
              });
            },
          }),
        },
      ],
    };
  }

  private removeAddressView(address: string): View {
    const title = 'Remove this address?';
    // It can have been removed elsewhere while it is asked about here
    if (this.addresses && !this.addresses.some((one) => one.address === address)) {
      return { title, lines: [{ text: `${address} is no longer in the list.`, isWarning: true }], rows: [] };
    }
    return askFirst({
      title,
      about: aboutRemovingAddress(address),
      label: 'Remove it',
      back: () => this.back(),
      act: () => this.change('Removing it', async () => {
        const said = await removeOwnAddress(this.call, address);
        this.toList('addresses');
        return said;
      }),
    });
  }

  private passkeysView(): View {
    return {
      title: 'Passkeys',
      lines: [{ text: PASSKEY_WORDS.about }, { text: 'You make a new one in the web app, under Places, Remote Access.' }],
      rows: (this.passkeys ?? []).map((passkey) => ({
        id: `passkey:${passkey.credentialId}`,
        label: `Remove "${passkey.label}"`,
        detail: passkeyLine(passkey) || undefined,
        isDanger: true,
        run: () => this.open({ at: 'removePasskey', passkey }),
      })),
    };
  }

  private keysView(): View {
    if (this.areKeysElsewhere) return { title: 'Keys for other programs', lines: [{ text: ACCESS_KEY_WORDS.onlyThere }], rows: [] };
    return {
      title: 'Keys for other programs',
      lines: [{ text: ACCESS_KEY_WORDS.about }],
      rows: [
        ...(this.keys ?? []).map((key) => ({
          id: `key:${key.id}`, label: key.surface, detail: sinceDay(key.createdAt), run: () => this.open({ at: 'key', key }),
        })),
        {
          id: 'make',
          label: 'Make a key…',
          run: () => this.edit({
            label: ACCESS_KEY_WORDS.isFor,
            help: 'Such as the name of the program.',
            before: '',
            enter: 'make it',
            save: (_, text) => {
              const isFor = text.trim();
              if (!isFor) return;
              this.screen.editor = undefined;
              this.change('Making it', async () => {
                const { made, said } = await makeAccessKey(this.call, isFor);
                this.showKey(made);
                return said;
              });
            },
          }),
        },
      ],
    };
  }

  private keyView(key: AccessKey): View {
    if (this.isEnded(key)) return ended(key.surface);
    return {
      title: `Key for ${key.surface}`,
      lines: [{ text: `Made ${new Date(key.createdAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}.` }],
      rows: [
        { id: 'new', label: 'Make a new key in its place', isDanger: true, run: () => this.open({ at: 'newKey', key }) },
        { id: 'end', label: 'End it', isDanger: true, run: () => this.open({ at: 'endKey', key }) },
      ],
    };
  }

  private showKey({ key, text }: MadeAccessKey, replaced?: AccessKey): void {
    this.keepingRows(() => { this.keys = this.keys && withAccessKey(this.keys, key, replaced); });
    this.showMade(
      { text, about: ACCESS_KEY_WORDS.shownOnce, what: 'the key' },
      `Key for ${key.surface}`,
      'The key is no longer shown. If you have not copied it, make a new one.',
      key,
    );
  }

  private readonly nameOf = ({ deviceId, name }: RelayCode): string => this.devices?.find(({ id }) => id === deviceId)?.name ?? name;

  private startView(): View {
    const { devices, devicesProblem, lent, lentProblem, relay, relayProblem, addresses, addressesProblem, passkeys, passkeysProblem, keys, keysProblem } = this;
    const { enabled: isOn = false, relayUrl = '', words } = relay?.status ?? {};
    const reads = [
      [devices, devicesProblem, 'The paired devices', () => this.loadDevices()],
      [lent, lentProblem, 'The devices the agent may use', () => this.loadLent()],
      [relay, relayProblem, 'The relay', () => this.loadRelay()],
      [addresses, addressesProblem, 'The addresses of your own web server', () => this.loadAddresses()],
      [passkeys, passkeysProblem, 'Your passkeys', () => this.loadPasskeys()],
      [keys ?? this.areKeysElsewhere, keysProblem, 'The keys for other programs', () => this.loadKeys()],
    ] as const;
    const countOf = (list: readonly unknown[] | undefined): string | undefined => list && (list.length === 0 ? 'none' : String(list.length));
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
          { id: 'relay', label: 'Reach this computer through a relay', right: isOn ? 'on' : 'off', decides: true, run: () => this.turn(!isOn, relayUrl) },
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
        ...headed('Through your own web server', [
          { id: 'addresses', label: 'Its addresses…', right: countOf(addresses), run: () => this.open({ at: 'addresses' }) },
        ]),
        ...headed('Passkeys and keys', [
          { id: 'passkeys', label: 'Passkeys…', right: countOf(passkeys), run: () => this.open({ at: 'passkeys' }) },
          { id: 'keys', label: 'Keys for other programs…', right: countOf(keys), run: () => this.open({ at: 'keys' }) },
        ]),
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

  private showMade(made: Made, title = 'Code', gone = 'The code no longer works. Go back and make a new one.', key?: AccessKey): void {
    clearTimeout(this.madeTimer);
    this.made = made;
    this.madeTimer = setTimeout(() => this.keepingRows(() => { this.made = undefined; }), CODE_SHOWN_MS);
    unrefTimer(this.madeTimer);
    if (!this.isOver() && this.page.at !== 'made') this.open({ at: 'made', title, gone, key });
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

  private madeView(title: string, gone: string): View {
    const { made } = this;
    if (!made) return { title, lines: [{ text: gone, isWarning: true }], rows: [] };
    return {
      title,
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
        ...(this.isOnlyOwn ? [] : [{
          id: 'passkey', label: PASSKEY_WORDS.letMake, run: () => this.change('Letting it', () => letMakePasskey(this.call, device)),
        }]),
        { id: 'remove', label: 'Remove it', isDanger: true, run: () => this.open({ at: 'remove', device }) },
      ],
    };
  }
}

export function openRemoteScreen(tui: TuiSessionState, actions: Actions): void {
  new RemoteScreen(tui, actions).begin();
}
