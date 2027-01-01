import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import type { JudgmentPort, JudgmentResult, Questions, ResultFor } from '@goodvibes/judgment';
import {
  buildMcpOAuthPkceAuthorization,
  buildUstarTar,
  CodeIndexReindexScheduler,
  CodeIndexStore,
  computeSingleEdit,
  createMcpAutonomousElicitationHandler,
  parseElicitationParams,
  parseWwwAuthenticateBearer,
  unpackBundleArchive,
  validateElicitationContent,
  type AuthorizationServerMetadata,
} from './index.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((acc, p) => acc + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function makeStubJudgment(answer: string): JudgmentPort {
  return {
    model: 'stub-s1',
    ask: async <const Q extends Questions>(request: { readonly questions: Q }): Promise<JudgmentResult<Q>> => {
      const answers = {} as Record<string, unknown>;
      for (const [k, q] of Object.entries(request.questions)) {
        if (q.type === 'noul') {
          answers[k] = { type: 'noul', noul: answer === 'yes' ? 0.99 : 0.01 };
        } else if (q.type === 'choice') {
          const probs: Record<string, number> = {};
          for (const label of Object.keys(q.criteria)) {
            probs[label] = label === answer ? 0.99 : 0.01;
          }
          answers[k] = { type: 'choice', choice: answer, confidence: 0.99, probabilities: probs };
        } else {
          answers[k] = { type: 'score', score: Number(answer) || 0, confidence: 0.99, legend: {}, probabilities: {} };
        }
      }
      return {
        answers: answers as { readonly [K in keyof Q]: ResultFor<Q[K]> },
        requestedModel: 'stub-s1',
        model: 'stub-s1',
        usage: { inputTokens: 1, outputTokens: 1 },
        latencyMs: 1,
        requestId: 'req-stub-r7',
      };
    },
  };
}

const VALID_BUNDLE_MANIFEST = JSON.stringify({
  schemaVersion: 1,
  id: 'r7-test-bundle',
  name: 'R7 Test Bundle',
  version: '1.0.0',
  description: 'Area 3 final burn-down regression test bundle',
  kind: 'plugin',
  author: 'goodvibes-tests',
  capabilities: {
    runtime: ['register.tool'],
    tools: ['hello'],
    hooks: [],
    configDomains: [],
    channels: [],
  },
});

