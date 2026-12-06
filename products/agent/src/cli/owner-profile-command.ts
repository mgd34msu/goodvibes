import { commandJsonOrText as jsonOrText } from '@goodvibes/engine/terminal-shell/cli-output';
import { commandArgsWithLiteralMarker } from '@goodvibes/engine/terminal-shell/cli-parser-engine';
/**
 * owner-profile-command.ts, `goodvibes-agent owner-profile` over the daemon's
 * `profile.*` control-plane verbs (docs/owner-profile.md §11.1).
 *
 * Named `owner-profile`, not `profile`: `profile` is already an alias for
 * `profiles`, the isolated Agent profile homes, and quietly re-pointing it at a
 * different subject would break a command that works today. The platform
 * runtime's own module makes the same distinction (§3, naming note), nothing
 * about the owner profile is called `profile` unqualified.
 *
 * Honesty rules, same as every other connected-host command here:
 * - Every write verb answers `ok`. `ok: false` covers a refusal AND a `forget`
 *   for a field that was not there; both exit non-zero with the daemon's own
 *   reason printed, and neither is ever reported as done (§9.2).
 * - No retry with a different authority.
 * - Values that come back are printed for THE OWNER, at their own terminal. Nothing in
 *   this file logs a value, and `status` prints counts and field names only.
 */

import { createProfileGatewayInvoke, type ProfileGatewayInvoke } from '@goodvibes/engine/terminal-shell/agent-turn/profile-gateway';
import { connectedHostFamilyRemote } from '@goodvibes/engine/terminal-shell/agent-turn/family-remote';
import { narrowProfileGet, narrowProfilePerson, narrowProfileProvenance, narrowProfileRead, isWithheldProfileSection, withholdPeople, type ContainedProfileRead, narrowProfileStatus, narrowProfileWrite, PROFILE_METHOD_IDS, PROFILE_RECORDING_SURFACE, PROFILE_RESPONSE_UNREADABLE } from '@goodvibes/engine/terminal-shell/agent-turn/profile-types';
import { operatorFlagValue, parseOperatorCommandArgs } from './operator-command-args.ts';
import type { CliCommandOutput } from './types.ts';
import type { CliCommandRuntime } from './management.ts';

const READ_USAGE = 'Usage: goodvibes-agent owner-profile read';
const GET_USAGE = 'Usage: goodvibes-agent owner-profile get <fieldId>';
const PERSON_USAGE = 'Usage: goodvibes-agent owner-profile person <name>';
const PROVENANCE_USAGE = 'Usage: goodvibes-agent owner-profile provenance <fieldId>';
const SET_USAGE = 'Usage: goodvibes-agent owner-profile set <fieldId> <value> [--said "<your words>"] --yes';
const NOTE_USAGE = 'Usage: goodvibes-agent owner-profile note --section <section> --text "<the line>" [--said "<your words>"] --yes';
const UNDO_USAGE = 'Usage: goodvibes-agent owner-profile undo <fieldId> --yes';
const FORGET_USAGE = [
  'Usage: goodvibes-agent owner-profile forget <fieldId> --yes',
  '       goodvibes-agent owner-profile forget --section <section> --text "<the line, as it reads>" --yes',
].join('\n');
const STATUS_USAGE = 'Usage: goodvibes-agent owner-profile status';
const OWNER_PROFILE_USAGE = [
  'Usage: goodvibes-agent owner-profile [read|get <fieldId>|person <name>|provenance <fieldId>|set <fieldId> <value> --yes|note --section <section> --text <line> --yes|undo <fieldId> --yes|forget <fieldId> --yes|status]',
  READ_USAGE,
  GET_USAGE,
  PERSON_USAGE,
  PROVENANCE_USAGE,
  SET_USAGE,
  NOTE_USAGE,
  UNDO_USAGE,
  FORGET_USAGE,
  STATUS_USAGE,
].join('\n');

/**
 * A command-line edit is the owner editing their own file, so it carries owner-direct
 * authority, the only one the daemon accepts, and, when they do not quote
 * themselves with --said, the same kind of stand-in a settings-UI edit uses (§7
 * layer 3, §9.3). It is a truthful record of where the line came from: they typed
 * it here, not in conversation.
 */
