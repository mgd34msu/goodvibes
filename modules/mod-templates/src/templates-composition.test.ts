import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  createTemplatesModule,
  extractTemplateVariables,
  parseTemplateArgs,
  parseTemplateFrontmatter,
  renderTemplateBody,
  TemplateStore,
} from './index.ts';

describe('mod-templates scopes, shadowing, YAML frontmatter, recursive composition, positional args & redaction', () => {
  test('strips YAML frontmatter, supports shell-style positional/default args, and blocks prototype pollution', () => {
    const raw = [
      '---',
      'description: "Release checklist"',
      'argument-hint: "<env> [tag]"',
      '---',
      'Deploy {{service}} to $1 (tag=${2:-latest}, region=${region:-us-east-1}) rest=${@:2} all=$@',
    ].join('\n');

    const meta = parseTemplateFrontmatter(raw);
    expect(meta.description).toBe('Release checklist');
    expect(meta.argumentHint).toBe('<env> [tag]');
    expect(meta.body.startsWith('Deploy ')).toBe(true);

    expect(extractTemplateVariables(raw)).toEqual(['service', 'region']);

    const parsed = parseTemplateArgs(['staging', 'v4.1.0', 'extra', 'service=daemon', '__proto__=polluted', 'constructor=bad']);
    expect(parsed['1']).toBe('staging');
    expect(parsed['2']).toBe('v4.1.0');
    expect(parsed['@']).toBe('staging v4.1.0 extra');
    expect(parsed['service']).toBe('daemon');
    expect(Object.prototype.hasOwnProperty.call(parsed, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(parsed, 'constructor')).toBe(false);

    const rendered = renderTemplateBody(raw, parsed);
    expect(rendered).toBe('Deploy daemon to staging (tag=v4.1.0, region=us-east-1) rest=v4.1.0 extra all=staging v4.1.0 extra');

    // Default fallback when positional/named arg missing + prototype-key safety (`toString` must NOT resolve)
    const fallback = renderTemplateBody('Hi {{toString}} {{1}} ${1:-anon} ${missing:-fallback} $2', {});
    expect(fallback).toBe('Hi {{toString}} {{1}} anon fallback ');
  });

  test('supports project vs global scopes with shadowing, recursive {{template:name}} bounded to depth 3, redaction, conflict errors, and RPCs', async () => {
    const db = new Database(':memory:');
    try {
      const store = new TemplateStore(db);
      store.save({ id: 'tpl_greet', name: 'greet', scope: 'global', body: 'Hello {{who}}' });
      expect(store.render('greet', { who: 'world' })).toBe('Hello world');

      // 1. Project scope shadows global scope with shadowsGlobal metadata
      store.save({ name: 'header', scope: 'global', body: '[GLOBAL HEADER]' });
      const projHeader = store.save({ name: 'header', scope: 'project', projectId: 'proj-a', body: '[PROJ-A HEADER]' });
      expect(projHeader.scope).toBe('project');
      expect(projHeader.projectId).toBe('proj-a');
      expect(projHeader.shadowsGlobal).toBe(true);

      expect(store.render('header', {}, { projectId: 'proj-a' })).toBe('[PROJ-A HEADER]');
      expect(store.render('header', {}, { projectId: 'proj-b' })).toBe('[GLOBAL HEADER]');

      // Duplicate name conflict when passing a different explicit id in same scope/project
      expect(() =>
        store.save({ id: 'tpl_other_id', name: 'header', scope: 'project', projectId: 'proj-a', body: 'conflict' }),
      ).toThrow(/already owned/i);

      // 2. Recursive {{template:name}} inline composition (respects scope shadowing + stops at depth 3 + survives cycles)
      store.save({ name: 'leaf', scope: 'global', body: '---\ndescription: Leaf\n---\nLeaf({{x}})' });
      store.save({ name: 'mid', scope: 'global', body: 'Mid->{{template:leaf}}' });
      store.save({ name: 'top', scope: 'global', body: '{{template:header}} Top->{{template:mid}}' });
      expect(store.render('top', { x: 'ok' }, { projectId: 'proj-a' })).toBe('[PROJ-A HEADER] Top->Mid->Leaf(ok)');

      // Depth > 3 non-cyclic chain stops cleanly at depth 3; direct/mutual cycles throw cleanly
      store.save({ name: 'chain5', scope: 'global', body: 'D5' });
      store.save({ name: 'chain4', scope: 'global', body: 'D4({{template:chain5}})' });
      store.save({ name: 'chain3', scope: 'global', body: 'D3({{template:chain4}})' });
      store.save({ name: 'chain2', scope: 'global', body: 'D2({{template:chain3}})' });
      store.save({ name: 'chain1', scope: 'global', body: 'D1({{template:chain2}})' });
      const deepOut = store.render('chain1', {});
      expect(deepOut).toBe('D1(D2(D3(D4({{template:chain5}}))))');

      store.save({ name: 'cycleA', scope: 'global', body: 'A({{template:cycleB}})' });
      store.save({ name: 'cycleB', scope: 'global', body: 'B({{template:cycleA}})' });
      expect(() => store.render('cycleA', {})).toThrow(/Circular template include detected/i);

      // 3. Secrets in template name and body are redacted before SQLite persistence
      const syntheticSecret = ['pass', 'word', '=', 'tpl_secret_55'].join('');
      const redacted = store.save({
        name: `secret-${syntheticSecret}`,
        body: `Connect using ${syntheticSecret} for {{env}}`,
      });
      expect(redacted.name).not.toContain('tpl_secret_55');
      expect(redacted.body).not.toContain('tpl_secret_55');

      // 4. Module RPCs (save, list, render, delete) and dispose lifecycle
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      const mod = createTemplatesModule(db);
      mod.setup({
        registerRpc: (def) => {
          rpcs.set(def.method, def.handler as (input: unknown) => Promise<unknown>);
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const savedRpc = await rpcs.get('templates.save')!({
        name: 'deploy',
        scope: 'project',
        projectId: 'proj-a',
        body: '{{template:header}} Deploy $1',
      }) as { id: string };
      const listRpc = await rpcs.get('templates.list')!({ projectId: 'proj-a' }) as { templates: Array<{ name: string }> };
      expect(listRpc.templates.some((t) => t.name === 'deploy')).toBe(true);
      const renderedRpc = await rpcs.get('templates.render')!({
        nameOrId: 'deploy',
        projectId: 'proj-a',
        values: { '1': 'prod' },
      }) as { rendered: string };
      expect(renderedRpc.rendered).toBe('[PROJ-A HEADER] Deploy prod');
      const delRpc = await rpcs.get('templates.delete')!({ id: savedRpc.id }) as { deleted: boolean };
      expect(delRpc.deleted).toBe(true);
      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('Round-2 audit regression: single-pass substitution prevents value-injection & nested template double-interpolation', () => {
    // 1. Direct value injection containing $1, ${secret:-leaked}, {{secret}}, $@
    expect(
      renderTemplateBody('User said: {{msg}}', {
        msg: 'Pay $1 or ${secret:-leaked}',
        '1': 'OWNED',
        secret: 'TOP_SECRET',
      }),
    ).toBe('User said: Pay $1 or ${secret:-leaked}');

    expect(
      renderTemplateBody('Echo: {{msg}} | Pos: $1 | All: $@', {
        msg: '{{secret}} ${1:-fallback} ${@:1} $1 $*',
        '1': 'ARG1',
        secret: 'TOP_SECRET',
      }),
    ).toBe('Echo: {{secret}} ${1:-fallback} ${@:1} $1 $* | Pos: ARG1 | All: ARG1');

    // 2. Value containing {{template:child}} must NEVER trigger template inclusion
    const nested = renderTemplateBody(
      'Outer: {{msg}} | Included: {{template:child}}',
      {
        msg: '{{template:secret_tpl}} $1 ${secret:-leaked}',
        childVal: 'Pay $1 or {{secret}} or ${secret:-leaked}',
        '1': 'OWNED',
        secret: 'TOP_SECRET',
      },
      {
        resolveTemplate: (name) => {
          if (name === 'secret_tpl') return 'SHOULD_NEVER_EXPAND';
          if (name === 'child') return '---\ndescription: child\n---\nChild saw: {{childVal}}';
          return null;
        },
      },
    );
    expect(nested).toBe(
      'Outer: {{template:secret_tpl}} $1 ${secret:-leaked} | Included: Child saw: Pay $1 or {{secret}} or ${secret:-leaked}',
    );
  });

  test('regression: composeTemplateBody rejects Billion Laughs fanout & cycles, preserves non-cyclic diamond reuse, and templates.save caps body at 262_144 chars', () => {
    const db = new Database(':memory:');
    try {
      const store = new TemplateStore(db);

      // 1. Self-referencing cycle rejected cleanly (both via TemplateStore.render and direct renderTemplateBody)
      store.save({ name: 'self-loop', scope: 'global', body: 'Loop({{template:self-loop}})' });
      expect(() => store.render('self-loop', {})).toThrow(/Circular template include detected: "self-loop"/);
      expect(() =>
        renderTemplateBody('Direct({{template:self-loop}})', {}, {
          resolveTemplate: (name) => (name === 'self-loop' ? 'Loop({{template:self-loop}})' : null),
        }),
      ).toThrow(/Circular template include detected: "self-loop"/);

      // 2. Multi-level "Billion Laughs" expansion-count fanout (> 64 includes) rejected cleanly
      store.save({ name: 'bl-leaf', scope: 'global', body: 'X' });
      store.save({ name: 'bl-mid', scope: 'global', body: '{{template:bl-leaf}}'.repeat(10) });
      store.save({ name: 'bl-top', scope: 'global', body: '{{template:bl-mid}}'.repeat(10) });
      expect(() => store.render('bl-top', {})).toThrow(/expansion limit exceeded/i);

      // 3. Output-size fanout (> 262_144 chars with <= 64 includes) rejected cleanly
      store.save({ name: 'big-leaf', scope: 'global', body: 'A'.repeat(30_000) });
      store.save({ name: 'big-top', scope: 'global', body: '{{template:big-leaf}}'.repeat(10) });
      expect(() => store.render('big-top', {})).toThrow(/maximum size/i);

      // 4. Non-cyclic diamond / sibling reuse of a small leaf template still works cleanly within budget
      store.save({ name: 'shared-leaf', scope: 'global', body: '[{{tag}}]' });
      store.save({ name: 'branch-left', scope: 'global', body: 'L({{template:shared-leaf}},{{template:shared-leaf}})' });
      store.save({ name: 'branch-right', scope: 'global', body: 'R({{template:shared-leaf}},{{template:shared-leaf}})' });
      store.save({ name: 'diamond-top', scope: 'global', body: '{{template:branch-left}}+{{template:branch-right}}+{{template:shared-leaf}}' });
      expect(store.render('diamond-top', { tag: 'ok' })).toBe('L([ok],[ok])+R([ok],[ok])+[ok]');

      // 5. templates.save RPC inputSchema enforces .max(262_144) on body
      let saveSchema: { safeParse: (v: unknown) => { success: boolean } } | undefined;
      const mod = createTemplatesModule(db);
      mod.setup({
        registerRpc: (def) => {
          if (def.method === 'templates.save') {
            saveSchema = def.inputSchema as { safeParse: (v: unknown) => { success: boolean } };
          }
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });
      expect(saveSchema).toBeDefined();
      expect(saveSchema!.safeParse({ name: 'at-limit', body: 'x'.repeat(262_144) }).success).toBe(true);
      expect(saveSchema!.safeParse({ name: 'over-limit', body: 'x'.repeat(262_145) }).success).toBe(false);
      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('regressions: renderTemplateBody caps variable amplification & oversized root bodies, and TemplateStore.save enforces 262_144-char limit', () => {
    const db = new Database(':memory:');
    try {
      const store = new TemplateStore(db);

      // 1. Oversized root body rejected immediately at depth === 0 even without resolveTemplate
      expect(() => renderTemplateBody('a'.repeat(262_145), {})).toThrow(/maximum size/i);

      // 2. {{x}} variable amplification exceeding 262_144 chars is rejected cleanly
      expect(() =>
        renderTemplateBody('{{x}}'.repeat(60), { x: 'a'.repeat(5_000) }),
      ).toThrow(/Rendered template output exceeds maximum size \(262144 chars\)/);

      // 3. Positional / $@ amplification exceeding 262_144 chars is rejected cleanly
      expect(() =>
        renderTemplateBody('$@'.repeat(60), { '1': 'b'.repeat(5_000) }),
      ).toThrow(/Rendered template output exceeds maximum size \(262144 chars\)/);

      // 4. Exact boundary (262_144 chars) succeeds; 1 char over throws
      const exactRendered = renderTemplateBody('{{x}}', { x: 'c'.repeat(262_144) });
      expect(exactRendered.length).toBe(262_144);
      expect(() => renderTemplateBody('{{x}}!', { x: 'c'.repeat(262_144) })).toThrow(
        /Rendered template output exceeds maximum size \(262144 chars\)/,
      );

      // 5. TemplateStore.save() directly enforces MAX_TEMPLATE_OUTPUT_CHARS matching RPC schema
      expect(() => store.save({ name: 'oversized-direct', body: 'z'.repeat(262_145) })).toThrow(/maximum size/i);
      const savedAtLimit = store.save({ name: 'exact-limit-direct', body: 'z'.repeat(262_144) });
      expect(savedAtLimit.body.length).toBe(262_144);
    } finally {
      db.close();
    }
  });

  test('regression: all 4 templates RPC handlers reject after dispose() without resurrecting TemplateStore', async () => {
    const db = new Database(':memory:');
    try {
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      const mod = createTemplatesModule(db);
      mod.setup({
        registerRpc: (def) => { rpcs.set(def.method, def.handler as (input: unknown) => Promise<unknown>); },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const saved = await rpcs.get('templates.save')!({
        name: 'greeting',
        body: 'Hello {{user}}',
      }) as { id: string };

      mod.dispose?.();

      expect(rpcs.size).toBe(4);
      const rpcCalls: Array<[string, unknown]> = [
        ['templates.save', { name: 'late', body: 'Should fail' }],
        ['templates.list', {}],
        ['templates.render', { nameOrId: 'greeting', values: { user: 'Alice' } }],
        ['templates.delete', { id: saved.id }],
      ];
      for (const [method, input] of rpcCalls) {
        await expect(rpcs.get(method)!(input)).rejects.toThrow(/disposed/i);
      }

      // Verify SQLite state was NOT mutated post-dispose
      const verifyStore = new TemplateStore(db);
      const list = verifyStore.list();
      expect(list).toHaveLength(1);
      expect(list[0]!.id).toBe(saved.id);
    } finally {
      db.close();
    }
  });

  test('TemplateStore self-heals legacy pre-migration mod_templates schema (missing scope/project_id and single-column UNIQUE(name)) cleanly on startup', () => {
    const db = new Database(':memory:');
    try {
      // Simulate an already-migrated DB created by the older import-v3 schema (no scope, no project_id, UNIQUE(name))
      db.exec(`
        CREATE TABLE mod_templates (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          body TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      db.query('INSERT INTO mod_templates (id, name, body, updated_at) VALUES (?, ?, ?, ?)').run(
        'v3_tpl_review',
        'review',
        'Review {{branch}} carefully.',
        1_700_000_000_000,
      );

      // Opening TemplateStore must NOT crash and must self-heal schema while preserving existing rows
      const store = new TemplateStore(db);
      const cols = db.query<{ name: string }, []>('PRAGMA table_info(mod_templates)').all().map((c) => c.name);
      expect(cols).toContain('scope');
      expect(cols).toContain('project_id');

      const listed = store.list();
      expect(listed).toHaveLength(1);
      expect(listed[0]!.id).toBe('v3_tpl_review');
      expect(listed[0]!.name).toBe('review');
      expect(listed[0]!.scope).toBe('global');
      expect(store.render('review', { branch: 'main' })).toBe('Review main carefully.');

      // Project-scoped template with the SAME name shadows the migrated global template without UNIQUE(name) failure
      const proj = store.save({
        name: 'review',
        scope: 'project',
        projectId: 'repo-alpha',
        body: 'Project alpha review for {{branch}}.',
      });
      expect(proj.scope).toBe('project');
      expect(proj.projectId).toBe('repo-alpha');
      expect(proj.shadowsGlobal).toBe(true);
      expect(store.render('review', { branch: 'feat' }, { projectId: 'repo-alpha' })).toBe('Project alpha review for feat.');
      expect(store.render('review', { branch: 'feat' }, { projectId: 'other-repo' })).toBe('Review feat carefully.');
    } finally {
      db.close();
    }
  });
});
