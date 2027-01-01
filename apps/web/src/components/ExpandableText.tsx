import { firstChars } from '@goodvibes/contracts';
import { usePlaceState } from '../lib/page-state.ts';

/** The beginning of a text that stands in a row, and the whole text at the press of a button when there is more. */
export function ExpandableText({ id, text, chars }: {
  /** What it is a text of. No other text of the page has the same. */
  readonly id: string;
  readonly text: string;
  readonly chars: number;
}) {
  const [isWhole, setIsWhole] = usePlaceState(`text ${id}`, false);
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
