/** What the assistant looks like: a figure drawn from its parts, or the user's picture. */
import { memo, type ReactNode } from 'react';
import { FIGURE_COLORS, type AssistantFigureLook } from '@goodvibes/client-runtime';
import type { AssistantLook } from '@goodvibes/contracts';
import { FIRST_LOOK } from '@goodvibes/contracts/assistant-calls';
import '../styles/assistant.css';

/** For what stands on the figure. */
const INK = '#1d2130';
/** For what stands beside it, on light and dark pages alike. */
const METAL = '#66708a';
const RED = '#e4557a';
const LINE = { fill: 'none', stroke: INK, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;

const around = (count: number, radius: number, from = 0): ReadonlyArray<readonly [number, number]> => Array.from({ length: count }, (_, at) => {
  const angle = ((from + (360 / count) * at) * Math.PI) / 180;
  return [Math.round(Math.cos(angle) * radius * 10) / 10, Math.round(Math.sin(angle) * radius * 10) / 10] as const;
});

/** The corners of a star with five points. */
const star = (x: number, y: number, outer: number, inner: number): string => {
  const points = around(5, outer, -90);
  const between = around(5, inner, -54);
  return points.flatMap((point, at) => [point, between[at]!]).map(([dx, dy]) => `${x + dx},${y + dy}`).join(' ');
};

const SHAPES: Readonly<Record<AssistantFigureLook['shape'], ReactNode>> = {
  round: <circle cx="50" cy="55" r="38" />,
  soft: <rect x="13" y="18" width="74" height="74" rx="25" />,
  drop: <path d="M50 9C57 25 86 38 86 60A36 33 0 0 1 14 60C14 38 43 25 50 9Z" />,
  flower: (
    <>
      <circle cx="50" cy="55" r="29" />
      {around(8, 26, 22.5).map(([x, y]) => <circle key={`${x} ${y}`} cx={50 + x} cy={55 + y} r="14" />)}
    </>
  ),
  cloud: (
    <>
      <circle cx="50" cy="45" r="25" />
      <circle cx="29" cy="60" r="19" />
      <circle cx="71" cy="60" r="19" />
      <rect x="18" y="55" width="64" height="30" rx="15" />
    </>
  ),
  star: <polygon points={star(50, 57, 35, 22)} strokeWidth="15" strokeLinejoin="round" />,
};

const LEFT = 38;
const RIGHT = 62;
const EYE_LINE = 53;

const smiling = (x: number): ReactNode => <path {...LINE} strokeWidth="5" d={`M${x - 6} ${EYE_LINE + 2}Q${x} ${EYE_LINE - 7} ${x + 6} ${EYE_LINE + 2}`} />;
const both = (eye: (x: number) => ReactNode): ReactNode => <>{eye(LEFT)}{eye(RIGHT)}</>;

const EYES: Readonly<Record<AssistantFigureLook['eyes'], ReactNode>> = {
  dots: both((x) => <circle cx={x} cy={EYE_LINE} r="5.5" fill={INK} />),
  wide: both((x) => (
    <>
      <circle cx={x} cy={EYE_LINE} r="10" fill="#fff" />
      <circle className="gv-face-look" cx={x} cy={EYE_LINE} r="5.2" fill={INK} />
    </>
  )),
  happy: both(smiling),
  sleepy: both((x) => <path {...LINE} strokeWidth="5" d={`M${x - 6} ${EYE_LINE - 1}Q${x} ${EYE_LINE + 6} ${x + 6} ${EYE_LINE - 1}`} />),
  wink: <><circle cx={LEFT} cy={EYE_LINE} r="5.5" fill={INK} />{smiling(RIGHT)}</>,
  stars: both((x) => <polygon points={star(x, EYE_LINE, 7, 3.4)} fill={INK} stroke={INK} strokeWidth="2" strokeLinejoin="round" />),
};

/** What stands out from the figure in its own color too. */
const isReddish = (color: AssistantFigureLook['color']): boolean => color === 'pink' || color === 'orange';

function Extra({ extra, color }: Pick<AssistantFigureLook, 'extra' | 'color'>) {
  const bright = isReddish(color) ? '#4d7fe0' : RED;
  switch (extra) {
    case 'none': return null;
    case 'glasses': return (
      <g {...LINE} strokeWidth="3.6">
        <circle cx={LEFT} cy={EYE_LINE} r="10.6" />
        <circle cx={RIGHT} cy={EYE_LINE} r="10.6" />
        <path d={`M48.4 ${EYE_LINE - 1}h3.2M27.4 ${EYE_LINE - 1}L18 ${EYE_LINE - 5}M72.6 ${EYE_LINE - 1}L82 ${EYE_LINE - 5}`} />
      </g>
    );
    case 'sunglasses': return (
      <g>
        <path fill={INK} d="M22 45h56q1 17-11 19-12 1-15-12h-4q-3 13-15 12-12-2-11-19z" />
        <path {...LINE} stroke="#fff" strokeOpacity="0.55" strokeWidth="3" d="M29 51l5 6M58 51l5 6" />
      </g>
    );
    case 'headphones': return (
      <g>
        <path {...LINE} stroke={METAL} strokeWidth="7" d="M13 56C10 -4 90 -4 87 56" />
        <rect x="4" y="44" width="17" height="27" rx="8" fill={METAL} />
        <rect x="79" y="44" width="17" height="27" rx="8" fill={METAL} />
      </g>
    );
    case 'hat': return (
      <g>
        <path fill={METAL} d="M33 25V10q0-6 6-6h22q6 0 6 6v15z" />
        <rect x="33" y="15" width="34" height="8" fill={bright} />
        <rect x="22" y="22" width="56" height="8" rx="4" fill={METAL} />
      </g>
    );
    case 'bow': return (
      <g fill={bright} transform="rotate(20 70 24)">
        <path d="M70 24L55 14q-3-1-3 3v14q0 4 3 3zM70 24l15-10q3-1 3 3v14q0 4-3 3z" />
        <circle cx="70" cy="24" r="5" stroke="#fff" strokeOpacity="0.5" strokeWidth="1.5" />
      </g>
    );
    case 'antenna': return (
      <g>
        <path {...LINE} stroke={METAL} strokeWidth="4.5" d="M50 24V11" />
        <circle cx="50" cy="8" r="7" fill={bright} />
      </g>
    );
  }
}

/** Room above the head is only for what stands on it. Without that the figure stands in the middle. */
const isBareHeaded = ({ shape, extra }: AssistantFigureLook): boolean => shape !== 'drop' && (extra === 'none' || extra === 'glasses' || extra === 'sunglasses');

/** What goes on: it is at work, or something can't go on without the user. */
export type FaceMood = 'work' | 'needsYou' | undefined;

const Figure = memo(function Figure({ look, size }: { readonly look: AssistantFigureLook; readonly size: number }) {
  const { shape, color, eyes, extra } = look;
  const fill = FIGURE_COLORS[color];
  return (
    <svg viewBox={isBareHeaded(look) ? '0 5 100 100' : '0 0 100 100'} width={size} height={size} aria-hidden="true">
      {/* The band goes behind the head */}
      {extra === 'headphones' && <Extra extra={extra} color={color} />}
      <g fill={fill} stroke={shape === 'star' ? fill : undefined}>{SHAPES[shape]}</g>
      {extra !== 'sunglasses' && <g className="gv-face-eyes">{EYES[eyes]}</g>}
      {size >= 28 && <path {...LINE} strokeWidth="4" d="M43 68Q50 74.5 57 68" />}
      {extra !== 'headphones' && <Extra extra={extra} color={color} />}
    </svg>
  );
});

export function AssistantFace({ look = FIRST_LOOK, picture, size, mood }: {
  readonly look?: AssistantLook | undefined;
  /** As a data address; missing until it is loaded. */
  readonly picture?: string | undefined;
  readonly size: number;
  readonly mood?: FaceMood;
}) {
  return (
    <span className="gv-face" data-mood={mood} style={{ width: size, height: size }} aria-hidden="true">
      {look.kind === 'figure' ? <Figure look={look} size={size} />
        : picture ? <img src={picture} width={size} height={size} alt="" /> : <span className="gv-face-empty" />}
    </span>
  );
}
