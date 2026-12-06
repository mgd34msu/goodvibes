import { discoverSkills, type SkillRecord } from '../agent/skill-discovery.ts';
import { stripAllAnsi } from '@goodvibes/engine/terminal-shell/ansi-sanitize';
import { copiedFromProvenance } from '@goodvibes/engine/platform/platform/skills';
import { commandArgsWithLiteralMarker } from '@goodvibes/engine/terminal-shell/cli-parser-engine';
import { formatAgentRecordOrigin, formatAgentRecordReviewState } from '@goodvibes/engine/terminal-shell/agent-turn/record-labels';
import { buildAgentSkillRequirements, evaluateAgentSkillReadiness, formatAgentSkillRequirement, formatSkillDeleteBundleLines } from '@goodvibes/engine/terminal-shell/agent-turn/skill-registry';
import { type AgentSkillRecord } from '@goodvibes/engine/terminal-shell/agent-turn/skill-registry-types';
import type { CliCommandOutput } from './types.ts';
import type { CliCommandRuntime } from './management.ts';
import { handleSkillBundleCommand, renderBundleList } from './skill-bundle-command.ts';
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
  shellPaths,
  skillRegistry,
  success,
  type ParsedOptions,
} from './local-library-command-shared.ts';

const SKILL_VALUED_FLAGS: ReadonlySet<string> = new Set(LOCAL_LIBRARY_VALUE_OPTIONS.map((name) => `--${name}`));

function extractSkillSubcommand(args: readonly string[]): {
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
    if (SKILL_VALUED_FLAGS.has(token)) {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) i += 1;
    }
  }
  return { sub: undefined, rest: args, hasLiteralAfterMissingSub: ddIndex >= 0 && ddIndex + 1 < args.length };
}

function summarizeSkill(skill: AgentSkillRecord): string {
  const enabled = skill.enabled ? 'enabled' : 'disabled';
  const tags = skill.tags.length > 0 ? `  tags ${skill.tags.map(sanitizeCliText).join(', ')}` : '';
  const readiness = evaluateAgentSkillReadiness(skill);
  const ready = readiness.ready ? 'ready' : `needs ${readiness.missing.map((req) => sanitizeCliText(formatAgentSkillRequirement(req))).join(',')}`;
  return `  ${sanitizeCliText(skill.id)}  ${enabled}  ${sanitizeCliText(formatAgentRecordReviewState(skill.reviewState))}  ${ready}  ${sanitizeCliText(skill.name)} - ${sanitizeCliText(skill.description)}${tags}`;
}

