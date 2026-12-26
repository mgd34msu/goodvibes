/** A new version of GoodVibes: loads its page once that disturbs nothing, and shows what isn't back in its field afterwards. */
import { useEffect } from 'react';
import type { ClientStore } from '../lib/client-store.ts';
import { bringBack, dismissNotBack, isPageAtRest, useNotBack } from '../lib/page-keep.ts';
import { applyPwaUpdate, usePwaState } from '../lib/pwa.ts';
import { safeGetSessionStorage, safeSetSessionStorage } from '../lib/safe-browser.ts';
import { TypedText } from './TypedText.tsx';

const LOADED_KEY = 'gv_loaded_build';
const LOOK_EVERY_MS = 1_000;

export function NewVersion({ store, isConnected }: { readonly store: ClientStore; readonly isConnected: boolean }) {
  const { updateAvailable, servedBuild } = usePwaState();
  const { typed, again } = useNotBack();

  useEffect(() => {
    if (isConnected) bringBack();
  }, [isConnected]);

  useEffect(() => {
    // Once for each version. If the page is still the old one then, only a press loads it again. The desktop app has its page
    // in itself and starts again only when somebody wants that.
    if (!updateAvailable || !servedBuild || !isConnected || safeGetSessionStorage(LOADED_KEY) === servedBuild) return undefined;
    const look = setInterval(() => {
      if (!isPageAtRest() || store.getSnapshot().waitingCalls) return;
      clearInterval(look);
      if (safeSetSessionStorage(LOADED_KEY, servedBuild)) void applyPwaUpdate();
    }, LOOK_EVERY_MS);
    return () => clearInterval(look);
  }, [updateAvailable, isConnected, servedBuild, store]);

  if (typed.length === 0 && again.length === 0) return null;
  return (
    <div className="gv-toast gv-phone-answer" role="status">
      {typed.length > 0 && <span>Typed before the new version was loaded, and not on the screen now:</span>}
      {typed.map((one, i) => <TypedText key={i} {...one} />)}
      {again.length > 0 && <span>The new version was loaded. To be entered again: {again.join(', ')}</span>}
      <button type="button" className="gv-btn" onClick={dismissNotBack}>Done</button>
    </div>
  );
}
