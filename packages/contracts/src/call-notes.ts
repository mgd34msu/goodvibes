/** What the agent of a chat is told when the user talks with it in a call, wherever in the group the call is. */
import { z } from 'zod';
import { INTERRUPTED_HEADING, ON_A_CALL_HEADING } from './message-notes.ts';

/** What only the machine that has the call knows of a message that was said there. */
export const SaidInCallSchema = z.object({
  /** The end of what the user has heard of the answer they spoke over. Empty when it was nothing, missing when they spoke over none. */
  heard: z.string().optional(),
});
export type SaidInCall = z.infer<typeof SaidInCallSchema>;

export const CALL_NOTE = `${ON_A_CALL_HEADING}\n`
  + 'The user is talking with you. What they say is written down for you, so a name or a rare word can be wrong, and your answer is read aloud to them while you write it. '
  + 'Answer the way one speaks: in the language they speak, briefly, in plain whole sentences, with what matters most first. Write no tables, lists, headings, links or code, '
  + 'unless they ask for something that has to be read. A block of code is not read aloud, so say in a sentence that it is in the chat. '
  + 'Before you do something that takes more than a moment, say in one short sentence what you are going to do. '
  + 'When they say something while you work, answer it first, and go on with your work unless they want something else. '
  + 'A card on their screen that asks for their approval is only answered by a tap on it, not by what they say.';

export const cutShortNote = (heard: string): string => (heard === ''
  ? `${INTERRUPTED_HEADING}\nThe user began to speak before they had heard anything of your last answer.`
  : `${INTERRUPTED_HEADING}\nThe user began to speak while your last answer was read aloud. They have not heard what comes after: “${heard}”`);
