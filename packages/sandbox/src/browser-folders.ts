/*
 * Where browsers keep what they know: cookies, and with them every sign-in of the user, passwords, history and pages. The
 * sandbox closes these folders to commands, and the policy asks before something is read from them.
 */
import { lstatSync } from 'node:fs';
import { join } from 'node:path';

/** Browsers by the name of their folder, the same one in `~/.config` and in `~/.cache`. */
const IN_CONFIG = [
  // Firefox since version 147, and browsers made from it.
  'mozilla', 'librewolf', 'zen',
  'google-chrome', 'google-chrome-beta', 'google-chrome-unstable', 'google-chrome-canary',
  'chromium', 'ungoogled-chromium', 'net.imput.helium', 'thorium',
  'BraveSoftware',
  'microsoft-edge', 'microsoft-edge-beta', 'microsoft-edge-dev', 'microsoft-edge-canary',
  'vivaldi', 'vivaldi-snapshot',
  'opera', 'opera-beta', 'opera-developer', 'opera-gx',
  'yandex-browser', 'yandex-browser-beta',
  'torbrowser', 'epiphany', 'falkon',
];

/** The same for `~/.local/share` and `~/.cache`. The last is the window of GoodVibes' own desktop app. */
const IN_DATA = ['torbrowser', 'mullvad-browser', 'epiphany', 'falkon', 'qutebrowser', 'konqueror', 'kcookiejar', 'dev.goodvibes.desktop'];

/** The same for `~/Library/Application Support` and `~/Library/Caches`. */
const ON_MACOS = [
  'Firefox', 'LibreWolf', 'Zen', 'zen', 'Waterfox', 'Floorp', 'Pale Moon', 'MullvadBrowser', 'TorBrowser-Data',
  'Google/Chrome', 'Google/Chrome Beta', 'Google/Chrome Dev', 'Google/Chrome Canary',
  'Chromium', 'net.imput.helium', 'Thorium',
  'BraveSoftware',
  'Microsoft Edge', 'Microsoft Edge Beta', 'Microsoft Edge Dev', 'Microsoft Edge Canary',
  'Vivaldi', 'Vivaldi Snapshot',
  'com.operasoftware.Opera', 'com.operasoftware.OperaNext', 'com.operasoftware.OperaDeveloper', 'com.operasoftware.OperaGX', 'com.operasoftware.OperaAir',
  'Arc', 'Dia', 'Comet', 'com.openai.atlas', 'Yandex',
  'Orion', 'DuckDuckGo', 'qutebrowser',
  'dev.goodvibes.desktop',
];

/** What uses the web view of macOS, which keeps its data in `~/Library/WebKit` and `~/Library/HTTPStorages`. */
const WITH_WEB_VIEW = ['com.kagi.kagimacOS', 'com.duckduckgo.macos.browser', 'com.apple.SafariTechnologyPreview', 'dev.goodvibes.desktop'];

