/** What is shown on a connection that may not do everything. GoodVibes refuses the rest there, so none of it is offered. */
import { useSyncExternalStore, type ReactNode } from 'react';
import type { LimitedRights } from '@goodvibes/contracts';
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

/** Commits, staging and taking changes back, and pausing or ending agents. */
export const mayWorkInProjects = (rights: Rights): boolean => rights !== 'chats';

/** Places has the page of the device itself. */
export function hasDestination(rights: Rights, destination: Destination): boolean {
  if (mayDoEverything(rights) || destination === 'chat' || destination === 'places') return true;
  return destination === 'work' && mayWorkInProjects(rights);
}

export function hasInspectorTab(rights: Rights, tab: InspectorTab): boolean {
  return mayDoEverything(rights) || tab === 'fleet' || tab === 'git' || tab === 'ops';
}

const COMMANDS: Readonly<Record<string, (rights: Rights) => boolean>> = {
  '/work': (rights) => hasDestination(rights, 'work'),
  '/library': (rights) => hasDestination(rights, 'library'),
  '/personal': (rights) => hasDestination(rights, 'personal'),
  '/places': mayDoEverything,
  '/terminal': (rights) => hasInspectorTab(rights, 'terminal'),
  '/preview': (rights) => hasInspectorTab(rights, 'preview'),
  '/plugins': (rights) => hasInspectorTab(rights, 'plugins'),
  '/reload': mayDoEverything,
  '/autonomy': mayDoEverything,
  '/mode': mayDoEverything,
};

/** A command of the app itself. Those that aren't named above are for the chat. */
export const hasAppCommand = (rights: Rights, command: string): boolean => COMMANDS[command.trim()]?.(rights) ?? true;

/** Only what this browser or this desktop app sets for itself. */
export function hasSettings(rights: Rights, section: SettingsSection): boolean {
  if (mayDoEverything(rights) || section === 'appearance' || section === 'voice') return true;
  return section === 'migration' && isDesktopShell();
}
