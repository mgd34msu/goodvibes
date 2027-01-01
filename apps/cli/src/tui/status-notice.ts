/** What is said in the line below the chat for a while. */
import { unrefTimer } from '@goodvibes/contracts';
import type { TuiSessionState } from './tui-state.ts';

/** For what was begun on a screen that is closed by now: whoever does something else meanwhile has to notice it. */
export const SAID_ELSEWHERE_MS = 12_000;

/** So wide a text can be there without taking rows from the chat. */
export const widthBelowChat = (cols: number): number => Math.max(1, cols - 6);

/** What reading takes, at about 1,000 characters in a minute. More than half a minute is only for what has no room on the screen. */
const readingTime = ({ length }: string): number => Math.min(30_000, length * 60);

export function sayBelowChat(tui: TuiSessionState, renderNow: () => void, text: string, ms = 4_000): void {
  if (tui.closed) return;
  tui.statusMessage = text;
  if (tui.statusClearTimer) clearTimeout(tui.statusClearTimer);
  tui.statusClearTimer = setTimeout(() => {
    tui.statusClearTimer = null;
    if (tui.closed) return;
    tui.statusMessage = undefined;
    renderNow();
  }, Math.max(ms, readingTime(text)));
  unrefTimer(tui.statusClearTimer);
  renderNow();
}