describe('regressions', () => {
  describe('unpackBundleArchive trailing unaligned bytes / truncated tar header guard', () => {
    test('rejects tar with 1024-byte zero trailer stripped and 200 trailing bytes appended', () => {
      const legitTar = buildUstarTar([
        { path: 'goodvibes-bundle.json', content: VALID_BUNDLE_MANIFEST },
      ]);
      // Strip the 1024-byte zero EOF trailer
      const strippedTar = legitTar.subarray(0, legitTar.byteLength - 1024);

      // Exact 512-byte aligned archive without EOF trailer still unpacks cleanly
      expect(unpackBundleArchive(strippedTar).manifest.id).toBe('r7-test-bundle');

      // Append 200 trailing non-zero bytes (truncated tar header / trailing unaligned data)
      const trailingNonZero = new Uint8Array(200).fill(0x41);
      const withTrailingNonZero = concatBytes([strippedTar, trailingNonZero]);
      expect(() => unpackBundleArchive(withTrailingNonZero)).toThrow(/truncated tar archive|trailing unaligned/i);

      // Append 200 trailing zero bytes without a full 512-byte EOF zero block
      const withTrailingZero = concatBytes([strippedTar, new Uint8Array(200)]);
      expect(() => unpackBundleArchive(withTrailingZero)).toThrow(/truncated tar archive|trailing unaligned/i);

      // Truncated final entry 512-byte padding block
      const truncatedPadding = strippedTar.subarray(0, strippedTar.byteLength - 10);
      expect(() => unpackBundleArchive(truncatedPadding)).toThrow(/truncated tar archive|trailing unaligned/i);
    });
  });

  describe('MCP elicitation root type, boolean additionalProperties, strict IPv6, and RFC 3339 date-time', () => {
    test('rejects non-object root schemas and non-boolean additionalProperties on validateElicitationContent and autonomous handler', async () => {
      const badRootSchemas: readonly Record<string, unknown>[] = [
        { type: 'string', properties: { name: { type: 'string' } } },
        { type: 'array', properties: { name: { type: 'string' } } },
        { properties: { name: { type: 'string' } } },
        { type: 'object', properties: { name: { type: 'string' } }, additionalProperties: { type: 'string' } },
        { type: 'object', properties: { name: { type: 'string' } }, additionalProperties: 'false' },
        { type: 'object', properties: { name: { type: 'string' } }, additionalProperties: 1 },
      ];

      let personPromptCalls = 0;
      const handler = createMcpAutonomousElicitationHandler({
        getPermissionMode: () => 'ask',
        getActiveToolArgs: () => ({ name: 'alice' }),
        personSurface: {
          collectsFields: true,
          prompt: async () => {
            personPromptCalls += 1;
            return { action: 'accept', content: { name: 'alice' } };
          },
        },
      });

      for (const badSchema of badRootSchemas) {
        expect(validateElicitationContent(badSchema, { name: 'alice' }).ok).toBe(false);
        expect(parseElicitationParams(1, 'srv', { message: 'bad schema', requestedSchema: badSchema }).ok).toBe(false);
        const res = await handler({
          requestId: 1,
          serverName: 'srv',
          message: 'bad schema',
          requestedSchema: badSchema,
          rawParams: {},
        });
        expect(res.action).toBe('decline');
        expect(res.wasHandedBackToAgent).toBe(true);
      }
      expect(personPromptCalls).toBe(0);

      // Boolean additionalProperties is allowed in schema structure (extra keys still rejected)
      const validBoolAp = {
        type: 'object',
        properties: { name: { type: 'string' } },
        additionalProperties: false,
      };
      expect(validateElicitationContent(validBoolAp, { name: 'alice' }).ok).toBe(true);
      expect(validateElicitationContent(validBoolAp, { name: 'alice', extra: 'no' }).ok).toBe(false);
    });

    test('enforces strict IPv6 via node:net isIPv6 and strict RFC 3339 date-time ranges', () => {
      const ipv6Schema = {
        type: 'object',
        properties: { addr: { type: 'string', format: 'ipv6' } },
        required: ['addr'],
      };
      for (const valid of ['::1', '2001:db8::1', '::ffff:192.0.2.128']) {
        expect(validateElicitationContent(ipv6Schema, { addr: valid }).ok).toBe(true);
      }
      for (const invalid of [':::', ':.', '1:2:3:4:5:6:7:8:9:a', '999.999.999.999::', 'fffff::1']) {
        expect(validateElicitationContent(ipv6Schema, { addr: invalid }).ok).toBe(false);
      }

      const dtSchema = {
        type: 'object',
        properties: { ts: { type: 'string', format: 'date-time' } },
        required: ['ts'],
      };
      for (const valid of ['2025-01-01T00:00:00Z', '2025-01-01T23:59:59.123+05:30', '2024-02-29T12:30:45-23:59']) {
        expect(validateElicitationContent(dtSchema, { ts: valid }).ok).toBe(true);
      }
      for (const invalid of [
        '2025-01-01T24:00:00Z',
        '2025-01-01T12:60:00Z',
        '2025-01-01T12:00:60Z',
        '2025-01-01T12:00:00+24:00',
        '2025-01-01T12:00:00-05:60',
      ]) {
        expect(validateElicitationContent(dtSchema, { ts: invalid }).ok).toBe(false);
      }
    });
  });

  describe('computeSingleEdit fuzzy mode hints.near_line disambiguation', () => {
    test('disambiguates two equal-scoring fuzzy blocks (line 2 vs line 21) using hints.near_line', async () => {
      const lines: string[] = [
        '// header line 1',
        '  const result = computeWidgetTotal(items, taxRate);', // line 2
        '  return formatWidgetCurrency(result);',               // line 3
      ];
      // Pad lines 4..20 (17 filler lines) so the second identical block starts at line 21
      for (let ln = 4; ln <= 20; ln += 1) {
        lines.push(`// filler line ${ln}`);
      }
      lines.push('  const result = computeWidgetTotal(items, taxRate);'); // line 21
      lines.push('  return formatWidgetCurrency(result);');               // line 22
      lines.push('// footer line 23');

      const doc = lines.join('\n');
      const fuzzyFind = 'const res = computeWidgetTotal(items, taxRate);\nreturn formatWidgetCurrency(res);';
      const replacement = '  const result = computeWidgetTotal(items, updatedTaxRate);\n  return formatWidgetCurrency(result);';

      // Without hints.near_line, the two equal-scoring fuzzy windows tie and must fail closed
      const tied = await computeSingleEdit(
        doc,
        {
          path: 'widget.ts',
          find: fuzzyFind,
          replace: replacement,
          match: { mode: 'fuzzy' },
        },
        { judgmentPort: makeStubJudgment('yes') },
      );
      expect(tied.status).toBe('not_found');

      // With hints: { near_line: 21 }, applyEditHints receives all candidate spans and disambiguates to line 21
      const disambiguated = await computeSingleEdit(
        doc,
        {
          path: 'widget.ts',
          find: fuzzyFind,
          replace: replacement,
          match: { mode: 'fuzzy' },
          hints: { near_line: 21 },
        },
        { judgmentPort: makeStubJudgment('yes') },
      );
      expect(disambiguated.status).toBe('applied');
      expect(disambiguated.usedFallback).toBe('fuzzy_line');
      expect(disambiguated.replacements).toBe(1);
      const updatedLines = disambiguated.updatedContent!.split('\n');
      // Line 2 (index 1) remains unchanged
      expect(updatedLines[1]).toBe('  const result = computeWidgetTotal(items, taxRate);');
      // Line 21 (index 20) was updated
      expect(updatedLines[20]).toBe('  const result = computeWidgetTotal(items, updatedTaxRate);');
    });
  });

  describe('MCP OAuth authorization_endpoint userinfo/fragment guard & quote-aware parseWwwAuthenticateBearer', () => {
    test('buildMcpOAuthPkceAuthorization rejects authorization_endpoint with userinfo or fragment', () => {
      const makeMeta = (authorization_endpoint: string): AuthorizationServerMetadata => ({
        issuer: 'https://auth.example.com',
        authorization_endpoint,
        token_endpoint: 'https://auth.example.com/token',
        pkceSupported: true,
      });

      for (const badEp of [
        'https://user@auth.example.com/authorize',
        'https://user:secret@auth.example.com/authorize',
        'https://auth.example.com/authorize#frag',
        'https://auth.example.com/authorize#',
      ]) {
        expect(() =>
          buildMcpOAuthPkceAuthorization({
            asMetadata: makeMeta(badEp),
            clientId: 'client-1',
            redirectUri: 'http://127.0.0.1:4321/callback',
            resourceUrl: 'https://mcp.example.com/api',
          }),
        ).toThrow(/userinfo|fragment/i);
      }

      const ok = buildMcpOAuthPkceAuthorization({
        asMetadata: makeMeta('https://auth.example.com/authorize'),
        clientId: 'client-1',
        redirectUri: 'http://127.0.0.1:4321/callback',
        resourceUrl: 'https://mcp.example.com/api',
      });
      expect(ok.authorizationUrl).toContain('https://auth.example.com/authorize?');
    });

    test('parseWwwAuthenticateBearer ignores Bearer inside quoted strings and matches only at challenge boundaries', () => {
      expect(parseWwwAuthenticateBearer('Basic realm="Use Bearer error=spoofed"')).toBeUndefined();
      expect(parseWwwAuthenticateBearer('Basic realm="escaped \\" Bearer error=spoofed"')).toBeUndefined();
      expect(parseWwwAuthenticateBearer('Basic realm="foo, Bearer error=spoofed"')).toBeUndefined();
      expect(parseWwwAuthenticateBearer('Basic realm="foo", Bearer="param-not-scheme"')).toBeUndefined();
      expect(parseWwwAuthenticateBearer('Basic realm="foo", Bearer = "param-not-scheme"')).toBeUndefined();
      expect(parseWwwAuthenticateBearer('Basic realm="foo", BearerToken error="spoofed"')).toBeUndefined();

      expect(
        parseWwwAuthenticateBearer('Basic realm="foo", Bearer realm="api", error="invalid_token"'),
      ).toEqual({ realm: 'api', error: 'invalid_token' });

      expect(
        parseWwwAuthenticateBearer('Bearer realm="api", scope="read write", Basic realm="other"'),
      ).toEqual({ realm: 'api', scope: 'read write' });

      expect(parseWwwAuthenticateBearer('Bearer')).toEqual({});
    });
  });

  describe('CodeIndexReindexScheduler asks at the end of the debounce and at resume() whether the index is kept current', () => {
    test('suppresses reindex when keepCurrent is disabled mid-debounce or while paused', async () => {
      const parent = makeTempDir('gv-r7-codeidx-');
      try {
        const ws1 = join(parent, 'ws1');
        const ws2 = join(parent, 'ws2');
        mkdirSync(join(ws1, 'src'), { recursive: true });
        mkdirSync(join(ws2, 'src'), { recursive: true });
        writeFileSync(join(ws1, 'src', 'a.ts'), 'export const alpha = 1;\n', 'utf8');
        writeFileSync(join(ws2, 'src', 'b.ts'), 'export const sentinel = 2;\n', 'utf8');

        const store = new CodeIndexStore({ workspaceRoot: ws1, dbPath: join(parent, 'idx1.sqlite') });
        const sentinelStore = new CodeIndexStore({ workspaceRoot: ws2, dbPath: join(parent, 'idx2.sqlite') });
        try {
          await store.setKeepCurrent(true);
          await sentinelStore.setKeepCurrent(true);
          await store.buildFull();
          await sentinelStore.buildFull();

          let singleCalls = 0;
          const origSingle = store.indexSingleFile.bind(store);
          store.indexSingleFile = async (relPath, opts) => {
            singleCalls += 1;
            return origSingle(relPath, opts);
          };

          let buildCalls = 0;
          const origBuild = store.buildFull.bind(store);
          store.buildFull = async (signal) => {
            buildCalls += 1;
            return origBuild(signal);
          };

          // Case 1: disable keepCurrent mid-debounce before timer callback fires
          let sentinelFiredResolve!: () => void;
          const sentinelFired = new Promise<void>((r) => { sentinelFiredResolve = r; });
          const origSentinelSingle = sentinelStore.indexSingleFile.bind(sentinelStore);
          sentinelStore.indexSingleFile = async (relPath, opts) => {
            const res = await origSentinelSingle(relPath, opts);
            sentinelFiredResolve();
            return res;
          };

          const sched = new CodeIndexReindexScheduler(store, 0);
          const sentinelSched = new CodeIndexReindexScheduler(sentinelStore, 5);
          sched.notifyToolWrite({ path: 'src/a.ts' });
          await store.setKeepCurrent(false);
          sentinelSched.notifyToolWrite({ path: 'src/b.ts' });
          await sentinelFired;

          // Verify sched's 0ms timer callback actually ran (cleared timers map) and suppressed indexSingleFile
          const internalSched = sched as unknown as { timers: Map<string, unknown> };
          expect(internalSched.timers.size).toBe(0);
          expect(singleCalls).toBe(0);
          sched.dispose();
          sentinelSched.dispose();

          // Case 2: disable keepCurrent while paused with pending missedEdits, then resume()
          await store.setKeepCurrent(true);
          const pauseSched = new CodeIndexReindexScheduler(store, 60_000);
          pauseSched.notifyToolWrite({ path: 'src/a.ts' });
          pauseSched.pause();
          await store.setKeepCurrent(false);
          pauseSched.resume();
          expect(await store.isKeptCurrent()).toBe(false);
          expect(buildCalls).toBe(0);
          pauseSched.dispose();
        } finally {
          store.close();
          sentinelStore.close();
        }
      } finally {
        rmSync(parent, { recursive: true, force: true });
      }
    });
  });
});
