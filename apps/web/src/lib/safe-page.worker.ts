/** Makes one page safe to show, in a thread of its own. See `safe-page.ts`. */
import { SandboxedHtmlHardeningError, hardenSandboxedSrcDocHtml, type HardenSandboxedSrcDocOptions } from './sandbox-html-csp.ts';

export interface UnsafePage {
  readonly html: string;
  readonly options: HardenSandboxedSrcDocOptions;
}

export type SafePageAnswer = { readonly html: string } | { readonly refusal: string; readonly isUnsafe: boolean };

self.addEventListener('message', ({ data }: MessageEvent<UnsafePage>) => {
  let answer: SafePageAnswer;
  try {
    answer = { html: hardenSandboxedSrcDocHtml(data.html, data.options) };
  } catch (err) {
    answer = { refusal: err instanceof Error ? err.message : String(err), isUnsafe: err instanceof SandboxedHtmlHardeningError };
  }
  self.postMessage(answer);
});
