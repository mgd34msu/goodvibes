/** Reading what Muse says, field by field. */

export type Json = Readonly<Record<string, unknown>>;

export const record = (value: unknown): Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
export const records = (value: unknown): readonly Json[] => (Array.isArray(value) ? value.map(record) : []);
/** The first of these that says something. */
export const words = (...values: readonly unknown[]): string | undefined =>
  values.find((value): value is string => typeof value === 'string' && value.trim() !== '')?.trim();
export const time = (value: unknown): number | undefined => {
  const at = typeof value === 'number' ? value : Date.parse(String(value ?? ''));
  return Number.isFinite(at) && at > 0 ? at : undefined;
};

/** A thought. Muse gives it in parts, or whole where the provider does. */
export function thoughtOf({ summary, text, truncated }: Json): string {
  const thought = (Array.isArray(summary) ? summary : [summary]).flatMap((part) => words(part, record(part)['text']) ?? []).join('\n\n')
    || (words(text) ?? '');
  return thought && truncated === true ? `${thought}\n\nMuse cut this thought off here.` : thought;
}
