/** Saving a file from a page. */
import { saveWithDesktopApp } from './desktop-actions.ts';
import { isDesktopShell } from './desktop-bridge.ts';
import type { Notify } from './use-client-calls.ts';

/** The address of the file that was saved last. An iPhone fetches it only once its question about the download is answered. */
let lastAddress = '';

/** Saves a file on this device and gives the sentence that says where it is. A browser saves it in its own way and shows that itself. */
export async function savedAs(name: string, content: Blob): Promise<string | undefined> {
  if (isDesktopShell()) return `Saved as ${await saveWithDesktopApp(name, content)}`;
  // Two files can be saved at the same moment, and a browser may still be about to fetch the first.
  setTimeout(URL.revokeObjectURL, 1000, lastAddress);
  lastAddress = URL.createObjectURL(content);
  const a = document.createElement('a');
  a.href = lastAddress;
  a.download = name;
  a.click();
  return undefined;
}

/**
 * Saves a file on this device. A browser does it in its own way and shows it, with `notice` beside it. The desktop app
 * puts the file into the Downloads folder, and `onNotify` says where it is or why it isn't there.
 */
export async function saveFile(name: string, content: Blob, onNotify: Notify, notice?: string): Promise<void> {
  await savedAs(name, content).then(
    (said = notice) => { if (said) onNotify(said, 'success'); },
    (err: unknown) => onNotify(err instanceof Error ? err.message : String(err), 'error'),
  );
}
