/** What a plugin writes to its log, kept current while it is shown. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PluginLog } from '@goodvibes/contracts';
import { followPluginLog, type GoodVibesClient, type ProgramRpcCall } from '@goodvibes/client-runtime';

const TONES: ReadonlyMap<string, string> = new Map([
  ['warn', 'var(--warn)'],
  ['error', 'var(--bad)'],
]);

function writtenAt(timestamp: number): string {
  const at = new Date(timestamp);
  return at.toDateString() === new Date().toDateString() ? at.toLocaleTimeString() : at.toLocaleString();
}

export function PluginLogView({ client, call, pluginId, name }: {
  readonly client: GoodVibesClient;
  readonly call: ProgramRpcCall;
  readonly pluginId: string;
  readonly name: string;
}) {
  const [log, setLog] = useState<PluginLog | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const isAtEnd = useRef(true);
  const latestCall = useRef(call);
  latestCall.current = call;

  useEffect(() => {
    setLog(null);
    setProblem(null);
    return followPluginLog(client, (method, params) => latestCall.current(method, params), {
      pluginId,
      onLog: (next) => {
        setLog(next);
        setProblem(null);
      },
      onProblem: setProblem,
    });
  }, [client, pluginId]);

  // New lines are followed unless somebody has scrolled up to read older ones.
  useLayoutEffect(() => {
    if (box.current && isAtEnd.current) box.current.scrollTop = box.current.scrollHeight;
  }, [log]);

  return (
    <>
      {problem && <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>{problem}</div>}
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
          {log.lines.length === 0 && <div className="gv-muted">Nothing has been written since the service was started.</div>}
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
