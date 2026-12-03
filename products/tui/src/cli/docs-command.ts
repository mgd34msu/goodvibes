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

function readByteSlice(filePath: string, start: number, end: number): string {
  const len = Math.max(0, end - start);
  if (len === 0) return '';
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(len);
    const read = readSync(fd, buf, 0, len, start);
    return buf.subarray(0, read).toString('utf8');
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
  let jsonMode = false;
  let limitTokens = 4000;
  let offsetBytes = 0;
  const topicParts: string[] = [];

  for (let i = 0; i < io.args.length; i++) {
    const arg = io.args[i]!;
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
    if (arg === '--limit-tokens' && io.args[i + 1]) {
      const parsed = Number(io.args[++i]);
      if (Number.isFinite(parsed) && parsed > 0) limitTokens = Math.max(200, Math.floor(parsed));
      continue;
    }
    if (arg === '--offset' && io.args[i + 1]) {
      const parsed = Number(io.args[++i]);
      if (Number.isFinite(parsed) && parsed >= 0) offsetBytes = Math.floor(parsed);
      continue;
    }
    if (!arg.startsWith('-')) topicParts.push(arg);
  }

  const docsDir = locateDocsDir(io.cwd, io.docsDir);
  if (!docsDir) {
    io.stderr('Could not find docs/llms-index.json and docs/llms-full.txt in this workspace. Run `bun run llms:generate` from a GoodVibes checkout.');
    return 1;
  }

  const index = JSON.parse(readFileSync(join(docsDir, 'llms-index.json'), 'utf8')) as LlmsHeadingIndex;
  const fullPath = join(docsDir, 'llms-full.txt');
  const topic = topicParts.join(' ').trim();
  const tinyPath = join(docsDir, 'llms-tiny.txt');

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
    io.stderr(`No documentation section matched "${topic}". Run \`goodvibes docs --list\` to see available topics.`);
    return 1;
  }

  const primary = matches[0]!;
  const maxBytes = limitTokens * 4;
  const sliceStart = Math.min(primary.byteEnd, primary.byteStart + offsetBytes);
  const sliceEnd = Math.min(primary.byteEnd, sliceStart + maxBytes);
  const content = readByteSlice(fullPath, sliceStart, sliceEnd);
  const remainingBytes = Math.max(0, primary.byteEnd - sliceEnd);
  const nextOffset = remainingBytes > 0 ? offsetBytes + (sliceEnd - sliceStart) : null;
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
