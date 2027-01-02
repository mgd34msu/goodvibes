import { resolve } from 'node:path';
import { diffOutput, diffText, firstChars, skillCallLabel, type ToolOutput } from '@goodvibes/contracts';
import { displayPath, plannedChange, textOfFile, type PlannedEdit } from '@goodvibes/driver-core';

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);

/** What a Claude Code tool call does, in the words GoodVibes' own tools use, or undefined for tools it doesn't know. */
export function claudeToolLabel(name: string, input: unknown, cwd: string): string | undefined {
  const args = asRecord(input);
  if (!args) return undefined;
  const file = str(args['file_path']) ?? str(args['notebook_path']);
  const path = file && displayPath(file, cwd);
  const oneLine = (v: unknown, max = 200): string | undefined => {
    const line = str(v)?.replace(/\s+/g, ' ').trim();
    return line === undefined ? undefined : firstChars(line, max);
  };
  const say = (verb: string, arg: string | undefined): string | undefined => arg && `${verb} ${arg}`;
  switch (name) {
    case 'Bash':
      return say('Running', oneLine(args['command']));
    case 'Read':
      return say('Reading', path);
    case 'Write':
      return say('Writing', path);
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return say('Editing', path);
    case 'Grep':
      return say('Searching', oneLine(args['pattern']));
    case 'Glob':
      return say('Finding', oneLine(args['pattern']));
    case 'WebFetch':
      return say('Fetching', oneLine(args['url']));
    case 'WebSearch':
      return say('Searching web:', oneLine(args['query']));
    case 'Task':
    case 'Agent':
      return oneLine(args['description']);
    case 'AskUserQuestion': {
      const questions: readonly unknown[] = Array.isArray(args['questions']) ? args['questions'] : [];
      return questions.length > 1 ? `Asking you ${questions.length} questions` : say('Asking you:', oneLine(asRecord(questions[0])?.['question']));
    }
    default:
      return skillCallLabel(name, args);
  }
}

/** The answer of an MCP tool in the form its server gave it, as far as Claude Code passes it on. */
export function claudeMcpResult(content: unknown, isError: boolean): { readonly content: readonly unknown[]; readonly isError?: boolean } {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
  return {
    content: blocks.map((block: unknown) => {
      const rec = asRecord(block);
      const source = asRecord(rec?.['source']);
      return source ? { type: rec?.['type'], data: source['data'], mimeType: source['media_type'] } : block;
    }),
    ...(isError ? { isError } : {}),
  };
}

/** The text of a cell of a notebook. */
function cellOf(path: string, id: unknown, cwd: string): string | undefined {
  try {
    const cells: unknown = asRecord(JSON.parse(textOfFile(resolve(cwd, path)) ?? ''))?.['cells'];
    const source = Array.isArray(cells) ? cells.map(asRecord).find((cell) => cell?.['id'] === id)?.['source'] : undefined;
    return Array.isArray(source) ? source.join('') : str(source);
  } catch {
    return undefined;
  }
}

/** What a call that isn't made yet would change in a file. */
export function claudePlannedChange(name: string, input: Readonly<Record<string, unknown>>, cwd: string): ToolOutput | undefined {
  const path = str(input['file_path']) ?? str(input['notebook_path']);
  if (!path) return undefined;
  const editOf = (fields: Readonly<Record<string, unknown>>): PlannedEdit[] => {
    const { old_string: before, new_string: after, replace_all: isEverywhere } = fields;
    return typeof before === 'string' && typeof after === 'string' ? [{ path, before, after, isEverywhere: isEverywhere === true }] : [];
  };
  switch (name) {
    case 'Write':
      return typeof input['content'] === 'string' ? plannedChange([{ path, after: input['content'] }], cwd) : undefined;
    case 'Edit':
      return plannedChange(editOf(input), cwd);
    case 'MultiEdit':
      return plannedChange((Array.isArray(input['edits']) ? input['edits'] : []).flatMap((edit: unknown) => editOf(asRecord(edit) ?? {})), cwd);
    case 'NotebookEdit': {
      const { edit_mode: mode, cell_id: id, new_source: source } = input;
      const before = mode === 'insert' ? '' : cellOf(path, id, cwd) ?? '';
      return diffOutput([{ path: displayPath(path, cwd), hunks: diffText(before, mode === 'delete' || typeof source !== 'string' ? '' : source, 0) }]);
    }
    default:
      return undefined;
  }
}

/** What a finished call gave back: the lines an edit changed, the part of a file it read, or its text. */
export function claudeToolOutput(result: unknown, text: string | undefined, cwd: string): ToolOutput | undefined {
  const rec = asRecord(result);
  const file = asRecord(rec?.['file']);
  const patch = Array.isArray(rec?.['structuredPatch']) ? rec['structuredPatch'] : [];
  const path = displayPath(str(rec?.['filePath']) ?? str(file?.['filePath']) ?? '', cwd);
  if (patch.length > 0) {
    const hunks = patch.flatMap((entry): string[] => {
      const h = asRecord(entry);
      const lines = Array.isArray(h?.['lines']) ? h['lines'].filter((l) => typeof l === 'string') : [];
      if (!h || lines.length === 0) return [];
      const at = (key: string): number => (typeof h[key] === 'number' ? h[key] : 0);
      return [`@@ -${at('oldStart')},${at('oldLines')} +${at('newStart')},${at('newLines')} @@`, ...lines];
    }).join('\n');
    const diff = diffOutput([{ path, hunks }]);
    if (diff) return diff;
  }
  if (rec?.['type'] === 'create' && typeof rec['content'] === 'string') {
    const created = diffOutput([{ path, hunks: diffText('', rec['content']) }]);
    if (created) return created;
  }
  if (typeof file?.['content'] === 'string') {
    return {
      kind: 'code',
      text: file['content'],
      ...(path ? { path } : {}),
      firstLine: typeof file['startLine'] === 'number' && file['startLine'] > 0 ? Math.floor(file['startLine']) : 1,
    };
  }
  return text ? { kind: 'text', text } : undefined;
}
