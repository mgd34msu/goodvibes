/** A text that was typed and isn't in its field any more, to be copied from here. */
import { useState } from 'react';
import { safeCopyText } from '../lib/copy-text.ts';

export function RecoveredText({ label, text }: { readonly label: string; readonly text: string }) {
  const [said, setSaid] = useState('Copy');
  return (
    <div role="group" aria-label={label}>
      <div className="gv-row-between">
        <strong>{label}</strong>
        <button type="button" className="gv-btn" onClick={() => void safeCopyText(text).then((isCopied) => setSaid(isCopied ? 'Copied' : 'Not copied'))}>{said}</button>
      </div>
      <pre className="gv-code" style={{ margin: 0, maxHeight: 140, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</pre>
    </div>
  );
}
