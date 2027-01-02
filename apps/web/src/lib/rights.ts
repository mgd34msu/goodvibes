/** What is shown: the pages of what is switched on, and on a connection that may not do everything only those GoodVibes answers there. */
import { useSyncExternalStore, type ReactNode } from 'react';
import { mayCall, type LimitedRights, type PageNeeds } from '@goodvibes/contracts';
import type { Destination } from '../app/routes-and-cluster.ts';
import type { InspectorTab } from '../components/InspectorPanels.tsx';
import type { SettingsSection } from '../components/settings-sections.ts';
import { useActiveClientStore } from './client-store.ts';
import { isDesktopShell } from './desktop-bridge.ts';
import { LIBRARY_MODULES, PERSONAL_MODULES, PLACES_MODULES } from './page-modules.ts';

/** Nothing for a connection that may do everything. */
export type Rights = LimitedRights | undefined;

/** What the connection may do, and what is switched off. The state of a client has all of it. */
export interface Reach {
  readonly rights?: Rights;
  readonly modulesOff?: readonly string[] | undefined;
  /** There from when the assistant was set up. */
  readonly assistantProject?: unknown;
}

export const isSwitchedOff = ({ modulesOff }: Reach, moduleId: string | undefined): boolean => moduleId !== undefined && modulesOff?.includes(moduleId) === true;

const nothingChanges = (): (() => void) => () => {};

/** The rights of the connection on screen, for a part that isn't given the state. */
export function useRights(): Rights {
  const store = useActiveClientStore();
  const read = (): Rights => store?.getSnapshot().rights;
  return useSyncExternalStore(store?.subscribe ?? nothingChanges, read, read);
}

export const mayDoEverything = (rights: Rights): boolean => rights === undefined;

/** For a part of a row or a card that only such a connection can use. Any other one gets what is there `instead`, such as how it stands. */
export const WithFullRights = ({ children, instead = null }: { readonly children: ReactNode; readonly instead?: ReactNode }): ReactNode =>
  (mayDoEverything(useRights()) ? children : instead);

/** What fills each page of a row. One without a call has something for every connection, or only for one with full rights. */
export type PageCalls<Id extends string> = Readonly<Record<Id, PageNeeds | 'all' | 'full'>>;

/** The module behind each page of a row. With several, one that is on is enough. */
export type PageModules<Id extends string> = Readonly<Partial<Record<Id, string | readonly string[]>>>;

/** Tells which pages of a row are there. */
export function pagesFor<Id extends string>(reach: Reach, calls: PageCalls<Id>, modules?: PageModules<Id>): (id: Id) => boolean {
  const { rights } = reach;
  return (id) => {
    const behind = modules?.[id];
    if (behind !== undefined && [behind].flat().every((moduleId) => isSwitchedOff(reach, moduleId))) return false;
    const call = calls[id];
    return call === 'all' || mayDoEverything(rights) || (call !== 'full' && mayCall(rights, call));
  };
}

/** The page to show: the one that was chosen, or the first one that is there. */
export function pageFor<Id extends string>(reach: Reach, calls: PageCalls<Id>, chosen: Id, modules?: PageModules<Id>): Id {
  const isHere = pagesFor(reach, calls, modules);
  return isHere(chosen) ? chosen : (Object.keys(calls) as Id[]).find(isHere) ?? chosen;
}

export const LIBRARY_CALLS: PageCalls<keyof typeof LIBRARY_MODULES> = {
  memory: 'memory.list', knowledge: 'knowledge.list', skills: 'full', templates: 'templates.list', bookmarks: 'full',
};

export const PERSONAL_CALLS: PageCalls<keyof typeof PERSONAL_MODULES> = {
  calendar: 'full', mail: 'full', occasions: 'full', checkins: 'full', payments: 'full', home: 'full', profile: 'full',
};

const pagesOf = <Id extends string>(reach: Reach, calls: PageCalls<Id>, modules: PageModules<Id>): Id[] =>
  (Object.keys(calls) as Id[]).filter(pagesFor(reach, calls, modules));

export const libraryPages = (reach: Reach) => pagesOf(reach, LIBRARY_CALLS, LIBRARY_MODULES);
export const personalPages = (reach: Reach) => pagesOf(reach, PERSONAL_CALLS, PERSONAL_MODULES);

/** Work lists the agents, and Places has the page of the device itself. */
export function hasDestination(reach: Reach, destination: Destination): boolean {
  const { rights } = reach;
  if (destination === 'library') return libraryPages(reach).length > 0;
  if (destination === 'personal') return personalPages(reach).length > 0;
  // Until it is set up for the first time there is nothing of it to be switched on
  if (destination === 'assistant' && reach.assistantProject && isSwitchedOff(reach, 'mod-assistant')) return false;
  if (destination === 'plugins') return mayCall(rights, 'plugins.listPanels');
  return (destination !== 'assistant' && destination !== 'profile') || mayDoEverything(rights);
}

export const hasInspectorTab = (rights: Rights, tab: InspectorTab): boolean =>
  pagesFor<InspectorTab>({ rights }, {
    fleet: 'all', git: 'all', ops: 'all', terminal: 'pty.list', preview: 'preview.list', plugins: 'plugins.listPanels',
  })(tab);

const COMMANDS: Readonly<Record<string, (reach: Reach) => boolean>> = {
  '/library': (reach) => hasDestination(reach, 'library'),
  '/personal': (reach) => hasDestination(reach, 'personal'),
  '/terminal': ({ rights }) => hasInspectorTab(rights, 'terminal'),
  '/preview': ({ rights }) => hasInspectorTab(rights, 'preview'),
  '/plugins': ({ rights }) => hasInspectorTab(rights, 'plugins'),
  '/reload': ({ rights }) => mayDoEverything(rights),
  '/autonomy': ({ rights }) => mayDoEverything(rights),
  '/mode': ({ rights }) => mayDoEverything(rights),
};

/** A command of the app itself. Those that aren't named above are for every connection. */
export const hasAppCommand = (reach: Reach, command: string): boolean => COMMANDS[command.trim()]?.(reach) ?? true;

export function hasSettings(reach: Reach, section: SettingsSection): boolean {
  if (section === 'migration') return mayDoEverything(reach.rights) || isDesktopShell();
  if (section === 'assistant') return hasDestination(reach, section);
  return pagesFor<Exclude<SettingsSection, 'migration' | 'assistant'>>(reach, {
    appearance: 'all',
    // The wake word is this browser's own.
    voice: 'all',
    harnesses: 'drivers.usage',
    providers: 'providers.list',
    modules: 'modules.list',
    diagnostics: 'daemon.status',
    permissions: 'full',
    remote: 'full',
    plugins: 'full',
  }, { remote: PLACES_MODULES.remote })(section);
}
