/** The form that adds or changes an MCP server: its fields, what is typed in them, and what of it is to be saved. */
import {
  mcpServerRemovedText,
  NEW_VARIABLE,
  variableChanges,
  variableDrafts,
  variableDraftsAfter,
  variableDraftsAnew,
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

/** The server that is changed in the form. */
export interface EditedMcpServer {
  readonly id: string;
  /** What the form holds when nothing is typed. */
  readonly saved: McpForm;
  /** Says that it was removed elsewhere meanwhile. What is filled in is saved as a new one then. */
  readonly removedText?: string | undefined;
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

type SavedMcpServer = Omit<McpForm, 'name' | 'key' | 'variables'> & {
  readonly id: string;
  readonly key?: McpServerKey | undefined;
  readonly variables?: readonly McpServerVariable[] | undefined;
};

export function mcpFormOf(server: SavedMcpServer): McpForm {
  const { id, scope, otherProject, transport, target, key, variables } = server;
  return {
    name: id, scope, otherProject, transport, target,
    key: { value: '', header: key?.header ?? '', saved: key },
    variables: variableDrafts(variables),
  };
}

const nameOf = (draft: McpVariableDraft | undefined): string | undefined => (draft?.saved ?? draft?.was)?.name;

/** A variable that was removed elsewhere stands in one line as every new one, and for a comparison in two parts. */
const inOneLine = (draft: McpVariableDraft): McpVariableDraft => (draft.was ? { ...draft, name: `${draft.name}=${draft.value}`, value: '' } : draft);
function inTwoParts(draft: McpVariableDraft): McpVariableDraft {
  if (!draft.was) return draft;
  const [name = ''] = draft.name.split('=', 1);
  return { ...draft, name, value: draft.name.slice(name.length + 1) };
}

/**
 * The open form once its server was changed elsewhere, or removed when there is none: what was typed stays, and the rest
 * is as it is now.
 */
export function mcpFormAfter(form: McpForm, editing: EditedMcpServer, server: SavedMcpServer | undefined): { readonly form: McpForm; readonly editing: EditedMcpServer } {
  const { id, saved: before, removedText } = editing;
  const variables = (form.variables ?? []).map(inTwoParts);
  const { value, header } = form.key ?? NO_KEY;
  if (!server) {
    if (removedText !== undefined) return { form, editing };
    return {
      form: { ...form, key: { value, header }, variables: variableDraftsAnew(variables).map(inOneLine) },
      editing: { ...editing, removedText: mcpServerRemovedText({ id, key: before.key?.saved, variables: before.variables?.flatMap(({ saved }) => saved ?? []) }) },
    };
  }
  const now = mcpFormOf(server);
  const isProjectTyped = form.scope !== before.scope || form.otherProject !== before.otherProject;
  return {
    form: {
      name: form.name,
      ...(isProjectTyped ? { scope: form.scope, otherProject: form.otherProject } : { scope: now.scope, otherProject: now.otherProject }),
      transport: form.transport === before.transport ? now.transport : form.transport,
      target: form.target === before.target ? now.target : form.target,
      key: {
        value,
        header: header === (before.key?.header ?? '') ? now.key?.header ?? '' : header,
        saved: server.key,
        isRemoved: form.key?.isRemoved && server.key !== undefined,
      },
      variables: variableDraftsAfter(variables, server.variables).map(inOneLine),
    },
    editing: { id, saved: now },
  };
}

/** The place of a field in the form after such a change, which can bring variables or take some away. */
export function mcpPlaceAfter(before: McpForm, place: number, after: McpForm): number {
  const field = mcpFormFields(before)[place];
  const fields = mcpFormFields(after);
  if (typeof field !== 'number') return field !== undefined && fields.includes(field) ? fields.indexOf(field) : fields.length - 1;
  const [rows, rowsAfter] = [variableRows(before), variableRows(after)];
  const name = nameOf(rows[field]);
  const same = rowsAfter.flatMap((draft, at) => (nameOf(draft) === name ? [at] : []));
  const nth = name === undefined ? rows.slice(0, field).filter((draft) => nameOf(draft) === undefined).length : 0;
  const at = same[nth];
  // One that is gone leaves the empty one at the end
  return at === undefined ? fields.length - 1 : fields.indexOf(at);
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
  // The saved key goes into the other header.
  return saved ? { access: { key: header.trim() ? { header: header.trim() } : {} } } : { problem: 'The header is there, but no key' };
}
