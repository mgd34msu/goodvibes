import type { WorkflowUse } from '@goodvibes/contracts';

/** Something that can start a workflow by itself: what it is called, and the text an agent or a shell gets from it. */
export interface WorkflowStarter {
  readonly kind: WorkflowUse['namedIn'][number]['kind'];
  readonly name: string;
  readonly text: string;
}

const PART_OF_A_WORD = '[\\p{L}\\p{N}_-]';
/** What can stand between a name and the word beside it. */
const BETWEEN = '[\\s"\'`“”„‘’«»():=]+';

/**
 * What a text has to do with a workflow. It `starts` it when a name stands beside the word workflow or the command that
 * runs one, such as `workflows run nightly`. Otherwise it only `mentions` the word, which can mean anything.
 */
export function whatItDoesWith(text: string, names: readonly string[]): 'starts' | 'mentions' | undefined {
  const wanted = names.map((name) => name.trim()).filter(Boolean).map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (wanted.length === 0) return undefined;
  const name = `(?<!${PART_OF_A_WORD})(?:${wanted.join('|')})(?!${PART_OF_A_WORD})`;
  const says = (pattern: string): boolean => new RegExp(pattern, 'iu').test(text);
  if (!says(name)) return undefined;
  // A command is stored with quotes and commas between its parts.
  const isRun = says(`workflows[_\\s"',]+run[\\s"',]+${name}`)
    || says(`workflow(?:Id)?${BETWEEN}${name}`)
    || says(`${name}${BETWEEN}workflow(?!${PART_OF_A_WORD})`);
  return isRun ? 'starts' : 'mentions';
}
