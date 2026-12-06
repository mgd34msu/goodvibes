import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, resolve, sep } from 'node:path';
import { resolveGoodVibesHome } from '../../config/goodvibes-home.js';
import { resolveSkillRoots, listSkills, listSkillIndex } from '../../skills/index.js';
import { TemplateManager, parseTemplateFrontmatter } from '../../templates/manager.js';
import type {
  McpPromptArgument,
  McpPromptDefinition,
  McpPromptGetResult,
  McpResourceContent,
  McpResourceDefinition,
  OperatorMcpPromptProvider,
  OperatorMcpResourceProvider,
} from './stdio-server.js';

const MAX_RESOURCE_BYTES = 256 * 1024;

export interface WorkspaceMcpProviderOptions {
  readonly workingDirectory?: string | undefined;
  readonly homeDirectory?: string | undefined;
}

function extractTemplateArguments(rawContent: string): McpPromptArgument[] {
  const { body } = parseTemplateFrontmatter(rawContent);
  const seen = new Set<string>();
  const args: McpPromptArgument[] = [];
  for (const match of body.matchAll(/\{\{([A-Za-z_][A-Za-z0-9_-]*)\}\}/g)) {
    const name = match[1]!;
    if (seen.has(name)) continue;
    seen.add(name);
    args.push({ name, description: `Template variable "${name}"`, required: false });
  }
  let cursor = 0;
  let cachedCloseBrace = -1;
  while (cursor < body.length) {
    const open = body.indexOf('${', cursor);
    if (open === -1) break;
    const nameStart = open + 2;
    const firstCode = nameStart < body.length ? body.charCodeAt(nameStart) : -1;
    const validStart = (firstCode >= 65 && firstCode <= 90) || (firstCode >= 97 && firstCode <= 122) || firstCode === 95;
    if (!validStart) {
      cursor = nameStart;
      continue;
    }
    let nameEnd = nameStart + 1;
    while (nameEnd < body.length) {
      const c = body.charCodeAt(nameEnd);
      if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 45) {
        nameEnd += 1;
      } else {
        break;
      }
    }
    if (!body.startsWith(':-', nameEnd)) {
      cursor = nameEnd;
      continue;
    }
    const defaultStart = nameEnd + 2;
    if (cachedCloseBrace < defaultStart) {
      cachedCloseBrace = body.indexOf('}', defaultStart);
      if (cachedCloseBrace === -1) break;
    }
    const name = body.slice(nameStart, nameEnd);
    if (!seen.has(name)) {
      seen.add(name);
      args.push({ name, description: `Template parameter "${name}"`, required: false });
    }
    cursor = cachedCloseBrace + 1;
  }
  if (/\$[@*]|\$\d+/.test(body) && !seen.has('args')) {
    args.push({ name: 'args', description: 'Positional arguments passed to the template', required: false });
  }
  return args;
}

/**
 * Exposes GoodVibes prompt templates (`.goodvibes/templates`, `~/.goodvibes/templates`)
 * and discovered skills (`resolveSkillRoots` including `.agents/skills`) as MCP prompts.
 */
export function createWorkspaceMcpPromptProvider(options: WorkspaceMcpProviderOptions): OperatorMcpPromptProvider {
  const workingDirectory = options.workingDirectory ? resolve(options.workingDirectory) : undefined;
  const homeDirectory = options.homeDirectory
    ? resolve(options.homeDirectory)
    : resolve(resolveGoodVibesHome());
  // When workingDirectory is undefined, never fall back to process.cwd(); point both roots at
  // homeDirectory so TemplateManager only lists and loads global templates.
  const templates = new TemplateManager({
    projectRoot: workingDirectory ?? homeDirectory,
    homeDirectory,
  });

  return {
    async listPrompts(): Promise<McpPromptDefinition[]> {
      const prompts: McpPromptDefinition[] = [];
      for (const entry of templates.list()) {
        const raw = templates.load(entry.name) ?? '';
        const parsed = parseTemplateFrontmatter(raw);
        const args = extractTemplateArguments(raw);
        const scopeLabel = workingDirectory ? entry.scope : 'global';
        prompts.push({
          name: `template:${entry.name}`,
          description: parsed.description ?? (entry.preview || `Prompt template "${entry.name}" (${scopeLabel})`),
          ...(args.length > 0 ? { arguments: args } : {}),
        });
      }

      const roots = resolveSkillRoots(
        { workingDirectory, homeDirectory },
        'goodvibes',
      );
      const skills = await listSkillIndex(roots);
      for (const skill of skills) {
        prompts.push({
          name: `skill:${skill.name}`,
          description: skill.description || `GoodVibes skill "${skill.name}" (${skill.origin})`,
          arguments: [{ name: 'task', description: 'Optional task instructions to pair with this skill', required: false }],
        });
      }
      return prompts;
    },

    async getPrompt(name: string, args: Record<string, string>): Promise<McpPromptGetResult | null> {
      if (name.startsWith('template:')) {
        const templateName = name.slice('template:'.length);
        const raw = templates.load(templateName);
        if (raw === null) return null;
        const expandedArgs: Record<string, string> = { ...args };
        if (typeof args['args'] === 'string' && !Object.hasOwn(expandedArgs, '@')) {
          expandedArgs['@'] = args['args'];
          args['args']
            .trim()
            .split(/\s+/)
            .filter(Boolean)
            .forEach((tok, idx) => {
              if (!Object.hasOwn(expandedArgs, String(idx + 1))) {
                expandedArgs[String(idx + 1)] = tok;
              }
            });
        }
        const parsed = parseTemplateFrontmatter(raw);
        const text = templates.expand(raw, expandedArgs);
        return {
          ...(parsed.description ? { description: parsed.description } : {}),
          messages: [{ role: 'user', content: { type: 'text', text } }],
        };
      }

      if (name.startsWith('skill:')) {
        const skillName = name.slice('skill:'.length).toLowerCase();
        const roots = resolveSkillRoots(
          { workingDirectory, homeDirectory },
          'goodvibes',
        );
        const skills = await listSkills(roots);
        const match = skills.find((s) => s.name.toLowerCase() === skillName);
        if (!match) return null;
        const taskSuffix = args['task']?.trim() ? `\n\nTask:\n${args['task'].trim()}` : '';
        return {
          ...(match.description ? { description: match.description } : {}),
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `# Skill: ${match.name}\n\n${match.body.trim()}${taskSuffix}`,
              },
            },
          ],
        };
      }

      return null;
    },
  };
}

