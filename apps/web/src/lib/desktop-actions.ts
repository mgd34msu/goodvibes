/** What the screens do through the desktop app. It comes with them, not with the start of the web app. */
import type { KeptRecording } from '@goodvibes/contracts/recordings';
import {
  invokeTauri,
  isLoopbackHostName,
  isTauriDesktop,
  parseSafeDaemonUrl,
  tellDesktopProblem,
} from './desktop-bridge.ts';
import { blobAsBase64 } from './safe-browser.ts';

export interface DesktopInfo {
  readonly version: string;
  readonly platform: string;
  readonly stateDir: string;
  readonly isDesktop: boolean;
  /** What this computer is called in its network. */
  readonly computerName?: string | null | undefined;
}

export interface DesktopSpeechResult {
  readonly available: boolean;
  readonly text?: string | undefined;
  readonly backend: string;
  readonly reason?: string | undefined;
  /** Why it ended before anybody stopped it. */
  readonly endedBecause?: string | undefined;
  /** The desktop app keeps the recording under this name until `discardDesktopDictation`. */
  readonly kept?: string | undefined;
}

export interface DaemonBootDiagnostics {
  readonly logPath: string;
  readonly lastError: string | null;
  readonly tailLines: readonly string[];
  readonly daemonAlive: boolean;
  /** What is waited for while the service does not answer yet. */
  readonly waiting: string | null;
  /**
   * When that are the stored passwords and API keys, and it can also start without them: the folder in which it then
   * keeps the old ones.
   */
  readonly setAsideIn?: string | undefined;
}

export interface LocalDaemonResult extends DaemonBootDiagnostics {
  readonly ok: boolean;
  readonly message: string;
  readonly url: string | null;
  readonly wsUrl: string | null;
}

/** Opens a web address in the browser. The desktop app says so when nothing opened it. */
export async function openExternalUrl(url: string): Promise<boolean> {
  const parsed = parseSafeDaemonUrl(url);
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return false;
  const address = parsed.toString();
  if (isTauriDesktop()) {
    try {
      await invokeTauri<void>('open_external_url', { url: address });
      return true;
    } catch (err) {
      tellDesktopProblem(`${String(err)}. You can copy the address into your browser: ${address}`);
      return false;
    }
  }
  window.open(address, '_blank', 'noopener,noreferrer');
  return true;
}

function normalizeDaemonBootDiagnostics(raw: unknown): DaemonBootDiagnostics | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const lastErr = typeof obj['lastError'] === 'string' && obj['lastError'].trim() ? obj['lastError'] : null;
  return {
    logPath: typeof obj['logPath'] === 'string' ? obj['logPath'] : '',
    lastError: lastErr,
    tailLines: Array.isArray(obj['tailLines']) ? obj['tailLines'].filter((l): l is string => typeof l === 'string') : [],
    daemonAlive: obj['daemonAlive'] === true,
    waiting: typeof obj['waiting'] === 'string' ? obj['waiting'] : null,
    ...(typeof obj['setAsideIn'] === 'string' ? { setAsideIn: obj['setAsideIn'] } : {}),
  };
}