const CLI_EDIT_SAID = '(edited from the command line)';

function usageFailure(runtime: CliCommandRuntime, error: string): CliCommandOutput {
  return {
    output: jsonOrText(runtime, { ok: false, kind: 'invalid_owner_profile_command', error }, error),
    exitCode: 2,
  };
}

/** A refusal for a missing --yes: JSON under --json, the sentence otherwise. */
function confirmationRequired(runtime: CliCommandRuntime, error: string): CliCommandOutput {
  return {
    output: jsonOrText(runtime, { ok: false, kind: 'confirmation_required', error, next: ['repeat the command with --yes'] }, error),
    exitCode: 2,
  };
}

function gatewayFor(runtime: CliCommandRuntime): ProfileGatewayInvoke {
  // The CLI process composes no gateway catalog of its own, so every call goes
  // to the connected host that owns the file.
  return createProfileGatewayInvoke({
    // The owner's own command: their writes present the ordinary credential, not the Agent's delegated one.
    remote: connectedHostFamilyRemote({ configManager: runtime.configManager, homeDirectory: runtime.homeDirectory, actor: 'owner' }),
  });
}

async function handleRead(
  runtime: CliCommandRuntime,
  invoke: ProfileGatewayInvoke,
  outputEntersModelContext: boolean,
): Promise<CliCommandOutput> {
  const result = await invoke(PROFILE_METHOD_IDS.read, {});
  if (!result.ok) return { output: jsonOrText(runtime, result, result.error ?? 'Profile read failed.'), exitCode: 1 };
  const response = narrowProfileRead(result.data);
  if (!response) return { output: jsonOrText(runtime, result, PROFILE_RESPONSE_UNREADABLE), exitCode: 1 };
  if (response.state.kind === 'unavailable') {
    const text = [`Your profile could not be read: ${response.state.reason ?? 'no reason given'}`, `  ${response.state.path}`].join('\n');
    return { output: jsonOrText(runtime, response, text), exitCode: 1 };
  }
  if (response.state.kind === 'disabled') {
    return {
      output: jsonOrText(runtime, response, `Your profile is turned off (${response.state.path}).`),
      exitCode: 1,
    };
  }
  // §10, keyed on the one thing that decides whether it applies: does this
  // output reach a model. Run as `/owner-profile` or through the workspace card
  // (or with stdout captured) it can land where a later turn composes from, so
  // People are counted and `person <name>` is the way through; at a terminal it
  // is the owner's own file, listed in full. The containment is applied to the data, so
  // `--json` discloses exactly what the text does.
  const shown: ContainedProfileRead = outputEntersModelContext ? withholdPeople(response) : response;
  const lines: string[] = [`Owner profile (${shown.state.path})`];
  if (shown.state.exists === false) lines.push('  The file does not exist yet; nothing has been recorded.');
  for (const section of shown.sections) {
    lines.push(`  ## ${section.heading}`);
    if (isWithheldProfileSection(section)) {
      lines.push(`    ${section.count} ${section.count === 1 ? 'person' : 'people'} recorded; not listed here.`);
      lines.push('    Use `owner-profile person <name>` to see one.');
      continue;
    }
    if (section.fields.length === 0 && section.prose.length === 0) {
      lines.push('    (nothing recorded)');
      continue;
    }
    for (const field of section.fields) {
      const suffix = field.provenance
        ? `, from ${field.provenance.surface} on ${field.provenance.date}, you said: "${field.provenance.said}"`
        : '';
      const invalid = field.valid ? '' : `  (did not parse: ${field.invalidReason ?? 'no reason given'})`;
      lines.push(`    ${field.label}: ${field.value}${suffix}${invalid}`);
    }
    for (const line of section.prose) {
      const suffix = line.provenance
        ? `, from ${line.provenance.surface} on ${line.provenance.date}, you said: "${line.provenance.said}"`
        : '';
      lines.push(`    ${line.text}${suffix}`);
    }
  }
  return { output: jsonOrText(runtime, shown, lines.join('\n')), exitCode: 0 };
}

