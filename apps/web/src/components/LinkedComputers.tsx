/** Other computers with GoodVibes that chats can move to: linking one, the tokens both sides need, and ending a link. */
import { useMemo, useRef, useState } from 'react';
import {
  aboutOwnToken, endLink, isUnencryptedAddress, LINK_LEVELS, LINK_WORDS as WORDS, linkComputer, LINKED_COMPUTERS_MODULE, linkLevelName,
  NO_LINK, readLinkedComputers, storeTokenOfLink, type LinkedComputer, type TypedLink,
} from '@goodvibes/client-runtime';
import type { PermissionMode } from '@goodvibes/contracts';
import { OwnChanges } from '../lib/optimistic-changes.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { countOf, isUpToDate, useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { useTypedPlace } from '../lib/use-form-state.ts';
import { useAct } from '../lib/use-action.ts';
import { useClientCalls, type ScreenPart } from '../lib/use-client-calls.ts';
import { AS_TYPED, Field } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { SecretInput } from './SecretInput.tsx';
import { OneTimeSecret } from './OneTimeSecret.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';

const SMALL = { fontSize: 12 } as const;

function TokenOf({ link, isOff, onOpen, onStore }: {
  readonly link: LinkedComputer;
  readonly isOff: boolean;
  /** The field for it was opened or closed. */
  readonly onOpen: (isOpen: boolean) => void;
  readonly onStore: (token: string) => Promise<boolean>;
}) {
  const [text, setText] = useTypedPlace<string | undefined>(`typed.links.token ${link.id}`, undefined, (now) => (now === undefined ? now : ''));
  const show = (next: string | undefined): void => {
    setText(next);
    onOpen(next !== undefined);
  };
  if (text === undefined) return <button type="button" className="gv-btn" disabled={isOff} onClick={() => show('')}>Enter its token…</button>;
  return (
    <form
      className="gv-row-wrap"
      style={{ width: '100%' }}
      onSubmit={(event) => {
        event.preventDefault();
        if (text.trim() && !isOff) void onStore(text).then((isStored) => { if (isStored) show(undefined); });
      }}
    >
      <SecretInput {...AS_TYPED} className="gv-input gv-mono" style={{ flex: '1 1 160px', minWidth: 0 }} autoFocus autoComplete="new-password" aria-label={`Token that ${link.label} made for this computer`} value={text} onText={setText} />
      <span className="gv-row" style={{ flex: 'none' }}>
        <button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || !text.trim()}>Store it</button>
        <button type="button" className="gv-btn" onClick={() => show(undefined)}>Leave it</button>
      </span>
    </form>
  );
}

const without = ({ id }: LinkedComputer) => (all: readonly LinkedComputer[]): readonly LinkedComputer[] => all.filter((link) => link.id !== id);

