import { useEffect, useRef, useState } from 'react';
import { Camera, X } from 'lucide-react';
import {
  detectQrFromVideoFrame,
  parsePairingPayload,
  type ParsedPairingPayload,
} from '../lib/pairing-qr.ts';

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

  useEffect(() => {
    if (!open) return;
    let active = true;
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      active = false;
      if (timer) clearTimeout(timer);
      if (stream) {
        for (const track of stream.getTracks()) {
          try { track.stop(); } catch { /* ignore */ }
        }
        stream = null;
      }
      if (videoRef.current) {
        videoRef.current.srcObject = null;
      }
    };

    const start = async (): Promise<void> => {
      setError(null);
      if (typeof window !== 'undefined' && !window.isSecureContext) {
        setError('Camera QR scanning requires HTTPS or localhost (secure context). Paste the pairing code instead.');
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        setError('Camera API is unavailable in this browser.');
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        });
        if (!active) {
          cleanup();
          return;
        }
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        await video.play();
        setStatus('Point camera at the GoodVibes pairing QR code…');

        const scanLoop = async (): Promise<void> => {
          if (!active || !videoRef.current || !canvasRef.current) return;
          try {
            const raw = await detectQrFromVideoFrame(videoRef.current, canvasRef.current);
            if (raw && active) {
              const parsed = parsePairingPayload(raw);
              if (parsed) {
                cleanup();
                onDetectedRef.current(parsed);
                return;
              }
              setStatus('QR detected, but it is not a GoodVibes pairing code.');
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
        setError(err instanceof Error ? err.message : 'Unable to access camera');
      }
    };

    void start();
    return cleanup;
  }, [open]);

  if (!open) return null;

  return (
    <div className="gv-modal-backdrop" onClick={onClose}>
      <div className="gv-modal" role="dialog" aria-label="Scan Pairing QR Code" onClick={(e) => e.stopPropagation()}>
        <div className="gv-row-between">
          <h3><Camera size={16} /> Scan Pairing QR</h3>
          <button type="button" className="gv-icon-btn" aria-label="Close scanner" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        {error ? (
          <div className="gv-banner-warn">{error}</div>
        ) : (
          <>
            <div className="gv-qr-viewport">
              <video ref={videoRef} playsInline muted />
              <div className="gv-qr-reticle" aria-hidden="true" />
            </div>
            <div className="gv-muted" style={{ fontSize: 12 }}>{status}</div>
          </>
        )}
        <canvas ref={canvasRef} style={{ display: 'none' }} />
      </div>
    </div>
  );
}
