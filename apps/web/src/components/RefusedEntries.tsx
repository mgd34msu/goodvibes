/** What GoodVibes refused, and what is not in its fields any more. It stays until the person has seen it. */
import { dismissRefused, useRefusedEntries } from '../lib/refused-entry.ts';
import { TypedText } from './TypedText.tsx';

export function RefusedEntries() {
  return useRefusedEntries().map((entry, i) => (
    <div key={i} className="gv-toast error gv-phone-answer" role="alert">
      <span>{entry.reason}</span>
      {entry.typed.length > 0 && <span>This was typed for it and is not in its fields any more:</span>}
      {entry.typed.map((one, j) => <TypedText key={j} {...one} />)}
      {entry.again.length > 0 && <span>To be typed again: {entry.again.join(', ')}</span>}
      <button type="button" className="gv-btn" onClick={() => dismissRefused(entry)}>Done</button>
    </div>
  ));
}