async function handleProvenance(
  runtime: CliCommandRuntime,
  invoke: ProfileGatewayInvoke,
  args: readonly string[],
): Promise<CliCommandOutput> {
  const parsed = parseOperatorCommandArgs(args);
  const fieldId = parsed.positionals[0];
  if (!fieldId) return usageFailure(runtime, PROVENANCE_USAGE);
  const result = await invoke(PROFILE_METHOD_IDS.provenance, { fieldId });
  if (!result.ok) return { output: jsonOrText(runtime, result, result.error ?? 'Provenance read failed.'), exitCode: 1 };
  const response = narrowProfileProvenance(result.data);
  if (!response) return { output: jsonOrText(runtime, result, PROFILE_RESPONSE_UNREADABLE), exitCode: 1 };
  if (!response.present) {
    return {
      output: jsonOrText(runtime, response, `${response.fieldId} is not in your profile; there is nothing to trace.`),
      exitCode: 1,
    };
  }
  const lines = [`${response.fieldId}`];
  if (response.provenance) {
    lines.push(`  from ${response.provenance.surface} on ${response.provenance.date}, you said: "${response.provenance.said}"`);
  } else if (response.handEdited) {
    lines.push('  no provenance recorded; you edited this line by hand.');
  } else {
    lines.push('  no provenance recorded.');
  }
  for (const record of response.superseded) {
    const parts = [
      record.value,
      record.provenance ? `via ${record.provenance.surface}` : '',
      record.provenance ? `on ${record.provenance.date}` : '',
      record.provenance ? `you said: "${record.provenance.said}"` : '',
      `superseded ${record.supersededOn}`,
    ].filter(Boolean);
    lines.push(`  was: ${parts.join(', ')}`);
  }
  return { output: jsonOrText(runtime, response, lines.join('\n')), exitCode: 0 };
}

async function handleGet(runtime: CliCommandRuntime, invoke: ProfileGatewayInvoke, args: readonly string[]): Promise<CliCommandOutput> {
  const parsed = parseOperatorCommandArgs(args);
  const fieldId = parsed.positionals[0];
  if (!fieldId) return usageFailure(runtime, GET_USAGE);
  const result = await invoke(PROFILE_METHOD_IDS.get, { fieldId });
  if (!result.ok) return { output: jsonOrText(runtime, result, result.error ?? 'Profile field read failed.'), exitCode: 1 };
  const response = narrowProfileGet(result.data);
  if (!response) return { output: jsonOrText(runtime, result, PROFILE_RESPONSE_UNREADABLE), exitCode: 1 };
  if (!response.present || !response.field) {
    return {
      output: jsonOrText(runtime, response, `${response.fieldId} is not set in your profile.`),
      exitCode: 1,
    };
  }
  const field = response.field;
  const lines = [`${field.label}: ${field.value}`];
  if (!field.valid) lines.push(`  did not parse: ${field.invalidReason ?? 'no reason given'}, kept as written, treated as unset`);
  lines.push(
    field.provenance
      ? `  from ${field.provenance.surface} on ${field.provenance.date}, you said: "${field.provenance.said}"`
      : '  no provenance recorded; you wrote or edited this line by hand.',
  );
  // Non-empty only for a closed-tier field: the daemon decides which reads need
  // a receipt, and this relays rather than judging.
  if (response.disclosure) lines.push(response.disclosure);
  return { output: jsonOrText(runtime, response, lines.join('\n')), exitCode: 0 };
}

async function handlePerson(runtime: CliCommandRuntime, invoke: ProfileGatewayInvoke, args: readonly string[]): Promise<CliCommandOutput> {
  const parsed = parseOperatorCommandArgs(args);
  const name = parsed.positionals.join(' ').trim();
  if (!name) return usageFailure(runtime, PERSON_USAGE);
  const result = await invoke(PROFILE_METHOD_IDS.person, { name });
  if (!result.ok) return { output: jsonOrText(runtime, result, result.error ?? 'Person lookup failed.'), exitCode: 1 };
  const response = narrowProfilePerson(result.data);
  if (!response) return { output: jsonOrText(runtime, result, PROFILE_RESPONSE_UNREADABLE), exitCode: 1 };
  if (response.lines.length === 0) {
    return {
      output: jsonOrText(runtime, response, `No one called ${response.name} is recorded in your profile.`),
      exitCode: 1,
    };
  }
  const lines = [`${response.name}`];
  for (const line of response.lines) {
    const suffix = line.provenance
      ? `, from ${line.provenance.surface} on ${line.provenance.date}, you said: "${line.provenance.said}"`
      : '';
    lines.push(`  ${line.text}${suffix}`);
  }
  if (response.disclosure) lines.push(response.disclosure);
  return { output: jsonOrText(runtime, response, lines.join('\n')), exitCode: 0 };
}

