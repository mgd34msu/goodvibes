/**
 * ActionSheet: one action of a slash command, drawn from its description
 * (lib/generated/command-actions.ts): the same blanks as pick-lists, switches
 * and fields, grouped by the terminal's steps (a long step of usual settings
 * folded under "More settings"), a blank shown only while the choice it
 * belongs to is made, the same sentence above the button, and after it runs
 * the same "what happened" line with the terminal line under it. A choice the
 * browser cannot make (a rule that lasts one terminal session) is not drawn.
 *
 * An action whose description names a `preview` method (a schedule described
 * in words, a trigger's definition) is read by the daemon first: the sheet
 * shows what will be kept, and the button keeps exactly that. The owner's
 * press is sent with the explicit-user-request claim (lib/goodvibes.ts
 * invokeOwnerMethod), which the payment and grant handlers require. No action
 * text is written here.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  actionButton,
  actionDoneLine,
  actionSentence,
  effectiveRisk,
  listOperatorInput,
  operatorInputFromValues,
  renderTypedLine,
  riskSentences,
  riskWords,
  rowsFromOutput,
  withoutSecrets,
} from '@goodvibes/engine/terminal-shell/command-actions/data';
import { COMMAND_ACTIONS } from '../../lib/generated/command-actions';
import { asActionShape, asCommandShape, type ActionData, type CommandActionsData, type InputData } from '../../lib/command-actions-types';
import { invokeMethod, invokeOwnerMethod } from '../../lib/goodvibes';
import { capabilityByAction, currentCapabilities, namedByCaller, shownInBrowser, useCapabilityIndex } from '../../lib/place-capabilities';
import { lastChosenProject } from '../../lib/place-project';
import { formatError } from '../../lib/errors';
import { useToast } from '../../lib/toast';
import { Button } from '../ui/Button';
import { DateField } from '../ui/DateField';
import { Dialog } from '../ui/Dialog';
import { Field, Input, Textarea } from '../ui/Field';
import { Radio } from '../ui/Radio';
import { Select } from '../ui/Select';

/**
 * The command and action a sheet draws. What the action is and where it runs is the daemon's (`capabilities.list`, read
 * at run time: lib/place-capabilities.ts), so a capability no slash command carries, or one moved since the generated
 * data was written, has its sheet; the generated slash commands only say how it is typed, and stand in until the
 * daemon's list is read.
 */
export function findCommandAction(command: string, actionId: string): { readonly command: CommandActionsData; readonly action: ActionData; readonly typed: boolean } | undefined {
  const described = COMMAND_ACTIONS.commands.find((entry) => entry.name === command);
  const generated = described?.actions.find((entry) => entry.id === actionId);
  const fromDaemon = capabilityByAction(currentCapabilities(), command, actionId);
  if (fromDaemon) {
    return {
      command: described ?? { name: fromDaemon.command.name, title: fromDaemon.command.title, summary: fromDaemon.command.title, group: fromDaemon.group, actions: [] },
      action: fromDaemon.action,
      typed: generated !== undefined,
    };
  }
  return described && generated ? { command: described, action: generated, typed: true } : undefined;
}

/** Call a read the generated data names (a list's source, a preview): the contract check holds every name to a real method. */
function invokeNamed(method: string, input: Record<string, unknown>): Promise<unknown> {
  // The method id comes from the generated data, not a literal, so it is passed through the typed signature as itself.
  return invokeMethod(method as Parameters<typeof invokeMethod>[0], input as never) as Promise<unknown>;
}

/**
 * A capability run (or a list a capability reads) for the project chosen on the rail (lib/place-project.ts), as the
 * places and the palette's capability runner send it: a sheet opened anywhere acts on the same project.
 */
function withChosenProject(method: string, input: Record<string, unknown>): Record<string, unknown> {
  const project = lastChosenProject();
  if (!project) return input;
  if (method === 'capabilities.run' && input.workingDirectory === undefined) return { ...input, workingDirectory: project };
  // A worktree action's list ("The worktrees of this project") is the daemon's worktrees.snapshot, which takes the
  // project by name, as the Code and changes place sends it.
  if (method === 'worktrees.snapshot' && input.project === undefined) return { ...input, project };
  return input;
}


