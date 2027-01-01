/** What can answer, to choose from in the chat while nothing is set up that does. */
import {
  askCanAnswer, chatNowUses, findLocalModel, GUIDE_TITLE, guideText, nameOfProgram, needsGuide, NO_LOCAL_MODEL, programsToUse, whyNotDone,
} from '@goodvibes/client-runtime';
import { NO_MODEL_YET, type DriverId, type DriverStatusRecord } from '@goodvibes/contracts';
import { keepOrSay } from '../restricted-connection.ts';
import { howToChoose, offeredRows, type OfferedLook } from './action-rows.ts';
import type { GuideWay, Line, WayOn } from './cell-grid.ts';
import { ansiWrap } from './themes.ts';
import { getActiveSession, type TuiSessionActions, type TuiSessionState } from './tui-state.ts';

const USE = 'use:';

export const isGuideWay = (way: WayOn | undefined): way is GuideWay =>
  way === 'chatgpt' || way === 'key' || way === 'local' || way?.startsWith(USE) === true;

/** Asks anew whether GoodVibes' own agent has a model to answer with. */
export function refreshCanAnswer(tui: TuiSessionState, { renderNow }: Pick<TuiSessionActions, 'renderNow'>): void {
  const { hostGen, activeSessionId: sessionId } = tui;
  void askCanAnswer((method, params) => tui.client.call(method, params), { sessionId, driverId: 'native' }).then((said) => {
    if (tui.closed || tui.hostGen !== hostGen || tui.activeSessionId !== sessionId) return;
    tui.canAnswer = said;
    renderNow();
  }, () => {});
}

function guideRows({ replyId, programs, isKept, canSend, isLimited, look, key }: {
  /** What its rows belong to. */
  readonly replyId: string;
  readonly programs: readonly DriverStatusRecord[];
  /** A message was written already, which goes out once something can answer it. */
  readonly isKept: boolean;
  /** Something can answer by now, and the message still stands here. */
  readonly canSend: boolean;
  /** This connection may not sign in or change settings. */
  readonly isLimited: boolean;
  readonly look: OfferedLook;
  readonly key: string;
}): ReadonlyArray<string | Line> {
  const rowsOf = offeredRows({ replyId, reason: GUIDE_TITLE }, look);
  if (canSend) return ['', ...rowsOf('Something can answer now.'), ...rowsOf('Send the message', 'retry'), ...rowsOf(howToChoose(1, key)), ''];
  const ways: ReadonlyArray<readonly [way: GuideWay, label: string]> = [
    ...programsToUse(programs).map(({ id, label }) => [`${USE}${id}`, label] as const),
    ...(isLimited ? [] : [
      ['chatgpt', 'Sign in with ChatGPT'],
      ['key', 'Enter an API key'],
      ['local', 'Use a local model'],
    ] as const),
  ];
  return [
    '',
    `  ${ansiWrap(look.isPlain ? '' : look.theme.accent, GUIDE_TITLE)}`,
    ...rowsOf(guideText({ isKept, mayChange: !isLimited })),
    ...ways.flatMap(([way, label]) => rowsOf(label, way)),
    ...(ways.length > 0 ? rowsOf(howToChoose(ways.length, key)) : []),
    '',
  ];
}

/** What stands at the end of the open chat: in an empty one, and below a message that nothing could answer. `failed` is the reply that says so. */
export function guideOfChat(tui: TuiSessionState, { failed, isEmpty }: {
  readonly failed: { readonly id: string; readonly content: string } | undefined;
  readonly isEmpty: boolean;
}, look: OfferedLook, key: string): ReadonlyArray<string | Line> {
  const { driverId, model } = getActiveSession(tui);
  if (driverId !== 'native' || !(isEmpty ? model === undefined && needsGuide(tui.canAnswer) : failed?.content.includes(NO_MODEL_YET))) return [];
  const { drivers, rights } = tui.client.getState();
  return guideRows({
    replyId: failed?.id ?? 'model-guide',
    programs: drivers,
    isKept: !isEmpty,
    canSend: !isEmpty && tui.canAnswer?.canAnswer === true,
    isLimited: rights !== undefined,
    look,
    key,
  });
}

/** Does what a row of the guide says. */
export function takeGuideWay(tui: TuiSessionState, actions: TuiSessionActions, way: GuideWay): void {
  const { hostGen, client, activeSessionId: sessionId } = tui;
  const isHere = (): boolean => !tui.closed && tui.hostGen === hostGen;
  const open = (opts: Parameters<TuiSessionActions['openWorkspaceModal']>[1]): Promise<void> => actions.openWorkspaceModal('providers', opts).catch((err: unknown) => {
    if (isHere()) actions.setTransientStatus(whyNotDone('It could not be opened', err));
  });
  if (way === 'chatgpt') void open({ initialQuery: 'openai-codex', autoConfigure: true });
  else if (way === 'key') void open({ initialTab: 'unconfigured' });
  else if (way === 'local') {
    actions.setTransientStatus('Looking for a model on the computer of GoodVibes…');
    void findLocalModel((method, params) => client.call(method, params)).then((isFound) => {
      if (!isHere()) return;
      if (isFound) {
        actions.setTransientStatus('A model on the computer of GoodVibes answers from now on');
        return;
      }
      void open({}).then(() => {
        if (tui.activeWorkspaceModal?.kind !== 'providers') return;
        tui.activeWorkspaceModal.statusNotice = NO_LOCAL_MODEL;
        actions.renderNow();
      });
    }, (err: unknown) => {
      if (isHere()) actions.setTransientStatus(whyNotDone('It could not be looked for', err));
    });
  } else {
    const driverId = way.slice(USE.length) as DriverId;
    void client.call('session.update', { sessionId, driverId }).then(async () => {
      if (!isHere()) return;
      actions.setTransientStatus(chatNowUses(client.getState().drivers, driverId));
      const notKept = await keepOrSay(client, 'drivers.default', driverId);
      if (notKept && isHere()) actions.setTransientStatus(notKept);
    }).catch((err: unknown) => {
      if (isHere()) actions.setTransientStatus(whyNotDone(`This chat could not be switched to ${nameOfProgram(driverId)}`, err));
    });
  }
}