function renderSkillList(title: string, path: string, skills: readonly AgentSkillRecord[], emptyMessage?: string): string {
  const safeTitle = sanitizeCliText(title);
  if (skills.length === 0) {
    return [
      safeTitle,
      emptyMessage ? '' : '  No local Agent skills yet.',
      `  ${emptyMessage ? sanitizeCliText(emptyMessage) : 'No Agent-local skills yet.'}`,
      emptyMessage ? '' : '  Create one with: goodvibes-agent skills create --name <name> --description <summary> --procedure <steps>',
    ].filter(Boolean).join('\n');
  }
  return [
    `${safeTitle} (${skills.length})`,
    `  store ${sanitizeCliText(path)}`,
    ...skills.map(summarizeSkill),
  ].join('\n');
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

function summarizeDiscoveredSkill(skill: SkillRecord): string {
  const description = skill.description ? ` - ${sanitizeCliText(skill.description)}` : '';
  const dependencies = skill.dependencies.length > 0 ? `  dependencies ${skill.dependencies.map(sanitizeCliText).join(', ')}` : '';
  const includes = skill.includes.length > 0 ? `  includes ${skill.includes.map(sanitizeCliText).join(', ')}` : '';
  return [
    `  ${sanitizeCliText(skill.name)}  ${sanitizeCliText(skill.origin)}${description}${dependencies}${includes}`,
    `    path ${sanitizeCliText(skill.path)}`,
  ].join('\n');
}

function renderDiscoveredSkillList(skills: readonly SkillRecord[]): string {
  if (skills.length === 0) {
    return [
      'Discovered Agent skill files',
      '  No SKILL.md or .md skill files found in Agent skill folders.',
      '  Search roots: .goodvibes/skills, .goodvibes/agent/skills, ~/.goodvibes/skills, ~/.goodvibes/agent/skills',
    ].join('\n');
  }
  return [
    `Discovered Agent skill files (${skills.length})`,
    ...skills.map(summarizeDiscoveredSkill),
    '',
    'Import one with: goodvibes-agent skills import-discovered <name> --yes',
  ].join('\n');
}

function discoveredSkillLookupValues(skill: SkillRecord): readonly string[] {
  const slug = skill.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const basename = skill.path.split(/[\\/]/).pop()?.replace(/\.md$/i, '') ?? '';
  return [skill.name, slug, skill.path, basename]
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
}

function findDiscoveredSkill(skills: readonly SkillRecord[], idOrName: string): SkillRecord | null {
  const lookup = idOrName.trim().toLowerCase();
  if (!lookup) return null;
  return skills.find((skill) => discoveredSkillLookupValues(skill).includes(lookup)) ?? null;
}

function renderSkill(skill: AgentSkillRecord): string {
  const readiness = evaluateAgentSkillReadiness(skill);
  return [
    `Skill ${sanitizeCliText(skill.name)}`,
    `  id ${sanitizeCliText(skill.id)}`,
    `  enabled: ${skill.enabled ? 'yes' : 'no'}`,
    `  readiness: ${readiness.ready ? 'ready' : 'needs setup'}`,
    `  requirements: ${skill.requirements.map((req) => sanitizeCliText(formatAgentSkillRequirement(req))).join(', ') || '(none)'}`,
    readiness.missing.length > 0 ? `  missing: ${readiness.missing.map((req) => sanitizeCliText(formatAgentSkillRequirement(req))).join(', ')}` : '',
    `  review: ${sanitizeCliText(formatAgentRecordReviewState(skill.reviewState))}`,
    `  origin: ${sanitizeCliText(formatAgentRecordOrigin(skill.source, skill.provenance))}`,
    `  tags: ${skill.tags.map(sanitizeCliText).join(', ') || '(none)'}`,
    `  triggers: ${skill.triggers.map(sanitizeCliText).join(', ') || '(manual)'}`,
    `  created: ${appendTemporalLabel(skill.createdAt, skill.createdAt)}`,
    `  updated: ${appendTemporalLabel(skill.updatedAt, skill.updatedAt)}`,
    skill.staleReason ? `  stale reason: ${sanitizeCliText(skill.staleReason)}` : '',
    '',
    sanitizeCliMultilineText(skill.description),
    '',
    sanitizeCliMultilineText(skill.procedure),
  ].filter((line): line is string => Boolean(line)).join('\n');
}

function usageSkills(): string {
  return 'Usage: goodvibes-agent skills [list|enabled|active|attention|discover|import-discovered <name> --yes|search <query>|show <id>|create [--requires-env A,B] [--requires-command gh,jq]|update <id>|enable <id>|disable <id>|review <id>|stale <id> <reason>|delete <id> --yes|bundle ...]';
}

function skillPayloadFromOptions(options: ParsedOptions): {
  readonly name: string;
  readonly description: string;
  readonly procedure: string;
  readonly tags: readonly string[] | undefined;
  readonly triggers: readonly string[] | undefined;
  readonly requirements: ReturnType<typeof buildAgentSkillRequirements>;
  readonly enabled: boolean | undefined;
  readonly provenance: string;
} {
  const usage = 'Usage: goodvibes-agent skills create --name <name> --description <summary> --procedure <steps>';
  return {
    name: requiredOption(options, 'name', usage),
    description: requiredOption(options, 'description', usage),
    procedure: requiredOption(options, 'procedure', usage),
    tags: csvOption(options, 'tags'),
    triggers: csvOption(options, 'triggers'),
    requirements: buildAgentSkillRequirements({
      env: csvOption(options, 'requires-env'),
      commands: csvOption(options, 'requires-command') ?? csvOption(options, 'requires-commands'),
    }),
    enabled: hasFlag(options, 'enabled') ? true : undefined,
    provenance: optionValue(options, 'provenance') ?? 'Command',
  };
}

export async function handleSkillsCommand(runtime: CliCommandRuntime): Promise<CliCommandOutput> {
  try {
    const { sub, rest, hasLiteralAfterMissingSub } = extractSkillSubcommand(commandArgsWithLiteralMarker(runtime.cli));
    if (hasLiteralAfterMissingSub || (sub === undefined && rest.length > 0)) {
      return failure(runtime, 'invalid_skill_command', usageSkills(), 2);
    }
    const normalized = (sub ?? 'list').toLowerCase();
    if (normalized === 'bundle' || normalized === 'bundles') return handleSkillBundleCommand(runtime, rest);
    const registry = skillRegistry(runtime);
    const snapshot = registry.snapshot();
    if (normalized === 'list' || normalized === 'ls') {
      return success(runtime, 'agent.skills.list', { path: snapshot.path, skills: snapshot.skills, enabledCount: snapshot.enabledSkills.length }, renderSkillList('Agent skills', snapshot.path, snapshot.skills));
    }
    if (normalized === 'enabled') {
      return success(runtime, 'agent.skills.enabled', { path: snapshot.path, skills: snapshot.enabledSkills }, renderSkillList('Enabled Agent skills', snapshot.path, snapshot.enabledSkills));
    }
    if (normalized === 'active') {
      return success(runtime, 'agent.skills.active', { path: snapshot.path, skills: snapshot.activeSkills, bundles: snapshot.activeBundles }, [
        renderSkillList('Agent skills applied to turns', snapshot.path, snapshot.activeSkills, 'No Agent skill is applied to turns. A skill applies once it is enabled or in an applied bundle, reviewed, and setup-ready.'),
        snapshot.activeBundles.length > 0 ? renderBundleList('Agent skill bundles applied to turns', snapshot.path, snapshot.activeBundles, snapshot.skills) : '',
      ].filter(Boolean).join('\n\n'));
    }
    if (normalized === 'attention' || normalized === 'needs-setup') {
      const skills = snapshot.skills.filter((skill) => !evaluateAgentSkillReadiness(skill).ready);
      return success(runtime, 'agent.skills.attention', { path: snapshot.path, skills }, renderSkillList('Agent skills needing setup', snapshot.path, skills, 'No Agent-local skills need setup.'));
    }
    if (normalized === 'discover') {
      // A file already copied into the store is listed as its copy, not offered again.
      const copied = new Set(snapshot.skills.filter((skill) => skill.marked === true).map((skill) => skill.provenance));
      const discovered = (await discoverSkills(shellPaths(runtime))).filter((skill) => !copied.has(copiedFromProvenance(skill.path)));
      return success(runtime, 'agent.skills.discover', { skills: discovered }, renderDiscoveredSkillList(discovered));
    }
    if (normalized === 'import-discovered' || normalized === 'import-skill') {
      const options = parseOptions(rest);
      const name = options.positionals.join(' ').trim();
      if (!name) return failure(runtime, 'invalid_skill_command', 'Usage: goodvibes-agent skills import-discovered <name> [--enabled] --yes', 2);
      const discovered = findDiscoveredSkill(await discoverSkills(shellPaths(runtime)), name);
      if (!discovered) {
        return failure(runtime, 'skill_discovery_not_found', `Unknown discovered Agent skill ${sanitizeCliText(name)}\nRun goodvibes-agent skills discover to inspect available skill files.`, 1);
      }
      if (!hasFlag(options, 'yes')) {
        return success(runtime, 'agent.skills.import_discovered.preview', { skill: discovered }, [
          'Agent skill import preview',
          `  name ${sanitizeCliText(discovered.name)}`,
          `  origin ${sanitizeCliText(discovered.origin)}`,
          `  path ${sanitizeCliText(discovered.path)}`,
          `  description ${discovered.description ? sanitizeCliText(discovered.description) : '(none)'}`,
          `  procedure characters ${discovered.body.length}`,
          '  next rerun with --yes to import into the Agent-local skill registry',
        ].join('\n'));
      }
      // The person's file is never changed: the skill is copied into the store and GoodVibes' facts go on the copy.
      const { skill, original } = registry.copyIn(discovered.name, { enabled: hasFlag(options, 'enabled'), source: 'user' });
      return success(runtime, 'agent.skills.import_discovered', { ...skill, original }, [
        `Copied the skill into your skills as ${sanitizeCliText(skill.id)}${skill.enabled ? ' (enabled)' : ''}.`,
        `  the copy is ${sanitizeCliText(skill.path ?? registry.folder)}`,
        `  the original, ${sanitizeCliText(original)}, was not changed`,
        `  enabled ${skill.enabled ? 'yes' : 'no'}`,
      ].join('\n'));
    }
    if (normalized === 'search' || normalized === 'find') {
      const options = parseOptions(rest);
      const query = options.positionals.join(' ').trim();
      const results = registry.search(query);
      return success(runtime, 'agent.skills.search', { query, results }, renderSkillList(`Agent skills matching "${sanitizeCliText(query)}"`, snapshot.path, results));
    }
    if (normalized === 'show' || normalized === 'get') {
      const options = parseOptions(rest);
      const id = options.positionals[0];
      if (!id) return failure(runtime, 'invalid_skill_command', 'Usage: goodvibes-agent skills show <id>', 2);
      const skill = registry.get(id);
      if (!skill) return failure(runtime, 'skill_not_found', `Unknown Agent skill ${sanitizeCliText(id)}`, 1);
      return success(runtime, 'agent.skills.show', skill, renderSkill(skill));
    }
    if (normalized === 'create') {
      const skill = registry.create(skillPayloadFromOptions(parseOptions(rest)));
      return success(runtime, 'agent.skills.create', skill, [
        'Agent skill created',
        `  id ${sanitizeCliText(skill.id)}`,
        skill.enabled ? '  (enabled)' : '',
        `  enabled ${skill.enabled ? 'yes' : 'no'}`,
      ].filter(Boolean).join('\n'));
    }
    if (normalized === 'update') {
      const options = parseOptions(rest);
      const id = options.positionals[0];
      if (!id) return failure(runtime, 'invalid_skill_command', 'Usage: goodvibes-agent skills update <id> [--name ...] [--description ...] [--procedure ...]', 2);
      const skill = registry.update(id, {
        name: optionValue(options, 'name'),
        description: optionValue(options, 'description'),
        procedure: optionValue(options, 'procedure'),
        tags: csvOption(options, 'tags'),
        triggers: csvOption(options, 'triggers'),
        requirements: options.values.has('requires-env') || options.values.has('requires-command') || options.values.has('requires-commands')
          ? buildAgentSkillRequirements({
            env: csvOption(options, 'requires-env'),
            commands: csvOption(options, 'requires-command') ?? csvOption(options, 'requires-commands'),
          })
          : undefined,
        provenance: optionValue(options, 'provenance'),
      });
      return success(runtime, 'agent.skills.update', skill, [
        'Agent skill updated',
        `  id ${sanitizeCliText(skill.id)}`,
      ].join('\n'));
    }
    if (normalized === 'enable' || normalized === 'disable') {
      const options = parseOptions(rest);
      const id = options.positionals[0];
      if (!id) return failure(runtime, 'invalid_skill_command', `Usage: goodvibes-agent skills ${normalized} <id>`, 2);
      const skill = registry.setEnabled(id, normalized === 'enable');
      return success(runtime, `agent.skills.${normalized}`, skill, [
        `Agent skill ${normalized === 'enable' ? 'enabled' : 'disabled'}`,
        `  id ${sanitizeCliText(skill.id)}`,
      ].join('\n'));
    }
    if (normalized === 'review') {
      const options = parseOptions(rest);
      const id = options.positionals[0];
      if (!id) return failure(runtime, 'invalid_skill_command', 'Usage: goodvibes-agent skills review <id>', 2);
      const skill = registry.markReviewed(id);
      return success(runtime, 'agent.skills.review', skill, [
        'Agent skill reviewed',
        `  id ${sanitizeCliText(skill.id)}`,
      ].join('\n'));
    }
    if (normalized === 'stale') {
      const options = parseOptions(rest);
      const [id, ...reasonParts] = options.positionals;
      if (!id || reasonParts.length === 0) return failure(runtime, 'invalid_skill_command', 'Usage: goodvibes-agent skills stale <id> <reason>', 2);
      const skill = registry.markStale(id, reasonParts.join(' '));
      return success(runtime, 'agent.skills.stale', skill, [
        'Agent skill marked stale',
        `  id ${sanitizeCliText(skill.id)}`,
      ].join('\n'));
    }
    if (normalized === 'delete' || normalized === 'remove' || normalized === 'rm') {
      const options = parseOptions(rest);
      const id = options.positionals[0];
      if (!id) return failure(runtime, 'invalid_skill_command', 'Usage: goodvibes-agent skills delete <id> --yes', 2);
      if (!hasFlag(options, 'yes')) return failure(runtime, 'confirmation_required', `Refusing to delete Agent skill ${sanitizeCliText(id)} without --yes.`, 2);
      const deleted = registry.deleteSkill(id);
      return success(runtime, 'agent.skills.delete', {
        ...deleted.skill,
        removedBundles: deleted.removedBundles.map((bundle) => bundle.id),
        changedBundles: deleted.changedBundles.map((bundle) => bundle.id),
      }, [
        `Agent skill deleted: ${sanitizeCliText(id)}`,
        `  id ${sanitizeCliText(deleted.skill.id)}`,
        ...formatSkillDeleteBundleLines(deleted).map(sanitizeCliText),
      ].join('\n'));
    }
    return failure(runtime, 'invalid_skill_command', usageSkills(), 2);
  } catch (error) {
    return errorOutput(runtime, error, 'agent.skills.error');
  }
}