/** A choice the browser cannot make: one that lasts only one terminal session. */
function sessionOnly(action: ActionData, input: InputData, value: string): string | undefined {
  if (typeof action.lasts !== 'object' || action.lasts.byInput !== input.id || !Array.isArray(input.choices)) return undefined;
  const choice = input.choices.find((entry) => entry.value === value);
  return choice?.lasts === 'session' ? 'Done from the terminal app whose session it is.' : undefined;
}

/** The values a form opens with: what is given, then each blank's usual value (the places' forms open the same way). */
export function initialValues(action: ActionData, prefill: Readonly<Record<string, string>>): Record<string, string> {
  const values: Record<string, string> = {};
  for (const input of action.inputs) {
    if (Object.hasOwn(prefill, input.id) && prefill[input.id] !== undefined) { values[input.id] = prefill[input.id]!; continue; }
    if (input.required === true) continue;
    const usual = input.required.default;
    // The usual choice when the browser can make it; else the first one it can.
    if (sessionOnly(action, input, usual) && Array.isArray(input.choices)) {
      values[input.id] = input.choices.find((choice) => !sessionOnly(action, input, choice.value))?.value ?? usual;
    } else values[input.id] = usual;
  }
  return values;
}

/** The values of the blanks shown now: one hidden by an earlier choice is not sent, whatever it held. */
export function shownValues(action: ActionData, values: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const input of action.inputs) {
    if (!shownInBrowser(input, values)) continue;
    const value = Object.hasOwn(values, input.id) ? values[input.id] : undefined;
    if (value !== undefined && value !== '') out[input.id] = value;
  }
  return out;
}

