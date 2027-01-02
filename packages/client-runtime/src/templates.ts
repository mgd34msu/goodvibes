/** The messages to use again, for both apps: all of them, and saving one. The person is asked first where another text would go. */
import type { ProgramRpcCall } from './program-models.ts';
import { isRefused } from './rpc-error.ts';
import { readWholeList } from './fetch-all-pages.ts';

export interface SavedTemplate {
  readonly id: string;
  readonly name: string;
  /** Missing for one of all projects. */
  readonly projectId?: string | undefined;
  readonly body: string;
  /** What is to be filled in, also in the templates it takes in. */
  readonly variables: readonly string[];
  /** The names of the templates that take it in and would find no other by its name. Missing when there are none. */
  readonly neededBy?: readonly string[] | undefined;
  readonly updatedAt: number;
}

/** So many are named in a question. */
const NAMED_TAKERS = 5;

/** Which templates can't be used any more once this one is deleted, as a sentence. Empty when there are none. */
export function lostWithTemplate({ neededBy = [] }: Pick<SavedTemplate, 'neededBy'>): string {
  if (neededBy.length === 0) return '';
  const names = neededBy.slice(0, NAMED_TAKERS).map((name) => `"${name}"`);
  const more = neededBy.length - names.length;
  const all = new Intl.ListFormat('en').format(more > 0 ? [...names, `${more} more`] : names);
  return `${all} ${neededBy.length === 1 ? 'takes' : 'take'} it in and can't be used without it.`;
}

/** With a project only its own and those of all projects. */
export const listTemplates = (call: ProgramRpcCall, projectId?: string): Promise<SavedTemplate[]> => readWholeList(async (offset) => {
  const page = await call('templates.list', { limit: 500, offset, ...(projectId ? { projectId } : {}) }) as {
    readonly templates: readonly SavedTemplate[];
    /** Missing from a service up to 4.5.0, which gives the newest only. */
    readonly total?: number;
  };
  return { items: page.templates, total: page.total ?? 0 };
});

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
