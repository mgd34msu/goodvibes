import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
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
  for (const match of body.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_-]*):-[^}]*\}/g)) {
    const name = match[1]!;
    if (seen.has(name)) continue;
    seen.add(name);
    args.push({ name, description: `Template parameter "${name}"`, required: false });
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
  const projectRoot = options.workingDirectory ? resolve(options.workingDirectory) : process.cwd();
  const homeDirectory = options.homeDirectory ? resolve(options.homeDirectory) : (process.env.HOME ?? projectRoot);
  const templates = new TemplateManager({ projectRoot, homeDirectory });

  return {
    async listPrompts(): Promise<McpPromptDefinition[]> {
      const prompts: McpPromptDefinition[] = [];
      for (const entry of templates.list()) {
        const raw = templates.load(entry.name) ?? '';
        const parsed = parseTemplateFrontmatter(raw);
        const args = extractTemplateArguments(raw);
        prompts.push({
          name: `template:${entry.name}`,
          description: parsed.description ?? (entry.preview || `Prompt template "${entry.name}" (${entry.scope})`),
          ...(args.length > 0 ? { arguments: args } : {}),
        });
      }

      const roots = resolveSkillRoots(
        { workingDirectory: options.workingDirectory, homeDirectory },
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
          { workingDirectory: options.workingDirectory, homeDirectory },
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
      const abs = join(root, file.relativePath);
      if (existsSync(abs)) {
        try {
          const st = statSync(abs);
          if (st.isFile() && st.size <= MAX_RESOURCE_BYTES) {
            items.push({
              uri: `goodvibes://workspace/${file.relativePath}`,
              name: file.name,
              description: file.description,
              mimeType: file.mimeType,
              relativePath: file.relativePath,
            });
          }
        } catch {
          // Ignore unreadable entries
        }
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
      const abs = resolve(root, entry.relativePath);
      if (!abs.startsWith(`${root}/`) && abs !== root) return null;
      try {
        const st = statSync(abs);
        if (!st.isFile() || st.size > MAX_RESOURCE_BYTES) return null;
        return {
          uri,
          mimeType: entry.mimeType,
          text: readFileSync(abs, 'utf-8'),
        };
      } catch {
        return null;
      }
    },
  };
}
