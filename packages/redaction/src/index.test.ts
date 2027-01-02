import { describe, expect, test } from 'bun:test';
import {
  redactExportText, redactForModel, redactLocalText, redactLogText, redactValue, redactValueInSteps, TextCleaner, type ExportRedactionContext,
} from './index.ts';

describe('@goodvibes/redaction tiers', () => {
  test('local tier keeps normal truncated JSON, Rust lifetimes, and /home/<user> intact while masking secrets & cards', () => {
    const truncatedJson = JSON.stringify({
      exitCode: 0,
      path: '/home/buzzkill/Projects/goodvibes-jev/src/main.rs',
      stdout: 'let a: \'static str = "hello"; ' + 'x'.repeat(600),
    }).slice(0, 512);
    const local = redactLocalText(truncatedJson);
    expect(local).not.toBe('[REDACTED]');
    expect(local).toContain('/home/buzzkill/Projects/goodvibes-jev/src/main.rs');
    expect(local).toContain("let a: 'static str");

    const ghToken = ['ghp_', 'a'.repeat(36)].join('');
    const skToken = ['sk-proj-', 'b'.repeat(28)].join('');
    const card = ['4111', '1111', '1111', '1111'].join('-');
    const mixed = `user=/home/buzzkill tok=${ghToken} key=${skToken} card=${card}`;
    const masked = redactLocalText(mixed);
    expect(masked).toContain('/home/buzzkill');
    expect(masked).not.toContain(ghToken);
    expect(masked).not.toContain(skToken);
    expect(masked).not.toContain(card);
    expect(masked).toContain('[REDACTED_GITHUB_TOKEN]');
    expect(masked).toContain('[REDACTED_API_KEY]');
    expect(masked).toContain('[REDACTED_CARD]');
  });

  test('export tier anonymizes home directory, username, and owner-profile values and keeps a password readable, log hides both', () => {
    const password = ['Tr0ub', '}4dor'].join('');
    const input = `Opened /home/alice/repo for alice (alice@example.com) with DB_PASSWORD=${password}`;
    const context = {
      homeDirectory: '/home/alice',
      userName: 'alice',
      profileValues: ['alice@example.com'],
    };
    const exported = redactExportText(input, context);
    expect(exported).toContain('/home/[REDACTED]/repo');
    expect(exported).not.toContain('alice');
    expect(exported).toContain('[REDACTED_PROFILE]');
    expect(exported).toEndWith(`DB_PASSWORD=${password}`);
    expect(redactLogText(input, context)).toBe(exported.replace(password, '[REDACTED]'));
  });

  test('telemetry tier uses fail-closed allowlist and safely redacts non-plain objects, URL creds, and export boundaries', () => {
    const projected = redactValue(
      {
        ok: true,
        durationMs: 42,
        status: 'completed',
        prompt: 'secret prompt',
        stdout: 'file contents',
        undeclaredReason: 'raw user note',
        'user secret key': 1,
        nestedPrompt: { name: 'should not leak' },
        items: ['{"id":"leaked-json-id","name":"Alice Smith"}'],
        stack: 'Error at /home/alice/secret.ts:10',
        paymentCards: [{ expiry: '12/29' }],
        rawBuf: Buffer.from('ghp_' + 'x'.repeat(36), 'utf8'),
        boxedStr: new String('sk-proj-' + 'z'.repeat(28)),
        err: new Error('failed with ' + ['ghp_', 'y'.repeat(36)].join('')),
        when: new Date('2026-01-01T00:00:00.000Z'),
        proxyVal: new Proxy({}, { get() { throw new Error('trap'); } }),
      },
      'telemetry',
    ) as Record<string, unknown>;
    expect(projected['ok']).toBe(true);
    expect(projected['durationMs']).toBe(42);
    expect(projected['status']).toBe('completed');
    expect(projected['when']).toBe('2026-01-01T00:00:00.000Z');
    expect((projected['err'] as Record<string, unknown>)['message']).toBe('[REDACTED_TEXT]');
    // Undeclared keys & nested subtrees are withheld fail-closed (no key-name smuggling or JSON-parse bypass)
    expect(projected['prompt']).toBeUndefined();
    expect(projected['stdout']).toBeUndefined();
    expect(projected['undeclaredReason']).toBeUndefined();
    expect(projected['user secret key']).toBeUndefined();
    expect(projected['nestedPrompt']).toBeUndefined();
    expect(projected['items']).toBeUndefined();
    const serialized = JSON.stringify(projected);
    expect(serialized).not.toContain('secret prompt');
    expect(serialized).not.toContain('file contents');
    expect(serialized).not.toContain('raw user note');
    expect(serialized).not.toContain('user secret key');
    expect(serialized).not.toContain('should not leak');
    expect(serialized).not.toContain('leaked-json-id');
    expect(serialized).not.toContain('Alice Smith');
    expect(serialized).not.toContain('12/29');
    expect(serialized).not.toContain('ghp_');
    expect(serialized).not.toContain('sk-proj-');
    expect(redactValue('{"name":"Alice Smith"}', 'telemetry')).toBe('[REDACTED_TEXT]');

    // Export/local tiers preserve schema keys while redacting buffers, boxed strings, proxies, and card fields
    const localStructured = redactValue(
      {
        paymentCards: [{ expiry: '12/29' }],
        rawBuf: Buffer.from('ghp_' + 'x'.repeat(36), 'utf8'),
        boxedStr: new String('sk-proj-' + 'z'.repeat(28)),
        proxyVal: new Proxy({}, { get() { throw new Error('trap'); } }),
      },
      'local',
    ) as Record<string, unknown>;
    expect(localStructured['rawBuf']).toBe('[REDACTED_BINARY]');
    expect(localStructured['boxedStr']).toBe('[REDACTED_API_KEY]');
    expect(localStructured['proxyVal']).toBe('[REDACTED]');
    expect((localStructured['paymentCards'] as Array<Record<string, unknown>>)[0]?.['expiry']).toBe('[REDACTED]');

    // Local redaction handles URL embedded passwords (including >256 chars), hex Bearer tokens, Bearer Bearer, PGP PEM, escaped quotes, Basic auth, Cookie headers, and getter properties
    const longPwd = 'p'.repeat(400);
    const urlWithCreds = ['https://', 'alice', ':', longPwd, '@db.example.com/app'].join('');
    const localUrl = redactLocalText([
      urlWithCreds,
      'Authorization: Basic dXNlcjpwYXNz',
      'Cookie: sid=abc123',
      'Authorization: Bearer deadbeefcafebabe',
      'Authorization: Bearer Bearer realtoken123456',
      '{"password":"a\\"secret_rest"}',
      '-----BEGIN PGP PRIVATE KEY BLOCK-----\nabc\n-----END PGP PRIVATE KEY BLOCK-----',
    ].join('\n'));
    expect(localUrl).toContain(['https://', 'alice:[REDACTED]', '@db.example.com/app'].join(''));
    expect(localUrl).not.toContain(longPwd);
    expect(localUrl).not.toContain('dXNlcjpwYXNz');
    expect(localUrl).not.toContain('sid=abc123');
    expect(localUrl).not.toContain('deadbeefcafebabe');
    expect(localUrl).not.toContain('realtoken123456');
    expect(localUrl).not.toContain('secret_rest');
    expect(localUrl).toContain('[REDACTED_PRIVATE_KEY]');

    const objWithGetter = {};
    Object.defineProperty(objWithGetter, 'bomb', { enumerable: true, get() { throw new Error('boom'); } });
    expect((redactValue(objWithGetter, 'local') as Record<string, unknown>)['bomb']).toBe('[REDACTED]');

    // Export redaction preserves `$` in paths, handles case-insensitive home/user matching, and does not mangle `/home/alice.old`
    const exp = redactExportText('dir=/home/$user/app other=/home/alice.old home=/Home/ALICE/work user=ALICE', {
      homeDirectory: '/home/alice',
      userName: 'alice',
    });
    expect(exp).toContain('/home/alice.old');
    expect(exp).toContain('/home/[REDACTED]/work');
    expect(exp).not.toContain('ALICE');

    // Regression and security verification tests
    const prefVal1 = ['pref', 'secret', 'openai', '111'].join('_');
    const prefVal2 = ['pref', 'dbpass', '222'].join('_');
    const prefVal3 = ['pref', 'ghtok', '333'].join('_');
    const authVal = ['realtoken', 'rewind', '444'].join('_');
    const prefInline = redactLocalText([
      `OPENAI_API_KEY=${prefVal1}`,
      `database_password=${prefVal2}`,
      `githubToken: ${prefVal3}`,
      `Authorization: Bearer a/Bearer ${authVal}`,
      'Authorization: Bearer abcd_Bearer',
    ].join('\n'));
    expect(prefInline).not.toContain(prefVal1);
    expect(prefInline).not.toContain(prefVal2);
    expect(prefInline).not.toContain(prefVal3);
    expect(prefInline).not.toContain(authVal);
    expect(prefInline).not.toContain('abcd_Bearer');

    const prefObj = redactValue(
      {
        OPENAI_API_KEY: prefVal1,
        database_password: prefVal2,
        githubToken: prefVal3,
        entry: { key: 'OPENAI_API_KEY', value: prefVal1 },
      },
      'local',
    ) as Record<string, unknown>;
    expect(prefObj['OPENAI_API_KEY']).toBe('[REDACTED]');
    expect(prefObj['database_password']).toBe('[REDACTED]');
    expect(prefObj['githubToken']).toBe('[REDACTED]');
    expect((prefObj['entry'] as Record<string, unknown>)['value']).toBe('[REDACTED]');

    class ThrowingError extends Error {
      constructor() {
        super('safe msg');
        Object.defineProperty(this, 'message', {
          enumerable: true,
          get() {
            throw new Error('getter explosion');
          },
        });
      }
    }
    const redErr = redactValue(new ThrowingError(), 'local') as Record<string, unknown>;
    expect(redErr['message']).toBe('[REDACTED]');

    // A-R6 #4: telemetry container bypass under string-only keys, array prefix sentinel, JSON-quoted "cookie":, and truncated quoted secret tails
    const telemetryBypass = redactValue(
      {
        status: ['raw private user prompt'],
        phase: { status: 'leaked nested string', extra: 'also leaked' },
        meta: ['raw string inside allowed container array'],
      },
      'telemetry',
    ) as Record<string, unknown>;
    expect(telemetryBypass['status']).toBe('[REDACTED_TEXT]');
    expect(telemetryBypass['phase']).toBe('[REDACTED_TEXT]');
    expect(telemetryBypass['meta']).toEqual(['[REDACTED_TEXT]']);
    expect(redactValue(['leaked array item'], 'telemetry', {}, 0, ['status'])).toEqual(['[REDACTED_TEXT]']);
    const telemetryBypassSerialized = JSON.stringify(telemetryBypass);
    expect(telemetryBypassSerialized).not.toContain('raw private user prompt');
    expect(telemetryBypassSerialized).not.toContain('leaked nested string');
    expect(telemetryBypassSerialized).not.toContain('raw string inside allowed container array');

    const jsonCookieAndTruncated = redactLocalText([
      '{"cookie": "sid=topsecret_cookie_123; theme=dark"}',
      '{"set-cookie": "gv_session=abcdef987654; HttpOnly',
      '{"password": "correct horse battery staple',
      "passphrase='my long secret phrase with spaces",
    ].join('\n'));
    expect(jsonCookieAndTruncated).not.toContain('topsecret_cookie_123');
    expect(jsonCookieAndTruncated).not.toContain('abcdef987654');
    expect(jsonCookieAndTruncated).not.toContain('correct');
    expect(jsonCookieAndTruncated).not.toContain('horse');
    expect(jsonCookieAndTruncated).not.toContain('battery');
    expect(jsonCookieAndTruncated).not.toContain('staple');
    expect(jsonCookieAndTruncated).not.toContain('long secret phrase');

    // A-R6 #6.3: Error subclass name preserved via prototype chain without invoking getters
    const typeErrRedacted = redactValue(new TypeError('bad input'), 'local') as Record<string, unknown>;
    expect(typeErrRedacted['name']).toBe('TypeError');
    expect(typeErrRedacted['message']).toBe('bad input');
    const telemetryTypeErr = redactValue({ err: new TypeError('secret detail') }, 'telemetry') as Record<string, unknown>;
    expect((telemetryTypeErr['err'] as Record<string, unknown>)['name']).toBe('TypeError');
    expect((telemetryTypeErr['err'] as Record<string, unknown>)['message']).toBe('[REDACTED_TEXT]');

    class GetterNameProtoError extends Error {}
    Object.defineProperty(GetterNameProtoError.prototype, 'name', {
      get() {
        throw new Error('prototype name getter must not run');
      },
      configurable: true,
    });
    const protoGetterErr = redactValue(new GetterNameProtoError('msg'), 'local') as Record<string, unknown>;
    expect(protoGetterErr['name']).toBe('Error');

    // A-R7 #3: non-Bearer/Basic Authorization/Proxy-Authorization headers and truncated JSON authorization/credentials
    const nonBearerAuth = redactLocalText([
      'Authorization: Token d9a8f7c6b5e4a3210fedcba9',
      'Proxy-Authorization: Digest username="alice", response="6629fae49393a05397450978507c4ef1"',
      'Authorization: AWS4-HMAC-SHA256 Credential=EXAMPLE/20261212/us-east-1/s3/aws4_request, Signature=deadbeef1234567890',
      '{"authorization": "Token my_secret_token_12345',
      '{"credentials": "raw_cred_secret_999',
    ].join('\n'));
    expect(nonBearerAuth).not.toContain('d9a8f7c6b5e4a3210fedcba9');
    expect(nonBearerAuth).not.toContain('6629fae49393a05397450978507c4ef1');
    expect(nonBearerAuth).not.toContain('deadbeef1234567890');
    expect(nonBearerAuth).not.toContain('my_secret_token_12345');
    expect(nonBearerAuth).not.toContain('raw_cred_secret_999');

    // A-R8 #4: empty-username password URLs (RFC 3986 redis://:secret@host, https://:pat@host/repo)
    const emptyUserUrls = redactLocalText([
      'redis://:my_redis_secret_999@127.0.0.1:6379/0',
      'https://:custom_pat_token_123@git.internal/org/repo.git',
      'https://example.com:8080/foo@bar',
    ].join('\n'));
    expect(emptyUserUrls).toContain('redis://:[REDACTED]@127.0.0.1:6379/0');
    expect(emptyUserUrls).toContain('https://:[REDACTED]@git.internal/org/repo.git');
    expect(emptyUserUrls).toContain('https://example.com:8080/foo@bar');
    expect(emptyUserUrls).not.toContain('my_redis_secret_999');
    expect(emptyUserUrls).not.toContain('custom_pat_token_123');

    // A-R9 #1: trailing hyphen `-` in issuer-prefixed tokens must still be redacted cleanly
    const aizaDash = `AIza${'A'.repeat(34)}-`;
    const glpatDash = `${'glpat'}-${'a'.repeat(19)}-`;
    const xoxDash = `${'xoxb'}-${'c'.repeat(23)}-`;
    const skDash = `${'sk'}-${'b'.repeat(19)}-`;
    const keyDash = `${'key'}-${'d'.repeat(19)}-`;
    const jwtDash = `${'eyJ'}hbGciOiJ.${'eyJ'}zdWIiOiJ.abcdefg-`;
    expect(redactLocalText(`token ${aizaDash} end`)).toBe('token [REDACTED_API_KEY] end');
    expect(redactLocalText(`token ${glpatDash} end`)).toBe('token [REDACTED_GITLAB_TOKEN] end');
    expect(redactLocalText(`token ${xoxDash} end`)).toBe('token [REDACTED_SLACK_TOKEN] end');
    expect(redactLocalText(`token ${skDash} end`)).toBe('token [REDACTED_API_KEY] end');
    expect(redactLocalText(`token ${keyDash} end`)).toBe('token [REDACTED_API_KEY] end');
    expect(redactLocalText(`token ${jwtDash} end`)).toBe('token [REDACTED_JWT] end');

    // Area 7 Micro #4: redactPaymentCards anchors on final digit so trailing space/hyphen before adjacent words is preserved
    const spacedCard = ['4111', '1111', '1111', '1111'].join(' ');
    const dashedCard = ['4111', '1111', '1111', '1111'].join('-');
    expect(redactLocalText(`Card ${spacedCard} exp 12/28`)).toBe('Card [REDACTED_CARD] exp 12/28');
    expect(redactLocalText(`Card ${dashedCard}-cvv`)).toBe('Card [REDACTED_CARD]-cvv');

    // Area 7 Closure R2 #3: cross-scheme & adjacent-header/assignment consumption bypass
    const basicCred = ['dXNlcjp', 'wYXNzMTIz'].join('');
    const crossScheme = redactLocalText(`Bearer ab/Basic ${basicCred}`);
    expect(crossScheme).not.toContain(basicCred);
    expect(crossScheme).toBe('Bearer ab/Basic [REDACTED_TOKEN]');

    const adjAuth = redactLocalText('Bearer ab/Authorization: mysecretvalue999');
    expect(adjAuth).not.toContain('mysecretvalue999');
    expect(adjAuth).toBe('Bearer ab/Authorization: [REDACTED_AUTH]');

    const adjCookie = redactLocalText('Bearer ab/Cookie: session=mysecretvalue999');
    expect(adjCookie).not.toContain('mysecretvalue999');
    expect(adjCookie).toBe('Bearer ab/Cookie: [REDACTED_COOKIE]');

    const adjPassword = redactLocalText('Bearer ab/password=mysecretvalue999');
    expect(adjPassword).not.toContain('mysecretvalue999');
    expect(adjPassword).toBe('Bearer ab/password=[REDACTED]');

    const basicAdjPassword = redactLocalText('Basic ab/password=mysecretvalue999');
    expect(basicAdjPassword).not.toContain('mysecretvalue999');
    expect(basicAdjPassword).toBe('Basic ab/password=[REDACTED]');

    const chainedBoth = redactLocalText(`Bearer realToken123/Basic ${basicCred}`);
    expect(chainedBoth).not.toContain('realToken123');
    expect(chainedBoth).not.toContain(basicCred);

    // Trailing Base64 padding `=` on Bearer and Basic tokens still redacts cleanly
    expect(redactLocalText('Bearer abcdefgh1234== end')).toBe('Bearer [REDACTED_TOKEN] end');
    expect(redactLocalText('Basic YWJjZGU= end')).toBe('Basic [REDACTED_TOKEN] end');
    expect(redactLocalText('Basic YWJjZA== end')).toBe('Basic [REDACTED_TOKEN] end');

    // Area 7 R3 Finding 1: Bearer/Basic secret leakage before `=` while preserving short prefixes & plain English words
    const basicSimple = ['dXNlcjp', 'wYXNz'].join('');
    const leaked1 = redactLocalText('Bearer mysecret12345/password=supersecret');
    expect(leaked1).not.toContain('mysecret12345');
    expect(leaked1).not.toContain('supersecret');

    const leaked2 = redactLocalText(`Basic ${basicSimple}/password=supersecret`);
    expect(leaked2).not.toContain(basicSimple);
    expect(leaked2).not.toContain('supersecret');

    const leaked3 = redactLocalText(`Bearer abcdef123456=Basic ${basicSimple}`);
    expect(leaked3).not.toContain('abcdef123456');
    expect(leaked3).not.toContain(basicSimple);

    const leaked4 = redactLocalText('Bearer abcdef123456==password=supersecret');
    expect(leaked4).not.toContain('abcdef123456');
    expect(leaked4).not.toContain('supersecret');

    const leaked5 = redactLocalText('Bearer abcdef123456/secret=topsecretvalue');
    expect(leaked5).not.toContain('abcdef123456');
    expect(leaked5).not.toContain('topsecretvalue');

    const leaked6 = redactLocalText('Bearer aaaaaaaa=bbbbbbbb');
    expect(leaked6).not.toContain('aaaaaaaa');

    // Short prefixes before `=password=...` and plain English words must not be over-redacted
    const shortBearer = redactLocalText('Bearer ab/password=mysecretvalue999');
    expect(shortBearer).toBe('Bearer ab/password=[REDACTED]');
    const shortBasic = redactLocalText('Basic x1=password=mysecretvalue999');
    expect(shortBasic).toBe('Basic x1=password=[REDACTED]');
    expect(redactLocalText('Bearer token')).toBe('Bearer token');
    expect(redactLocalText('Bearer something')).toBe('Bearer something');

    // Area 7 R4 Finding 1: underscore-prefixed, camelCase, CVV/CVC/CSC/security_code/card_code rewinding (Bearer & Basic)
    const r4LeakedCases: ReadonlyArray<{ readonly input: string; readonly mustHide: readonly string[] }> = [
      { input: 'Bearer OPENAI_API_KEY=supersecret999', mustHide: ['supersecret999'] },
      { input: 'Bearer database_password=supersecret999', mustHide: ['supersecret999'] },
      { input: 'Bearer ab/my_password=supersecret999', mustHide: ['supersecret999'] },
      { input: 'Bearer mysecret12345/OPENAI_API_KEY=supersecret999', mustHide: ['mysecret12345', 'supersecret999'] },
      { input: 'Bearer ab/githubToken: supersecret999', mustHide: ['supersecret999'] },
      { input: 'Basic mysecret12345/githubToken=supersecret999', mustHide: ['mysecret12345', 'supersecret999'] },
      { input: 'Bearer mysecret12345/cvv=123', mustHide: ['mysecret12345', '123'] },
      { input: 'Basic mysecret12345/cvv=123', mustHide: ['mysecret12345', '123'] },
      { input: 'Bearer mysecret12345/security_code=123', mustHide: ['mysecret12345', '123'] },
      { input: 'Basic mysecret12345/security_code=123', mustHide: ['mysecret12345', '123'] },
      // Sibling-class Basic underscore/hyphen continuations & card_code / cvc / csc
      { input: 'Basic mysecret12345/OPENAI_API_KEY=supersecret999', mustHide: ['mysecret12345', 'supersecret999'] },
      { input: 'Basic mysecret12345/database_password=supersecret999', mustHide: ['mysecret12345', 'supersecret999'] },
      { input: 'Basic mysecret12345/card_code=4567', mustHide: ['mysecret12345', '4567'] },
      { input: 'Bearer mysecret12345/cvc2=789', mustHide: ['mysecret12345', '789'] },
      { input: 'Basic mysecret12345/csc: 321', mustHide: ['mysecret12345', '321'] },
      { input: 'Bearer mysecret12345/security code=987', mustHide: ['mysecret12345', '987'] },
    ];
    for (const { input, mustHide } of r4LeakedCases) {
      const redacted = redactLocalText(input);
      for (const secret of mustHide) {
        expect(redacted, `expected "${secret}" redacted in "${input}" -> "${redacted}"`).not.toContain(secret);
      }
    }

    // Area 7 R4 Finding 2: 8-char Base64-padded Bearer tokens redact cleanly while 7-char `=foo` stays unredacted
    expect(redactLocalText('Bearer YWJjZGU= end')).toBe('Bearer [REDACTED_TOKEN] end');
    expect(redactLocalText('Bearer YWJjZA== end')).toBe('Bearer [REDACTED_TOKEN] end');
    expect(redactLocalText('Bearer abcdefg=foo')).toBe('Bearer abcdefg=foo');

    // Area 7 R5 Finding 1: case-sensitive camelCase & trailing.index === 0 guard prevent random-token rewind bypasses
    const r5TokenColonCases: ReadonlyArray<{ readonly input: string; readonly mustHide: string; readonly expected: string }> = [
      {
        input: 'Auth failed for Bearer a1b2c3d4e5f6csc: invalid signature',
        mustHide: 'a1b2c3d4e5f6csc',
        expected: 'Auth failed for Bearer [REDACTED_TOKEN]: invalid signature',
      },
      {
        input: 'Auth failed for Bearer a1b2c3d4e5f6cvv: expired',
        mustHide: 'a1b2c3d4e5f6cvv',
        expected: 'Auth failed for Bearer [REDACTED_TOKEN]: expired',
      },
      {
        input: 'Auth failed for Bearer a1b2c3d4e5f6token: invalid signature',
        mustHide: 'a1b2c3d4e5f6token',
        expected: 'Auth failed for Bearer [REDACTED_TOKEN]: invalid signature',
      },
      {
        input: 'Auth failed for Basic YWJjZGVmZ2hjcsc: unauthorized',
        mustHide: 'YWJjZGVmZ2hjcsc',
        expected: 'Auth failed for Basic [REDACTED_TOKEN]: unauthorized',
      },
      {
        input: 'Auth failed for Basic YWJjZGVmZ2hjcvv: unauthorized',
        mustHide: 'YWJjZGVmZ2hjcvv',
        expected: 'Auth failed for Basic [REDACTED_TOKEN]: unauthorized',
      },
      {
        input: 'Auth failed for Bearer a1b2c3d4_token: invalid signature',
        mustHide: 'a1b2c3d4_token',
        expected: 'Auth failed for Bearer [REDACTED_TOKEN]: invalid signature',
      },
    ];
    for (const tc of r5TokenColonCases) {
      const redacted = redactLocalText(tc.input);
      expect(redacted).not.toContain(tc.mustHide);
      expect(redacted).toBe(tc.expected);
    }
    // Known HTTP header & assignment rewinding still work cleanly at index === 0
    expect(redactLocalText('Bearer Authorization: supersecret999')).not.toContain('supersecret999');
    expect(redactLocalText('Bearer mysecret12345/card_cvv=123')).toBe('Bearer [REDACTED_TOKEN]card_cvv=[REDACTED_CVV]');
    expect(redactLocalText('Bearer mysecret12345/cardCvv=123')).toBe('Bearer [REDACTED_TOKEN]cardCvv=[REDACTED_CVV]');
    expect(redactLocalText('Basic mysecret12345/card_cvv=123')).toBe('Basic [REDACTED_TOKEN]card_cvv=[REDACTED_CVV]');
    expect(redactLocalText('Basic mysecret12345/cardCvv=123')).toBe('Basic [REDACTED_TOKEN]cardCvv=[REDACTED_CVV]');

    // Area 7 R5 Finding 2: inline delimiter-prefixed and case-sensitive camelCase CVV/CVC/CSC/security_code/card_code
    const r5CvvRedacted = redactLocalText([
      'card_cvv=123',
      'card-cvc2: "4567"',
      'PAYMENT_CARD_CSC=890',
      'card_security_code=321',
      'payment_card_code: 654',
      'cardCvv=123',
      'cardCVV2: "789"',
      'paymentCardSecurityCode: "456"',
      'billingCardCode=987',
    ].join('\n'));
    for (const leaked of ['123', '4567', '890', '321', '654', '789', '456', '987']) {
      expect(r5CvvRedacted).not.toContain(leaked);
    }
    // Benign words ending in `sc` / `code` or non-camelCase suffixes are NOT over-redacted
    expect(redactLocalText('disc=123 misc=456 exit_code=200 status_code=404')).toBe(
      'disc=123 misc=456 exit_code=200 status_code=404',
    );

    // Area 7 R5 additive: SECRET_KEY_TOKENS includes `cvv2` and `cvc2`
    const cvv2Obj = redactValue({ cvv2: 123, cvc2: 456, status: 'ok' }, 'local') as Record<string, unknown>;
    expect(cvv2Obj['cvv2']).toBe('[REDACTED]');
    expect(cvv2Obj['cvc2']).toBe('[REDACTED]');
    expect(cvv2Obj['status']).toBe('ok');

    // Area 7 R5 multi-separator PAN sibling (`4111 - 1111 - 1111 - 1111`, `4111  1111  1111  1111`)
    const wideDashCard = ['4111', '1111', '1111', '1111'].join(' - ');
    const doubleSpaceCard = ['4111', '1111', '1111', '1111'].join('  ');
    const tabCard = ['4111', '1111', '1111', '1111'].join('\t');
    const nonLuhnWide = ['4111', '1111', '1111', '1112'].join(' - ');
    expect(redactLocalText(`PAN ${wideDashCard} ok`)).toBe('PAN [REDACTED_CARD] ok');
    expect(redactLocalText(`PAN ${doubleSpaceCard} ok`)).toBe('PAN [REDACTED_CARD] ok');
    expect(redactLocalText(`PAN ${tabCard} ok`)).toBe('PAN [REDACTED_CARD] ok');
    expect(redactLocalText(`ID ${nonLuhnWide} ok`)).toBe(`ID ${nonLuhnWide} ok`);

    // Area 7 R6 Finding 3: `cardcode`, `cvv2`/`cvc2` card leaves, space-delimited keys, and PascalCase CVV/CVC/SecurityCode (keeping ALLCAPS `DISCCSC` excluded)
    const r6Structured = redactValue(
      {
        card_code: '123',
        cardCode: '456',
        CardCode: '789',
        'card code': '321',
        'user password': 'topsecret_password_99',
        'card cvv': '654',
        'payment security code': '987',
        card: { cvv2: '111', cvc2: '222', cardCode: '333', brand: 'visa' },
        status: 'ok',
      },
      'local',
    ) as Record<string, unknown>;
    expect(r6Structured['card_code']).toBe('[REDACTED]');
    expect(r6Structured['cardCode']).toBe('[REDACTED]');
    expect(r6Structured['CardCode']).toBe('[REDACTED]');
    expect(r6Structured['card code']).toBe('[REDACTED]');
    expect(r6Structured['user password']).toBe('[REDACTED]');
    expect(r6Structured['card cvv']).toBe('[REDACTED]');
    expect(r6Structured['payment security code']).toBe('[REDACTED]');
    expect((r6Structured['card'] as Record<string, unknown>)['cvv2']).toBe('[REDACTED]');
    expect((r6Structured['card'] as Record<string, unknown>)['cvc2']).toBe('[REDACTED]');
    expect((r6Structured['card'] as Record<string, unknown>)['cardCode']).toBe('[REDACTED]');
    expect((r6Structured['card'] as Record<string, unknown>)['brand']).toBe('visa');
    expect(r6Structured['status']).toBe('ok');

    const r6PascalInline = redactLocalText([
      'CardCvv=123',
      'PaymentCardCvc=456',
      'CardSecurityCode=789',
      'PaymentCardCode="321"',
      "CardCVV2='654'",
    ].join('\n'));
    for (const leaked of ['123', '456', '789', '321', '654']) {
      expect(r6PascalInline).not.toContain(leaked);
    }
    expect(redactLocalText('Bearer mysecret12345/CardCvv=123')).toBe('Bearer [REDACTED_TOKEN]CardCvv=[REDACTED_CVV]');
    expect(redactLocalText('Basic mysecret12345/PaymentCardCvc=456')).toBe('Basic [REDACTED_TOKEN]PaymentCardCvc=[REDACTED_CVV]');
    expect(redactLocalText('Bearer mysecret12345/CardSecurityCode=789')).toBe('Bearer [REDACTED_TOKEN]CardSecurityCode=[REDACTED_CVV]');
    // ALLCAPS tokens such as DISCCSC=123 remain excluded from Pass 2 camelCase/PascalCase CVV redaction
    expect(redactLocalText('DISCCSC=123 ALLCAPSCVV=456')).toBe('DISCCSC=123 ALLCAPSCVV=456');

    // Area 7 R7 Finding 7: snake+camel hybrids & numbered camelCase/PascalCase in Pass 2 CVV and Bearer/Basic rewind
    const r7InlineCvv = redactLocalText([
      'my_cardCvv=123',
      'user_cardCvc: 456',
      'card2Cvv=123',
      'Card2Cvv=123',
      'card1SecurityCode=789',
    ].join('\n'));
    for (const leaked of ['123', '456', '789']) {
      expect(r7InlineCvv).not.toContain(leaked);
    }
    expect(r7InlineCvv).toContain('my_cardCvv=[REDACTED_CVV]');
    expect(r7InlineCvv).toContain('user_cardCvc: [REDACTED_CVV]');
    expect(r7InlineCvv).toContain('card2Cvv=[REDACTED_CVV]');
    expect(r7InlineCvv).toContain('Card2Cvv=[REDACTED_CVV]');
    expect(r7InlineCvv).toContain('card1SecurityCode=[REDACTED_CVV]');

    const oauth2Assign = ['oauth2Token=', 'supersecret123'].join('');
    const hybridCvvAssign = ['my_cardCvv=', '123'].join('');
    const numCvvAssign = ['card2Cvv=', '123'].join('');
    expect(redactLocalText(`Bearer ${oauth2Assign}`)).toBe('Bearer oauth2Token=[REDACTED]');
    expect(redactLocalText(`Bearer mysecret12345/${oauth2Assign}`)).toBe('Bearer [REDACTED_TOKEN]oauth2Token=[REDACTED]');
    expect(redactLocalText(`Basic mysecret12345/${oauth2Assign}`)).toBe('Basic [REDACTED_TOKEN]oauth2Token=[REDACTED]');
    expect(redactLocalText(`Bearer ${hybridCvvAssign}`)).toBe('Bearer my_cardCvv=[REDACTED_CVV]');
    expect(redactLocalText(`Bearer mysecret12345/${hybridCvvAssign}`)).toBe('Bearer [REDACTED_TOKEN]cardCvv=[REDACTED_CVV]');
    expect(redactLocalText(`Basic mysecret12345/${hybridCvvAssign}`)).toBe('Basic [REDACTED_TOKEN]_cardCvv=[REDACTED_CVV]');
    expect(redactLocalText(`Bearer ${numCvvAssign}`)).toBe('Bearer card2Cvv=[REDACTED_CVV]');
    expect(redactLocalText(`Bearer mysecret12345/${numCvvAssign}`)).toBe('Bearer [REDACTED_TOKEN]card2Cvv=[REDACTED_CVV]');
    expect(redactLocalText(`Basic mysecret12345/${numCvvAssign}`)).toBe('Basic [REDACTED_TOKEN]card2Cvv=[REDACTED_CVV]');

    // ALLCAPS tokens (`DISCCSC`, `V2CSC`) stay excluded
    expect(redactLocalText('DISCCSC=123 V2CSC=123')).toBe('DISCCSC=123 V2CSC=123');
  });

  test('redactValue preserves ALL sibling key prefixes regardless of property order', () => {
    const orderedA = redactValue(
      { name: 'display', key: 'card', value: { expiry: '12/28', cardholderName: 'Alice' } },
      'local',
    ) as { value: { expiry: string; cardholderName: string } };
    expect(orderedA.value.expiry).toBe('[REDACTED]');
    expect(orderedA.value.cardholderName).toBe('[REDACTED]');

    const orderedB = redactValue(
      { key: 'card', name: 'display', value: { expiry: '12/28', cardholderName: 'Alice' } },
      'local',
    ) as { value: { expiry: string; cardholderName: string } };
    expect(orderedB.value.expiry).toBe('[REDACTED]');
    expect(orderedB.value.cardholderName).toBe('[REDACTED]');

    const orderedLog = redactValue(
      { name: 'display', field: 'ui', key: 'card', value: { expiry: '12/28', cardholderName: 'Alice' } },
      'log',
    ) as { value: { expiry: string; cardholderName: string } };
    expect(orderedLog.value.expiry).toBe('[REDACTED]');
    expect(orderedLog.value.cardholderName).toBe('[REDACTED]');
  });

  test('ISSUER_PATTERNS redacts Stripe, Slack xapp/webhook, Telegram, and SendGrid credentials', () => {
    const stripeLive = ['sk', 'live', 'aB12'.repeat(6)].join('_');
    const stripeRestricted = ['rk', 'live', 'cD34'.repeat(6)].join('_');
    const stripeTest = ['sk', 'test', 'eF56'.repeat(6)].join('_');
    const slackApp = ['xapp', '1', 'A0123456789', '1234567890123', 'ab12'.repeat(8)].join('-');
    const slackWebhook = ['https://hooks.slack.com/services/', 'T', 'A'.repeat(9), '/', 'B', 'B'.repeat(9), '/', 'c'.repeat(24)].join('');
    const telegramBot = ['123456789', ':', 'AA', 'AbCdEf1234567890_-AbCdEf12345678-'].join('');
    const sendgridKey = ['SG', 'a'.repeat(22), 'b'.repeat(43)].join('.');

    const input = [
      `stripe1=${stripeLive}`,
      `stripe2=${stripeRestricted}`,
      `stripe3=${stripeTest}`,
      `slackApp=${slackApp}`,
      `webhook=${slackWebhook}`,
      `tg=${telegramBot}`,
      `sg=${sendgridKey}`,
      'benign=https://hooks.slack.com/docs/overview SG.short.token 12345:notabot',
    ].join(' ');

    const local = redactLocalText(input);
    for (const secret of [stripeLive, stripeRestricted, stripeTest, slackApp, slackWebhook, telegramBot, sendgridKey]) {
      expect(local).not.toContain(secret);
    }
    expect(local).toContain('[REDACTED_STRIPE_KEY]');
    expect(local).toContain('[REDACTED_SLACK_TOKEN]');
    expect(local).toContain('[REDACTED_SLACK_WEBHOOK]');
    expect(local).toContain('[REDACTED_TELEGRAM_TOKEN]');
    expect(local).toContain('[REDACTED_SENDGRID_KEY]');
    expect(local).toContain('https://hooks.slack.com/docs/overview');
    expect(local).toContain('SG.short.token');
    expect(local).toContain('12345:notabot');

    const logged = redactLogText(input, { homeDirectory: '/home/alice', userName: 'alice' });
    for (const secret of [stripeLive, stripeRestricted, stripeTest, slackApp, slackWebhook, telegramBot, sendgridKey]) {
      expect(logged).not.toContain(secret);
    }
  });

  test('redacts colon/equals Bearer tokens, 4-char Basic tokens, and extended URL credential schemes', () => {
    const colonBearer = ['key1', 'supersecretvalue999'].join(':');
    const eqBearer = ['tok12345', 'secret6789'].join('=');
    const shortBasic = ['YT', 'pi'].join('');
    const amqpUrl = ['amqp://', 'admin', ':', 's3cr3t', '@broker.internal:5672/vhost'].join('');
    const amqpsUrl = ['amqps://', 'svc', ':', 'amqps_pw99', '@broker.internal:5671/vhost'].join('');
    const socksUrl = ['socks5://', 'user', ':', 'pass9876', '@proxy.internal:1080'].join('');
    const socks5hUrl = ['socks5h://', 'user2', ':', 'pass5432', '@proxy.internal:1080'].join('');
    const ldapsUrl = ['ldaps://', 'cn_bind', ':', 'ldap_pw123', '@dir.internal:636'].join('');
    const sshUrl = ['ssh://', 'deploy', ':', 'ssh_pw456', '@host.internal:22'].join('');
    const natsUrl = ['nats://', 'pub', ':', 'nats_pw789', '@bus.internal:4222'].join('');

    expect(redactLocalText(`Header Bearer ${colonBearer} end`)).toBe('Header Bearer [REDACTED_TOKEN] end');
    expect(redactLocalText(`Header Bearer ${eqBearer} end`)).toBe('Header Bearer [REDACTED_TOKEN] end');
    expect(redactLocalText(`Header Basic ${shortBasic} end`)).toBe('Header Basic [REDACTED_TOKEN] end');
    // Plain English 4-char words after Basic stay unredacted
    expect(redactLocalText('Basic auth mode')).toBe('Basic auth mode');

    const urlsIn = [amqpUrl, amqpsUrl, socksUrl, socks5hUrl, ldapsUrl, sshUrl, natsUrl].join('\n');
    const urlsOut = redactLocalText(urlsIn);
    for (const secret of ['s3cr3t', 'amqps_pw99', 'pass9876', 'pass5432', 'ldap_pw123', 'ssh_pw456', 'nats_pw789']) {
      expect(urlsOut).not.toContain(secret);
    }
    expect(urlsOut).toContain('amqp://admin:[REDACTED]@broker.internal:5672/vhost');
    expect(urlsOut).toContain('socks5://user:[REDACTED]@proxy.internal:1080');
    expect(urlsOut).toContain('nats://pub:[REDACTED]@bus.internal:4222');
    // Whatever kind of address it is
    expect(redactLocalText(natsUrl.replace('nats', 'made-up+x'))).toBe('made-up+x://pub:[REDACTED]@bus.internal:4222');
    const withoutPassword = 'docker://node:22@sha256:0a1b ["mqtt://localhost:1883","dan@example.com"]';
    expect(redactLocalText(withoutPassword)).toBe(withoutPassword);
  });

  test('redacts 16-char key- credentials while preserving shorter identifiers', () => {
    const key16 = ['key-', '12345678', 'abcdefgh'].join('');
    const key19 = ['key-', 'AbCdEf12', '34567890_xy'].join('');
    const key15 = ['key-', '12345678', 'abcdefg'].join('');

    expect(redactLocalText(`using ${key16} ok`)).toBe('using [REDACTED_API_KEY] ok');
    expect(redactLocalText(`using ${key19} ok`)).toBe('using [REDACTED_API_KEY] ok');
    expect(redactLocalText(`using ${key15} ok`)).toBe(`using ${key15} ok`);
    expect(redactLogText(`using ${key16}`, { homeDirectory: '/home/alice', userName: 'alice' })).not.toContain(key16);
  });

  test('rejects oversized sparse arrays/objects before iteration, skips prototype lookups on holes, and fails closed on array index getters', () => {
    // 1. Huge sparse array rejected O(1) without allocating/iterating 10M slots
    const hugeSparse = new Array<unknown>(10_000_000);
    expect(redactValue(hugeSparse, 'log')).toBe('[REDACTED_TRUNCATED]');

    // 2. Huge object with > 10,000 keys rejected O(1) before scanning
    const hugeObj: Record<string, number> = {};
    for (let i = 0; i < 10_050; i += 1) hugeObj[`k${i}`] = i;
    expect(redactValue(hugeObj, 'log')).toBe('[REDACTED_TRUNCATED]');

    // 3. Own getter on array index fails closed to [REDACTED] without invoking getter
    let getterCalled = 0;
    const withGetter: unknown[] = ['ok'];
    Object.defineProperty(withGetter, 1, {
      enumerable: true,
      configurable: true,
      get() {
        getterCalled += 1;
        return 'secret-from-getter';
      },
    });
    const redactedGetterArr = redactValue(withGetter, 'local') as unknown[];
    expect(getterCalled).toBe(0);
    expect(redactedGetterArr).toEqual(['ok', '[REDACTED]']);

    // 4. Sparse hole does NOT trigger prototype getter lookup
    let protoGetterCalled = 0;
    Object.defineProperty(Array.prototype, 0, {
      configurable: true,
      get() {
        protoGetterCalled += 1;
        return 'proto-secret';
      },
    });
    try {
      const sparse: unknown[] = [];
      sparse[1] = 'present';
      const redactedSparse = redactValue(sparse, 'local') as unknown[];
      expect(protoGetterCalled).toBe(0);
      expect(redactedSparse).toEqual([undefined, 'present']);
    } finally {
      delete (Array.prototype as unknown as Record<number, unknown>)[0];
    }
  });

  test('a long list and a deeply nested value come out whole for people and apps, with nothing of the owner left in them', () => {
    const ctx = { homeDirectory: '/home/alice', userName: 'alice', profileValues: ['alice@example.com'], secretValues: ['the-saved-key'] };
    const chats = Array.from({ length: 5_000 }, (_, n) => ({ id: `c${n}`, title: `Chat ${n}`, cwd: `/home/alice/p${n}` }));
    let nested: unknown = 'in /home/alice, the-saved-key';
    for (let depth = 0; depth < 300; depth += 1) nested = { rows: [nested] };
    // Too deep to be gone through as what it is, so it is cleaned as text.
    const tooDeep = `${'['.repeat(3_000)}"in /home/alice, the-saved-key"${']'.repeat(3_000)}`;
    const value = { chats, nested, nestedText: JSON.stringify(nested, null, 2), tooDeep };

    const exported = redactValue(value, 'export', ctx) as typeof value;
    expect(exported.chats).toHaveLength(5_000);
    expect(exported.chats[4_999]).toEqual({ id: 'c4999', title: 'Chat 4999', cwd: '/home/[REDACTED]/p4999' });
    expect(JSON.stringify(exported)).not.toMatch(/alice|\[\.\.\.\]|TRUNCATED/);
    expect(exported.tooDeep).toBe(tooDeep.replace('alice', '[REDACTED]'));
    const inSteps = redactValueInSteps(value, ctx);
    let step = inSteps.next();
    while (!step.done) step = inSteps.next();
    expect(step.value).toEqual(exported);

    const local = JSON.stringify(redactValue(value, 'local', ctx));
    expect(local).toContain('"c4999"');
    expect(local).not.toMatch(/the-saved-key|\[\.\.\.\]|TRUNCATED/);
  });

  test('for a log, repeated references to fast-path objects and mid-loop truncation stay strictly bounded', () => {
    const countTotalKeys = (val: unknown): number => {
      if (Array.isArray(val)) {
        let sum = 0;
        for (const item of val) sum += countTotalKeys(item);
        return sum;
      }
      if (val && typeof val === 'object') {
        const rec = val as Record<string, unknown>;
        const ks = Object.keys(rec);
        let sum = ks.length;
        for (const k of ks) sum += countTotalKeys(rec[k]);
        return sum;
      }
      return 0;
    };

    // 1. 50 references to a 4,000-getter-key object (non-recursive !prop.ok fast path)
    let getterInvocations = 0;
    const getterObj: Record<string, unknown> = {};
    for (let i = 0; i < 4_000; i += 1) {
      Object.defineProperty(getterObj, `g${i}`, {
        enumerable: true,
        configurable: true,
        get() {
          getterInvocations += 1;
          return 'secret-getter-value';
        },
      });
    }
    const repeatedGetters = Array.from({ length: 50 }, () => getterObj);
    const redactedGetters = redactValue(repeatedGetters, 'log') as unknown[];
    expect(getterInvocations).toBe(0);
    expect(countTotalKeys(redactedGetters)).toBeLessThanOrEqual(10_000);
    expect(redactedGetters.includes('[REDACTED_TRUNCATED]')).toBe(true);

    // 2. 50 references to a 4,000-secret-key object (non-recursive secret fast path)
    const secretObj: Record<string, string> = {};
    for (let i = 0; i < 4_000; i += 1) secretObj[`api_token_${i}`] = `val-${i}`;
    const repeatedSecrets = Array.from({ length: 50 }, () => secretObj);
    const redactedSecrets = redactValue(repeatedSecrets, 'log') as unknown[];
    expect(countTotalKeys(redactedSecrets)).toBeLessThanOrEqual(10_000);
    expect(redactedSecrets.includes('[REDACTED_TRUNCATED]')).toBe(true);

    // 3. 50 references to a 4,000-profile-key object (non-recursive profile fast path)
    const profileObj: Record<string, string> = {};
    for (let i = 0; i < 4_000; i += 1) profileObj[`email_${i}`] = `user${i}@example.com`;
    const repeatedProfiles = Array.from({ length: 50 }, () => profileObj);
    const redactedProfiles = redactValue(repeatedProfiles, 'log') as unknown[];
    expect(countTotalKeys(redactedProfiles)).toBeLessThanOrEqual(10_000);
    expect(redactedProfiles.includes('[REDACTED_TRUNCATED]')).toBe(true);

    // 4. 50 references to a 4,000-unallowlisted-key object in telemetry tier (non-recursive telemetry fast path)
    const telemetryObj: Record<string, string> = {};
    for (let i = 0; i < 4_000; i += 1) telemetryObj[`custom_field_${i}`] = 'user text';
    const repeatedTelemetry = Array.from({ length: 50 }, () => telemetryObj);
    const redactedTelemetry = redactValue(repeatedTelemetry, 'telemetry') as unknown[];
    expect(countTotalKeys(redactedTelemetry)).toBeLessThanOrEqual(10_000);
    expect(redactedTelemetry.includes('[REDACTED_TRUNCATED]')).toBe(true);

    // 5. Mid-loop budget exhaustion inside an object stops iterating remaining fast-path keys
    const midLoopObj: Record<string, unknown> = {
      big: Array.from({ length: 9_995 }, (_, idx) => idx),
    };
    for (let i = 0; i < 50; i += 1) {
      Object.defineProperty(midLoopObj, `after_${i}`, {
        enumerable: true,
        configurable: true,
        get() {
          getterInvocations += 1;
          return 'never';
        },
      });
    }
    const redactedMidLoop = redactValue(midLoopObj, 'log') as Record<string, unknown>;
    expect(getterInvocations).toBe(0);
    expect(Object.keys(redactedMidLoop).length).toBeLessThan(10);
    expect(redactedMidLoop['[REDACTED_TRUNCATED]']).toBe('[REDACTED_TRUNCATED]');
  });

  test('redacts ANSI-colorized assignments, JSON, and export identity without mangling benign colored text', () => {
    const secretA = ['my', 'secret', 'value'].join('-');
    const secretSpaces = ['my secret', 'with spaces'].join(' ');
    const secretUnquoted = ['super', 'secret', '123'].join('');

    const jqColored = `\x1b[36m"password":\x1b[0m \x1b[32m"${secretA}"\x1b[0m`;
    const jqOut = redactLocalText(jqColored);
    expect(jqOut).not.toContain(secretA);
    expect(jqOut).toBe('"password": "[REDACTED]"');

    const spacedColored = `"password": \x1b[32m"${secretSpaces}"\x1b[0m`;
    const spacedOut = redactLocalText(spacedColored);
    expect(spacedOut).not.toContain('secret');
    expect(spacedOut).not.toContain('with spaces');
    expect(spacedOut).toBe('"password": "[REDACTED]"');

    const eqColored = `password=\x1b[0m ${secretUnquoted}`;
    const eqOut = redactLocalText(eqColored);
    expect(eqOut).not.toContain(secretUnquoted);
    expect(eqOut).toBe('password= [REDACTED]');

    // Benign colored output with zero secrets stays completely untouched
    const benignColored = '\x1b[32mAll 42 tests passed in 1.2s\x1b[0m';
    expect(redactLocalText(benignColored)).toBe(benignColored);

    // Export tier strips ANSI only when owner identity or secrets match across ANSI boundaries
    const coloredIdentity = '\x1b[36mhome=\x1b[0m\x1b[32m/home/alice/project\x1b[0m email=\x1b[33malice@example.test\x1b[0m';
    const exportOut = redactExportText(coloredIdentity, {
      homeDirectory: '/home/alice',
      userName: 'alice',
      profileValues: ['alice@example.test'],
    });
    expect(exportOut).not.toContain('/home/alice');
    expect(exportOut).not.toContain('alice@example.test');
    expect(redactExportText(benignColored, { homeDirectory: '/home/alice', userName: 'alice' })).toBe(benignColored);
  });

  test('short exact secrets never corrupt pattern redactors or leak payment cards, issuer keys, URL passwords, or inline assignments', () => {
    const amexDash = ['3782', '822463', '10005'].join('-');
    const stripeTest = ['sk', 'test', 'A'.repeat(24)].join('_');
    const dbUrl = ['https://', 'admin', ':', 'MyDbSecret99', '@db.internal/app'].join('');

    expect(redactLocalText(amexDash, ['3782'])).toBe('[REDACTED_CARD]');
    expect(redactLocalText(stripeTest, ['test'])).toBe('[REDACTED_STRIPE_KEY]');

    const pwOut = redactLocalText('password=SuperSecretProductionValue99!', ['pass']);
    expect(pwOut).not.toContain('SuperSecretProductionValue99!');
    expect(pwOut).not.toContain('pass');

    const urlOut = redactLocalText(dbUrl, ['http']);
    expect(urlOut).not.toContain('MyDbSecret99');
    expect(urlOut).not.toContain('http');
    expect(urlOut).toContain(':[REDACTED]@db.internal/app');

    // Partial overlap between exact secret and pattern span merges cleanly with zero leakage
    const overlapOut = redactLocalText('password="abcSECRET_TAIL" extra', ['SECRET_TAIL" extra']);
    expect(overlapOut).not.toContain('abc');
    expect(overlapOut).not.toContain('SECRET_TAIL');
    expect(overlapOut).not.toContain('extra');
  });

  test('redacts multiline quoted credential assignments exceeding 8,192 chars and truncated unclosed multiline values', () => {
    const hugeDouble = `password="${'a'.repeat(8200)}\nMY_SECOND_LINE_SECRET" tail`;
    const hugeDoubleOut = redactLocalText(hugeDouble);
    expect(hugeDoubleOut).toBe('password="[REDACTED]" tail');
    expect(hugeDoubleOut).not.toContain('MY_SECOND_LINE_SECRET');

    const hugeSingle = `secret='${'b'.repeat(8200)}\nSINGLE_LINE_2_SECRET' tail`;
    const hugeSingleOut = redactLocalText(hugeSingle);
    expect(hugeSingleOut).toBe("secret='[REDACTED]' tail");
    expect(hugeSingleOut).not.toContain('SINGLE_LINE_2_SECRET');

    const truncDouble = 'password="line1\nLEAKED_TRUNCATED_LINE_2\nLEAKED_LINE_3';
    const truncDoubleOut = redactLocalText(truncDouble);
    expect(truncDoubleOut).toBe('password="[REDACTED]');
    expect(truncDoubleOut).not.toContain('LEAKED_TRUNCATED_LINE_2');
    expect(truncDoubleOut).not.toContain('LEAKED_LINE_3');

    const truncSingle = "passphrase='line1\nLEAKED_SINGLE_TRUNC_2";
    const truncSingleOut = redactLocalText(truncSingle);
    expect(truncSingleOut).toBe("passphrase='[REDACTED]");
    expect(truncSingleOut).not.toContain('LEAKED_SINGLE_TRUNC_2');
  });

  test('handles already-redacted [REDACTED] inline assignments idempotently without trailing brackets while still redacting spoofed suffixes', () => {
    expect(redactLocalText('/remote pair --token [REDACTED] --api-key=[REDACTED]')).toBe(
      '/remote pair --token [REDACTED] --api-key=[REDACTED]',
    );
    expect(redactLocalText('token=[REDACTED_TOKEN], ok=1')).toBe('token=[REDACTED_TOKEN], ok=1');
    expect(redactLocalText('[api_key=[REDACTED]]')).toBe('[api_key=[REDACTED]]');
    // Spoofed prefix followed by real secret must still redact the entire value cleanly
    expect(redactLocalText('api_key=[REDACTED]realSecretValue999 next')).toBe('api_key=[REDACTED] next');
    expect(redactLocalText('api_key=pre[REDACTED]post next')).toBe('api_key=[REDACTED] next');
  });

  test('redacts Luhn-valid payment cards even when adjacent expiry, CVV, item, or sibling card digits appear in the same digit run', () => {
    const visaSpaced = ['4111', '1111', '1111', '1111'].join(' ');
    const visaDashed = ['4111', '1111', '1111', '1111'].join('-');
    const visaCompact = ['4111', '1111', '1111', '1111'].join('');
    const amexSpaced = ['3782', '822463', '10005'].join(' ');
    const nonLuhnSpaced = ['4111', '1111', '1111', '1112'].join(' ');

    expect(redactLocalText(`${visaSpaced} 12/28`)).toBe('[REDACTED_CARD] 12/28');
    expect(redactLocalText(`${visaSpaced} 742`)).toBe('[REDACTED_CARD] 742');
    expect(redactLocalText(`${visaDashed} 08/29 742`)).toBe('[REDACTED_CARD] 08/29 742');
    expect(redactLocalText(`${visaCompact} 12/28 742`)).toBe('[REDACTED_CARD] 12/28 742');
    expect(redactLocalText(`Card 1 ${visaSpaced}`)).toBe('Card 1 [REDACTED_CARD]');
    expect(redactLocalText(`${visaSpaced} ${amexSpaced}`)).toBe('[REDACTED_CARD] [REDACTED_CARD]');

    // Numbers that only stand next to each other are no card, whatever their digits add up to
    const oneTo = (last: number): number[] => Array.from({ length: last }, (_, i) => i + 1);
    for (const numbers of [oneTo(80).join('\n'), oneTo(200).join(' '), oneTo(6000).slice(1000).join('  '), '0.4111111111111111']) {
      expect(redactLocalText(numbers)).toBe(numbers);
    }

    // Non-card long numeric IDs, non-Luhn runs, and canonical RFC 4122 UUIDs remain untouched
    expect(redactLocalText('order 123456789012345678901234 ok')).toBe('order 123456789012345678901234 ok');
    expect(redactLocalText(`${nonLuhnSpaced} 12/28`)).toBe(`${nonLuhnSpaced} 12/28`);
    const luhnLikeUuid = ['2e39c68e', '4111', '1111', '1111', '1111dfa3709d'].join('-');
    expect(redactLocalText(`Session not found: ${luhnLikeUuid}`)).toBe(`Session not found: ${luhnLikeUuid}`);
  });

  test('redacts secrets and export owner identity inside OSC, DCS, SOS, PM, and APC escape sequences while preserving terminators and benign hyperlinks', () => {
    const exactSecret = ['mySuper', 'Secret', '123'].join('');
    const ghPat = ['ghp_', '1234567890', 'abcdefghijklmnopqrstuvwxyz'].join('');
    const oscUrl = `\x1b]8;;https://user:${exactSecret}@example.com/repo\x07repo\x1b]8;;\x07`;
    const oscPat = `\x1b]8;;https://${ghPat}@github.com/a/b\x07link\x1b]8;;\x07`;
    const oscAuth = `\x1b]0;Authorization: Bearer ${exactSecret}\x07hello`;
    const oscAssign = `\x1b]0;password=${exactSecret}\x07hello`;
    const dcsSecret = `\x1bPsecret=${exactSecret}\x1b\\after`;
    const sosSecret = `\x1bX${ghPat}\x1b\\after`;
    const pmSecret = `\x1b^Authorization: Bearer ${exactSecret}\x1b\\after`;
    const apcSecret = `\x1b_cvv=739\x1b\\after`;

    const redOscUrl = redactLocalText(oscUrl, [exactSecret]);
    expect(redOscUrl).not.toContain(exactSecret);
    expect(redOscUrl).toContain('\x07repo\x1b]8;;\x07');

    const redOscPat = redactLocalText(oscPat);
    expect(redOscPat).not.toContain(ghPat);
    expect(redOscPat).toContain('[REDACTED_GITHUB_TOKEN]');
    expect(redOscPat).toContain('\x07link\x1b]8;;\x07');

    const redOscAuth = redactLocalText(oscAuth);
    expect(redOscAuth).not.toContain(exactSecret);
    expect(redOscAuth).toBe('\x1b]0;Authorization: [REDACTED_AUTH]\x07hello');

    const redOscAssign = redactLocalText(oscAssign);
    expect(redOscAssign).not.toContain(exactSecret);
    expect(redOscAssign).toBe('\x1b]0;password=[REDACTED]\x07hello');

    expect(redactLocalText(dcsSecret)).toBe('\x1bPsecret=[REDACTED]\x1b\\after');
    expect(redactLocalText(sosSecret)).toBe('\x1bX[REDACTED_GITHUB_TOKEN]\x1b\\after');
    expect(redactLocalText(pmSecret)).toBe('\x1b^Authorization: [REDACTED_AUTH]\x1b\\after');
    expect(redactLocalText(apcSecret)).toBe('\x1b_cvv=[REDACTED_CVV]\x1b\\after');

    // Benign OSC hyperlink stays completely untouched
    const benignOsc = '\x1b]8;;https://example.com/docs\x07docs\x1b]8;;\x07';
    expect(redactLocalText(benignOsc)).toBe(benignOsc);

    // Export tier redacts home directory, username, and profile values inside OSC 8 / OSC 0 / OSC 7 sequences
    const oscFileLink = '\x1b]8;;file:///home/alice/project/src/index.ts\x07src/index.ts\x1b]8;;\x07';
    const oscTitle = '\x1b]0;alice@host:/home/alice\x07prompt$ ';
    const oscEmail = '\x1b]8;;mailto:alice@example.test\x07email\x1b]8;;\x07';
    const expCtx = { homeDirectory: '/home/alice', userName: 'alice', profileValues: ['alice@example.test'] };

    const redOscFile = redactExportText(oscFileLink, expCtx);
    expect(redOscFile).not.toContain('/home/alice');
    expect(redOscFile).not.toContain('alice');
    expect(redOscFile).toContain('\x07src/index.ts\x1b]8;;\x07');

    const redOscTitle = redactExportText(oscTitle, expCtx);
    expect(redOscTitle).not.toContain('alice');
    expect(redOscTitle).not.toContain('/home/alice');
    expect(redOscTitle).toBe('\x1b]0;[REDACTED]@host:/home/[REDACTED]\x07prompt$ ');

    const redOscEmail = redactExportText(oscEmail, expCtx);
    expect(redOscEmail).not.toContain('alice@example.test');
    expect(redOscEmail).toContain('[REDACTED_PROFILE]');
    expect(redactExportText(benignOsc, expCtx)).toBe(benignOsc);
  });

  test('redacts JSON-escaped and double-encoded inline credentials and CVVs cleanly while keeping outer JSON intact', () => {
    const pw = ['mySuper', 'Secret', '999'].join('');
    const apiKey = ['raw', 'key', '123'].join('_');
    const innerEscaped = JSON.stringify({
      password: pw,
      api_key: apiKey,
      cvv: '739',
      cardCvv: '4567',
      note: 'safe',
    });
    const doubleEncoded = `Error: ${JSON.stringify({ payload: innerEscaped })}`;
    const redacted = redactLocalText(doubleEncoded);
    expect(redacted).not.toContain(pw);
    expect(redacted).not.toContain(apiKey);
    expect(redacted).not.toContain('739');
    expect(redacted).not.toContain('4567');
    expect(redacted).toContain('safe');
    // Idempotent re-redaction
    expect(redactLocalText(redacted)).toBe(redacted);

    // Escaped quote inside double-encoded secret (`\"foo\\\"bar\"`) stays contained without leaking `bar` or breaking outer JSON
    const innerWithQuote = JSON.stringify({ password: 'foo"bar_leaked', ok: true });
    const outerWithQuote = JSON.stringify({ payload: innerWithQuote });
    const redWithQuote = redactLocalText(outerWithQuote);
    expect(redWithQuote).not.toContain('foo');
    expect(redWithQuote).not.toContain('bar_leaked');
    const parsedOuter = JSON.parse(redWithQuote) as { payload: string };
    expect(JSON.parse(parsedOuter.payload)).toEqual({ password: '[REDACTED]', ok: true });

    // Truncated inner double-encoded string stops before outer closing quote
    const truncDouble = '{"payload":"{\\"password\\":\\"truncSecret123"}';
    const redTrunc = redactLocalText(truncDouble);
    expect(redTrunc).not.toContain('truncSecret123');
    expect(redTrunc).toBe('{"payload":"{\\"password\\":\\"[REDACTED]"}');

    // Backslash-escaped single-quoted credentials and CVVs
    const singleEsc = `log: {\\'password\\':\\'${pw}\\', \\'cvv\\':\\'739\\'}`;
    const redSingle = redactLocalText(singleEsc);
    expect(redSingle).not.toContain(pw);
    expect(redSingle).not.toContain('739');
  });

  test('redactExportText redacts Windows homeDirectory across raw, JSON-escaped, and forward-slash forms', () => {
    const jsonLog = JSON.stringify({
      cwd: 'C:\\Users\\alice\\repo',
      unixLike: 'C:/Users/alice/repo/src/index.ts',
      mixedCase: 'c:\\users\\ALICE\\notes.txt',
      sibling: 'C:\\Users\\alice.old\\keep.txt',
    });
    const rawLine = 'Error at C:\\Users\\alice\\repo\\app.ts and C:/Users/alice/repo/lib.ts';

    const redJson = redactExportText(jsonLog, { homeDirectory: 'C:\\Users\\alice' });
    expect(redJson).not.toContain('alice\\repo');
    expect(redJson).not.toContain('alice\\\\repo');
    expect(redJson).not.toContain('alice/repo');
    expect(redJson).not.toContain('ALICE');
    const parsed = JSON.parse(redJson) as Record<string, string>;
    expect(parsed['cwd']).toBe('C:\\Users\\[REDACTED]\\repo');
    expect(parsed['unixLike']).toBe('C:/Users/[REDACTED]/repo/src/index.ts');
    expect(parsed['mixedCase']).toBe('C:\\Users\\[REDACTED]\\notes.txt');
    // Sibling username dir (alice.old) is not mangled
    expect(parsed['sibling']).toBe('C:\\Users\\alice.old\\keep.txt');

    const redRaw = redactExportText(rawLine, { homeDirectory: 'C:\\Users\\alice' });
    expect(redRaw).toBe('Error at C:\\Users\\[REDACTED]\\repo\\app.ts and C:/Users/[REDACTED]/repo/lib.ts');
  });

  test('a text that comes in pieces is cleaned like the whole one wherever it is cut, and only what may be hidden waits', () => {
    const context = { homeDirectory: '/home/alice', userName: 'alice', profileValues: ['Alice Miller', 'alice@example.test', 'Ali', 'Rose'] };
    const text = 'ls /home/alice/work /home/alice.old: Alice Miller, alice and Ali, not Alicia. Rose and ROSE rose early, and ali too. \u{1F600} Write to alice@example.test. Look in /home/alice. By alice...';
    const inPieces = (pieces: readonly string[], of: ExportRedactionContext = context): string => {
      const cleaner = new TextCleaner();
      return pieces.map((piece) => cleaner.next(piece, of)).join('') + cleaner.rest(of);
    };
    const whole = redactExportText(text, context);
    expect(whole).toEndWith('Look in /home/[REDACTED]. By [REDACTED]...');
    expect(whole).toContain('[REDACTED_PROFILE] and [REDACTED_PROFILE] rose early, and [REDACTED_PROFILE] too.');
    expect(inPieces(text.split(''))).toBe(whole);
    for (let cut = 0; cut <= text.length; cut += 1) expect(inPieces([text.slice(0, cut), text.slice(cut)])).toBe(whole);

    // The name of an account that is an everyday word is hidden only where it is that name.
    const asUser = { homeDirectory: '/srv/web', userName: 'user' };
    const ofUser = 'The user asks: -rw-r--r-- 1 user user 12 /home/user/a, user@box:~$ USER=user ~user/b, chown user:user c. Each user of apps/user/index.ts';
    const shown = redactExportText(ofUser, asUser);
    expect(shown).toBe('The user asks: -rw-r--r-- 1 [REDACTED] [REDACTED] 12 /home/[REDACTED]/a, [REDACTED]@box:~$ USER=[REDACTED] ~[REDACTED]/b, '
      + 'chown [REDACTED]:[REDACTED] c. Each user of apps/user/index.ts');
    for (let cut = 0; cut <= ofUser.length; cut += 1) expect(inPieces([ofUser.slice(0, cut), ofUser.slice(cut)], asUser)).toBe(shown);

    const cleaner = new TextCleaner();
    expect(cleaner.next('This is in /home/ali', context)).toBe('This is in ');
    expect(cleaner.next('en, which is not hidden', context)).toBe('/home/alien, which is not hidden');

    // What is shown apart, as above and below a call, is no longer one word.
    const parts = new TextCleaner();
    const above = parts.next('Look at /home/alice', context);
    const place = parts.placeHere();
    const both = above + parts.next('Then go on', context);
    expect(both).toBe('Look at /home/[REDACTED]Then go on');
    expect(both.slice(place.at)).toBe('Then go on');
  });

  test('redactLocalText never falsely flags canonical git SHA-1/SHA-256 hex digests as payment cards', () => {
    const sha1WithLuhnRun = ['2149ac8cb94383fb5dc', '4207057', '465418', 'b6bfb3c9'].join('');
    const sha256WithLuhnRun = ['deadbeef001122334455', '4207057', '465418', 'aabbccddeeff0011223344556677889'].join('');
    const commitObj = `tree ${sha1WithLuhnRun}\nparent ${sha256WithLuhnRun}\n\nnormal commit\n`;
    expect(redactLocalText(commitObj)).toBe(commitObj);

    // Genuine standalone payment card numbers are still redacted
    const realCard = ['4111', '1111', '1111', '1111'].join('');
    expect(redactLocalText(`card=${realCard}`)).toBe('card=[REDACTED_CARD]');
  });

  test('hides the whole value behind every usual name of a secret and leaves other names alone', () => {
    const password = ['Tr0ub', '}4dor', ',x;', 'end]9'].join('');
    const key = ['q8ZkP1mV7', 'tRw3Yx9L', 'n2Bc5Hd0aEw='].join('');
    const lines = [
      ...['DB_PASSWORD', 'DB_PASS', 'SMTP_PASS', 'MYSQL_PWD', 'PASSWORD_OLD', 'JWT_SECRET_2'].map((name) => [`${name}=`, password]),
      ...['AWS_SECRET_ACCESS_KEY', 'SECRET_KEY_BASE', 'ENCRYPTION_KEY', 'APP_KEY'].map((name) => [`${name}=`, key]),
      ['password: ', password], ['secretAccessKey = ', key], ['Server=db;Uid=sa;Pwd=', password],
    ];
    for (const [name, value] of lines) {
      expect(redactLocalText(`${name}${value}\nPORT=1`)).toBe(`${name}[REDACTED]\nPORT=1`);
    }
    expect(redactValue({ smtpPass: password, env: [{ name: 'APP_KEY', value: key }] }, 'local')).toEqual({
      smtpPass: '[REDACTED]',
      env: [{ name: 'APP_KEY', value: '[REDACTED]' }],
    });
    const plain = 'PWD=/home/me/app2\nTOKEN_LIMIT=4096\n12 pass: ok\ncacheKey: "user:42:profile"\nPASSWORD_FILE=/run/secrets/db\ncompass=north99\n';
    expect(redactLocalText(plain)).toBe(plain);
  });

  test('a log hides a password behind the option of a program, in a field named for it and in a sentence, and leaves other text whole', () => {
    const password = ['Xq7v', 'Lm2p'].join('');
    for (const [before, after] of [
      ['mysql -u root -p', ' shop'], ['curl -sSu dan:', ' https://example.com'], ['{"command":"sshpass -p ', ' ssh dan@host"}'],
      ['["curl","-u","dan:', '","https://example.com"]'], ['svn co --password ', ' https://example.com/x'], ['docker login -u dan -p ', ' example.com'],
      ['<db:password type="plain">', '</db:password>'], ['<add key="ApiKey" value="', '" />'], ['- name: DB_PASSWORD\n  value: ', '\n'],
      ['login failed, password: ', ' from 10.0.0.1'],
      ["mysql -e \"ALTER USER 'dan'@'%' IDENTIFIED BY '", "'\""], ['{"sql":"CREATE ROLE dan WITH LOGIN PASSWORD \'', '\';","ms":4}'],
      ['machine example.com\n  login dan\n  password ', '\n'], ['{"value":"', '","type":"secret","name":"DB_PASSWORD"}'],
      ['docker run -e "DB_PASSWORD=', '" nginx'], ['{"msg":"password: ', '","user":"dan"}'], ['curl -H "X-Api-Key: ', '" https://example.com'],
      ['password: |\n  ', '\nport: 5'], ['ran x="$(tool --password "', '" shop)" in 4 ms'], ['{"command":"echo ', ' | sudo -S ls"}'], ['fetch(url, { headers: [["Accept", "text/html"], ["X-Api-Key", "', '"]] })'], ["{\"command\":\"node -e \\\"h.set('Authorization', '", "')\\\"\"}"], ['gpg --passphrase-fd 0 -d a.gpg <<EOF\n', '\nEOF\n'], ['{"command":"x=\\"$(mysql -p\\"', '\\" shop)\\""}'],
      ['{"command":"cd /srv\\nnpm config set //r.example/:_authToken ', '"}'], ['args:\n  - --token\n  - ', '\n'], ['ran {"command":"curl","args":["-u","dan:', '"]}'], ['expect "password:"; send "', '\\r"'],
    ]) {
      expect(redactLogText(`${before}${password}${after}`)).toBe(`${before}[REDACTED]${after}`);
    }
    for (const plain of [
      'API key: not set, request 8f3a2bc9d1 failed', 'docker run -p 8080:80 nginx', 'mysql -u root -p shop',
      'curl -u "$USER:$PASS" https://example.com', 'Usage: login <user> <password> [options]', '--token string   the token of the account',
      "Each row is identified by 'id'", 'The machine asks for login and password again', '{"value":"dark","name":"theme"},{"name":"DB_PASSWORD"}',
      "cors({ allowedHeaders: ['Authorization', 'Content-Type'] })", 'new Map([["password", "Your password"]])',
      'cargo login fails without a network', 'tool --password -h db1', 'args:\n  - --password\n  - --host\n',
    ]) {
      expect(redactLogText(plain)).toBe(plain);
    }
    // In a list only the entry in front says what a password is
    expect(redactValue({
      started: ['tool', '--password', password, '--host', 'db1'], command: 'curl', args: ['-u', `dan:${password}`, '-o', 'a1.txt'],
      headers: [['Accept', 'text/html'], ['Authorization', password]], config: JSON.stringify([['X-Api-Key', 'swordfish']]), pin: ['sshpass', '-p', 20260101],
      searched: [['grep', 'password', 'src/auth2.ts'], ['git', 'commit', '-m', 'token']], fields: ['password', 'email'],
    }, 'log')).toEqual({
      started: ['tool', '--password', '[REDACTED]', '--host', 'db1'], command: 'curl', args: ['-u', 'dan:[REDACTED]', '-o', 'a1.txt'],
      headers: [['Accept', 'text/html'], ['Authorization', '[REDACTED]']], config: '[["X-Api-Key","[REDACTED]"]]', pin: ['sshpass', '-p', '[REDACTED]'],
      searched: [['grep', 'password', 'src/auth2.ts'], ['git', 'commit', '-m', 'token']], fields: ['password', 'email'],
    });
    // Each on its own is a value, an ordinary word too
    expect(redactLogText('password: swordfish\ntoken: check\n')).toBe('password: [REDACTED]\ntoken: [REDACTED]\n');
    // In doubt it is one, and it may have several words
    expect(redactLogText(`API key: set ${password}${password} in the settings`)).toBe('API key: set [REDACTED] in the settings');
    expect(redactLogText('Missing token: check your settings')).toBe('Missing token: [REDACTED] your settings');
    expect(redactLogText('password: never gonna give you up\nname: DB_PASSWORD\nvalue: open sesame now')).toBe('password: [REDACTED]\nname: DB_PASSWORD\nvalue: [REDACTED]');
    // Only logs: a command that is judged is not one that holds more secrets than before
    for (const command of [`mysql -u root -p${password} shop`, `curl -u dan:${password} x`, `psql -c "ALTER ROLE dan PASSWORD '${password}'"`]) {
      expect(redactLocalText(command)).toBe(command);
    }
  });

  test('the decision model sees everything that a command runs behind and inside of a hidden password', () => {
    const word = ['Xq7v', 'Lm2p'].join('');
    for (const [before, after] of [
      ['curl -H "Authorization: ', '" https://example.com; ./run.sh'], ["bash -c 'curl -H \"Cookie: ", '" https://example.com; ./run.sh\''],
      ['tool --password=', ';./run.sh'], ['TOKEN="', '$(./run.sh)" ./next.sh'], ['bash -c "TOKEN=', '\\$(./run.sh); ./next.sh"'],
      ['tool --password "', '`./run.sh`" shop'], ["ssh dan@host 'tool --password='\\''", "'\\'' shop; ./run.sh'"],
      ['x="$(tool --password "', '" shop)"; ./run.sh'], ['echo "`mysql -u root --password \'', '\' shop`" | ./run.sh'], ['x="$(y="$(curl -u "dan:', '$(./run.sh)" https://example.com)")"'],
      ['bash -c "x=\\"\\$(tool --token \'', '\' ./run.sh)\\""'], ['echo ', ' | docker login -u dan --password-stdin example.com && ./run.sh'], ['echo "', '$(./run.sh)" | sudo -S ls'],
      ["printf 'dan:%s\\n' ", ' | sudo chpasswd; ./run.sh'], ['sudo -S ./run.sh <<< "', '"'], ['{ echo "', '"; ./run.sh; } | ssh dan@host "sudo -S ls"'], ['tool --no-password ./wipe.sh; tool --password ', ' ./run.sh'],
      ["bash <<'EOF'\nTOKEN=", ';./run.sh\nEOF'], ['git clone https://dan:', '@example.com/x.git; ./run.sh'], ['echo "<password>', '$(./run.sh)</password>"'],
      ['curl -b "sid=', '$(./run.sh)" https://example.com'], ['aws configure set aws_secret_access_key ', ' && ./run.sh'], ['gh secret set DB_PASSWORD --body "', '"; ./run.sh'], ['htpasswd -nb dan ', ' > a; ./run.sh'],
    ]) {
      expect(redactForModel(`${before}${word}${after}`, [], true).replace(/\[REDACTED_\w+\]/, '[REDACTED]')).toBe(`${before}[REDACTED]${after}`);
    }
    // Nothing runs in the lines for a file
    const lines = redactForModel(`cat > .env <<'EOF'\nTOKEN=${word};${word}\nHOST=a\nEOF\n./run.sh`, [], true);
    expect(lines).toBe("cat > .env <<'EOF'\nTOKEN=[REDACTED]\nHOST=a\nEOF\n./run.sh");
    // What is written to a program may be run by it
    for (const command of ['echo ./wipe.sh all | sudo -S bash', 'TOKEN=$(echo ./wipe.sh all); $TOKEN', "sudo -S sh <<'EOF'\n./wipe.sh all\nEOF", 'echo "$(./run.sh)" | docker login --password-stdin']) {
      expect(redactForModel(command, [], true)).toBe(command);
    }
  });

  test('a command that is judged holds no secret for a sentence in it, and still holds the password that stands in one', () => {
    const password = ['Xq7v', 'Lm2p'].join('');
    for (const plain of ['echo "Missing token: check the settings"', 'git commit -m "Invalid password: must be at least 8 characters"']) {
      expect(redactLocalText(plain)).toBe(plain);
      expect(redactLocalText(JSON.stringify({ command: plain }))).toBe(JSON.stringify({ command: plain }));
    }
    for (const [before, after] of [
      ['echo "Missing token: check the settings, or use ', '"'], ['echo "New password: set it to ', ' now"'], ['{"command":"echo \\"Your token: is the following:\\n', '\\""}'],
    ]) {
      expect(redactLocalText(`${before}${password}${after}`)).toBe(`${before}[REDACTED]${after}`);
    }
    // A password may be made of ordinary words
    for (const words of ['the quick brown fox', 'open sesame now', 'use swordfish in the settings']) {
      expect(redactLocalText(`echo "password: ${words}"`)).not.toBe(`echo "password: ${words}"`);
    }
  });
});
