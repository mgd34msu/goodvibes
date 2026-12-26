/** The Workers of the account at Cloudflare, and whether the one of GoodVibes answers. */
import { useState, type FormEvent } from 'react';
import type { CloudflarePart } from '../lib/cloudflare.ts';
import { CloudflareList, useCloudflareRead } from './CloudflareList.tsx';
import { AS_TYPED, Field } from './FormField.tsx';

interface Worker {
  readonly id: string;
  readonly modifiedOn?: string | undefined;
}

export function CloudflareWorkers({ client, call, act, isOff, changes, accountId }: CloudflarePart & { readonly accountId: string }) {
  const list = useCloudflareRead<Worker>({ client, changes }, 'cloudflare.workers.list', { accountId }, ({ workers }: { readonly workers: readonly Worker[] }) => workers);
  const [address, setAddress] = useState('');
  const check = (event: FormEvent): void => {
    event.preventDefault();
    const workerBaseUrl = address.trim();
    void act(async () => {
      const { workerHealth } = await call('cloudflare.worker.verify', { workerBaseUrl }) as { readonly workerHealth?: { readonly ok: boolean; readonly error?: string } };
      if (!workerHealth?.ok) throw new Error(workerHealth?.error ?? `${workerBaseUrl} did not answer.`);
      return `${workerBaseUrl} answers.`;
    });
  };
  return (
    <>
      <CloudflareList list={list} what="The Workers" none="There are no Workers in this account." textOf={({ id }) => id}>
        {({ id, modifiedOn }) => (
          <div className="gv-row-between">
            <strong style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{id}</strong>
            {modifiedOn && <span className="gv-muted">changed on {new Date(modifiedOn).toLocaleDateString()}</span>}
          </div>
        )}
      </CloudflareList>
      <form className="gv-row-wrap" style={{ alignItems: 'end' }} onSubmit={check}>
        <Field label="Address of a Worker for GoodVibes">
          <input {...AS_TYPED} className="gv-input" placeholder="https://…" value={address} onChange={(event) => setAddress(event.target.value)} />
        </Field>
        <button type="submit" className="gv-btn" disabled={isOff || !address.trim()}>Does it answer?</button>
      </form>
    </>
  );
}
