/** Which screens are filled again after GoodVibes could not be reached for a while, and what a person did there that stays. */
import { loadsByItself } from '@goodvibes/client-runtime';
import type { ActiveWorkspaceModal } from './tui-state.ts';

/** What is chosen or typed on each of them. The other screens read again by themselves, or show nothing of the service. */
const STAYS: Partial<Record<ActiveWorkspaceModal['kind'], readonly string[]>> = {
  autonomy: [],
  compaction: [],
  drivers: [],
  hosts: ['query', 'selectedIndex', 'mode', 'form', 'formField', 'isWanted'],
  model: ['query', 'selectedProvider', 'categoryFilter', 'availableOnly', 'groupBy'],
  modules: ['query'],
  panels: [],
  permissions: ['tab', 'addingNeverRun', 'neverRunDraft'],
  plugins: ['query'],
  providers: ['query', 'filter', 'mode', 'keyDraft', 'setKeyTarget'],
  settings: ['query', 'selectedIndex', 'topicIndex', 'focusRegion'],
  setup: ['topicIndex', 'selectedIndex'],
};

/** `isUnfilled` when there was no connection as the screen was opened. */
export function mustFillAgain(screen: ActiveWorkspaceModal, isUnfilled: boolean): boolean {
  if (!(screen.kind in STAYS)) return false;
  if (screen.kind === 'providers' && (screen.mode === 'oauth-pending' || screen.mode === 'sign-in')) return false;
  if (screen.kind === 'setup' && Object.values(screen.fieldsByTopic).some((fields) => fields.some(({ dirty }) => dirty))) return false;
  if (screen.kind === 'hosts' && screen.saving) return false;
  // The hosts show the connection itself
  return isUnfilled || screen.kind === 'hosts' || Object.values(screen).some((text) => typeof text === 'string' && loadsByItself(text));
}

export const whatStays = (screen: ActiveWorkspaceModal): object =>
  Object.fromEntries(Object.entries(screen).filter(([name]) => STAYS[screen.kind]?.includes(name)));