/** Has the service that waits for the key to the stored passwords and API keys start without them. The answer is what went wrong. */
export async function startWithoutSecrets(): Promise<string | undefined> {
  try {
    await invokeTauri<unknown>('start_without_secrets');
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export async function getDaemonBootDiagnostics(): Promise<DaemonBootDiagnostics | null> {
  if (!isTauriDesktop()) return null;
  try {
    return normalizeDaemonBootDiagnostics(await invokeTauri<unknown>('get_daemon_boot_diagnostics'));
  } catch {
    return null;
  }
}

/** Starts the service on this computer, or ends it first, and comes back when it answers or has ended without that. */
export async function runLocalDaemon(command: 'start_local_daemon' | 'restart_local_daemon'): Promise<LocalDaemonResult | null> {
  if (!isTauriDesktop()) return null;
  try {
    const raw = await invokeTauri<unknown>(command);
    const diag = normalizeDaemonBootDiagnostics(raw);
    if (!diag || !raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    return {
      ok: obj['ok'] === true,
      message: typeof obj['message'] === 'string' ? obj['message'] : '',
      url: typeof obj['url'] === 'string' && obj['url'].trim() ? obj['url'] : null,
      wsUrl: typeof obj['wsUrl'] === 'string' && obj['wsUrl'].trim() ? obj['wsUrl'] : null,
      ...diag,
    };
  } catch {
    return null;
  }
}

export async function getDesktopInfo(): Promise<DesktopInfo | null> {
  try {
    return await invokeTauri<DesktopInfo>('get_desktop_info');
  } catch {
    return null;
  }
}

export async function openDeepLink(url: string): Promise<string | null> {
  if (!isTauriDesktop()) {
    const clean = url.replace(/^goodvibes:\/\//i, '').replace(/^\/+/, '');
    if (clean) window.location.hash = `#/${clean}`;
    return window.location.hash;
  }
  try {
    return await invokeTauri<string>('open_deep_link', { url });
  } catch {
    return null;
  }
}

export async function openDesktopPreviewWindow(url: string, title?: string): Promise<boolean> {
  if (!isTauriDesktop()) return false;
  const parsed = parseSafeDaemonUrl(url);
  if (
    !parsed
    || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || !isLoopbackHostName(parsed.hostname)
    || !parsed.port
  ) {
    return false;
  }
  try {
    const label = await invokeTauri<string>('open_preview_window', {
      url: parsed.toString(),
      ...(title?.trim() ? { title: title.trim() } : {}),
    });
    return Boolean(label);
  } catch {
    return false;
  }
}

/** Tells whether the window with a preview is open, now and whenever that changes. */
export function followDesktopPreviewWindow(tell: (isOpen: boolean) => void): () => void {
  let isTold = false;
  const take = (event: Event): void => {
    isTold = true;
    tell((event as CustomEvent<unknown>).detail === true);
  };
  window.addEventListener('goodvibes:preview-window', take);
  void invokeTauri<boolean>('is_preview_window_open').then((isOpen) => { if (!isTold) tell(isOpen === true); }, () => {});
  return () => {
    isTold = true;
    window.removeEventListener('goodvibes:preview-window', take);
  };
}

export async function closeDesktopPreviewWindow(): Promise<boolean> {
  if (!isTauriDesktop()) return false;
  try {
    const closed = await invokeTauri<boolean>('close_preview_window');
    return closed === true;
  } catch {
    return false;
  }
}

/** A picture of the part of the screen that the person chooses, or nothing when they give it up. */
export async function captureDesktopScreenshot(): Promise<File | null> {
  // As plain numbers when WebKit takes no bytes from the app
  const bytes = await invokeTauri<ArrayBuffer | readonly number[]>('capture_desktop_screenshot', { mode: 'region' });
  const picture = new Uint8Array(bytes ?? []);
  return picture.length > 0 ? new File([picture], `screenshot-${Date.now()}.png`, { type: 'image/png' }) : null;
}

function speechResultOf(raw: unknown): DesktopSpeechResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const textOf = (key: string): string | undefined => (typeof obj[key] === 'string' && obj[key].trim() ? obj[key].trim() : undefined);
  const [text, reason, endedBecause, kept] = ['text', 'reason', 'endedBecause', 'kept'].map(textOf);
  return {
    available: obj['available'] === true,
    backend: typeof obj['backend'] === 'string' ? obj['backend'] : 'none',
    ...(text !== undefined ? { text } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(endedBecause !== undefined ? { endedBecause } : {}),
    ...(kept !== undefined ? { kept } : {}),
  };
}

/** Records until `endDesktopSpeech`, and writes down what was said. */
export async function transcribeDesktopSpeech(language?: string): Promise<DesktopSpeechResult | null> {
  if (!isTauriDesktop()) return null;
  try {
    return speechResultOf(await invokeTauri<unknown>('transcribe_desktop_speech', language !== undefined ? { language } : {}));
  } catch {
    return null;
  }
}

/** The dictations of the desktop app whose text nobody has taken yet. */
export async function keptDesktopDictations(): Promise<readonly KeptRecording[]> {
  if (!isTauriDesktop()) return [];
  try {
    return await invokeTauri<readonly KeptRecording[]>('kept_dictations') ?? [];
  } catch {
    return [];
  }
}

/** Writes a kept dictation down, once more or for the first time. */
export async function writeDownDesktopDictation(id: string, language: string): Promise<string> {
  const result = speechResultOf(await invokeTauri<unknown>('write_down_dictation', { id, language }));
  if (result?.reason !== undefined) throw new Error(result.reason);
  return result?.text ?? '';
}

/** Ends the writing down. The recording stays. */
export async function stopWritingDesktopDictation(id: string): Promise<void> {
  await invokeTauri<void>('stop_writing_dictation', { id });
}

export async function discardDesktopDictation(id: string): Promise<void> {
  await invokeTauri<void>('discard_dictation', { id });
}

/** Ends the recording. What was said is the result of the `transcribeDesktopSpeech` call that began it. */
export async function endDesktopSpeech(): Promise<void> {
  await invokeTauri<void>('end_desktop_speech');
}

/** So much of a file goes to the desktop app at once. */
const FILE_PIECE_BYTES = 1_500_000;

declare global {
  interface Window {
    /** How many files this page is saving with the desktop app, which doesn't start again meanwhile. */
    goodvibesSaves?: number;
  }
}

/** Puts a file into the Downloads folder and returns where it is. */
export async function saveWithDesktopApp(name: string, content: Blob): Promise<string> {
  window.goodvibesSaves = (window.goodvibesSaves ?? 0) + 1;
  try {
    return await sendInPieces(name, content);
  } finally {
    window.goodvibesSaves -= 1;
  }
}

async function sendInPieces(name: string, content: Blob): Promise<string> {
  let file: number | undefined;
  const send = (piece: string | null, isLast: boolean) =>
    invokeTauri<{ file: number; path: string | null }>('save_file_piece', { file, name, piece, isLast });
  for (let start = 0; ; start += FILE_PIECE_BYTES) {
    const isLast = start + FILE_PIECE_BYTES >= content.size;
    const piece = await blobAsBase64(content.slice(start, start + FILE_PIECE_BYTES), name).catch(async (err: unknown) => {
      // What the app has of it goes
      if (file !== undefined) await send(null, true).catch(() => {});
      throw err;
    });
    const saved = await send(piece, isLast);
    if (saved?.path) return saved.path;
    if (!saved || isLast) throw new Error(`"${name}" could not be saved`);
    file = saved.file;
  }
}

export async function revealInFileManager(path: string, workspaceRoot: string): Promise<boolean> {
  const cleanPath = path.trim();
  const cleanRoot = workspaceRoot.trim();
  if (!cleanPath || !cleanRoot || !isTauriDesktop()) return false;
  try {
    await invokeTauri<void>('reveal_in_file_manager', {
      path: cleanPath,
      workspaceRoot: cleanRoot,
    });
    return true;
  } catch {
    return false;
  }
}

export async function openWorkspaceFile(path: string, workspaceRoot: string): Promise<boolean> {
  const cleanPath = path.trim();
  const cleanRoot = workspaceRoot.trim();
  if (!cleanPath || !cleanRoot || !isTauriDesktop()) return false;
  try {
    await invokeTauri<void>('open_workspace_file', {
      path: cleanPath,
      workspaceRoot: cleanRoot,
    });
    return true;
  } catch {
    return false;
  }
}
