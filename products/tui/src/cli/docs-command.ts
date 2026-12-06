/**
 * `goodvibes docs [topic] [--limit-tokens N] [--offset N] [--list] [--json]`
 *
 * Returns a token-bounded slice of GoodVibes' generated documentation by seeking
 * exact byte ranges from `docs/llms-index.json` into `docs/llms-full.txt`, so
 * agents and humans can inspect any topic without loading the 3 MB corpus whole.
 */
import { closeSync, existsSync, openSync, readFileSync, readSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitCommandOption } from '@goodvibes/engine/terminal-shell/cli-arguments';

export interface LlmsIndexSection {
  readonly id: string;
  readonly heading: string;
  readonly level: 1 | 2;
  readonly partTitle: string;
  readonly normative: boolean;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly byteStart: number;
  readonly byteEnd: number;
  readonly estTokens: number;
}

export interface LlmsHeadingIndex {
  readonly version: number;
  readonly fullFile: string;
  readonly compactFile?: string;
  readonly fullBytes: number;
  readonly estTotalTokens: number;
  readonly guidance?: string;
  readonly sections: readonly LlmsIndexSection[];
}

export interface DocsCommandIO {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly docsDir?: string;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

function locateDocsDir(cwd: string, explicit?: string): string | null {
  const candidates: string[] = [];
  if (explicit) candidates.push(explicit);
  let cur = resolve(cwd);
  for (let depth = 0; depth < 6; depth++) {
    candidates.push(join(cur, 'docs'));
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    candidates.push(resolve(here, '../../../../docs'));
  } catch { /* compiled binary fallback */ }
  for (const dir of candidates) {
    if (existsSync(join(dir, 'llms-index.json')) && existsSync(join(dir, 'llms-full.txt'))) {
      return dir;
    }
  }
  return null;
}

function trimIncompleteUtf8Tail(buf: Buffer, length: number): number {
  if (length <= 0) return 0;
  const last = buf[length - 1]!;
  if ((last & 0x80) === 0) return length;
  let i = length - 1;
  while (i > 0 && (buf[i]! & 0xc0) === 0x80) {
    i -= 1;
  }
  const lead = buf[i]!;
  const expected =
    (lead & 0xe0) === 0xc0 ? 2
    : (lead & 0xf0) === 0xe0 ? 3
    : (lead & 0xf8) === 0xf0 ? 4
    : 0;
  if (expected > 0 && length - i < expected && i > 0) {
    return i;
  }
  return length;
}

function readByteSlice(filePath: string, start: number, end: number, trimIncompleteTail: boolean): { readonly content: string; readonly bytesRead: number } {
  const len = Math.max(0, end - start);
  if (len === 0) return { content: '', bytesRead: 0 };
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(len);
    const read = readSync(fd, buf, 0, len, start);
    const trimmed = trimIncompleteTail && read === len ? trimIncompleteUtf8Tail(buf, read) : read;
    return { content: buf.subarray(0, trimmed).toString('utf8'), bytesRead: trimmed };
  } finally {
    closeSync(fd);
  }
}

function scoreSection(sec: LlmsIndexSection, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const id = sec.id.toLowerCase();
  const heading = sec.heading.toLowerCase();
  const part = sec.partTitle.toLowerCase();
  if (id === q || heading === q) return 100;
  if (id.startsWith(q) || heading.startsWith(q)) return 80;
  if (id.includes(q) || heading.includes(q)) return 60;
  const terms = q.split(/\s+/).filter(Boolean);
  if (terms.length > 1 && terms.every((t) => heading.includes(t) || id.includes(t) || part.includes(t))) return 50;
  if (part.includes(q)) return 30;
  return 0;
}

