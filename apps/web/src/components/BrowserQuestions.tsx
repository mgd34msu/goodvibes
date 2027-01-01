/** What a page asks with a window of the browser itself, such as an open list, a calendar, a box or files. It isn't in the picture, so it stands over it. */
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import type { BoxShown, BrowserAct, FilesAsked, ListChoice, PageChoice, PageRect } from '@goodvibes/contracts/browser-view';
import { fileAtHand } from '../lib/picked-file.ts';
import type { WebLook } from '../lib/browser-view-state.ts';
import type { Placed } from './BrowserStage.tsx';

const GAP = 4;
/** As wide and high as in the styles. */
const WIDTH = 280;
const HEIGHT = 300;

/** Below what it belongs to, or above it where there is more room. On a phone the styles put it at the lower edge. */
function beside(rect: PageRect, { left, scale, width, height }: Placed): CSSProperties {
  const top = (rect.y + rect.height) * scale + GAP;
  const isAbove = top + HEIGHT > height && rect.y * scale > height - top;
  return {
    left: Math.max(GAP, Math.min(left + rect.x * scale, left + width - WIDTH - GAP)),
    ...(isAbove ? { bottom: `calc(100% - ${rect.y * scale - GAP}px)`, maxHeight: Math.max(80, rect.y * scale - 2 * GAP) } : { top, maxHeight: Math.max(80, height - top - GAP) }),
  };
}

function List({ choices, chosen, onChoose, onLeave }: {
  readonly choices: readonly ListChoice[];
  readonly chosen: number;
  readonly onChoose: (at: number) => void;
  readonly onLeave: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const typed = useRef({ text: '', at: 0 });
  useEffect(() => {
    const row = box.current?.querySelector<HTMLElement>('[aria-selected="true"]') ?? box.current?.querySelector('button');
    row?.focus();
    row?.scrollIntoView({ block: 'nearest' });
  }, []);
  const onKeyDown = (event: KeyboardEvent): void => {
    event.stopPropagation();
    const rows = [...box.current?.querySelectorAll('button') ?? []].filter((row) => !row.disabled);
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    const goes: Readonly<Record<string, number>> = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: rows.length - 1, PageDown: at + 8, PageUp: at - 8 };
    const to = goes[event.key];
    if (to !== undefined) rows[Math.min(Math.max(to, 0), rows.length - 1)]?.focus();
    else if (event.key === 'Escape' || event.key === 'Tab') onLeave();
    else if ([...event.key].length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey) {
      // The letters typed in one go are the beginning of what is looked for.
      const text = (event.timeStamp - typed.current.at < 1_000 ? typed.current.text : '') + event.key.toLowerCase();
      typed.current = { text, at: event.timeStamp };
      const from = text.length === 1 ? at + 1 : at;
      [...rows.slice(from), ...rows.slice(0, from)].find((row) => row.textContent?.trim().toLowerCase().startsWith(text))?.focus();
    } else return;
    event.preventDefault();
  };
  let group: string | undefined;
  return (
    <div ref={box} role="listbox" aria-label="Choices" onKeyDown={onKeyDown}>
      {choices.map(({ at, label, isOff, group: its }) => {
        const heading = its !== group ? its : undefined;
        group = its;
        return (
          <div key={at} role="presentation">
            {heading !== undefined && <div className="gv-browser-group">{heading}</div>}
            <button type="button" role="option" aria-selected={at === chosen} className="gv-browser-choice" disabled={isOff} onClick={() => onChoose(at)}>
              {label || '\u00a0'}
            </button>
          </div>
        );
      })}
    </div>
  );
}

const VALUES: Readonly<Record<Exclude<PageChoice['kind'], 'list'>, string>> = {
  date: 'Date', time: 'Time', 'datetime-local': 'Date and time', month: 'Month', week: 'Week', color: 'Color',
};

function Value({ choice, onChoose, onLeave }: {
  readonly choice: Exclude<PageChoice, { readonly kind: 'list' }>;
  readonly onChoose: (value: string) => void;
  readonly onLeave: () => void;
}) {
  const { kind, value, min, max, step } = choice;
  const [typed, setTyped] = useState(value);
  return (
    <form
      className="gv-browser-value"
      onSubmit={(event) => {
        event.preventDefault();
        onChoose(typed);
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Escape') onLeave();
      }}
    >
      <input
        autoFocus
        className="gv-input"
        type={kind}
        aria-label={VALUES[kind]}
        value={typed}
        min={min}
        max={max}
        step={step}
        onChange={(event) => setTyped(event.target.value)}
      />
      <span className="gv-row-wrap">
        <button type="submit" className="gv-btn gv-btn-accent">Set</button>
        {kind !== 'color' && value !== '' && <button type="button" className="gv-btn" onClick={() => onChoose('')}>Clear</button>}
        <button type="button" className="gv-btn" onClick={onLeave}>Cancel</button>
      </span>
    </form>
  );
}

