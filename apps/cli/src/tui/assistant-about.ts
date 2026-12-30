/** Opens what a message of the assistant or an entry of its list is about, each in the screen it has anyway. */
import { chatNotHere } from '@goodvibes/client-runtime';
import type { AssistantAbout } from '@goodvibes/contracts';
import { openCalendarScreen } from './calendar-screen.ts';
import { openDatesScreen } from './dates-screen.ts';
import { openMachineScreen } from './machine-screen.ts';
import { openMailScreen } from './mail-screen.ts';
import { openChatOfAgent } from './open-chat.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';
import { openWatchedChecks } from './watched-checks-screen.ts';

/** `goBack` shows again what it was opened from. Without it the chat is there again. Gives why it can't be opened. */
export function openAbout(tui: TuiSessionState, actions: TuiSessionActions, { source, id }: AssistantAbout, goBack?: () => void): string | undefined {
  const close = goBack ?? ((): void => actions.closeModal(null));
  const over = { ...actions, closeModal: close };
  switch (source) {
    case 'mail': openMailScreen(tui, actions, { mailId: id, goBack }); break;
    case 'calendar': openCalendarScreen(tui, over, id === undefined ? undefined : { at: 'event', eventId: id }); break;
    case 'briefing': openCalendarScreen(tui, over); break;
    case 'date': openDatesScreen(tui, over, id); break;
    case 'check': openWatchedChecks(tui, actions.renderNow, close, id); break;
    case 'machine': openMachineScreen(tui, over); break;
    case 'chat': break;
    default:
      if (id === undefined) void actions.openWorkspaceModal('schedules');
      else if (tui.client.getState().sessions.some((session) => session.id === id)) {
        actions.closeModal(null);
        void openChatOfAgent(tui, actions, id, [...tui.openedFrom, tui.activeSessionId]);
      } else return chatNotHere(source, tui.assistant.state);
  }
  return undefined;
}