export function runDocsCommand(io: DocsCommandIO): number {
  let listOnly = false;
  let tinyOnly = false;
  const ddIndex = io.args.indexOf('--');
  const flagScan = ddIndex >= 0 ? io.args.slice(0, ddIndex) : io.args;
  let jsonMode = flagScan.includes('--json');
  let limitTokens = 4000;
  let offsetBytes = 0;
  const topicParts: string[] = [];

  const emitError = (code: string, error: string, exitCode: number): number => {
    if (jsonMode) {
      io.stdout(JSON.stringify({ ok: false, code, error }, null, 2));
    } else {
      io.stderr(error);
    }
    return exitCode;
  };

  const parseNonNegativeInt = (raw: string): number | null => {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? parsed : null;
  };

  for (let i = 0; i < io.args.length; i++) {
    const arg = io.args[i]!;
    if (arg === '--') {
      topicParts.push(...io.args.slice(i + 1));
      break;
    }
    if (arg === '--help' || arg === '-h') {
      io.stdout([
        'Usage: goodvibes docs [topic] [--tiny] [--list] [--limit-tokens N] [--offset BYTES] [--json]',
        '',
        'Read a token-bounded slice from GoodVibes documentation (`docs/llms-tiny.txt`, `docs/llms-index.json`, `docs/llms-full.txt`).',
        '  --tiny              Print the ultra-compact ~1.5k token orientation sheet (default with no topic)',
        '  --list              List all indexed sections with token estimates and normative tags',
        '  --limit-tokens N    Maximum estimated tokens to print (default: 4000)',
        '  --offset BYTES      Continue reading a matched section from this byte offset',
        '  --json              Emit machine-readable JSON output',
      ].join('\n'));
      return 0;
    }
    if (arg === '--list') { listOnly = true; continue; }
    if (arg === '--tiny') { tinyOnly = true; continue; }
    if (arg === '--json') { jsonMode = true; continue; }
    const option = splitCommandOption(arg);
    if (option.name === '--limit-tokens') {
      const raw = option.value !== undefined ? option.value : io.args[++i];
      if (raw === undefined) {
        return emitError('invalid_option', 'Missing value for --limit-tokens; expected a positive integer.', 2);
      }
      const parsed = parseNonNegativeInt(raw);
      if (parsed === null || parsed <= 0) {
        return emitError('invalid_option', `Invalid value "${raw}" for --limit-tokens; expected a positive integer.`, 2);
      }
      limitTokens = Math.max(200, parsed);
      continue;
    }
    if (option.name === '--offset') {
      const raw = option.value !== undefined ? option.value : io.args[++i];
      if (raw === undefined) {
        return emitError('invalid_option', 'Missing value for --offset; expected a non-negative integer.', 2);
      }
      const parsed = parseNonNegativeInt(raw);
      if (parsed === null) {
        return emitError('invalid_option', `Invalid value "${raw}" for --offset; expected a non-negative integer.`, 2);
      }
      offsetBytes = parsed;
      continue;
    }
    if (arg.startsWith('-')) {
      return emitError('unknown_option', `Unknown option "${arg}". Run \`goodvibes docs --help\` for usage.`, 2);
    }
    topicParts.push(arg);
  }

  const docsDir = locateDocsDir(io.cwd, io.docsDir);
  if (!docsDir) {
    return emitError(
      'docs_unavailable',
      'Could not find docs/llms-index.json and docs/llms-full.txt in this workspace. Run `bun run llms:generate` from a GoodVibes checkout.',
      1,
    );
  }

  const index = JSON.parse(readFileSync(join(docsDir, 'llms-index.json'), 'utf8')) as LlmsHeadingIndex;
  const fullPath = join(docsDir, 'llms-full.txt');
  const topic = topicParts.join(' ').trim();
  const tinyPath = join(docsDir, 'llms-tiny.txt');

  if (tinyOnly && !existsSync(tinyPath)) {
    return emitError(
      'tiny_unavailable',
      'Could not find docs/llms-tiny.txt in this workspace. Run `bun run llms:generate` from a GoodVibes checkout.',
      1,
    );
  }

  if ((tinyOnly || (!listOnly && !topic)) && existsSync(tinyPath)) {
    const tinyText = readFileSync(tinyPath, 'utf8');
    if (jsonMode) {
      io.stdout(JSON.stringify({ file: 'docs/llms-tiny.txt', estTokens: Math.ceil(Buffer.byteLength(tinyText, 'utf8') / 4), content: tinyText }, null, 2));
      return 0;
    }
    io.stdout(tinyText);
    return 0;
  }

  if (listOnly || !topic) {
    if (jsonMode) {
      io.stdout(JSON.stringify({ totalSections: index.sections.length, estTotalTokens: index.estTotalTokens, sections: index.sections }, null, 2));
      return 0;
    }
    io.stdout(`GoodVibes documentation index (${index.sections.length} sections, ~${index.estTotalTokens} total tokens):`);
    for (const sec of index.sections) {
      const indent = sec.level === 2 ? '  ' : '';
      const tag = sec.normative ? '[normative]' : '[descriptive]';
      io.stdout(`${indent}${sec.id} — ${sec.heading} ${tag} (~${sec.estTokens} tok)`);
    }
    io.stdout('\nRun `goodvibes docs <topic> [--limit-tokens 4000]` to read a section.');
    return 0;
  }

  const matches = index.sections
    .map((sec) => ({ sec, score: scoreSection(sec, topic) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.sec.level - b.sec.level || a.sec.byteStart - b.sec.byteStart)
    .map((item) => item.sec);

  if (matches.length === 0) {
    return emitError(
      'topic_not_found',
      `No documentation section matched "${topic}". Run \`goodvibes docs --list\` to see available topics.`,
      1,
    );
  }

  const primary = matches[0]!;
  const maxBytes = limitTokens * 4;
  const sliceStart = Math.min(primary.byteEnd, primary.byteStart + offsetBytes);
  const requestedEnd = Math.min(primary.byteEnd, sliceStart + maxBytes);
  const { content, bytesRead } = readByteSlice(fullPath, sliceStart, requestedEnd, requestedEnd < primary.byteEnd);
  const sliceEnd = sliceStart + bytesRead;
  const remainingBytes = Math.max(0, primary.byteEnd - sliceEnd);
  const nextOffset = remainingBytes > 0 ? offsetBytes + bytesRead : null;
  const nextCommand = nextOffset !== null ? `goodvibes docs ${primary.id} --offset ${nextOffset} --limit-tokens ${limitTokens}` : null;

  if (jsonMode) {
    io.stdout(JSON.stringify({
      query: topic,
      section: primary,
      otherMatches: matches.slice(1, 6).map((s) => ({ id: s.id, heading: s.heading, estTokens: s.estTokens, normative: s.normative })),
      byteStart: sliceStart,
      byteEnd: sliceEnd,
      remainingBytes,
      next: nextCommand,
      content,
    }, null, 2));
    return 0;
  }

  const tag = primary.normative ? 'normative' : 'descriptive';
  io.stdout(`# [${primary.id}] ${primary.heading} (${tag}, ~${primary.estTokens} tok)`);
  io.stdout('');
  io.stdout(content);
  if (nextCommand) {
    io.stdout('');
    io.stdout(`--- truncated (${remainingBytes} bytes remaining). Next: ${nextCommand}`);
  }
  if (matches.length > 1) {
    io.stdout('');
    io.stdout(`Related sections: ${matches.slice(1, 6).map((s) => s.id).join(', ')}`);
  }
  return 0;
}
