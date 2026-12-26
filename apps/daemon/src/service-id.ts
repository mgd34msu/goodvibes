import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '@goodvibes/sandbox';

/**
 * Which service this is, so that an app can tell two apart that have the same chats. The name of the file is one of those
 * that no backup holds: what is made of a backup on another computer is another service.
 */
export function readServiceId(dataDir: string): string {
  const file = join(dataDir, 'owner.id');
  try {
    const known = readFileSync(file, 'utf8').trim();
    if (known) return known;
  } catch {
    // It is the first start.
  }
  const id = randomUUID();
  writeFileAtomic(file, id);
  return id;
}
