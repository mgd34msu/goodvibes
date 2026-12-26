import type { CSSProperties, ReactNode } from 'react';
import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Flame, Shield } from 'lucide-react';
import {
  AUTONOMY_LEVELS,
  AUTONOMY_LEVEL_SPECS,
  type AutonomyLevel,
} from '@goodvibes/contracts';
import { lazy } from '../lib/lazy-part.ts';

const ConfirmDialog = lazy(() =>
  import('./Overlays.tsx').then((m) => ({ default: m.ConfirmDialog })),
);

export function AutonomySlider(props: {
  readonly value: AutonomyLevel;
  readonly onChange: (level: AutonomyLevel) => void | Promise<void>;
  readonly variant: 'compact' | 'full';
  readonly disabled?: boolean | undefined;
  readonly hostEpoch?: string | number | undefined;
}): ReactNode {
  const [draftLevel, setDraftLevel] = useState<AutonomyLevel | null>(null);
  const [pendingYolo, setPendingYolo] = useState(false);
  const mountedRef = useRef(true);
  const dispatchEpochRef = useRef(0);
  const disabledRef = useRef(Boolean(props.disabled));
  disabledRef.current = Boolean(props.disabled);
  const inFlightRef = useRef(false);
  const inFlightTokenRef = useRef<number | null>(null);
  const reqTokenCounterRef = useRef(0);
  const queuedLevelRef = useRef<AutonomyLevel | null>(null);
  const onChangeRef = useRef(props.onChange);
  onChangeRef.current = props.onChange;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      dispatchEpochRef.current += 1;
      queuedLevelRef.current = null;
      inFlightRef.current = false;
      inFlightTokenRef.current = null;
    };
  }, []);

  useEffect(() => {
    dispatchEpochRef.current += 1;
    queuedLevelRef.current = null;
    inFlightRef.current = false;
    inFlightTokenRef.current = null;
    setDraftLevel(null);
    setPendingYolo(false);
  }, [props.hostEpoch]);

  // Clear local draft and pending YOLO dialog when authoritative server value catches up or slider disables
  useEffect(() => {
    setDraftLevel((prev) => (prev === props.value ? null : prev));
    if (props.value === 'yolo') {
      setPendingYolo(false);
    }
  }, [props.value]);

  useEffect(() => {
    if (props.disabled) {
      dispatchEpochRef.current += 1;
      inFlightRef.current = false;
      inFlightTokenRef.current = null;
      setPendingYolo(false);
      setDraftLevel(null);
      queuedLevelRef.current = null;
    }
  }, [props.disabled]);

  const displayedLevel = draftLevel ?? props.value;
  const index = Math.max(0, AUTONOMY_LEVELS.indexOf(displayedLevel));
  const spec = AUTONOMY_LEVEL_SPECS[index] ?? AUTONOMY_LEVEL_SPECS[2]!;
  const pct = `${(index / (AUTONOMY_LEVELS.length - 1)) * 100}%`;
  const isYolo = displayedLevel === 'yolo';

  const dispatchSerialized = useCallback((next: AutonomyLevel): void => {
    if (!mountedRef.current || disabledRef.current) return;
    if (inFlightRef.current) {
      queuedLevelRef.current = next;
      return;
    }
    const reqEpoch = dispatchEpochRef.current;
    const reqToken = ++reqTokenCounterRef.current;
    inFlightRef.current = true;
    inFlightTokenRef.current = reqToken;
    void Promise.resolve(onChangeRef.current(next))
      .catch(() => {})
      .finally(() => {
        if (inFlightTokenRef.current === reqToken) {
          inFlightRef.current = false;
          inFlightTokenRef.current = null;
        }
        if (!mountedRef.current || dispatchEpochRef.current !== reqEpoch) {
          return;
        }
        const queued = queuedLevelRef.current;
        queuedLevelRef.current = null;
        if (queued && queued !== next && mountedRef.current && !disabledRef.current && dispatchEpochRef.current === reqEpoch) {
          dispatchSerialized(queued);
        }
      });
  }, []);

  const commitLevel = useCallback(
    (next: AutonomyLevel): void => {
      setDraftLevel(null);
      if (props.disabled) return;
      const hasPendingTransition = inFlightRef.current || queuedLevelRef.current !== null;
      if (next === props.value && !hasPendingTransition) return;
      if (next === 'yolo') {
        setPendingYolo(true);
        return;
      }
      setPendingYolo(false);
      dispatchSerialized(next);
    },
    [dispatchSerialized, props.disabled, props.value],
  );

  const commitDraft = useCallback((): void => {
    if (draftLevel !== null) {
      commitLevel(draftLevel);
    }
  }, [commitLevel, draftLevel]);

  const style = { '--autonomy-pct': pct } as CSSProperties;

  return (
    <>
      <div
        className={`gv-autonomy-slider ${props.variant} ${isYolo ? 'is-yolo' : ''}`}
        data-level={index}
        style={style}
        title={`${spec.label} — ${spec.description}`}
      >
        {props.variant === 'full' && (
          <div className="gv-row-between">
            <span className="gv-row">
              {isYolo ? <Flame size={15} /> : <Shield size={15} />}
              <strong>Autonomy Level</strong>
            </span>
            <span className="gv-autonomy-badge">{spec.label}</span>
          </div>
        )}

        {props.variant === 'compact' && (
          <span className="gv-autonomy-badge" aria-hidden="true">
            {isYolo ? 'YOLO!' : `Auto: ${spec.shortLabel}`}
          </span>
        )}

        <div className="gv-autonomy-track-wrap">
          <div className="gv-autonomy-track-bg">
            <div className="gv-autonomy-track-fill" />
          </div>
          <input
            type="range"
            className="gv-autonomy-range"
            min={0}
            max={AUTONOMY_LEVELS.length - 1}
            step={1}
            value={index}
            disabled={props.disabled}
            aria-label="Autonomy level"
            aria-valuetext={spec.label}
            onChange={(e) => {
              const nextIdx = Number(e.target.value);
              const nextLevel = AUTONOMY_LEVELS[nextIdx];
              if (nextLevel) setDraftLevel(nextLevel);
            }}
            onPointerUp={commitDraft}
            onMouseUp={commitDraft}
            onTouchEnd={commitDraft}
            onBlur={commitDraft}
            onKeyUp={(e) => {
              if (
                e.key === 'ArrowLeft' ||
                e.key === 'ArrowRight' ||
                e.key === 'ArrowUp' ||
                e.key === 'ArrowDown' ||
                e.key === 'Home' ||
                e.key === 'End' ||
                e.key === 'PageUp' ||
                e.key === 'PageDown'
              ) {
                commitDraft();
              }
            }}
          />
        </div>

        {props.variant === 'full' && (
          <>
            <div className="gv-autonomy-stops" role="group" aria-label="Autonomy stops">
              {AUTONOMY_LEVEL_SPECS.map((stop) => (
                <button
                  key={stop.level}
                  type="button"
                  disabled={props.disabled}
                  className={`gv-autonomy-stop-btn ${stop.level === displayedLevel ? 'active' : ''}`}
                  onClick={() => commitLevel(stop.level)}
                >
                  {stop.shortLabel}
                </button>
              ))}
            </div>
            <div className="gv-muted" style={{ fontSize: 12 }}>
              {spec.description}
            </div>
          </>
        )}
      </div>

      {pendingYolo && (
        <Suspense fallback={null}>
          <ConfirmDialog
            open={pendingYolo}
            title="Enable YOLO! Autonomy Mode?"
            message="YOLO! auto-approves tool execution without asking, keeping only your hard Never-Run rails, OS sandboxing, and payment-card containment active. You're asked about purchases, and without an answer in time the agent buys within your limits. Continue?"
            confirmLabel="Enable YOLO!"
            danger
            onCancel={() => {
              setPendingYolo(false);
              setDraftLevel(null);
            }}
            onConfirm={() => {
              setPendingYolo(false);
              setDraftLevel(null);
              if (props.disabled) return;
              if (props.value === 'yolo' && !inFlightRef.current && queuedLevelRef.current === null) return;
              dispatchSerialized('yolo');
            }}
          />
        </Suspense>
      )}
    </>
  );
}
