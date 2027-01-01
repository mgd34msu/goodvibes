import { diffOutput, diffText, firstChars, type ToolOutput } from '@goodvibes/contracts';
import { displayPath } from '@goodvibes/driver-core';

const MAX_DETAIL_CHARS = 200;

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/**
 * A file's lines out of OpenCode's read result, which numbers each one, `12: text`, after `<content>` in
 * OpenCode 1 and after a line that names the file in OpenCode 2.
 */
function readLines(text: string, path: string): ToolOutput | undefined {
  const [, body] = /(?:<type>file<\/type>\s*<content>|^Read file [^\n]*)\n([\s\S]*)/.exec(text) ?? [];
  if (body === undefined) return undefined;
  const lines: string[] = [];
  let firstLine = 0;
  for (const line of body.split('\n')) {
    const m = /^(\d+): ?(.*)$/s.exec(line);
    if (!m || (firstLine > 0 && Number(m[1]) !== firstLine + lines.length)) break;
    if (firstLine === 0) firstLine = Number(m[1]);
    lines.push(m[2]!);
  }
  return firstLine > 0 ? { kind: 'code', text: lines.join('\n'), firstLine, ...(path ? { path } : {}) } : undefined;
}

/** Of OpenCode's own tools these give a file too: one that is there already, for the model to look at. */
const LOOKS_AT_A_FILE: ReadonlySet<string> = new Set(['read', 'webfetch']);

/** The pictures and files a tool of a server gave, in the form its server gave them. */
export function filesGiven(tool: string, parts: unknown): { readonly content: readonly unknown[] } | undefined {
  if (LOOKS_AT_A_FILE.has(tool) || !Array.isArray(parts)) return undefined;
  const content = parts.flatMap((entry: unknown): readonly object[] => {
    const part = asRecord(entry);
    const [, type = '', data] = /^data:([^;,]*)[^,]*;base64,(.*)$/s.exec(str(part?.['url']) ?? str(part?.['uri']) ?? '') ?? [];
    if (!data) return [];
    const mimeType = str(part?.['mime']) ?? type;
    if (mimeType.startsWith('image/')) return [{ type: 'image', data, mimeType }];
    const name = str(part?.['filename']) ?? str(part?.['name']) ?? '';
    return [{ type: 'resource', resource: { uri: encodeURIComponent(name), mimeType, blob: data } }];
  });
  return content.length > 0 ? { content } : undefined;
}

/** How a finished call went and its result in short. OpenCode calls a command that failed finished as well, and names its exit code. */
export function finishedCall(metadata: unknown, text: string | undefined): { readonly status: 'done' | 'error'; readonly detail?: string } {
  const exit = asRecord(metadata)?.['exit'];
  if (typeof exit === 'number' && exit !== 0) return { status: 'error', detail: firstChars(`exit ${exit}\n${text ?? ''}`.trimEnd(), MAX_DETAIL_CHARS) };
  return { status: 'done', ...(text ? { detail: firstChars(text, MAX_DETAIL_CHARS) } : {}) };
}

/** The changed lines OpenCode gives with a call that changes files, and with the question whether it may. */
export function changeIn(metadata: unknown, cwd: string, file?: string): ToolOutput | undefined {
  const meta = asRecord(metadata);
  const named = file ?? str(meta?.['filepath']);
  const path = named ? displayPath(named, cwd) : '';
  const files = Array.isArray(meta?.['files']) ? meta['files'].flatMap((entry) => {
    const f = asRecord(entry);
    const hunks = str(f?.['diff']) ?? str(f?.['patch']);
    const at = str(f?.['relativePath']) ?? str(f?.['filePath']) ?? str(f?.['file']);
    return hunks && at ? [{ path: displayPath(at, cwd), hunks }] : [];
  }) : [];
  const hunks = str(meta?.['diff']) ?? str(asRecord(meta?.['filediff'])?.['patch']);
  return diffOutput(files.length > 0 ? files : hunks ? [{ path, hunks }] : []);
}

/** What a finished OpenCode call gave back: the lines an edit changed, the part of a file it read, or its text. */
export function openCodeToolOutput(
  tool: string,
  state: Record<string, unknown> | null | undefined,
  text: string | undefined,
  cwd: string,
): ToolOutput | undefined {
  const input = asRecord(state?.['input']);
  const meta = asRecord(state?.['metadata']);
  const file = str(input?.['filePath']) ?? str(meta?.['filepath']);
  const path = file ? displayPath(file, cwd) : '';
  const changed = changeIn(meta, cwd, file);
  if (changed) return changed;
  if (tool === 'write' && meta?.['exists'] === false && typeof input?.['content'] === 'string') {
    const created = diffOutput([{ path, hunks: diffText('', input['content']) }]);
    if (created) return created;
  }
  if (!text) return undefined;
  return (tool === 'read' ? readLines(text, path) : undefined) ?? { kind: 'text', text };
}
