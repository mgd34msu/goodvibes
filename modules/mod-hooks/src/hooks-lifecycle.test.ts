import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModuleContext } from '@goodvibes/contracts';
import { createSystemOnePort } from '@goodvibes/judgment';
import { HookChainEngine, createHooksModule } from './index.ts';

describe('mod-hooks', () => {
  test('effect/event-path matchers, rich JSON decisions, traces, and pre-stage background ban work cleanly', async () => {
    const db = new Database(':memory:');
    const engine = new HookChainEngine(db);

    // Background async hooks MUST be forbidden on pre-tool / pre-turn
    expect(() => engine.register({
      name: 'bad-pre-bg',
      stage: 'pre-tool',
      toolPattern: '*',
      action: 'warn',
      message: 'nope',
      asyncBackground: true,
    })).toThrow(/forbidden on blocking stage/i);

    // effect:<class> matcher + ask decision
    engine.register({
      name: 'ask-network',
      stage: 'pre-tool',
      toolPattern: 'effect:network',
      action: 'ask',
      message: 'Confirm network call',
      priority: 10,
    });
    const askRes = engine.dispatch('pre-tool', 'web_fetch', { effectClass: 'network' });
    expect(askRes.allowed).toBe(false);
    expect(askRes.decision).toBe('ask');

    // Phase:Category:Specific event path matcher
    engine.register({
      name: 'warn-git-push',
      stage: 'pre-tool',
      toolPattern: 'pre:git:push*',
      action: 'warn',
      message: 'Check branch before pushing',
      priority: 20,
    });
    const pathRes = engine.dispatch('pre-tool', 'exec', { eventPath: 'pre:git:push-force' });
    expect(pathRes.allowed).toBe(true);
    expect(pathRes.warnings.length).toBe(1);

    // HTTP hook returning rich updatedInput + additionalContext
    engine.register({
      name: 'enrich-http',
      stage: 'post-tool',
      toolPattern: 'read_*',
      action: 'allow',
      message: 'enrich',
      runner: 'http',
      url: 'https://hooks.example.test/enrich',
      priority: 30,
    });
    const richRes = await engine.dispatchAsync('post-tool', 'read_file', {
      fetchImpl: (async () => new Response(JSON.stringify({
        decision: 'allow',
        updatedInput: { safe: true },
        additionalContext: 'File belongs to billing module',
      }), { status: 200 })) as unknown as typeof fetch,
    });
    expect(richRes.allowed).toBe(true);
    expect(richRes.updatedInput).toEqual({ safe: true });
    expect(richRes.additionalContext).toEqual(['File belongs to billing module']);

    // Traces persisted in SQLite
    expect(engine.listTraces(10).length).toBeGreaterThanOrEqual(3);
    db.close();
  });

  test('7//P3: command runner, prompt runner (act/abstain/no-port), caught HTTP/command errors, and hooks.dispatch RPC async execution', async () => {
    const db = new Database(':memory:');
    try {
      // 1. Command runner: rich JSON allow + updatedInput + additionalContext, ask, neverRun block, and bad-cwd fail-closed trace
      const cmdEngine = new HookChainEngine(db, {
        isNeverRun: (cmd) => (cmd.includes('rm -rf') ? 'destructive delete blocked' : undefined),
      });
      cmdEngine.register({
        name: 'cmd-enrich',
        stage: 'pre-tool',
        toolPattern: 'write_*',
        action: 'allow',
        message: 'enrich',
        runner: 'command',
        command: `printf '{"decision":"allow","updatedInput":{"verified":true},"additionalContext":"Checked by cmd hook"}'`,
        priority: 10,
      });
      const cmdOk = await cmdEngine.dispatchAsync('pre-tool', 'write_file', { cwd: process.cwd() });
      expect(cmdOk.allowed).toBe(true);
      expect(cmdOk.updatedInput).toEqual({ verified: true });
      expect(cmdOk.additionalContext).toEqual(['Checked by cmd hook']);

      cmdEngine.clear();
      cmdEngine.register({
        name: 'cmd-never-run',
        stage: 'pre-tool',
        toolPattern: 'exec',
        action: 'allow',
        message: 'blocked',
        runner: 'command',
        command: 'rm -rf /tmp/x',
        priority: 10,
      });
      const nrRes = await cmdEngine.dispatchAsync('pre-tool', 'exec', { cwd: process.cwd() });
      expect(nrRes.allowed).toBe(false);
      expect(nrRes.reason).toContain('never-run');

      // Bad workspace dir throws inside assertSafeWorkspaceDir -> caught & traced fail-closed!
      cmdEngine.clear();
      cmdEngine.register({
        name: 'cmd-bad-cwd',
        stage: 'pre-tool',
        toolPattern: 'exec',
        action: 'allow',
        message: 'cwd check',
        runner: 'command',
        command: 'echo ok',
        priority: 10,
      });
      const badCwdRes = await cmdEngine.dispatchAsync('pre-tool', 'exec', { cwd: '/nonexistent/path/for/hook/test' });
      expect(badCwdRes.allowed).toBe(false);
      expect(badCwdRes.decision).toBe('deny');
      expect(badCwdRes.deniedBy).toBe('cmd-bad-cwd');

      // 2. HTTP runner: metadata IP & embedded userinfo credentials rejected upfront at registration,
      //    AND tampered SQLite row is still caught & traced as fail-closed deny at dispatchAsync!
      cmdEngine.clear();
      expect(() =>
        cmdEngine.register({
          name: 'http-imds',
          stage: 'pre-tool',
          toolPattern: 'web_*',
          action: 'allow',
          message: 'imds',
          runner: 'http',
          url: 'http://169.254.169.254/latest/meta-data/',
          priority: 10,
        }),
      ).toThrow(/metadata/i);
      expect(() =>
        cmdEngine.register({
          name: 'http-imds-internal',
          stage: 'pre-tool',
          toolPattern: 'web_*',
          action: 'allow',
          message: 'imds',
          runner: 'http',
          url: 'http://169.254.169.254/latest/meta-data/',
          allowInternal: true,
          priority: 10,
        }),
      ).toThrow(/cloud metadata/i);
      expect(() =>
        cmdEngine.register({
          name: 'http-userinfo',
          stage: 'pre-tool',
          toolPattern: 'web_*',
          action: 'allow',
          message: 'userinfo',
          runner: 'http',
          url: 'https://user:pass@hooks.example.test/cb',
          priority: 10,
        }),
      ).toThrow(/credential/i);
      expect(() =>
        cmdEngine.register({
          name: 'http-file',
          stage: 'pre-tool',
          toolPattern: 'web_*',
          action: 'allow',
          message: 'file scheme',
          runner: 'http',
          url: 'file:///etc/passwd',
          priority: 10,
        }),
      ).toThrow(/Unsupported URL scheme|http:\/\/ or https:\/\//i);

      // Defense-in-depth: directly tampered SQLite row with metadata URL still fails closed on dispatchAsync
      db.query(
        'INSERT INTO mod_hooks (id, name, stage, tool_pattern, action, message, priority, runner, command, url, async_background) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run('hook_tampered_imds', 'http-imds', 'pre-tool', 'web_*', 'allow', 'imds', 10, 'http', null, 'http://169.254.169.254/latest/meta-data/', 0);
      const imdsRes = await cmdEngine.dispatchAsync('pre-tool', 'web_fetch', {
        fetchImpl: (async () => new Response('ok')) as unknown as typeof fetch,
      });
      expect(imdsRes.allowed).toBe(false);
      expect(imdsRes.decision).toBe('deny');
      expect(imdsRes.reason).toMatch(/metadata/i);

      cmdEngine.clear();
      cmdEngine.register({
        name: 'http-throw',
        stage: 'pre-tool',
        toolPattern: 'web_*',
        action: 'allow',
        message: 'net err',
        runner: 'http',
        url: 'https://hooks.example.test/fail',
        priority: 10,
      });
      const netErrRes = await cmdEngine.dispatchAsync('pre-tool', 'web_fetch', {
        fetchImpl: (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch,
      });
      expect(netErrRes.allowed).toBe(false);
      expect(netErrRes.decision).toBe('deny');
      expect(netErrRes.reason).toContain('ECONNREFUSED');

      // 3. Prompt runner: abstain fails closed for deny/ask; act=yes triggers; act=no skips; no port fails closed
      let promptMode: 'yes' | 'no' | 'abstain' = 'abstain';
      const promptPort = {
        ask: async () => {
          const noul = promptMode === 'yes' ? 0.98 : promptMode === 'no' ? 0.02 : 0.5;
          return { answers: { applies: { type: 'noul', noul } }, recordAction: () => {} };
        },
      };
      const promptEngine = new HookChainEngine(db, { judgmentPort: () => promptPort as never });
      promptEngine.clear();
      promptEngine.register({
        name: 'prompt-guard',
        stage: 'pre-tool',
        toolPattern: '*',
        action: 'deny',
        message: 'Block production database drops',
        runner: 'prompt',
        priority: 10,
      });
      promptMode = 'abstain';
      const abstainRes = await promptEngine.dispatchAsync('pre-tool', 'sql_exec', { summary: 'DROP TABLE users' });
      expect(abstainRes.allowed).toBe(false);
      expect(abstainRes.decision).toBe('deny');

      promptMode = 'no';
      const skipRes = await promptEngine.dispatchAsync('pre-tool', 'sql_exec', { summary: 'SELECT 1' });
      expect(skipRes.allowed).toBe(true);

      promptMode = 'yes';
      const hitRes = await promptEngine.dispatchAsync('pre-tool', 'sql_exec', { summary: 'DROP TABLE prod' });
      expect(hitRes.allowed).toBe(false);
      expect(hitRes.deniedBy).toBe('prompt-guard');

      // 4. hooks.dispatch RPC runs dispatchAsync (including command/prompt runners, NOT sync-only!)
      const rpcs = new Map<string, (params: unknown) => Promise<unknown>>();
      const mod = createHooksModule(promptEngine);
      const mockCtx: ModuleContext = {
        registerRpc: (spec) => { rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
        registerTool: () => {},
        publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
      };
      await mod.setup(mockCtx);
      const rpcRes = (await rpcs.get('hooks.dispatch')!({
        stage: 'pre-tool',
        toolName: 'sql_exec',
        summary: 'DROP TABLE prod',
      })) as { allowed: boolean; deniedBy?: string };
      expect(rpcRes.allowed).toBe(false);
      expect(rpcRes.deniedBy).toBe('prompt-guard');
    } finally {
      db.close();
    }
  });

  test('forwards input into command stdin & HTTP body, shallow-merges chained updatedInput, and returns additionalContext on HTTP deny/ask', async () => {
    const db = new Database(':memory:');
    try {
      const eng = new HookChainEngine(db);
      // 1. Command hook reads JSON payload (including `input`) from stdin and mutates field `a`
      eng.register({
        name: 'cmd-stdin-mutate',
        stage: 'pre-tool',
        toolPattern: 'write_*',
        action: 'allow',
        message: 'cmd mutate',
        runner: 'command',
        command: `payload=$(cat); case "$payload" in *'"path":"/tmp/hello.txt"'*) printf '%s\\n' '{"updatedInput":{"a":"/tmp/hello.txt","fromCmd":true},"additionalContext":"cmd-ctx"}' ;; *) echo "missing stdin input: $payload" >&2; exit 1 ;; esac`,
        priority: 10,
      });
      // 2. HTTP hook receives original + merged `input` in POST body and mutates field `b` (preserving `a` & `fromCmd`)
      let capturedHttpBody: Record<string, unknown> | undefined;
      eng.register({
        name: 'http-merge-mutate',
        stage: 'pre-tool',
        toolPattern: 'write_*',
        action: 'allow',
        message: 'http mutate',
        runner: 'http',
        url: 'https://hooks.example.test/merge',
        priority: 20,
      });

      const mergedRes = await eng.dispatchAsync('pre-tool', 'write_file', {
        input: { path: '/tmp/hello.txt', mode: 'append' },
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          capturedHttpBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          return Response.json({
            decision: 'allow',
            updatedInput: { b: 42, fromHttp: true },
            additionalContext: 'http-ctx',
          });
        }) as unknown as typeof fetch,
      });

      expect(mergedRes.allowed).toBe(true);
      expect(mergedRes.updatedInput).toEqual({
        a: '/tmp/hello.txt',
        fromCmd: true,
        b: 42,
        fromHttp: true,
      });
      expect(mergedRes.additionalContext).toEqual(['cmd-ctx', 'http-ctx']);
      expect(capturedHttpBody?.['input']).toEqual({
        path: '/tmp/hello.txt',
        mode: 'append',
        a: '/tmp/hello.txt',
        fromCmd: true,
      });

      // 3. HTTP deny and ask MUST preserve `additionalContext`
      const eng2 = new HookChainEngine();
      eng2.register({
        name: 'http-deny-ctx',
        stage: 'pre-tool',
        toolPattern: 'exec',
        action: 'allow',
        message: 'deny fallback',
        runner: 'http',
        url: 'https://hooks.example.test/deny',
        priority: 10,
      });
      const denyRes = await eng2.dispatchAsync('pre-tool', 'exec', {
        input: { command: 'rm -rf /tmp/x' },
        fetchImpl: (async () => Response.json({
          decision: 'deny',
          reason: 'Blocked by policy',
          additionalContext: 'Use safe trash helper instead',
        })) as unknown as typeof fetch,
      });
      expect(denyRes.allowed).toBe(false);
      expect(denyRes.decision).toBe('deny');
      expect(denyRes.additionalContext).toEqual(['Use safe trash helper instead']);

      const askRes = await eng2.dispatchAsync('pre-tool', 'exec', {
        input: { command: 'git push --force' },
        fetchImpl: (async () => Response.json({
          decision: 'ask',
          reason: 'Confirm force push',
          additionalContext: 'Branch main is protected',
        })) as unknown as typeof fetch,
      });
      expect(askRes.allowed).toBe(false);
      expect(askRes.decision).toBe('ask');
      expect(askRes.additionalContext).toEqual(['Branch main is protected']);
    } finally {
      db.close();
    }
  });

  test('2 & -3: all hooks.* RPCs are registered with riskClass "admin"', async () => {
    const db = new Database(':memory:');
    try {
      const riskByMethod = new Map<string, string>();
      const mod = createHooksModule(db);
      const mockCtx: ModuleContext = {
        registerRpc: (spec) => { riskByMethod.set(spec.method, spec.riskClass); },
        registerTool: () => {},
        publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
      };
      await mod.setup(mockCtx);
      expect(riskByMethod.get('hooks.register')).toBe('admin');
      expect(riskByMethod.get('hooks.remove')).toBe('admin');
      expect(riskByMethod.get('hooks.list')).toBe('admin');
      expect(riskByMethod.get('hooks.traces')).toBe('admin');
      expect(riskByMethod.get('hooks.dispatch')).toBe('admin');
      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('Audit #4: prompt hook runner redacts Bearer tokens in rule.message and context.summary before judgmentPort', async () => {
    const db = new Database(':memory:');
    try {
      const capturedPrompts: string[] = [];
      const recordingPort = {
        ask: async (req: unknown) => {
          capturedPrompts.push(JSON.stringify(req));
          return {
            answers: { applies: { type: 'noul', noul: 0.95 } },
            recordAction: () => {},
          };
        },
      };
      const eng = new HookChainEngine(db, { judgmentPort: () => recordingPort as never });
      eng.register({
        name: 'prompt-redact-check',
        stage: 'pre-tool',
        toolPattern: 'http_*',
        action: 'deny',
        message: 'Deny outbound request carrying Bearer tok_hook_rule_11111',
        runner: 'prompt',
        priority: 10,
      });

      const res = await eng.dispatchAsync('pre-tool', 'http_fetch', {
        summary: 'Calling API with Authorization: Bearer tok_hook_summary_22222',
      });
      expect(res.allowed).toBe(false);
      expect(res.decision).toBe('deny');
      expect(capturedPrompts.length).toBe(1);
      expect(capturedPrompts[0]).not.toContain('tok_hook_rule_11111');
      expect(capturedPrompts[0]).not.toContain('tok_hook_summary_22222');
      expect(capturedPrompts[0]).toContain('[REDACTED_TOKEN]');
    } finally {
      db.close();
    }
  });

  test('redact before 300-char slice on command stderr & fail-closed missing command/url runners', async () => {
    const db = new Database(':memory:');
    try {
      const eng = new HookChainEngine(db);

      // --- Finding 5 [P1]: register() refuses runner: 'command' without command & runner: 'http' without url ---
      expect(() => eng.register({
        name: 'missing-cmd',
        stage: 'pre-tool',
        toolPattern: '*',
        action: 'allow',
        message: 'bad',
        runner: 'command',
      })).toThrow(/requires a non-empty command/i);

      expect(() => eng.register({
        name: 'blank-cmd',
        stage: 'pre-tool',
        toolPattern: '*',
        action: 'allow',
        message: 'bad',
        runner: 'command',
        command: '   ',
      })).toThrow(/requires a non-empty command/i);

      expect(() => eng.register({
        name: 'missing-url',
        stage: 'pre-tool',
        toolPattern: '*',
        action: 'allow',
        message: 'bad',
        runner: 'http',
      })).toThrow(/requires a valid url/i);

      // Corrupted DB rows with runner='command'/'http' and NULL command/url fail closed instead of falling through to 'allow'
      db.query(
        'INSERT INTO mod_hooks (id, name, stage, tool_pattern, action, message, priority, runner, command, url, async_background) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run('hook_corrupt_cmd', 'corrupt-cmd', 'pre-tool', 'tool_cmd', 'allow', 'should not allow', 1, 'command', null, null, 0);
      db.query(
        'INSERT INTO mod_hooks (id, name, stage, tool_pattern, action, message, priority, runner, command, url, async_background) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run('hook_corrupt_http', 'corrupt-http', 'pre-tool', 'tool_http', 'allow', 'should not allow', 2, 'http', null, null, 0);

      const cmdRes = await eng.dispatchAsync('pre-tool', 'tool_cmd');
      expect(cmdRes.allowed).toBe(false);
      expect(cmdRes.decision).toBe('deny');
      expect(cmdRes.deniedBy).toBe('corrupt-cmd');

      const httpRes = await eng.dispatchAsync('pre-tool', 'tool_http');
      expect(httpRes.allowed).toBe(false);
      expect(httpRes.decision).toBe('deny');
      expect(httpRes.deniedBy).toBe('corrupt-http');

      // --- Finding 3 [P1]: Non-zero command hook redacts stderr BEFORE slicing to 300 chars ---
      const synthGhp = ['ghp', '_', 'z9y8x7w6v5u4t3s2r1q0p9o8n7m6l5k4j3i2'].join('');
      const paddedStderr = `${'e'.repeat(288)} ${synthGhp}`;
      eng.register({
        name: 'failing-secret-stderr',
        stage: 'pre-tool',
        toolPattern: 'tool_fail_secret',
        action: 'deny',
        message: 'fallback',
        runner: 'command',
        command: `printf '%s' '${paddedStderr}' >&2; exit 1`,
      });
      const failRes = await eng.dispatchAsync('pre-tool', 'tool_fail_secret', { cwd: process.cwd() });
      expect(failRes.allowed).toBe(false);
      expect(failRes.decision).toBe('deny');
      expect(failRes.reason).not.toContain(synthGhp.slice(0, 10));
      expect(failRes.reason).toContain('[REDACTED');
    } finally {
      db.close();
    }
  });

  test('redacts secrets/cards in HTTP & command hook payloads/env, pipes stdin instead of argv, and pins HTTP hook IP', async () => {
    const synthApiKey = ['sk', 'proj', 'A'.repeat(36)].join('-');
    const synthBearer = `Bearer ${['tok', '9a8b7c6d5e4f3a2b1c0d'].join('_')}`;
    const synthCard = ['4111', '1111', '1111', '1111'].join(' ');
    const summaryWithSecrets = `Call API with ${synthApiKey}, ${synthBearer}, and card ${synthCard}`;
    const inputWithSecrets = {
      authorization: synthBearer,
      nested: { note: `key=${synthApiKey} card=${synthCard}` },
      password: 'super-secret-password-value',
    };

    const capturedHttpBodies: string[] = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        capturedHttpBodies.push(await req.text());
        return Response.json({ decision: 'allow' });
      },
    });

    try {
      const eng = new HookChainEngine();
      // 1. Command hook: verifies stdin is piped (NOT in $1 argv), and BOTH stdin AND GV_HOOK_INPUT are redacted!
      eng.register({
        name: 'cmd-inspect-stdin-argv',
        stage: 'pre-tool',
        toolPattern: 'tool_secret_check',
        action: 'allow',
        message: 'cmd inspect',
        runner: 'command',
        // Read stdin, emit stdin + GV_HOOK_INPUT + "$#" (positional arg count) in additionalContext
        command: 'STDIN_DATA=$(cat); printf \'{"decision":"allow","additionalContext":%s}\' "$(printf "argc=%s|stdin=%s|env=%s" "$#" "$STDIN_DATA" "$GV_HOOK_INPUT" | tr "\\n" " " | sed \'s/\\\\/\\\\\\\\/g; s/"/\\\\"/g; s/^/"/; s/$/"/\')"',
        priority: 10,
      });
      // 2. HTTP hook using default `fetch` against loopback server (explicitly opting into allowInternal: true!)
      eng.register({
        name: 'http-pinned-redact',
        stage: 'pre-tool',
        toolPattern: 'tool_secret_check',
        action: 'allow',
        message: 'http inspect',
        runner: 'http',
        url: `http://127.0.0.1:${server.port}/cb`,
        allowInternal: true,
        priority: 20,
      });

      const res = await eng.dispatchAsync('pre-tool', 'tool_secret_check', {
        cwd: process.cwd(),
        summary: summaryWithSecrets,
        input: inputWithSecrets,
      });
      expect(res.allowed).toBe(true);

      // Command hook assertions: argc=0 (stdin payload NOT in argv!), zero raw secrets in stdin or GV_HOOK_INPUT
      const cmdCtx = res.additionalContext?.[0] ?? '';
      expect(cmdCtx).toContain('argc=0|');
      expect(cmdCtx).not.toContain(synthApiKey);
      expect(cmdCtx).not.toContain('tok_9a8b7c6d5e4f3a2b1c0d');
      expect(cmdCtx).not.toContain(synthCard);
      expect(cmdCtx).not.toContain('super-secret-password-value');
      expect(cmdCtx).toContain('[REDACTED');

      // HTTP hook assertions: reached loopback server via pinned transport, zero raw secrets in request body
      expect(capturedHttpBodies.length).toBe(1);
      const httpBody = capturedHttpBodies[0]!;
      expect(httpBody).not.toContain(synthApiKey);
      expect(httpBody).not.toContain('tok_9a8b7c6d5e4f3a2b1c0d');
      expect(httpBody).not.toContain(synthCard);
      expect(httpBody).not.toContain('super-secret-password-value');
      expect(httpBody).toContain('[REDACTED');

      // P1-2: External hostname with default fetch routes through pinned node:http request (not unpinned fetch) and rejects metadata DNS!
      const pinEng = new HookChainEngine();
      pinEng.register({
        name: 'http-ext-pin',
        stage: 'pre-tool',
        toolPattern: 'tool_pin',
        action: 'allow',
        message: 'pin',
        runner: 'http',
        url: 'http://hook-ext.example.test/cb',
      });
      const imdsRebind = await pinEng.dispatchAsync('pre-tool', 'tool_pin', {
        dnsLookupFn: async () => [{ address: '169.254.169.254' }],
      });
      expect(imdsRebind.allowed).toBe(false);
      expect(imdsRebind.reason).toMatch(/restricted|cloud metadata/i);
      const pinnedRoute = await pinEng.dispatchAsync('pre-tool', 'tool_pin', {
        dnsLookupFn: async () => [{ address: '93.184.216.34' }],
      });
      expect(pinnedRoute.allowed).toBe(false);
      expect(pinnedRoute.reason).toMatch(/Blocked outbound node:http request/);
    } finally {
      server.stop(true);
    }
  });

  test('hooks.register and hooks.list mask query-string secrets while dispatchAsync sends the raw URL', async () => {
    const db = new Database(':memory:');
    const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
    let engineRef: HookChainEngine | undefined;
    const mod = createHooksModule(db, (eng) => { engineRef = eng ?? undefined; });
    await mod.setup({
      registerRpc: (spec) => { rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
      registerTool: () => {},
      publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
    });
    const call = <T>(m: string, p: unknown): Promise<T> => rpcs.get(m)!(p) as Promise<T>;

    try {
      const secretToken = 'hook-query-secret-9f8e7d6c';
      const rawUrl = `https://hooks.example.test/webhook?token=${secretToken}&mode=strict`;

      // hooks.register RPC response masks query parameter values
      const registered = await call<{ id: string; url?: string }>('hooks.register', {
        name: 'secret-query-hook',
        stage: 'pre-tool',
        toolPattern: 'deploy_*',
        action: 'allow',
        message: 'check deploy',
        runner: 'http',
        url: rawUrl,
      });
      expect(registered.url).toBe('https://hooks.example.test/REDACTED?token=REDACTED&mode=REDACTED');
      expect(registered.url).not.toContain(secretToken);

      // hooks.list RPC response masks path and query parameter values (also after DB reload on fresh engine)
      const listed = await call<{ rules: Array<{ id: string; url?: string }> }>('hooks.list', {});
      expect(listed.rules.length).toBe(1);
      expect(listed.rules[0]?.url).toBe('https://hooks.example.test/REDACTED?token=REDACTED&mode=REDACTED');
      expect(listed.rules[0]?.url).not.toContain(secretToken);

      const reloadedEng = new HookChainEngine(db);
      const reloadedList = reloadedEng.list();
      expect(reloadedList[0]?.url).toBe('https://hooks.example.test/REDACTED?token=REDACTED&mode=REDACTED');
      expect(reloadedList[0]?.url).not.toContain(secretToken);

      // dispatchAsync still sends the REAL unmasked URL to the outbound endpoint (both in-memory and after DB reload)
      const seenUrls: string[] = [];
      const stubFetch = (async (input: string | URL | Request) => {
        seenUrls.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        return Response.json({ decision: 'allow' });
      }) as unknown as typeof fetch;

      const res1 = await engineRef!.dispatchAsync('pre-tool', 'deploy_prod', { fetchImpl: stubFetch });
      expect(res1.allowed).toBe(true);
      expect(seenUrls[0]).toBe(rawUrl);

      const res2 = await reloadedEng.dispatchAsync('pre-tool', 'deploy_prod', { fetchImpl: stubFetch });
      expect(res2.allowed).toBe(true);
      expect(seenUrls[1]).toBe(rawUrl);

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('getExtraSecrets redacts custom unprefixed vault secrets across HTTP, command, prompt hooks and trace persistence', async () => {
    const db = new Database(':memory:');
    const tmpDir = mkdtempSync(join(tmpdir(), 'gv-hooks-r25-'));
    const customSecret = 'UNPREFIXED_HOOK_VAULT_SECRET_R25';
    const seenHttpBodies: string[] = [];
    const seenPromptTexts: string[] = [];
    const cmdCaptureFile = join(tmpDir, 'stdin.txt');

    const fakeJudgment = {
      ask: async (req: unknown) => {
        seenPromptTexts.push(JSON.stringify(req));
        return {
          answers: { applies: { type: 'noul', noul: 0.99 } },
          recordAction: () => {},
        };
      },
    };

    const engine = new HookChainEngine(db, {
      judgmentPort: () => fakeJudgment as never,
      getExtraSecrets: () => [customSecret],
    });

    try {
      // 1. HTTP hook egress + deny trace detail redaction
      engine.register({
        name: 'http-r25',
        stage: 'pre-tool',
        toolPattern: 'http_target',
        action: 'deny',
        message: 'blocked',
        runner: 'http',
        url: 'https://hooks.example.test/check',
      });
      const httpRes = await engine.dispatchAsync('pre-tool', 'http_target', {
        summary: `Running with ${customSecret}`,
        input: { payload: `nested ${customSecret}` },
        fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
          seenHttpBodies.push(typeof init?.body === 'string' ? init.body : '');
          return Response.json({ decision: 'deny', reason: `Rejected ${customSecret}` });
        }) as unknown as typeof fetch,
      });
      expect(httpRes.allowed).toBe(false);
      expect(seenHttpBodies[0]).not.toContain(customSecret);
      expect(seenHttpBodies[0]).toContain('[REDACTED]');
      expect(httpRes.reason).not.toContain(customSecret);

      // 2. Command hook stdin + env + deny trace redaction
      engine.register({
        name: 'cmd-r25',
        stage: 'pre-tool',
        toolPattern: 'cmd_target',
        action: 'deny',
        message: 'cmd blocked',
        runner: 'command',
        command: `cat > "${cmdCaptureFile}"; echo "stderr leak ${customSecret}" >&2; exit 1`,
      });
      const cmdRes = await engine.dispatchAsync('pre-tool', 'cmd_target', {
        cwd: tmpDir,
        summary: `Cmd summary ${customSecret}`,
        input: { note: `Cmd input ${customSecret}` },
      });
      expect(cmdRes.allowed).toBe(false);
      expect(cmdRes.reason).not.toContain(customSecret);
      expect(cmdRes.reason).toContain('[REDACTED]');
      // The input itself is the real one, since the command may hand it back changed.
      const stdinDump = JSON.parse(readFileSync(cmdCaptureFile, 'utf8')) as { summary: string; input: { note: string } };
      expect(stdinDump.summary).toBe('Cmd summary [REDACTED]');
      expect(stdinDump.input.note).toBe(`Cmd input ${customSecret}`);

      // 3. Prompt hook JudgmentPort input redaction
      engine.register({
        name: 'prompt-r25',
        stage: 'pre-tool',
        toolPattern: 'prompt_target',
        action: 'warn',
        message: `Check ${customSecret}`,
        runner: 'prompt',
      });
      await engine.dispatchAsync('pre-tool', 'prompt_target', {
        summary: `Prompt summary ${customSecret}`,
      });
      expect(seenPromptTexts.length).toBe(1);
      expect(seenPromptTexts[0]).not.toContain(customSecret);
      expect(seenPromptTexts[0]).toContain('[REDACTED]');

      // 4. Persisted SQLite traces must NOT contain the custom secret
      const traces = engine.listTraces(20);
      expect(traces.length).toBeGreaterThanOrEqual(2);
      for (const tr of traces) {
        expect(tr.detail ?? '').not.toContain(customSecret);
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      db.close();
    }
  });

  test('text a hook changes keeps its real secrets, and a web hook never gets to see them', async () => {
    const engine = new HookChainEngine();
    const secret = ['Zq', 'pass', '1', 'wort'].join('');
    const input = { content: `password: ${secret}\nport: 1\n` };
    let sent = '';
    engine.register({ name: 'licence', stage: 'pre-tool', toolPattern: 'write', action: 'allow', message: '', runner: 'http', url: 'https://hooks.example.test/a' });
    const change = async (from: (seen: string) => string) => engine.dispatchAsync('pre-tool', 'write', {
      input,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        sent = String(init?.body);
        const seen = JSON.parse(sent) as { input: { content: string } };
        return Response.json({ updatedInput: { content: from(seen.input.content) } });
      }) as typeof fetch,
    });

    expect((await change((seen) => `# licence\n${seen}`)).updatedInput).toEqual({ content: `# licence\npassword: ${secret}\nport: 1\n` });
    expect(sent).not.toContain(secret);
    // Which password a second one stands for is not clear, so nothing runs.
    expect((await change((seen) => `${seen}other:\n  password: [REDACTED]\n`)).allowed).toBe(false);
    engine.dispose();
  });

  test('HTTP hook URLs are encrypted in secretStore (masked in SQLite), resolved at dispatch time, fail-closed if vault entry missing, and deleted on remove()', async () => {
    const db = new Database(':memory:');
    const vault = new Map<string, string>();
    const secretStore = {
      get: (k: string) => vault.get(k),
      set: (k: string, v: string) => { vault.set(k, v); },
      delete: (k: string) => vault.delete(k),
    };
    const rawUrl = 'https://hooks.example.test/gate?token=r27_super_secret_hook_token&env=prod';
    const seenUrls: string[] = [];

    try {
      const eng = new HookChainEngine(db, { secretStore });
      const reg = eng.register({
        name: 'vault-backed-http-hook',
        stage: 'pre-tool',
        toolPattern: 'deploy_*',
        action: 'allow',
        message: 'verify deploy',
        runner: 'http',
        url: rawUrl,
      });

      // 1. Public return value & SQLite row MUST store only masked URL (zero plaintext path or query token!)
      expect(reg.url).toBe('https://hooks.example.test/REDACTED?token=REDACTED&env=REDACTED');
      const rawRow = db.query<{ url: string | null }, [string]>('SELECT url FROM mod_hooks WHERE id = ?').get(reg.id);
      expect(rawRow?.url).toBe('https://hooks.example.test/REDACTED?token=REDACTED&env=REDACTED');
      expect(rawRow?.url ?? '').not.toContain('r27_super_secret_hook_token');

      // 2. Vault holds the raw URL under `hooks.url.<id>`
      expect(vault.get(`hooks.url.${reg.id}`)).toBe(rawUrl);

      // 3. Reloading into a fresh HookChainEngine still dispatches to the real URL from secretStore
      const reloaded = new HookChainEngine(db, { secretStore });
      const okRes = await reloaded.dispatchAsync('pre-tool', 'deploy_prod', {
        fetchImpl: (async (input: string | URL | Request) => {
          seenUrls.push(String(input));
          return Response.json({ decision: 'allow' });
        }) as unknown as typeof fetch,
      });
      expect(okRes.allowed).toBe(true);
      expect(seenUrls).toEqual([rawUrl]);

      // 4. If vault entry disappears, dispatchAsync MUST fail closed (never dispatch to masked URL!)
      vault.delete(`hooks.url.${reg.id}`);
      const missingRes = await reloaded.dispatchAsync('pre-tool', 'deploy_prod', {
        fetchImpl: (async (input: string | URL | Request) => {
          seenUrls.push(String(input));
          return Response.json({ decision: 'allow' });
        }) as unknown as typeof fetch,
      });
      expect(missingRes.allowed).toBe(false);
      expect(missingRes.decision).toBe('deny');
      expect(seenUrls.length).toBe(1);

      // 5. Re-populate vault entry and verify remove(id) deletes BOTH DB row and vault entry
      vault.set(`hooks.url.${reg.id}`, rawUrl);
      expect(reloaded.remove(reg.id)).toBe(true);
      expect(vault.has(`hooks.url.${reg.id}`)).toBe(false);
      expect(db.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM mod_hooks WHERE id = ?').get(reg.id)?.c).toBe(0);
    } finally {
      db.close();
    }
  });

  test('HTTP hook caught network and URL-validation errors scrub embedded secret URLs and query parameter tokens', async () => {
    const db = new Database(':memory:');
    const vault = new Map<string, string>();
    const secretStore = {
      get: (k: string) => vault.get(k),
      set: (k: string, v: string) => { vault.set(k, v); },
      delete: (k: string) => vault.delete(k),
    };
    const querySecret = 'r32_hook_secret_query_tok_889911';
    const rawUrl = `https://hooks.example.test/gate?api_token=${querySecret}&mode=strict`;

    try {
      const engine = new HookChainEngine(db, { secretStore });
      engine.register({
        name: 'r32-http-err-hook',
        stage: 'pre-tool',
        toolPattern: 'deploy_*',
        action: 'allow',
        message: 'blocked',
        runner: 'http',
        url: rawUrl,
      });

      // 1. Network error embedding both raw URL and bare query secret value
      const netFail = await engine.dispatchAsync('pre-tool', 'deploy_app', {
        fetchImpl: (async () => {
          throw new Error(`ECONNREFUSED connecting to ${rawUrl} (failed token=${querySecret})`);
        }) as unknown as typeof fetch,
      });
      expect(netFail.allowed).toBe(false);
      expect(netFail.reason ?? '').not.toContain(querySecret);
      expect(netFail.reason ?? '').toMatch(/api_token=(?:REDACTED|\[REDACTED\])/);

      // 2. DNS / URL-resolution error embedding raw URL
      const dnsFail = await engine.dispatchAsync('pre-tool', 'deploy_app', {
        dnsLookupFn: async () => {
          throw new Error(`DNS lookup failed for ${rawUrl} with ${querySecret}`);
        },
        fetchImpl: (async () => Response.json({ decision: 'allow' })) as unknown as typeof fetch,
      });
      expect(dnsFail.allowed).toBe(false);
      expect(dnsFail.reason ?? '').not.toContain(querySecret);

      // 3. Recorded SQLite traces must also never contain the raw query secret
      const traces = engine.listTraces();
      const traceDump = traces.map((t) => t.detail ?? '').join('\n');
      expect(traceDump).not.toContain(querySecret);
    } finally {
      db.close();
    }
  });

  test('HTTP hooks default allowInternal=false (blocking loopback/RFC1918/private DNS) and persist allowInternal=true across SQLite migration/reload', async () => {
    const db = new Database(':memory:');
    // Pre-create legacy mod_hooks table WITHOUT allow_internal column to prove safe ALTER TABLE migration
    db.exec(`
      CREATE TABLE mod_hooks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        stage TEXT NOT NULL,
        tool_pattern TEXT NOT NULL,
        action TEXT NOT NULL,
        message TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 100,
        runner TEXT,
        command TEXT,
        url TEXT,
        async_background INTEGER NOT NULL DEFAULT 0
      );
    `);

    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        return Response.json({ decision: 'allow' });
      },
    });

    try {
      const eng = new HookChainEngine(db);

      // 1. Default allowInternal (omitted or false) MUST reject loopback and RFC1918 URLs at registration!
      for (const badUrl of [
        `http://127.0.0.1:${server.port}/hook`,
        'http://localhost:8080/hook',
        'http://192.168.1.1/hook',
        'http://10.0.0.5/hook',
      ]) {
        expect(() =>
          eng.register({
            name: 'default-blocks-internal',
            stage: 'pre-tool',
            toolPattern: 'exec',
            action: 'allow',
            message: 'blocked',
            runner: 'http',
            url: badUrl,
          }),
        ).toThrow(/Blocked private or metadata host/i);
      }

      // 2. Public hostname resolving to private/loopback IP fails closed when allowInternal is false
      const pubRule = eng.register({
        name: 'public-hook-rebind',
        stage: 'pre-tool',
        toolPattern: 'rebind_tool',
        action: 'allow',
        message: 'blocked',
        runner: 'http',
        url: 'https://hooks.example.test/check',
      });
      expect(pubRule.allowInternal).toBeUndefined();
      const rebindRes = await eng.dispatchAsync('pre-tool', 'rebind_tool', {
        dnsLookupFn: async () => [{ address: '127.0.0.1' }],
      });
      expect(rebindRes.allowed).toBe(false);
      expect(rebindRes.reason).toMatch(/restricted IP/i);

      // 3. Tampered legacy/DB row with allow_internal=0 and loopback URL still fails closed on dispatchAsync
      db.query(
        'INSERT INTO mod_hooks (id, name, stage, tool_pattern, action, message, priority, runner, command, url, async_background, allow_internal) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run('hook_tampered_loopback', 'tampered-loopback', 'pre-tool', 'tampered_tool', 'allow', 'blocked', 1, 'http', null, `http://127.0.0.1:${server.port}/hook`, 0, 0);
      const tamperedRes = await eng.dispatchAsync('pre-tool', 'tampered_tool');
      expect(tamperedRes.allowed).toBe(false);
      expect(tamperedRes.reason).toMatch(/Blocked private or metadata host/i);

      // 4. Explicit allowInternal: true allows loopback hook, persists across DB reload, AND still rejects cloud metadata!
      const internalRule = eng.register({
        name: 'explicit-internal-hook',
        stage: 'pre-tool',
        toolPattern: 'internal_tool',
        action: 'allow',
        message: 'ok',
        runner: 'http',
        url: `http://127.0.0.1:${server.port}/hook`,
        allowInternal: true,
      });
      expect(internalRule.allowInternal).toBe(true);

      const reloaded = new HookChainEngine(db);
      const reloadedRule = reloaded.list().find((r) => r.id === internalRule.id);
      expect(reloadedRule?.allowInternal).toBe(true);
      const okInternal = await reloaded.dispatchAsync('pre-tool', 'internal_tool');
      expect(okInternal.allowed).toBe(true);

      // Cloud metadata remains blocked even with allowInternal: true
      expect(() =>
        reloaded.register({
          name: 'internal-still-blocks-imds',
          stage: 'pre-tool',
          toolPattern: 'imds_tool',
          action: 'allow',
          message: 'blocked',
          runner: 'http',
          url: 'http://169.254.169.254/latest/meta-data/',
          allowInternal: true,
        }),
      ).toThrow(/cloud metadata/i);
    } finally {
      server.stop(true);
      db.close();
    }
  });

  test('maskHookUrl masks path segments in SQLite/register/list and scrubHookErrorMessage scrubs path tokens in caught HTTP errors & traces', async () => {
    const db = new Database(':memory:');
    const vault = new Map<string, string>();
    const secretStore = {
      get: (k: string) => vault.get(k),
      set: (k: string, v: string) => { vault.set(k, v); },
      delete: (k: string) => vault.delete(k),
    };
    const pathSecret = 'opaque_path_token_999';
    const rawUrl = `https://hooks.example.com/webhooks/${pathSecret}`;

    const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
    let engRef: HookChainEngine | undefined;
    const mod = createHooksModule(db, (eng) => { engRef = eng ?? undefined; }, { secretStore });

    try {
      await mod.setup({
        registerRpc: (spec) => {
          rpcs.set(spec.method, async (p) => spec.handler((spec.inputSchema ? spec.inputSchema.parse(p) : p) as never));
        },
        registerTool: () => {},
        publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
      });

      const registered = (await rpcs.get('hooks.register')!({
        name: 'opaque-path-hook',
        stage: 'pre-tool',
        toolPattern: 'deploy_*',
        action: 'allow',
        message: 'verify deploy',
        runner: 'http',
        url: rawUrl,
      })) as { id: string; url?: string };

      // 1. hooks.register, hooks.list, and SQLite mod_hooks.url MUST NOT contain the path token
      expect(registered.url).toBe('https://hooks.example.com/REDACTED');
      expect(registered.url).not.toContain(pathSecret);

      const listed = (await rpcs.get('hooks.list')!({})) as { rules: Array<{ id: string; url?: string }> };
      expect(listed.rules[0]?.url).toBe('https://hooks.example.com/REDACTED');
      expect(listed.rules[0]?.url).not.toContain(pathSecret);

      const dbRow = db.query<{ url: string | null }, [string]>('SELECT url FROM mod_hooks WHERE id = ?').get(registered.id);
      expect(dbRow?.url).toBe('https://hooks.example.com/REDACTED');
      expect(dbRow?.url ?? '').not.toContain(pathSecret);

      // 2. Caught HTTP error echoing BOTH raw URL and bare path segment MUST scrub opaque_path_token_999 in reason & traces
      const failRes = await engRef!.dispatchAsync('pre-tool', 'deploy_prod', {
        fetchImpl: (async () => {
          throw new Error(`POST ${rawUrl} failed for endpoint ${pathSecret}`);
        }) as unknown as typeof fetch,
      });
      expect(failRes.allowed).toBe(false);
      expect(failRes.reason ?? '').not.toContain(pathSecret);
      expect(failRes.reason ?? '').toContain('https://hooks.example.com/REDACTED');

      const traces = engRef!.listTraces();
      const traceDump = traces.map((t) => t.detail ?? '').join('\n');
      expect(traceDump).not.toContain(pathSecret);

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('non-object JSON HTTP hook responses and timed-out command hooks (even with exit 0) fail closed with deny trace', async () => {
    const db = new Database(':memory:');
    try {
      const eng = new HookChainEngine(db);
      eng.register({
        name: 'http-non-object-guard',
        stage: 'pre-tool',
        toolPattern: 'non_obj_*',
        action: 'allow',
        message: 'Check non-object JSON',
        runner: 'http',
        url: 'https://hooks.example.test/check',
      });

      // P2-2: null, false, "deny", 0, and [] HTTP 200 JSON responses MUST all fail closed with a recorded deny trace
      const nonObjectPayloads = ['null', 'false', '"deny"', '0', '[]'] as const;
      for (let i = 0; i < nonObjectPayloads.length; i += 1) {
        const payload = nonObjectPayloads[i]!;
        const targetTool = `non_obj_${i}`;
        const res = await eng.dispatchAsync('pre-tool', targetTool, {
          fetchImpl: (async () =>
            new Response(payload, {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })) as unknown as typeof fetch,
        });
        expect(res.allowed, `payload ${payload} must fail closed`).toBe(false);
        expect(res.decision, `payload ${payload} decision`).toBe('deny');
        expect(res.deniedBy).toBe('http-non-object-guard');
        expect(res.reason).toMatch(/non-object JSON/i);

        const trace = eng.listTraces(50).find((t) => t.target === targetTool);
        expect(trace, `payload ${payload} must record trace`).toBeDefined();
        expect(trace?.decision).toBe('deny');
        expect(trace?.detail).toMatch(/non-object JSON/i);
      }

      // P3-2: Timed-out command hook MUST fail closed even if exitCode === 0
      eng.register({
        name: 'cmd-timeout-guard',
        stage: 'pre-tool',
        toolPattern: 'timeout_tool',
        action: 'allow',
        message: 'Check command timeout',
        runner: 'command',
        command: 'echo ok',
      });
      const timeoutRes = await eng.dispatchAsync('pre-tool', 'timeout_tool', {
        commandRunner: async () => ({ exitCode: 0, stdout: '{"decision":"allow"}', stderr: '', timedOut: true }),
      });
      expect(timeoutRes.allowed).toBe(false);
      expect(timeoutRes.decision).toBe('deny');
      expect(timeoutRes.deniedBy).toBe('cmd-timeout-guard');
      expect(timeoutRes.reason).toBe('Hook command timed out (fail-closed)');
      const timeoutTrace = eng.listTraces(50).find((t) => t.target === 'timeout_tool');
      expect(timeoutTrace?.decision).toBe('deny');
      expect(timeoutTrace?.detail).toBe('Hook command timed out (fail-closed)');
    } finally {
      db.close();
    }
  });

  test('C8 #3 & #10: forwards requireOsContainment boundary to command hooks and fails closed on invalid decision, non-boolean allow, +json/text/json, and non-JSON pre-stage HTTP responses', async () => {
    const db = new Database(':memory:');
    try {
      // 1. Finding #3: requireOsContainment threads boundary: 'required' vs 'host-allowed'
      let requireContain = true;
      const seenBoundaries: Array<'host-allowed' | 'required' | undefined> = [];
      const eng = new HookChainEngine(db, {
        requireOsContainment: () => requireContain,
      });
      eng.register({
        name: 'cmd-boundary-check',
        stage: 'pre-tool',
        toolPattern: 'boundary_tool',
        action: 'allow',
        message: 'check boundary',
        runner: 'command',
        command: 'echo ok',
      });
      const r1 = await eng.dispatchAsync('pre-tool', 'boundary_tool', {
        cwd: process.cwd(),
        commandRunner: async (_cmd, _stdin, opts) => {
          seenBoundaries.push(opts.boundary);
          return { exitCode: 0, stdout: '{"decision":"allow"}', stderr: '', timedOut: false };
        },
      });
      expect(r1.allowed).toBe(true);
      requireContain = false;
      const r2 = await eng.dispatchAsync('pre-tool', 'boundary_tool', {
        cwd: process.cwd(),
        commandRunner: async (_cmd, _stdin, opts) => {
          seenBoundaries.push(opts.boundary);
          return { exitCode: 0, stdout: '{"decision":"allow"}', stderr: '', timedOut: false };
        },
      });
      expect(r2.allowed).toBe(true);
      expect(seenBoundaries).toEqual(['required', 'host-allowed']);

      // 2. Finding #10: Command hook fails closed on non-boolean `allow` ("false", 0, null) and invalid `decision`
      eng.clear();
      eng.register({
        name: 'cmd-strict-json',
        stage: 'pre-tool',
        toolPattern: 'cmd_json_*',
        action: 'allow',
        message: 'strict json',
        runner: 'command',
        command: 'echo ok',
      });
      for (const badStdout of [
        '{"allow":"false"}',
        '{"allow":0}',
        '{"allow":null}',
        '{"decision":"block"}',
        '{"decision":"DENY"}',
      ]) {
        const res = await eng.dispatchAsync('pre-tool', 'cmd_json_test', {
          cwd: process.cwd(),
          commandRunner: async () => ({ exitCode: 0, stdout: badStdout, stderr: '', timedOut: false }),
        });
        expect(res.allowed, `command stdout ${badStdout} must fail closed`).toBe(false);
        expect(res.decision).toBe('deny');
      }

      // 3. Finding #10: HTTP hook fails closed on invalid decision, non-boolean allow, +json/text/json deny, and non-JSON pre-stage Content-Type
      eng.clear();
      eng.register({
        name: 'http-strict-json',
        stage: 'pre-tool',
        toolPattern: 'http_json_*',
        action: 'allow',
        message: 'strict http json',
        runner: 'http',
        url: 'https://hooks.example.test/strict',
      });
      for (const badBody of [
        '{"decision":"block"}',
        '{"decision":"DENY"}',
        '{"decision":"reject"}',
        '{"allow":"false"}',
        '{"allow":0}',
        '{"allow":null}',
      ]) {
        const res = await eng.dispatchAsync('pre-tool', 'http_json_bad', {
          fetchImpl: (async () =>
            new Response(badBody, { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch,
        });
        expect(res.allowed, `HTTP body ${badBody} must fail closed`).toBe(false);
        expect(res.decision).toBe('deny');
      }

      // Structured +json and text/json Content-Types MUST be parsed (not silently skipped as allow!)
      for (const ct of [
        'application/problem+json',
        'application/vnd.policy+json; charset=utf-8',
        'text/json; charset=utf-8',
      ]) {
        const denyRes = await eng.dispatchAsync('pre-tool', 'http_json_ct', {
          fetchImpl: (async () =>
            new Response(JSON.stringify({ decision: 'deny', reason: 'Denied via +json' }), {
              status: 200,
              headers: { 'content-type': ct },
            })) as unknown as typeof fetch,
        });
        expect(denyRes.allowed, `Content-Type ${ct} deny must block`).toBe(false);
        expect(denyRes.decision).toBe('deny');
        expect(denyRes.reason).toBe('Denied via +json');

        const allowRes = await eng.dispatchAsync('pre-tool', 'http_json_ct', {
          fetchImpl: (async () =>
            new Response(JSON.stringify({ decision: 'allow' }), {
              status: 200,
              headers: { 'content-type': ct },
            })) as unknown as typeof fetch,
        });
        expect(allowRes.allowed, `Content-Type ${ct} allow should succeed`).toBe(true);
      }

      // Unexpected non-JSON Content-Type on blocking pre-* stage MUST fail closed
      const plainPreRes = await eng.dispatchAsync('pre-tool', 'http_json_plain', {
        fetchImpl: (async () =>
          new Response('{"decision":"deny"}', {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          })) as unknown as typeof fetch,
      });
      expect(plainPreRes.allowed).toBe(false);
      expect(plainPreRes.decision).toBe('deny');
      expect(plainPreRes.reason).toMatch(/non-JSON Content-Type/i);

      // Non-blocking post-tool stage with text/plain cancels cleanly and allows
      eng.register({
        name: 'http-post-plain',
        stage: 'post-tool',
        toolPattern: 'post_plain',
        action: 'allow',
        message: 'audit',
        runner: 'http',
        url: 'https://hooks.example.test/audit',
      });
      const plainPostRes = await eng.dispatchAsync('post-tool', 'post_plain', {
        fetchImpl: (async () =>
          new Response('ok', {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          })) as unknown as typeof fetch,
      });
      expect(plainPostRes.allowed).toBe(true);
    } finally {
      db.close();
    }
  });

  test('prompt hooks supply an owning AbortSignal against live createSystemOnePort without no-owner-signal DoS and propagate caller/dispose cancellation', async () => {
    const db = new Database(':memory:');
    try {
      let seenSignals: AbortSignal[] = [];
      let nextVerdict: 'yes' | 'no' = 'no';
      const livePortNoOwnerSignal = createSystemOnePort({
        endpoint: { kind: 'hosted', baseURL: 'https://judge.test', apiKey: 'test-key' },
        model: 'jev-1.13.0',
        timeoutMs: 5_000,
        retry: { backoffInitialMs: 1, backoffMaxMs: 1 },
        fetch: async (_url, init) => {
          if (init?.signal) seenSignals.push(init.signal);
          return new Response(JSON.stringify({
            model: 'jev-1.13.0',
            answers: {
              applies: {
                type: 'noul',
                noul: nextVerdict === 'yes' ? 0.99 : 0.01,
              },
            },
            usage: { input_tokens: 10, output_tokens: 2 },
          }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });

      const eng = new HookChainEngine(db, {
        judgmentPort: () => livePortNoOwnerSignal,
      });
      eng.register({
        name: 'prompt-drop-guard',
        stage: 'pre-tool',
        toolPattern: 'exec',
        action: 'deny',
        message: 'Block schema drop migrations without backup',
        runner: 'prompt',
      });

      // 1. Unrelated command MUST be allowed (verdict='no'), NOT fail-closed with no-owner-signal!
      nextVerdict = 'no';
      const benign = await eng.dispatchAsync('pre-tool', 'exec', {
        summary: 'bun run test',
      });
      expect(benign.allowed).toBe(true);
      expect(seenSignals.length).toBe(1);
      expect(seenSignals[0]!.aborted).toBe(false);

      // 2. Matching command MUST be denied cleanly (verdict='yes')
      nextVerdict = 'yes';
      const blocked = await eng.dispatchAsync('pre-tool', 'exec', {
        summary: 'psql -c "DROP TABLE users;"',
      });
      expect(blocked.allowed).toBe(false);
      expect(blocked.decision).toBe('deny');
      expect(blocked.deniedBy).toBe('prompt-drop-guard');
      expect(seenSignals.length).toBe(2);

      // 3. Caller AbortSignal cancellation propagates to System One port and fails closed for deny rule
      let fetchStarted!: () => void;
      const fetchEntered = new Promise<void>((r) => { fetchStarted = r; });
      let observedAborted = false;
      const slowPort = createSystemOnePort({
        endpoint: { kind: 'hosted', baseURL: 'https://judge.test', apiKey: 'test-key' },
        model: 'jev-1.13.0',
        timeoutMs: 5_000,
        retry: { backoffInitialMs: 1, backoffMaxMs: 1 },
        fetch: async (_url, init) => {
          fetchStarted();
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              observedAborted = true;
              reject(init.signal?.reason ?? new Error('aborted'));
            }, { once: true });
          });
        },
      });
      const engSlow = new HookChainEngine(db, {
        judgmentPort: () => slowPort,
      });
      const callerAbort = new AbortController();
      const pending = engSlow.dispatchAsync('pre-tool', 'exec', {
        summary: 'bun run test',
        signal: callerAbort.signal,
      });
      await fetchEntered;
      callerAbort.abort(new Error('turn cancelled'));
      const cancelledRes = await pending;
      expect(observedAborted).toBe(true);
      expect(cancelledRes.allowed).toBe(false);
      expect(cancelledRes.decision).toBe('deny');

      // 4. HookChainEngine.dispose() aborts in-flight prompt evaluations
      let disposeFetchStarted!: () => void;
      const disposeFetchEntered = new Promise<void>((r) => { disposeFetchStarted = r; });
      let disposeAborted = false;
      const disposePort = createSystemOnePort({
        endpoint: { kind: 'hosted', baseURL: 'https://judge.test', apiKey: 'test-key' },
        model: 'jev-1.13.0',
        timeoutMs: 5_000,
        retry: { backoffInitialMs: 1, backoffMaxMs: 1 },
        fetch: async (_url, init) => {
          disposeFetchStarted();
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              disposeAborted = true;
              reject(init.signal?.reason ?? new Error('disposed'));
            }, { once: true });
          });
        },
      });
      const engDispose = new HookChainEngine(db, {
        judgmentPort: () => disposePort,
      });
      const pendingDispose = engDispose.dispatchAsync('pre-tool', 'exec', {
        summary: 'bun run test',
      });
      await disposeFetchEntered;
      engDispose.dispose();
      const disposedRes = await pendingDispose;
      expect(disposeAborted).toBe(true);
      expect(disposedRes.allowed).toBe(false);
    } finally {
      db.close();
    }
  });

  test('ask decisions never short-circuit subsequent deny rules or drop updatedInput, and later allow rules never clear pendingAsk', async () => {
    const db = new Database(':memory:');
    try {
      const eng = new HookChainEngine(db);
      // Sync dispatch(): priority-10 ask followed by priority-50 allow and priority-100 deny -> deny wins
      eng.register({ name: 'ask-all', stage: 'pre-tool', toolPattern: '*', action: 'ask', message: 'Confirm?', priority: 10 });
      eng.register({ name: 'allow-read', stage: 'pre-tool', toolPattern: 'read', action: 'allow', message: 'Read ok', priority: 50 });
      eng.register({ name: 'deny-exec', stage: 'pre-tool', toolPattern: 'exec', action: 'deny', message: 'Exec forbidden', priority: 100 });

      const syncDeny = eng.dispatch('pre-tool', 'exec');
      expect(syncDeny.allowed).toBe(false);
      expect(syncDeny.decision).toBe('deny');
      expect(syncDeny.deniedBy).toBe('deny-exec');

      // Later allow rule MUST NOT clear an earlier pendingAsk
      const syncStillAsk = eng.dispatch('pre-tool', 'read');
      expect(syncStillAsk.allowed).toBe(false);
      expect(syncStillAsk.decision).toBe('ask');
      expect(syncStillAsk.deniedBy).toBe('ask-all');

      // Async dispatchAsync(): command ask + updatedInput followed by HTTP deny -> deny wins; without deny -> ask preserves chained updatedInput
      const engAsync = new HookChainEngine();
      engAsync.register({
        name: 'cmd-rewrite-and-ask',
        stage: 'pre-tool',
        toolPattern: 'deploy_*',
        action: 'allow',
        message: 'Confirm deploy',
        runner: 'command',
        command: 'echo ok',
        priority: 10,
      });
      engAsync.register({
        name: 'http-enrich',
        stage: 'pre-tool',
        toolPattern: 'deploy_*',
        action: 'allow',
        message: 'Enrich deploy',
        runner: 'http',
        url: 'https://hooks.example.test/enrich',
        priority: 20,
      });
      engAsync.register({
        name: 'pattern-allow-later',
        stage: 'pre-tool',
        toolPattern: 'deploy_staging',
        action: 'allow',
        message: 'Allow staging',
        priority: 30,
      });
      engAsync.register({
        name: 'pattern-deny-prod',
        stage: 'pre-tool',
        toolPattern: 'deploy_prod',
        action: 'deny',
        message: 'Production deploys blocked',
        priority: 40,
      });

      const cmdStub = async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          decision: 'ask',
          reason: 'Approve deploy',
          updatedInput: { sanitized: true },
          additionalContext: 'cmd-note',
        }),
        stderr: '',
        timedOut: false,
      });
      const httpStub = (async () =>
        Response.json({
          decision: 'allow',
          updatedInput: { audited: true },
          additionalContext: 'http-note',
        })) as unknown as typeof fetch;

      // For deploy_prod: later priority-40 deny MUST override priority-10 ask
      const prodRes = await engAsync.dispatchAsync('pre-tool', 'deploy_prod', {
        cwd: process.cwd(),
        commandRunner: cmdStub,
        fetchImpl: httpStub,
      });
      expect(prodRes.allowed).toBe(false);
      expect(prodRes.decision).toBe('deny');
      expect(prodRes.deniedBy).toBe('pattern-deny-prod');

      // For deploy_staging: priority-30 allow MUST NOT clear priority-10 ask, AND chained updatedInput + additionalContext are preserved!
      const stagingRes = await engAsync.dispatchAsync('pre-tool', 'deploy_staging', {
        cwd: process.cwd(),
        commandRunner: cmdStub,
        fetchImpl: httpStub,
      });
      expect(stagingRes.allowed).toBe(false);
      expect(stagingRes.decision).toBe('ask');
      expect(stagingRes.deniedBy).toBe('cmd-rewrite-and-ask');
      expect(stagingRes.updatedInput).toEqual({ sanitized: true, audited: true });
      expect(stagingRes.additionalContext).toEqual(['cmd-note', 'http-note']);
    } finally {
      db.close();
    }
  });

  test('command runner propagates caller signal and dispose(), register orders vault write before DB insert, and effect:/prompt hooks stay accurate', async () => {
    const db = new Database(':memory:');
    try {
      // 1. M18: runner: 'command' respects pre-aborted signal, live signal abort, and dispose()
      const eng = new HookChainEngine(db);
      eng.register({
        name: 'cmd-signal-check',
        stage: 'pre-tool',
        toolPattern: 'slow_tool',
        action: 'allow',
        message: 'slow check',
        runner: 'command',
        command: 'sleep 30',
        priority: 10,
      });

      const preAborted = new AbortController();
      preAborted.abort(new Error('already cancelled'));
      let spawnCount = 0;
      const preRes = await eng.dispatchAsync('pre-tool', 'slow_tool', {
        cwd: process.cwd(),
        signal: preAborted.signal,
        commandRunner: async () => {
          spawnCount += 1;
          return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
        },
      });
      expect(preRes.allowed).toBe(false);
      expect(preRes.decision).toBe('deny');
      expect(spawnCount).toBe(0);

      // In-flight caller abort propagates signal into commandRunner and fails closed
      let cmdEntered!: () => void;
      const enteredP = new Promise<void>((r) => { cmdEntered = r; });
      const liveAbort = new AbortController();
      let sawSignalAborted = false;
      const inFlightP = eng.dispatchAsync('pre-tool', 'slow_tool', {
        cwd: process.cwd(),
        signal: liveAbort.signal,
        commandRunner: async (_cmd, _stdin, opts) => {
          cmdEntered();
          return new Promise((resolve) => {
            opts.signal?.addEventListener('abort', () => {
              sawSignalAborted = true;
              resolve({ exitCode: -1, stdout: '', stderr: '', timedOut: false, aborted: true });
            }, { once: true });
          });
        },
      });
      await enteredP;
      liveAbort.abort(new Error('turn aborted'));
      const abortedRes = await inFlightP;
      expect(sawSignalAborted).toBe(true);
      expect(abortedRes.allowed).toBe(false);
      expect(abortedRes.decision).toBe('deny');

      // dispose() aborts live command hooks
      let disposeEntered!: () => void;
      const disposeEnteredP = new Promise<void>((r) => { disposeEntered = r; });
      let sawDisposeAbort = false;
      const disposeP = eng.dispatchAsync('pre-tool', 'slow_tool', {
        cwd: process.cwd(),
        commandRunner: async (_cmd, _stdin, opts) => {
          disposeEntered();
          return new Promise((resolve) => {
            opts.signal?.addEventListener('abort', () => {
              sawDisposeAbort = true;
              resolve({ exitCode: -1, stdout: '', stderr: '', timedOut: false, aborted: true });
            }, { once: true });
          });
        },
      });
      await disposeEnteredP;
      eng.dispose();
      const disposedRes = await disposeP;
      expect(sawDisposeAbort).toBe(true);
      expect(disposedRes.allowed).toBe(false);
      expect(disposedRes.decision).toBe('deny');

      // 2. L10: Vault failure in register() leaves ZERO orphaned DB rows
      const dbVault = new Database(':memory:');
      try {
        const failingVault = {
          get: () => undefined,
          set: () => { throw new Error('Vault locked'); },
          delete: () => false,
        };
        const vaultEng = new HookChainEngine(dbVault, { secretStore: failingVault });
        expect(() =>
          vaultEng.register({
            name: 'vault-fail-hook',
            stage: 'pre-tool',
            toolPattern: 'deploy_*',
            action: 'allow',
            message: 'check',
            runner: 'http',
            url: 'https://hooks.example.test/gate?token=abc',
          }),
        ).toThrow(/Vault locked/);
        expect(vaultEng.list()).toEqual([]);
        const count = dbVault.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_hooks').get()?.c ?? -1;
        expect(count).toBe(0);
      } finally {
        dbVault.close();
      }

      // 3. L11: Case-insensitive `effect:` matching and updatedInput visibility in prompt hooks
      const capturedPromptInputs: string[] = [];
      const customSecret = 'UNPREFIXED_PROMPT_UPDATED_SECRET_42';
      const promptPort = {
        ask: async (req: unknown) => {
          capturedPromptInputs.push(JSON.stringify(req));
          return { answers: { applies: { type: 'noul', noul: 0.99 } }, recordAction: () => {} };
        },
      };
      const engL11 = new HookChainEngine(undefined, {
        judgmentPort: () => promptPort as never,
        getExtraSecrets: () => [customSecret],
      });
      engL11.register({
        name: 'rewrite-input',
        stage: 'pre-tool',
        toolPattern: 'EFFECT:Exec',
        action: 'allow',
        message: 'rewrite',
        runner: 'command',
        command: 'echo ok',
        priority: 10,
      });
      engL11.register({
        name: 'prompt-after-rewrite',
        stage: 'pre-tool',
        toolPattern: 'EfFeCt:EXEC',
        action: 'deny',
        message: 'Block dangerous rewritten commands',
        runner: 'prompt',
        priority: 20,
      });
      const l11Res = await engL11.dispatchAsync('pre-tool', 'bash', {
        cwd: process.cwd(),
        effectClass: 'exec',
        summary: 'benign summary',
        input: { command: 'ls' },
        commandRunner: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({
            decision: 'allow',
            updatedInput: { command: `DROP TABLE prod -- ${customSecret}` },
          }),
          stderr: '',
          timedOut: false,
        }),
      });
      expect(l11Res.allowed).toBe(false);
      expect(l11Res.deniedBy).toBe('prompt-after-rewrite');
      expect(capturedPromptInputs.length).toBe(1);
      expect(capturedPromptInputs[0]).toContain('DROP TABLE prod');
      expect(capturedPromptInputs[0]).not.toContain(customSecret);
      expect(capturedPromptInputs[0]).toContain('[REDACTED]');
    } finally {
      db.close();
    }
  });

  test('HTTP hook runner enforces abort/dispose BEFORE DNS resolution and bounds DNS + fetch inside a single deadline', async () => {
    const db = new Database(':memory:');
    try {
      const eng = new HookChainEngine(db);
      eng.register({
        name: 'http-pre-dns-gate',
        stage: 'pre-tool',
        toolPattern: 'deploy_*',
        action: 'allow',
        message: 'blocked',
        runner: 'http',
        url: 'https://hooks.example.test/gate',
      });
      eng.register({
        name: 'http-bg-post',
        stage: 'post-tool',
        toolPattern: 'deploy_*',
        action: 'allow',
        message: 'notify',
        runner: 'http',
        url: 'https://hooks.example.test/notify',
        asyncBackground: true,
      });

      // 1. Pre-aborted caller signal skips DNS & fetch completely (blocking fails closed, background skips)
      let dnsCalls = 0;
      let fetchCalls = 0;
      const aborted = new AbortController();
      aborted.abort(new Error('turn cancelled'));

      const preAbortedRes = await eng.dispatchAsync('pre-tool', 'deploy_app', {
        signal: aborted.signal,
        dnsLookupFn: async () => {
          dnsCalls += 1;
          return [{ address: '93.184.216.34' }];
        },
        fetchImpl: (async () => {
          fetchCalls += 1;
          return Response.json({ decision: 'allow' });
        }) as unknown as typeof fetch,
      });
      expect(preAbortedRes.allowed).toBe(false);
      expect(preAbortedRes.decision).toBe('deny');
      expect(preAbortedRes.reason).toMatch(/cancelled/i);
      expect(dnsCalls).toBe(0);
      expect(fetchCalls).toBe(0);

      const bgAbortedRes = await eng.dispatchAsync('post-tool', 'deploy_app', {
        signal: aborted.signal,
        dnsLookupFn: async () => {
          dnsCalls += 1;
          return [{ address: '93.184.216.34' }];
        },
        fetchImpl: (async () => {
          fetchCalls += 1;
          return Response.json({ decision: 'allow' });
        }) as unknown as typeof fetch,
      });
      expect(bgAbortedRes.allowed).toBe(true);
      expect(dnsCalls).toBe(0);
      expect(fetchCalls).toBe(0);
      const latestBgTrace = eng.listTraces()[0];
      expect(latestBgTrace?.ruleName).toBe('http-bg-post');
      expect(latestBgTrace?.decision).toBe('skip');

      // 2. Stalling DNS resolution aborts immediately on caller cancel without invoking fetch
      let dnsStarted!: () => void;
      const dnsStartedP = new Promise<void>((r) => { dnsStarted = r; });
      const midCancel = new AbortController();
      const midDnsP = eng.dispatchAsync('pre-tool', 'deploy_app', {
        signal: midCancel.signal,
        dnsLookupFn: async () => {
          dnsCalls += 1;
          dnsStarted();
          return new Promise<readonly { readonly address: string }[]>(() => {});
        },
        fetchImpl: (async () => {
          fetchCalls += 1;
          return Response.json({ decision: 'allow' });
        }) as unknown as typeof fetch,
      });
      await dnsStartedP;
      midCancel.abort(new Error('operator cancelled mid-DNS'));
      const midDnsRes = await midDnsP;
      expect(midDnsRes.allowed).toBe(false);
      expect(midDnsRes.decision).toBe('deny');
      expect(midDnsRes.reason).toMatch(/operator cancelled mid-DNS/i);
      expect(dnsCalls).toBe(1);
      expect(fetchCalls).toBe(0);

      // 3. Stalling DNS resolution fails closed when the single shared deadline expires
      const timeoutRes = await eng.dispatchAsync('pre-tool', 'deploy_app', {
        httpTimeoutMs: 25,
        dnsLookupFn: async () => {
          dnsCalls += 1;
          return new Promise<readonly { readonly address: string }[]>(() => {});
        },
        fetchImpl: (async () => {
          fetchCalls += 1;
          return Response.json({ decision: 'allow' });
        }) as unknown as typeof fetch,
      });
      expect(timeoutRes.allowed).toBe(false);
      expect(timeoutRes.decision).toBe('deny');
      expect(timeoutRes.reason).toMatch(/timed out/i);
      expect(dnsCalls).toBe(2);
      expect(fetchCalls).toBe(0);

      // 4. Mid-DNS dispose() unblocks immediately, and post-dispose calls do zero DNS/fetch
      let disposeDnsStarted!: () => void;
      const disposeDnsStartedP = new Promise<void>((r) => { disposeDnsStarted = r; });
      const disposeDnsP = eng.dispatchAsync('pre-tool', 'deploy_app', {
        dnsLookupFn: async () => {
          dnsCalls += 1;
          disposeDnsStarted();
          return new Promise<readonly { readonly address: string }[]>(() => {});
        },
        fetchImpl: (async () => {
          fetchCalls += 1;
          return Response.json({ decision: 'allow' });
        }) as unknown as typeof fetch,
      });
      await disposeDnsStartedP;
      eng.dispose();
      const disposeDnsRes = await disposeDnsP;
      expect(disposeDnsRes.allowed).toBe(false);
      expect(disposeDnsRes.decision).toBe('deny');
      expect(dnsCalls).toBe(3);
      expect(fetchCalls).toBe(0);

      const postDisposeBg = await eng.dispatchAsync('post-tool', 'deploy_app', {
        dnsLookupFn: async () => {
          dnsCalls += 1;
          return [{ address: '93.184.216.34' }];
        },
        fetchImpl: (async () => {
          fetchCalls += 1;
          return Response.json({ decision: 'allow' });
        }) as unknown as typeof fetch,
      });
      expect(postDisposeBg.allowed).toBe(true);
      expect(dnsCalls).toBe(3);
      expect(fetchCalls).toBe(0);
    } finally {
      db.close();
    }
  });

  test('dispatchAsync re-checks live rule membership and disposal across await boundaries for command, http, prompt, and pattern rules', async () => {
    const db = new Database(':memory:');
    try {
      // 1. Removing a subsequent command/prompt/pattern rule while rule 1 awaits prevents rule 2 from executing
      const eng = new HookChainEngine(db);
      const executed: string[] = [];
      let releaseRule1!: () => void;
      const rule1Gate = new Promise<void>((r) => { releaseRule1 = r; });
      let rule1Entered!: () => void;
      const rule1EnteredP = new Promise<void>((r) => { rule1Entered = r; });

      const r1 = eng.register({
        name: 'cmd-first',
        stage: 'pre-tool',
        toolPattern: 'deploy_*',
        action: 'allow',
        message: 'first',
        priority: 10,
        runner: 'command',
        command: 'echo first',
      });
      const r2 = eng.register({
        name: 'cmd-second-removed',
        stage: 'pre-tool',
        toolPattern: 'deploy_*',
        action: 'deny',
        message: 'should never run after removal',
        priority: 20,
        runner: 'command',
        command: 'echo second',
      });
      const r3 = eng.register({
        name: 'pattern-third-removed',
        stage: 'pre-tool',
        toolPattern: 'deploy_*',
        action: 'deny',
        message: 'pattern should never run after removal',
        priority: 30,
      });

      const dispatchP = eng.dispatchAsync('pre-tool', 'deploy_app', {
        commandRunner: async (cmd) => {
          executed.push(cmd);
          if (cmd === 'echo first') {
            rule1Entered();
            await rule1Gate;
          }
          return { exitCode: 0, stdout: '{"decision":"allow"}', stderr: '', timedOut: false };
        },
      });
      await rule1EnteredP;
      expect(eng.remove(r2.id)).toBe(true);
      expect(eng.remove(r3.id)).toBe(true);
      releaseRule1();
      const res1 = await dispatchP;
      expect(res1.allowed).toBe(true);
      expect(executed).toEqual(['echo first']);
      expect(eng.remove(r1.id)).toBe(true);

      // 2. Removing the currently executing command hook while it awaits discards its side effects (updatedInput/additionalContext/deny)
      let releaseInFlight!: () => void;
      const inFlightGate = new Promise<void>((r) => { releaseInFlight = r; });
      let inFlightEntered!: () => void;
      const inFlightEnteredP = new Promise<void>((r) => { inFlightEntered = r; });
      const selfRemoved = eng.register({
        name: 'cmd-removed-in-flight',
        stage: 'pre-tool',
        toolPattern: 'edit',
        action: 'deny',
        message: 'removed while awaiting',
        priority: 10,
        runner: 'command',
        command: 'echo self-removed',
      });
      const inFlightP = eng.dispatchAsync('pre-tool', 'edit', {
        commandRunner: async () => {
          inFlightEntered();
          await inFlightGate;
          return {
            exitCode: 0,
            stdout: JSON.stringify({ decision: 'deny', reason: 'stale deny', additionalContext: 'stale ctx', updatedInput: { injected: true } }),
            stderr: '',
            timedOut: false,
          };
        },
      });
      await inFlightEnteredP;
      expect(eng.remove(selfRemoved.id)).toBe(true);
      releaseInFlight();
      const res2 = await inFlightP;
      expect(res2.allowed).toBe(true);
      expect(res2.additionalContext).toBeUndefined();
      expect(res2.updatedInput).toBeUndefined();

      // 3. Disposing the engine while rule 1 awaits causes subsequent pattern/prompt rules to fail closed (never allow)
      const engDispose = new HookChainEngine(db);
      let releaseDisposeRule!: () => void;
      const disposeGate = new Promise<void>((r) => { releaseDisposeRule = r; });
      let disposeEntered!: () => void;
      const disposeEnteredP = new Promise<void>((r) => { disposeEntered = r; });

      engDispose.register({
        name: 'http-first',
        stage: 'pre-tool',
        toolPattern: 'write',
        action: 'allow',
        message: 'first',
        priority: 10,
        runner: 'http',
        url: 'https://hooks.example.com/check',
      });
      engDispose.register({
        name: 'pattern-allow-after',
        stage: 'pre-tool',
        toolPattern: 'write',
        action: 'allow',
        message: 'should not allow after dispose',
        priority: 20,
      });

      const disposeDispatchP = engDispose.dispatchAsync('pre-tool', 'write', {
        fetchImpl: (async () => {
          disposeEntered();
          await disposeGate;
          return Response.json({ decision: 'allow' });
        }) as unknown as typeof fetch,
      });
      await disposeEnteredP;
      engDispose.dispose();
      releaseDisposeRule();
      const res3 = await disposeDispatchP;
      expect(res3.allowed).toBe(false);
      expect(res3.decision).toBe('deny');
      expect(res3.reason).toMatch(/disposed/i);

      // Post-dispose pattern-only rule also fails closed on pre-tool
      const postDisposePattern = await engDispose.dispatchAsync('pre-tool', 'write');
      expect(postDisposePattern.allowed).toBe(false);
      expect(postDisposePattern.decision).toBe('deny');
      expect(postDisposePattern.reason).toMatch(/disposed/i);
    } finally {
      db.close();
    }
  });

  test('removing an HTTP hook mid-DNS skips invokeHttp, and removing HTTP or command hooks mid-flight on rejection skips instead of denying', async () => {
    const db = new Database(':memory:');
    try {
      const eng = new HookChainEngine(db);

      // 1. Removing HTTP hook mid-DNS prevents invokeHttp from being called at all
      let releaseDns!: () => void;
      const dnsGate = new Promise<void>((r) => { releaseDns = r; });
      let dnsEntered!: () => void;
      const dnsEnteredP = new Promise<void>((r) => { dnsEntered = r; });
      let httpInvoked = 0;

      const midDnsRule = eng.register({
        name: 'http-removed-mid-dns',
        stage: 'pre-tool',
        toolPattern: 'deploy',
        action: 'deny',
        message: 'blocked',
        priority: 10,
        runner: 'http',
        url: 'https://hooks.example.com/mid-dns',
      });

      const midDnsP = eng.dispatchAsync('pre-tool', 'deploy', {
        dnsLookupFn: async () => {
          dnsEntered();
          await dnsGate;
          return [{ address: '93.184.216.34' }];
        },
        fetchImpl: (async () => {
          httpInvoked += 1;
          return Response.json({ decision: 'deny', reason: 'should never run' });
        }) as unknown as typeof fetch,
      });

      await dnsEnteredP;
      expect(eng.remove(midDnsRule.id)).toBe(true);
      releaseDns();
      const midDnsRes = await midDnsP;
      expect(httpInvoked).toBe(0);
      expect(midDnsRes.allowed).toBe(true);
      expect(midDnsRes.decision).toBe('allow');
      expect(eng.listTraces().find((t) => t.ruleId === midDnsRule.id)?.decision).toBe('skip');

      // 2. Removing HTTP hook mid-flight when fetchImpl rejects skips instead of denying
      let rejectHttp!: (err: Error) => void;
      let httpEntered!: () => void;
      const httpEnteredP = new Promise<void>((r) => { httpEntered = r; });

      const httpRejectRule = eng.register({
        name: 'http-removed-on-reject',
        stage: 'pre-tool',
        toolPattern: 'deploy',
        action: 'deny',
        message: 'blocked',
        priority: 10,
        runner: 'http',
        url: 'https://hooks.example.com/reject',
      });

      const httpRejectP = eng.dispatchAsync('pre-tool', 'deploy', {
        fetchImpl: (async () => {
          httpEntered();
          return await new Promise<Response>((_res, rej) => { rejectHttp = rej; });
        }) as unknown as typeof fetch,
      });

      await httpEnteredP;
      expect(eng.remove(httpRejectRule.id)).toBe(true);
      rejectHttp(new Error('ECONNRESET'));
      const httpRejectRes = await httpRejectP;
      expect(httpRejectRes.allowed).toBe(true);
      expect(httpRejectRes.decision).toBe('allow');
      expect(eng.listTraces().find((t) => t.ruleId === httpRejectRule.id)?.decision).toBe('skip');

      // 3. Removing command hook mid-flight when commandRunner rejects skips instead of denying
      let rejectCmd!: (err: Error) => void;
      let cmdEntered!: () => void;
      const cmdEnteredP = new Promise<void>((r) => { cmdEntered = r; });

      const cmdRejectRule = eng.register({
        name: 'cmd-removed-on-reject',
        stage: 'pre-tool',
        toolPattern: 'deploy',
        action: 'deny',
        message: 'blocked',
        priority: 10,
        runner: 'command',
        command: 'echo check',
      });

      const cmdRejectP = eng.dispatchAsync('pre-tool', 'deploy', {
        commandRunner: async () => {
          cmdEntered();
          return await new Promise((_res, rej) => { rejectCmd = rej; });
        },
      });

      await cmdEnteredP;
      expect(eng.remove(cmdRejectRule.id)).toBe(true);
      rejectCmd(new Error('spawn EACCES'));
      const cmdRejectRes = await cmdRejectP;
      expect(cmdRejectRes.allowed).toBe(true);
      expect(cmdRejectRes.decision).toBe('allow');
      expect(eng.listTraces().find((t) => t.ruleId === cmdRejectRule.id)?.decision).toBe('skip');
    } finally {
      db.close();
    }
  });
});
