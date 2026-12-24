import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { diffOutput, diffText, MAX_TOOL_OUTPUT_KEPT_CHARS, type ToolOutput } from '@goodvibes/contracts';
import { displayPath, redactLocalText } from '@goodvibes/driver-core';
import { extractAcpPlainText } from './protocol.ts';

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
}

/** What is known of a tool call so far. An ACP update only repeats the fields that changed. */
export interface AcpToolCallState {
  readonly title: string;
  readonly kind: string;
  readonly startedAt: number;
  readonly content: unknown;
  readonly rawOutput: unknown;
}

export function mergeAcpToolCall(prev: AcpToolCallState | undefined, update: Record<string, unknown>): AcpToolCallState {
  const title = typeof update['title'] === 'string' ? update['title'].trim() : '';
  return {
    title: title ? redactLocalText(title).slice(0, 200) : prev?.title ?? 'Tool activity',
    kind: typeof update['kind'] === 'string' && update['kind'] ? update['kind'] : prev?.kind ?? 'tool',
    startedAt: prev?.startedAt ?? Date.now(),
    content: update['content'] ?? prev?.content,
    rawOutput: update['rawOutput'] ?? prev?.rawOutput,
  };
}

const MAX_LOCATE_BYTES = 2 * 1024 * 1024;

/** Some agents send only the part of the file they changed: the line it starts at, once written. */
function startLine(path: string, text: string, cwd: string): number {
  const full = resolve(cwd, path);
  if (!text || isAbsolute(displayPath(full, cwd))) return 1;
  try {
    const stat = statSync(full);
    if (!stat.isFile() || stat.size > MAX_LOCATE_BYTES) return 1;
    const written = readFileSync(full, 'utf8');
    const at = written.indexOf(text);
    return at > 0 ? written.slice(0, at).split('\n').length : 1;
  } catch {
    return 1;
  }
}

/** What a finished call gave back: the lines its edits changed, or its text. */
export function acpToolOutput(call: AcpToolCallState, cwd: string): ToolOutput | undefined {
  const files = (Array.isArray(call.content) ? call.content : []).flatMap((entry) => {
    const c = asRecord(entry);
    if (c?.['type'] !== 'diff' || typeof c['path'] !== 'string' || typeof c['newText'] !== 'string') return [];
    const before = typeof c['oldText'] === 'string' ? c['oldText'] : '';
    return [{
      path: displayPath(c['path'], cwd),
      hunks: diffText(before, c['newText'], before ? startLine(c['path'], c['newText'], cwd) : 1),
    }];
  });
  const changed = diffOutput(files);
  if (changed) return changed;
  const text = extractAcpPlainText(call.content, MAX_TOOL_OUTPUT_KEPT_CHARS) || extractAcpPlainText(call.rawOutput, MAX_TOOL_OUTPUT_KEPT_CHARS);
  return text ? { kind: 'text', text } : undefined;
}
