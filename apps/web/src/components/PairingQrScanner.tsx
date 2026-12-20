import { useEffect, useRef, useState } from 'react';
import { Camera, X } from 'lucide-react';
import { isTopmostModal, renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import {
  detectQrFromVideoFrame,
  parsePairingPayloadDetailed,
  type ParsedPairingPayload,
} from '../lib/pairing-qr.ts';

export interface PairingQrSessionOptions {
  readonly isSecureContext: boolean;
  readonly getUserMedia?: ((constraints: MediaStreamConstraints) => Promise<MediaStream>) | undefined;
  readonly getVideo: () => HTMLVideoElement | null;
  readonly getCanvas: () => HTMLCanvasElement | null;
  readonly onError: (msg: string | null) => void;
  readonly onStatus: (msg: string) => void;
  readonly onDetected: (payload: ParsedPairingPayload) => void;
  readonly detectFrame?: (video: HTMLVideoElement, canvas: HTMLCanvasElement) => Promise<string | null>;
}

export function startPairingQrSession(opts: PairingQrSessionOptions): {
  readonly done: Promise<void>;
  readonly cleanup: () => void;
} {
  let active = true;
  let stream: MediaStream | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const detectFrame = opts.detectFrame ?? detectQrFromVideoFrame;

  const cleanup = (): void => {
    active = false;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (stream) {
      for (const track of stream.getTracks()) {
        try { track.stop(); } catch { /* ignore */ }
      }
      stream = null;
    }
    const video = opts.getVideo();
    if (video) {
      video.srcObject = null;
    }
  };

  const start = async (): Promise<void> => {
    opts.onError(null);
    if (!opts.isSecureContext) {
      opts.onError('Camera QR scanning requires HTTPS or localhost (secure context). Paste the pairing code instead.');
      return;
    }
    if (!opts.getUserMedia) {
      opts.onError('Camera API is unavailable in this browser.');
      return;
    }
    try {
      stream = await opts.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      if (!active) {
        cleanup();
        return;
      }
      const video = opts.getVideo();
      if (!video) {
        // Always stop camera tracks if video ref is unavailable to avoid leaving camera LED active
        cleanup();
        return;
      }
      video.srcObject = stream;
      await video.play();
      if (!active) {
        cleanup();
        return;
      }
      opts.onStatus('Point camera at the GoodVibes pairing QR code…');

      const scanLoop = async (): Promise<void> => {
        const currentVideo = opts.getVideo();
        const currentCanvas = opts.getCanvas();
        if (!active || !currentVideo || !currentCanvas) {
          cleanup();
          return;
        }
        try {
          const raw = await detectFrame(currentVideo, currentCanvas);
          if (raw && active) {
            const parsed = parsePairingPayloadDetailed(raw);
            if (parsed.ok) {
              cleanup();
              opts.onDetected(parsed.payload);
              return;
            }
            opts.onStatus(parsed.error);
          }
        } catch {
          // Keep scanning on transient frame errors
        }
        if (active) {
          timer = setTimeout(() => void scanLoop(), 220);
        }
      };
      timer = setTimeout(() => void scanLoop(), 250);
    } catch (err) {
      const wasActive = active;
      cleanup();
      if (wasActive) {
        opts.onError(err instanceof Error ? err.message : 'Unable to access camera');
      }
    }
  };

  return { done: start(), cleanup };
}

export function PairingQrScanner(props: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onDetected: (payload: ParsedPairingPayload) => void;
}) {
  const { open, onClose, onDetected } = props;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const onDetectedRef = useRef(onDetected);
  onDetectedRef.current = onDetected;
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState('Starting camera…');
  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap({ open, backdropRef, dialogRef, portalTarget, layer: 'default' });

  // Escape key dismissal (capture phase so keypress does not bubble to App.tsx)
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        if (e.defaultPrevented || !isTopmostModal(dialogRef.current)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) {
      setError(null);
      setStatus('Starting camera…');
      return undefined;
    }
    setError(null);
    setStatus('Starting camera…');
    const session = startPairingQrSession({
      isSecureContext: typeof window === 'undefined' ? true : Boolean(window.isSecureContext),
      getUserMedia: navigator.mediaDevices?.getUserMedia
        ? (constraints) => navigator.mediaDevices.getUserMedia(constraints)
        : undefined,
      getVideo: () => videoRef.current,
      getCanvas: () => canvasRef.current,
      onError: setError,
      onStatus: setStatus,
      onDetected: (payload) => onDetectedRef.current(payload),
    });
    return session.cleanup;
  }, [open]);

  if (!open) return null;

  const modal = (
    <div ref={backdropRef} className="gv-modal-backdrop" onClick={onClose}>
      <div ref={dialogRef} tabIndex={-1} className="gv-modal" role="dialog" aria-modal="true" aria-label="Scan Pairing QR Code" onClick={(e) => e.stopPropagation()}>
        <div className="gv-row-between">
          <h3><Camera size={16} /> Scan Pairing QR</h3>
          <button type="button" className="gv-icon-btn" aria-label="Close scanner" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        {error && <div className="gv-banner-warn">{error}</div>}
        <div className="gv-qr-viewport" style={error ? { display: 'none' } : undefined}>
          <video ref={videoRef} playsInline muted />
          <div className="gv-qr-reticle" aria-hidden="true" />
        </div>
        {!error && <div className="gv-muted" style={{ fontSize: 12 }}>{status}</div>}
        <canvas ref={canvasRef} style={{ display: 'none' }} />
      </div>
    </div>
  );
  return renderInModalPortal(modal, portalTarget);
}
