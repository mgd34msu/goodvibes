import { useEffect, useState } from 'react';
import { fileSizeText } from '@goodvibes/contracts';
import { Square } from 'lucide-react';
import { aboutToChange } from '../lib/click-place.ts';
import type { FilesOnTheWay, Sending } from '../lib/drafts.ts';

/** Most have arrived before anybody could read that. */
const SHOWN_AFTER_MS = 500;

const wordsOf = ({ text, files }: Sending): string => [text.trim(), ...files.map(({ name }) => name)].filter(Boolean).join(', ');

/** The messages that were sent off and haven't arrived yet, above the box they were written in. */
export function MessagesOnTheWay({ sending, files }: {
  readonly sending: readonly Sending[];
  readonly files: FilesOnTheWay | undefined;
}) {
  const [isLate, setIsLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      aboutToChange();
      setIsLate(true);
    }, SHOWN_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);
  const isShown = isLate || files !== undefined;
  const last = sending.at(-1);
  return (
    <>
      {/* Each message is read out once, and not again when it is its turn or a piece of a file has arrived. */}
      <div className="gv-read-out" role="status">{isShown && last && `Sending ${wordsOf(last)}`}</div>
      {isShown && (
        <div className="gv-on-the-way">
          {sending.map((one, i) => (
            <div key={one.id} className="gv-background-work">
              <span className="gv-truncate" title={wordsOf(one)}>{i === 0 ? 'Sending' : 'Next'}: {wordsOf(one)}</span>
              {i === 0 && files && (
                <button type="button" className="gv-btn" aria-label="Stop sending the files" title="Stop. The message comes back into the box." onClick={files.stop}>
                  <Square size={12} /> {Math.floor((files.sentBytes / files.totalBytes) * 100)}% of {fileSizeText(files.totalBytes)}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  );
}
