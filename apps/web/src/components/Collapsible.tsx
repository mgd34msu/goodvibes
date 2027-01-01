import type { ComponentPropsWithoutRef, ReactNode } from 'react';
import { usePlaceState } from '../lib/page-state.ts';

interface CollapsibleProps extends Omit<ComponentPropsWithoutRef<'details'>, 'open' | 'onToggle' | 'title'> {
  /** Its own among all that is open anywhere, with an ID when there can be several. */
  readonly name: string;
  readonly title: ReactNode;
}

/** A part of a page that opens with a press on its title. It is open again when the page is loaded for a new version. */
export function Collapsible({ name, title, children, ...rest }: CollapsibleProps) {
  const [isOpen, setOpen] = usePlaceState(`fold.${name}`, false);
  return (
    <details {...rest} open={isOpen} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{title}</summary>
      {children}
    </details>
  );
}