/** The local `YYYY-MM-DDTHH:MM` a date field shows for a kept ISO time ('' for none or text it cannot read). */
function localDateTime(iso: string): string {
  if (!iso) return '';
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

function ListBlank({ input, values, onChange, onLabel, placeholder }: {
  readonly input: InputData; readonly values: Readonly<Record<string, string>>; readonly onChange: (value: string) => void;
  /** The chosen row's name, which the sentence and the done line say instead of its id. */
  readonly onLabel: (label: string | undefined) => void; readonly placeholder?: string | undefined;
}) {
  // A live list, not fixed choices (Array.isArray does not narrow a readonly array).
  const list = input.choices && 'list' in input.choices ? input.choices : undefined;
  // The method that returns the list's rows, as the daemon describes the input (capabilities.list `listOperator`);
  // the generated data only for an action the daemon has not described.
  const described = (input as { readonly listOperator?: (typeof COMMAND_ACTIONS.lists)[string] }).listOperator;
  const operator = described ?? (list && Object.hasOwn(COMMAND_ACTIONS.lists, list.list) ? COMMAND_ACTIONS.lists[list.list] : undefined);
  const depValue = list?.dependsOn && Object.hasOwn(values, list.dependsOn) ? values[list.dependsOn] : undefined;
  const earlier = list?.dependsOn ? { [list.dependsOn]: depValue ?? '' } : {};
  const ready = list?.dependsOn ? Boolean(depValue) : true;
  const project = lastChosenProject() ?? '';
  const rows = useQuery({
    queryKey: ['command-actions', 'list', list?.list ?? '', JSON.stringify(earlier), project],
    enabled: ready && operator !== undefined && 'method' in operator,
    queryFn: async () => {
      if (!operator || !('method' in operator)) return [];
      return rowsFromOutput(operator.rows, await invokeNamed(operator.method, withChosenProject(operator.method, listOperatorInput(operator.input, earlier))), earlier);
    },
  });
  const value = (Object.hasOwn(values, input.id) ? values[input.id] : undefined) ?? '';
  const chosen = rows.data?.find((row) => row.value === value)?.label;
  useEffect(() => { onLabel(chosen); }, [chosen, onLabel]);
  if (!operator || !('method' in operator) || (list?.allowOther && (rows.data?.length ?? 0) === 0)) {
    return <Input aria-label={input.label} value={value} placeholder={placeholder ?? list?.allowOther?.reason ?? input.help} onChange={(event) => onChange(event.target.value)} />;
  }
  return (
    <Select
      aria-label={input.label}
      value={value}
      onChange={onChange}
      placeholder={rows.isLoading ? 'Reading…' : !ready ? 'Choose the earlier blank first' : rows.isError ? 'Could not read the list' : (rows.data?.length ?? 0) === 0 ? 'None yet' : input.help}
      options={(rows.data ?? []).map((row) => ({ value: row.value, label: row.state ? `${row.label} (${row.state})` : row.label }))}
    />
  );
}

/** One blank of an action's form, drawn from its description (a place's form draws the same blanks). */
export function Blank({ action, input, values, onChange, onLabel, current }: {
  readonly action: ActionData; readonly input: InputData; readonly values: Readonly<Record<string, string>>;
  readonly onChange: (value: string) => void; readonly onLabel: (label: string | undefined) => void; readonly current?: string | undefined;
}) {
  const value = (Object.hasOwn(values, input.id) ? values[input.id] : undefined) ?? '';
  const help = input.required === true ? input.help : `${input.help}. Usual: ${input.required.defaultMeans}.`;
  const placeholder = current ? `Now: ${current}` : undefined;
  if (Array.isArray(input.choices)) {
    const choices = input.choices;
    if (choices.length <= 4) {
      return (
        <fieldset className="gv-action-sheet__choices">
          <legend>{input.label}</legend>
          {/* A choice only a terminal session can make (a rule that lasts one session) is not drawn here. */}
          {choices.filter((choice) => sessionOnly(action, input, choice.value) === undefined).map((choice) => (
            <div key={choice.value} className="gv-action-sheet__choice">
              <Radio name={`${action.id}-${input.id}`} checked={value === choice.value} onChange={() => onChange(choice.value)}>
                {choice.label}{choice.risk && choice.risk !== 'none' ? ` (${riskWords(choice.risk)})` : ''}
              </Radio>
              {choice.help ? <p className="gv-action-sheet__hint">{choice.help}</p> : null}
            </div>
          ))}
        </fieldset>
      );
    }
    const usual = input.required !== true && input.required.default === '' ? [{ value: '', label: input.required.defaultMeans }] : [];
    // The chosen answer's sentence under the list, as each radio answer carries its own.
    const chosenHelp = choices.find((choice) => choice.value === value)?.help;
    return (
      <Field label={input.label} help={chosenHelp ? (help ? `${help} ${chosenHelp}` : chosenHelp) : help}>
        <Select aria-label={input.label} value={value} onChange={onChange} options={[...usual, ...choices.filter((choice) => sessionOnly(action, input, choice.value) === undefined).map((choice) => ({ value: choice.value, label: choice.label }))]} />
      </Field>
    );
  }
  if (input.choices) {
    return (
      <Field label={input.label} help={help}>
        <ListBlank input={input} values={values} onChange={onChange} onLabel={onLabel} placeholder={placeholder} />
      </Field>
    );
  }
  if (input.kind === 'date-time') {
    return (
      <Field label={input.label} help={help}>
        <DateField
          time
          aria-label={input.label}
          value={localDateTime(value)}
          onChange={(local) => {
            const at = local ? new Date(local) : null;
            onChange(at && !Number.isNaN(at.getTime()) ? at.toISOString() : '');
          }}
        />
      </Field>
    );
  }
  const repeats = 'flag' in input.typed && input.typed.repeats === true;
  if (repeats || input.kind === 'list' || input.kind === 'long-text') {
    return (
      <Field label={input.label} help={repeats || input.kind === 'list' ? `${help} One per line.` : help}>
        <Textarea
          aria-label={input.label}
          className={input.kind === 'secret' ? 'gv-action-sheet__secret' : undefined}
          value={value}
          rows={input.kind === 'long-text' ? 3 : 2}
          placeholder={placeholder ?? input.freeTextReason ?? input.help}
          onChange={(event) => onChange(event.target.value)}
        />
      </Field>
    );
  }
  return (
    <Field label={input.label} help={help}>
      <Input
        aria-label={input.label}
        type={input.kind === 'secret' ? 'password' : 'text'}
        inputMode={input.kind === 'number' || input.kind === 'money' ? 'decimal' : undefined}
        autoComplete="off"
        value={value}
        placeholder={placeholder ?? input.freeTextReason ?? input.help}
        onChange={(event) => onChange(event.target.value)}
      />
    </Field>
  );
}

/** The blanks by step: a step whose blanks all have a usual value and that holds four or more is folded. */
export function stepGroups(action: ActionData, shown: readonly InputData[]): readonly { readonly key: string; readonly title?: string | undefined; readonly folded: boolean; readonly inputs: readonly InputData[] }[] {
  const steps = [...new Set(shown.map((input) => input.step ?? 0))].sort((a, b) => a - b);
  const titled = steps.filter((step) => step > 0).length > 1;
  return steps.map((step) => {
    const inputs = shown.filter((input) => (input.step ?? 0) === step);
    return {
      key: String(step),
      title: titled && step > 0 ? action.stepTitles?.[step - 1] : undefined,
      folded: inputs.length >= 4 && inputs.every((input) => input.required !== true),
      inputs,
    };
  });
}

interface Preview { readonly key: string; readonly summary: string; readonly input: Readonly<Record<string, unknown>> }

function readPreview(output: unknown): { summary: string; input: Readonly<Record<string, unknown>> } {
  const record = output && typeof output === 'object' && !Array.isArray(output) ? output as Record<string, unknown> : {};
  const input = record.input && typeof record.input === 'object' && !Array.isArray(record.input) ? record.input as Record<string, unknown> : null;
  if (typeof record.summary !== 'string' || !input) throw new Error('The daemon did not say what it would keep. Nothing was kept.');
  return { summary: record.summary, input };
}

export interface ActionSheetProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly command: string;
  readonly action: string;
  /** Blanks the row already knows (its server, its tool). */
  readonly prefill?: Readonly<Record<string, string>>;
  /** What the thing holds now, by blank id, shown in a blank left empty ("Now: …"): an editor's current values. */
  readonly current?: Readonly<Record<string, string>>;
  /** Called after the action ran, so the screen that opened the sheet reads again. */
  readonly onDone?: () => void;
}

