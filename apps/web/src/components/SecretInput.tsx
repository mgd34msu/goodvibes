import type { ClipboardEvent, InputHTMLAttributes, Ref } from 'react';
import { pastedSecret } from '@goodvibes/contracts';

/** A field of one line loses every line break. So each one is in there as this character, a dot like all the others. */
const BREAK = '\u2028';
const shown = (text: string): string => text.replaceAll('\n', BREAK);
const meant = (text: string): string => text.replaceAll(BREAK, '\n');

export interface SecretInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'onChange' | 'onPaste'> {
  readonly ref?: Ref<HTMLInputElement> | undefined;
  readonly value: string;
  readonly onText: (text: string) => void;
  /** The value can be read while it is typed. */
  readonly isShown?: boolean | undefined;
}

/** A field for a secret. A pasted one of several lines, such as a private key, keeps them. */
export function SecretInput({ value, onText, isShown, ...rest }: SecretInputProps) {
  const paste = (event: ClipboardEvent<HTMLInputElement>): void => {
    const pasted = event.clipboardData.getData('text');
    if (!/[\r\n]/.test(pasted)) return;
    event.preventDefault();
    const field = event.currentTarget;
    const before = field.value.slice(0, field.selectionStart ?? field.value.length);
    const after = field.value.slice(field.selectionEnd ?? field.value.length);
    onText(meant(before) + pastedSecret(pasted) + meant(after));
  };
  return (
    <input {...rest} type={isShown ? 'text' : 'password'} value={shown(value)} onChange={(event) => onText(meant(event.target.value))} onPaste={paste} />
  );
}
