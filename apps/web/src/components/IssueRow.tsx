/** An issue on Jira or Linear in a list. Its title opens it in the browser, and its status is a button with what that can be changed to. */
import { useEffect, useState } from 'react';
import {
  jiraFieldsMissing,
  NO_OTHER_STATUS,
  type GoodVibesClient,
  type IssueStatusChoice,
  type JiraFieldValues,
  type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import { openExternalUrl } from '../lib/desktop-actions.ts';
import { takenOut, useKeptForm, useSending } from '../lib/form-draft.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { useReadings, type WhyRead } from '../lib/use-readings.ts';
import { JiraFields } from './JiraFields.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

interface IssueRowProps {
  readonly client: GoodVibesClient | null;
  readonly hostId: string;
  /** What people call it by, such as ENG-12. */
  readonly name: string;
  readonly title: string;
  readonly status: string;
  readonly url: string | undefined;
  readonly readStatuses: (call: ProgramRpcCall) => Promise<readonly IssueStatusChoice[]>;
  readonly changeStatus: (call: ProgramRpcCall, choice: IssueStatusChoice, values: JiraFieldValues) => Promise<unknown>;
  /** The choice with more to fill in, when the change was refused and that can be the reason. */
  readonly withMore?: ((call: ProgramRpcCall, choice: IssueStatusChoice, refusal: unknown) => Promise<IssueStatusChoice | undefined>) | undefined;
  readonly onChanged: (status: string) => void;
  readonly onNotify: Notify;
}

function NewStatus({ client, hostId, name, readStatuses, changeStatus, withMore, onChanged, onNotify }: IssueRowProps) {
  const form = `status ${name}`;
  const [choices, setChoices] = useState<readonly IssueStatusChoice[]>();
  /** The one that something has to be filled in for. */
  const [begun, setBegun] = useState<IssueStatusChoice>();
  /** The IDs of the fields the person took into the form. */
  const [added, setAdded] = useState<readonly string[]>([]);
  const [values, type] = useKeptForm(hostId, form);
  const [isSending, send] = useSending(`${hostId}:${form}`, onNotify);
  const { readings, load } = useReadings(client);
  const read = (why: WhyRead): void => void load('statuses', async (from, isNewest) => {
    const answer = await readStatuses((method, params) => from.call(method, params));
    if (!isNewest()) return false;
    setChoices(answer);
    return true;
  }, why);
  useEffect(() => read({ isByPerson: true }), [client]);

  const change = (choice: IssueStatusChoice): void => {
    if (!client) return;
    const isOut = takenOut(values);
    const call: ProgramRpcCall = (method, params) => client.call(method, params);
    void send(async () => {
      await changeStatus(call, choice, values).catch(async (err: unknown) => {
        const whole = await withMore?.(call, choice, err);
        if (whole) {
          setChoices((all) => all?.map((one) => (one.id === whole.id ? whole : one)));
          setBegun(whole);
        }
        throw err;
      });
      if (choice.fields.length > 0) type(isOut);
      onChanged(choice.status);
      return `The status of ${name} is now ${choice.status}`;
    });
  };
  if (!choices) return <LoadStatusLine reading={readings['statuses']} what="The statuses" onLoad={() => read({ isByPerson: true })} />;
  if (choices.length === 0) return <div className="gv-muted">{NO_OTHER_STATUS}</div>;
  return (
    <>
      <div className="gv-row-wrap" role="group" aria-label={`New status of ${name}`}>
        {choices.map((choice) => (
          <button
            key={choice.id}
            type="button"
            className="gv-btn"
            style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}
            aria-expanded={choice.fields.length > 0 ? choice === begun : undefined}
            disabled={!client || isSending}
            onClick={() => {
              if (choice.fields.length > 0) setBegun(choice === begun ? undefined : choice);
              else change(choice);
            }}
          >
            {choice.label}
          </button>
        ))}
      </div>
      {begun && (
        <form
          data-kept
          className="gv-dest-stack"
          style={{ gap: 8 }}
          onSubmit={(event) => {
            event.preventDefault();
            change(begun);
          }}
        >
          <JiraFields
            fields={begun.fields}
            isForStatus
            values={values}
            added={added}
            onValue={(id, value) => type(() => ({ [id]: value }))}
            onAdd={(id) => setAdded((ids) => [...ids, id])}
          />
          <button type="submit" className="gv-btn gv-btn-accent" style={{ alignSelf: 'flex-start' }} disabled={!client || isSending || jiraFieldsMissing(begun.fields, values).length > 0}>
            {isSending ? 'Changing…' : `Change to ${begun.status}`}
          </button>
        </form>
      )}
    </>
  );
}

export function IssueRow(props: IssueRowProps) {
  const { name, title, status, url, onChanged } = props;
  const [isOpen, setOpen] = useState(false);
  return (
    <>
      <div className="gv-row">
        <button type="button" className="gv-nav-item" style={{ whiteSpace: 'normal', minWidth: 0 }} disabled={!url} onClick={() => { if (url) void openExternalUrl(url); }}>
          <span style={{ overflowWrap: 'anywhere' }}><strong>{name}</strong> {title}</span>
        </button>
        <button
          type="button"
          className="gv-btn"
          style={{ flex: 'none', maxWidth: '50%', whiteSpace: 'normal', overflowWrap: 'anywhere' }}
          aria-expanded={isOpen}
          aria-label={`Status of ${name}: ${status}`}
          title="Change the status"
          onClick={() => setOpen(!isOpen)}
        >
          {status}
        </button>
      </div>
      {isOpen && (
        <NewStatus
          {...props}
          onChanged={(changed) => {
            setOpen(false);
            onChanged(changed);
          }}
        />
      )}
    </>
  );
}
