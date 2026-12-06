/**
 * useUrlState, React hook that reads/writes AppUrlState via the URL.
 *
 * Subscribes to `popstate` so browser back/forward triggers re-renders.
 * Setters call pushState (navigateTo) by default; pass `replace: true`
 * to use replaceState instead.
 *
 * Contract:
 *   useUrlState() => current state + setters
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createChatSelectionTracker, type ChatSelectionTracker } from '../lib/chat-selection';
import {
  type AppUrlState,
  type ViewId,
  decodeUrlState,
  encodeUrlState,
  isLegacyView,
  pushState,
  replaceState,
} from '../lib/router';

export interface UrlStateSetters {
  /** Navigate to a different view, preserving session/filters. A new view starts on its default tab. */
  setView: (view: ViewId, options?: { replace?: boolean; tab?: string }) => void;
  /** Switch the current destination's tab ('' for its default). Replaces the history entry by default. */
  setTab: (tab: string, options?: { replace?: boolean }) => void;
  /** Update the active session id. */
  setSession: (session: string, options?: { replace?: boolean }) => void;
  /** Merge filter key/value pairs into current filters. Pass undefined value to remove a key. */
  setFilters: (
    updates: Record<string, string | undefined>,
    options?: { replace?: boolean },
  ) => void;
  /** Replace the entire filters object. */
  resetFilters: (filters: Record<string, string>, options?: { replace?: boolean }) => void;
  /** Set multiple fields at once. */
  setUrlState: (partial: Partial<AppUrlState>, options?: { replace?: boolean }) => void;
}

export interface UseUrlStateReturn extends AppUrlState, UrlStateSetters {
  readonly chatSelection: ChatSelectionTracker;
}

/**
 * Pure initializer: decode the current URL into initial state.
 * Side effects (URL normalization) are handled separately in a mount effect.
 */
function initializeUrl(): AppUrlState {
  return decodeUrlState();
}

