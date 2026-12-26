import { typedSecret } from '@goodvibes/contracts';

/** What a service outside needs to let GoodVibes in, as a form asks for it. */
export interface AccessField {
  readonly key: string;
  readonly label: string;
  /** What is typed is not shown, and never handed out again. */
  readonly isSecret?: boolean | undefined;
  readonly help?: string | undefined;
}

/** What was typed, without the fields that are empty: those stay as they are saved. */
export function filledIn(typed: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(typed).flatMap(([key, text]) => {
    const value = typedSecret(text);
    return value ? [[key, value]] : [];
  }));
}
