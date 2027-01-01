/**
 * The way of a page to one card of a list that goes on changing by itself. Cards that come and go meanwhile move the card, so
 * the page goes to it again at each change, until it is there and the person takes over or something else scrolls the page.
 */
import { useEffect, useMemo } from 'react';

const PERSON_ACTS = ['pointerdown', 'wheel', 'keydown'] as const;

/** Whether the page had to move for it. */
function putInView(card: HTMLElement): boolean {
  const { top } = card.getBoundingClientRect();
  card.scrollIntoView({ block: 'center' });
  return card.getBoundingClientRect().top !== top;
}

class WayToCard {
  private card: HTMLElement | undefined;
  private isThere = false;

  begin(card: HTMLElement): void {
    this.card = card;
    this.isThere = false;
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  /** To be called when the list has changed. Without a way that was begun it does nothing. */
  goOn(card: HTMLElement): void {
    if (!this.card) return;
    if (this.isThere) this.isThere = !putInView(card);
    else this.begin(card);
  }

  readonly end = (): void => { this.card = undefined; };

  /** A change of the list can also have ended the scrolling too early. */
  readonly onScrollEnd = (): void => {
    if (this.card) this.isThere = !putInView(this.card);
  };

  readonly onScroll = ({ target }: Event): void => {
    if (this.isThere && target instanceof Node && target.contains(this.card ?? null)) this.end();
  };
}

export function useWayToCard(): WayToCard {
  const way = useMemo(() => new WayToCard(), []);
  useEffect(() => {
    const isOver = new AbortController();
    const options = { capture: true, passive: true, signal: isOver.signal };
    for (const kind of PERSON_ACTS) window.addEventListener(kind, way.end, options);
    window.addEventListener('scroll', way.onScroll, options);
    // A browser that doesn't tell it keeps the card in view until the person does something
    window.addEventListener('scrollend', way.onScrollEnd, options);
    return () => isOver.abort();
  }, [way]);
  return way;
}
