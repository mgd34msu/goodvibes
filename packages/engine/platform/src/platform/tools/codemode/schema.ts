import type { ToolDefinition } from '../../types/tools.js';

export const CODEMODE_TOOL_NAME = 'codemode';
export const CODEMODE_CLASSIFY_TOOL_NAME = 'codemode_classify';
export const CODEMODE_GENERATE_IMAGES_TOOL_NAME = 'codemode_generate_images';

export const CODEMODE_CLASSIFY_DEFINITION: ToolDefinition = {
  name: CODEMODE_CLASSIFY_TOOL_NAME,
  nestedOnly: true,
  category: 'delegate',
  sideEffects: ['network'],
  description: 'Classify a prompt against candidate labels via Jev on behalf of a codemode script.',
  parameters: {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        description: 'Prompt or text snippet to classify.',
      },
      labels: {
        type: 'array',
        items: { type: 'string' },
        description: 'Candidate classification labels.',
      },
    },
    required: ['prompt', 'labels'],
    additionalProperties: false,
  },
};

export const CODEMODE_GENERATE_IMAGES_DEFINITION: ToolDefinition = {
  name: CODEMODE_GENERATE_IMAGES_TOOL_NAME,
  nestedOnly: true,
  category: 'delegate',
  sideEffects: ['network'],
  description: 'Generate images via a configured media provider on behalf of a codemode script.',
  parameters: {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        description: 'Image generation prompt.',
      },
      providerId: {
        type: 'string',
        description: 'Optional media provider identifier.',
      },
      modelId: {
        type: 'string',
        description: 'Optional media model identifier.',
      },
      size: {
        type: 'string',
        description: 'Optional requested image size.',
      },
      aspectRatio: {
        type: 'string',
        description: 'Optional requested image aspect ratio.',
      },
    },
    required: ['prompt'],
    additionalProperties: false,
  },
};

export const CODEMODE_DEFINITION: ToolDefinition = {
  name: CODEMODE_TOOL_NAME,
  core: true,
  category: 'execute',
  sideEffects: ['exec'],
  description:
    'Execute a TypeScript script inside an isolated QuickJS-WASM sandbox (zero ambient host/fs/network access) to compose registered tools programmatically with top-level await and Promise.all. '
    + 'Globals inside the script: `tools.<name>(args)` (every registered tool runs through the real permission gate and hooks), `ALL_TOOLS`, `searchTools(query, limit?)`, `describeTool(name)`, `describeNamespace(prefix)`, '
    + '`text(str)`, `image(base64OrDataUrl, mimeType?)`, `console.log(...)`, branch-scoped `store(key, value)` / `load(key)` / `listStoreKeys()`, `models.classify(prompt, labels)`, and `models.generateImages(prompt, options?)`. '
    + 'Return a value or call `text()`/`console.log()` to produce output. Prefer codemode when chaining 3+ tool calls, filtering large results before returning them, or running parallel reads.',
  parameters: {
    type: 'object',
    properties: {
      code: {
        type: 'string',
        description: 'TypeScript (or JavaScript) source code to run inside the isolated QuickJS-WASM sandbox. Top-level `await` and `return` are supported.',
      },
      timeout_ms: {
        type: 'number',
        description: 'Optional execution timeout in milliseconds (clamped to the configured ceiling).',
      },
      max_output_tokens: {
        type: 'number',
        description: 'Optional inline output token budget before spilling full output to a temp file.',
      },
    },
    required: ['code'],
    additionalProperties: false,
  },
};

export interface CodemodeToolCatalogEntry {
  readonly name: string;
  readonly description: string;
  readonly category: string;
  readonly parameters: Record<string, unknown>;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((tok) => tok.length > 1);
}

/**
 * Lightweight BM25 ranking over the live registered tool catalog.
 */
export function searchToolCatalog(
  catalog: readonly CodemodeToolCatalogEntry[],
  query: string,
  limit = 10,
): Array<{ readonly name: string; readonly description: string; readonly category: string; readonly score: number }> {
  const queryTerms = tokenize(query);
  if (queryTerms.length === 0 || catalog.length === 0) {
    return catalog.slice(0, Math.max(1, limit)).map((entry) => ({
      name: entry.name,
      description: entry.description,
      category: entry.category,
      score: 0,
    }));
  }

  const docs = catalog.map((entry) => {
    const paramKeys = Object.keys(
      (entry.parameters['properties'] as Record<string, unknown> | undefined) ?? {},
    ).join(' ');
    const tokens = tokenize(`${entry.name} ${entry.name.replace(/[_.:-]/g, ' ')} ${entry.category} ${entry.description} ${paramKeys}`);
    const freq = new Map<string, number>();
    for (const tok of tokens) {
      freq.set(tok, (freq.get(tok) ?? 0) + 1);
    }
    return { entry, length: tokens.length || 1, freq };
  });

  const avgdl = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length;
  const docCount = docs.length;
  const k1 = 1.5;
  const b = 0.75;

  const df = new Map<string, number>();
  for (const term of new Set(queryTerms)) {
    let count = 0;
    for (const doc of docs) {
      if (doc.freq.has(term)) count++;
    }
    df.set(term, count);
  }

  const scored = docs.map((doc) => {
    let score = 0;
    for (const term of queryTerms) {
      const tf = doc.freq.get(term) ?? 0;
      if (tf === 0) continue;
      const nq = df.get(term) ?? 0;
      const idf = Math.log((docCount - nq + 0.5) / (nq + 0.5) + 1);
      score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (doc.length / avgdl))));
    }
    if (doc.entry.name.toLowerCase().includes(query.trim().toLowerCase())) {
      score += 3;
    }
    return {
      name: doc.entry.name,
      description: doc.entry.description,
      category: doc.entry.category,
      score: Number(score.toFixed(4)),
    };
  });

  return scored
    .filter((item) => item.score > 0)
    .sort((a, bItem) => bItem.score - a.score)
    .slice(0, Math.max(1, limit));
}

export function describeToolSchema(
  catalog: readonly CodemodeToolCatalogEntry[],
  name: string,
): CodemodeToolCatalogEntry | null {
  return catalog.find((entry) => entry.name === name) ?? null;
}

export function describeToolNamespace(
  catalog: readonly CodemodeToolCatalogEntry[],
  prefix: string,
): Array<{ readonly name: string; readonly description: string; readonly category: string }> {
  const normalized = prefix.trim().toLowerCase();
  if (!normalized) {
    return catalog.map(({ name, description, category }) => ({ name, description, category }));
  }
  return catalog
    .filter((entry) => {
      const lower = entry.name.toLowerCase();
      return (
        lower === normalized
        || lower.startsWith(`${normalized}_`)
        || lower.startsWith(`${normalized}.`)
        || lower.startsWith(`${normalized}:`)
        || entry.category.toLowerCase() === normalized
      );
    })
    .map(({ name, description, category }) => ({ name, description, category }));
}
