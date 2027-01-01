/** A code or key that is there only now: its text, its picture to scan where it has one, and the ways to copy and hide it. */
import { useEffect, useMemo } from 'react';
import { CODE_SHOWN_MS } from '@goodvibes/client-runtime';
import { safeCopyText } from '../lib/copy-text.ts';
import { useHoldPage } from '../lib/page-state.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { useStableCallback } from '../lib/use-paged-list.ts';

export function OneTimeSecret({ text, picture, onHide, onNotify }: {
  readonly text: string;
  /** As SVG. */
  readonly picture?: string | undefined;
  /** Comes by itself after five minutes, those on a tab that isn't shown included. */
  readonly onHide: () => void;
  readonly onNotify: Notify;
}) {
  const hide = useStableCallback(onHide);
  // The page that is loaded for a new version doesn't have it any more
  useHoldPage(() => true);
  const until = useMemo(() => Date.now() + CODE_SHOWN_MS, [text]);
  useEffect(() => {
    const timer = setTimeout(hide, Math.max(0, until - Date.now()));
    return () => clearTimeout(timer);
  }, [until, hide]);

  const copy = async (): Promise<void> => {
    const isCopied = await safeCopyText(text);
    onNotify(isCopied ? 'Copied.' : "This browser didn't copy it. Select it and copy it by hand.", isCopied ? 'success' : 'error');
  };
  return (
    <div className="gv-dest-stack" style={{ gap: 6 }}>
      {picture && (
        <img
          src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(picture)}`}
          alt="The code as a picture to scan"
          style={{ width: 180, height: 180, borderRadius: 8, background: '#fff', padding: 6, alignSelf: 'center' }}
        />
      )}
      <pre className="gv-code" style={{ fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{text}</pre>
      <div className="gv-row">
        <button type="button" className="gv-btn" onClick={() => void copy()}>Copy</button>
        <button type="button" className="gv-btn" onClick={() => onHide()}>Hide it</button>
      </div>
    </div>
  );
}
