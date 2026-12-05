import { randomUUID } from 'node:crypto';
import { mkdirSync, existsSync, statSync } from 'node:fs';
import { chmod, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { exportToHTML, type ExportMessage } from '@goodvibes/engine/platform/platform/export';
import { redactSensitiveDataAsync } from '@goodvibes/engine/platform/platform/utils';
import type { ShellPathService } from '@goodvibes/engine/platform/platform/runtime/shell';
import type { CommandActionContext } from './command-actions/types.js';
import { commandRefusal } from './command-confirmation.js';
import { readRefusal } from '@goodvibes/engine/errors';
import { formatTranscript, type TranscriptFormat } from './session-export-format.js';
interface ContentContext extends CommandActionContext {
  readonly session: {
    readonly runtime: { readonly model: string; readonly provider: string; readonly sessionId: string };
    readonly conversationManager: {
      title: string;
      getLastUserMessage(): string | null | undefined;
      undo(): boolean;
      branchState?(): { readonly branches: Readonly<Record<string, readonly object[]>>; readonly currentBranch: string };
    };
  };
  print(message: string): void;
  renderRequest(): void;
  readonly submitInput?: ((message: string) => void) | undefined;
  /** Resends a message exactly as it was sent, without the composer's grammar. */
  readonly submitTurn?: ((message: string) => void) | undefined;
}
export function createSessionContentCommands<Context extends ContentContext, Message>(policy: {
  readonly paths: (context: Context) => Pick<ShellPathService, 'resolveWorkspacePath' | 'isWithinWorkingDirectory'>;
  readonly capture: (context: Context) => readonly Message[];
  readonly markdown: (messages: readonly Message[]) => ExportMessage[];
  readonly text: (message: Message) => string;
  readonly role: (message: Message) => string;
  readonly invalidPath: string;
  readonly exported: (count: number, path: string) => string;
  readonly failed: (action: string, error: unknown) => string;
  /**
   * Redacts the transcript before it becomes a file. Defaults to the platform's
   * export redactor; a product passes its own when it needs to bind the
   * redaction to its own cancellation and source-lifetime checks.
   */
  readonly redact?: ((text: string, context: Context) => Promise<string>) | undefined;
}) {
  /**
   * Write this conversation to a file inside the working directory, redacted
   * like every export (a failed redaction writes nothing). With no path, a new
   * timestamped file. The command asks first when the file is already there.
   */
  async function exportConversation(ctx: Context, input: { readonly format: TranscriptFormat; readonly path: string }): Promise<string> {
    const shellPaths = policy.paths(ctx);
    const format = input.format;
    const ext = format === 'markdown' ? '.md' : format === 'html' ? '.html' : '.txt';
    const outPath = input.path || './conversation-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + ext;
    const resolvedPath = shellPaths.resolveWorkspacePath(outPath);
    if (!shellPaths.isWithinWorkingDirectory(resolvedPath)) throw commandRefusal(policy.invalidPath);
    try {
      const messages = policy.capture(ctx);
      const metadata = {
        model: ctx.session.runtime.model,
        provider: ctx.session.runtime.provider,
        sessionId: ctx.session.runtime.sessionId,
        title: ctx.session.conversationManager.title || undefined,
      };
      let fileContent: string;
      if (format === 'html') {
        const exportMessages = policy.markdown(messages);
        if (policy.redact) {
          const customRedact = policy.redact;
          let redactedAny = false;
          const redactText = async (text: string): Promise<string> => {
            redactedAny = true;
            return customRedact(text, ctx);
          };
          const redactLeafStrings = async (value: unknown): Promise<unknown> => {
            if (typeof value === 'string') return redactText(value);
            if (Array.isArray(value)) return Promise.all(value.map((item) => redactLeafStrings(item)));
            if (value !== null && typeof value === 'object') {
              const out: Record<string, unknown> = {};
              for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
                const redKey = await redactText(k);
                out[redKey] = await redactLeafStrings(v);
              }
              return out;
            }
            return value;
          };
          const redactedMetadata = {
            ...(metadata.model !== undefined ? { model: await redactText(metadata.model) } : {}),
            ...(metadata.provider !== undefined ? { provider: await redactText(metadata.provider) } : {}),
            ...(metadata.sessionId !== undefined ? { sessionId: await redactText(metadata.sessionId) } : {}),
            ...(metadata.title !== undefined ? { title: await redactText(metadata.title) } : {}),
          };
          const preRedacted = await Promise.all(
            exportMessages.map(async (m) => ({
              ...m,
              content: typeof m.content === 'string'
                ? await redactText(m.content)
                : await Promise.all(
                    m.content.map(async (part) => (
                      part.type === 'text'
                        ? { ...part, text: await redactText(part.text) }
                        : part
                    )),
                  ),
              ...(m.reasoningSummary !== undefined ? { reasoningSummary: await redactText(m.reasoningSummary) } : {}),
              ...(m.reasoningContent !== undefined ? { reasoningContent: await redactText(m.reasoningContent) } : {}),
              ...(m.toolName !== undefined ? { toolName: await redactText(m.toolName) } : {}),
              ...(m.callId !== undefined ? { callId: await redactText(m.callId) } : {}),
              ...(m.toolCalls !== undefined
                ? {
                    toolCalls: await Promise.all(
                      m.toolCalls.map(async (tc) => ({
                        ...tc,
                        name: await redactText(tc.name),
                        arguments: (await redactLeafStrings(tc.arguments)) as Record<string, unknown>,
                      })),
                    ),
                  }
                : {}),
            })),
          );
          // Guarantee custom policy.redact runs at least once (e.g. for empty or image-only transcripts
          // with no metadata) so any cancellation/source-lifetime guard bound to policy.redact always executes.
          if (!redactedAny) {
            await redactText('');
          }
          fileContent = await exportToHTML(preRedacted, redactedMetadata, { redact: true });
        } else {
          // Built-in exportToHTML redaction strips binary attachments and runs structured + text redaction before HTML escaping.
          fileContent = await exportToHTML(exportMessages, metadata, { redact: true });
        }
      } else {
        fileContent = formatTranscript(messages, format, policy, metadata);
        fileContent = await (policy.redact ? policy.redact(fileContent, ctx) : redactSensitiveDataAsync(fileContent, { purpose: 'export' }));
      }
      const dir = dirname(resolvedPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      const tmpPath = `${resolvedPath}.${randomUUID()}.tmp`;
      let tmpCreated = false;
      try {
        await writeFile(tmpPath, fileContent, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
        tmpCreated = true;
        await chmod(tmpPath, 0o600);
        await rename(tmpPath, resolvedPath);
      } catch (writeErr) {
        if (tmpCreated) {
          await unlink(tmpPath).catch(() => {});
        }
        throw writeErr;
      }
      return policy.exported(messages.length, resolvedPath);
    } catch (error) {
      if (readRefusal(error)) throw error;
      throw commandRefusal(policy.failed('export conversation', error));
    }
  }
  /** Whether an export to `path` would replace a file that is there. */
  function exportReplaces(ctx: Context, path: string): boolean {
    if (!path) return false;
    try { return statSync(policy.paths(ctx).resolveWorkspacePath(path)).isFile(); } catch { return false; }
  }
  return { exportConversation, exportReplaces };
}
