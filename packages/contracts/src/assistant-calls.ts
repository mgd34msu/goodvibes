/** What the screens need of the assistant without its schemas: names, calls and what it begins with. */
import type { AssistantItemState, AssistantLook, AssistantLooksAt } from './assistant.ts';

export const ASSISTANT_MODULE = 'mod-assistant';
/** What it is called until the user gives it a name. */
export const ASSISTANT_NAME = 'Assistant';
export const MAX_ASSISTANT_NAME = 40;

/** What its figure is made of. Each choice goes with every other one, and in every theme. */
export const ASSISTANT_SHAPES = ['round', 'soft', 'drop', 'flower', 'cloud', 'star'] as const;
export const ASSISTANT_COLORS = ['blue', 'teal', 'green', 'yellow', 'orange', 'pink', 'purple'] as const;
export const ASSISTANT_EYES = ['dots', 'wide', 'happy', 'sleepy', 'wink', 'stars'] as const;
export const ASSISTANT_EXTRAS = ['none', 'glasses', 'sunglasses', 'headphones', 'hat', 'bow', 'antenna'] as const;
/** What it looks like until the user changes it. */
export const FIRST_LOOK: Extract<AssistantLook, { readonly kind: 'figure' }> = { kind: 'figure', shape: 'round', color: 'blue', eyes: 'dots', extra: 'none' };

/** How it talks. That changes its words, never what it does or may do. */
export const ASSISTANT_MANNERS = ['plain', 'warm', 'brief', 'playful', 'frank'] as const;

export const LOOKS_AT_EVERYTHING: AssistantLooksAt = { mail: true, calendar: true, dates: true, checks: true, automation: true };
/** The time the daily briefing comes at until the user chooses another one. */
export const BRIEFING_TIME = '08:00';

export { ASSISTANT_CHAT_ID, ASSISTANT_ELSEWHERE } from './assistant-chat.ts';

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
  /** `{}` → `AssistantPictureSchema`, or null when it has a figure */
  picture: 'assistant.picture',
  /** `AssistantPictureSchema` → AssistantState. It looks like this from now on. */
  setPicture: 'assistant.setPicture',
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
  /** `{ id: the session of an agent }` → `{ sessionId }`: its chat as it can be opened, here or on the machine that has it. Fails naming that one when it can't be reached. */
  chatOf: 'assistant.chatOf',
} as const;

export const MACHINE_CALLS = {
  /** `{}` → `{ projects: KnownProject[] }` */
  projectsEverywhere: 'projects.everywhere',
  /** `{ nodeId }` → WakeAnswer. Answers when the machine is on, or when it is clear that it doesn't come. */
  wake: 'machines.wake',
} as const;
