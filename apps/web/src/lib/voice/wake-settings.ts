import { safeGetLocalStorage, safeSetLocalStorage } from '../safe-browser.ts';

export type WakeRuntimeState =
  | 'off'
  | 'unsupported'
  | 'blocked-other-tab'
  | 'armed'
  | 'capturing'
  | 'transcribing'
  | 'error';

export type WakeBackendKind = 'local-wasm' | 'speech-recognition' | 'none';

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

/**
 * Picks the best supported MediaRecorder MIME type across Chromium, Firefox, and Safari/iOS.
 */
export function selectSupportedAudioMimeType(
  isSupported: (mime: string) => boolean = (m) =>
    typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(m),
): string | undefined {
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
    'audio/ogg',
  ];
  for (const c of candidates) {
    if (isSupported(c)) return c;
  }
  return undefined;
}
