/** The least height of the field in the message box, as in chat.css. */
const LEAST_PX = 56;
/** What the frame has below its last row. */
const EDGE_PX = 12;

/**
 * `ref` of the frame of the message box. On a small screen its field gives way, and the frame stays around all that is in it.
 * CSS has no such least height.
 */
export function keepFrameWhole(frame: HTMLElement | null): (() => void) | undefined {
  const field = frame?.querySelector<HTMLElement>('textarea');
  const last = frame?.querySelector<HTMLElement>('.gv-composer-bar');
  if (!frame || !field || !last || typeof ResizeObserver === 'undefined') return undefined;
  const sizes = new ResizeObserver(() => {
    frame.style.minHeight = `${last.offsetTop + last.offsetHeight + EDGE_PX + LEAST_PX - field.offsetHeight}px`;
  });
  const watch = (): void => { for (const part of frame.children) sizes.observe(part); };
  const parts = new MutationObserver(watch);
  parts.observe(frame, { childList: true });
  watch();
  return () => {
    parts.disconnect();
    sizes.disconnect();
  };
}