interface WorkspaceStaticResource {
  readonly uri: string;
  readonly name: string;
  readonly description: string;
  readonly mimeType: string;
  readonly relativePath?: string | undefined;
}

const READONLY_WORKSPACE_FILES: readonly Omit<WorkspaceStaticResource, 'uri'>[] = [
  { name: 'README.md', description: 'Workspace README documentation', mimeType: 'text/markdown', relativePath: 'README.md' },
  { name: 'AGENTS.md', description: 'Workspace agent instructions', mimeType: 'text/markdown', relativePath: 'AGENTS.md' },
  { name: 'package.json', description: 'Workspace package manifest', mimeType: 'application/json', relativePath: 'package.json' },
];

function isPathWithinRoot(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate.startsWith(prefix);
}

/**
 * Resolve a relative allowlisted file strictly inside `root`, refusing symbolic links
 * (`lstatSync`) and verifying canonical `realpathSync` containment on both root and target.
 */
function resolveSafeWorkspaceFile(root: string, relativePath: string): { readonly realPath: string; readonly size: number } | null {
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return null;
  }
  const abs = resolve(root, relativePath);
  if (!isPathWithinRoot(abs, root)) return null;
  try {
    const lst = lstatSync(abs);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_RESOURCE_BYTES) return null;
    const realAbs = realpathSync(abs);
    if (!isPathWithinRoot(realAbs, realRoot)) return null;
    return { realPath: realAbs, size: lst.size };
  } catch {
    return null;
  }
}

/**
 * Exposes strictly read-only workspace metadata & top-level project documentation
 * resources (`goodvibes://workspace/*`) with explicit allowlist & byte cap.
 */
export function createWorkspaceMcpResourceProvider(options: WorkspaceMcpProviderOptions): OperatorMcpResourceProvider {
  const root = options.workingDirectory ? resolve(options.workingDirectory) : undefined;

  const catalog = (): WorkspaceStaticResource[] => {
    const items: WorkspaceStaticResource[] = [
      {
        uri: 'goodvibes://workspace/info',
        name: 'Workspace Info',
        description: 'Read-only metadata about the active GoodVibes workspace',
        mimeType: 'application/json',
      },
    ];
    if (!root) return items;
    for (const file of READONLY_WORKSPACE_FILES) {
      if (!file.relativePath) continue;
      if (resolveSafeWorkspaceFile(root, file.relativePath) !== null) {
        items.push({
          uri: `goodvibes://workspace/${file.relativePath}`,
          name: file.name,
          description: file.description,
          mimeType: file.mimeType,
          relativePath: file.relativePath,
        });
      }
    }
    return items;
  };

  return {
    listResources(): McpResourceDefinition[] {
      return catalog().map(({ uri, name, description, mimeType }) => ({
        uri,
        name,
        description,
        mimeType,
      }));
    },

    readResource(uri: string): McpResourceContent | null {
      const entry = catalog().find((item) => item.uri === uri);
      if (!entry) return null;
      if (uri === 'goodvibes://workspace/info') {
        return {
          uri,
          mimeType: 'application/json',
          text: JSON.stringify(
            {
              workingDirectory: root ?? null,
              name: root ? basename(root) : null,
              readOnly: true,
            },
            null,
            2,
          ),
        };
      }
      if (!root || !entry.relativePath) return null;
      const safeFile = resolveSafeWorkspaceFile(root, entry.relativePath);
      if (!safeFile) return null;
      try {
        return {
          uri,
          mimeType: entry.mimeType,
          text: readFileSync(safeFile.realPath, 'utf-8'),
        };
      } catch {
        return null;
      }
    },
  };
}
