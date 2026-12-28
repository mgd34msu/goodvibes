import { join } from 'node:path';
import { listOwnProfiles } from './mozilla-profiles.ts';

const FIREFOX = ['.config', 'mozilla', 'firefox'];

/**
 * Where a browser keeps its data when a command starts it: with the command's temporary files. The folder of the person is closed,
 * or their own browser is using it. Without a folder, Firefox and what is made from it doesn't start at all, and one made from
 * Chromium doesn't when it can't write reports about crashes there, not even with a profile of its own. A profile that is named
 * on the command line comes before these. What is made from Firefox and isn't closed, such as Thunderbird, is led to its own
 * profiles in `ofPerson`, the home folder. `at` is `tmp` as GoodVibes sees it, when it can write there.
 */
export function browserHome(tmp: string, ofPerson: string, at: string | undefined): Readonly<Record<string, string>> {
  if (at !== undefined) listOwnProfiles(ofPerson, at, FIREFOX);
  const home = join(tmp, '.config');
  return {
    MOZ_APP_DATA: join(tmp, ...FIREFOX),
    MOZ_LOCAL_APP_DATA: join(tmp, '.cache/mozilla/firefox'),
    ...(process.platform === 'darwin'
      // Those made from Chromium know nothing there but this, for the reports (see `HEADLESS_PROFILES` for the rest).
      ? { BREAKPAD_DUMP_LOCATION: join(home, 'crash-reports') }
      : { CHROME_CONFIG_HOME: home, ...(process.env['CHROME_USER_DATA_DIR'] ? { CHROME_USER_DATA_DIR: join(home, 'chromium') } : {}) }),
  };
}

/**
 * For Firefox where a command can make a user namespace but not write down who it is in there. It would wait forever for the processes
 * that show the pages. Told that there are no such namespaces, it leaves out that part of its own sandbox, as on other computers without.
 */
export const WITHOUT_NAMESPACES: Readonly<Record<string, string>> = { MOZ_ASSUME_USER_NS: '0' };

/**
 * Where browsers made from Chromium make themselves a new profile on macOS each time they start without a window and without one that
 * is named, by its path in the home folder. They delete it when they end. A command can't open windows there. It lies beside the
 * profile of the person, for Brave in a folder that is closed otherwise.
 */
export const HEADLESS_PROFILES: readonly string[] = ['Google/Chrome', 'Chromium', 'BraveSoftware/Brave-Browser', 'Microsoft Edge']
  .map((name) => `Library/Application Support/${name}-headless`);
