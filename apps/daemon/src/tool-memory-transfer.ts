/** What the tools keep for a chat goes along when it moves to another computer or is saved as a file. */
import { z } from 'zod';
import type { EventSink } from '@goodvibes/kernel';
import { parseJsonExactly, type ExportRedactionContext } from '@goodvibes/redaction';
import { cleanValue } from './export-redaction.ts';

const JsonTextSchema = z.string().refine((text) => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
});

/** The edits that can be taken back stay behind: they belong to the files that the chat had there. */
export const MovedMemorySchema = z.object({
  plan: z.array(z.object({ id: z.string(), text: z.string(), status: z.enum(['pending', 'in_progress', 'done']) })),
  /** What scripts stored, as it is kept: the key and the value as JSON. */
  store: z.array(z.object({ name: JsonTextSchema, value: JsonTextSchema })),
  /** Which of its Python programs had variables. They stay behind too, which its next script is told. */
  python: z.array(z.string()),
});
export type MovedMemory = z.infer<typeof MovedMemorySchema>;

export function memoryToMove({ toolMemory }: EventSink, sessionId: string): MovedMemory | undefined {
  const plan = JSON.parse(toolMemory.list(sessionId, 'plan')[0]?.value ?? '[]') as MovedMemory['plan'];
  const store = toolMemory.list(sessionId, 'store');
  const python = toolMemory.list(sessionId, 'python').map(({ name }) => name);
  return plan.length + store.length + python.length > 0 ? { plan, store, python } : undefined;
}

export function keepMovedMemory({ toolMemory }: EventSink, sessionId: string, { plan, store, python }: MovedMemory): void {
  if (plan.length > 0) toolMemory.keep(sessionId, 'plan', [{ name: 'items', value: JSON.stringify(plan) }]);
  if (store.length > 0) toolMemory.keep(sessionId, 'store', store);
  if (python.length > 0) toolMemory.keep(sessionId, 'python', python.map((name) => ({ name, value: 'moved' })));
}

/** Without what is not for others, as in the words of a saved chat. */
export function cleanMemory({ plan, store, python }: MovedMemory, ctx: ExportRedactionContext): MovedMemory {
  const clean = (json: string): string => JSON.stringify(cleanValue(parseJsonExactly(json), ctx));
  return { plan: cleanValue(plan, ctx), store: store.map(({ name, value }) => ({ name: clean(name), value: clean(value) })), python };
}