async function handleSet(runtime: CliCommandRuntime, invoke: ProfileGatewayInvoke, args: readonly string[]): Promise<CliCommandOutput> {
  const parsed = parseOperatorCommandArgs(args, ['said']);
  const fieldId = parsed.positionals[0];
  const value = parsed.positionals.slice(1).join(' ').trim();
  if (!fieldId || !value) return usageFailure(runtime, SET_USAGE);
  if (!parsed.yes) {
    return confirmationRequired(runtime, `Refusing to write ${fieldId} without --yes.`);
  }
  const said = operatorFlagValue(parsed, 'said') ?? CLI_EDIT_SAID;
  const result = await invoke(PROFILE_METHOD_IDS.set, {
    fieldId,
    value,
    surface: PROFILE_RECORDING_SURFACE,
    said,
    authority: 'owner-direct',
  });
  if (!result.ok) return { output: jsonOrText(runtime, result, result.error ?? 'Profile write failed.'), exitCode: 1 };
  const response = narrowProfileWrite(result.data);
  if (!response) return { output: jsonOrText(runtime, result, PROFILE_RESPONSE_UNREADABLE), exitCode: 1 };
  if (!response.ok) {
    const text = [`Not done: ${fieldId} was not recorded.`, `  reason: ${response.reason ?? 'no reason given'}`].join('\n');
    return { output: jsonOrText(runtime, response, text), exitCode: 1 };
  }
  return {
    output: jsonOrText(runtime, response, response.disclosure || `Noted, saved ${fieldId} to your profile.`),
    exitCode: 0,
  };
}

/** A prose line is added to a section in the owner's own words, the CLI counterpart of the TUI `/profile note`. */
async function handleNote(runtime: CliCommandRuntime, invoke: ProfileGatewayInvoke, args: readonly string[]): Promise<CliCommandOutput> {
  const parsed = parseOperatorCommandArgs(args, ['section', 'text', 'said']);
  const section = operatorFlagValue(parsed, 'section');
  const text = operatorFlagValue(parsed, 'text');
  if (!section || !text) return usageFailure(runtime, NOTE_USAGE);
  if (!parsed.yes) return confirmationRequired(runtime, `Refusing to add a line to ${section} without --yes.`);
  const result = await invoke(PROFILE_METHOD_IDS.append, {
    section,
    text,
    surface: PROFILE_RECORDING_SURFACE,
    said: operatorFlagValue(parsed, 'said') ?? CLI_EDIT_SAID,
    authority: 'owner-direct',
  });
  if (!result.ok) return { output: jsonOrText(runtime, result, result.error ?? 'Profile note failed.'), exitCode: 1 };
  const response = narrowProfileWrite(result.data);
  if (!response) return { output: jsonOrText(runtime, result, PROFILE_RESPONSE_UNREADABLE), exitCode: 1 };
  if (!response.ok) {
    const failure = [`Not done: the line was not added to ${section}.`, `  reason: ${response.reason ?? 'no reason given'}`].join('\n');
    return { output: jsonOrText(runtime, response, failure), exitCode: 1 };
  }
  return { output: jsonOrText(runtime, response, response.disclosure || `Noted, added a line to ${section} in your profile.`), exitCode: 0 };
}

