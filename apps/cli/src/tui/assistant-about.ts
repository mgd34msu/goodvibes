/** Opens what a message of the assistant or an entry of its list is about, each in the screen it has anyway. */
import type { AssistantAbout } from '@goodvibes/contracts';
import { openCalendarScreen } from './calendar-screen.ts';
import { openDatesScreen } from './dates-screen.ts';
import { openFleetScreen } from './fleet-screen.ts';
import { openMachineScreen } from './machine-screen.ts';
import { openMailScreen } from './mail-screen.ts';
import { openChatOfAgent } from './open-chat.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';
import { openWatchedChecks } from './watched-checks-screen.ts';

/** `goBack` shows again what it was opened from. Without it the chat is there again. */
export function openAbout(tui: TuiSessionState, actions: TuiSessionActions, { source, id }: AssistantAbout, goBack?: () => void): void {
  const close = goBack ?? ((): void => actions.closeModal(null));
  const over = { ...actions, closeModal: close };
  switch (source) {
    case 'mail': openMailScreen(tui, actions, { mailId: id, goBack }); return;
    case 'calendar': openCalendarScreen(tui, over, id === undefined ? undefined : { at: 'event', eventId: id }); return;
    case 'briefing': openCalendarScreen(tui, over); return;
    case 'date': openDatesScreen(tui, over, id); return;
    case 'check': openWatchedChecks(tui, actions.renderNow, close, id); return;
    case 'machine': openMachineScreen(tui, over); return;
    default:
      if (id !== undefined && tui.client.getState().sessions.some((session) => session.id === id)) {
        actions.closeModal(null);
        void openChatOfAgent(tui, actions, id, [...tui.openedFrom, tui.activeSessionId]);
      } else if (source === 'agent') openFleetScreen(tui, over, id);
      else if (source === 'automation') void actions.openWorkspaceModal('schedules');
  }
}
