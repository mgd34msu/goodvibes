import { findSessionCandidates } from '@goodvibes/engine/platform/platform/sessions';
import { exportToMarkdown, type ExportMessage, type ExportMetadata } from '@goodvibes/engine/platform/platform/export';
import { redactSensitiveData, redactStructuredData } from '@goodvibes/engine/platform/platform/utils';
import type { ContentPart } from '@goodvibes/engine/platform/platform/providers';
import type { ToolCall } from '@goodvibes/engine/platform/platform/types';
import { commandRefusal } from './command-confirmation.js';

/** The transcript forms every export command writes. */
export type TranscriptFormat = 'markdown' | 'text' | 'html';

const FORMAT_WORDS: Readonly<Record<string, TranscriptFormat>> = {
  markdown: 'markdown',
  md: 'markdown',
  text: 'text',
  txt: 'text',
  html: 'html',
  htm: 'html',
};

/** `markdown`/`md` or `text`/`txt` (any case); undefined for any other word. */
export function parseTranscriptFormat(word: string): TranscriptFormat | undefined {
  return Object.hasOwn(FORMAT_WORDS, word.toLowerCase()) ? FORMAT_WORDS[word.toLowerCase()] : undefined;
}

/**
 * One transcript renderer for `/session save-file`, `/session save-saved` and anything else
 * that writes a conversation out: markdown is the platform's `exportToMarkdown`
 * (tool calls, reasoning summaries, token totals), text is one `[ROLE]` block
 * per message with text in it.
 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderStandaloneHtmlTranscript(messages: readonly ExportMessage[], metadata: ExportMetadata): string {
  const title = escapeHtml(redactSensitiveData(metadata.title ?? metadata.sessionId ?? 'GoodVibes Session'));
  const subtitle = escapeHtml(
    redactSensitiveData(
      [metadata.model, metadata.sessionId, new Date().toISOString()]
        .filter(Boolean)
        .join(' · '),
    ),
  );
  const blocks = messages.map((msg) => {
    const role = escapeHtml(msg.role);
    const rawBodyText = typeof msg.content === 'string'
      ? msg.content
      : msg.content.map((part) => (part.type === 'text' ? part.text : `[image: ${part.mediaType}]`)).join('\n');
    const bodyText = redactSensitiveData(rawBodyText);
    const toolsHtml = msg.toolCalls?.length
      ? `<details class="tools"><summary>${msg.toolCalls.length} tool call(s)</summary><pre>${escapeHtml(JSON.stringify(redactStructuredData(msg.toolCalls), null, 2))}</pre></details>`
      : '';
    return `<article class="msg msg-${role}"><header>${role.toUpperCase()}</header><pre class="body">${escapeHtml(bodyText)}</pre>${toolsHtml}</article>`;
  }).join('\n');
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<title>${title}</title>`,
    '<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:900px;margin:2rem auto;padding:0 1rem;background:#0f1117;color:#e6edf3;line-height:1.5}header.top{border-bottom:1px solid #30363d;padding-bottom:1rem;margin-bottom:1.5rem}.sub{color:#8b949e;font-size:.9rem}.msg{border:1px solid #30363d;border-radius:8px;padding:1rem;margin:1rem 0;background:#161b22}.msg-user{border-left:4px solid #58a6ff}.msg-assistant{border-left:4px solid #3fb950}.msg-tool{border-left:4px solid #d29922}.msg header{font-size:.75rem;letter-spacing:.08em;color:#8b949e;margin-bottom:.5rem}pre.body{white-space:pre-wrap;word-break:break-word;margin:0;font-family:ui-monospace,SFMono-Regular,monospace;font-size:.9rem}details.tools{margin-top:.75rem;color:#8b949e}</style>',
    '</head>',
    '<body>',
    `<header class="top"><h1>${title}</h1><div class="sub">${subtitle}</div></header>`,
    blocks,
    '</body>',
    '</html>',
  ].join('\n');
}

export function formatTranscript<Message>(
  messages: readonly Message[],
  format: TranscriptFormat,
  view: {
    readonly markdown: (messages: readonly Message[]) => ExportMessage[];
    readonly text: (message: Message) => string;
    readonly role: (message: Message) => string;
  },
  metadata: ExportMetadata,
): string {
  if (format === 'markdown') return exportToMarkdown(view.markdown(messages), metadata);
  if (format === 'html') return renderStandaloneHtmlTranscript(view.markdown(messages), metadata);
  const lines: string[] = [];
  for (const message of messages) {
    const content = view.text(message);
    if (!content.trim()) continue;
    lines.push(`[${view.role(message).toUpperCase()}]`, content, '');
  }
  return lines.join('\n');
}

/** A stored conversation message (`toJSON().messages`, a saved session's `messages`) as the markdown exporter reads it. */
export function exportMessageFromRecord(message: Readonly<Record<string, unknown>>): ExportMessage {
  return {
    role: String(message['role'] ?? 'user') as ExportMessage['role'],
    content: Array.isArray(message['content']) ? (message['content'] as ContentPart[]) : String(message['content'] ?? ''),
    toolCalls: message['toolCalls'] as ToolCall[] | undefined,
    callId: message['callId'] as string | undefined,
    toolName: message['toolName'] as string | undefined,
    reasoningContent: message['reasoningContent'] as string | undefined,
    reasoningSummary: message['reasoningSummary'] as string | undefined,
    cancelled: message['cancelled'] as boolean | undefined,
    ...(message['usage'] !== undefined ? { usage: message['usage'] as NonNullable<ExportMessage['usage']> } : {}),
  };
}

/** The saved session a file is written for (`.` is this session), resolved against the saved list. */
export function resolveSessionExportRequest<Session extends { readonly name: string; readonly title: string }>(
  request: { readonly target: string; readonly format: TranscriptFormat },
  currentId: string,
  list: () => readonly Session[],
) {
  const { target, format } = request;
  const sessionId = target === '.' ? currentId : target;
  // The current session is matched by its exact id only: a prefix or title
  // match could pick another session's transcript for `.`.
  const sessions = list();
  const candidates = target === '.' ? sessions.filter((session) => session.name === sessionId) : findSessionCandidates(sessions, sessionId);
  if (candidates.length > 1) {
    throw commandRefusal(`Ambiguous session: ${sessionId}.`, `Use an exact ID: ${candidates.map((session) => session.name).join(', ')}`);
  }
  const found = candidates[0];
  return { target, format, sessionId, found };
}