/** Puts back the value a field held before its last change. */
async function handleUndo(runtime: CliCommandRuntime, invoke: ProfileGatewayInvoke, args: readonly string[]): Promise<CliCommandOutput> {
  const parsed = parseOperatorCommandArgs(args);
  const fieldId = parsed.positionals[0];
  if (!fieldId) return usageFailure(runtime, UNDO_USAGE);
  if (!parsed.yes) return confirmationRequired(runtime, `Refusing to undo ${fieldId} without --yes.`);
  const result = await invoke(PROFILE_METHOD_IDS.undo, { fieldId, authority: 'owner-direct' });
  if (!result.ok) return { output: jsonOrText(runtime, result, result.error ?? 'Profile undo failed.'), exitCode: 1 };
  const response = narrowProfileWrite(result.data);
  if (!response) return { output: jsonOrText(runtime, result, PROFILE_RESPONSE_UNREADABLE), exitCode: 1 };
  if (!response.ok) {
    const failure = [`Not done: ${fieldId} was not restored.`, `  reason: ${response.reason ?? 'no reason given'}`].join('\n');
    return { output: jsonOrText(runtime, response, failure), exitCode: 1 };
  }
  return { output: jsonOrText(runtime, response, response.disclosure || `Put back the previous ${fieldId} in your profile.`), exitCode: 0 };
}

/**
 * A mechanical field goes by id; a prose line goes by its section and its exact
 * text, never by position (§9.2). The owner edits this file by hand, so a line number
 * from an earlier read can point at a different line by the time the delete
 * runs, and a stale index is well-formed, so nothing could catch it. Content
 * re-resolves against the document as it is now.
 */
async function handleForget(runtime: CliCommandRuntime, invoke: ProfileGatewayInvoke, args: readonly string[]): Promise<CliCommandOutput> {
  const parsed = parseOperatorCommandArgs(args, ['section', 'text']);
  const fieldId = parsed.positionals[0];
  const section = operatorFlagValue(parsed, 'section');
  const text = operatorFlagValue(parsed, 'text');
  if (!fieldId && !(section && text)) return usageFailure(runtime, FORGET_USAGE);
  const target = fieldId ?? `the line "${String(text)}" under ${String(section)}`;
  if (!parsed.yes) {
    return confirmationRequired(runtime, `Refusing to forget ${target} without --yes.`);
  }
  // Two plain literals, not one spread. A field written inline in a spread
  // literal is still checked; one carried in by the spread source's type is
  // not, and with no spread there is no source to carry one. The general case
  // is covered by the `assertOperatorBody` guard, not by this shape.
  const result = fieldId
    ? await invoke(PROFILE_METHOD_IDS.forget, { fieldId, authority: 'owner-direct' })
    : await invoke(PROFILE_METHOD_IDS.forget, { section, text, authority: 'owner-direct' });
  if (!result.ok) return { output: jsonOrText(runtime, result, result.error ?? 'Profile delete failed.'), exitCode: 1 };
  const response = narrowProfileWrite(result.data);
  if (!response) return { output: jsonOrText(runtime, result, PROFILE_RESPONSE_UNREADABLE), exitCode: 1 };
  if (!response.ok) {
    // Covers refusal, "there was nothing to forget", and a prose line whose
    // text no longer matches because the owner changed it. None is ok, the daemon's
    // own reason says which, and this never claims a deletion.
    const failure = [`Not done: ${target} was not deleted.`, `  reason: ${response.reason ?? 'no reason given'}`].join('\n');
    return { output: jsonOrText(runtime, response, failure), exitCode: 1 };
  }
  return {
    output: jsonOrText(runtime, response, response.disclosure || `Deleted ${target} from your profile.`),
    exitCode: 0,
  };
}

