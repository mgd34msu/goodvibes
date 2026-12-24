import { describe, expect, test } from 'bun:test';
import { redactLocalText, StreamingSecretScrubber } from './index.ts';

function feedChunks(
  scrubber: StreamingSecretScrubber,
  chunks: readonly string[],
): { readonly emittedChunks: readonly string[]; readonly full: string } {
  const emittedChunks: string[] = [];
  for (const chunk of chunks) {
    emittedChunks.push(scrubber.push(chunk));
  }
  const tail = scrubber.flush();
  emittedChunks.push(tail);
  return { emittedChunks, full: emittedChunks.join('') };
}

function splitIntoChunks(text: string, chunkSize: number): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += chunkSize) {
    chunks.push(text.slice(i, i + chunkSize));
  }
  return chunks;
}

describe('StreamingSecretScrubber', () => {
  test('redacts exact registered secrets split across 2, 3, and 1-char-at-a-time chunks with zero raw character leakage', () => {
    const secret = ['my', 'custom', 'vault', 'secret', '987654321'].join('-');
    const text = `Prefix before ${secret} and suffix after.`;

    // 2 chunks split right through the middle of the secret
    {
      const cut = text.indexOf(secret) + 9;
      const scrubber = new StreamingSecretScrubber({ secretValues: [secret] });
      const c1 = scrubber.push(text.slice(0, cut));
      expect(c1).toBe('Prefix before ');
      expect(c1).not.toContain(secret.slice(0, 4));
      const c2 = scrubber.push(text.slice(cut));
      const tail = scrubber.flush();
      const full = c1 + c2 + tail;
      expect(full).toBe('Prefix before [REDACTED] and suffix after.');
      expect(full).not.toContain(secret);
    }

    // Something else comes in between, wherever the cut is: the rest never follows in the clear
    for (const held of [secret, ['sk', 'proj', 'Ab3'.repeat(14)].join('-'), ['-----BEGIN ', `PRIVATE KEY-----\n${'Q'.repeat(64)}`].join('')]) {
      for (let cut = 1; cut < held.length; cut += 1) {
        const scrubber = new StreamingSecretScrubber({ secretValues: [secret] });
        const full = scrubber.push(held.slice(0, cut)) + scrubber.release() + scrubber.push(held.slice(cut)) + scrubber.flush();
        expect(full).toContain('[REDACTED');
        expect(full).not.toContain(held.slice(0, 8));
        expect(full).not.toContain(held.slice(-8));
      }
    }

    // 3 chunks splitting the secret into 3 pieces
    {
      const idx = text.indexOf(secret);
      const chunks = [
        text.slice(0, idx + 5),
        text.slice(idx + 5, idx + 17),
        text.slice(idx + 17),
      ];
      const scrubber = new StreamingSecretScrubber({ secretValues: [secret] });
      const { emittedChunks, full } = feedChunks(scrubber, chunks);
      for (const piece of emittedChunks) {
        expect(piece).not.toContain(secret.slice(0, 5));
        expect(piece).not.toContain(secret.slice(5, 17));
        expect(piece).not.toContain(secret.slice(17));
      }
      expect(full).toBe('Prefix before [REDACTED] and suffix after.');
    }

    // 1 character at a time
    {
      const scrubber = new StreamingSecretScrubber({ secretValues: [secret] });
      const { emittedChunks, full } = feedChunks(scrubber, splitIntoChunks(text, 1));
      const running = emittedChunks.join('');
      expect(running).toBe('Prefix before [REDACTED] and suffix after.');
      expect(full).not.toContain(secret);
      // Verify no intermediate emitted chunk ever leaked any character of the secret
      let accumulated = '';
      for (let i = 0; i < text.length; i += 1) {
        accumulated += emittedChunks[i] ?? '';
        expect(accumulated).not.toContain(secret.slice(0, 4));
      }
    }
  });

  test('handles overlapping prefix secrets, repeated secrets, and adjacent secrets cleanly', () => {
    const shortSecret = ['shared', 'prefix', '1234'].join('-');
    const longSecret = `${shortSecret}-extended-9999`;
    const otherSecret = ['second', 'secret', 'alpha'].join('-');

    // Longer secret sharing prefix with shorter secret must not leak trailing `-extended-9999`
    {
      const scrubber = new StreamingSecretScrubber({ secretValues: [shortSecret, longSecret] });
      const c1 = scrubber.push(`val=${shortSecret}`);
      expect(c1).toBe('val=');
      const c2 = scrubber.push('-extended-9999 done');
      const tail = scrubber.flush();
      expect(c1 + c2 + tail).toBe('val=[REDACTED] done');
    }

    // Repeated periodic secret (`ababab`) and adjacent distinct secrets 1 char at a time
    {
      const periodic = 'ababab';
      const scrubber = new StreamingSecretScrubber({ secretValues: [periodic, otherSecret] });
      const input = `start ${periodic}${periodic}${otherSecret}${otherSecret} end`;
      const { full } = feedChunks(scrubber, splitIntoChunks(input, 1));
      expect(full).toBe('start [REDACTED][REDACTED][REDACTED][REDACTED] end');
    }

    // Partial match that turns out to be benign prose flushes intact without dropping characters
    {
      const secret = ['super', 'secret', 'token'].join('-');
      const scrubber = new StreamingSecretScrubber({ secretValues: [secret] });
      const input = 'super-sec is not a secret, super-secret-tok neither.';
      const { full } = feedChunks(scrubber, splitIntoChunks(input, 3));
      expect(full).toBe(input);
    }
  });

  test('redacts split issuer tokens (ghp_, sk-, AKIA, JWT, PEM, Luhn card, URL creds, inline assignments, auth headers) across arbitrary chunk boundaries', () => {
    const ghToken = ['ghp_', 'a'.repeat(36)].join('');
    const skToken = ['sk-ant-', 'b'.repeat(28)].join('');
    const awsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const jwt = ['eyJ', 'hbGciOiJIUzI1NiJ9', '.eyJ', 'zdWIiOiIxMjM0NTY3ODkwIn0', '.', 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join('');
    const pem = [
      ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' '),
      'MIIEowIBAAKCAQEA0123456789abcdefghijklmnopqrstuvwxyz',
      'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/==',
      ['-----END', 'RSA PRIVATE KEY-----'].join(' '),
    ].join('\n');
    const card = ['4111', '1111', '1111', '1111'].join('-');
    const urlSecret = 'ultraSecretUrlPass777';
    const urlWithCreds = ['https://', 'alice', ':', urlSecret, '@db.example.test/app'].join('');
    const bearerSecret = 'deadbeefcafebabe9988';
    const assignSecret = 'inlineSuperSecret42';
    const authHeaderSecret = 'topSecretHeaderVal99';
    const telegramToken = ['123456789', ':AA', 'z'.repeat(33)].join('');

    const cases: ReadonlyArray<{
      readonly name: string;
      readonly input: string;
      readonly forbidden: readonly string[];
      readonly expectedMarker: string;
    }> = [
      {
        name: 'GitHub ghp_ token',
        input: `GitHub PAT ${ghToken} ok`,
        forbidden: ['ghp_', 'aaaaaaaa'],
        expectedMarker: '[REDACTED_GITHUB_TOKEN]',
      },
      {
        name: 'GitHub ghp_ after token: assignment',
        input: `GitHub token: ${ghToken} ok`,
        forbidden: ['ghp_', 'aaaaaaaa'],
        expectedMarker: 'GitHub token: [REDACTED] ok',
      },
      {
        name: 'Telegram bot token',
        input: `Bot ${telegramToken} ready`,
        forbidden: [':AA', 'zzzzzzzz'],
        expectedMarker: '[REDACTED_TELEGRAM_TOKEN]',
      },
      {
        name: 'Anthropic sk-ant- key',
        input: `API key ${skToken} ready`,
        forbidden: ['sk-ant-', 'bbbbbbbb'],
        expectedMarker: '[REDACTED_API_KEY]',
      },
      {
        name: 'AWS AKIA key',
        input: `AWS=${awsKey}!`,
        forbidden: ['AKIA', 'IOSFODNN7EXAMPLE'],
        expectedMarker: '[REDACTED_AWS_KEY]',
      },
      {
        name: 'JWT token',
        input: `jwt=${jwt} done`,
        forbidden: ['eyJhbGci', 'zdWIiOiI', 'SflKxwRJSMe'],
        expectedMarker: '[REDACTED_JWT]',
      },
      {
        name: 'PEM private key',
        input: `Before ${pem} After`,
        forbidden: ['MIIEowIBAAKCAQEA', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'],
        expectedMarker: '[REDACTED_PRIVATE_KEY]',
      },
      {
        name: 'Luhn Visa payment card',
        input: `Card number ${card} charged`,
        forbidden: ['4111-1111', '1111-1111'],
        expectedMarker: '[REDACTED_CARD]',
      },
      {
        name: 'URL embedded password',
        input: `Connect to ${urlWithCreds} now`,
        forbidden: [urlSecret, 'ultraSecret', 'Pass777'],
        expectedMarker: ['https://', 'alice:[REDACTED]', '@db.example.test/app'].join(''),
      },
      {
        name: 'Bearer auth token',
        input: `Use Bearer ${bearerSecret} for API`,
        forbidden: [bearerSecret, 'deadbeef', 'cafebabe'],
        expectedMarker: 'Bearer [REDACTED_TOKEN]',
      },
      {
        name: 'Inline password assignment',
        input: `db_password="${assignSecret}" next`,
        forbidden: [assignSecret, 'inlineSuper', 'Secret42'],
        expectedMarker: 'db_password="[REDACTED]"',
      },
      {
        name: 'Authorization header',
        input: `Authorization: ${authHeaderSecret}\nBody text`,
        forbidden: [authHeaderSecret, 'topSecretHeader'],
        expectedMarker: 'Authorization: [REDACTED_AUTH]\nBody text',
      },
    ];

    for (const tc of cases) {
      // Test 1-char-at-a-time AND 5-char chunks AND 2-chunk mid-secret split
      for (const size of [1, 5, Math.max(2, Math.floor(tc.input.length / 2))]) {
        const scrubber = new StreamingSecretScrubber();
        const { emittedChunks, full } = feedChunks(scrubber, splitIntoChunks(tc.input, size));
        expect(full, `${tc.name} (size=${size})`).toContain(tc.expectedMarker);
        for (const bad of tc.forbidden) {
          expect(full, `${tc.name} full leaked ${bad} (size=${size})`).not.toContain(bad);
          for (const chunk of emittedChunks) {
            expect(chunk, `${tc.name} chunk leaked ${bad} (size=${size})`).not.toContain(bad);
          }
        }
      }
    }
  });

  test('streams normal non-secret prose immediately without stalling and preserves 100% of benign text and unicode surrogate pairs', () => {
    const scrubber = new StreamingSecretScrubber({ secretValues: ['very-secret-vault-key-0001'] });

    // Ordinary prose tokens must flush immediately on push() with zero holdback
    expect(scrubber.push('Hello ')).toBe('Hello ');
    expect(scrubber.push('world! ')).toBe('world! ');
    expect(scrubber.push('The build passed ')).toBe('The build passed ');
    expect(scrubber.push('in 2026 ')).toBe('in 2026 ');
    expect(scrubber.push('with TAIL_TOKEN')).toBe('with TAIL_TOKEN');
    expect(scrubber.flush()).toBe('');

    // UTF-16 surrogate pair split across two chunks must never be torn apart
    const emoji = '🔒';
    expect(emoji.length).toBe(2);
    const unicodeScrubber = new StreamingSecretScrubber();
    const first = unicodeScrubber.push(`Lock ${emoji[0]!}`);
    expect(first).toBe('Lock ');
    const second = unicodeScrubber.push(`${emoji[1]!} ok`);
    expect(second).toBe('🔒 ok');
    expect(unicodeScrubber.flush()).toBe('');

    // Multi-paragraph benign prose with numbers, URLs with ports, and PEM public certificates matches redactLocalText identically
    const benign = [
      'Deployed service on https://localhost:8080/health in 2026.',
      'Order count: 123456 items processed, latency 42ms.',
      'Public cert header: -----BEGIN CERTIFICATE-----\nMIIB...cert\n-----END CERTIFICATE-----',
      'Ask monkey about they/them keys in high-throughput pipelines. 🚀',
    ].join('\n');
    const benignScrubber = new StreamingSecretScrubber();
    const { full } = feedChunks(benignScrubber, splitIntoChunks(benign, 7));
    expect(full).toBe(redactLocalText(benign));
    expect(full).toBe(benign);
  });

  test('handles oversized PEM keys and oversized tokens with bounded holdback without leaking', () => {
    const hugePemBody = 'A'.repeat(20_000);
    const hugePem = [
      'Intro ',
      ['-----BEGIN', 'EC PRIVATE KEY-----'].join(' '),
      '\n',
      hugePemBody,
      '\n',
      ['-----END', 'EC PRIVATE KEY-----'].join(' '),
      ' Outro',
    ].join('');
    const pemScrubber = new StreamingSecretScrubber({ maxHoldbackChars: 128 });
    const pemRes = feedChunks(pemScrubber, splitIntoChunks(hugePem, 100));
    expect(pemRes.full).toBe('Intro [REDACTED_PRIVATE_KEY] Outro');

    const hugeSk = ['sk-proj-', 'x'.repeat(2_000)].join('');
    const skScrubber = new StreamingSecretScrubber({ maxHoldbackChars: 128 });
    const skRes = feedChunks(skScrubber, splitIntoChunks(`Key: ${hugeSk} end`, 37));
    expect(skRes.full).toBe('Key: [REDACTED_API_KEY] end');
    expect(skRes.full).not.toContain('xxxx');
  });

  test('redacts ANSI-colorized JSON, await_ws_value ANSI escapes, and split single-token URL credentials across chunks', () => {
    // 1. ANSI escape immediately after oversized whitespace gap in await_ws_value (whole + split ANSI)
    const afterWsSecret = ['super', 'secret', 'after', 'ws'].join('_');
    for (const tailChunks of [
      [`\x1b[0m ${afterWsSecret}\n`],
      ['  \x1b[3', `2m ${afterWsSecret}\n`],
      [`\x1b[32m"${afterWsSecret} with spaces"\x1b[0m\n`],
    ]) {
      const scrubber = new StreamingSecretScrubber();
      const { full, emittedChunks } = feedChunks(scrubber, ['secret=' + ' '.repeat(4_200), ...tailChunks]);
      expect(full).not.toContain(afterWsSecret);
      expect(full).toContain('[REDACTED]');
      for (const chunk of emittedChunks) {
        expect(chunk).not.toContain(afterWsSecret);
      }
    }

    // 2. Colorized JSON (`jq -C` / `rich` / `bat`) streamed across arbitrary chunk sizes
    const jqSecret = ['my', 'colorized', 'secret', 'val'].join('-');
    const jqColored = `\x1b[36m"password":\x1b[0m \x1b[32m"${jqSecret}"\x1b[0m\n`;
    for (const size of [1, 4, 11]) {
      const scrubber = new StreamingSecretScrubber();
      const { full, emittedChunks } = feedChunks(scrubber, splitIntoChunks(jqColored, size));
      expect(full, `jq size=${size}`).not.toContain(jqSecret);
      expect(full, `jq size=${size}`).toContain('[REDACTED]');
      for (const chunk of emittedChunks) {
        expect(chunk, `jq chunk size=${size}`).not.toContain(jqSecret);
      }
    }

    // 3. Single-token URL credentials split right after `@` and at every 1-char boundary
    const urlTok = ['tok', '12345', '67890'].join('');
    const exactSplitScrubber = new StreamingSecretScrubber();
    const { full: exactFull, emittedChunks: exactChunks } = feedChunks(exactSplitScrubber, [
      `https://${urlTok}@`,
      'example.com/path',
    ]);
    expect(exactFull).toBe('https://[REDACTED]@example.com/path');
    expect(exactFull).not.toContain(urlTok);
    for (const chunk of exactChunks) {
      expect(chunk).not.toContain(urlTok);
    }

    const redisTok = ['red', 'secret', '99887766'].join('');
    const redisUrl = `redis://${redisTok}@cache.internal:6379/0`;
    for (const size of [1, 5, redisUrl.indexOf('@') + 1]) {
      const scrubber = new StreamingSecretScrubber();
      const { full, emittedChunks } = feedChunks(scrubber, splitIntoChunks(redisUrl, size));
      expect(full, `redis size=${size}`).toBe('redis://[REDACTED]@cache.internal:6379/0');
      for (const chunk of emittedChunks) {
        expect(chunk, `redis chunk size=${size}`).not.toContain(redisTok);
      }
    }

    // 4. Oversized single-token URL credential ending at `@` switches to bounded holdback cleanly
    const hugeUrlTok = ['pat', 'x'.repeat(250)].join('_');
    const hugeUrlScrubber = new StreamingSecretScrubber({ maxHoldbackChars: 128 });
    const hugeUrlRes = feedChunks(hugeUrlScrubber, [`https://${hugeUrlTok}@`, 'github.com/org/repo.git']);
    expect(hugeUrlRes.full).toBe('https://[REDACTED]@github.com/org/repo.git');
    expect(hugeUrlRes.full).not.toContain('xxxxx');
  });

  test('ANSI escape padding never evicts lookbehind or held secret prefixes across chunks', () => {
    const ansiPad = '\x1b[38;2;200;200;200m'.repeat(15); // 285 raw bytes, 0 visible chars

    const assignRes = feedChunks(new StreamingSecretScrubber(), [
      `password${ansiPad}`,
      '=MyAnsiBypassSecret123',
    ]);
    expect(assignRes.full).not.toContain('MyAnsiBypassSecret123');
    expect(assignRes.full).toContain('[REDACTED]');

    const bearerRes = feedChunks(new StreamingSecretScrubber(), [
      `Bearer ${ansiPad}`,
      'MyAnsiBearerSecret999',
    ]);
    expect(bearerRes.full).not.toContain('MyAnsiBearerSecret999');

    const urlRes = feedChunks(new StreamingSecretScrubber(), [
      `https://user:${ansiPad}`,
      'MyAnsiUrlPass999@host.internal/app',
    ]);
    expect(urlRes.full).not.toContain('MyAnsiUrlPass999');

    const tgSuffix = `:AA${'z'.repeat(33)}`;
    const tgRes = feedChunks(new StreamingSecretScrubber(), [
      `123456789${ansiPad}`,
      tgSuffix,
    ]);
    expect(tgRes.full).not.toContain(tgSuffix);
    expect(tgRes.full).toContain('[REDACTED_TELEGRAM_TOKEN]');

    // ANSI padding exceeding maxHoldbackChars inside a held issuer prefix must not evict `sk-`
    const skTail = `proj-${'q'.repeat(24)}`;
    const overflowAnsiRes = feedChunks(new StreamingSecretScrubber({ maxHoldbackChars: 128 }), [
      `sk-${'\x1b[0m'.repeat(64)}`,
      skTail,
    ]);
    expect(overflowAnsiRes.full).not.toContain(skTail);
    expect(overflowAnsiRes.full).toContain('[REDACTED_API_KEY]');
  });

  test('multiline quoted credential assignments never exit early on embedded Cookie, Authorization, or PEM headers', () => {
    const cookieRes = feedChunks(new StreamingSecretScrubber(), [
      'password="line1\nLEAKED_LINE_2_SECRET\nCookie: foo=bar',
      '\nLEAKED_LINE_4_SECRET" after',
    ]);
    expect(cookieRes.full).not.toContain('LEAKED_LINE_2_SECRET');
    expect(cookieRes.full).not.toContain('LEAKED_LINE_4_SECRET');
    expect(cookieRes.full).toBe('password="[REDACTED]" after');

    const authRes = feedChunks(new StreamingSecretScrubber(), [
      'password="line1\nLEAKED_AUTH_2\nAuthorization: Bearer tok12345',
      '\nLEAKED_AUTH_4" done',
    ]);
    expect(authRes.full).not.toContain('LEAKED_AUTH_2');
    expect(authRes.full).not.toContain('LEAKED_AUTH_4');
    expect(authRes.full).toBe('password="[REDACTED]" done');

    const pemBegin = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');
    const pemEnd = ['-----END ', 'PRIVATE KEY-----'].join('');

    const pemMultiRes = feedChunks(new StreamingSecretScrubber(), [
      `password="line1\nLEAKED_PEM_2\n${pemBegin}`,
      `\nMIIEowIBAAKCAQEA\n${pemEnd}\nLEAKED_PEM_4" end`,
    ]);
    expect(pemMultiRes.full).not.toContain('LEAKED_PEM_2');
    expect(pemMultiRes.full).not.toContain('MIIEowIBAAKCAQEA');
    expect(pemMultiRes.full).not.toContain('LEAKED_PEM_4');
    expect(pemMultiRes.full).toBe('password="[REDACTED]" end');

    // Single-chunk closed quoted assignment containing a full PEM block
    const pemSingleRes = feedChunks(new StreamingSecretScrubber(), [
      `password="line1\n${pemBegin}\nMIIEowIBAAKCAQEA\n${pemEnd}\nLEAKED_SINGLE_TAIL" ok`,
    ]);
    expect(pemSingleRes.full).not.toContain('LEAKED_SINGLE_TAIL');
    expect(pemSingleRes.full).toBe('password="[REDACTED]" ok');

    // Oversized quoted assignment (> maxHoldbackChars) with embedded Cookie & PEM transitions to quoted swallow
    const oversizedQuotedRes = feedChunks(new StreamingSecretScrubber({ maxHoldbackChars: 128 }), [
      `password="${'x'.repeat(200)}\nCookie: a=b\n${pemBegin}\nbody\n${pemEnd}`,
      '\nLEAKED_OVERFLOW_TAIL" fin',
    ]);
    expect(oversizedQuotedRes.full).not.toContain('LEAKED_OVERFLOW_TAIL');
    expect(oversizedQuotedRes.full).toBe('password="[REDACTED]" fin');

    // Standalone PEM and Cookie headers AFTER a closed quoted assignment still redact normally
    const afterClosedRes = feedChunks(new StreamingSecretScrubber(), [
      `password="first"\n${pemBegin}\nSECOND_SECRET\n${pemEnd}\nCookie: sid=THIRD_SECRET\nok`,
    ]);
    expect(afterClosedRes.full).not.toContain('first');
    expect(afterClosedRes.full).not.toContain('SECOND_SECRET');
    expect(afterClosedRes.full).not.toContain('THIRD_SECRET');
    expect(afterClosedRes.full).toContain('[REDACTED_PRIVATE_KEY]');
    expect(afterClosedRes.full).toContain('ok');
  });

  test('oversized pre-delimiter whitespace gaps still redact Authorization, Cookie, and CVV tails', () => {
    const authGapRes = feedChunks(new StreamingSecretScrubber(), [
      `Authorization${' '.repeat(4200)}`,
      ': CustomScheme MY_SUPER_SECRET_VALUE\n',
    ]);
    expect(authGapRes.full).not.toContain('MY_SUPER_SECRET_VALUE');
    expect(authGapRes.full).not.toContain('CustomScheme');

    const proxyAuthGapRes = feedChunks(new StreamingSecretScrubber(), [
      `Proxy-Authorization${' '.repeat(4200)}`,
      ': Digest username="a", response="MY_DIGEST_SECRET"\n',
    ]);
    expect(proxyAuthGapRes.full).not.toContain('MY_DIGEST_SECRET');

    const cookieGapRes = feedChunks(new StreamingSecretScrubber(), [
      `Cookie${' '.repeat(4200)}`,
      ': a=1; session_id=MY_COOKIE_SECRET_999\n',
    ]);
    expect(cookieGapRes.full).not.toContain('MY_COOKIE_SECRET_999');

    const setCookieGapRes = feedChunks(new StreamingSecretScrubber(), [
      `Set-Cookie${' '.repeat(4200)}`,
      ': sid=MY_SET_COOKIE_SECRET; HttpOnly\n',
    ]);
    expect(setCookieGapRes.full).not.toContain('MY_SET_COOKIE_SECRET');

    const cvvMidGapRes = feedChunks(new StreamingSecretScrubber(), [
      `cvv${' '.repeat(300)}`,
      '=789',
    ]);
    expect(cvvMidGapRes.full).not.toContain('789');
    expect(cvvMidGapRes.full).toContain('[REDACTED_CVV]');

    const cvvLargeGapRes = feedChunks(new StreamingSecretScrubber(), [
      `cvv${' '.repeat(4200)}`,
      '=789',
    ]);
    expect(cvvLargeGapRes.full).not.toContain('789');
    expect(cvvLargeGapRes.full).toContain('[REDACTED_CVV]');

    const camelCvvMidGapRes = feedChunks(new StreamingSecretScrubber(), [
      `cardCvv${' '.repeat(300)}`,
      '=4567',
    ]);
    expect(camelCvvMidGapRes.full).not.toContain('4567');
    expect(camelCvvMidGapRes.full).toContain('[REDACTED_CVV]');

    const camelCvvLargeGapRes = feedChunks(new StreamingSecretScrubber(), [
      `cardCvv${' '.repeat(4200)}`,
      '=4567',
    ]);
    expect(camelCvvLargeGapRes.full).not.toContain('4567');
    expect(camelCvvLargeGapRes.full).toContain('[REDACTED_CVV]');
  });

  test('redacts secrets inside streaming OSC/DCS/SOS/PM/APC escape sequences including chunk splits, overflow, and whitespace-wait', () => {
    const exactSecret = ['mySuper', 'Secret', '123'].join('');
    const ghPat = ['ghp_', '1234567890', 'abcdefghijklmnopqrstuvwxyz'].join('');
    const oscUrl = `\x1b]8;;https://user:${exactSecret}@example.com/repo\x07repo\x1b]8;;\x07`;
    const oscPat = `\x1b]8;;https://${ghPat}@github.com/a/b\x07link\x1b]8;;\x07`;
    const dcsPay = `\x1bPpassword=${exactSecret}\x1b\\ok`;

    for (const size of [1, 7, 19]) {
      const r1 = feedChunks(new StreamingSecretScrubber({ secretValues: [exactSecret] }), splitIntoChunks(oscUrl, size));
      expect(r1.full, `oscUrl size=${size}`).not.toContain(exactSecret);
      expect(r1.full, `oscUrl size=${size}`).toContain('\x07repo\x1b]8;;\x07');

      const r2 = feedChunks(new StreamingSecretScrubber(), splitIntoChunks(oscPat, size));
      expect(r2.full, `oscPat size=${size}`).not.toContain(ghPat);
      expect(r2.full, `oscPat size=${size}`).toContain('[REDACTED_GITHUB_TOKEN]');

      const r3 = feedChunks(new StreamingSecretScrubber(), splitIntoChunks(dcsPay, size));
      expect(r3.full, `dcsPay size=${size}`).not.toContain(exactSecret);
      expect(r3.full, `dcsPay size=${size}`).toContain('ok');
    }

    // Oversized incomplete OSC exceeding maxHoldbackChars still redacts secrets inside its payload without leaking
    const longOsc = `\x1b]8;;https://example.com/${'a'.repeat(160)}?token=${ghPat}\x07link\x1b]8;;\x07`;
    const longOscRes = feedChunks(new StreamingSecretScrubber({ maxHoldbackChars: 128 }), splitIntoChunks(longOsc, 40));
    expect(longOscRes.full).not.toContain(ghPat);
    expect(longOscRes.full).toContain('[REDACTED');
    expect(longOscRes.full).toContain('\x07link\x1b]8;;\x07');

    // Payload-bearing OSC hidden inside an oversized await_ws_value gap must never leak
    const wsOscRes = feedChunks(new StreamingSecretScrubber({ maxHoldbackChars: 128 }), [
      `secret=${' '.repeat(200)}`,
      `\x1b]8;;https://user:${exactSecret}@example.com\x07 `,
      'afterSecret999\n',
    ]);
    expect(wsOscRes.full).not.toContain(exactSecret);
    expect(wsOscRes.full).not.toContain('afterSecret999');
  });

  test('holds back and redacts streaming payment cards preceded by non-card numbers separated by space or hyphen', () => {
    const cardHead = ['4532', '0151', '1283'].join(' ');
    const cardTail = ' 0366';

    const dateScrubber = new StreamingSecretScrubber();
    const c1 = dateScrubber.push(`2026-04-12 ${cardHead}`);
    expect(c1).toBe('2026-04-12 ');
    expect(c1).not.toContain('4532');
    const c2 = dateScrubber.push(cardTail);
    const tail = dateScrubber.flush();
    expect(c1 + c2 + tail).toBe('2026-04-12 [REDACTED_CARD]');

    const dashedFull = `Order 98765-${['4532', '0151', '1283', '0366'].join('-')} paid`;
    for (const size of [1, 6, 17]) {
      const { full, emittedChunks } = feedChunks(new StreamingSecretScrubber(), splitIntoChunks(dashedFull, size));
      expect(full, `dashed size=${size}`).toBe('Order 98765-[REDACTED_CARD] paid');
      for (const piece of emittedChunks) {
        expect(piece, `dashed chunk leaked size=${size}`).not.toContain('4532');
        expect(piece, `dashed chunk leaked size=${size}`).not.toContain('0366');
      }
    }
  });

  test('redacts overlapping registered exact secrets even when S2.length <= S1.length', () => {
    const s1 = ['secret', 'alpha', '123456'].join('_'); // len 19
    const s2 = ['56', 'my', 'password', '999'].join('_'); // len 18 <= 19
    expect(s2.length).toBeLessThanOrEqual(s1.length);

    const scrubber = new StreamingSecretScrubber({ secretValues: [s1, s2] });
    const c1 = scrubber.push(s1);
    expect(c1).toBe('');
    const c2 = scrubber.push('_my_password_999 done');
    const tail = scrubber.flush();
    const full = c1 + c2 + tail;
    expect(full).toBe('[REDACTED] done');
    expect(full).not.toContain('my_password_999');
    expect(full).not.toContain('secret_alpha');

    // Equal-length overlap and 1-char-at-a-time streaming
    const eq1 = ['token', 'first', 'abcd'].join('_'); // len 16
    const eq2 = ['abcd', 'second', '9999'].join('_'); // len 16
    const fullText = `pre ${eq1}_second_9999 post`;
    for (const size of [1, 5, eq1.length + 4]) {
      const res = feedChunks(new StreamingSecretScrubber({ secretValues: [eq1, eq2] }), splitIntoChunks(fullText, size));
      expect(res.full, `eq overlap size=${size}`).toBe('pre [REDACTED] post');
      expect(res.full).not.toContain('second_9999');
    }
  });

  test('chunk split immediately after : or = following >256 chars of pre-delimiter whitespace still redacts the value', () => {
    const secretVal = ['MY', 'PADDED', 'SECRET', 'VALUE'].join('_');

    for (const gapLen of [260, 4200]) {
      const pwRes = feedChunks(new StreamingSecretScrubber(), [
        `password${' '.repeat(gapLen)}=`,
        `${secretVal}\n`,
      ]);
      expect(pwRes.full, `password gap=${gapLen}`).not.toContain(secretVal);
      expect(pwRes.full, `password gap=${gapLen}`).toContain('[REDACTED]');

      const authRes = feedChunks(new StreamingSecretScrubber(), [
        `Authorization${' '.repeat(gapLen)}:`,
        ` CustomScheme ${secretVal}\n`,
      ]);
      expect(authRes.full, `Authorization gap=${gapLen}`).not.toContain(secretVal);
      expect(authRes.full, `Authorization gap=${gapLen}`).not.toContain('CustomScheme');

      const authWithOneSpaceRes = feedChunks(new StreamingSecretScrubber(), [
        `Authorization${' '.repeat(gapLen)}: `,
        `CustomScheme ${secretVal}\n`,
      ]);
      expect(authWithOneSpaceRes.full, `Authorization+space gap=${gapLen}`).not.toContain(secretVal);

      const cookieRes = feedChunks(new StreamingSecretScrubber(), [
        `Cookie${' '.repeat(gapLen)}:`,
        ` sid=${secretVal}\n`,
      ]);
      expect(cookieRes.full, `Cookie gap=${gapLen}`).not.toContain(secretVal);

      const cvvRes = feedChunks(new StreamingSecretScrubber(), [
        `cvv${' '.repeat(gapLen)}=`,
        '789',
      ]);
      expect(cvvRes.full, `cvv gap=${gapLen}`).not.toContain('789');
      expect(cvvRes.full, `cvv gap=${gapLen}`).toContain('[REDACTED_CVV]');

      const camelCvvRes = feedChunks(new StreamingSecretScrubber(), [
        `cardCvv${' '.repeat(gapLen)}=`,
        '4567',
      ]);
      expect(camelCvvRes.full, `cardCvv gap=${gapLen}`).not.toContain('4567');
      expect(camelCvvRes.full, `cardCvv gap=${gapLen}`).toContain('[REDACTED_CVV]');
    }
  });

  test('redacts streaming JSON-escaped and double-encoded inline credentials and CVVs across arbitrary chunk splits and holdback overflow', () => {
    const pw = ['mySuper', 'Secret', '999'].join('');
    const apiKey = ['raw', 'key', '123'].join('_');
    const doubleEncoded = `Error: ${JSON.stringify({
      payload: JSON.stringify({
        password: pw,
        api_key: apiKey,
        cvv: '739',
        cardCvv: '4567',
        ok: true,
      }),
    })}`;

    for (const size of [1, 3, 11]) {
      const { full, emittedChunks } = feedChunks(new StreamingSecretScrubber(), splitIntoChunks(doubleEncoded, size));
      expect(full, `doubleEncoded size=${size}`).not.toContain(pw);
      expect(full, `doubleEncoded size=${size}`).not.toContain(apiKey);
      expect(full, `doubleEncoded size=${size}`).not.toContain('739');
      expect(full, `doubleEncoded size=${size}`).not.toContain('4567');
      expect(full, `doubleEncoded size=${size}`).toContain('ok');
      for (const piece of emittedChunks) {
        expect(piece).not.toContain(pw.slice(0, 5));
        expect(piece).not.toContain(apiKey.slice(0, 5));
      }
    }

    // Oversized JSON-escaped quoted credential value (> maxHoldbackChars) with inner escaped quote `\\\"` transitions cleanly to escaped_quoted swallow
    const hugeInner = JSON.stringify({
      password: `${'z'.repeat(200)}"LEAKED_AFTER_INNER_QUOTE`,
      after: 'visible_tail',
    });
    const hugeOuter = JSON.stringify({ payload: hugeInner });
    const hugeRes = feedChunks(new StreamingSecretScrubber({ maxHoldbackChars: 128 }), splitIntoChunks(hugeOuter, 31));
    expect(hugeRes.full).not.toContain('zzzzz');
    expect(hugeRes.full).not.toContain('LEAKED_AFTER_INNER_QUOTE');
    expect(hugeRes.full).toContain('visible_tail');
  });

  test('redacts single-token URL credentials across chunk boundaries before holdback-triggering host chars and on overflow', () => {
    const pat = ['my', 'secret', 'pat', '9876543210'].join('_');
    // Chunks split right after `@` before host chars that trigger partial-prefix / card holdback (`g`, `e`, `s`, `k`, `2`-`6`)
    for (const host of ['github.com/org/repo', 'gitlab.com/org/repo', 'example.com/a', 's3.amazonaws.com/b', 'k8s.io/c', '42.example.org/d']) {
      const { full, emittedChunks } = feedChunks(new StreamingSecretScrubber(), [
        `git clone https://${pat}@`,
        host[0]!,
        `${host.slice(1)}\n`,
      ]);
      expect(full, `host=${host}`).not.toContain(pat);
      expect(full, `host=${host}`).toBe(`git clone https://[REDACTED]@${host}\n`);
      for (const piece of emittedChunks) {
        expect(piece).not.toContain(pat);
      }
    }

    // Stream ending right after single host char still redacts on flush
    const eofRes = feedChunks(new StreamingSecretScrubber(), [`https://${pat}@`, 'g']);
    expect(eofRes.full).toBe('https://[REDACTED]@g');
    expect(eofRes.full).not.toContain(pat);

    // Oversized single-token URL userinfo followed immediately by an issuer token triggering holdback overflow
    const longUserinfo = ['tok', 'a'.repeat(180)].join('_');
    const trailingGh = ['ghp', 'B'.repeat(40)].join('_');
    const overflowRes = feedChunks(
      new StreamingSecretScrubber({ maxHoldbackChars: 128 }),
      [`https://${longUserinfo}@`, trailingGh, ' done'],
    );
    expect(overflowRes.full).not.toContain('aaaaaaaa');
    expect(overflowRes.full).not.toContain('BBBBBBBB');
    expect(overflowRes.full).toContain('https://[REDACTED]@');
    expect(overflowRes.full).toContain(' done');
  });

  test('preserves cross-chunk pattern redaction when a registered exact secret overlaps a keyword, URL scheme, or header prefix', () => {
    // Registered exact secret `"pass"` overlapping `"password="`
    const pwRes = feedChunks(new StreamingSecretScrubber({ secretValues: ['pass'] }), ['password', '=MyRealSecret99 ']);
    expect(pwRes.full).toBe(redactLocalText('password=MyRealSecret99 ', ['pass']));
    expect(pwRes.full).not.toContain('MyRealSecret99');

    // Registered exact secret `"http"` overlapping `"https://user:secret@host"` and single-token URL
    const urlRes = feedChunks(
      new StreamingSecretScrubber({ secretValues: ['http'] }),
      ['https://user:', 'TopSecretPw88@example.com '],
    );
    expect(urlRes.full).toBe(redactLocalText('https://user:TopSecretPw88@example.com ', ['http']));
    expect(urlRes.full).not.toContain('TopSecretPw88');

    // Registered exact secret `"Bear"` overlapping `"Bearer <token>"`
    const bearerTok = ['tok', 'BearerVal99887766'].join('_');
    const bearerRes = feedChunks(
      new StreamingSecretScrubber({ secretValues: ['Bear'] }),
      ['Bearer', ` ${bearerTok} `],
    );
    expect(bearerRes.full).not.toContain(bearerTok);
    expect(bearerRes.full).toContain('[REDACTED_TOKEN]');

    // Registered exact secret `"Auth"` / `"Cook"` overlapping Authorization / Cookie headers
    const authRes = feedChunks(
      new StreamingSecretScrubber({ secretValues: ['Auth'] }),
      ['Authorization', ': SecretHeaderVal123', ' extra\n'],
    );
    expect(authRes.full).not.toContain('SecretHeaderVal123');
    expect(authRes.full).not.toContain('extra');
    expect(authRes.full).toContain('[REDACTED_AUTH]');

    const cookRes = feedChunks(
      new StreamingSecretScrubber({ secretValues: ['Cook'] }),
      ['Cookie', ': session=SecretCookieVal456', '; theme=dark\n'],
    );
    expect(cookRes.full).not.toContain('SecretCookieVal456');
    expect(cookRes.full).toContain('[REDACTED_COOKIE]');

    // Benign colored text after an exact-secret-redacted lookbehind preserves ANSI color codes
    const colorRes = feedChunks(
      new StreamingSecretScrubber({ secretValues: ['pass'] }),
      ['pass', '\x1b[32mhello\x1b[0m'],
    );
    expect(colorRes.full).toBe('[REDACTED]\x1b[32mhello\x1b[0m');
  });

  test('enterWhitespaceWait scrubs payload-bearing ANSI escapes and carries incomplete ANSI tails without leaking', () => {
    const ghTok = ['ghp', 'A'.repeat(36)].join('_');
    const completeRes = feedChunks(
      new StreamingSecretScrubber({ maxHoldbackChars: 64 }),
      [`password=${' '.repeat(80)}\x1b]0;${ghTok}\x07${' '.repeat(80)}`, 'realpass99\n'],
    );
    expect(completeRes.full).not.toContain(ghTok);
    expect(completeRes.full).not.toContain('realpass99');
    expect(completeRes.full).toContain('[REDACTED_GITHUB_TOKEN]');

    // Incomplete OSC sequence trailing at whitespace-wait overflow must be held in swallowAnsiCarry
    const partialTok = ['ghp', 'B'.repeat(36)].join('_');
    const splitOscRes = feedChunks(
      new StreamingSecretScrubber({ maxHoldbackChars: 64 }),
      [
        `password=${' '.repeat(70)}\x1b]0;${partialTok.slice(0, 16)}`,
        `${partialTok.slice(16)}\x07 realpass77\n`,
      ],
    );
    expect(splitOscRes.full).not.toContain(partialTok);
    expect(splitOscRes.full).not.toContain(partialTok.slice(0, 16));
    expect(splitOscRes.full).not.toContain('realpass77');
    expect(splitOscRes.full).toContain('[REDACTED_GITHUB_TOKEN]');

    // Unclosed OSC at EOF after whitespace-wait overflow must never leak on flush()
    const unclosedRes = feedChunks(
      new StreamingSecretScrubber({ maxHoldbackChars: 64 }),
      [`password=${' '.repeat(70)}\x1b]0;${partialTok.slice(0, 20)}`],
    );
    expect(unclosedRes.full).not.toContain('BBBBBBBB');
  });

  test('redacts oversized issuer tokens and Bearer/unquoted secrets with split trailing ANSI escapes at holdback overflow', () => {
    const issuerCases: ReadonlyArray<readonly [string, string]> = [
      ['ghp', 'Z'.repeat(220)],
      ['github_pat', 'Y'.repeat(220)],
      ['glpat', 'X'.repeat(220)],
      ['xoxb', 'W'.repeat(220)],
      ['sk_live', 'V'.repeat(220)],
      ['sk-proj', 'U'.repeat(220)],
      ['key', 'T'.repeat(220)],
    ];
    for (const [prefix, body] of issuerCases) {
      const sep = prefix === 'glpat' || prefix === 'xoxb' || prefix === 'sk-proj' || prefix === 'key' ? '-' : '_';
      const token = `${prefix}${sep}${body}`;
      // Split CSI color code `\x1b[31` + `;1m` + extra secret suffix across holdback overflow
      const { full, emittedChunks } = feedChunks(
        new StreamingSecretScrubber({ maxHoldbackChars: 128 }),
        [`${token}\x1b[31`, `;1m${body.slice(0, 32)} end`],
      );
      expect(full, `prefix=${prefix}`).not.toContain(body.slice(0, 12));
      expect(full, `prefix=${prefix}`).toContain('[REDACTED_');
      expect(full, `prefix=${prefix}`).toContain(' end');
      for (const piece of emittedChunks) {
        expect(piece, `chunk leak prefix=${prefix}`).not.toContain(body.slice(0, 12));
      }
    }

    // Sibling: oversized Bearer token with split CSI `\x1b[31` + `;1m` must not prematurely exit swallow mode on `;`
    const bearerBody = 'Q'.repeat(220);
    const bearerTail = 'R'.repeat(40);
    const bearerRes = feedChunks(
      new StreamingSecretScrubber({ maxHoldbackChars: 128 }),
      [`Bearer ${bearerBody}\x1b[31`, `;1m${bearerTail} after`],
    );
    expect(bearerRes.full).not.toContain('QQQQQQ');
    expect(bearerRes.full).not.toContain('RRRRRR');
    expect(bearerRes.full).toBe('[REDACTED_TOKEN] after'.replace('[REDACTED_TOKEN]', 'Bearer [REDACTED_TOKEN]'));
  });

  test('line-swallow mode preserves split-chunk ANSI ST (ESC \\\\) terminators across 1-byte chunks without leaking or over-swallowing', () => {
    const longHeaderVal = 'S'.repeat(200);
    const payload = `\x1b]0;Authorization: Basic ${longHeaderVal}\x1b\\SAFE_AFTER_ST`;
    // 1-byte chunks guarantee `\x1b` and `\\` arrive in separate chunks while in line-swallow mode
    const oneByteChunks = [...payload];
    const res = feedChunks(new StreamingSecretScrubber({ maxHoldbackChars: 64 }), oneByteChunks);
    expect(res.full).not.toContain('SSSSSS');
    expect(res.full).toContain('[REDACTED_AUTH]');
    expect(res.full).toContain('\x1b\\SAFE_AFTER_ST');
  });
});
