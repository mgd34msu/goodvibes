/**
 * Copies text and tells whether it is on the clipboard. Over plain http from another device the browser has no
 * `navigator.clipboard`; there the text goes through a hidden field and the browser's own copy command.
 */
export async function safeCopyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Refused, for example without focus: the copy command may still work.
  }
  if (typeof document === 'undefined' || !document.body || typeof document.execCommand !== 'function') return false;
  const before = document.activeElement;
  // An open dialog takes the focus back from anything outside it, and nothing would be selected.
  const parent = before?.closest('[role="dialog"], dialog') ?? document.body;
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.setAttribute('aria-hidden', 'true');
  field.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none;';
  // The copy command answers "done" also when it copied nothing, so what counts is whether the text was handed over.
  let handedOver = false;
  const onCopy = (event: ClipboardEvent): void => {
    if (!event.clipboardData) return;
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
    event.stopImmediatePropagation();
    handedOver = true;
  };
  document.addEventListener('copy', onCopy, true);
  try {
    parent.appendChild(field);
    field.focus({ preventScroll: true });
    field.select();
    field.setSelectionRange(0, text.length);
    return document.execCommand('copy') && handedOver;
  } catch {
    return false;
  } finally {
    document.removeEventListener('copy', onCopy, true);
    field.remove();
    if (before instanceof HTMLElement) before.focus({ preventScroll: true });
  }
}
