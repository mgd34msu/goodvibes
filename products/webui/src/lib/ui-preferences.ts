import { useEffect, useState } from 'react';
import { accountKey, accountStorage } from './account-storage';
import { subscribeActiveRoute } from './active-route';
import { subscribeClientLifetime } from './client-lifetime';

/** Kept for the person signed in (account-storage.ts): another person's choices and consents are never read. */
export const WEBUI_PREFERENCES_KEY = 'goodvibes.webui.preferences' as const;
export const WEBUI_PREFERENCES_EVENT = 'goodvibes:webui-preferences';

// Another person signed in (or nobody is), or the active route switched: their own preferences, read and applied again.
if (typeof window !== 'undefined') {
  const refresh = (): void => {
    unpersisted = null;
    window.dispatchEvent(new CustomEvent(WEBUI_PREFERENCES_EVENT, { detail: readWebUiPreferences() }));
  };
  subscribeClientLifetime(refresh);
  subscribeActiveRoute(refresh);
}

export interface WebUiPreferences {
  codeBlockLineNumbers: boolean;
  /**
   * Memory provenance chip (owner-ruled, default OFF): when true, a chat turn
   * that used memories shows a small chip with drill-in listing the injection
   * records (MemoryProvenanceChip.tsx, memory-provenance.ts). Off by default,
   * nothing renders until the owner opts in.
   */
  memoryProvenanceChipEnabled: boolean;
  /** Code blocks wrap long lines instead of scrolling sideways (the toggle on every code block), once chosen. */
  codeBlockWrap: boolean;
  /**
   * The person used the wrap toggle. Until then a code block wraps on a screen
   * narrower than 640 px and scrolls on a wider one (codeBlockWrapFor); a stored
   * `codeBlockWrap` written before this flag existed was never a choice, so it is
   * read as not chosen.
   */
  codeBlockWrapChosen: boolean;
  /**
   * Hold still in this browser: menus, panels and toasts appear without moving,
   * the "Thinking…" line does not shimmer, nothing scrolls smoothly. Once chosen
   * here, this value overrides the operating system's `prefers-reduced-motion`.
   */
  reduceMotion: boolean;
  /**
   * The person explicitly toggled Reduce motion in Settings > General. Until
   * then, the WebUI follows the operating system's `prefers-reduced-motion`
   * media query (reduceMotionFor).
   */
  reduceMotionChosen: boolean;
  /** Setup checklist steps the person chose "Skip for now" on, in this browser (SetupChecklist). */
  setupSkipped: readonly string[];
  /**
   * The person agreed to dictate with this browser's own speech service (which sends the
   * audio to the browser's maker) while the daemon has no speech-to-text provider: the mic
   * then dictates with one tap. Shown and turned off in Settings, Voice.
   */
  browserDictation: boolean;
}

export const DEFAULT_WEBUI_PREFERENCES: WebUiPreferences = {
  codeBlockLineNumbers: false,
  memoryProvenanceChipEnabled: false,
  codeBlockWrap: false,
  codeBlockWrapChosen: false,
  reduceMotion: false,
  reduceMotionChosen: false,
  setupSkipped: [],
  browserDictation: false,
};

/** System reduced-motion media query followed until the user explicitly chooses in Settings. */
export const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

/** True when the browser/OS currently requests reduced motion. */
export function systemPrefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia(REDUCED_MOTION_QUERY).matches;
}

/** Whether motion is reduced: the person's explicit choice once made, else the OS preference. */
export function reduceMotionFor(
  preferences: Pick<WebUiPreferences, 'reduceMotion' | 'reduceMotionChosen'>,
  systemReduced: boolean,
): boolean {
  return preferences.reduceMotionChosen ? preferences.reduceMotion : systemReduced;
}

/** Explicit toggle in Settings > General: records the choice so the OS preference no longer decides. */
export function chooseReduceMotion(reduce: boolean): WebUiPreferences {
  writeWebUiPreference('reduceMotionChosen', true);
  return writeWebUiPreference('reduceMotion', reduce);
}

/** Whether motion is reduced right now: explicit browser choice if set, else OS `prefers-reduced-motion`. */
export function motionReduced(): boolean {
  return reduceMotionFor(readWebUiPreferences(), systemPrefersReducedMotion());
}

