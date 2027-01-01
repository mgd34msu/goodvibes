import { openFolder, Pace, realPath } from '@goodvibes/sandbox';
import { IGNORE_DIRS, pathPattern, walkFiles, type WhatIsNamed } from './file-walk.ts';
import { Ignored } from './ignored-files.ts';

/** `dist` and `target` can also be folders of the person's own. */
const ALL_FILES: WhatIsNamed = { isAny: false, folder: '', isHidden: true, never: [...IGNORE_DIRS].filter((name) => name !== 'dist' && name !== 'target') };

/** The paths of the files in a folder, hidden ones too, without what is ignored or was put there by programs. */
export async function* allFilesIn(folder: string, signal: AbortSignal): AsyncGenerator<string> {
  const real = realPath(folder);
  const top = openFolder(real);
  try {
    const rules = { named: ALL_FILES, above: await Ignored.above(real, real, new Pace()) };
    for await (const { path } of walkFiles(top, pathPattern('**'), { unreadable: [], unnamed: [] }, signal, undefined, rules)) yield path;
  } finally {
    top.close();
  }
}
