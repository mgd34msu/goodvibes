/** What a plugin writes to its log, kept current while it is shown. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PluginLog } from '@goodvibes/contracts';
import { followPluginLog, type GoodVibesClient, type ProgramRpcCall } from '@goodvibes/client-runtime';
import { READ, readingAfter, type Reading } from '../lib/use-readings.ts';
import { quietly } from '../lib/step-up-rpc.ts';
import { LoadStatusLine } from './LoadStatusLine.tsx';

const TONES: ReadonlyMap<string, string> = new Map([
  ['warn', 'var(--warn)'],
  ['error', 'var(--bad)'],
]);

function writtenAt(timestamp: number): string {
  const at = new Date(timestamp);
  return at.toDateString() === new Date().toDateString() ? at.toLocaleTimeString() : at.toLocaleString();
}

export function PluginLogView({ client, call, pluginId, kind, name }: {
  readonly client: GoodVibesClient;
  readonly call: ProgramRpcCall;
  readonly pluginId: string;
  readonly kind: string | undefined;
  readonly name: string;
}) {
  const [log, setLog] = useState<PluginLog | null>(null);
  const [reading, setReading] = useState<Reading>();
  /** Counts how often the person asked for it. */
  const [asked, setAsked] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const isAtEnd = useRef(true);
  const latestCall = useRef(call);
  latestCall.current = call;

  useEffect(() => {
    let isByPerson = true;
    let isOver = false;
    const end = followPluginLog(client, async (method, params) => {
      const isFollowing = !isByPerson;
      isByPerson = false;
      try {
        return await (isFollowing ? quietly(client) : latestCall.current)(method, params);
      } catch (err) {
        if (!isOver) setReading((before) => readingAfter(before, err, isFollowing));
        throw err;
      }
    }, {
      pluginId,
      kind,
      onLog: (next) => {
        setLog(next);
        setReading(READ);
      },
      // How it stands is known above, where it is seen whether it waits for the passkey.
      onProblem: () => {},
    });
    return () => {
      isOver = true;
      end();
    };
  }, [client, pluginId, kind, asked]);

  // New lines are followed unless somebody has scrolled up to read older ones.
  useLayoutEffect(() => {
    if (box.current && isAtEnd.current) box.current.scrollTop = box.current.scrollHeight;
  }, [log]);

  return (
    <>
      <LoadStatusLine reading={reading} what="The lines of this log" onLoad={() => setAsked(asked + 1)} />
      {log && (
        <div
          ref={box}
          className="gv-plugin-log gv-mono"
          role="log"
          aria-label={`Log of ${name}`}
          tabIndex={0}
          onScroll={({ currentTarget: { scrollHeight, scrollTop, clientHeight } }) => {
            isAtEnd.current = scrollHeight - scrollTop - clientHeight < 4;
          }}
        >
          {log.dropped > 0 && (
            <div className="gv-muted">{log.dropped === 1 ? '1 older line is' : `${log.dropped} older lines are`} not kept.</div>
          )}
          {log.lines.length === 0 && <div className="gv-muted">Nothing has been written yet.</div>}
          {log.lines.map(({ level, message, timestamp }, index) => (
            <div key={log.dropped + index}>
              <span className="gv-muted">{writtenAt(timestamp)}</span>{' '}
              <span style={{ color: TONES.get(level) ?? 'var(--text-3)' }}>{level}</span>{' '}
              {message}
            </div>
          ))}
        </div>
      )}
    </>
  );
}
