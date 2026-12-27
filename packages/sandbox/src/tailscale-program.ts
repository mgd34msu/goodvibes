/** The command of Tailscale. The app from the App Store brings it along inside, where no search path leads. */

export const TAILSCALE_IN_MAC_APP = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';

/** Where it is, or null when Tailscale isn't on this computer. */
export const findTailscale = (): string | null =>
  Bun.which('tailscale', { PATH: process.env['PATH'] ?? '' }) ?? Bun.which(TAILSCALE_IN_MAC_APP);

/** For every run of it: the program of the app is the app itself unless a terminal starts it, or this is set. */
export const TAILSCALE_ENV: Readonly<Record<string, string>> = { TAILSCALE_BE_CLI: '1' };
