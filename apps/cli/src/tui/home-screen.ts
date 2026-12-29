/** The devices Home Assistant knows, by their rooms, as pages of the terminal app. */
import { unrefTimer } from '@goodvibes/contracts';
import { foldedSearchTerms, holdsEveryTerm } from '@goodvibes/contracts/search-text';
import {
  connectHome,
  HOME_ACTION_HELP,
  HOME_DETAILS_HELP,
  HOME_STAYS_HELP,
  HOME_TOKEN_HELP,
  homeAccessProblem,
  homeActionProblem,
  homeDevices,
  homeHeading,
  loadHomeRooms,
  loadHomeStates,
  nextHomeReading,
  NO_HOME_ACCESS,
  NO_HOME_ACTION,
  runHomeAction,
  switchHomeDevice,
  whyNotDone,
  whyNotLoaded,
  withNewStates,
  type HomeAccess,
  type HomeAction,
  type HomeDevice,
  type HomeRooms,
  type HomeStates,
} from '@goodvibes/client-runtime';
import { withModule } from './modal-keys/loaders.ts';
import { failedNotice } from './modals/notice.ts';
import { PagesScreen, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page = { readonly at: 'devices' | 'action' | 'access' } | { readonly at: 'device'; readonly id: string };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

const MODULE = 'mod-homeassistant';

class HomeScreen extends PagesScreen<Page> {
  readonly name = 'Home Assistant';
  private home: HomeStates | undefined;
  private rooms: HomeRooms = {};
  private devices: readonly HomeDevice[] = [];
  private problem: string | undefined;
  private roomsProblem: string | undefined;
  private access: HomeAccess = NO_HOME_ACCESS;
  private action: HomeAction = NO_HOME_ACTION;
  /** Counts the readings of the devices; the newest is shown. */
  private turn = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'devices' });
  }

  begin(): void {
    this.show();
    void this.load();
  }

  /** Home Assistant tells nobody when a device changes, so this is only for a service that was away. */
  override onChanges(kind?: 'mail' | 'calendar' | 'dates'): void {
    if (kind === undefined) void this.load();
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  private async load(): Promise<void> {
    await this.loadDevices();
    if (this.isOver() || !this.home?.isConfigured) return;
    const { rooms, problem } = await loadHomeRooms(this.client).then(
      (read) => ({ rooms: read, problem: undefined }),
      (err: unknown) => ({ rooms: this.rooms, problem: whyNotLoaded(err) }),
    );
    this.roomsProblem = problem;
    this.put(this.home, rooms);
  }

  /** Reads the devices, now and again and again while they are on the screen. */
  private async loadDevices(): Promise<void> {
    const turn = ++this.turn;
    clearTimeout(this.timer);
    const begun = performance.now();
    try {
      const home = await withModule(this.tui, MODULE, () => loadHomeStates(this.client));
      if (turn !== this.turn || this.isOver()) return;
      this.problem = undefined;
      this.put(home, this.rooms);
    } catch (err) {
      if (turn !== this.turn || this.isOver()) return;
      this.problem = whyNotLoaded(err);
      this.put(this.home, this.rooms);
    }
    if (this.home?.isConfigured === false) return;
    this.timer = setTimeout(() => { if (!this.isOver()) void this.loadDevices(); }, nextHomeReading(performance.now() - begun));
    unrefTimer(this.timer);
  }

  private put(home: HomeStates | undefined, rooms: HomeRooms): void {
    if (this.isOver()) return;
    const areRoomsNew = Object.keys(this.rooms).length === 0;
    const isFirstLook = this.screen.path.length === 1 && (this.devices.length === 0 || (areRoomsNew && !this.isTouched));
    this.keepingRows(() => {
      this.home = home;
      this.rooms = rooms;
      this.devices = homeDevices(home?.states ?? [], rooms);
    });
    if (isFirstLook) this.beginAt(0);
  }

  protected override isFilledIn(page: Page): boolean {
    return page.at === 'access' && `${this.access.address}${this.access.token}` !== '';
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'devices': return this.devicesView();
      case 'device': return this.deviceView(page.id);
      case 'action': return this.actionView();
      case 'access': return this.accessView();
    }
  }

  private devicesView(): View {
    const { home, problem, roomsProblem, rooms } = this;
    const { search } = this.screen;
    const access: Row = {
      id: 'access',
      label: home?.isConfigured === false ? 'Connect Home Assistant' : 'Change the address or the token',
      run: () => {
        this.access = NO_HOME_ACCESS;
        this.open({ at: 'access' });
      },
    };
    const said = [
      ...(problem === undefined ? [] : [{ text: whyNotDone('The devices could not be loaded', problem), isWarning: true }]),
      ...(home === undefined && problem === undefined ? [{ text: 'Loading…' }] : []),
      ...(home && problem === undefined && home.isConfigured && this.devices.length === 0 ? [{ text: 'Home Assistant knows no devices.' }] : []),
    ];
    if (home === undefined) return { title: '', lines: said, rows: problem === undefined ? [] : [access] };
    if (!home.isConfigured) return { title: '', lines: [...said, { text: 'GoodVibes doesn\'t know yet where Home Assistant is.' }], rows: [access] };
    const terms = foldedSearchTerms(search);
    const found = terms.length > 0 ? this.devices.filter(({ searchText }) => holdsEveryTerm(searchText, terms)) : this.devices;
    return {
      title: '',
      lines: [
        ...said,
        ...(this.devices.length > 0 && roomsProblem !== undefined ? [{ text: whyNotDone('Shown without their rooms', roomsProblem) }] : []),
        ...(this.devices.length > 0 && found.length === 0 ? [{ text: 'No device found.' }] : []),
      ],
      rows: [
        ...found.map((device, at): Row => ({
          id: device.id,
          heading: homeHeading(device, found[at - 1], rooms),
          label: device.name,
          right: device.standing,
          decides: device.isOn !== undefined,
          run: () => (device.isOn === undefined ? this.open({ at: 'device', id: device.id }) : this.switchTo(device, !device.isOn)),
        })),
        ...(terms.length > 0 ? [] : [
          { id: 'action', heading: 'Home Assistant', label: 'Run another action', run: () => this.open({ at: 'action' }) },
          access,
        ]),
      ],
      search,
    };
  }

  private switchTo(device: HomeDevice, isOn: boolean): void {
    this.work(`Switching ${device.name}`, async () => {
      const newer = await switchHomeDevice(this.client, device, isOn);
      if (this.home) this.put({ ...this.home, states: withNewStates(this.home.states, newer) }, this.rooms);
      await this.loadDevices();
      return `Switched ${device.name} ${isOn ? 'on' : 'off'}`;
    });
  }

  private deviceView(id: string): View {
    const device = this.devices.find((one) => one.id === id);
    if (!device) return { title: id, lines: [{ text: 'Home Assistant doesn\'t have it any more.' }], rows: [] };
    return {
      title: device.name,
      lines: [{ text: device.standing }, ...(device.room === undefined ? [] : [{ text: `In: ${device.room}` }]), { text: `Named ${id} in Home Assistant` }],
      rows: [{ id: 'back', label: 'Back', run: () => this.back() }],
    };
  }

  private actionView(): View {
    const { action } = this;
    const fill = (part: keyof HomeAction) => (text: string): void => { this.action = { ...this.action, [part]: text }; };
    return {
      title: 'Run another action',
      lines: [{ text: HOME_ACTION_HELP }],
      rows: [
        this.field({ id: 'name', label: 'Action', value: action.action, help: 'Such as scene.turn_on.' }, fill('action')),
        this.field({ id: 'device', label: 'Device', value: action.device, whenEmpty: '', help: 'Such as scene.evening.' }, fill('device')),
        this.field({ id: 'details', label: 'Details', value: action.details ?? '', whenEmpty: 'if it needs any', help: HOME_DETAILS_HELP, isLong: true }, fill('details')),
        {
          id: 'run',
          label: 'Run it',
          decides: true,
          run: () => {
            const problem = homeActionProblem(action);
            if (problem !== undefined) {
              this.say(failedNotice(problem));
              return;
            }
            this.work('Running it', async () => {
              await runHomeAction(this.client, action);
              await this.loadDevices();
              return `Done: ${action.action}`;
            });
          },
        },
      ],
    };
  }

  private accessView(): View {
    const { access } = this;
    const isConnected = this.home?.isConfigured === true;
    const fill = (part: keyof HomeAccess) => (text: string): void => { this.access = { ...this.access, [part]: text }; };
    return {
      title: isConnected ? 'Change the address or the token' : 'Connect Home Assistant',
      lines: [...(isConnected ? [{ text: HOME_STAYS_HELP }] : []), { text: HOME_TOKEN_HELP }],
      rows: [
        this.field({ id: 'address', label: 'Address', value: access.address, help: 'Such as http://homeassistant.local:8123.' }, fill('address')),
        this.field({ id: 'token', label: 'Access token', value: access.token, isSecret: true }, fill('token')),
        {
          id: 'save',
          label: 'Connect',
          run: () => {
            const problem = homeAccessProblem(access, isConnected);
            if (problem !== undefined) {
              this.say(failedNotice(problem));
              return;
            }
            const back = this.backFromHere();
            this.work('Connecting', async () => {
              await connectHome(this.client, access);
              if (this.access === access) this.access = NO_HOME_ACCESS;
              back();
              this.home = undefined;
              this.rooms = {};
              this.isTouched = false;
              await this.load();
              return 'Saved';
            });
          },
        },
      ],
    };
  }
}

export function openHomeScreen(tui: TuiSessionState, actions: Actions): void {
  new HomeScreen(tui, actions).begin();
}
