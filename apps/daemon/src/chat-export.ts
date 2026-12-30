/** Writes a chat out as Markdown or JSON, in steps: one can be many megabytes, and the service goes on with everything else. */
import { callIn, callWord, holdsOnlyStarted, type SessionDetailSnapshot } from '@goodvibes/contracts';
import { jsonOf } from '@goodvibes/contracts/long-json';

export function* chatAsMarkdown(
  { session, messages }: Pick<SessionDetailSnapshot, 'session' | 'messages'>,
  clean: (text: string) => Generator<void, string>,
): Generator<void, string> {
  const lines = [`# ${yield* clean(session.title)}`, ''];
  for (const m of messages) {
    if (holdsOnlyStarted(m)) continue;
    lines.push(`## ${m.isSummary ? 'SUMMARY FOR THE MODEL' : m.ownTurn ? 'THE PROGRAM BY ITSELF'
      : m.happened ? 'WHAT HAPPENED' : m.unasked ? 'THE ASSISTANT BY ITSELF' : m.role.toUpperCase()}`, '');
    if (m.thinking) lines.push('<details><summary>Thinking</summary>', '', yield* clean(m.thinking), '', '</details>', '');
    lines.push(yield* clean(m.content), '');
    for (const t of m.tools ?? []) lines.push(`- **${yield* clean(t.toolName)}** (${callWord(callIn(m, t).status, t.isCutOff ?? m.isCutOff)}): ${yield* clean(t.label)}`);
    if (m.tools?.length) lines.push('');
    yield;
  }
  return lines.join('\n');
}

/** What `JSON.stringify(detail, null, 2)` gives. */
export function* chatAsJson(detail: SessionDetailSnapshot): Generator<void, string> {
  let written = '';
  const write = function* (value: unknown, indent: string): Generator<void> {
    const json = jsonOf(value, 2);
    for (const piece of typeof json === 'string' ? [json] : json) {
      // Inside its texts JSON has no line breaks as such.
      written += piece.replaceAll('\n', `\n${indent}`);
      yield;
    }
  };
  for (const [key, value] of Object.entries(detail)) {
    if (value === undefined) continue;
    written += `${written ? ',' : '{'}\n  ${JSON.stringify(key)}: `;
    if (!Array.isArray(value) || value.length === 0) {
      yield* write(value, '  ');
      continue;
    }
    for (const [i, item] of value.entries()) {
      written += `${i > 0 ? ',' : '['}\n    `;
      yield* write(item, '    ');
    }
    written += '\n  ]';
  }
  return `${written}\n}`;
}
