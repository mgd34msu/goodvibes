/** What each window of this browser shows, for the other windows and for the service worker (sw.js). The browser lists the locks a window holds, and lets go of them when it is gone. */

/** Followed by what is shown, as JSON. */
const NAME = 'gv_window:';

export interface ShownHere {
  /** The computer the window is connected to, as `resolvePushHostScope` gives it. */
  readonly scope: string | null;
  readonly sessionId?: string | undefined;
  readonly hasFocus: boolean;
}

const windowId = Math.random();
let letGo: () => void = () => {};

/** Takes the place of what was said before. */
export function sayWhatIsShown(shown: ShownHere): void {
  letGo();
  const until = new Promise<void>((resolve) => { letGo = resolve; });
  void navigator.locks?.request(NAME + JSON.stringify({ windowId, ...shown }), () => until).catch(() => {});
}

/** What all windows show now, this one too. */
export async function shownInWindows(): Promise<readonly ShownHere[]> {
  const { held = [] } = await navigator.locks?.query() ?? {};
  return held.flatMap(({ name }) => (name?.startsWith(NAME) ? [JSON.parse(name.slice(NAME.length)) as ShownHere] : []));
}