export function LinkedComputers({ client, call, isConnected, changes, onNotify }: ScreenPart & {
  /** Another number whenever a computer was linked or a link was ended. */
  readonly changes: number | undefined;
}) {
  const [links, setLinks] = useState<readonly LinkedComputer[]>([]);
  const [typed, setTyped] = useTypedPlace('typed.links.new', NO_LINK, ({ level, isPlain: isAgreed }) => ({ ...NO_LINK, level, isPlain: isAgreed }));
  const [made, setMade] = useState<{ readonly link: LinkedComputer; readonly token: string }>();
  const [endingId, setEnding] = useState<string>();
  /** Those with a field for their token. What is typed there stays when such a link is ended in another window. */
  const [entering, setEntering] = usePlaceState<readonly LinkedComputer[]>('links.entering', []);
  const own = useMemo(() => new OwnChanges(client), [client]);
  const shownOwn = useRef(own);
  shownOwn.current = own;
  const { readings, load: read } = useReadings(client);
  const { tellError } = useClientCalls(client, onNotify);
  const { act, isBusy } = useAct(client, onNotify, () => {
    setLinks([]);
    setTyped(NO_LINK);
    setMade(undefined);
    setEnding(undefined);
    setEntering([]);
  });
  const reading = readings['linkedComputers'];
  const isOff = isBusy || !isConnected;
  const load = (why: WhyRead): void => void read('linkedComputers', own.reading('linkedComputers', why, async (from, isNewest) => {
    const now = await readLinkedComputers((method, params) => from.call(method, params));
    if (!isNewest()) return false;
    setLinks(now);
    return true;
  }), why);
  useReadingByItself(client, isConnected, changes, load);
  const isLinked = ({ id }: LinkedComputer): boolean => links.some((link) => link.id === id);
  const ending = links.find(({ id }) => id === endingId);

  const change = (part: Partial<TypedLink>): void => setTyped((now) => ({ ...now, ...part }));
  const isPlain = isUnencryptedAddress(typed.url);
  const isReady = Boolean(typed.label.trim() && typed.url.trim()) && (!isPlain || typed.isPlain);
  const add = (): Promise<boolean> => act(async () => {
    const sent = typed;
    const { link, token, said } = await own.change(() => linkComputer(call, sent), () => ({ linkedComputers: 1 }));
    // The app can have gone to another computer meanwhile
    if (shownOwn.current === own) {
      setLinks((all) => [link, ...without(link)(all)]);
      setMade({ link, token });
      setTyped((now) => (now === sent ? NO_LINK : now));
    }
    return said;
  });
  const end = (link: LinkedComputer): Promise<boolean> => act(async () => {
    const { said } = await own.change(() => endLink(call, link), ({ wasLinked }): { linkedComputers?: number } => (wasLinked ? { linkedComputers: 1 } : {}));
    setLinks(without(link));
    setEntering(without(link));
    return said;
  });

  if (reading?.isOff) {
    return <ModuleOffNotice client={client} call={call} moduleId={LINKED_COMPUTERS_MODULE} onOn={() => load({ isByPerson: true })} onError={tellError}>Links to other computers are switched off.</ModuleOffNotice>;
  }
  return (
    <div className="gv-dest-grid">
      <form
        className="gv-card"
        onSubmit={(event) => {
          event.preventDefault();
          if (isReady && !isOff) void add();
        }}
      >
        <strong>Link a Computer</strong>
        <div className="gv-muted" style={SMALL}>{WORDS.about}</div>
        <Field label="Name"><input className="gv-input" value={typed.label} onChange={(event) => change({ label: event.target.value })} /></Field>
        <Field label="Address">
          <input {...AS_TYPED} className="gv-input" placeholder={WORDS.example} value={typed.url} onChange={(event) => change({ url: event.target.value })} />
        </Field>
        {isPlain && (
          <label className="gv-check-label">
            <input type="checkbox" checked={typed.isPlain} onChange={(event) => change({ isPlain: event.target.checked })} />
            {WORDS.plain}
          </label>
        )}
        <Field label={WORDS.level}>
          <select className="gv-select" value={typed.level} onChange={(event) => change({ level: event.target.value as PermissionMode })}>
            {LINK_LEVELS.map((mode) => <option key={mode} value={mode}>{linkLevelName(mode)}</option>)}
          </select>
        </Field>
        <Field label={`${WORDS.token} (optional)`} help={WORDS.aboutToken}>
          <SecretInput {...AS_TYPED} className="gv-input gv-mono" autoComplete="new-password" value={typed.token} onText={(token) => change({ token })} />
        </Field>
        <button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || !isReady}>Link It</button>
        {made && isLinked(made.link) && (
          <div className="gv-dest-stack" style={{ gap: 4 }}>
            <div style={SMALL}>{aboutOwnToken(made.link.label)}</div>
            <OneTimeSecret text={made.token} onHide={() => setMade(undefined)} onNotify={onNotify} />
          </div>
        )}
      </form>
      <div className="gv-card">
        <strong>Linked Computers{countOf(links.length)}</strong>
        <LoadStatusLine reading={reading} what="The links to other computers" onLoad={() => load({ isByPerson: true })} />
        {isUpToDate(reading) && links.length === 0 && <div className="gv-muted" style={SMALL}>None is linked yet.</div>}
        {[...links, ...entering.filter((link) => reading?.isShown && !isLinked(link))].sort((one, other) => other.createdAt - one.createdAt).map((link) => {
          const isEnded = !isLinked(link);
          return (
            <div key={link.id} className="gv-dest-stack" data-row={link.id} style={{ gap: 4 }}>
              <div style={{ ...SMALL, overflowWrap: 'anywhere' }}>
                <strong>{link.label}</strong> {link.url} <span className="gv-muted">· {isEnded ? WORDS.ended : `at most ${linkLevelName(link.modeCeiling)}`}</span>
              </div>
              <div className="gv-row-wrap">
                <TokenOf
                  link={link}
                  isOff={isOff || isEnded}
                  onOpen={(isOpen) => setEntering((all) => (isOpen ? [...all, link] : without(link)(all)))}
                  onStore={(token) => act(() => storeTokenOfLink(call, link, token))}
                />
                {!isEnded && <button type="button" className="gv-btn" aria-label={`End the link to ${link.label}`} disabled={isOff} onClick={() => setEnding(link.id)}>End it</button>}
              </div>
            </div>
          );
        })}
      </div>
      <ConfirmDialog
        open={ending !== undefined}
        title={`End the Link to ${ending?.label ?? ''}?`}
        message={WORDS.aboutEnding}
        confirmLabel="End It"
        danger
        onCancel={() => setEnding(undefined)}
        onConfirm={() => {
          setEnding(undefined);
          if (ending) void end(ending);
        }}
      />
    </div>
  );
}
