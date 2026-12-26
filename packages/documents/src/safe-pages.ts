/** Makes the pages of MCP servers and plugins safe to show. */
import { MAX_SANDBOXED_HTML_BYTES, SandboxedHtmlHardeningError, SandboxedHtmlTooLargeError } from '@goodvibes/client-runtime/sandbox-html';
import { inMediaWorker } from './media-worker.ts';
import { cleanedPage, type UnsafePage } from './page-cleaner.ts';

/** Up to this a page is done sooner than the other process has it. */
const MAX_CHARS_HERE = 50_000;

/**
 * The page as it may be shown. A large one takes seconds and much memory, so that is done in the process that also reads
 * pictures and PDFs, and GoodVibes goes on. Fails as soon as `signal` says stop.
 */
export async function pageMadeSafe(page: UnsafePage, signal?: AbortSignal): Promise<string> {
  const byteLength = Buffer.byteLength(page.html);
  if (byteLength > MAX_SANDBOXED_HTML_BYTES) throw new SandboxedHtmlTooLargeError(byteLength, MAX_SANDBOXED_HTML_BYTES);
  const cleaned = page.html.length <= MAX_CHARS_HERE ? cleanedPage(page) : await inMediaWorker('page', page, signal);
  if ('unsafe' in cleaned) throw new SandboxedHtmlHardeningError(cleaned.unsafe);
  return cleaned.html;
}
