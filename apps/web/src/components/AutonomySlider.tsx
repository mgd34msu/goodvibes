import type { CSSProperties, ReactNode } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Flame, Shield } from 'lucide-react';
import {
  AUTONOMY_LEVELS,
  AUTONOMY_LEVEL_SPECS,
  type AutonomyLevel,
} from '@goodvibes/contracts';
import { ConfirmDialog } from './Overlays.tsx';

export function AutonomySlider(props: {
  readonly value: AutonomyLevel;
  readonly onChange: (level: AutonomyLevel) => void | Promise<void>;
  readonly variant: 'compact' | 'full';
  readonly disabled?: boolean | undefined;
}): ReactNode {
  const [draftLevel, setDraftLevel] = useState<AutonomyLevel | null>(null);
  const [pendingYolo, setPendingYolo] = useState(false);
  const inFlightRef = useRef(false);
  const queuedLevelRef = useRef<AutonomyLevel | null>(null);
  const onChangeRef = useRef(props.onChange);
  onChangeRef.current = props.onChange;

  // Clear local draft when authoritative server value catches up
  useEffect(() => {
    setDraftLevel((prev) => (prev === props.value ? null : prev));
  }, [props.value]);

  const displayedLevel = draftLevel ?? props.value;
  const index = Math.max(0, AUTONOMY_LEVELS.indexOf(displayedLevel));
  const spec = AUTONOMY_LEVEL_SPECS[index] ?? AUTONOMY_LEVEL_SPECS[2]!;
  const pct = `${(index / (AUTONOMY_LEVELS.length - 1)) * 100}%`;
  const isYolo = displayedLevel === 'yolo';

  const dispatchSerialized = useCallback((next: AutonomyLevel): void => {
    if (inFlightRef.current) {
      queuedLevelRef.current = next;
      return;
    }
    inFlightRef.current = true;
    void Promise.resolve(onChangeRef.current(next))
      .catch(() => {})
      .finally(() => {
        inFlightRef.current = false;
        const queued = queuedLevelRef.current;
        queuedLevelRef.current = null;
        if (queued && queued !== next) {
          dispatchSerialized(queued);
        }
      });
  }, []);

  const commitLevel = useCallback(
    (next: AutonomyLevel): void => {
      setDraftLevel(null);
      if (props.disabled || next === props.value) return;
      if (next === 'yolo') {
        setPendingYolo(true);
        return;
      }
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

      <ConfirmDialog
        open={pendingYolo}
        title="Enable YOLO! Autonomy Mode?"
        message="YOLO! auto-approves tool execution without asking, keeping only your hard Never-Run rails, OS sandboxing, and payment-card containment active. Continue?"
        confirmLabel="Enable YOLO!"
        danger
        onCancel={() => {
          setPendingYolo(false);
          setDraftLevel(null);
        }}
        onConfirm={() => {
          setPendingYolo(false);
          setDraftLevel(null);
          dispatchSerialized('yolo');
        }}
      />
    </>
  );
}
