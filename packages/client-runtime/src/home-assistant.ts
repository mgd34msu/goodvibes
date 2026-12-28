/** The devices of Home Assistant: how the apps show them, read them and switch them. */
import { DATE_LANGUAGE } from '@goodvibes/contracts/date-language';
import { foldSearchText } from '@goodvibes/contracts/search-text';
import type { GoodVibesClient } from './client.ts';

type Caller = Pick<GoodVibesClient, 'call'>;

/** What Home Assistant tells about one device, or about one of the things a device measures or does. */
export interface HomeState {
  readonly entity_id: string;
  readonly state: string;
  readonly attributes?: Readonly<Record<string, unknown>> | undefined;
}

export interface HomeStates {
  readonly states: readonly HomeState[];
  /** False when nobody has entered yet where Home Assistant is. */
  readonly isConfigured: boolean;
}

/** The room of each device that is in one, by its id. */
export type HomeRooms = Readonly<Record<string, string>>;

export interface HomeDevice {
  readonly id: string;
  readonly name: string;
  readonly room: string | undefined;
  /** How it stands, in words. */
  readonly standing: string;
  /** Missing for what can't be switched on and off here. */
  readonly isOn?: boolean | undefined;
  readonly searchText: string;
}

/** What is only on or off. Locks, doors, sirens and alarm systems aren't switched from a list. */
const SWITCHED = new Set(['light', 'switch', 'fan', 'input_boolean', 'humidifier', 'remote']);
const NO_ROOM = 'No room';
/** How long the devices stay as they are on the screen before they are read again. */
const PAUSE_MS = 10_000;

const POINT_IN_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d/;
const TIME = new Intl.DateTimeFormat(DATE_LANGUAGE, { dateStyle: 'medium', timeStyle: 'short' });

const textOf = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

function standingOf({ state, attributes }: HomeState): string {
  if (state === 'unavailable') return 'not reachable';
  if (POINT_IN_TIME.test(state) && !Number.isNaN(Date.parse(state))) return TIME.format(Date.parse(state));
  const unit = textOf(attributes?.['unit_of_measurement']);
  return unit ? `${state} ${unit}` : state.replaceAll('_', ' ');
}

/** The devices by their rooms, those without one last. In a room, what can be switched comes first. */
export function homeDevices(states: readonly HomeState[], rooms: HomeRooms): readonly HomeDevice[] {
  const { compare } = new Intl.Collator(undefined, { numeric: true });
  return states
    .map((state): HomeDevice => {
      const id = state.entity_id;
      const name = textOf(state.attributes?.['friendly_name']) || id;
      const room = rooms[id];
      const isSwitched = SWITCHED.has(id.split('.')[0] ?? '') && (state.state === 'on' || state.state === 'off');
      return {
        id,
        name,
        room,
        standing: standingOf(state),
        ...(isSwitched ? { isOn: state.state === 'on' } : {}),
        searchText: foldSearchText([name, id, room ?? ''].join('\n')),
      };
    })
    .sort((a, b) => (
      Number(a.room === undefined) - Number(b.room === undefined)
      || compare(a.room ?? '', b.room ?? '')
      || Number(a.isOn === undefined) - Number(b.isOn === undefined)
      || compare(a.name, b.name)
    ));
}

/** What stands above a device when it is the first one shown of its room. Where no room is known, nothing does. */
export function homeHeading(device: HomeDevice, before: HomeDevice | undefined, rooms: HomeRooms): string | undefined {
  const isFirst = before === undefined || before.room !== device.room;
  return isFirst && Object.keys(rooms).length > 0 ? device.room ?? NO_ROOM : undefined;
}

export async function loadHomeStates(client: Caller): Promise<HomeStates> {
  const { states = [], isConfigured = true } = await client.call<Partial<HomeStates>>('ha.states', {});
  return { states, isConfigured };
}

export const loadHomeRooms = async (client: Caller): Promise<HomeRooms> =>
  (await client.call<{ readonly rooms?: HomeRooms }>('ha.rooms', {})).rooms ?? {};

/** When the devices are read again after a reading that took this long. A home with thousands of them is read less often. */
export const nextHomeReading = (tookMs: number): number => Math.max(PAUSE_MS, tookMs * 10);

/** The states with those that came later in their place. */
export function withNewStates(states: readonly HomeState[], newer: readonly HomeState[]): readonly HomeState[] {
  if (newer.length === 0) return states;
  const byId = new Map(newer.map((state) => [state.entity_id, state]));
  return states.map((state) => byId.get(state.entity_id) ?? state);
}

const isState = (value: unknown): value is HomeState =>
  typeof value === 'object' && value !== null && 'entity_id' in value && 'state' in value && typeof value.state === 'string';

