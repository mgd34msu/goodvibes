import { useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import {
  inColourOrder, usageAmount, usageColour, usageSlotName, usageText, usageTokens, type UsageMeasure, type UsageSlotSum,
} from '@goodvibes/client-runtime/usage-history';
import type { UsageRequest } from '@goodvibes/contracts/usage';
import { useTouch } from '../lib/touch-keyboard.ts';

export interface ChartProgram {
  readonly program: string;
  readonly name: string;
}

export function programColour(program: string, all: readonly ChartProgram[]): string {
  const colour = usageColour(program, all);
  return colour === undefined ? 'var(--text-3)' : `var(--usage-${colour + 1})`;
}

export function ProgramSwatch({ colour }: { readonly colour: string }) {
  return <span className="gv-usage-swatch" style={{ background: colour }} aria-hidden="true" />;
}

/** Two to five steps of 1, 2 or 5 times a power of ten, the last at or above the highest column. */
function axisSteps(highest: number): number[] {
  if (highest <= 0) return [];
  const power = 10 ** Math.floor(Math.log10(highest / 2));
  const step = [1, 2, 5, 10].map((factor) => factor * power).find((size) => highest / size <= 4) ?? 10 * power;
  return Array.from({ length: Math.ceil(highest / step) }, (_, index) => (index + 1) * step);
}

/** With as many places as tell one step from the next. */
function axisText(measure: UsageMeasure, amount: number, step: number): string {
  if (measure === 'tokens') return usageTokens(amount);
  const places = step >= 1 ? 0 : Math.max(2, Math.ceil(-Math.log10(step) - 1e-9));
  return `$${amount.toLocaleString('en-US', { minimumFractionDigits: places, maximumFractionDigits: places })}`;
}

/** What was used in each day or hour, one part for each program. */
export function UsageChart(props: {
  readonly measure: UsageMeasure;
  readonly request: UsageRequest;
  readonly slots: readonly UsageSlotSum[];
  /** Every program of the page, so that each has the same colour in all charts. */
  readonly programs: readonly ChartProgram[];
  /** The others are shown faintly. */
  readonly emphasis?: string | undefined;
}) {
  const { measure, request, slots, programs, emphasis } = props;
  const [active, setActive] = useState<number | null>(null);
  const isTouch = useTouch();
  const colours = new Map(programs.map(({ program }) => [program, programColour(program, programs)]));
  const inOrder = inColourOrder(programs);
  const steps = axisSteps(Math.max(0, ...slots.map(({ figures }) => usageAmount(measure, figures))));
  const top = steps.at(-1) ?? 1;
  const unit = request.by === 'hour' ? 'hour' : 'day';
  const labelEvery = Math.max(1, Math.ceil(slots.length / 7));
  const shown = active === null ? undefined : slots[active];

  const point = (event: PointerEvent<HTMLDivElement>): void => {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    setActive(Math.min(slots.length - 1, Math.max(0, Math.floor((event.clientX - left) / width * slots.length))));
  };
  const press = (event: KeyboardEvent<HTMLDivElement>): void => {
    const next = {
      ArrowLeft: Math.max(0, (active ?? slots.length) - 1),
      ArrowRight: Math.min(slots.length - 1, (active ?? -1) + 1),
      Home: 0,
      End: slots.length - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setActive(next);
  };

  return (
    <div className="gv-usage-chart">
      <div className="gv-usage-axis" aria-hidden="true">
        {[...steps].reverse().map((step) => (
          <span key={step} style={{ bottom: `${step / top * 100}%` }}>{axisText(measure, step, steps[0]!)}</span>
        ))}
        <span style={{ bottom: 0 }}>{measure === 'cost' ? '$0' : '0'}</span>
      </div>
      <div
        className="gv-usage-plot"
        role="group"
        tabIndex={0}
        aria-label={`${measure === 'cost' ? 'Cost' : 'Tokens'} by ${unit}. ${isTouch ? 'The' : `The arrow keys go from ${unit} to ${unit}; the`} table below has all figures.`}
        onPointerMove={point}
        onPointerDown={point}
        onPointerLeave={(event) => { if (event.pointerType === 'mouse') setActive(null); }}
        onKeyDown={press}
        onBlur={() => setActive(null)}
      >
        {steps.map((step) => <div key={step} className="gv-usage-gridline" style={{ bottom: `${step / top * 100}%` }} />)}
        <div className="gv-usage-columns">
          {slots.map(({ at, byProgram }, index) => (
            <div key={at} className={`gv-usage-column ${index === active ? 'active' : ''}`}>
              <div className="gv-usage-stack">
                {inOrder.map(({ program }) => {
                  const figures = byProgram.get(program);
                  const amount = figures ? usageAmount(measure, figures) : 0;
                  return amount > 0 && (
                    <div
                      key={program}
                      style={{
                        height: `${amount / top * 100}%`, background: colours.get(program),
                        ...(emphasis !== undefined && emphasis !== program ? { opacity: 0.2 } : {}),
                      }}
                    />
                  );
                })}
              </div>
            </div>
          ))}
        </div>
        {shown && active !== null && (
          <div className="gv-usage-tip gv-glass" role="status" style={{ '--at': `${(active + 0.5) / slots.length * 100}%` } as CSSProperties}>
            <span className="gv-muted">{usageSlotName(shown.at, request, true)}</span>
            <strong>{shown.byProgram.size > 0 ? usageText(measure, shown.figures) : 'Nothing used'}</strong>
            {inOrder.filter(({ program }) => shown.byProgram.has(program)).reverse().map(({ program, name }) => (
              <span key={program} className="gv-usage-tip-row">
                <i style={{ background: colours.get(program) }} aria-hidden="true" />
                <b>{usageText(measure, shown.byProgram.get(program)!)}</b> {name}
              </span>
            ))}
          </div>
        )}
      </div>
      <div className="gv-usage-days" aria-hidden="true">
        {slots.map(({ at }, index) => (slots.length - 1 - index) % labelEvery === 0 && (
          <span key={at} style={index < slots.length - 1 ? { left: `${(index + 0.5) / slots.length * 100}%` } : { right: 0 }}>{usageSlotName(at, request)}</span>
        ))}
      </div>
    </div>
  );
}