function Box({ box, isUsed, onAnswer }: { readonly box: BoxShown; readonly isUsed: boolean; readonly onAnswer: (accept: boolean, text?: string) => void }) {
  const { type, message, defaultText = '' } = box;
  const [typed, setTyped] = useState(defaultText);
  const leaves = type === 'beforeunload';
  return (
    <form
      className="gv-browser-card"
      role="alertdialog"
      aria-label="The page asks"
      onSubmit={(event) => {
        event.preventDefault();
        onAnswer(true, type === 'prompt' ? typed : undefined);
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (isUsed && event.key === 'Escape') onAnswer(false);
      }}
    >
      <p>{leaves ? 'Leave this page? What was typed there and not sent can be lost.' : message}</p>
      {type === 'prompt' && isUsed && <input autoFocus className="gv-input" aria-label={message} value={typed} onChange={(event) => setTyped(event.target.value)} />}
      {isUsed && (
        <span className="gv-row-wrap">
          <button type="submit" autoFocus={type !== 'prompt'} className="gv-btn gv-btn-accent">{leaves ? 'Leave' : 'OK'}</button>
          {type !== 'alert' && <button type="button" className="gv-btn" onClick={() => onAnswer(false)}>{leaves ? 'Stay' : 'Cancel'}</button>}
        </span>
      )}
    </form>
  );
}

function Files({ look, asked, onDone, onError }: {
  readonly look: WebLook;
  readonly asked: FilesAsked;
  readonly onDone: (fileIds: readonly string[]) => void;
  readonly onError: (err: unknown) => void;
}) {
  const [done, setDone] = useState<number>();
  const picker = useRef<HTMLInputElement>(null);
  const sending = useRef<AbortController>(undefined);
  useEffect(() => () => sending.current?.abort(), []);
  const send = async (files: readonly File[]): Promise<void> => {
    if (files.length === 0) return;
    const stop = new AbortController();
    sending.current = stop;
    const all = files.reduce((sum, { size }) => sum + size, 0) || 1;
    let before = 0;
    const ids: string[] = [];
    setDone(0);
    try {
      for (const [i, file] of files.entries()) {
        const fileId = `${Date.now()}-${i}`;
        await look.addFile({ ...fileAtHand(file), fileId }, { signal: stop.signal, onBytes: (bytes) => setDone((before + bytes) / all) });
        before += file.size;
        ids.push(fileId);
      }
      onDone(ids);
    } catch (err) {
      if (stop.signal.aborted) return;
      setDone(undefined);
      onError(err);
    }
  };
  return (
    <div className="gv-browser-card" role="dialog" aria-label="Files for the page">
      <p>{asked.isSeveral ? 'The page asks for files.' : 'The page asks for a file.'}</p>
      {done !== undefined && <p role="status">Sending… {Math.floor(done * 100)}%</p>}
      <span className="gv-row-wrap">
        {done === undefined && (
          <button type="button" autoFocus className="gv-btn gv-btn-accent" onClick={() => picker.current?.click()}>
            {asked.isSeveral ? 'Choose Files' : 'Choose a File'}
          </button>
        )}
        <input
          ref={picker}
          type="file"
          hidden
          multiple={asked.isSeveral}
          accept={asked.accept}
          onChange={(event) => {
            void send([...event.target.files ?? []]);
            // When it could not be sent, the same file can be chosen again.
            event.target.value = '';
          }}
        />
        <button
          type="button"
          className="gv-btn"
          onClick={() => {
            sending.current?.abort();
            onDone([]);
          }}
        >
          Cancel
        </button>
      </span>
    </div>
  );
}

export function BrowserQuestions({ look, placed, onAnswered, onError }: {
  readonly look: WebLook;
  readonly placed: Placed | undefined;
  readonly onAnswered: () => void;
  readonly onError: (err: unknown) => void;
}): ReactNode {
  const { state } = look;
  if (!state) return null;
  const { box, choice, field, files } = state;
  const isUsed = state.control.who === 'here';
  const act = (one: BrowserAct): void => {
    look.act(one);
    onAnswered();
  };
  if (box) return <div className="gv-browser-over" data-over><Box key={box.message} box={box} isUsed={isUsed} onAnswer={(accept, text) => act({ kind: 'box', accept, ...(text === undefined ? {} : { text }) })} /></div>;
  if (!isUsed) return null;
  if (files) {
    return (
      <div className="gv-browser-over" data-over>
        <Files look={look} asked={files} onDone={(fileIds) => act({ kind: 'files', fileIds })} onError={onError} />
      </div>
    );
  }
  if (!placed) return null;
  if (choice) {
    const leave = (): void => act({ kind: 'choose' });
    return (
      <div className="gv-browser-beside" data-over style={beside(choice, placed)}>
        {choice.kind === 'list'
          ? <List key={`${choice.x} ${choice.y}`} choices={choice.choices} chosen={choice.chosen} onChoose={(at) => act({ kind: 'choose', value: at })} onLeave={leave} />
          : <Value key={`${choice.kind} ${choice.x} ${choice.y}`} choice={choice} onChoose={(value) => act({ kind: 'choose', value })} onLeave={leave} />}
      </div>
    );
  }
  if (field?.suggestions) {
    return (
      <div className="gv-browser-beside" data-over data-kind="suggestions" style={beside(field, placed)}>
        {field.suggestions.map((text) => (
          <button
            key={text}
            type="button"
            className="gv-browser-choice"
            // The field stays the one that is written in.
            onPointerDown={(event) => event.preventDefault()}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => act({ kind: 'choose', value: text })}
          >
            {text}
          </button>
        ))}
      </div>
    );
  }
  return null;
}
