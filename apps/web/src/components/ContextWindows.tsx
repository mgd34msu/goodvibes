/** How much of a chat a model takes in at once, and setting it where GoodVibes has it wrong. */
import { useEffect, useState } from 'react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import { useReadings } from '../lib/use-readings.ts';
import { WithFullRights } from '../lib/rights.ts';
import { emptiedSince } from '../lib/form-reset.ts';
import { useAct } from '../lib/use-action.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { AS_TYPED, Field } from './FormField.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

interface Resolved {
  readonly tokens: number;
  readonly provenance: string;
}

interface ContextWindowsAnswer {
  readonly resolved?: Resolved | undefined;
  readonly registry: { readonly overrides: Readonly<Record<string, number>> };
}

const KNOWN_FROM: Readonly<Record<string, string>> = {
  configured_cap: 'you set it',
  observed_limit: 'the provider refused more',
  accepted_floor: 'the provider took that much',
  provider_api: 'the provider says so',
  catalog: 'from the list of models',
  fallback: 'assumed, because nothing is known about this model',
};

const sizeLine = ({ tokens, provenance }: Resolved): string => {
  const from = KNOWN_FROM[provenance];
  return `${tokens.toLocaleString()} tokens${from ? `: ${from}` : ''}`;
};

export function ContextWindows({ client, call, isConnected, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  readonly onNotify: Notify;
}) {
  const [model, setModel] = useState('');
  const [tokens, setTokens] = useState('');
  const [set, setSet] = useState<Readonly<Record<string, number>>>({});
  const [found, setFound] = useState<Resolved & { readonly model: string }>();
  const { readings, read } = useReadings(client);
  const { act, isBusy } = useAct(client, onNotify, () => setFound(undefined));
  const name = model.trim();
  const wanted = Number(tokens);

  const readWindows = (of?: string): Promise<void> => read<ContextWindowsAnswer>(
    'windows', 'providers.contextWindows', of ? { model: of } : {},
    ({ resolved, registry }) => {
      setSet(registry.overrides);
      setFound(of && resolved ? { ...resolved, model: of } : undefined);
    },
  );
  useEffect(() => {
    if (isConnected) void readWindows();
  }, [client, isConnected]);

  const change = (of: string, size: number | null): void => {
    void act(async () => {
      const emptied = emptiedSince();
      await call('providers.contextWindows.setOverride', { model: of, tokens: size });
      if (size !== null) setTokens(emptied(tokens));
      await readWindows(of);
      return size === null ? `${of} has the size again that GoodVibes knows.` : `${of} takes ${size.toLocaleString()} tokens now.`;
    });
  };

  return (
    <div className="gv-card gv-dest-stack" style={{ gap: 8 }}>
      <strong>Context window of a model</strong>
      <span className="gv-muted" style={{ fontSize: 12 }}>
        How much of a chat the model takes in at once. GoodVibes shortens a chat before it gets longer than that, and has Ollama load a model with this size. Set it only when it is wrong, or when a model in Ollama should take more or less.
      </span>
      <div className="gv-row-wrap" style={{ alignItems: 'end' }}>
        <Field label="Model">
          <input
            {...AS_TYPED}
            className="gv-input gv-mono"
            placeholder="openai/gpt-5.2"
            value={model}
            onChange={(event) => setModel(event.target.value)}
          />
        </Field>
        <button type="button" className="gv-btn" disabled={!isConnected || !name} onClick={() => void readWindows(name)}>Look it up</button>
      </div>
      <LoadStatusLine reading={readings['windows']} what="The context windows" onLoad={() => void readWindows(name)} />
      {found && <div role="status"><code>{found.model}</code>: {sizeLine(found)}</div>}
      <WithFullRights><div className="gv-row-wrap" style={{ alignItems: 'end' }}>
        <Field label="Tokens it takes">
          <input
            className="gv-input"
            type="number"
            min={1_024}
            style={{ width: 170 }}
            placeholder="200000"
            value={tokens}
            onChange={(event) => setTokens(event.target.value)}
          />
        </Field>
        <button
          type="button"
          className="gv-btn gv-btn-accent"
          disabled={isBusy || !isConnected || !name || !Number.isInteger(wanted) || wanted <= 0}
          onClick={() => change(name, wanted)}
        >
          Set it
        </button>
      </div></WithFullRights>
      {Object.entries(set).map(([of, size]) => (
        <div key={of} className="gv-row-between" style={{ fontSize: 12 }}>
          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}><code>{of}</code>: {size.toLocaleString()} tokens, set by you</span>
          <WithFullRights><button type="button" className="gv-btn" disabled={isBusy || !isConnected} aria-label={`Remove the size you set for ${of}`} onClick={() => change(of, null)}>Remove</button></WithFullRights>
        </div>
      ))}
    </div>
  );
}
