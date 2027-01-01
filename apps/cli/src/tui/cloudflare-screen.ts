/** Reaching GoodVibes through Cloudflare, as pages of the terminal app: how it stands, the key for it, setting it up and switching it off. */
import { isUnknownMethod, whyNotDone, whyNotLoaded } from '@goodvibes/client-runtime';
import {
  aboutEmails,
  aboutSwitchingOff,
  chosenPlaces,
  CLOUDFLARE_MODULE,
  CLOUDFLARE_WORDS as WORDS,
  makeCloudflareKey,
  openOrCloseTunnel,
  placesOfKey,
  readAgainAfterMs,
  readCloudflareRights,
  rightText,
  setUpCloudflare,
  switchOffCloudflare,
  tunnelActions,
  tunnelLine,
  warningsBeside,
  type CloudflareChoice,
  type CloudflareDone,
  type CloudflarePlaces,
  type CloudflareRight,
  type CloudflareStatus,
  type CloudflareThing,
} from '@goodvibes/client-runtime/cloudflare';
import { typedSecret, unrefTimer } from '@goodvibes/contracts';
import { headed, switchedOff } from './page-components.ts';
import { PagesScreen, type ChangeKind, type Row, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

interface Page {
  readonly at: 'start' | 'key' | 'rights' | 'set-up' | 'account' | 'domain' | 'off';
}
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

interface Typed {
  readonly hostname?: string;
  readonly address?: string;
  readonly tunnel?: string;
  readonly emails?: string;
}

const PLACES = 'Your accounts and domains';

class CloudflareScreen extends PagesScreen<Page> {
  readonly name = 'Cloudflare';
  private status: CloudflareStatus | undefined;
  private places: CloudflarePlaces | undefined;
  private chosen: CloudflareChoice = {};
  /** The places are those of a key that was typed and isn't saved: the service can't be asked for them again. */
  private arePlacesOfTypedKey = false;
  private rights: readonly CloudflareRight[] | undefined;
  private key = '';
  private keyName = '';
  private typed: Typed = {};
  /** What was left out or went wrong the last time. */
  private leftOut: readonly string[] = [];
  private problem: { readonly what: string; readonly why: string } | undefined;
  private isOff = false;
  /** Counts the readings; the newest is shown. */
  private turn = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'start' });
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

  protected override isFilledIn({ at }: Page): boolean {
    return at === 'key' ? this.key !== '' : at === 'set-up' && Object.keys(this.typed).length > 0;
  }

  protected override drop({ at }: Page): void {
    if (at === 'key') this.key = '';
    else this.typed = {};
  }

  private async load(): Promise<void> {
    clearTimeout(this.timer);
    const turn = ++this.turn;
    const put = (change: () => void): void => { if (turn === this.turn) this.keepingRows(change); };
    let what = 'The settings for Cloudflare';
    try {
      const status = await this.call('cloudflare.status', {}) as CloudflareStatus;
      put(() => {
        this.status = status;
        this.isOff = false;
      });
      this.lookLater(turn);
      if (status.configured.apiToken && !this.arePlacesOfTypedKey) {
        what = PLACES;
        const places = await this.call('cloudflare.resources.list', { ...this.chosen, includeResources: false }) as CloudflarePlaces;
        put(() => { this.places = places; });
      }
      put(() => { this.problem = undefined; });
    } catch (err) {
      put(() => {
        this.isOff = isUnknownMethod(err);
        this.problem = this.isOff ? undefined : { what, why: whyNotLoaded(err) };
      });
    }
  }

  /** Reads again how the tunnel stands, while that can change by itself. */
  private lookLater(turn: number): void {
    const after = this.status && readAgainAfterMs(this.status);
    if (after === undefined || turn !== this.turn || this.isOver()) return;
    this.timer = setTimeout(() => void this.call('cloudflare.status', {}).then((status) => {
      if (turn === this.turn) this.keepingRows(() => { this.status = status as CloudflareStatus; });
    }, () => undefined).then(() => this.lookLater(turn)), after);
    unrefTimer(this.timer);
  }

  protected view({ at }: Page): View {
    const { status } = this;
    if (this.isOff) return switchedOff(WORDS.isOff, () => this.switchOn());
    if (!status) return { title: '', lines: this.problem ? [] : [{ text: 'Loading…' }], rows: this.again() };
    switch (at) {
      case 'start': return this.startView(status);
      case 'key': return this.keyView(status);
      case 'rights': return this.rightsView();
      case 'set-up': return this.setUpView(status);
      case 'account': return this.choiceView(WORDS.account, this.places?.accounts ?? [], this.here().account, (accountId) => {
        if (accountId !== this.here().account?.id) this.chosen = { accountId };
        if (!this.arePlacesOfTypedKey) void this.load();
      });
      case 'domain': return this.choiceView(WORDS.domain, this.here().zones, this.here().zone, (zoneId) => {
        const { account } = this.here();
        this.chosen = { ...(account ? { accountId: account.id } : {}), zoneId };
      });
      case 'off': return this.offView(status);
    }
  }

  private here(): ReturnType<typeof chosenPlaces> {
    return chosenPlaces(this.places, this.chosen);
  }

  private again(): Row<unknown>[] {
    const { problem } = this;
    if (!problem) return [];
    return [{ id: 'again', label: 'Try again', detail: whyNotDone(`${problem.what} could not be loaded`, problem.why), isWarning: true, run: () => void this.load() }];
  }

  private toSay(): View['lines'] {
    return this.leftOut.length > 0 ? [{ text: `${WORDS.leftOut}:`, isWarning: true }, ...this.leftOut.map((text) => ({ text, isWarning: true }))] : [];
  }

  private startView(status: CloudflareStatus): View {
    const { configured, deployed } = status;
    const { canOpen, canClose, canSwitchOff } = tunnelActions(status);
    return {
      title: '',
      lines: [
        { text: WORDS.about },
        { text: tunnelLine(status) },
        ...warningsBeside(status).map((text) => ({ text, isWarning: true })),
        ...this.toSay(),
      ],
      rows: [
        ...this.again(),
        ...(canOpen ? [{ id: 'open', label: 'Open the tunnel', decides: true, run: () => this.tunnel(true) }] : []),
        ...(canClose ? [{ id: 'close', label: 'Close the tunnel', decides: true, run: () => this.tunnel(false) }] : []),
        {
          id: 'key',
          label: 'Key for Cloudflare…',
          detail: configured.apiToken ? 'GoodVibes has one' : 'GoodVibes needs one first',
          run: () => this.open({ at: 'key' }),
        },
        ...(configured.apiToken ? [{
          id: 'set-up', label: configured.tunnel ? 'Change how it is set up…' : 'Set it up…', detail: status.config.daemonHostname, run: () => this.open({ at: 'set-up' }),
        }] : []),
        ...(canSwitchOff ? [{ id: 'off', label: 'Switch off…', isDanger: true, run: () => this.open({ at: 'off' }) }] : []),
        // Two accounts can have something of the same name.
        ...headed(WORDS.made, deployed.map(({ kind, id, message }) => ({ id: `made:${kind}:${id}:${message}`, label: message, isMuted: true }))),
      ],
    };
  }

  private keyView(status: CloudflareStatus): View {
    const hasKey = status.configured.apiToken;
    return {
      title: 'Key for Cloudflare',
      lines: [{ text: `${hasKey ? 'GoodVibes has one. ' : ''}${WORDS.aboutKey}` }],
      rows: [
        this.field({ id: 'key', label: hasKey ? 'New key' : 'API token', value: this.key, isSecret: true }, (text) => { this.key = typedSecret(text); }),
        { id: 'rights', label: 'What the token has to be allowed', run: () => this.showRights() },
        this.field({ id: 'name', label: WORDS.keyName, value: this.keyName, whenEmpty: '' }, (text) => { this.keyName = text; }),
        ...this.placeRows(),
        { id: 'make', label: WORDS.makeKey, decides: true, run: () => this.makeKey(status) },
      ],
    };
  }

  private rightsView(): View {
    return {
      title: 'What the token has to be allowed',
      lines: [{ text: WORDS.aboutRights }, ...(this.rights ? [] : [{ text: 'Loading…' }])],
      rows: (this.rights ?? []).map((right) => ({ id: rightText(right), label: rightText(right), detail: right.reason })),
    };
  }

  /** An account and a domain are only asked for where there is more than one, or none is chosen. */
  private placeRows(): Row<unknown>[] {
    const { account, zone, zones } = this.here();
    const { accounts = [] } = this.places ?? {};
    const isSure = (things: readonly CloudflareThing[], chosen: CloudflareThing | undefined): boolean => things.length === 0 || (things.length === 1 && chosen !== undefined);
    return [
      ...(isSure(accounts, account) ? [] : [{ id: 'account', label: WORDS.account, detail: account?.name ?? 'Choose one', run: () => this.open({ at: 'account' }) }]),
      ...(isSure(zones, zone) ? [] : [{ id: 'domain', label: WORDS.domain, detail: zone?.name ?? 'Choose one', run: () => this.open({ at: 'domain' }) }]),
    ];
  }

  private setUpView(status: CloudflareStatus): View {
    const { config, configured, tunnelTarget } = status;
    const { zone, zones, account } = this.here();
    const { typed } = this;
    const fill = (part: Typed) => { this.typed = { ...this.typed, ...part }; };
    const hostname = typed.hostname ?? config.daemonHostname;
    const warnings = this.places?.warnings ?? [];
    return {
      title: configured.tunnel ? 'Change how it is set up' : 'Set it up',
      lines: [
        ...warnings.map((text) => ({ text, isWarning: true })),
        ...(this.places && account && zones.length === 0 && warnings.length === 0 ? [{ text: 'This account has no domain.', isWarning: true }] : []),
        ...this.toSay(),
      ],
      rows: [
        ...this.again(),
        ...this.placeRows(),
        this.field({ id: 'hostname', label: WORDS.hostname, value: hostname, whenEmpty: `missing, for example goodvibes.${zone?.name ?? 'example.com'}` }, (text) => fill({ hostname: text })),
        this.field({ id: 'emails', label: WORDS.emails, value: typed.emails ?? '', help: aboutEmails(configured.tunnel), whenEmpty: configured.tunnel ? 'not changed' : 'none, so nobody can open it in a browser' }, (text) => fill({ emails: text })),
        this.field({ id: 'address', label: WORDS.address, value: typed.address ?? tunnelTarget, help: WORDS.aboutAddress }, (text) => fill({ address: text })),
        this.field({ id: 'tunnel', label: WORDS.tunnel, value: typed.tunnel ?? config.tunnelName }, (text) => fill({ tunnel: text })),
        {
          id: 'do',
          label: configured.tunnel ? 'Save' : 'Set up',
          decides: true,
          run: () => {
            if (!account || !hostname.trim()) {
              this.sayFailure(new Error(account ? `The ${WORDS.hostname.toLowerCase()} is missing.` : 'Choose an account first.'), 'Setting it up');
              return;
            }
            this.finish('Setting it up', () => setUpCloudflare(this.call, {
              account, zone, hostname, address: typed.address ?? tunnelTarget, tunnel: typed.tunnel ?? config.tunnelName, emails: typed.emails ?? '',
            }), () => { if (this.typed === typed) this.typed = {}; });
          },
        },
      ],
    };
  }

  private choiceView(title: string, things: readonly CloudflareThing[], chosen: CloudflareThing | undefined, choose: (id: string) => void): View {
    return {
      title,
      lines: [],
      rows: things.map(({ id, name }) => ({
        id,
        label: name || id,
        ...(id === chosen?.id ? { right: '✓' } : {}),
        run: () => {
          choose(id);
          this.back();
        },
      })),
    };
  }

  private offView(status: CloudflareStatus): View {
    const switchOff = (isDeleted: boolean) => (): void => this.finish('Switching it off', () => switchOffCloudflare(this.call, isDeleted, status));
    return {
      title: 'Switch this off?',
      lines: [{ text: aboutSwitchingOff(status) }],
      rows: [
        { id: 'keep', label: 'Leave it as it is', run: () => this.back() },
        { id: 'off', label: 'Switch off', isDanger: true, decides: true, run: switchOff(false) },
        { id: 'delete', label: 'Switch off and delete', isDanger: true, decides: true, run: switchOff(true) },
      ],
    };
  }

  private showRights(): void {
    this.open({ at: 'rights' });
    if (this.rights) return;
    void readCloudflareRights(this.call).then(
      (rights) => this.keepingRows(() => { this.rights = rights; }),
      (err: unknown) => this.sayFailure(err, 'Loading the rights'),
    );
  }

  private makeKey(status: CloudflareStatus): void {
    const apiToken = this.key;
    if (apiToken === '') {
      this.sayFailure(new Error('The key is missing.'), 'Making a key');
      return;
    }
    const back = this.backFromHere(this.screen.path.length - 1);
    this.work('Making a key', async () => {
      const { account, zone } = this.here();
      const found = await placesOfKey(this.call, apiToken, account);
      this.keepingRows(() => {
        this.places = found.places;
        this.arePlacesOfTypedKey = true;
      });
      if ('why' in found) throw new Error(found.why);
      const { accountId } = found;
      const said = await makeCloudflareKey(this.call, { accountId, zone: account?.id === accountId ? zone : undefined, apiToken, keyName: this.keyName, status });
      if (this.key === apiToken) this.key = '';
      this.arePlacesOfTypedKey = false;
      if (this.chosen.accountId !== accountId) this.chosen = { accountId };
      await this.load();
      back();
      return said;
    });
  }

  private tunnel(isOpened: boolean): void {
    this.work(isOpened ? 'Opening the tunnel' : 'Closing the tunnel', async () => {
      const said = await openOrCloseTunnel(this.call, isOpened);
      await this.load();
      return said;
    });
  }

  /** Does it, and goes back to the first page, which names what was left out. What is typed stays until nothing is missing. */
  private finish(doing: string, act: () => Promise<CloudflareDone>, complete?: () => void): void {
    const back = this.backFromHere(this.screen.path.length - 1);
    this.work(doing, async () => {
      this.leftOut = [];
      const { said, isComplete, leftOut } = await act();
      this.leftOut = leftOut;
      if (isComplete) complete?.();
      await this.load();
      back();
      return { said, isPartly: !isComplete };
    });
  }

  private switchOn(): void {
    this.work('Switching it on', async () => {
      await this.call('modules.setEnabled', { moduleId: CLOUDFLARE_MODULE, enabled: true });
      await this.load();
      return 'Cloudflare is switched on in GoodVibes';
    });
  }
}

export function openCloudflareScreen(tui: TuiSessionState, actions: Actions): void {
  new CloudflareScreen(tui, actions).begin();
}
