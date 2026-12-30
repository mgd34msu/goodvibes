/** What the assistant's model is told along with some of its looks, and what the user is told of something it can't read. */
import type { AssistantItem, AssistantSource } from '@goodvibes/contracts';

/** For entries whose own moment has come, not only the time at which the assistant wanted to look at them. */
export const momentHasCome = (items: readonly AssistantItem[]): string => `# It is time for\n${items.map(({ id, title }) => `- [${id}] ${title}`).join('\n')}\n\n`
  + 'This is the moment that stands at them as `due`. The user counts on hearing of it now: tell them with `assistant_tell`, unless they know that it is time, or it is over.';

/** For things the briefing of the day had to do without. */
export const MISSED_BRIEFING = 'The briefing of today is written already, without what stands under "What has come in". So tell the user what of it would have been worth a line there, all of it in one short message.';

/** In place of what came in, while something in it may be what the model fails on. */
export const withoutThings = (count: number): string => `## Not here\n${count === 1 ? 'Something has come in that you look at' : `${count} things have come in that you look at`} by yourself after this briefing. Leave that out here.`;

/** In place of the whole day, and without the list. */
export const WITHOUT_DAY = 'Your calendar, the dates, your agents, the open questions and your list can\'t be shown to you today: the briefing failed with them. '
  + 'Say so in one line, and that the user finds them in the calendar and under Work.';

/** For a look at one thing that has failed with others: what else stands in each look can be the reason as well. */
export const WITHOUT_LIST = 'Your list and what you last wrote to the user are left out above, because a look with them has failed. Read the list with `assistant_list` where you need it.';

const CANT_READ: Readonly<Record<AssistantSource, string>> = {
  mail: 'read this mail',
  calendar: 'read this event',
  date: 'read this date',
  check: 'look at these checks',
  automation: 'read what came out of this run',
  agent: 'read what this agent has written',
  machine: 'look at this',
  chat: 'look at this',
  briefing: 'look at this',
};

/**
 * Said to the user. The title of what came in stands above the message, and not in it: this chat is read by the same
 * model. An entry of the list is read by it with every look anyway.
 */
export const cantRead = (source: AssistantSource, entry?: string): string =>
  `I can't ${entry === undefined ? CANT_READ[source] : `look at “${entry}” on my list`}: my model fails on it each time, and on nothing else. Please have a look yourself.`;
