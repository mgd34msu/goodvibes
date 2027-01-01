import type { CSSProperties, ReactNode } from 'react';
import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Flame, Shield } from 'lucide-react';
import {
  AUTONOMY_LEVELS,
  AUTONOMY_LEVEL_SPECS,
  type AutonomyLevel,
} from '@goodvibes/contracts';
import { levelCountsFor } from '@goodvibes/client-runtime';
import { lazy } from '../lib/lazy-part.ts';
import { YOLO_MESSAGE } from '../lib/permission-mode-guard.ts';
import type { ModelFailure } from '../lib/use-model-failure.ts';
import { NOTE, WARNING } from './FormField.tsx';
import '../styles/autonomy-slider.css';

const ConfirmDialog = lazy(() =>
  import('./Overlays.tsx').then((m) => ({ default: m.ConfirmDialog })),
);

/** How long the chosen level stays in view before a slider that was opened for the choice closes. */
const SHOWN_AFTER_CHOICE_MS = 1_500;

export function AutonomySlider(props: {
  readonly value: AutonomyLevel;
  /** Whether it is the level of one chat, and not the one for all. */
  readonly isOfChat: boolean;
  /** While the decision model that `value` needs does not answer. */
  readonly failure?: ModelFailure | undefined;
  readonly onChange: (level: AutonomyLevel) => void | Promise<void>;
  readonly disabled?: boolean | undefined;
  readonly hostEpoch?: string | number | undefined;
  /** Given in a menu, which has its own title: called shortly after a level was chosen. */
  readonly onDone?: (() => void) | undefined;
}): ReactNode {
  const [draftLevel, setDraftLevel] = useState<AutonomyLevel | null>(null);
  const [pendingYolo, setPendingYolo] = useState(false);
  const [choices, setChoices] = useState(0);
  const onDoneRef = useRef(props.onDone);
  onDoneRef.current = props.onDone;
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

  useEffect(() => {
    if (choices === 0 || draftLevel !== null || pendingYolo) return undefined;
    const timer = setTimeout(() => {
      // A level that still waits to be sent counts as a choice again once it is sent.
      if (queuedLevelRef.current === null) onDoneRef.current?.();
    }, SHOWN_AFTER_CHOICE_MS);
    return () => clearTimeout(timer);
  }, [choices, draftLevel, pendingYolo]);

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
        if (queued) setChoices((n) => n + 1);
      });
  }, []);

  const commitLevel = useCallback(
    (next: AutonomyLevel): void => {
      setDraftLevel(null);
      if (props.disabled) return;
      setChoices((n) => n + 1);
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
        className={`gv-autonomy-slider ${isYolo ? 'is-yolo' : ''}`}
        data-level={index}
        style={style}
      >
        {!props.onDone && (
          <div className="gv-row-between">
            <span className="gv-row">
              {isYolo ? <Flame size={15} /> : <Shield size={15} />}
              <strong>Autonomy Level</strong>
            </span>
            <span className="gv-autonomy-badge">{spec.label}</span>
          </div>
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

        <div className="gv-autonomy-stops" role="group" aria-label="Autonomy stops">
          {AUTONOMY_LEVEL_SPECS.map((stop) => (
            <button
              key={stop.level}
              type="button"
              disabled={props.disabled}
              className={`gv-autonomy-stop-btn ${stop.level === displayedLevel ? 'active' : ''}`}
              aria-pressed={stop.level === displayedLevel}
              onClick={() => commitLevel(stop.level)}
            >
              {stop.shortLabel}
            </button>
          ))}
        </div>
        <div className="gv-muted" style={{ fontSize: 12 }}>
          {spec.description} {levelCountsFor(props.isOfChat)}
        </div>
        {props.failure && <div role="status" style={props.failure.isFault ? WARNING : NOTE}>{props.failure.why}</div>}
      </div>

      {pendingYolo && (
        <Suspense fallback={null}>
          <ConfirmDialog
            open={pendingYolo}
            title="Enable YOLO! Autonomy Mode?"
            message={YOLO_MESSAGE}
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
