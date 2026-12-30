/** What the screens need of the assistant without its schemas: names, calls and what it begins with. */
import type { AssistantItemState, AssistantLooksAt } from './assistant.ts';

export const ASSISTANT_MODULE = 'mod-assistant';
/** What it is called until the user gives it a name. */
export const ASSISTANT_NAME = 'Assistant';
export const MAX_ASSISTANT_NAME = 40;

export const LOOKS_AT_EVERYTHING: AssistantLooksAt = { mail: true, calendar: true, dates: true, checks: true, automation: true };
/** The time the daily briefing comes at until the user chooses another one. */
export const BRIEFING_TIME = '08:00';

/** Those that aren't over. */
export const isOpenItem = ({ state }: { readonly state: AssistantItemState }): boolean => state !== 'done' && state !== 'dropped';

/** Where a notice about a message of the assistant leads: into its chat, to that message. For the `route` of a push. */
export const assistantRoute = (sessionId: string, messageId: string): string =>
  `#/session/${encodeURIComponent(sessionId)}?message=${encodeURIComponent(messageId)}`;

/** The calls. Those that change something answer what it is afterwards. */
export const ASSISTANT_CALLS = {
  /** `{}` → AssistantState */
  state: 'assistant.state',
  /** `StartAssistantSchema` → AssistantState. Makes its chat; when there is one, it is that one. */
  start: 'assistant.start',
  /** `StartAssistantSchema` → AssistantState */
  change: 'assistant.change',
  /** `{ upTo: message id }` → AssistantState */
  markRead: 'assistant.markRead',
  /** `{}` → AssistantState. The briefing comes now, and at its time as well. */
  briefNow: 'assistant.briefNow',
  /** `{ over?: boolean, limit?, offset? }` → `{ items, total }`; `over` for those that are done or dropped */
  items: 'assistant.items',
  /** `SaveItemSchema` → AssistantItem */
  saveItem: 'assistant.saveItem',
  /** `{ id, state: 'open' | 'done' | 'dropped' }` → AssistantItem */
  setItemState: 'assistant.setItemState',
} as const;

export const MACHINE_CALLS = {
  /** `{}` → `{ projects: KnownProject[] }` */
  projectsEverywhere: 'projects.everywhere',
  /** `{ nodeId }` → WakeAnswer. Answers when the machine is on, or when it is clear that it doesn't come. */
  wake: 'machines.wake',
} as const;
