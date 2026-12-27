/** The form that adds or changes an MCP server: its fields, what is typed in them, and what of it is to be saved. */
import {
  NEW_VARIABLE,
  variableChanges,
  variableDrafts,
  type McpServerKey,
  type McpServerVariable,
  type McpVariableDraft,
} from '@goodvibes/contracts';

export interface McpForm {
  readonly name: string;
  readonly scope: 'project' | 'global';
  readonly otherProject?: string | undefined;
  readonly transport: 'stdio' | 'http' | 'sse';
  readonly target: string;
  /** What is typed for the key of an address. The saved one is only known by where it is sent. */
  readonly key?: {
    readonly value: string;
    readonly header: string;
    readonly saved?: McpServerKey | undefined;
    readonly isRemoved?: boolean | undefined;
  } | undefined;
  /** The variables of a program. A new one is typed as NAME=value, all of it in `name`. */
  readonly variables?: readonly McpVariableDraft[] | undefined;
}

/** How GoodVibes reaches a server, as a person says it. */
export const MCP_KINDS: Readonly<Record<McpForm['transport'], string>> = {
  stdio: 'a program GoodVibes starts', http: 'a server at an address', sse: 'a server at an address (SSE)',
};
export const mcpTargetLabel = (transport: McpForm['transport']): string => (transport === 'stdio' ? 'Command' : 'Address');

/** A field of the form; a number is the variable at that place. */
export type McpFormField = 'name' | 'scope' | 'transport' | 'target' | 'key' | 'key-header' | number;

const NO_KEY: NonNullable<McpForm['key']> = { value: '', header: '' };

/** The variables, with an empty one at the end for the next. */
function variableRows({ variables = [] }: McpForm): readonly McpVariableDraft[] {
  const last = variables.at(-1);
  return last && !last.saved && !last.name ? variables : [...variables, NEW_VARIABLE];
}

export function mcpFormFields(form: McpForm): readonly McpFormField[] {
  return ['name', 'scope', 'transport', 'target', ...(form.transport === 'stdio' ? variableRows(form).keys() : ['key', 'key-header'] as const)];
}

export const NEW_MCP_FORM: McpForm = { name: '', scope: 'project', transport: 'stdio', target: '' };

export function mcpFormOf(server: Omit<McpForm, 'name' | 'key' | 'variables'> & {
  readonly id: string;
  readonly key?: McpServerKey | undefined;
  readonly variables?: readonly McpServerVariable[] | undefined;
}): McpForm {
  const { id, scope, otherProject, transport, target, key, variables } = server;
  return {
    name: id, scope, otherProject, transport, target,
    key: { value: '', header: key?.header ?? '', saved: key },
    variables: variableDrafts(variables),
  };
}

function withVariable(form: McpForm, at: number, change: (draft: McpVariableDraft) => McpVariableDraft): McpForm {
  return { ...form, variables: variableRows(form).map((draft, i) => (i === at ? change(draft) : draft)) };
}

/** The form with the text of one field changed. */
export function changeMcpField(form: McpForm, field: McpFormField | undefined, change: (text: string) => string): McpForm {
  if (field === 'name') return { ...form, name: change(form.name) };
  if (field === 'target') return { ...form, target: change(form.target) };
  const key = form.key ?? NO_KEY;
  if (field === 'key') return { ...form, key: { ...key, value: change(key.value), isRemoved: false } };
  if (field === 'key-header') return { ...form, key: { ...key, header: change(key.header) } };
  if (typeof field !== 'number') return form;
  return withVariable(form, field, (draft) => (draft.saved
    ? { ...draft, value: change(draft.value), isRemoved: false }
    : { ...draft, name: change(draft.name) }));
}

/** Makes a variable a secret, or one that is shown. */
export function switchMcpSecret(form: McpForm, field: number): McpForm {
  return withVariable(form, field, (draft) => ({ ...draft, isSecret: !draft.isSecret }));
}

export function canRemoveMcpField(form: McpForm, field: McpFormField | undefined): boolean {
  if (field === 'key') return Boolean(form.key?.saved ?? form.key?.value);
  if (typeof field !== 'number') return false;
  const draft = variableRows(form)[field];
  return Boolean(draft?.saved ?? draft?.name);
}

export function isRemovedMcpField(form: McpForm, field: McpFormField | undefined): boolean {
  return Boolean(field === 'key' ? form.key?.isRemoved : typeof field === 'number' && variableRows(form)[field]?.isRemoved);
}

