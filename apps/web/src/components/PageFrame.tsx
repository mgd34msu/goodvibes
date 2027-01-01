/** A page of a plugin or of an MCP server, kept apart from the web app, in which its own scripts run. */
import { useContext, useEffect, useInsertionEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { getAppBasePath } from '../lib/desktop-bridge.ts';
import { FramesOpen } from '../lib/plugin-frames.ts';

export interface PageFrameProps {
  /** The page as `hardenSandboxedSrcDocHtml` gives it. */
  readonly html: string;
  readonly title: string;
  readonly frameRef?: RefObject<HTMLIFrameElement | null> | undefined;
  /** Called once, when the page is there. */
  readonly onLoad?: (() => void) | undefined;
  /** Called when the frame has gone somewhere else. A link to a mark in the page is not that. */
  readonly onLeft: () => void;
  readonly className?: string | undefined;
  readonly style?: CSSProperties | undefined;
  readonly panelId?: string | undefined;
}

const SANDBOX = 'allow-scripts';

/**
 * The page is shown in `public/frame.htm`, which has a rule of its own. When this browser keeps that file, it comes from
 * the service worker, so that it is there without a direct connection too. A frame with the `sandbox` attribute never
 * gets anything from a service worker, so the worker sends the same restriction along with the file, and the attribute is
 * set before the page goes in. A worker that is about to be replaced doesn't know the file yet.
 */
async function isFramePageKept(url: string): Promise<boolean> {
  try {
    if (!navigator.serviceWorker?.controller) return false;
    const registration = await navigator.serviceWorker.getRegistration();
    return Boolean(registration && !registration.installing && !registration.waiting && await caches.match(url));
  } catch {
    return false;
  }
}

function Frame({ html, title, frameRef, onLoad, onLeft, className, style, panelId }: PageFrameProps) {
  const [isKept, setIsKept] = useState<boolean | null>(null);
  const ownRef = useRef<HTMLIFrameElement | null>(null);
  const loads = useRef(0);
  const left = useRef(onLeft);
  left.current = onLeft;
  const url = `${getAppBasePath()}/frame.htm`;

  useEffect(() => {
    let isGone = false;
    // Another answer once its tab is opened again would load the page anew
    void isFramePageKept(url).then((kept) => { if (!isGone) setIsKept((before) => before ?? kept); });
    return () => { isGone = true; };
  }, [url]);

  // The page stays while another tab is shown and says only once that it is there, so this goes on meanwhile, unlike the other effects
  useInsertionEffect(() => {
    if (isKept === null) return undefined;
    let port: MessagePort | undefined;
    const onMessage = (event: MessageEvent): void => {
      const frame = ownRef.current;
      if (port || !frame?.contentWindow || event.source !== frame.contentWindow) return;
      const said: unknown = event.data;
      if (typeof said !== 'object' || said === null || !('framePageReady' in said)) return;
      if (event.origin !== 'null') {
        loads.current = 0;
        setIsKept(false);
        return;
      }
      const channel = new MessageChannel();
      port = channel.port1;
      // The page is left as well when the frame is taken away. The port is closed before that.
      port.onmessage = () => left.current();
      frame.setAttribute('sandbox', SANDBOX);
      frame.contentWindow.postMessage({ framePage: html }, '*', [channel.port2]);
    };
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      port?.close();
    };
  }, [html, isKept]);

  if (isKept === null) return null;
  return (
    <iframe
      key={isKept ? 'kept' : 'fetched'}
      ref={(frame) => {
        // There is none while another tab is shown, but the page is still there
        if (!frame) return;
        ownRef.current = frame;
        if (frameRef) frameRef.current = frame;
      }}
      title={title}
      data-plugin-panel-iframe={panelId}
      {...(isKept ? {} : { sandbox: SANDBOX })}
      src={url}
      referrerPolicy="no-referrer"
      onLoad={() => {
        // The first is the empty page, the second the one that was put into it.
        loads.current += 1;
        if (loads.current === 2) onLoad?.();
      }}
      className={className}
      style={style}
    />
  );
}

export function PageFrame(props: PageFrameProps) {
  return useContext(FramesOpen) ? <Frame key={props.html} {...props} /> : null;
}
