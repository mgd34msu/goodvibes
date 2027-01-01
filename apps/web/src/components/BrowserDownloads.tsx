/** The files that the pages of a chat have downloaded, to save them on this device, delete them, or stop one that still comes. */
import { useRef, useState } from 'react';
import { Square, Trash2, X } from 'lucide-react';
import { fileSizeText } from '@goodvibes/contracts';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { BrowserDownload } from '@goodvibes/contracts/browser-view';
import { lookAt } from '../lib/browser-view-state.ts';
import { safeBase64UrlToUint8Array } from '../lib/file-bytes.ts';
import { saveFile } from '../lib/save-file.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { usePress } from '../lib/use-press-action.ts';
import '../styles/browser.css';

function saidOf({ name, sizeBytes, ofBytes, isArriving, problem }: BrowserDownload): string {
  if (isArriving) return `Downloading "${name}": ${fileSizeText(sizeBytes)} ${ofBytes === undefined ? 'so far' : `of ${fileSizeText(ofBytes)}`}`;
  return problem === undefined ? `Downloaded "${name}" (${fileSizeText(sizeBytes)})` : `"${name}" was not downloaded. ${problem}`;
}

export function BrowserDownloads({ client, chat, downloads, isOnlyLast = false, onNotify }: {
  readonly client: GoodVibesClient;
  /** Missing for the pages that no chat has opened. */
  readonly chat: string | undefined;
  /** The newest first. */
  readonly downloads: readonly BrowserDownload[];
  /** The others come with a press. */
  readonly isOnlyLast?: boolean | undefined;
  readonly onNotify: Notify;
}) {
  const [showsAll, setShowsAll] = useState(false);
  const [saved, setSaved] = useState<{ readonly id: string; readonly percent: number }>();
  const stopper = useRef<AbortController>(undefined);
  const saving = usePress(client, onNotify);
  const dropping = usePress(client, onNotify);

  const save = ({ id, name, sizeBytes }: BrowserDownload): void => saving.press(async (asking) => {
    const { signal } = stopper.current = new AbortController();
    setSaved({ id, percent: 0 });
    try {
      // The browser keeps them on the drive when they are many.
      const pieces: Blob[] = [];
      let bytes = 0;
      for await (const base64 of lookAt(client, chat).downloaded(asking, id, signal)) {
        const piece = new Blob([safeBase64UrlToUint8Array(base64) ?? new Uint8Array(0)]);
        pieces.push(piece);
        bytes += piece.size;
        setSaved({ id, percent: sizeBytes > 0 ? Math.floor((bytes / sizeBytes) * 100) : 100 });
      }
      await saveFile(name, new Blob(pieces), onNotify);
    } catch (err) {
      if (!signal.aborted) throw err;
    } finally {
      setSaved(undefined);
    }
  });

  return (
    <div className="gv-browser-downloads">
      {(isOnlyLast && !showsAll ? downloads.slice(0, 1) : downloads).map((file, i) => (
        <div key={file.id} className="gv-browser-who">
          <span role={file.isArriving ? undefined : 'status'}>{saidOf(file)}</span>
          <span className="gv-row">
            {saved?.id === file.id ? (
              <button type="button" className="gv-btn" onClick={() => stopper.current?.abort()}><Square size={12} /> Stop ({saved.percent}%)</button>
            ) : !file.isArriving && file.problem === undefined && (
              <button type="button" className="gv-btn" aria-label={`Save ${file.name}`} disabled={saving.isBusy} onClick={() => save(file)}>Save</button>
            )}
            <button
              type="button"
              className="gv-icon-btn"
              title={file.isArriving ? 'Stop the download' : file.problem === undefined ? 'Delete' : 'Remove'}
              aria-label={file.isArriving ? `Stop the download of ${file.name}` : file.problem === undefined ? `Delete ${file.name}` : `Remove ${file.name}`}
              disabled={dropping.isBusy || saved?.id === file.id}
              onClick={() => dropping.press((asking) => lookAt(client, chat).dropDownload(asking, file.id))}
            >
              {file.isArriving || file.problem !== undefined ? <X size={14} /> : <Trash2 size={13} />}
            </button>
            {i === 0 && isOnlyLast && downloads.length > 1 && (
              <button type="button" className="gv-btn" aria-expanded={showsAll} onClick={() => setShowsAll(!showsAll)}>{showsAll ? 'Show One' : `Show All ${downloads.length}`}</button>
            )}
          </span>
        </div>
      ))}
    </div>
  );
}
