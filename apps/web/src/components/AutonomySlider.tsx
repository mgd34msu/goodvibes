import type { CSSProperties, ReactNode } from 'react';
import { useState } from 'react';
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
  const [pendingYolo, setPendingYolo] = useState(false);

  const index = Math.max(0, AUTONOMY_LEVELS.indexOf(props.value));
  const spec = AUTONOMY_LEVEL_SPECS[index] ?? AUTONOMY_LEVEL_SPECS[2]!;
  const pct = `${(index / (AUTONOMY_LEVELS.length - 1)) * 100}%`;
  const isYolo = props.value === 'yolo';

  const requestLevel = (next: AutonomyLevel): void => {
    if (props.disabled || next === props.value) return;
    if (next === 'yolo') {
      setPendingYolo(true);
      return;
    }
    void props.onChange(next);
  };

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
              if (nextLevel) requestLevel(nextLevel);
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
                  className={`gv-autonomy-stop-btn ${stop.level === props.value ? 'active' : ''}`}
                  onClick={() => requestLevel(stop.level)}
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
        onCancel={() => setPendingYolo(false)}
        onConfirm={() => {
          setPendingYolo(false);
          void props.onChange('yolo');
        }}
      />
    </>
  );
}
