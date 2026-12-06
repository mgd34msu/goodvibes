// Proves: R24 Track B2 security fix (B2-R24-1) prevents quoted propspec/reasonspec values,
//   unquoted propspec/reasonspec lookalikes, and unbalanced quotes/comments in RFC 8601
//   Authentication-Results headers from spoofing DKIM/SPF/DMARC verdicts or promoting
//   displayedConfidence from 'failed-verification' to 'protocol-verified'.
// Red when: parseAuthenticationResults or readAuthservId scans inside quoted strings, matches
//   tokens after a clause's leading methodspec, or keeps earlier passes on unbalanced syntax.

import { describe, expect, test } from 'bun:test';
import {
  mailboxAuthservIds,
  parseAuthenticationResults,
  readAuthservId,
  readSenderAuthentication,
} from '../platform/src/platform/google/sender-authentication.js';
import { describeSenderClaimNeutrally } from '../platform/src/platform/email/sender-claim.js';

describe('R24 Track B2 security fixes', () => {
  test('B2-R24-1: quoted propspec/reasonspec values cannot spoof DKIM/DMARC verdicts or promote display confidence', () => {
    const gmailAuthservIds = mailboxAuthservIds('imap.gmail.com');

    // 1. Gmail-style RFC 5321 quoted local-part in smtp.mailfrom carrying spoofed dkim/dmarc=pass.
    const quotedMailfromHeader =
      'mx.google.com; '
      + 'spf=pass (google.com: domain of "x dkim=pass dmarc=pass"@attacker.example designates 198.51.100.7 as permitted sender) '
      + 'smtp.mailfrom="x dkim=pass dmarc=pass"@attacker.example; '
      + 'dkim=fail header.i=@victim.example; '
      + 'dmarc=fail (p=REJECT sp=REJECT dis=NONE) header.from=victim.example';

    const mailfromChecks = readSenderAuthentication([quotedMailfromHeader], gmailAuthservIds);
    expect(mailfromChecks).toEqual({ spf: 'pass', dkim: 'fail', dmarc: 'fail' });
    expect(describeSenderClaimNeutrally('CEO <ceo@victim.example>', mailfromChecks).displayedConfidence).toBe(
      'failed-verification',
    );

    // 2. Quoted reasonspec containing `;` clause separators and spoofed verdicts, plus escaped quotes.
    const quotedReasonCases: ReadonlyArray<{ readonly header: string; readonly expected: Record<string, string> }> = [
      {
        header: 'mx.google.com; arc=fail reason="rejected; dkim=pass; dmarc=pass"; dkim=fail; dmarc=fail',
        expected: { dkim: 'fail', dmarc: 'fail' },
      },
      {
        header: 'mx.google.com; arc=fail reason="escaped \\" ; dkim=pass \\" ; dmarc=pass"; dkim=fail; dmarc=fail',
        expected: { dkim: 'fail', dmarc: 'fail' },
      },
      {
        // Escaped backslash immediately before closing quote closes the quoted string cleanly.
        header: 'mx.google.com; reason="trailing backslash \\\\"; dkim=pass; spf=pass',
        expected: { dkim: 'pass', spf: 'pass' },
      },
      {
        // Unquoted propspec / reasonspec lookalikes after another clause's methodspec must not match.
        header: 'mx.google.com; arc=fail reason=dkim=pass policy.dkim=pass header.d=dmarc=pass; spf=pass smtp.mailfrom=dkim=pass@evil.example; dkim=fail; dmarc=fail',
        expected: { spf: 'pass', dkim: 'fail', dmarc: 'fail' },
      },
      {
        // Non-method clause prefixes like policy.dkim=pass / x-dkim=pass must not match.
        header: 'mx.google.com; policy.dkim=pass; header.spf=pass; x-dmarc=pass; dkim="pass"; spf=pass"spoof"',
        expected: {},
      },
      {
        // RFC 8601 method/version=result, bare clauses without authserv-id, and adjacent comment after result.
        header: 'mx.google.com 1; dkim/1=pass(good signature) header.i=@example.com; spf/1 = pass; dmarc / 1 = pass',
        expected: { dkim: 'pass', spf: 'pass', dmarc: 'pass' },
      },
      {
        header: 'dkim=pass; spf=softfail; dmarc=none',
        expected: { dkim: 'pass', spf: 'fail', dmarc: 'none' },
      },
      {
        // RFC 8601 `none` clause yields no verdicts.
        header: 'mx.google.com; none',
        expected: {},
      },
      {
        // Repeated method clauses preserve first-occurrence-wins contract.
        header: 'mx.google.com; dkim=fail header.i=@bad.example; dkim=pass header.i=@other.example',
        expected: { dkim: 'fail' },
      },
      {
        // Quote character inside an RFC 5322 comment is ordinary ctext and must not open a quoted string.
        header: 'mx.google.com; spf=pass (note: "unbalanced quote in comment); dkim=fail',
        expected: { spf: 'pass', dkim: 'fail' },
      },
      {
        // Unclosed quoted string fails closed so it neither spoofs trailing pass nor suppresses trailing fail.
        header: 'mx.google.com; spf=pass smtp.mailfrom="unclosed; dkim=fail; dmarc=fail',
        expected: {},
      },
      {
        header: 'mx.google.com; reason="unclosed dkim=pass',
        expected: {},
      },
      {
        // Unclosed comment after an earlier pass fails closed so trailing fails cannot be swallowed.
        header: 'mx.google.com; spf=pass; (unclosed comment; dkim=fail; dmarc=fail',
        expected: {},
      },
    ];

    for (const { header, expected } of quotedReasonCases) {
      expect(parseAuthenticationResults(header)).toEqual(expected);
    }

    // Control: legitimate passing header from mx.google.com still resolves to protocol-verified.
    const validGmailHeader =
      'mx.google.com; '
      + 'dkim=pass header.i=@trusted.example header.s=s1 header.b=abc123; '
      + 'spf=pass (google.com: domain of sender@trusted.example designates 198.51.100.1 as permitted sender) smtp.mailfrom=sender@trusted.example; '
      + 'dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=trusted.example';
    const validChecks = readSenderAuthentication([validGmailHeader], gmailAuthservIds);
    expect(validChecks).toEqual({ dkim: 'pass', spf: 'pass', dmarc: 'pass' });
    expect(describeSenderClaimNeutrally('Trusted <sender@trusted.example>', validChecks).displayedConfidence).toBe(
      'protocol-verified',
    );
  });

  test('B2-R24-1: readAuthservId enforces RFC 8601 authserv-id + optional version and rejects quoted/malformed prefixes', () => {
    expect(readAuthservId('mx.google.com; dkim=pass')).toBe('mx.google.com');
    expect(readAuthservId('MX.Google.COM 1; dkim=pass')).toBe('mx.google.com');
    expect(readAuthservId('(leading) mx.google.com (v2) 2; dkim=pass')).toBe('mx.google.com');
    expect(readAuthservId('dkim=pass; spf=pass')).toBe('');
    expect(readAuthservId('dkim = pass; spf=pass')).toBe('');
    expect(readAuthservId('"mx.google.com"; dkim=pass')).toBe('');
    expect(readAuthservId('"mx.google.com;foo"; dkim=pass')).toBe('');
    expect(readAuthservId('mx.google.com extra-token; dkim=pass')).toBe('');
    expect(readAuthservId('(unclosed mx.google.com; dkim=pass')).toBe('');
    expect(readAuthservId('mx.google.com; reason="unclosed')).toBe('');
  });
});