/** By the folder that they lie in. '' is the home folder itself. */
const PLACES: Readonly<Record<string, readonly string[]>> = {
  '': ['.mozilla', '.librewolf', '.zen', '.waterfox', '.floorp', '.firedragon', '.moonchild productions', '.mullvad/mullvadbrowser', '.local/opt/tor-browser'],
  '.config': IN_CONFIG,
  '.local/share': IN_DATA,
  '.cache': [...new Set([...IN_CONFIG, ...IN_DATA, 'waterfox', 'floorp', 'firedragon', 'moonchild productions', 'mullvad/mullvadbrowser'])],
  // The web browsers on Flathub.
  '.var/app': [
    'org.mozilla.firefox', 'io.gitlab.librewolf-community', 'app.zen_browser.zen', 'net.waterfox.waterfox', 'one.ablaze.floorp',
    'org.garudalinux.firedragon', 'net.mullvad.MullvadBrowser', 'org.torproject.torbrowser-launcher',
    'com.google.Chrome', 'com.google.ChromeDev', 'org.chromium.Chromium', 'io.github.ungoogled_software.ungoogled_chromium',
    'com.brave.Browser', 'com.microsoft.Edge', 'com.microsoft.EdgeDev', 'com.vivaldi.Vivaldi', 'com.opera.Opera', 'com.opera.opera-gx',
    'ru.yandex.Browser', 'com.flow_browser.flow', 'com.jiosphere.JioSphere', 'com.ulaa.Ulaa', 'io.wavebox.Wavebox',
    'org.gnome.Epiphany', 'org.kde.falkon', 'org.kde.angelfish', 'org.qutebrowser.qutebrowser', 'dev.vieb.Vieb', 're.sonny.Tangram',
    'io.github.alamahant.Jasmine', 'io.github.OkuBrowser.oku', 'io.github.zaedus.spider',
  ],
  // The web browsers in the Snap store.
  snap: [
    'firefox', 'floorp', 'chromium', 'thorium', 'brave', 'vivaldi', 'opera', 'opera-developer', 'opera-gx', 'yandex-browser', 'ecosia',
    'epiphany', 'falkon', 'konqueror', 'angelfish', 'midori',
  ],
  Library: ['Safari', 'SafariTechnologyPreview'],
  'Library/Application Support': ON_MACOS,
  'Library/Caches': [...ON_MACOS, 'com.apple.Safari', 'com.apple.SafariTechnologyPreview'],
  'Library/Containers': ['com.apple.Safari', 'com.apple.SafariTechnologyPreview', 'com.duckduckgo.macos.browser'],
  'Library/WebKit': WITH_WEB_VIEW,
  'Library/HTTPStorages': WITH_WEB_VIEW.flatMap((id) => [id, `${id}.binarycookies`]),
};

const within = (folder: string, name: string): string => (folder === '' ? name : `${folder}/${name}`);

/** Every folder of a browser, each with its path in the home folder. */
export const BROWSER_FOLDERS: readonly string[] = Object.entries(PLACES).flatMap(([folder, names]) => names.map((name) => within(folder, name)));

/**
 * With Landlock and on macOS these are closed to commands also when they aren't there: what a command puts in one of them
 * would be used by a browser that is installed later. The others are closed once they are there, and so are all of them
 * with Bubblewrap. Every command pays with time for what is always closed.
 */
export const COMMON_BROWSER_FOLDERS: readonly string[] = [
  '.mozilla', '.cache/mozilla', '.config/mozilla',
  '.config/google-chrome', '.config/chromium', '.config/BraveSoftware', '.config/microsoft-edge',
  '.cache/google-chrome', '.cache/chromium', '.cache/BraveSoftware', '.cache/microsoft-edge',
  'Library/Safari',
  'Library/Application Support/Firefox', 'Library/Application Support/Google/Chrome',
  'Library/Application Support/Chromium', 'Library/Application Support/BraveSoftware',
];

const isThere = (path: string): boolean => {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    // Something on the way to it is no folder, or closed.
    return false;
  }
};

/**
 * What to close to commands, given by paths that begin with `from`, such as `.config`. `real` is where that folder lies on
 * this computer. What comes back are paths in it.
 */
export function browserFoldersIn(real: string, from = ''): string[] {
  const prefix = from === '' ? '' : `${from}/`;
  const common = COMMON_BROWSER_FOLDERS.filter((folder) => folder.startsWith(prefix)).map((folder) => folder.slice(prefix.length));
  const others = Object.entries(PLACES).flatMap(([folder, names]) => {
    if (from !== '' && folder !== from) return [];
    const inside = folder.slice(from.length);
    if (inside !== '' && !isThere(join(real, inside))) return [];
    return names.map((name) => within(inside, name)).filter((path) => !common.includes(path) && isThere(join(real, path)));
  });
  return [...common, ...others];
}
