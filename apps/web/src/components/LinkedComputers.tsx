/** Other computers with GoodVibes that chats can move to: linking one, the tokens both sides need, and ending a link. */
import { useState } from 'react';
import {
  aboutOwnToken, endLink, isUnencryptedAddress, LINK_LEVELS, LINK_WORDS as WORDS, linkComputer, LINKED_COMPUTERS_MODULE, linkLevelName,
  NO_LINK, readLinkedComputers, storeTokenOfLink, type LinkedComputer, type TypedLink,
} from '@goodvibes/client-runtime';
import type { PermissionMode } from '@goodvibes/contracts';
import { countOf, isRead, useReadingByItself, useReadings, type WhyRead } from '../lib/readings.ts';
import { useAct } from '../lib/use-act.ts';
import { useClientCalls, type ScreenPart } from '../lib/use-client-calls.ts';
import { AS_TYPED, Field } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { ReadingLine } from './ReadingLine.tsx';
import { SecretInput } from './SecretInput.tsx';
import { ShownOnce } from './ShownOnce.tsx';
import { SwitchedOff } from './SwitchedOff.tsx';

const SMALL = { fontSize: 12 } as const;

function TokenOf({ link, isOff, onStore }: { readonly link: LinkedComputer; readonly isOff: boolean; readonly onStore: (token: string) => Promise<boolean> }) {
  const [text, setText] = useState<string>();
  if (text === undefined) return <button type="button" className="gv-btn" disabled={isOff} onClick={() => setText('')}>Enter its token…</button>;
  return (
    <form
      className="gv-row"
      style={{ width: '100%' }}
      onSubmit={(event) => {
        event.preventDefault();
        if (text.trim() && !isOff) void onStore(text).then((isStored) => { if (isStored) setText(undefined); });
      }}
    >
      <SecretInput {...AS_TYPED} className="gv-input gv-mono" autoFocus autoComplete="new-password" aria-label={`Token that ${link.label} made for this computer`} value={text} onText={setText} />
      <button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || !text.trim()}>Store it</button>
      <button type="button" className="gv-btn" onClick={() => setText(undefined)}>Leave it</button>
    </form>
  );
}

export function LinkedComputers({ client, call, isConnected, onNotify }: ScreenPart) {
  const [links, setLinks] = useState<readonly LinkedComputer[]>([]);
  const [typed, setTyped] = useState(NO_LINK);
  const [made, setMade] = useState<{ readonly label: string; readonly token: string }>();
  const [ending, setEnding] = useState<LinkedComputer>();
  const { readings, load: read } = useReadings(client);
  const { tellError } = useClientCalls(client, onNotify);
  const { act, isBusy } = useAct(client, onNotify, () => {
    setLinks([]);
    setTyped(NO_LINK);
    setMade(undefined);
    setEnding(undefined);
  });
  const reading = readings['links'];
  const isOff = isBusy || !isConnected;
  const load = (why: WhyRead): void => void read('links', async (from, isNewest) => {
    const now = await readLinkedComputers((method, params) => from.call(method, params));
    if (!isNewest()) return false;
    setLinks(now);
    return true;
  }, why);
  useReadingByItself(client, isConnected, undefined, load);

  const change = (part: Partial<TypedLink>): void => setTyped((now) => ({ ...now, ...part }));
  const isPlain = isUnencryptedAddress(typed.url);
  const isReady = Boolean(typed.label.trim() && typed.url.trim()) && (!isPlain || typed.isPlain);
  const add = (): Promise<boolean> => act(async () => {
    const sent = typed;
    const { token, said } = await linkComputer(call, sent);
    setMade({ label: sent.label.trim(), token });
    setTyped((now) => (now === sent ? NO_LINK : now));
    load({ isChanged: true });
    return said;
  });
  const end = (link: LinkedComputer): Promise<boolean> => act(async () => {
    const said = await endLink(call, link);
    load({ isChanged: true });
    return said;
  });

  if (reading?.isOff) {
    return <SwitchedOff client={client} call={call} moduleId={LINKED_COMPUTERS_MODULE} onOn={() => load({ isByPerson: true })} onError={tellError}>Links to other computers are switched off.</SwitchedOff>;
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
        {made && (
          <div className="gv-dest-stack" style={{ gap: 4 }}>
            <div style={SMALL}>{aboutOwnToken(made.label)}</div>
            <ShownOnce text={made.token} onHide={() => setMade(undefined)} onNotify={onNotify} />
          </div>
        )}
      </form>
      <div className="gv-card">
        <strong>Linked Computers{countOf(links.length)}</strong>
        <ReadingLine reading={reading} what="The links to other computers" onLoad={() => load({ isByPerson: true })} />
        {isRead(reading) && links.length === 0 && <div className="gv-muted" style={SMALL}>None is linked yet.</div>}
        {links.map((link) => (
          <div key={link.id} className="gv-dest-stack" data-row={link.id} style={{ gap: 4 }}>
            <div style={{ ...SMALL, overflowWrap: 'anywhere' }}><strong>{link.label}</strong> {link.url} <span className="gv-muted">· at most {linkLevelName(link.modeCeiling)}</span></div>
            <div className="gv-row-wrap">
              <TokenOf link={link} isOff={isOff} onStore={(token) => act(() => storeTokenOfLink(call, link, token))} />
              <button type="button" className="gv-btn" aria-label={`End the link to ${link.label}`} disabled={isOff} onClick={() => setEnding(link)}>End it</button>
            </div>
          </div>
        ))}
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
