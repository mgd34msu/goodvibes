/**
 * Whole numbers over 2^53 (long ids, for example) lose their last digits as JavaScript numbers. Here they stay raw JSON
 * numbers, which `JSON.stringify` writes out digit by digit as they came.
 */
const rawJson: unknown = Reflect.get(JSON, 'rawJSON');
const isRawJson: unknown = Reflect.get(JSON, 'isRawJSON');

export function isLongNumber(value: unknown): boolean {
  return typeof isRawJson === 'function' && isRawJson(value) === true;
}

/** `JSON.parse`, with whole numbers over 2^53 kept exactly. */
export function parseJsonExactly(text: string): unknown {
  if (typeof rawJson !== 'function' || !/\d{16}/.test(text)) return JSON.parse(text);
  return JSON.parse(text, (_key: string, value: unknown, context?: { readonly source?: string }): unknown => (
    typeof value === 'number' && !Number.isSafeInteger(value) && context?.source !== undefined && /^-?\d+$/.test(context.source)
      ? rawJson(context.source)
      : value
  ));
}
