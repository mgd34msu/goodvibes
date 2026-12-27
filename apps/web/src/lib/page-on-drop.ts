/** A file or a link that is dropped where nothing takes it would be opened in place of the app. */
export function keepPageOnDrop(): void {
  const refuse = (event: DragEvent): void => {
    if (event.defaultPrevented || !event.dataTransfer) return;
    const field = event.dataTransfer.types.includes('Files') ? 'input[type="file"]' : 'input, textarea, [contenteditable="true"]';
    if (event.target instanceof Element && event.target.closest(field)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'none';
  };
  window.addEventListener('dragover', refuse);
  window.addEventListener('drop', refuse);
}
