/** The records of a domain: where its names lead. */
import { useState, type FormEvent } from 'react';
import { Pencil, Trash2 } from 'lucide-react';
import type { CloudflareThing } from '@goodvibes/client-runtime/cloudflare';
import { DNS_CONTENT, isDnsType, isProxiable, type CloudflarePart, type DnsRecord, type DnsType } from '../lib/cloudflare.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { CloudflareList, useCloudflareRead } from './CloudflareList.tsx';
import { AS_TYPED, Field } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';

interface Typed {
  /** The record that is changed; missing for a new one. */
  readonly recordId?: string;
  readonly type: DnsType;
  readonly name: string;
  readonly content: string;
  readonly isProxied: boolean;
}

const NEW: Typed = { type: 'CNAME', name: '', content: '', isProxied: true };

export function CloudflareNames({ client, call, act, isOff, changes, zone }: CloudflarePart & { readonly zone: CloudflareThing }) {
  const zoneId = zone.id;
  const list = useCloudflareRead<DnsRecord>({ client, changes }, 'cloudflare.dns.list', { zoneId }, ({ records }: { readonly records: readonly DnsRecord[] }) => records);
  const [typed, setTyped] = usePlaceState<Typed>(`typed.cloudflare.record ${zoneId}`, NEW);
  const [leaving, setLeaving] = useState<DnsRecord>();
  const { recordId, type, name, content, isProxied } = typed;

  const save = (event: FormEvent): void => {
    event.preventDefault();
    void act(async () => {
      await call('cloudflare.dns.upsert', {
        zoneId, type, name: name.trim(), content: content.trim(),
        ...(recordId ? { recordId } : {}),
        ...(isProxiable(type) ? { proxied: isProxied } : {}),
      });
      return `Saved ${name.trim()}. It can take some minutes until it is known everywhere.`;
    }).then((isDone) => {
      if (!isDone) return;
      setTyped((now) => (now === typed ? NEW : now));
      list.load({ isChanged: true });
    });
  };
  const remove = (record: DnsRecord): void => {
    setLeaving(undefined);
    void act(async () => {
      await call('cloudflare.dns.delete', { zoneId, recordId: record.id });
      return `Deleted the ${record.type} record of ${record.name}.`;
    }).then((isDone) => {
      if (!isDone) return;
      setTyped((now) => (now.recordId === record.id ? NEW : now));
      list.load({ isChanged: true });
    });
  };

  return (
    <>
      <CloudflareList
        list={list}
        what="The records"
        none={`${zone.name} has no records.`}
        textOf={(record) => `${record.type} ${record.name} ${record.content}`}
      >
        {(record) => (
          <div className="gv-row-between">
            <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
              <strong>{record.type}</strong> {record.name} <span className="gv-muted">{record.content}{record.proxied && ', through Cloudflare'}</span>
            </span>
            <span className="gv-row">
              {isDnsType(record.type) && (
                <button
                  type="button"
                  className="gv-icon-btn"
                  aria-label={`Change ${record.type} ${record.name}`}
                  title="Change"
                  onClick={() => isDnsType(record.type) && setTyped({ recordId: record.id, type: record.type, name: record.name, content: record.content, isProxied: record.proxied })}
                >
                  <Pencil size={13} />
                </button>
              )}
              <button type="button" className="gv-icon-btn" aria-label={`Delete ${record.type} ${record.name}`} title="Delete" disabled={isOff} onClick={() => setLeaving(record)}>
                <Trash2 size={13} />
              </button>
            </span>
          </div>
        )}
      </CloudflareList>
      <form className="gv-dest-stack" style={{ gap: 8 }} onSubmit={save}>
        <strong>{recordId ? 'Change this record' : 'New record'}</strong>
        <div className="gv-row-wrap" style={{ alignItems: 'flex-end' }}>
          <Field label="Type">
            <select
              className="gv-select"
              value={type}
              onChange={(event) => isDnsType(event.target.value) && setTyped({ ...typed, type: event.target.value })}
            >
              {Object.keys(DNS_CONTENT).map((known) => <option key={known} value={known}>{known}</option>)}
            </select>
          </Field>
          <div style={{ flex: 1, minWidth: 160 }}>
            <Field label="Name">
              <input {...AS_TYPED} className="gv-input" placeholder={`app.${zone.name}`} value={name} onChange={(event) => setTyped({ ...typed, name: event.target.value })} />
            </Field>
          </div>
        </div>
        <Field label={DNS_CONTENT[type]}>
          <input {...AS_TYPED} className="gv-input" value={content} onChange={(event) => setTyped({ ...typed, content: event.target.value })} />
        </Field>
        {isProxiable(type) && (
          <label className="gv-check-label">
            <input type="checkbox" checked={isProxied} onChange={(event) => setTyped({ ...typed, isProxied: event.target.checked })} />
            Through Cloudflare, which hides the address behind it
          </label>
        )}
        <div className="gv-row">
          <button type="submit" className="gv-btn" disabled={isOff || !name.trim() || !content.trim()}>{recordId ? 'Save' : 'Add it'}</button>
          {recordId && <button type="button" className="gv-btn" onClick={() => setTyped(NEW)}>Cancel</button>}
        </div>
      </form>
      <ConfirmDialog
        open={leaving !== undefined}
        title="Delete this record?"
        message={`${leaving?.type ?? ''} ${leaving?.name ?? ''} no longer leads to ${leaving?.content ?? ''}.`}
        confirmLabel="Delete"
        danger
        onConfirm={() => leaving && remove(leaving)}
        onCancel={() => setLeaving(undefined)}
      />
    </>
  );
}
