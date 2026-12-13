import { describe, expect, test } from 'bun:test';
import {
  bundledPublicSuffixRules,
  isPublicSuffix,
  registrableDomain,
  sameRegistrableDomain,
} from './public-suffix.ts';

describe('Mozilla Public Suffix List (ICANN + PRIVATE)', () => {
  test('bundled snapshot includes both ICANN and PRIVATE sections with multi-label, wildcard, and exception rules', () => {
    const rules = bundledPublicSuffixRules();
    expect(rules.icann.multiLabel.size).toBeGreaterThan(5_000);
    expect(rules.icann.wildcardParents.size).toBeGreaterThanOrEqual(16);
    expect(rules.icann.exceptions.size).toBeGreaterThan(5);
    expect(rules.private.multiLabel.size).toBeGreaterThan(1_000);
    expect(rules.icann.multiLabel.has('co.uk')).toBe(true);
    expect(rules.icann.multiLabel.has('ltd.uk')).toBe(true);
    expect(rules.private.multiLabel.has('myshopify.com')).toBe(true);
    expect(rules.private.multiLabel.has('github.io')).toBe(true);
    expect(rules.private.multiLabel.has('eu.org')).toBe(true);
  });

  test('resolves single-label TLDs and prevents substring/endsWith spoofing', () => {
    expect(registrableDomain('example.com')).toBe('example.com');
    expect(registrableDomain('sub.example.com')).toBe('example.com');
    expect(registrableDomain('google.com.evil.example')).toBe('evil.example');
    expect(sameRegistrableDomain('google.com', 'google.com.evil.example')).toBe(false);
    expect(sameRegistrableDomain('a.example.com', 'b.example.com')).toBe(true);
  });

  test('handles ICANN multi-label suffixes and rejects bare suffixes', () => {
    for (const bare of ['co.uk', 'ltd.uk', 'co.jp', 'com.au', 'co.th', 'eu.org']) {
      expect(registrableDomain(bare), bare).toBeNull();
      expect(isPublicSuffix(bare), bare).toBe(true);
    }
    expect(registrableDomain('shop.co.uk')).toBe('shop.co.uk');
    expect(registrableDomain('pay.shop.co.uk')).toBe('shop.co.uk');
    expect(registrableDomain('acme.ltd.uk')).toBe('acme.ltd.uk');
    expect(registrableDomain('project.eu.org')).toBe('project.eu.org');
    expect(sameRegistrableDomain('a.eu.org', 'b.eu.org')).toBe(false);
    expect(sameRegistrableDomain('a.ltd.uk', 'b.ltd.uk')).toBe(false);
  });

  test('handles PRIVATE multi-tenant suffixes and separates tenants under the same host', () => {
    const multiTenantSuffixes = [
      'myshopify.com',
      'github.io',
      'vercel.app',
      'pages.dev',
      'netlify.app',
      'herokuapp.com',
      'onrender.com',
      'weebly.com',
      's3.amazonaws.com',
      'ts.net',
      'trycloudflare.com',
    ];
    for (const bare of multiTenantSuffixes) {
      expect(registrableDomain(bare), bare).toBeNull();
      expect(isPublicSuffix(bare), bare).toBe(true);
    }

    expect(registrableDomain('legit-store.myshopify.com')).toBe('legit-store.myshopify.com');
    expect(registrableDomain('checkout.legit-store.myshopify.com')).toBe('legit-store.myshopify.com');
    expect(registrableDomain('attacker.myshopify.com')).toBe('attacker.myshopify.com');
    expect(sameRegistrableDomain('legit-store.myshopify.com', 'attacker.myshopify.com')).toBe(false);

    expect(registrableDomain('org-a.github.io')).toBe('org-a.github.io');
    expect(registrableDomain('org-b.github.io')).toBe('org-b.github.io');
    expect(sameRegistrableDomain('org-a.github.io', 'org-b.github.io')).toBe(false);

    expect(registrableDomain('tenant-a.weebly.com')).toBe('tenant-a.weebly.com');
    expect(registrableDomain('tenant-b.weebly.com')).toBe('tenant-b.weebly.com');
    expect(sameRegistrableDomain('tenant-a.weebly.com', 'tenant-b.weebly.com')).toBe(false);

    expect(registrableDomain('bucket-a.s3.amazonaws.com')).toBe('bucket-a.s3.amazonaws.com');
    expect(sameRegistrableDomain('bucket-a.s3.amazonaws.com', 'bucket-b.s3.amazonaws.com')).toBe(false);
  });

  test('enforces wildcard (`*.parent`) rules and `!exception` precedence', () => {
    // Wildcards: *.ck and *.kawasaki.jp
    expect(registrableDomain('foo.ck')).toBeNull();
    expect(isPublicSuffix('foo.ck')).toBe(true);
    expect(registrableDomain('shop.foo.ck')).toBe('shop.foo.ck');
    expect(registrableDomain('ward.kawasaki.jp')).toBeNull();
    expect(registrableDomain('shop.ward.kawasaki.jp')).toBe('shop.ward.kawasaki.jp');

    // Exceptions: !www.ck, !city.kawasaki.jp, !city.kobe.jp
    expect(registrableDomain('www.ck')).toBe('www.ck');
    expect(registrableDomain('sub.www.ck')).toBe('www.ck');
    expect(registrableDomain('city.kawasaki.jp')).toBe('city.kawasaki.jp');
    expect(registrableDomain('sub.city.kawasaki.jp')).toBe('city.kawasaki.jp');
    expect(registrableDomain('city.kobe.jp')).toBe('city.kobe.jp');
    expect(isPublicSuffix('city.kawasaki.jp')).toBe(false);
  });

  test('normalizes IDN unicode and punycode identically and refuses IP literals, single labels, and malformed inputs', () => {
    // `andøy.no` is an ICANN multi-label IDN public suffix
    expect(registrableDomain('andøy.no')).toBeNull();
    expect(registrableDomain('xn--andy-ira.no')).toBeNull();
    expect(registrableDomain('tenant.andøy.no')).toBe('tenant.xn--andy-ira.no');
    expect(sameRegistrableDomain('tenant.andøy.no', 'sub.tenant.xn--andy-ira.no')).toBe(true);

    for (const invalid of ['', 'com', 'localhost', '127.0.0.1', '[::1]', 'a..b.com', 'foo bar.com', '*.example.com']) {
      expect(registrableDomain(invalid), invalid).toBeNull();
      expect(isPublicSuffix(invalid), invalid).toBe(true);
    }
  });
});
