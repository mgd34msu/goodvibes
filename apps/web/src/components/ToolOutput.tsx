/** What a tool call of a reply gave back, such as what a command put out. It is fetched when its row is opened. */
import { useEffect, useState } from 'react';
import { whyNotDone, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { ToolActivitySummary, ToolOutputInfo } from '@goodvibes/contracts';
import { AnsiText } from '../lib/ansi-renderer.tsx';
import { errMsg } from '../lib/rpc-helpers.ts';
import { ToolCallText } from './ToolCallText.tsx';
import { ChangedLines } from './ChangedLines.tsx';

const HEIGHT_PX = 320;

function Output({ kind, text }: { readonly kind: ToolOutputInfo['kind']; readonly text: string }) {
  if (kind === 'diff') return <ChangedLines text={text} maxHeight={HEIGHT_PX} />;
  return (
    <pre className="gv-code" style={{ maxHeight: HEIGHT_PX, overflow: 'auto', overflowWrap: 'anywhere' }}>
      {/* A progress bar begins its line anew with a carriage return. */}
      <AnsiText text={text.replace(/\r\n?/g, '\n').replace(/\n$/, '')} />
    </pre>
  );
}

export function ToolOutput({ client, sessionId, turnId, tool, info }: {
  readonly client: GoodVibesClient;
  readonly sessionId: string;
  readonly turnId: string;
  readonly tool: ToolActivitySummary;
  readonly info: ToolOutputInfo;
}) {
  const { callId, detail, error } = tool;
  const [given, setGiven] = useState<{ readonly text: string | undefined }>();
  const [problem, setProblem] = useState<string>();
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let isLeft = false;
    setProblem(undefined);
    client.call<{ readonly outputs: ReadonlyArray<{ readonly callId: string; readonly text: string }> }>('session.toolOutputs', { sessionId, turnId, callIds: [callId] })
      .then(({ outputs }) => { if (!isLeft) setGiven({ text: outputs.find((one) => one.callId === callId)?.text }); })
      .catch((err: unknown) => { if (!isLeft) setProblem(errMsg(err)); });
    return () => { isLeft = true; };
  }, [client, sessionId, turnId, callId, tries]);

  const text = given?.text;
  const isSaid = (words: string | undefined): boolean => Boolean(words && text?.includes(words.trim()));
  return (
    <>
      <ToolCallText detail={isSaid(detail) ? undefined : detail} />
      {text !== undefined ? <Output kind={info.kind} text={text} /> : (
        <div className="gv-row-wrap gv-muted" role={problem === undefined ? 'status' : 'alert'} style={{ fontSize: 'var(--text-xs)' }}>
          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
            {problem !== undefined ? whyNotDone('What it gave back could not be loaded', problem) : given ? 'What it gave back is no longer kept.' : 'Loading what it gave back…'}
          </span>
          {problem !== undefined && <button type="button" className="gv-btn" onClick={() => setTries((now) => now + 1)}>Try again</button>}
        </div>
      )}
      <ToolCallText error={isSaid(error) ? undefined : error} />
    </>
  );
}