/**
 * Keep the effective reduced-motion state on the page root (`data-motion="reduce"`),
 * the single hook the stylesheets read: set at boot, and updated whenever the
 * preference changes in this tab, another tab, or the OS accessibility setting.
 */
export function applyMotionPreference(): void {
  if (typeof document === 'undefined') return;
  const apply = () => {
    const root = document.documentElement;
    if (motionReduced()) root.dataset.motion = 'reduce';
    else delete root.dataset.motion;
  };
  apply();
  window.addEventListener('storage', apply);
  window.addEventListener(WEBUI_PREFERENCES_EVENT, apply);
  if (typeof window.matchMedia === 'function') {
    const media = window.matchMedia(REDUCED_MOTION_QUERY);
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', apply);
    }
  }
}

/** Below this width an unchosen code block wraps (a phone held upright). */
export const CODE_WRAP_QUERY = '(max-width: 639px)';

/** Whether code blocks wrap: the person's choice once made, else by the screen's width. */
export function codeBlockWrapFor(preferences: Pick<WebUiPreferences, 'codeBlockWrap' | 'codeBlockWrapChosen'>, narrow: boolean): boolean {
  return preferences.codeBlockWrapChosen ? preferences.codeBlockWrap : narrow;
}

/** The wrap toggle: records the choice so the width no longer decides. */
export function chooseCodeBlockWrap(wrap: boolean): WebUiPreferences {
  writeWebUiPreference('codeBlockWrapChosen', true);
  return writeWebUiPreference('codeBlockWrap', wrap);
}

type PreferenceKey = keyof WebUiPreferences;

/** The last value storage refused to keep; readers prefer it so the change event does not revert it. */
let unpersisted: WebUiPreferences | null = null;

export function readWebUiPreferences(): WebUiPreferences {
  if (unpersisted !== null) return unpersisted;
  const storage = accountStorage();
  if (!storage) return DEFAULT_WEBUI_PREFERENCES;
  try {
    const stored = storage.getItem(accountKey(WEBUI_PREFERENCES_KEY));
    if (!stored) return DEFAULT_WEBUI_PREFERENCES;
    const parsed = JSON.parse(stored) as Partial<WebUiPreferences>;
    return {
      ...DEFAULT_WEBUI_PREFERENCES,
      ...parsed,
      codeBlockLineNumbers: Boolean(parsed.codeBlockLineNumbers),
      memoryProvenanceChipEnabled: Boolean(parsed.memoryProvenanceChipEnabled),
      codeBlockWrap: Boolean(parsed.codeBlockWrap),
      codeBlockWrapChosen: parsed.codeBlockWrapChosen === true,
      reduceMotion: parsed.reduceMotion === true,
      // Existing profiles that previously enabled Reduce motion explicitly keep that choice.
      reduceMotionChosen: parsed.reduceMotionChosen === true || parsed.reduceMotion === true,
      browserDictation: parsed.browserDictation === true,
      setupSkipped: Array.isArray(parsed.setupSkipped) ? parsed.setupSkipped.filter((id): id is string => typeof id === 'string') : [],
    };
  } catch {
    return DEFAULT_WEBUI_PREFERENCES;
  }
}

export function writeWebUiPreference<Key extends PreferenceKey>(key: Key, value: WebUiPreferences[Key]): WebUiPreferences {
  const next = { ...readWebUiPreferences(), [key]: value };
  if (typeof window !== 'undefined') {
    const storage = accountStorage();
    if (storage) {
      try {
        storage.setItem(accountKey(WEBUI_PREFERENCES_KEY), JSON.stringify(next));
        unpersisted = null;
      } catch {
        // The preference still applies for this session, it just is not remembered.
        unpersisted = next;
      }
    } else {
      unpersisted = next;
    }
    window.dispatchEvent(new CustomEvent(WEBUI_PREFERENCES_EVENT, { detail: next }));
  }
  return next;
}

export function useWebUiPreferences() {
  const [preferences, setPreferences] = useState<WebUiPreferences>(() => readWebUiPreferences());

  useEffect(() => {
    function refresh() {
      setPreferences(readWebUiPreferences());
    }

    window.addEventListener('storage', refresh);
    window.addEventListener(WEBUI_PREFERENCES_EVENT, refresh);
    return () => {
      window.removeEventListener('storage', refresh);
      window.removeEventListener(WEBUI_PREFERENCES_EVENT, refresh);
    };
  }, []);

  return [preferences, writeWebUiPreference] as const;
}
