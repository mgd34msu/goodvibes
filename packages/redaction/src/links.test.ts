import { describe, expect, test } from 'bun:test';
import { dropLinkTracking, redactLink, redactLinksInText, sanitizeHistoryTitle, sanitizeHistoryUrl } from './index.ts';

const wrapNested = (leaf: string, hops: number): string => {
  let cur = leaf;
  for (let i = hops; i >= 1; i -= 1) {
    cur = `https://hop${i}.example.test/?next=${encodeURIComponent(cur)}`;
  }
  return cur;
};

describe('links for a model, a log or an event', () => {
  test('dropLinkTracking takes out the tracking parts and nothing else', () => {
    expect(dropLinkTracking('https://example.com/a?utm_source=mail&id=7&fbclid=Iw1&gclid=2#part')).toBe('https://example.com/a?id=7#part');
    expect(dropLinkTracking('https://example.com/?utm_medium=x')).toBe('https://example.com/');
    for (const url of [
      'https://us02web.zoom.us/j/123456?pwd=S0m3Pa55w0rd.1',
      'https://example.com/a%2fb?x=%20&&flag&y=b+c#?utm_source=1',
      'https://mega.example.com/file/aBcD1234#k9QzR7tLw2XvB5nYp8Ha3S',
    ]) {
      expect(dropLinkTracking(url)).toBe(url);
    }
  });

  test('redactLink keeps every part that is not tracking or sign-in data', () => {
    for (const url of [
      'https://docs.example.com/guide#installation',
      'https://app.example.com/#/projects/42?tab=open&state=closed',
      'https://app.example.com/#/projects/3fa85f64-5717-4562-b3fc-2c963f66afa6',
      'https://shop.example.com/search?keyword=lamp&author=Smith&zipcode=10001&page=2',
      'https://example.com/list?state=closed&code=1234&session=keynote&key=lamp&ids[]=1&flag&q=a%20b+c&t=1:30',
      'https://example.com/tagged/c%23/page;v=2?q=C%23+templates#:~:text=first%20words',
      'https://example.com/open?url=https%3A%2F%2Fexample.org%2Fa%3Fb%3D1%23top',
      'https://example.com/app;v1%23/reset/part-2',
      'https://example.com/users/alice@example.test',
      'https://example.com/search?q=issue+%2342',
    ]) {
      expect(redactLink(url)).toBe(url);
    }
    expect(redactLink('https://example.com/a?utm_source=mail&id=7')).toBe('https://example.com/a?id=7');
    expect(redactLink('javascript:alert(1)')).toBeNull();
    const apiKey = ['sk', 'proj', 'AbCdEf1234567890GhIjKlMnOp'].join('-');
    expect(redactLink(`https://docs.example.test/search?q=${apiKey}&page=2`)).toBe('https://docs.example.test/search?q=[REDACTED_API_KEY]&page=2');
    expect(redactLink('https://hooks.example.test/x/vault-value-98765?a=1', ['vault-value-98765'])).not.toContain('vault-value');
  });

  test('redactLink takes sign-in data out of every place of a link', () => {
    const cardSpaced = ['4111', '1111', '1111', '1111'].join('%20');
    const vectors: ReadonlyArray<readonly [string, readonly string[]]> = [
      ['https://us02web.zoom.us/j/123456?pwd=S0m3Pa55w0rd.1', ['S0m3Pa55w0rd']],
      ['https://mega.example.test/file/aBcD1234#k9QzR7tLw2XvB5nYp8Ha3S', ['k9QzR7tLw2XvB5nYp8Ha3S']],
      ['https://files.example.test/s/plan.pdf?rlkey=x9k2m4&dl=0', ['x9k2m4']],
      ['https://example.test/join?code=482913', ['482913']],
      ['https://s3.amazonaws.com/b/r.pdf?X-Amz-Signature=SYNTH_SIG', ['SYNTH_SIG']],
      ['https://example.test/auth/api_key%3Dsupersecret12345%23section', ['supersecret12345']],
      ['https://example.test/auth/Bearer%20secret_bearer_token_9999%23top', ['secret_bearer_token_9999']],
      [`https://example.test/pay/${cardSpaced}%23receipt`, ['4111']],
      ['https://example.test/a%3Bjsessionid=SYNTH_JSESS_99/view', ['SYNTH_JSESS_99']],
      ['https://example.test/app/items%253bjsessionid%253DSECRET_SESSION_999', ['SECRET_SESSION_999']],
      ['https://example.test/app/callback%253bcode%253DOAUTH_CODE_12345', ['OAUTH_CODE_12345']],
      [['https://proxy.example.test/fetch/custom://', 'admin', ':', 'synth_p1', '@internal.corp/cb'].join(''), ['synth_p1']],
      [['https://proxy.example.test/fetch/https://', 'admin', ':', 'synth_p2', '%40internal.corp/cb'].join(''), ['synth_p2']],
      [['https://proxy.example.test/fetch/custom://', 'admin', '%3A', 'synth_p3', '%40internal.corp/cb'].join(''), ['synth_p3']],
      [['https://proxy.example.test/connect/', 'admin', ':', 'synth_p4', '@internal.corp'].join(''), ['synth_p4']],
      [['https://proxy.example.test/connect/', 'admin', ':', 'synth_p5', '@[::1]:8080'].join(''), ['synth_p5']],
      [['https://example.test/?next=', 'user', ':', 'synth_p6', '@example.test/app'].join(''), ['synth_p6']],
      [['https://example.test/login?next=', 'https://', 'alice', ':', 'SuperSecretPass99', '@corp.example.test/path'].join(''), ['alice', 'SuperSecretPass99']],
      ['https://example.test/login?next=https%3A%2F%2Fcorp.example.test%2Fcb%3Ftoken%3DSYNTH_TOK_1%23access_token%3DSYNTH_TOK_2', ['SYNTH_TOK_1', 'SYNTH_TOK_2']],
      ['https://proxy.example.test/go/https%3A%2F%2Fapp.example.test%2Fcb%3Fcode%3DSYNTH_PATH_CODE', ['SYNTH_PATH_CODE']],
      ['https://sso.example.test/login?next=%2FMy%20Docs%2Fcb%3Fcode%3DSYNTH_RCODE%26sid%3DSYNTH_RSID', ['SYNTH_RCODE', 'SYNTH_RSID']],
      ['https://example.test/app?params=foo%3D1%26next%3D%2Fcb%3Fcode%3DSUPER_CODE%26view%3Dok', ['SUPER_CODE']],
      ['https://example.test/share?msg=Open+https%3A%2F%2Fapp.example.test%2Fcb%3Fname%3DJohn+Doe%26code%3DSUPER_CODE', ['SUPER_CODE']],
      ['https://idp.example.com/login?returnTo=%2Fapp%23code%3Da1b2c3d4e5f6a7b8', ['a1b2c3d4e5f6a7b8']],
      ['https://idp.example.com/login?next=%2Fapp%2Fpage%3Bjsessionid%3DSECRET_3%3Fok%3D1', ['SECRET_3']],
      ['https://idp.example.com/login?next=app%3Bjsessionid%3DSECRET_6', ['SECRET_6']],
      ['https://idp.example.com/login?returnTo=%23access_token%3DSECRET_H', ['SECRET_H']],
      ['https://idp.example.com/login?next=%3Fcode%3DSECRET_Q%26ok%3D1', ['SECRET_Q']],
      ['https://idp.example.com/login?next=%252Foauth%252Fcallback%253Fcode%253DSECRET_7%2526view%253Dhome', ['SECRET_7']],
      ['https://idp.example.com/login?next=%2Foauth%2Fcallback%3Fcode%3DSECRET_8%26note%3D100%', ['SECRET_8']],
      ['https://example.test/search?q=Bearer%20synth_bearer_secret_12345', ['synth_bearer_secret_12345']],
      ['https://example.test/search?q=password=synth_hunter2_secret', ['synth_hunter2_secret']],
      ['https://example.test/search?next=my+login%3Fcode%3DOAUTH_SECRET', ['OAUTH_SECRET']],
      ['https://example.test/search?q=hello+world%26sig%3Ddeadbeef1234', ['deadbeef1234']],
      ['https://example.test/search?q=hello+world%3Bsession%3Da1b2c3d4e5f6a7b8', ['a1b2c3d4e5f6a7b8']],
      ['https://example.test/search?q=my+page%23access_token%3DSECRET_FRAG', ['SECRET_FRAG']],
      ['https://app.example.test/#access_token=SYNTH_TOK_3&expires_in=3600', ['SYNTH_TOK_3']],
      ['https://app.example.test/#/callback?code=SYNTH_CODE_4&state=SYNTH_STATE_4', ['SYNTH_CODE_4', 'SYNTH_STATE_4']],
      ['https://app.example.test/?code=SYNTH_CODE_5&state=SYNTH_STATE_5', ['SYNTH_CODE_5', 'SYNTH_STATE_5']],
      ['https://app.example.test/start?sid=a1b2c3d4e5f6a7b8c9d0', ['a1b2c3d4e5f6a7b8c9d0']],
      ['https://router.example.test/?user=admin&pass=SYNTH_PW_7&pin=48291', ['SYNTH_PW_7', '48291']],
      ['https://app.example.test/tagged/c%23access_token=SYNTH_TOK_6/list', ['SYNTH_TOK_6']],
    ];
    for (const [rawUrl, forbidden] of vectors) {
      const clean = redactLink(rawUrl);
      expect(clean).not.toBeNull();
      for (const secret of forbidden) expect(clean!).not.toContain(secret);
    }

    // What stands around the sign-in data stays
    expect(redactLink('https://example.test/app;next=https%3A%2F%2Ftarget.example.test%2Fcb%3Fcode%3DSYNTH_MCODE%23part/dashboard'))
      .toBe('https://example.test/app;next=https%3A%2F%2Ftarget.example.test%2Fcb%23part/dashboard');
    expect(redactLink('https://idp.example.com/login?next=%2Foauth%2Fcallback%3Fcode%3DSECRET_1%26view%3Dhome')).toContain('view%3Dhome');
  });

  test('redactLink fails closed on links nested deeper than it looks', () => {
    // The leaf of the first group is a custom scheme with an encoded '@' in the place of its host
    const direct = ['myapp://', 'alice', '%3A', 'SuperSecretPass99', '%40example.com/ok'].join('');
    const doubled = ['myapp://', 'alice', '%253A', 'SuperSecretPass99', '%2540example.com/ok'].join('');
    const credsTarget = ['user', ':', 'supersecretpass', '@internal.example/p'].join('');
    const vectors: ReadonlyArray<readonly [string, number, readonly string[]]> = [
      ...[direct, `open ${direct}`, doubled].map((leaf) => [leaf, 4, ['alice', 'SuperSecretPass99']] as const),
      ...[`note ?safe=${credsTarget}`, `note ;safe=${credsTarget}`, `note &safe=${credsTarget}`, `safe=${credsTarget} trailing`]
        .map((leaf) => [leaf, 5, ['supersecretpass', 'internal.example']] as const),
      ['note ?safe=host.example/cb?code=oauth_code_12345', 5, ['oauth_code_12345']],
    ];
    for (const [leaf, hops, forbidden] of vectors) {
      const clean = redactLink(wrapNested(leaf, hops));
      expect(clean).toContain('REDACTED_NESTED_URL');
      for (const secret of forbidden) expect(clean!).not.toContain(secret);
    }
    const shallow = redactLink(wrapNested(direct, 3));
    expect(shallow).toContain('example.com');
    for (const secret of ['alice', 'SuperSecretPass99']) expect(shallow!).not.toContain(secret);
  });

  test('takes a user name and password out of addresses with one, two or mixed slashes, in links and in text', () => {
    const pw = 'SuperSecretPat99';
    const userPass = ['alice', ':', pw, '@'].join('');
    const passOnly = [':', pw, '@'].join('');
    const vectors: ReadonlyArray<string> = [
      `${passOnly}dev.azure.com/org/proj`,
      `${passOnly}redis.internal:6379`,
      `http:/${userPass}example.test/p?token=tok_secret`,
      `https:/${userPass}example.test/p?token=tok_secret`,
      `https:\\/${userPass}example.test/p`,
      `https:/\\${userPass}example.test/p`,
      `https:\\${userPass}example.test/p`,
      `https:\\\\${passOnly}example.test/p`,
      `https:${userPass}example.test/p`,
      `http:${passOnly}example.test/p`,
      `ftp:/${userPass}ftp.example.test/file`,
      `ftp:\\/${passOnly}ftp.example.test/file`,
      `ws:/${userPass}ws.example.test/sock`,
      `wss:/\\${passOnly}ws.example.test/sock`,
    ];
    for (const vec of vectors) {
      for (const clean of [
        redactLink(`https://outer.example.test/go?next=${encodeURIComponent(vec)}`),
        redactLink(`https://outer.example.test/go/${encodeURIComponent(vec)}/done`),
        redactLinksInText(vec),
        redactLinksInText(`Opened (${vec}) now`),
      ]) {
        expect(clean).not.toBeNull();
        expect(clean!).not.toContain(pw);
        expect(clean!).not.toContain('tok_secret');
      }
    }
    expect(redactLink(`https://outer.example.test/go/https:/${userPass}evil.test/p`)).not.toContain(pw);
    expect(redactLink(`https://outer.example.test/go/${passOnly}dev.azure.com/org`)).not.toContain(pw);
  });

  test('browser history: the site of a link, the form browsers store it in, and titles that are links', () => {
    expect(sanitizeHistoryUrl('https://alice:secret@Docs.example.com/guide?token=abc&page=2&utm_source=mail#top'))
      .toEqual({ url: 'https://docs.example.com/guide?page=2#top', domain: 'docs.example.com' });
    expect(sanitizeHistoryUrl('https://example.org')).toEqual({ url: 'https://example.org/', domain: 'example.org' });
    for (const url of ['chrome://settings', 'file:///etc/passwd', 'not a link']) expect(sanitizeHistoryUrl(url)).toBeNull();
    expect(sanitizeHistoryTitle('  ', 'app.example.test')).toBe('app.example.test');
    expect(sanitizeHistoryTitle('https://app.example.test/a?b=1&utm_source=mail', 'app.example.test')).toBe('https://app.example.test/a?b=1');
  });

  test('redactLinksInText keeps ordinary titles and cleans the links in them', () => {
    for (const text of [
      'Top #10 keyboards',
      'Why learn C#? 5 reasons',
      'AT&T; what now?',
      'Is a=b? #state',
      'docs.example.com/guide#keys',
      'Contact alice@example.com — https: enabled',
    ]) {
      expect(redactLinksInText(text)).toBe(text);
    }
    const cases: ReadonlyArray<readonly [string, string]> = [
      [['https://', 'alice', ':', 'synth_pw', '@app.example.test/oauth/callback?code=SYNTH_CODE&state=csrf123#part'].join(''), 'https://app.example.test/oauth/callback#part'],
      ['Check https://s3.amazonaws.com/b/doc.pdf?X-Amz-Signature=SYNTH_SIG#part', 'Check https://s3.amazonaws.com/b/doc.pdf#part'],
      ['Open vscode://auth/callback?code=SYNTH_CODE&state=SYNTH_STATE#part', 'Open vscode://auth/callback#part'],
      [['user', ':', 'synth_pw', '@example.test/dashboard'].join(''), 'example.test/dashboard'],
      [['see //', 'admin', ':', 'synth_pw', '@internal.example.test/dash'].join(''), 'see //internal.example.test/dash'],
      ['cb localhost:3000/callback?code=SYNTH_CODE&state=SYNTH_STATE#part', 'cb localhost:3000/callback#part'],
      ['intranet/auth?code=SYNTH_CODE&sid=SYNTH_SID', 'intranet/auth'],
      ['Redirect intranet/auth?code=SYNTH_CODE&sid=SYNTH_SID', 'Redirect intranet/auth'],
      ['Open https://app.example.test/cb?name=John Doe&code=SYNTH_CODE#part', 'Open https://app.example.test/cb?name=John%20Doe#part'],
      [['ftp://', 'admin', ':', 'synth_pw', '@files.example.test/dir?sig=SYNTH_SIG#part'].join(''), 'ftp://files.example.test/dir#part'],
      [['admin', ':', 'synth_pw', '@[::1]:8080/cb?code=SYNTH_CODE#access_token=xyz'].join(''), '[::1]:8080/cb'],
    ];
    for (const [text, clean] of cases) expect(redactLinksInText(text)).toBe(clean);

    const long = `? ${'a.'.repeat(8190)}a`;
    const startedAt = performance.now();
    expect(redactLinksInText(long)).toHaveLength(long.length);
    expect(performance.now() - startedAt).toBeLessThan(150);
  });
});
