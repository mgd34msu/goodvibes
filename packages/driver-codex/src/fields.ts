/** Reading what Codex sends, which can lack anything or have it in another form. */

export type Fields = Readonly<Record<string, unknown>>;

export const record = (value: unknown): Fields | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : undefined;

export const words = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

export const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
