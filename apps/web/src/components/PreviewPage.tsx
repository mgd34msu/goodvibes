/** A page of a dev server. It takes as long as the dev server takes. */
import { useState, type Ref } from 'react';

/**
 * From a dev server at an address of its own it keeps the rights of that address, without which it gets no module scripts
 * (Vite) and no storage. They reach nothing of the web app, which has another one.
 */
export function FramedPreview({ url, title, viewportMode, ref }: {
  readonly url: string;
  readonly title: string;
  readonly viewportMode: string;
  readonly ref?: Ref<HTMLIFrameElement> | undefined;
}) {
  const [isThere, setIsThere] = useState(false);
  const isApart = new URL(url).origin !== globalThis.location?.origin;
  return (
    <>
      {!isThere && <div className="gv-card gv-muted" role="status">Loading the page…</div>}
      <div className={`gv-preview-frame-wrap ${viewportMode}`}>
        <iframe
          ref={ref}
          title={title}
          src={url}
          sandbox={isApart ? 'allow-scripts allow-forms allow-same-origin' : 'allow-scripts allow-forms'}
          referrerPolicy="no-referrer"
          onLoad={() => setIsThere(true)}
          className="gv-preview-iframe"
        />
      </div>
    </>
  );
}
