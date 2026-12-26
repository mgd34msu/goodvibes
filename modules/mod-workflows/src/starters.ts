import type { WorkflowUse } from '@goodvibes/contracts';

/** Something that can start a workflow by itself: what it is called, and the text an agent or a shell gets from it. */
export interface WorkflowStarter {
  readonly kind: WorkflowUse['namedIn'][number]['kind'];
  readonly name: string;
  readonly text: string;
}

const PART_OF_A_WORD = /[\p{L}\p{N}_-]/u;

/** Whether the text names it as a whole, and not only as a part of another word. */
export function isNamedIn(text: string, name: string): boolean {
  const [all, wanted] = [text.toLowerCase(), name.trim().toLowerCase()];
  if (!wanted) return false;
  for (let at = all.indexOf(wanted); at >= 0; at = all.indexOf(wanted, at + 1)) {
    if (!PART_OF_A_WORD.test(all[at - 1] ?? '') && !PART_OF_A_WORD.test(all[at + wanted.length] ?? '')) return true;
  }
  return false;
}
