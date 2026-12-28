/** The profiles of the browsers on this computer that have a history or bookmarks. */
import { lstatSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type BrowserFamily = 'chromium' | 'firefox' | 'safari';

export interface BrowserProfile {
  readonly id: string;
  readonly browser: string;
  readonly family: BrowserFamily;
  readonly profile: string;
  readonly historyDbPath?: string | undefined;
  readonly bookmarksPath?: string | undefined;
}

/** The folders with the profiles of a browser, from the home folder. */
type Browser = readonly [name: string, family: 'chromium' | 'firefox', folders: readonly string[]];

const ON_LINUX: readonly Browser[] = [
  ['Chrome', 'chromium', ['.config/google-chrome', '.var/app/com.google.Chrome/config/google-chrome']],
  ['Chromium', 'chromium', ['.config/chromium', 'snap/chromium/common/chromium', '.var/app/org.chromium.Chromium/config/chromium']],
  ['Brave', 'chromium', ['.config/BraveSoftware/Brave-Browser', '.var/app/com.brave.Browser/config/BraveSoftware/Brave-Browser']],
  ['Edge', 'chromium', ['.config/microsoft-edge', '.var/app/com.microsoft.Edge/config/microsoft-edge']],
  ['Vivaldi', 'chromium', ['.config/vivaldi', '.var/app/com.vivaldi.Vivaldi/config/vivaldi']],
  ['Firefox', 'firefox', ['.mozilla/firefox', '.config/mozilla/firefox', 'snap/firefox/common/.mozilla/firefox', '.var/app/org.mozilla.firefox/.mozilla/firefox', '.var/app/org.mozilla.firefox/config/mozilla/firefox']],
  ['Zen', 'firefox', ['.zen', '.config/zen', '.var/app/app.zen_browser.zen/.zen']],
  ['LibreWolf', 'firefox', ['.librewolf', '.config/librewolf/librewolf', '.var/app/io.gitlab.librewolf-community/.librewolf']],
];

const IN_APPLICATION_SUPPORT: readonly Browser[] = [
  ['Chrome', 'chromium', ['Google/Chrome']],
  ['Chromium', 'chromium', ['Chromium']],
  ['Brave', 'chromium', ['BraveSoftware/Brave-Browser']],
  ['Edge', 'chromium', ['Microsoft Edge']],
  ['Arc', 'chromium', ['Arc/User Data']],
  ['Vivaldi', 'chromium', ['Vivaldi']],
  ['Firefox', 'firefox', ['Firefox/Profiles']],
  ['Zen', 'firefox', ['zen/Profiles']],
];

/** Also when it can't be read, as Safari's without a permission of macOS: the one who asks for it hears that then. */
function isThere(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOTDIR';
  }
}

function namesIn(folder: string): readonly string[] {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}

const isChromiumProfile = (name: string): boolean => name === 'Default' || name.startsWith('Profile ');

export function findBrowserProfiles(homeDir = homedir(), platform: NodeJS.Platform = process.platform): BrowserProfile[] {
  const found: BrowserProfile[] = [];
  const add = (browser: string, family: BrowserFamily, profile: string, history: string, bookmarks?: string): void => {
    const paths = {
      ...(isThere(history) ? { historyDbPath: history } : {}),
      ...(bookmarks !== undefined && isThere(bookmarks) ? { bookmarksPath: bookmarks } : {}),
    };
    if (Object.keys(paths).length === 0) return;
    const id = `${browser.toLowerCase()}:${profile}`;
    // A browser can have profiles of the same name in two places, for example when it was installed in two ways.
    const same = found.filter((other) => other.id === id || other.id.startsWith(`${id} (`)).length;
    found.push({ id: same === 0 ? id : `${id} (${same + 1})`, browser, family, profile, ...paths });
  };
  const inAppSupport = join(homeDir, 'Library', 'Application Support');
  const [base, browsers] = platform === 'darwin' ? [inAppSupport, IN_APPLICATION_SUPPORT] : [homeDir, platform === 'linux' ? ON_LINUX : []];
  for (const [browser, family, folders] of browsers) {
    for (const folder of folders) {
      const root = join(base, folder);
      for (const name of namesIn(root)) {
        if (family === 'firefox') add(browser, family, name, join(root, name, 'places.sqlite'));
        else if (isChromiumProfile(name)) add(browser, family, name, join(root, name, 'History'), join(root, name, 'Bookmarks'));
      }
    }
  }
  if (platform === 'darwin') {
    const safari = join(homeDir, 'Library', 'Safari');
    add('Safari', 'safari', 'default', join(safari, 'History.db'), join(safari, 'Bookmarks.plist'));
  }
  return found;
}