export function ActionSheet({ open, onClose, command, action: actionId, prefill = {}, current = {}, onDone }: ActionSheetProps) {
  // The daemon's description of the action, read at run time; the sheet draws again when it arrives.
  useCapabilityIndex();
  const found = findCommandAction(command, actionId);
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [values, setValues] = useState<Record<string, string>>(() => (found ? initialValues(found.action, prefill) : {}));
  const [preview, setPreview] = useState<Preview | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  /** The names of the things chosen from live lists, by blank id: the sentence says a schedule's name, not its id. */
  const [labels, setLabels] = useState<Record<string, string>>({});
  const labelSetters = useMemo(() => new Map<string, (label: string | undefined) => void>(), []);
  const labelFor = (id: string) => {
    let setter = labelSetters.get(id);
    if (!setter) {
      setter = (label) => setLabels((now) => {
        if ((Object.hasOwn(now, id) ? now[id] : undefined) === label) return now;
        const next = { ...now };
        if (label === undefined) delete next[id]; else next[id] = label;
        return next;
      });
      labelSetters.set(id, setter);
    }
    return setter;
  };
  /** The reading or the refusal is scrolled into view when it arrives, beside the button. */
  const outcomeRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (preview || problem) outcomeRef.current?.scrollIntoView({ block: 'nearest' });
  }, [preview, problem]);
  const operator = found && 'method' in found.action.operator ? found.action.operator : undefined;
  const sent = useMemo(() => (found ? shownValues(found.action, values) : {}), [found, values]);
  const key = JSON.stringify(sent);
  const fresh = preview !== null && preview.key === key;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const check = useMutation({
    mutationFn: async () => {
      if (!operator?.preview) throw new Error('This action is not read first.');
      return { key, ...readPreview(await invokeNamed(operator.preview, { ...operatorInputFromValues(operator.fields, sent), zone })) };
    },
    onMutate: () => setProblem(null),
    onSuccess: (read) => setPreview(read),
    onError: (error: unknown) => { setPreview(null); setProblem(formatError(error)); },
  });
  const run = useMutation({
    mutationFn: async () => {
      if (!operator) throw new Error('This action is done from a terminal app.');
      if (operator.preview && !fresh) throw new Error('Check it again: what you gave changed since it was read.');
      return invokeOwnerMethod(operator.method, withChosenProject(operator.method, operator.preview && preview ? preview.input : operatorInputFromValues(operator.fields, sent)));
    },
    onMutate: () => setProblem(null),
    onSuccess: () => {
      if (!found) return;
      const shape = asActionShape(found.action);
      toast({
        title: actionDoneLine(shape, said) || found.action.label,
        description: `From a terminal: ${renderTypedLine(asCommandShape(found.command), found.action.id, withoutSecrets(shape, sent))}`,
        tone: 'success',
      });
      // What it changed shows in every screen and live list at once.
      void queryClient.invalidateQueries({ queryKey: ['command-screen'] });
      void queryClient.invalidateQueries({ queryKey: ['command-actions'] });
      onDone?.();
      onClose();
    },
    onError: (error: unknown) => setProblem(`${found?.action.label ?? 'Action'}: not done. ${formatError(error)}`),
  });
  const shown = useMemo(() => (found ? found.action.inputs.filter((input) => shownInBrowser(input, values)) : []), [found, values]);
  /** The words of a fixed choice ("Refuse every call") for the sentence; the blank that decides how long it lasts keeps its value. */
  const said = useMemo(() => {
    const out: Record<string, string> = { ...sent, ...labels };
    const lastsBy = found && typeof found.action.lasts === 'object' ? found.action.lasts.byInput : undefined;
    for (const input of found?.action.inputs ?? []) {
      const sentValue = Object.hasOwn(sent, input.id) ? sent[input.id] : undefined;
      if (!Array.isArray(input.choices) || input.id === lastsBy || sentValue === undefined) continue;
      const choice = input.choices.find((entry) => entry.value === sentValue);
      // Inside the sentence a caption loses its capital ("An image" → "an image"), as the terminal programs say it.
      if (choice) out[input.id] = /^[A-Z][a-z]+ [a-z]/.test(choice.label) ? `${choice.label.charAt(0).toLowerCase()}${choice.label.slice(1)}` : choice.label;
    }
    return out;
  }, [found, sent, labels]);
  // An input supplied from context (the program asking) is the person's to name here: required, with no default.
  const missing = shown.filter((input) => (input.required === true || namedByCaller(input)) && !(Object.hasOwn(values, input.id) && values[input.id]));
  if (!found) return null;
  const shape = asActionShape(found.action);
  const terminalOnly = 'terminalOnly' in found.action.operator ? found.action.operator.terminalOnly : undefined;
  const blocked = shown.map((input) => sessionOnly(found.action, input, (Object.hasOwn(values, input.id) ? values[input.id] : undefined) ?? '')).find(Boolean);
  const risk = effectiveRisk(shape, sent);
  const needsCheck = operator?.preview !== undefined && !fresh;
  const disabled = terminalOnly !== undefined || blocked !== undefined || missing.length > 0 || run.isPending || check.isPending;
  const set = (id: string) => (value: string) => setValues((now) => ({ ...now, [id]: value }));
  const blank = (input: InputData) => <Blank key={input.id} action={found.action} input={input} values={values} onChange={set(input.id)} onLabel={labelFor(input.id)} current={Object.hasOwn(current, input.id) ? current[input.id] : undefined} />;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={found.action.label}
      description={risk !== 'none' ? riskSentences(shape, sent) : undefined}
      footer={(
        <>
          <Button onClick={onClose}>Cancel</Button>
          {needsCheck ? (
            <Button variant="primary" disabled={disabled} onClick={() => check.mutate()}>{check.isPending ? 'Reading…' : 'Check'}</Button>
          ) : (
            <Button variant={risk === 'cannot-be-undone' ? 'danger' : 'primary'} disabled={disabled} onClick={() => run.mutate()}>
              {actionButton(shape)}
            </Button>
          )}
        </>
      )}
    >
      <div className="gv-action-sheet" data-command={found.command.name} data-action={found.action.id}>
        {stepGroups(found.action, shown).map((group) => (group.folded ? (
          <details key={group.key} className="gv-action-sheet__more">
            <summary>More settings{group.title ? <span className="gv-action-sheet__hint-inline"> · {group.title}</span> : null}</summary>
            <div className="gv-action-sheet__group">{group.inputs.map(blank)}</div>
          </details>
        ) : (
          <div key={group.key} className="gv-action-sheet__group">
            {group.title ? <p className="gv-action-sheet__step">{group.title}</p> : null}
            {group.inputs.map(blank)}
          </div>
        )))}
        <div ref={outcomeRef} className="gv-action-sheet__outcome">
          <p className="gv-action-sheet__sentence">{actionSentence(shape, said)}</p>
          {fresh && preview ? <p className="gv-action-sheet__preview" role="status">{preview.summary}</p> : null}
          {problem ? <p className="gv-action-sheet__problem" role="alert">{problem}</p> : null}
        </div>
        {terminalOnly ? <p className="gv-action-sheet__hint">{terminalOnly}</p> : null}
        {found.typed ? <p className="gv-action-sheet__line">From a terminal: <code>{renderTypedLine(asCommandShape(found.command), found.action.id, withoutSecrets(shape, sent))}</code></p> : null}
      </div>
    </Dialog>
  );
}
