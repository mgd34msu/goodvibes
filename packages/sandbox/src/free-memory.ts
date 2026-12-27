import { freemem, totalmem } from 'node:os';

/** JavaScript has no texts of more than four times this length, and needs twice the length to put one together. */
export const LONGEST_TEXT = 2 ** 29;
/** The pieces, the whole text, what is read out of it, and what is made of that for the chat. */
const COPIES = 6;
/** What always has room, and how much more there is before the memory is looked at again. */
const STEP_BYTES = 16 * 1024 * 1024;

/** macOS only counts as free what nothing was ever kept in, though it gives much more when it is asked. */
export const freeMemory = (): number => (process.platform === 'darwin' ? Math.max(freemem(), totalmem() / 4) : freemem());

/** Whether there is memory for a text that comes in pieces, is put together and then read. `freed` was let go of just now, or can be. */
export const hasRoomForText = (chars: number, freed = 0): boolean => chars < LONGEST_TEXT && chars * COPIES < freeMemory() + freed;

/** The same for something that grows and shrinks. It costs next to nothing, so it can be asked for every piece. */
export function roomForGrowing(): (chars: number) => boolean {
  let lookedAt = 0;
  return (chars) => {
    lookedAt = Math.min(lookedAt, chars);
    if (chars - lookedAt < STEP_BYTES) return true;
    lookedAt = chars;
    return hasRoomForText(chars);
  };
}
