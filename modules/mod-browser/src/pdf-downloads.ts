/**
 * The browser shows a PDF with a program of its own, and nothing of it can be read or found from outside. So one that the
 * agent opens is downloaded instead, and the agent reads the file.
 */

interface Header {
  readonly name: string;
  readonly value: string;
}

const isHeader = (each: unknown): each is Header => {
  const { name, value } = (each ?? {}) as { readonly name?: unknown; readonly value?: unknown };
  return typeof name === 'string' && typeof value === 'string';
};

/** What to go on with in place of the answer of `Fetch.requestPaused`, when that is a PDF to be shown. */
export function pdfAsDownload(answer: Record<string, unknown>): { readonly responseCode: number; readonly responseHeaders: readonly Header[] } | undefined {
  const { responseStatusCode, responseHeaders } = answer;
  if (responseStatusCode !== 200 || !Array.isArray(responseHeaders)) return undefined;
  const headers = responseHeaders.filter(isHeader);
  const isDisposition = ({ name }: Header): boolean => name.toLowerCase() === 'content-disposition';
  const type = headers.find(({ name }) => name.toLowerCase() === 'content-type')?.value;
  if (!type || !/^\s*application\/pdf\s*(?:;|$)/i.test(type)) return undefined;
  const shown = headers.find(isDisposition)?.value.trim() ?? '';
  if (/^attachment\b/i.test(shown)) return undefined;
  // The name of the file stands after it
  const rest = shown.replace(/^inline\b\s*;?\s*/i, '');
  return {
    responseCode: responseStatusCode,
    responseHeaders: [...headers.filter((each) => !isDisposition(each)), { name: 'Content-Disposition', value: rest ? `attachment; ${rest}` : 'attachment' }],
  };
}
