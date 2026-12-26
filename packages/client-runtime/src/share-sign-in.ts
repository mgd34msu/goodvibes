/**
 * The sign-in a share link gives a browser stands beside the browser's own one. A page that was opened with the link asks
 * for it with every request, so that neither page takes the sign-in of the other.
 */
import { getBrowserOrigin } from './mobile-adapter.ts';

const HEADER = 'x-gv-share';
const SUBPROTOCOL = 'gv-share';

export interface ShareSignInOptions {
  /** Whether the page was opened with a share link of the service it came from. Asked for every request. */
  readonly isSharePage?: (() => boolean) | undefined;
}

function isSignedInByLink(options: ShareSignInOptions, base: string): boolean {
  if (!options.isSharePage?.()) return false;
  try {
    return new URL(base).origin === getBrowserOrigin();
  } catch {
    return false;
  }
}

export const shareHeaders = (options: ShareSignInOptions, base: string): Record<string, string> => (
  isSignedInByLink(options, base) ? { [HEADER]: '1' } : {}
);

export const shareSubprotocols = (options: ShareSignInOptions, base: string): string[] | undefined => (
  isSignedInByLink(options, base) ? ['goodvibes-v4', SUBPROTOCOL] : undefined
);