/** Takes the key or a variable away; what is saved goes when the form is saved, and comes back when asked again. */
export function removeMcpField(form: McpForm, field: McpFormField | undefined): McpForm {
  if (!canRemoveMcpField(form, field)) return form;
  if (field === 'key') return { ...form, key: { ...(form.key ?? NO_KEY), value: '', isRemoved: form.key?.saved !== undefined && !form.key.isRemoved } };
  const rows = variableRows(form);
  const draft = rows[Number(field)];
  if (draft?.saved) return withVariable(form, Number(field), (one) => ({ ...one, isRemoved: !one.isRemoved }));
  return { ...form, variables: rows.filter((one) => one !== draft) };
}

const mask = (text: string): string => '•'.repeat(text.length);

/** What stands in a field, also when it isn't to be seen. */
export function mcpFieldTyped(form: McpForm, field: McpFormField | undefined): string {
  if (field === 'name' || field === 'target') return form[field];
  if (field === 'key') return form.key?.value ?? '';
  if (field === 'key-header') return form.key?.header ?? '';
  const draft = typeof field === 'number' ? variableRows(form)[field] : undefined;
  return (draft?.saved ? draft.value : draft?.name) ?? '';
}

/** What a field shows, with a dot for each letter that isn't to be seen; empty when nothing is in it. */
export function mcpFieldText(form: McpForm, field: McpFormField): { readonly label: string; readonly text: string; readonly whenEmpty: string } {
  const key = form.key ?? NO_KEY;
  if (field === 'name') return { label: 'Name', text: form.name, whenEmpty: '(required)' };
  if (field === 'target') return { label: mcpTargetLabel(form.transport), text: form.target, whenEmpty: '(required)' };
  if (field === 'key') {
    return { label: 'Key', text: mask(key.value), whenEmpty: key.isRemoved ? '(removed)' : key.saved ? '(saved)' : '(only if it needs one)' };
  }
  if (field === 'key-header') return { label: 'Key header', text: key.header, whenEmpty: 'Authorization: Bearer' };
  if (typeof field !== 'number') return { label: '', text: '', whenEmpty: '' };
  const draft = variableRows(form)[field] ?? NEW_VARIABLE;
  if (draft.saved) {
    return {
      label: draft.saved.name,
      text: draft.isRemoved ? '' : draft.isSecret ? mask(draft.value) : draft.value,
      whenEmpty: draft.isRemoved ? '(removed)' : draft.saved.value === undefined ? '(saved)' : '(empty)',
    };
  }
  const at = draft.name.indexOf('=');
  return {
    label: 'New variable',
    text: draft.isSecret && at !== -1 ? `${draft.name.slice(0, at + 1)}${mask(draft.name.slice(at + 1))}` : draft.name,
    whenEmpty: 'NAME=value',
  };
}

export function isMcpSecret(form: McpForm, field: number): boolean {
  return variableRows(form)[field]?.isSecret !== false;
}

/** What `mcp.servers.add` gets for the key or the variables; nothing when they stay as they are. */
export function mcpFormAccess(form: McpForm): { readonly access: Readonly<Record<string, unknown>> } | { readonly problem: string } {
  if (form.transport === 'stdio') {
    const drafts = (form.variables ?? []).filter(({ saved, name }) => saved || name.trim());
    const unclear = drafts.find(({ saved, name }) => !saved && !name.includes('='));
    if (unclear) return { problem: 'A variable is written as NAME=value' };
    const wanted = variableChanges(drafts.map((draft) => (draft.saved ? draft : {
      ...draft,
      name: draft.name.slice(0, draft.name.indexOf('=')),
      value: draft.name.slice(draft.name.indexOf('=') + 1),
    })));
    if ('problem' in wanted) return wanted;
    return { access: Object.keys(wanted.changes).length > 0 ? { variables: wanted.changes } : {} };
  }
  const { value, header, saved, isRemoved } = form.key ?? NO_KEY;
  if (value.trim()) return { access: { key: { value: value.trim(), ...(header.trim() ? { header: header.trim() } : {}) } } };
  if (isRemoved) return { access: { key: null } };
  if (header.trim() === (saved?.header ?? '')) return { access: {} };
  return { problem: saved ? 'Type the key again to send it in another header' : 'The header is there, but no key' };
}
