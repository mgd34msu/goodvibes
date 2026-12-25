const ESCAPES: Readonly<Record<string, number>> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };

/** Reads a name that Git put in quotes (`"a/caf\303\251.txt"`), byte for byte. Undefined when it is not written the way Git does it. */
export function unquoteGitName(quoted: string): Buffer | undefined {
  const inner = /^"((?:[^"\\]|\\.)*)"$/s.exec(quoted)?.[1];
  if (inner === undefined) return undefined;
  const parts: Buffer[] = [];
  for (const piece of inner.match(/\\[0-7]{3}|\\.|[^\\]+/gs) ?? []) {
    if (!piece.startsWith('\\')) {
      parts.push(Buffer.from(piece, 'utf8'));
      continue;
    }
    const byte = piece.length === 4 ? Number.parseInt(piece.slice(1), 8) : ESCAPES[piece.slice(1)];
    if (byte === undefined || byte > 255) return undefined;
    parts.push(Buffer.from([byte]));
  }
  return Buffer.concat(parts);
}

export interface PatchName {
  readonly path: string;
  /** `path` as it is in Git. The two differ when the name is not UTF-8. */
  readonly bytes: Buffer;
  /** Git marked where the name ends, so spaces and quotes in it belong to it. */
  readonly exact: boolean;
}

/** The name in a `--- a/…` or `+++ b/…` line: null where there is no file, undefined when it is no such line. */
export function readPatchName(line: string, start: '--- a/' | '+++ b/'): PatchName | null | undefined {
  if (!line.startsWith(start.slice(0, 4))) return undefined;
  const rest = line.slice(4);
  // Behind a name with a space in it Git puts a tab.
  const field = rest.endsWith('\t') ? rest.slice(0, -1) : rest;
  if (field === '/dev/null') return null;
  const quoted = field.startsWith('"');
  const name = quoted ? unquoteGitName(field) : Buffer.from(field, 'utf8');
  if (name?.subarray(0, 2).toString('latin1') !== start.slice(4) || name.length === 2) return undefined;
  const bytes = name.subarray(2);
  return { path: bytes.toString('utf8'), bytes, exact: quoted || field !== rest };
}

/** A name for a `---` or `+++` line, in quotes wherever Git could read it differently without them. */
export function writePatchName(start: 'a/' | 'b/', { path, bytes }: PatchName): string {
  if (!/[\s"\\\x00-\x1f\x7f\ufffd]/.test(path)) return `${start}${path}`;
  const escaped = bytes.toString('latin1').replace(/["\\\x00-\x1f\x7f-\xff]/g, (c) =>
    c === '"' || c === '\\' ? `\\${c}` : `\\${c.charCodeAt(0).toString(8).padStart(3, '0')}`);
  return `"${start}${escaped}"`;
}

/** The part of a `@@` line that says where the change is; what follows it is only there to be read. */
export const HUNK_PLACE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;

/**
 * Looks a change up in what Git wrote, byte for byte. Text that is not UTF-8 is damaged on its way to the screen and
 * back, so the change that was picked is found by its damaged form and taken from here instead.
 */
export function findHunkBytes(diff: Buffer, place: string, body: readonly string[]): Buffer | undefined {
  const wanted = body.join('\n');
  const lines = diff.toString('latin1').split('\n'); // One character for each byte.
  for (let i = 0; i < lines.length; i += 1) {
    if (HUNK_PLACE.exec(lines[i]!)?.[0] !== place) continue;
    let end = i + 1;
    while (end < lines.length && /^[ +\-\\]/.test(lines[end]!)) end += 1;
    const bytes = Buffer.from(lines.slice(i + 1, end).join('\n'), 'latin1');
    if (new TextDecoder().decode(bytes) === wanted) return bytes;
  }
  return undefined;
}
