/** What `settings.set` gives. With a note, another value counts than the one that was asked for. */
export interface StoredSetting { readonly value?: unknown; readonly note?: string | undefined }

/** What is said once a setting was stored. */
export const storedSettingLine = (key: string, { value, note }: StoredSetting): string =>
  (note === undefined ? `${key} is changed.` : `${key} is ${String(value)} now. ${note}`);
