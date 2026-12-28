import type { ComponentProps } from 'react';
import { openExternalUrl } from '../lib/desktop-actions.ts';
import { isTauriDesktop } from '../lib/desktop-bridge.ts';

/** A link to a page beside GoodVibes. The desktop app opens no tabs, so there it goes to the browser of the computer. */
export function WebLink({ href, ...looks }: Omit<ComponentProps<'a'>, 'href' | 'target' | 'rel' | 'onClick'> & { readonly href: string }) {
  return (
    <a
      {...looks}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(event) => {
        if (!isTauriDesktop()) return;
        event.preventDefault();
        void openExternalUrl(href);
      }}
    />
  );
}
