import { safeGetLocalStorage, safeSetLocalStorage } from '../safe-browser.ts';

export type WakeRuntimeState =
  | 'off'
  | 'unsupported'
  | 'blocked-other-tab'
  | 'armed'
  | 'capturing'
  | 'transcribing'
  /** Something is in the way that may pass. It goes on trying. */
  | 'waiting'
  | 'error';

export const WAKE_STORAGE_KEY = 'gv_wake_word_enabled';
export const WAKE_PHRASE_STORAGE_KEY = 'gv_wake_word_phrase';
export const DEFAULT_WAKE_PHRASES: readonly string[] = ['hey goodvibes', 'okay goodvibes', 'ok goodvibes'];

export function isWakeEnabledInStorage(): boolean {
  return safeGetLocalStorage(WAKE_STORAGE_KEY) === '1';
}

export function getStoredWakePhrase(): string {
  return safeGetLocalStorage(WAKE_PHRASE_STORAGE_KEY)?.trim() || 'hey goodvibes';
}

export function setWakeSettingsInStorage(enabled: boolean, phrase?: string): void {
  safeSetLocalStorage(WAKE_STORAGE_KEY, enabled ? '1' : '0');
  if (phrase !== undefined) {
    safeSetLocalStorage(WAKE_PHRASE_STORAGE_KEY, phrase.trim() || 'hey goodvibes');
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent('gv-wake-settings-changed', { detail: { enabled, phrase } }));
    } catch {
      // ignore event dispatch errors in restricted environments
    }
  }
}

/** What the recorder of this browser makes that every speech service reads, or GoodVibes can turn into that. MP4 is not among it. */
export function selectSupportedAudioMimeType(
  isSupported: (mime: string) => boolean = (m) =>
    typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(m),
): string | undefined {
  return ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/ogg'].find((mime) => isSupported(mime));
}
