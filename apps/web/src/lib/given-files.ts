/** Files that are dropped on the page or pasted into it. */

/** What was pasted as files. A spreadsheet or text program puts a picture of the copied text beside it; the text is meant then. */
export function pastedFiles({ files, types }: DataTransfer): readonly File[] {
  return types.includes('text/plain') && types.includes('text/html') ? [] : [...files];
}

/** What was dropped as files, and why the rest of it is not one. */
export function droppedFiles({ items, files }: DataTransfer): { readonly files: readonly File[]; readonly problems: readonly string[] } {
  const folders = [...items].flatMap((item) => {
    const entry = item.kind === 'file' ? item.webkitGetAsEntry() : null;
    return entry?.isDirectory ? [entry.name] : [];
  });
  return {
    files: [...files].filter(({ name }) => !folders.includes(name)),
    problems: folders.map((name) => `"${name}" is a folder. Add the files in it.`),
  };
}

/** A file that is dropped where nothing takes it would be opened in place of the app. */
export function keepPageOnDrop(): void {
  const refuse = (event: DragEvent): void => {
    const takesIt = event.defaultPrevented || (event.target instanceof HTMLInputElement && event.target.type === 'file');
    if (takesIt || !event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'none';
  };
  window.addEventListener('dragover', refuse);
  window.addEventListener('drop', refuse);
}
