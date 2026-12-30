/** The tokens of every day of the past year as a calendar: a column for each week, and the darker a day, the more was used. */
import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import {
  ACTIVITY_LEVELS, ACTIVITY_VIEW_NAMES, ACTIVITY_VIEWS, activityCalendar, type ActivityView, type JoinedActivity,
} from '@goodvibes/client-runtime/usage-activity';
import { usePlaceState } from '../lib/page-place.ts';
import { useTouch } from '../lib/touch-keyboard.ts';

const DAYS_IN_WEEK = 7;
const LEVELS = Array.from({ length: ACTIVITY_LEVELS + 1 }, (_, level) => level);

interface Pointed {
  readonly index: number;
  /** Where the middle of its upper edge is in the frame around the calendar. */
  readonly x: number;
  readonly y: number;
}

export function ActivityCalendar({ activity, now }: { readonly activity: JoinedActivity; readonly now: number }) {
  const [view, setView] = usePlaceState<ActivityView>('profile.activity', 'daily');
  const [pointed, setPointed] = useState<Pointed>();
  const isTouch = useTouch();
  const weeks = useMemo(() => activityCalendar(activity, view, now), [activity, view, now]);
  const cells = weeks.flatMap(({ days }) => days);
  const frame = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  // Today is what counts, also where the year has no room
  useLayoutEffect(() => { scroller.current?.scrollTo({ left: scroller.current.scrollWidth }); }, []);

  const point = (index: number): void => {
    const cell = grid.current?.children[index]?.getBoundingClientRect();
    const around = frame.current?.getBoundingClientRect();
    if (cell && around) setPointed({ index, x: cell.left - around.left + cell.width / 2, y: cell.top - around.top });
  };
  const follow = (event: PointerEvent<HTMLDivElement>): void => {
    const index = [...grid.current?.children ?? []].indexOf(event.target as Element);
    if (index >= 0) point(index);
  };
  const press = (event: KeyboardEvent<HTMLDivElement>): void => {
    const last = cells.length - 1;
    const at = pointed?.index ?? last;
    const next = {
      ArrowLeft: at - DAYS_IN_WEEK, ArrowRight: at + DAYS_IN_WEEK, ArrowUp: at - 1, ArrowDown: at + 1, Home: 0, End: last,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const index = pointed ? Math.min(last, Math.max(0, next)) : last;
    grid.current?.children[index]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    point(index);
  };
  const shown = pointed && cells[pointed.index];

  return (
    <section className="gv-card" aria-label="Token activity">
      <div className="gv-row-between">
        <strong>Token activity</strong>
        <div className="gv-segmented" role="group" aria-label="What the squares show">
          {ACTIVITY_VIEWS.map((one) => (
            <button key={one} type="button" className={`gv-segmented-btn ${one === view ? 'active' : ''}`} aria-pressed={one === view} onClick={() => setView(one)}>
              {ACTIVITY_VIEW_NAMES[one]}
            </button>
          ))}
        </div>
      </div>
      <div ref={frame} className="gv-activity">
        <div
          ref={scroller}
          className="gv-activity-scroll"
          role="group"
          tabIndex={0}
          aria-label={`Tokens in the past year.${isTouch ? '' : ' The arrow keys go from day to day.'}`}
          style={{ '--weeks': weeks.length } as CSSProperties}
          onPointerOver={follow}
          onPointerDown={follow}
          onPointerLeave={(event) => { if (event.pointerType === 'mouse') setPointed(undefined); }}
          onScroll={() => { if (isTouch) setPointed(undefined); }}
          onKeyDown={press}
          onBlur={() => setPointed(undefined)}
        >
          <div ref={grid} className="gv-activity-days" aria-hidden="true">
            {cells.map(({ at, level }, index) => <i key={at} data-level={level} data-pointed={index === pointed?.index || undefined} />)}
          </div>
          <div className="gv-activity-months" aria-hidden="true">
            {weeks.map(({ month, days }, week) => month && <span key={days[0]?.at} style={{ gridColumn: `${week + 1} / span 3` }}>{month}</span>)}
          </div>
        </div>
        {shown && (
          <div className="gv-activity-tip gv-glass" role="status" style={{ '--x': `${pointed.x}px`, '--y': `${pointed.y}px` } as CSSProperties}>{shown.text}</div>
        )}
      </div>
      <div className="gv-activity-scale" aria-hidden="true">
        Less {LEVELS.map((level) => <i key={level} data-level={level} />)} More
      </div>
    </section>
  );
}
