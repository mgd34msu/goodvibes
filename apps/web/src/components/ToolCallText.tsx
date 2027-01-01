import { AnsiText } from '../lib/ansi-renderer.tsx';

/** The short text of a tool call, and why it failed. */
export function ToolCallText({ detail, error }: { readonly detail?: string | undefined; readonly error?: string | undefined }) {
  return (
    <>
      {detail && <pre className="gv-code"><AnsiText text={detail} /></pre>}
      {error && <div className="gv-text-danger" style={{ maxHeight: 320, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{error}</div>}
    </>
  );
}
