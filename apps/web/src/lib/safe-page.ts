import type { SafePageAnswer, UnsafePage } from './safe-page.worker.ts';
import { SandboxedHtmlHardeningError, hardenSandboxedSrcDocHtml } from './sandbox-html-csp.ts';

/** Up to this a page is done before another thread has started. */
const MAX_CHARS_HERE = 50_000;

/**
 * Makes a page of a preview, of any size, safe to show. A large one takes seconds, and the web app would stand still
 * for as long, so that is done beside it.
 */
export async function makePageSafe(html: string, signal?: AbortSignal): Promise<string> {
  const page: UnsafePage = { html, options: { allowForms: true, maxBytes: Number.POSITIVE_INFINITY } };
  if (html.length <= MAX_CHARS_HERE) return hardenSandboxedSrcDocHtml(html, page.options);
  const worker = new Worker(new URL('./safe-page.worker.ts', import.meta.url), { type: 'module' });
  try {
    const answer = await new Promise<SafePageAnswer | 'no thread'>((resolve, reject) => {
      worker.addEventListener('message', (event: MessageEvent<SafePageAnswer>) => resolve(event.data));
      // Its file can't be loaded, for example without a connection.
      worker.addEventListener('error', () => resolve('no thread'));
      signal?.addEventListener('abort', () => reject(new Error('The page is no longer wanted.')), { once: true });
      worker.postMessage(page);
    });
    if (answer === 'no thread') return hardenSandboxedSrcDocHtml(html, page.options);
    if ('html' in answer) return answer.html;
    throw answer.isUnsafe ? new SandboxedHtmlHardeningError(answer.refusal) : new Error(answer.refusal);
  } finally {
    worker.terminate();
  }
}