export function useUrlState(): UseUrlStateReturn {
  const [urlState, setLocalState] = useState<AppUrlState>(initializeUrl);
  const [chatSelection] = useState(() => createChatSelectionTracker(urlState.view, urlState.session));
  // Setters build the next state from this ref, not from the render's closure: two
  // setters called in one event handler (before React re-renders) each start from
  // the other's result instead of from the same stale base.
  const latest = useRef(urlState);
  useLayoutEffect(() => { latest.current = urlState; }, [urlState]);

  // Normalize the URL on first mount: if no `view` param, silently replace
  // so a bare `/` becomes `/?view=chat` without adding a history entry.
  // Runs in an effect (not in the lazy initializer) to avoid render-phase
  // side effects that double-fire under StrictMode.
  // Reuse the already-decoded `urlState` (from the lazy initializer) rather
  // than calling decodeUrlState() again, avoids a redundant decode and an
  // unconditional extra render when the URL is already normalized.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    // An old link (?view=admin, providers, principals, or one of the data views
    // that became Work, Library and Personal): rewrite it in place to its new
    // home. The fragment is kept: a pairing hand-off (#pair=…), a push
    // notification's approval action or fleet focus may ride the same link.
    if (isLegacyView(window.location.search)) {
      const url = `${window.location.pathname}?${encodeUrlState(urlState)}${window.location.hash}`;
      window.history.replaceState(urlState, '', url);
      return;
    }
    if (!params.has('view')) {
      const url = `${window.location.pathname}?${encodeUrlState(urlState)}${window.location.hash}`;
      window.history.replaceState(urlState, '', url);
      // Only sync local state if it would actually change (it won't here since
      // urlState was decoded from the same URL, but guard for clarity).
      setLocalState((prev) => (prev === urlState ? prev : urlState));
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Subscribe to popstate (back/forward navigation)
  useEffect(() => {
    function handlePopState(): void {
      const nextState = decodeUrlState();
      chatSelection.update(nextState.view, nextState.session);
      latest.current = nextState;
      setLocalState(nextState);
    }
    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, [chatSelection]);

  const setView = useCallback((view: ViewId, options?: { replace?: boolean; tab?: string }): void => {
    // Compute next state from the latest committed value (`latest`, advanced by each
    // setter at once so two setters in one handler compose), NOT inside the
    // setLocalState updater. This ensures the history side-effect fires exactly
    // once per call even under React StrictMode, which double-invokes updaters.
    // A tab belongs to its destination: moving to another view drops it.
    const tab = options?.tab ?? (view === latest.current.view ? latest.current.tab : undefined);
    const { tab: _previousTab, ...rest } = latest.current;
    const nextState: AppUrlState = tab ? { ...rest, view, tab } : { ...rest, view };
    if (options?.replace) {
      replaceState(nextState);
    } else {
      pushState(nextState);
    }
    chatSelection.update(nextState.view, nextState.session);
    latest.current = nextState;
    setLocalState(nextState);
  }, [chatSelection]);

  const setTab = useCallback((tab: string, options?: { replace?: boolean }): void => {
    const { tab: _previousTab, ...rest } = latest.current;
    const nextState: AppUrlState = tab ? { ...rest, tab } : rest;
    if (options?.replace === false) {
      pushState(nextState);
    } else {
      replaceState(nextState);
    }
    chatSelection.update(nextState.view, nextState.session);
    latest.current = nextState;
    setLocalState(nextState);
  }, [chatSelection]);

  const setSession = useCallback((session: string, options?: { replace?: boolean }): void => {
    const nextState: AppUrlState = { ...latest.current, session };
    if (options?.replace) {
      replaceState(nextState);
    } else {
      pushState(nextState);
    }
    chatSelection.update(nextState.view, nextState.session, true);
    latest.current = nextState;
    setLocalState(nextState);
  }, [chatSelection]);

  const setFilters = useCallback(
    (updates: Record<string, string | undefined>, options?: { replace?: boolean }): void => {
      const next: Record<string, string> = Object.assign(Object.create(null), latest.current.filters);
      for (const [key, value] of Object.entries(updates)) {
        if (value === undefined) {
          delete next[key];
        } else {
          next[key] = value;
        }
      }
      const nextState: AppUrlState = { ...latest.current, filters: next };
      if (options?.replace) {
        replaceState(nextState);
      } else {
        pushState(nextState);
      }
      chatSelection.update(nextState.view, nextState.session);
      latest.current = nextState;
    setLocalState(nextState);
    },
    [chatSelection],
  );

  const resetFilters = useCallback(
    (filters: Record<string, string>, options?: { replace?: boolean }): void => {
      const nextFilters: Record<string, string> = Object.assign(Object.create(null), filters);
      const nextState: AppUrlState = { ...latest.current, filters: nextFilters };
      if (options?.replace) {
        replaceState(nextState);
      } else {
        pushState(nextState);
      }
      chatSelection.update(nextState.view, nextState.session);
      latest.current = nextState;
    setLocalState(nextState);
    },
    [chatSelection],
  );

  const setUrlState = useCallback(
    (partial: Partial<AppUrlState>, options?: { replace?: boolean }): void => {
      const nextState: AppUrlState = {
        ...latest.current,
        ...partial,
        ...(partial.filters
          ? { filters: Object.assign(Object.create(null), partial.filters) as Record<string, string> }
          : {}),
      };
      if (options?.replace) {
        replaceState(nextState);
      } else {
        pushState(nextState);
      }
      chatSelection.update(nextState.view, nextState.session, Object.hasOwn(partial, 'session'));
      latest.current = nextState;
    setLocalState(nextState);
    },
    [chatSelection],
  );

  return {
    ...urlState,
    chatSelection,
    setView,
    setTab,
    setSession,
    setFilters,
    resetFilters,
    setUrlState,
  };
}
