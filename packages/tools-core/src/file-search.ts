import { accessSync, constants } from 'node:fs';

export function canOpenFolder(dir: string): boolean {
  try {
    accessSync(dir, constants.R_OK | constants.X_OK);
    return true;
  } catch (err) {
    return !isNoAccessError(err);
  }
}

/** Whether there is a file or folder there that GoodVibes itself may read. */
export function canRead(path: string): boolean {
  try {
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** The system refused to open a file or folder; everything else can still be searched. */
export function isNoAccessError(err: unknown): boolean {
  const code = err && typeof err === 'object' ? (err as NodeJS.ErrnoException).code : undefined;
  return code === 'EACCES' || code === 'EPERM';
}

/** Of the system: there is nothing any more, or something that is no folder, or a link. */
const GONE = new Set([2, 20, 40, 62]);

/** What ripgrep says about files and folders it could not open (`rg: ./a/b: Permission denied (os error 13)`), and whether that is all it says. */
export function ripgrepMessages(messages: string): { readonly unreadable: readonly string[]; readonly isAll: boolean } {
  const unreadable: string[] = [];
  let isAll = true;
  for (const message of messages.split('\n').filter(Boolean)) {
    const [, path, code] = /^(?:rg: )?(?:\.\/)?(.+?): .+ \(os error (\d+)\)$/.exec(message) ?? [];
    if (path === undefined) isAll = false;
    else if (!GONE.has(Number(code))) unreadable.push(path);
  }
  return { unreadable, isAll };
}

const MAX_NAMED = 10;

/** What a search says about the places it had to leave out; empty if there are none. */
export function leftOutNote({ unreadable, missing = [] }: { readonly unreadable: readonly string[]; readonly missing?: readonly string[] | undefined }): string {
  return ([['no permission to open', unreadable], ['not there any more', missing]] as const).map(([why, names]) => {
    if (names.length === 0) return '';
    const more = names.length > MAX_NAMED ? ` and ${names.length - MAX_NAMED} more` : '';
    return `\n[Not searched, ${why}: ${[...names].sort().slice(0, MAX_NAMED).join(', ')}${more}]`;
  }).join('');
}