async function handleStatus(runtime: CliCommandRuntime, invoke: ProfileGatewayInvoke): Promise<CliCommandOutput> {
  const result = await invoke(PROFILE_METHOD_IDS.status, {});
  if (!result.ok) return { output: jsonOrText(runtime, result, result.error ?? 'Profile status failed.'), exitCode: 1 };
  const response = narrowProfileStatus(result.data);
  if (!response) return { output: jsonOrText(runtime, result, PROFILE_RESPONSE_UNREADABLE), exitCode: 1 };
  const lines = [`Owner profile: ${response.kind}`];
  if (response.reason) lines.push(`  ${response.reason}`);
  lines.push(`  path ${response.path}`);
  if (response.exists === false) lines.push('  the file does not exist yet');
  if (response.sections && response.sections.length > 0) lines.push(`  sections ${response.sections.join(', ')}`);
  if (response.lineCount !== undefined) lines.push(`  lines ${response.lineCount}`);
  if (response.fieldCount !== undefined) lines.push(`  fields ${response.fieldCount}`);
  if (response.proseLineCount !== undefined) lines.push(`  prose lines ${response.proseLineCount}`);
  const invalid = response.invalidFields ?? [];
  if (invalid.length === 0) {
    lines.push('  no invalid fields');
  } else {
    for (const entry of invalid) lines.push(`  invalid ${entry.fieldId}: ${entry.reason}`);
  }
  return { output: jsonOrText(runtime, response, lines.join('\n')), exitCode: response.kind === 'loaded' ? 0 : 1 };
}

export interface OwnerProfileCommandOptions {
  /**
   * Whether this command's output will land somewhere a model can read it.
   *
   * True for the `/owner-profile` slash command and the workspace card, whose
   * output goes into the session transcript. For the top-level CLI it is true
   * unless stdout is a terminal, because captured output may be a model's tool result.
   *
   * **Defaults to true**, a caller that has not thought about it gets the
   * containment rather than the exposure. Every caller can answer this
   * truthfully about itself; it is not a claim anyone has to guess at.
   */
  readonly outputEntersModelContext?: boolean;
  /**
   * The gateway route. Defaults to the connected host, and is injectable so the
   * command's honesty rules, a refusal printed with its reason, a delete that
   * was a no-op reported as a no-op, are testable without a live daemon.
   */
  readonly invoke?: ProfileGatewayInvoke;
}

const OWNER_PROFILE_VALUED_FLAGS: ReadonlySet<string> = new Set(['--said', '--section', '--text']);

function extractOwnerProfileSubcommand(args: readonly string[]): {
  readonly sub: string | undefined;
  readonly rest: readonly string[];
  readonly hasLiteralAfterMissingSub: boolean;
} {
  let ddIndex = -1;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--') {
      ddIndex = i;
      break;
    }
    if (!token.startsWith('--')) {
      return { sub: token, rest: [...args.slice(0, i), ...args.slice(i + 1)], hasLiteralAfterMissingSub: false };
    }
    if (token.includes('=')) continue;
    if (OWNER_PROFILE_VALUED_FLAGS.has(token)) {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) i += 1;
    }
  }
  return { sub: undefined, rest: args, hasLiteralAfterMissingSub: ddIndex >= 0 && ddIndex + 1 < args.length };
}

export async function handleOwnerProfileCommand(
  runtime: CliCommandRuntime,
  options: OwnerProfileCommandOptions = {},
): Promise<CliCommandOutput> {
  const invoke = options.invoke ?? gatewayFor(runtime);
  const outputEntersModelContext = options.outputEntersModelContext ?? true;
  const { sub, rest, hasLiteralAfterMissingSub } = extractOwnerProfileSubcommand(commandArgsWithLiteralMarker(runtime.cli));
  if (hasLiteralAfterMissingSub || (sub === undefined && rest.length > 0)) {
    return usageFailure(runtime, OWNER_PROFILE_USAGE);
  }
  switch ((sub ?? 'read').toLowerCase()) {
    case 'read':
    case 'show':
    case 'list':
      return handleRead(runtime, invoke, outputEntersModelContext);
    case 'get':
    case 'field':
      return handleGet(runtime, invoke, rest);
    case 'person':
      return handlePerson(runtime, invoke, rest);
    case 'provenance':
    case 'source':
    case 'where':
      return handleProvenance(runtime, invoke, rest);
    case 'set':
      return handleSet(runtime, invoke, rest);
    case 'note':
    case 'append':
      return handleNote(runtime, invoke, rest);
    case 'undo':
      return handleUndo(runtime, invoke, rest);
    case 'forget':
    case 'delete':
    case 'remove':
      return handleForget(runtime, invoke, rest);
    case 'status':
      return handleStatus(runtime, invoke);
    default:
      return usageFailure(runtime, OWNER_PROFILE_USAGE);
  }
}
