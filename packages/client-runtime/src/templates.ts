/** Saving a message to use again, from both apps. The person is asked first where another text would go. */
import type { ProgramRpcCall } from './program-models.ts';
import { isRefused } from './rpc-error.ts';

export interface SavedTemplate {
  readonly id: string;
  readonly name: string;
  /** Missing for one of all projects. */
  readonly projectId?: string | undefined;
  readonly body: string;
  /** What is to be filled in, also in the templates it takes in. */
  readonly variables: readonly string[];
  readonly updatedAt: number;
}

/** A new one, or with an `id` what becomes of one there is. */
export interface TemplateToSave {
  readonly id?: string | undefined;
  readonly name: string;
  readonly body: string;
  readonly projectId?: string | undefined;
  /** As it was when the person opened it. */
  readonly updatedAt?: number | undefined;
  /** The person knows that another one with this name goes. */
  readonly replace?: boolean | undefined;
}

export type TemplateAnswer =
  | { readonly saved: SavedTemplate }
  /** What to ask the person and why, and what is to be saved when they agree. */
  | { readonly why: string; readonly question: string; readonly agreed: TemplateToSave };

export async function saveTemplate(call: ProgramRpcCall, template: TemplateToSave): Promise<TemplateAnswer> {
  try {
    return { saved: await call('templates.save', { ...template }) as SavedTemplate };
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    const why = err.message;
    if (isRefused(err, 'NAME_TAKEN')) return { why, question: 'Replace it?', agreed: { ...template, replace: true } };
    if (!isRefused(err, 'CHANGED_SINCE')) throw err;
    const { updatedAt: _, ...agreed } = template;
    return { why, question: 'Replace it with what you have here?', agreed };
  }
}
