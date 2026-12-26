import { useState } from 'react';
import { firstChars } from '@goodvibes/contracts';

/** The beginning of a text that stands in a row, and the whole text at the press of a button when there is more. */
export function LongText({ text, chars }: { readonly text: string; readonly chars: number }) {
  const [isWhole, setIsWhole] = useState(false);
  if (text.length <= chars) return <>{text}</>;
  return (
    <>
      {isWhole ? text : `${firstChars(text, chars).trimEnd()}…`}{' '}
      <button type="button" className="gv-btn" style={{ padding: '0 6px', fontSize: 11 }} aria-expanded={isWhole} onClick={() => setIsWhole(!isWhole)}>
        {isWhole ? 'Show less' : 'Show all'}
      </button>
    </>
  );
}
