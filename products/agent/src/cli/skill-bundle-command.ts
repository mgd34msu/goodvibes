import { stripAllAnsi } from '@goodvibes/engine/terminal-shell/ansi-sanitize';
import { formatAgentRecordOrigin, formatAgentRecordReviewState } from '@goodvibes/engine/terminal-shell/agent-turn/record-labels';
import { evaluateAgentSkillBundleReadiness, formatAgentSkillRequirement } from '@goodvibes/engine/terminal-shell/agent-turn/skill-registry';
import { type AgentSkillBundleRecord, type AgentSkillRecord } from '@goodvibes/engine/terminal-shell/agent-turn/skill-registry-types';
import type { CliCommandOutput } from './types.ts';
import type { CliCommandRuntime } from './management.ts';
import { appendTemporalLabel } from './temporal-label.ts';
import {
  csvOption,
  errorOutput,
  failure,
  hasFlag,
  LOCAL_LIBRARY_VALUE_OPTIONS,
  optionValue,
  parseOptions,
  requiredOption,
  skillRegistry,
  success,
} from './local-library-command-shared.ts';

const BUNDLE_VALUED_FLAGS: ReadonlySet<string> = new Set(LOCAL_LIBRARY_VALUE_OPTIONS.map((name) => `--${name}`));

function extractBundleSubcommand(args: readonly string[]): {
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
    if (BUNDLE_VALUED_FLAGS.has(token)) {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) i += 1;
    }
  }
  return { sub: undefined, rest: args, hasLiteralAfterMissingSub: ddIndex >= 0 && ddIndex + 1 < args.length };
}

const UNTRUSTED_CLI_CTRL_AND_BIDI_RE = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;
const UNTRUSTED_CLI_MULTILINE_CTRL_AND_BIDI_RE = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

function sanitizeCliText(raw: string): string {
  return stripAllAnsi(raw).replace(UNTRUSTED_CLI_CTRL_AND_BIDI_RE, ' ').replace(/\s+/g, ' ').trim();
}

function sanitizeCliMultilineText(raw: string): string {
  return stripAllAnsi(raw)
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    .replace(UNTRUSTED_CLI_MULTILINE_CTRL_AND_BIDI_RE, '');
}

function summarizeBundle(bundle: AgentSkillBundleRecord, skills: readonly AgentSkillRecord[]): string {
  const enabled = bundle.enabled ? 'enabled' : 'disabled';
  const readiness = evaluateAgentSkillBundleReadiness(bundle, skills);
  const missing = [
    ...readiness.missingRequirements.map((req) => sanitizeCliText(formatAgentSkillRequirement(req))),
    ...readiness.missingSkillIds.map((skillId) => `skill:${sanitizeCliText(skillId)}`),
  ];
  const ready = readiness.ready ? 'ready' : `needs ${missing.join(',')}`;
  return `  ${sanitizeCliText(bundle.id)}  ${enabled}  ${sanitizeCliText(formatAgentRecordReviewState(bundle.reviewState))}  ${ready}  ${sanitizeCliText(bundle.name)} - ${sanitizeCliText(bundle.description)} skills ${bundle.skillIds.map(sanitizeCliText).join(',')}`;
}

export function renderBundleList(title: string, path: string, bundles: readonly AgentSkillBundleRecord[], skills: readonly AgentSkillRecord[], emptyMessage?: string): string {
  const safeTitle = sanitizeCliText(title);
  if (bundles.length === 0) {
    return [
      safeTitle,
      `  ${emptyMessage ? sanitizeCliText(emptyMessage) : 'No Agent-local skill bundles yet.'}`,
      emptyMessage ? '' : '  Create one with: goodvibes-agent skills bundle create --name <name> --description <summary> --skills <id,id>',
    ].filter(Boolean).join('\n');
  }
  return [
    `${safeTitle} (${bundles.length})`,
    `  store ${sanitizeCliText(path)}`,
    ...bundles.map((bundle) => summarizeBundle(bundle, skills)),
  ].join('\n');
}