/** Switches a device, and gives back what is known to have changed by then. */
export async function switchHomeDevice(client: Caller, { id }: Pick<HomeDevice, 'id'>, isOn: boolean): Promise<readonly HomeState[]> {
  const { result } = await client.call<{ readonly result?: unknown }>('ha.callService', {
    domain: id.split('.')[0], service: isOn ? 'turn_on' : 'turn_off', data: { entity_id: id },
  });
  return Array.isArray(result) ? result.filter(isState) : [];
}

/** What a person fills in to connect Home Assistant. */
export interface HomeAccess {
  readonly address: string;
  readonly token: string;
}

export const NO_HOME_ACCESS: HomeAccess = { address: '', token: '' };

/** Where the token comes from, with the names Home Assistant has for it. */
export const HOME_TOKEN_HELP = 'You make a long-lived access token in Home Assistant, under User profile, Security. Only one of an administrator can tell the rooms.';

/** Stands with the other one once Home Assistant is connected. */
export const HOME_STAYS_HELP = 'What you leave empty stays as it is.';

/** Once Home Assistant is connected, one of the two is enough: the other one stays. */
export function homeAccessProblem({ address, token }: HomeAccess, isConnected: boolean): string | undefined {
  const isEnough = isConnected && token.trim() !== '' && address.trim() === '';
  if (!isEnough && !/^https?:\/\/\S+$/.test(address.trim())) return 'Enter the address of Home Assistant, such as http://homeassistant.local:8123';
  return isConnected || token.trim() ? undefined : 'Enter the access token';
}

export async function connectHome(client: Caller, { address, token }: HomeAccess): Promise<void> {
  await client.call('ha.configure', {
    ...(address.trim() ? { baseUrl: address.trim() } : {}),
    ...(token.trim() ? { token: token.trim() } : {}),
  });
}

/** One of the actions of Home Assistant, as it names them: light.toggle for light.office. */
export interface HomeAction {
  readonly action: string;
  readonly device: string;
  /** What else it is given, a line for each: a position, the code of an alarm, what is to be said. */
  readonly details?: string | undefined;
}

export const NO_HOME_ACTION: HomeAction = { action: '', device: '' };

export const HOME_DETAILS_HELP = 'One per line, such as position: 40 or code: 1234.';

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value);

function jsonIn(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** A number, yes or no, or a list where it is written as one, and otherwise the text. A code such as 0123 stays as it is. */
function detailIn(text: string): unknown {
  if (/^(?:true|false|null)$/.test(text)) return JSON.parse(text);
  if (/^-?\d/.test(text) && String(Number(text)) === text) return Number(text);
  if (/^["[{]/.test(text)) return jsonIn(text) ?? text;
  const quoted = text.length > 1 && text.startsWith("'") && text.endsWith("'") ? text.slice(1, -1).replaceAll("''", '\n') : undefined;
  return quoted === undefined || quoted.includes("'") ? text : quoted.replaceAll('\n', "'");
}

/** The details by their names, and why they can't be read if so. */
function homeDetails(written: string): { readonly data: Readonly<Record<string, unknown>>; readonly problem?: string } {
  const all = written.trim().startsWith('{') ? jsonIn(written) : undefined;
  if (isRecord(all)) return { data: all };
  const data = new Map<string, unknown>();
  const unread = (problem: string) => ({ data: {}, problem });
  for (const line of written.split('\n').filter((one) => one.trim() !== '')) {
    const [, before = '', name, value = ''] = /^(\s*)([^\s:={}[\]"',]+)\s*[:=](.*)$/.exec(line) ?? [];
    if (name === undefined) return unread('Write each detail with its name on a line of its own, such as position: 40');
    // What stands further in belongs to the line above it.
    if (before !== '' && data.size > 0) return unread('Write what belongs to one detail on one line, such as variables: {"wait": 3}');
    if (data.has(name)) return unread(`Enter the detail "${name}" only once`);
    data.set(name, detailIn(value.trim()));
  }
  return { data: Object.fromEntries(data) };
}

export function homeActionProblem({ action, device, details = '' }: HomeAction): string | undefined {
  if (!/^\s*\w+\.\w+\s*$/.test(action)) return 'Enter the action with its kind, such as light.toggle';
  const { data, problem } = homeDetails(details);
  return problem ?? (device.trim() && Object.hasOwn(data, 'entity_id') ? 'Enter the device only once, above or as entity_id among the details' : undefined);
}

export const HOME_ACTION_HELP = 'Runs an action that has no switch here, such as an evening scene or opening a lock. Actions that run programs on the computer of Home Assistant, or reload, stop or restart it, are blocked.';

/** The person enters the action and starts it, which confirms it: also for locks, and for scenes that may open one. */
export async function runHomeAction(client: Caller, { action, device, details = '' }: HomeAction): Promise<void> {
  const [domain, service] = action.trim().split('.');
  await client.call('ha.callService', {
    domain, service, data: { ...(device.trim() ? { entity_id: device.trim() } : {}), ...homeDetails(details).data }, ownerConfirmedPhysicalSecurity: true,
  });
}
