/** In an installation that was copied: whether what came with it and runs by itself does so here too, as a page of the terminal app. */
import { copiedHomeText } from '@goodvibes/contracts/cloned-install';
import { COPIED_HOME_ENTRY, copiedHomeChoices, decideOnCopy } from '../cloned-install.ts';
import { doneNotice } from './modals/notice.ts';
import { PagesScreen, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

class CopiedHomeScreen extends PagesScreen<'start'> {
  readonly name = COPIED_HOME_ENTRY;

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, 'start');
  }

  begin(): void {
    this.show();
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  protected view(): PagesView<unknown> {
    const { copiedHome } = this.client.getState();
    if (!copiedHome) return { title: '', lines: [{ text: 'Nothing that came with the copy runs by itself.' }], rows: [] };
    return {
      title: '',
      lines: [{ text: copiedHomeText(copiedHome) }],
      rows: copiedHomeChoices(copiedHome).map((choice) => ({
        id: choice.id,
        label: choice.label,
        decides: true,
        run: () => this.attempt(async () => this.say(doneNotice(await decideOnCopy(this.client, choice)))),
      })),
    };
  }
}

export function openCopiedHomeScreen(tui: TuiSessionState, actions: Actions): void {
  new CopiedHomeScreen(tui, actions).begin();
}