function renderBundle(bundle: AgentSkillBundleRecord, skills: readonly AgentSkillRecord[]): string {
  const readiness = evaluateAgentSkillBundleReadiness(bundle, skills);
  const missing = [
    ...readiness.missingRequirements.map((req) => sanitizeCliText(formatAgentSkillRequirement(req))),
    ...readiness.missingSkillIds.map((skillId) => `skill:${sanitizeCliText(skillId)}`),
  ];
  return [
    `Skill bundle ${sanitizeCliText(bundle.name)}`,
    `  id ${sanitizeCliText(bundle.id)}`,
    `  enabled: ${bundle.enabled ? 'yes' : 'no'}`,
    `  readiness: ${readiness.ready ? 'ready' : 'needs setup'}`,
    missing.length > 0 ? `  missing: ${missing.join(', ')}` : '',
    `  review: ${sanitizeCliText(formatAgentRecordReviewState(bundle.reviewState))}`,
    `  origin: ${sanitizeCliText(formatAgentRecordOrigin(bundle.source, bundle.provenance))}`,
    `  skills: ${bundle.skillIds.map(sanitizeCliText).join(', ')}`,
    `  created: ${appendTemporalLabel(bundle.createdAt, bundle.createdAt)}`,
    `  updated: ${appendTemporalLabel(bundle.updatedAt, bundle.updatedAt)}`,
    bundle.staleReason ? `  stale reason: ${sanitizeCliText(bundle.staleReason)}` : '',
    '',
    sanitizeCliMultilineText(bundle.description),
  ].filter((line): line is string => Boolean(line)).join('\n');
}

function usageBundles(): string {
  return 'Usage: goodvibes-agent skills bundle [list|enabled|attention|search <query>|show <id>|create|update <id>|enable <id>|disable <id>|review <id>|stale <id> <reason>|delete <id> --yes]';
}

