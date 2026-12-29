/** Saving a file from a page. */
import { saveWithDesktopApp } from './desktop-actions.ts';
import { isDesktopShell } from './desktop-bridge.ts';
import type { Notify } from './use-client-calls.ts';

/**
 * Puts a file onto this device. The desktop app puts it into the Downloads folder, and its path comes back. A browser does it
 * in its own way and shows it itself.
 */
export async function putFile(name: string, content: Blob): Promise<string | undefined> {
  if (isDesktopShell()) return saveWithDesktopApp(name, content);
  const url = URL.createObjectURL(content);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return undefined;
}

/** Saves a file on this device. `onNotify` says where it is or why it isn't there, and `notice` in a browser. */
export async function saveFile(name: string, content: Blob, onNotify: Notify, notice?: string): Promise<void> {
  try {
    const path = await putFile(name, content);
    const said = path === undefined ? notice : `Saved as ${path}`;
    if (said) onNotify(said, 'success');
  } catch (err) {
    onNotify(err instanceof Error ? err.message : String(err), 'error');
  }
}
