/** What lies in the folders for skills and is not used as one, with the reason. */
import { lstatSync, statSync } from 'node:fs';
import { join } from 'node:path';

export interface LeftOutSkill {
  readonly path: string;
  /** Sentences for the person. */
  readonly why: string;
}

/** Its message says to the person why something is not used as a skill. */
export class NoSkillError extends Error {}

export const whyLeftOut = (err: unknown): string =>
  (err instanceof NoSkillError ? err.message : `It can't be read: ${err instanceof Error ? err.message : String(err)}`);

/** Whether it still lies there. A link does, wherever it leads. */
export function isStillThere({ path }: LeftOutSkill): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}

const IGNORED_FLAT_MARKDOWN_FILES = new Set([
  'readme.md',
  'agents.md',
  'claude.md',
  'contributing.md',
  'changelog.md',
  'code_of_conduct.md',
  'security.md',
  'license.md',
]);

/** The file and the name of what can be a skill: `<name>/SKILL.md` or `<name>.md`. Undefined for what nobody takes for one. */
export function skillFileOf(folder: string, entry: string): { readonly file: string; readonly name: string } | undefined {
  const path = join(folder, entry);
  const own = lstatSync(path, { throwIfNoEntry: false });
  if (!own) return undefined;
  const isHidden = entry.startsWith('.');
  const target = own.isSymbolicLink() ? statSync(path, { throwIfNoEntry: false }) : own;
  if (!target) {
    if (isHidden) return undefined;
    throw new NoSkillError('It is a link that leads nowhere.');
  }
  if (target.isDirectory()) {
    if (lstatSync(join(path, 'SKILL.md'), { throwIfNoEntry: false })) return { file: join(entry, 'SKILL.md'), name: entry };
    if (isHidden) return undefined;
    throw new NoSkillError('This folder has no file named SKILL.md.');
  }
  const isText = target.isFile() && entry.endsWith('.md') && !IGNORED_FLAT_MARKDOWN_FILES.has(entry.toLowerCase());
  return isText ? { file: entry, name: entry.replace(/\.md$/i, '') } : undefined;
}