export async function handleSkillBundleCommand(runtime: CliCommandRuntime, args: readonly string[]): Promise<CliCommandOutput> {
  try {
    const { sub, rest, hasLiteralAfterMissingSub } = extractBundleSubcommand(args);
    if (hasLiteralAfterMissingSub || (sub === undefined && rest.length > 0)) {
      return failure(runtime, 'invalid_skill_bundle_command', usageBundles(), 2);
    }
    const normalized = (sub ?? 'list').toLowerCase();
    const registry = skillRegistry(runtime);
    const snapshot = registry.snapshot();
    if (normalized === 'list' || normalized === 'ls') {
      return success(runtime, 'agent.skills.bundles.list', { path: snapshot.path, bundles: snapshot.bundles }, renderBundleList('Agent skill bundles', snapshot.path, snapshot.bundles, snapshot.skills));
    }
    if (normalized === 'enabled') {
      return success(runtime, 'agent.skills.bundles.enabled', { path: snapshot.path, bundles: snapshot.enabledBundles }, renderBundleList('Enabled Agent skill bundles', snapshot.path, snapshot.enabledBundles, snapshot.skills));
    }
    if (normalized === 'attention' || normalized === 'needs-setup') {
      const bundles = snapshot.bundles.filter((bundle) => !evaluateAgentSkillBundleReadiness(bundle, snapshot.skills).ready);
      return success(runtime, 'agent.skills.bundles.attention', { path: snapshot.path, bundles }, renderBundleList('Agent skill bundles needing setup', snapshot.path, bundles, snapshot.skills, 'No Agent-local skill bundles need setup.'));
    }
    if (normalized === 'search' || normalized === 'find') {
      const options = parseOptions(rest);
      const query = options.positionals.join(' ').trim();
      const results = registry.searchBundles(query);
      return success(runtime, 'agent.skills.bundles.search', { query, results }, renderBundleList(`Agent skill bundles matching "${sanitizeCliText(query)}"`, snapshot.path, results, snapshot.skills));
    }
    if (normalized === 'show' || normalized === 'get') {
      const options = parseOptions(rest);
      const id = options.positionals[0];
      if (!id) return failure(runtime, 'invalid_skill_bundle_command', 'Usage: goodvibes-agent skills bundle show <id>', 2);
      const bundle = registry.getBundle(id);
      if (!bundle) return failure(runtime, 'skill_bundle_not_found', `Unknown Agent skill bundle ${sanitizeCliText(id)}`, 1);
      return success(runtime, 'agent.skills.bundles.show', bundle, renderBundle(bundle, snapshot.skills));
    }
    if (normalized === 'create') {
      const options = parseOptions(rest);
      const usage = 'Usage: goodvibes-agent skills bundle create --name <name> --description <summary> --skills <id,id>';
      const bundle = registry.createBundle({
        name: requiredOption(options, 'name', usage),
        description: requiredOption(options, 'description', usage),
        skillIds: requiredOption(options, 'skills', usage).split(',').map((entry) => entry.trim()).filter(Boolean),
        enabled: hasFlag(options, 'enabled'),
        provenance: optionValue(options, 'provenance') ?? 'Command',
      });
      return success(runtime, 'agent.skills.bundles.create', bundle, [
        'Agent skill bundle created',
        `  id ${sanitizeCliText(bundle.id)}`,
      ].join('\n'));
    }
    if (normalized === 'update') {
      const options = parseOptions(rest);
      const id = options.positionals[0];
      if (!id) return failure(runtime, 'invalid_skill_bundle_command', 'Usage: goodvibes-agent skills bundle update <id> [--name ...] [--description ...] [--skills id,id]', 2);
      const bundle = registry.updateBundle(id, {
        name: optionValue(options, 'name'),
        description: optionValue(options, 'description'),
        skillIds: csvOption(options, 'skills'),
        provenance: optionValue(options, 'provenance'),
      });
      return success(runtime, 'agent.skills.bundles.update', bundle, [
        'Agent skill bundle updated',
        `  id ${sanitizeCliText(bundle.id)}`,
      ].join('\n'));
    }
    if (normalized === 'enable' || normalized === 'disable') {
      const options = parseOptions(rest);
      const id = options.positionals[0];
      if (!id) return failure(runtime, 'invalid_skill_bundle_command', `Usage: goodvibes-agent skills bundle ${normalized} <id>`, 2);
      const bundle = registry.setBundleEnabled(id, normalized === 'enable');
      return success(runtime, `agent.skills.bundles.${normalized}`, bundle, [
        `Agent skill bundle ${normalized === 'enable' ? 'enabled' : 'disabled'}`,
        `  id ${sanitizeCliText(bundle.id)}`,
      ].join('\n'));
    }
    if (normalized === 'review') {
      const options = parseOptions(rest);
      const id = options.positionals[0];
      if (!id) return failure(runtime, 'invalid_skill_bundle_command', 'Usage: goodvibes-agent skills bundle review <id>', 2);
      const bundle = registry.markBundleReviewed(id);
      return success(runtime, 'agent.skills.bundles.review', bundle, [
        'Agent skill bundle reviewed',
        `  id ${sanitizeCliText(bundle.id)}`,
      ].join('\n'));
    }
    if (normalized === 'stale') {
      const options = parseOptions(rest);
      const [id, ...reasonParts] = options.positionals;
      if (!id || reasonParts.length === 0) return failure(runtime, 'invalid_skill_bundle_command', 'Usage: goodvibes-agent skills bundle stale <id> <reason>', 2);
      const bundle = registry.markBundleStale(id, reasonParts.join(' '));
      return success(runtime, 'agent.skills.bundles.stale', bundle, [
        'Agent skill bundle marked stale',
        `  id ${sanitizeCliText(bundle.id)}`,
      ].join('\n'));
    }
    if (normalized === 'delete' || normalized === 'remove' || normalized === 'rm') {
      const options = parseOptions(rest);
      const id = options.positionals[0];
      if (!id) return failure(runtime, 'invalid_skill_bundle_command', 'Usage: goodvibes-agent skills bundle delete <id> --yes', 2);
      if (!hasFlag(options, 'yes')) return failure(runtime, 'confirmation_required', `Refusing to delete Agent skill bundle ${sanitizeCliText(id)} without --yes.`, 2);
      const bundle = registry.deleteBundle(id);
      return success(runtime, 'agent.skills.bundles.delete', bundle, [
        'Agent skill bundle deleted',
        `  id ${sanitizeCliText(bundle.id)}`,
      ].join('\n'));
    }
    return failure(runtime, 'invalid_skill_bundle_command', usageBundles(), 2);
  } catch (error) {
    return errorOutput(runtime, error, 'agent.skills.bundles.error');
  }
}
