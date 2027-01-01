/**
 * A new version of GoodVibes: loads its page once that disturbs nothing, says when an open panel holds it up, and shows what
 * isn't back in its field afterwards.
 */
import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import type { ClientStore } from '../lib/client-store.ts';
import { bringBack, dismissNotBack, isPageAtRest, openPanels, useNotBack } from '../lib/page-state-restore.ts';
import { applyPwaUpdate, usePwaState } from '../lib/pwa.ts';
import { safeGetSessionStorage, safeSetSessionStorage } from '../lib/safe-browser.ts';
import { RecoveredText } from './RecoveredText.tsx';

const LOADED_KEY = 'gv_loaded_build';
const LOOK_EVERY_MS = 1_000;

const HIDDEN_TAB = '[data-tab][style*="display: none"]';

/** The title of the page in sight that this one lies behind. Missing when the whole tab they are on is hidden. */
function inFrontOf(panel: Element): string | undefined {
  const place = panel.closest(HIDDEN_TAB)?.parentElement;
  if (!place || place.closest(HIDDEN_TAB)) return undefined;
  return [...place.children].find((tab) => tab.matches(`[data-title]:not(${HIDDEN_TAB})`))?.getAttribute('data-title') ?? undefined;
}

const nameOf = (panel: Element): string => {
  const name = !(panel instanceof HTMLIFrameElement) ? 'the terminal' : panel.title ? `“${panel.title}”` : 'a page';
  if (panel.getClientRects().length > 0) return name;
  const inFront = inFrontOf(panel);
  return inFront === undefined ? `${name} on another ${panel.closest('.gv-inspector') ? 'tab of the side panel' : 'page'}` : `${name} behind “${inFront}”`;
};
const namesOf = (panels: readonly Element[]): readonly string[] => [...new Set(panels.map(nameOf))];
const listed = (names: readonly string[]): string => new Intl.ListFormat('en').format(names);

/** A terminal comes back as it was, since it runs in the service. The pages begin anew. */
function whyHeldUp(panels: readonly Element[]): string {
  const open = namesOf(panels);
  const pages = namesOf(panels.filter((panel) => panel instanceof HTMLIFrameElement));
  const line = `A new version of GoodVibes is ready. It waits as long as ${listed(open)} ${open.length > 1 ? 'are' : 'is'} open.`;
  return pages.length === 0 ? line : `${line} If you load it now, what is typed ${pages.length < open.length ? `in ${listed(pages)}` : 'there'} is lost.`;
}

export function PageUpdateNotice({ store, isConnected }: { readonly store: ClientStore; readonly isConnected: boolean }) {
  const { updateAvailable, servedBuild } = usePwaState();
  const { typed, again } = useNotBack();
  /** Empty while no panel holds the new version up. */
  const [heldUp, setHeldUp] = useState('');
  const [hiddenBuild, setHiddenBuild] = useState<string>();

  useEffect(() => {
    if (isConnected) bringBack();
  }, [isConnected]);

  useEffect(() => {
    // Once for each version. If the page is still the old one then, only a press loads it again. The desktop app has its page
    // in itself and starts again only when somebody wants that.
    if (!updateAvailable || !servedBuild || !isConnected || safeGetSessionStorage(LOADED_KEY) === servedBuild) return undefined;
    const look = setInterval(() => {
      const isAtRest = isPageAtRest() && !store.getSnapshot().waitingCalls;
      const panels = openPanels();
      // Once it is said it stays as long as the panel, also while the person does something else.
      setHeldUp((before) => (panels.length > 0 && (isAtRest || before) ? whyHeldUp(panels) : ''));
      if (!isAtRest || panels.length > 0) return;
      clearInterval(look);
      if (safeSetSessionStorage(LOADED_KEY, servedBuild)) void applyPwaUpdate();
    }, LOOK_EVERY_MS);
    return () => {
      clearInterval(look);
      setHeldUp('');
    };
  }, [updateAvailable, isConnected, servedBuild, store]);

  return (
    <>
      {heldUp && hiddenBuild !== servedBuild && (
        <div className="gv-toast info" role="status">
          <span>{heldUp}</span>
          <span className="gv-row">
            <button type="button" className="gv-btn" onClick={() => void applyPwaUpdate()}>Load Now</button>
            <button type="button" className="gv-icon-btn" aria-label="Hide" title="Hide. The new version goes on waiting." onClick={() => setHiddenBuild(servedBuild)}>
              <X size={13} />
            </button>
          </span>
        </div>
      )}
      {(typed.length > 0 || again.length > 0) && (
        <div className="gv-toast gv-phone-answer" role="status">
          {typed.length > 0 && <span>Typed before the new version was loaded, and not on the screen now:</span>}
          {typed.map((one, i) => <RecoveredText key={i} {...one} />)}
          {again.length > 0 && <span>The new version was loaded. To be entered again: {again.join(', ')}</span>}
          <button type="button" className="gv-btn" onClick={dismissNotBack}>Done</button>
        </div>
      )}
    </>
  );
}
