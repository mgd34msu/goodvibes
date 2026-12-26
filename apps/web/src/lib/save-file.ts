/** Saving a file from a page. */
import { saveWithDesktopApp } from './desktop-actions.ts';
import { isDesktopShell } from './desktop-bridge.ts';
import type { Notify } from './use-client-calls.ts';

/**
 * Saves a file on this device. A browser does it in its own way and shows it, with `notice` beside it. The desktop app
 * puts the file into the Downloads folder, and `onNotify` says where it is or why it isn't there.
 */
export async function saveFile(name: string, content: Blob, onNotify: Notify, notice?: string): Promise<void> {
  if (isDesktopShell()) {
    await saveWithDesktopApp(name, content).then(
      (path) => onNotify(`Saved as ${path}`, 'success'),
      (err: unknown) => onNotify(err instanceof Error ? err.message : String(err), 'error'),
    );
    return;
  }
  const url = URL.createObjectURL(content);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  if (notice) onNotify(notice, 'success');
}
