import { Suspense, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { getAutonomyLevelSpec, type AutonomyLevel } from '@goodvibes/contracts';
import { lazy } from '../lib/lazy-part.ts';

const AutonomySlider = lazy(() =>
  import('./AutonomySlider.tsx').then((m) => ({ default: m.AutonomySlider })),
);
const OptionsMenu = lazy(() =>
  import('./OptionsMenu.tsx').then((m) => ({ default: m.OptionsMenu })),
);

/** Names the autonomy level of the chat below the message box. The slider is there only while a level is chosen. */
export function AutonomyChoice({ level, chatKey, isOff, onChange }: {
  readonly level: AutonomyLevel;
  /** The computer and the chat that the level is of. */
  readonly chatKey: string;
  readonly isOff: boolean;
  readonly onChange: (level: AutonomyLevel) => void | Promise<void>;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const spec = getAutonomyLevelSpec(level);
  const close = (): void => setIsOpen(false);
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="gv-composer-model-btn gv-composer-autonomy-btn"
        title={`Autonomy: ${spec.label}. ${spec.description}`}
        aria-haspopup="dialog"
        disabled={isOff}
        onClick={() => setIsOpen(true)}
      >
        {level === 'yolo' ? spec.shortLabel : `Auto: ${spec.shortLabel}`}
        <ChevronDown size={13} />
      </button>
      {isOpen && (
        <Suspense fallback={null}>
          <OptionsMenu title="Autonomy level" anchor={buttonRef.current} onClose={close}>
            <AutonomySlider hostEpoch={chatKey} value={level} disabled={isOff} onChange={onChange} onDone={close} />
          </OptionsMenu>
        </Suspense>
      )}
    </>
  );
}
