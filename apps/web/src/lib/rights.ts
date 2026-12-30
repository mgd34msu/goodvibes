/** What is shown on a connection that may not do everything: the pages GoodVibes answers there, and none that it refuses. */
import { useSyncExternalStore, type ReactNode } from 'react';
import { mayCall, type LimitedRights, type PageNeeds } from '@goodvibes/contracts';
import type { Destination } from '../app/routes-and-cluster.ts';
import type { InspectorTab } from '../components/InspectorPanels.tsx';
import type { SettingsSection } from '../components/settings-sections.ts';
import { useActiveClientStore } from './client-store.ts';
import { isDesktopShell } from './desktop-bridge.ts';

/** Nothing for a connection that may do everything. */
export type Rights = LimitedRights | undefined;

const nothingChanges = (): (() => void) => () => {};

/** The rights of the connection on screen, for a part that isn't given the state. */
export function useRights(): Rights {
  const store = useActiveClientStore();
  const read = (): Rights => store?.getSnapshot().rights;
  return useSyncExternalStore(store?.subscribe ?? nothingChanges, read, read);
}

export const mayDoEverything = (rights: Rights): boolean => rights === undefined;

/** For a part of a row or a card that only such a connection can use. */
export const WithFullRights = ({ children }: { readonly children: ReactNode }): ReactNode => (mayDoEverything(useRights()) ? children : null);

/** What fills each page of a row. One without a call has something for every connection, or only for one with full rights. */
export type PageCalls<Id extends string> = Readonly<Record<Id, PageNeeds | 'all' | 'full'>>;

/** Tells which pages of a row a connection may use. */
export function pagesFor<Id extends string>(rights: Rights, calls: PageCalls<Id>): (id: Id) => boolean {
  return (id) => {
    const call = calls[id];
    return call === 'all' || mayDoEverything(rights) || (call !== 'full' && mayCall(rights, call));
  };
}

/** The page to show: the one that was chosen, or the first one the connection may use. */
export function pageFor<Id extends string>(rights: Rights, calls: PageCalls<Id>, chosen: Id): Id {
  const isHere = pagesFor(rights, calls);
  return isHere(chosen) ? chosen : (Object.keys(calls) as Id[]).find(isHere) ?? chosen;
}

const LIBRARY = ['memory.list', 'knowledge.list', 'templates.list'] as const satisfies readonly PageNeeds[];

/** Work lists the agents, and Places has the page of the device itself. */
export function hasDestination(rights: Rights, destination: Destination): boolean {
  if (destination === 'library') return LIBRARY.some((call) => mayCall(rights, call));
  if (destination === 'plugins') return mayCall(rights, 'plugins.listPanels');
  return (destination !== 'personal' && destination !== 'assistant' && destination !== 'profile') || mayDoEverything(rights);
}

export const hasInspectorTab = (rights: Rights, tab: InspectorTab): boolean =>
  pagesFor<InspectorTab>(rights, {
    fleet: 'all', git: 'all', ops: 'all', terminal: 'pty.list', preview: 'preview.list', plugins: 'plugins.listPanels',
  })(tab);

const COMMANDS: Readonly<Record<string, (rights: Rights) => boolean>> = {
  '/library': (rights) => hasDestination(rights, 'library'),
  '/personal': (rights) => hasDestination(rights, 'personal'),
  '/terminal': (rights) => hasInspectorTab(rights, 'terminal'),
  '/preview': (rights) => hasInspectorTab(rights, 'preview'),
  '/plugins': (rights) => hasInspectorTab(rights, 'plugins'),
  '/reload': mayDoEverything,
  '/autonomy': mayDoEverything,
  '/mode': mayDoEverything,
};

/** A command of the app itself. Those that aren't named above are for every connection. */
export const hasAppCommand = (rights: Rights, command: string): boolean => COMMANDS[command.trim()]?.(rights) ?? true;

export function hasSettings(rights: Rights, section: SettingsSection): boolean {
  if (section === 'migration') return mayDoEverything(rights) || isDesktopShell();
  return pagesFor<Exclude<SettingsSection, 'migration'>>(rights, {
    appearance: 'all',
    // The wake word is this browser's own.
    voice: 'all',
    harnesses: 'drivers.usage',
    providers: 'providers.list',
    modules: 'modules.list',
    diagnostics: 'daemon.status',
    assistant: 'full',
    permissions: 'full',
    remote: 'full',
    plugins: 'full',
  })(section);
}
