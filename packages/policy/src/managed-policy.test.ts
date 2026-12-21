import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { choiceAnswer, fakePort, noulAnswer } from '@goodvibes/judgment/testing';
import {
  LINUX_MANAGED_POLICY_PATH,
  MACOS_MANAGED_JSON_PATH,
  MACOS_MANAGED_PLIST_PATH,
  ManagedPolicyError,
  ManagedPolicySchema,
  PolicyGate,
  WINDOWS_MANAGED_POLICY_PATH,
  applyManagedPolicyToAutonomyLevel,
  applyManagedPolicyToPermissionMode,
  createJudgmentPolicyEvaluator,
  getManagedPolicyPaths,
  isDriverAllowedByManagedPolicy,
  loadManagedPolicy,
  loadManagedPolicyWithSource,
  parseBinaryPlist,
  parseXmlPlist,
  resolveAutonomousAction,
  type ManagedPolicy,
  type ManagedPolicyErrorCode,
} from './index.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeStubPort(overrides: Readonly<Record<string, number | string>>) {
  const { port } = fakePort((name, question) => {
    if (question.type === 'choice') {
      const opts = Object.keys(question.criteria);
      const exact = overrides[name];
      const suffix = overrides[name.split('__').pop() ?? ''];
      const pick =
        typeof exact === 'string' && opts.includes(exact)
          ? exact
          : typeof suffix === 'string' && opts.includes(suffix)
            ? suffix
            : opts[0]!;
      return choiceAnswer(question, pick, 0.98);
    }
    const exact = overrides[name];
    if (typeof exact === 'number') return noulAnswer(exact);
    const suffix = overrides[name.split('__').pop() ?? ''];
    if (typeof suffix === 'number') return noulAnswer(suffix);
    return noulAnswer(0.01);
  });
  return port;
}

describe('OS-native ManagedPolicy loader & fail-closed validation', () => {
  test('returns canonical admin-owned OS paths per platform and null when absent', () => {
    expect(getManagedPolicyPaths('linux')).toEqual([LINUX_MANAGED_POLICY_PATH]);
    expect(getManagedPolicyPaths('darwin')).toEqual([MACOS_MANAGED_PLIST_PATH, MACOS_MANAGED_JSON_PATH]);
    expect(getManagedPolicyPaths('win32')).toEqual([WINDOWS_MANAGED_POLICY_PATH]);

    const dir = makeTempDir('gv-mp-missing-');
    try {
      expect(loadManagedPolicy({ policyPath: join(dir, 'does-not-exist.json') })).toBeNull();
      expect(loadManagedPolicyWithSource({ candidatePaths: [join(dir, 'a.plist'), join(dir, 'b.json')] })).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('loads valid JSON policy and enforces strict schema (rejecting unknown top-level and nested keys fail-closed)', () => {
    const dir = makeTempDir('gv-mp-json-');
    try {
      const validPath = join(dir, 'policy.json');
      writeFileSync(
        validPath,
        JSON.stringify({
          schemaVersion: 1,
          organization: 'Acme Corp',
          supportUrl: 'https://security.acme.example/goodvibes',
          limits: {
            maxAutonomyLevel: 'medium',
            maxPermissionMode: 'jev-decides',
            allowedDrivers: ['native', 'claude-code'],
            allowRemoteAccess: false,
            allowLocalBrowser: false,
            allowThirdPartyPlugins: false,
            requireOsContainment: true,
          },
          lockedSettings: {
            telemetry: false,
            theme: 'corporate',
          },
        }),
        'utf8',
      );
      const loaded = loadManagedPolicyWithSource({ policyPath: validPath });
      expect(loaded).not.toBeNull();
      expect(loaded!.format).toBe('json');
      expect(loaded!.sourcePath).toBe(validPath);
      expect(loaded!.policy.organization).toBe('Acme Corp');
      expect(loaded!.policy.limits?.requireOsContainment).toBe(true);
      expect(isDriverAllowedByManagedPolicy('native', loaded!.policy)).toBe(true);
      expect(isDriverAllowedByManagedPolicy('codex', loaded!.policy)).toBe(false);

      // Unknown top-level key MUST fail closed
      const unknownTopPath = join(dir, 'unknown-top.json');
      writeFileSync(
        unknownTopPath,
        JSON.stringify({
          schemaVersion: 1,
          organization: 'Acme Corp',
          futureEnterpriseKillSwitch: true,
        }),
        'utf8',
      );
      expect(() => loadManagedPolicy({ policyPath: unknownTopPath })).toThrow(ManagedPolicyError);
      try {
        loadManagedPolicy({ policyPath: unknownTopPath });
      } catch (err) {
        expect(err).toBeInstanceOf(ManagedPolicyError);
        expect((err as ManagedPolicyError).code).toBe('SCHEMA_VALIDATION_FAILED');
      }

      // Unknown nested key in `limits` MUST fail closed
      const unknownLimitPath = join(dir, 'unknown-limit.json');
      writeFileSync(
        unknownLimitPath,
        JSON.stringify({
          schemaVersion: 1,
          organization: 'Acme Corp',
          limits: {
            maxPermissionMode: 'ask',
            disallowOutboundEmail: true,
          },
        }),
        'utf8',
      );
      expect(() => loadManagedPolicy({ policyPath: unknownLimitPath })).toThrow(ManagedPolicyError);

      // Unsupported future schemaVersion MUST fail closed
      const v2Path = join(dir, 'v2.json');
      writeFileSync(v2Path, JSON.stringify({ schemaVersion: 2, organization: 'Acme Corp' }), 'utf8');
      expect(() => loadManagedPolicy({ policyPath: v2Path })).toThrow(ManagedPolicyError);

      // Malformed JSON MUST fail closed
      const badJsonPath = join(dir, 'bad.json');
      writeFileSync(badJsonPath, '{ not valid json', 'utf8');
      expect(() => loadManagedPolicy({ policyPath: badJsonPath })).toThrow(ManagedPolicyError);

      // Directory at policy path MUST fail closed
      const dirPath = join(dir, 'policy-dir');
      mkdirSync(dirPath);
      expect(() => loadManagedPolicy({ policyPath: dirPath })).toThrow(ManagedPolicyError);

      // Oversized file MUST fail closed
      const bigPath = join(dir, 'big.json');
      writeFileSync(bigPath, JSON.stringify({ schemaVersion: 1, organization: 'A'.repeat(4096) }), 'utf8');
      expect(() => loadManagedPolicy({ policyPath: bigPath, maxBytes: 256 })).toThrow(ManagedPolicyError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('parses macOS XML plist in pure TypeScript and fails closed on binary plist, XXE, duplicate keys, or unknown keys', () => {
    const dir = makeTempDir('gv-mp-plist-');
    try {
      const plistPath = join(dir, 'com.goodvibes.app.plist');
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Managed by Enterprise MDM -->
<plist version="1.0">
  <dict>
    <key>schemaVersion</key>
    <integer>1</integer>
    <key>organization</key>
    <string>Acme &amp; Co.</string>
    <key>supportUrl</key>
    <string>https://it.acme.example/help?a=1&amp;b=2</string>
    <key>limits</key>
    <dict>
      <key>maxAutonomyLevel</key>
      <string>low</string>
      <key>maxPermissionMode</key>
      <string>ask</string>
      <key>allowedDrivers</key>
      <array>
        <string>native</string>
        <string>claude-code</string>
      </array>
      <key>allowRemoteAccess</key>
      <false/>
      <key>allowLocalBrowser</key>
      <false/>
      <key>allowThirdPartyPlugins</key>
      <false/>
      <key>requireOsContainment</key>
      <true/>
    </dict>
    <key>lockedSettings</key>
    <dict>
      <key>emptyNote</key>
      <string/>
      <key>emptyList</key>
      <array/>
      <key>ratio</key>
      <real>0.75</real>
    </dict>
  </dict>
</plist>`;
      writeFileSync(plistPath, xml, 'utf8');

      const loaded = loadManagedPolicyWithSource({ policyPath: plistPath });
      expect(loaded).not.toBeNull();
      expect(loaded!.format).toBe('plist');
      expect(loaded!.policy).toEqual({
        schemaVersion: 1,
        organization: 'Acme & Co.',
        supportUrl: 'https://it.acme.example/help?a=1&b=2',
        limits: {
          maxAutonomyLevel: 'low',
          maxPermissionMode: 'ask',
          allowedDrivers: ['native', 'claude-code'],
          allowRemoteAccess: false,
          allowLocalBrowser: false,
          allowThirdPartyPlugins: false,
          requireOsContainment: true,
        },
        lockedSettings: {
          emptyNote: '',
          emptyList: [],
          ratio: 0.75,
        },
      });

      // Candidate ordering: first existing path (plist before json) wins
      const fallbackJsonPath = join(dir, 'policy.json');
      writeFileSync(fallbackJsonPath, JSON.stringify({ schemaVersion: 1, organization: 'Fallback Org' }), 'utf8');
      const ordered = loadManagedPolicyWithSource({ candidatePaths: [plistPath, fallbackJsonPath] });
      expect(ordered?.policy.organization).toBe('Acme & Co.');

      // Truncated bplist00 MUST fail closed with MALFORMED_PLIST
      const truncatedBinPlistPath = join(dir, 'truncated-bplist00.plist');
      writeFileSync(truncatedBinPlistPath, Buffer.from('bplist00\x00\x01\x02\x03'));
      try {
        loadManagedPolicy({ policyPath: truncatedBinPlistPath });
        throw new Error('Expected truncated bplist00 to throw');
      } catch (err) {
        expect(err).toBeInstanceOf(ManagedPolicyError);
        expect((err as ManagedPolicyError).code).toBe('MALFORMED_PLIST');
      }

      // Unsupported binary plist version (bplist15) MUST fail closed with UNSUPPORTED_BINARY_PLIST
      const unsupportedBinPlistPath = join(dir, 'binary-v15.plist');
      writeFileSync(unsupportedBinPlistPath, Buffer.from('bplist15\x00\x01\x02\x03'));
      try {
        loadManagedPolicy({ policyPath: unsupportedBinPlistPath });
        throw new Error('Expected bplist15 to throw');
      } catch (err) {
        expect(err).toBeInstanceOf(ManagedPolicyError);
        expect((err as ManagedPolicyError).code).toBe('UNSUPPORTED_BINARY_PLIST');
      }

      // XXE / internal DTD entity declaration MUST fail closed
      expect(() =>
        parseXmlPlist('<!DOCTYPE plist [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><plist><dict/></plist>'),
      ).toThrow(ManagedPolicyError);

      // Duplicate key MUST fail closed
      expect(() =>
        parseXmlPlist('<plist version="1.0"><dict><key>a</key><integer>1</integer><key>a</key><integer>2</integer></dict></plist>'),
      ).toThrow(ManagedPolicyError);

      // Prototype-polluting key MUST fail closed
      expect(() =>
        parseXmlPlist('<plist version="1.0"><dict><key>__proto__</key><dict/></dict></plist>'),
      ).toThrow(ManagedPolicyError);

      // Unknown key in XML plist MUST fail closed via strict schema
      const unknownPlistPath = join(dir, 'unknown.plist');
      writeFileSync(
        unknownPlistPath,
        '<plist version="1.0"><dict><key>schemaVersion</key><integer>1</integer><key>organization</key><string>Acme</string><key>unknownKey</key><true/></dict></plist>',
        'utf8',
      );
      expect(() => loadManagedPolicy({ policyPath: unknownPlistPath })).toThrow(ManagedPolicyError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Pure-TS `bplist00` Test Encoder Helpers
// ---------------------------------------------------------------------------

type BplistTestValue =
  | null
  | boolean
  | number
  | string
  | readonly BplistTestValue[]
  | { readonly [key: string]: BplistTestValue }
  | { readonly __tag: 'float32'; readonly value: number }
  | { readonly __tag: 'utf8'; readonly value: string }
  | { readonly __tag: 'raw'; readonly bytes: readonly number[] }
  | { readonly __tag: 'dictEntries'; readonly entries: readonly (readonly [string, BplistTestValue])[] };

function isTaggedValue(
  v: BplistTestValue,
): v is
  | { readonly __tag: 'float32'; readonly value: number }
  | { readonly __tag: 'utf8'; readonly value: string }
  | { readonly __tag: 'raw'; readonly bytes: readonly number[] }
  | { readonly __tag: 'dictEntries'; readonly entries: readonly (readonly [string, BplistTestValue])[] } {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && '__tag' in v;
}

function encodeLengthPrefix(highNibble: number, count: number): number[] {
  if (count < 15) {
    return [highNibble | count];
  }
  const out = [highNibble | 0x0f];
  if (count <= 0xff) {
    out.push(0x10, count);
  } else if (count <= 0xffff) {
    out.push(0x11, (count >>> 8) & 0xff, count & 0xff);
  } else {
    out.push(0x12, (count >>> 24) & 0xff, (count >>> 16) & 0xff, (count >>> 8) & 0xff, count & 0xff);
  }
  return out;
}

function encodeUIntBE(value: number, byteSize: 1 | 2 | 4): number[] {
  if (byteSize === 1) return [value & 0xff];
  if (byteSize === 2) return [(value >>> 8) & 0xff, value & 0xff];
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function assembleBplist00(
  encodedObjects: readonly Uint8Array[],
  opts?: {
    readonly magic?: string;
    readonly topObject?: number;
    readonly forceOffsetSize?: 1 | 2 | 4;
    readonly forceObjectRefSize?: 1 | 2 | 4;
    readonly mutateOffsets?: (offsets: number[], offsetTableOffset: number) => void;
    readonly mutateTrailer?: (trailer: Uint8Array) => void;
  },
): Uint8Array {
  const magicStr = opts?.magic ?? 'bplist00';
  const header = Buffer.from(magicStr, 'ascii');
  const offsets: number[] = [];
  let cursor = header.length;
  for (const obj of encodedObjects) {
    offsets.push(cursor);
    cursor += obj.byteLength;
  }
  const offsetTableOffset = cursor;
  opts?.mutateOffsets?.(offsets, offsetTableOffset);

  const maxOffset = Math.max(offsetTableOffset, ...offsets, 0);
  const offsetSize: 1 | 2 | 4 =
    opts?.forceOffsetSize ?? (maxOffset <= 0xff ? 1 : maxOffset <= 0xffff ? 2 : 4);
  const objectRefSize: 1 | 2 | 4 =
    opts?.forceObjectRefSize ?? (encodedObjects.length <= 0xff ? 1 : encodedObjects.length <= 0xffff ? 2 : 4);

  const offsetTableBytes: number[] = [];
  for (const off of offsets) {
    offsetTableBytes.push(...encodeUIntBE(off, offsetSize));
  }

  const trailer = new Uint8Array(32);
  const trailerView = new DataView(trailer.buffer);
  trailerView.setUint8(6, offsetSize);
  trailerView.setUint8(7, objectRefSize);
  trailerView.setBigUint64(8, BigInt(encodedObjects.length), false);
  trailerView.setBigUint64(16, BigInt(opts?.topObject ?? 0), false);
  trailerView.setBigUint64(24, BigInt(offsetTableOffset), false);
  opts?.mutateTrailer?.(trailer);

  const totalLen = header.length + encodedObjects.reduce((a, b) => a + b.byteLength, 0) + offsetTableBytes.length + 32;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  out.set(header, pos);
  pos += header.length;
  for (const obj of encodedObjects) {
    out.set(obj, pos);
    pos += obj.byteLength;
  }
  out.set(offsetTableBytes, pos);
  pos += offsetTableBytes.length;
  out.set(trailer, pos);
  return out;
}

function encodeBplist00(
  root: BplistTestValue,
  opts?: {
    readonly forceOffsetSize?: 1 | 2 | 4;
    readonly forceObjectRefSize?: 1 | 2 | 4;
  },
): Uint8Array {
  // First pass: assign object indices in pre-order so we know objectRefSize upfront
  const nodes: BplistTestValue[] = [];
  const collect = (val: BplistTestValue): number => {
    const idx = nodes.length;
    nodes.push(val);
    if (Array.isArray(val)) {
      for (const item of val) collect(item);
    } else if (isTaggedValue(val)) {
      if (val.__tag === 'dictEntries') {
        for (const [k, v] of val.entries) {
          collect(k);
          collect(v);
        }
      }
    } else if (typeof val === 'object' && val !== null) {
      for (const [k, v] of Object.entries(val)) {
        collect(k);
        collect(v);
      }
    }
    return idx;
  };
  collect(root);

  const objectRefSize: 1 | 2 | 4 =
    opts?.forceObjectRefSize ?? (nodes.length <= 0xff ? 1 : nodes.length <= 0xffff ? 2 : 4);

  const encoded: Uint8Array[] = [];
  const encodeNode = (val: BplistTestValue): number => {
    const idx = encoded.length;
    encoded.push(new Uint8Array(0)); // placeholder

    if (val === null) {
      encoded[idx] = new Uint8Array([0x00]);
      return idx;
    }
    if (typeof val === 'boolean') {
      encoded[idx] = new Uint8Array([val ? 0x09 : 0x08]);
      return idx;
    }
    if (typeof val === 'number') {
      if (Number.isInteger(val)) {
        if (val >= 0 && val <= 0xff) {
          encoded[idx] = new Uint8Array([0x10, val]);
        } else if (val >= 0 && val <= 0xffff) {
          encoded[idx] = new Uint8Array([0x11, (val >>> 8) & 0xff, val & 0xff]);
        } else if (val >= 0 && val <= 0xffffffff) {
          encoded[idx] = new Uint8Array([0x12, (val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff]);
        } else {
          const buf = new Uint8Array(9);
          buf[0] = 0x13;
          new DataView(buf.buffer).setBigInt64(1, BigInt(val), false);
          encoded[idx] = buf;
        }
      } else {
        const buf = new Uint8Array(9);
        buf[0] = 0x23;
        new DataView(buf.buffer).setFloat64(1, val, false);
        encoded[idx] = buf;
      }
      return idx;
    }
    if (typeof val === 'string') {
      let isAscii = true;
      for (let i = 0; i < val.length; i += 1) {
        if (val.charCodeAt(i) > 0x7f) {
          isAscii = false;
          break;
        }
      }
      if (isAscii) {
        const prefix = encodeLengthPrefix(0x50, val.length);
        const buf = new Uint8Array(prefix.length + val.length);
        buf.set(prefix, 0);
        for (let i = 0; i < val.length; i += 1) {
          buf[prefix.length + i] = val.charCodeAt(i);
        }
        encoded[idx] = buf;
      } else {
        const prefix = encodeLengthPrefix(0x60, val.length);
        const buf = new Uint8Array(prefix.length + val.length * 2);
        buf.set(prefix, 0);
        for (let i = 0; i < val.length; i += 1) {
          const codeUnit = val.charCodeAt(i);
          buf[prefix.length + i * 2] = (codeUnit >>> 8) & 0xff;
          buf[prefix.length + i * 2 + 1] = codeUnit & 0xff;
        }
        encoded[idx] = buf;
      }
      return idx;
    }
    if (Array.isArray(val)) {
      const childRefs: number[] = [];
      for (const item of val) {
        childRefs.push(encodeNode(item));
      }
      const prefix = encodeLengthPrefix(0xa0, childRefs.length);
      const bytes: number[] = [...prefix];
      for (const ref of childRefs) {
        bytes.push(...encodeUIntBE(ref, objectRefSize));
      }
      encoded[idx] = new Uint8Array(bytes);
      return idx;
    }
    if (isTaggedValue(val)) {
      if (val.__tag === 'float32') {
        const buf = new Uint8Array(5);
        buf[0] = 0x22;
        new DataView(buf.buffer).setFloat32(1, val.value, false);
        encoded[idx] = buf;
        return idx;
      }
      if (val.__tag === 'utf8') {
        const utf8Bytes = new TextEncoder().encode(val.value);
        const prefix = encodeLengthPrefix(0x70, utf8Bytes.byteLength);
        const buf = new Uint8Array(prefix.length + utf8Bytes.byteLength);
        buf.set(prefix, 0);
        buf.set(utf8Bytes, prefix.length);
        encoded[idx] = buf;
        return idx;
      }
      if (val.__tag === 'raw') {
        encoded[idx] = new Uint8Array(val.bytes);
        return idx;
      }
      const keyRefs: number[] = [];
      const valRefs: number[] = [];
      for (const [k, v] of val.entries) {
        keyRefs.push(encodeNode(k));
        valRefs.push(encodeNode(v));
      }
      const prefix = encodeLengthPrefix(0xd0, keyRefs.length);
      const bytes: number[] = [...prefix];
      for (const ref of keyRefs) bytes.push(...encodeUIntBE(ref, objectRefSize));
      for (const ref of valRefs) bytes.push(...encodeUIntBE(ref, objectRefSize));
      encoded[idx] = new Uint8Array(bytes);
      return idx;
    }

    const entries = Object.entries(val);
    const keyRefs: number[] = [];
    const valRefs: number[] = [];
    for (const [k, v] of entries) {
      keyRefs.push(encodeNode(k));
      valRefs.push(encodeNode(v));
    }
    const prefix = encodeLengthPrefix(0xd0, keyRefs.length);
    const bytes: number[] = [...prefix];
    for (const ref of keyRefs) bytes.push(...encodeUIntBE(ref, objectRefSize));
    for (const ref of valRefs) bytes.push(...encodeUIntBE(ref, objectRefSize));
    encoded[idx] = new Uint8Array(bytes);
    return idx;
  };
  encodeNode(root);

  return assembleBplist00(encoded, {
    ...(opts?.forceOffsetSize !== undefined ? { forceOffsetSize: opts.forceOffsetSize } : {}),
    forceObjectRefSize: objectRefSize,
  });
}

function expectManagedPolicyErrorCode(fn: () => unknown, expectedCode: ManagedPolicyErrorCode): void {
  try {
    fn();
    throw new Error(`Expected ManagedPolicyError(${expectedCode}) to be thrown`);
  } catch (err) {
    expect(err).toBeInstanceOf(ManagedPolicyError);
    expect((err as ManagedPolicyError).code).toBe(expectedCode);
  }
}

describe('macOS MDM Binary Plist (bplist00) pure-TS parser', () => {
  test('decodes a full valid ManagedPolicy bplist00 via loadManagedPolicyWithSource with format="plist"', () => {
    const dir = makeTempDir('gv-mp-bplist-');
    try {
      const plistPath = join(dir, 'com.goodvibes.app.plist');
      const longAscii = 'https://security.enterprise.example/policies/goodvibes/v1/support';
      const unicodeOrg = 'Acme Café 日本語 🛡️';
      const bplistBytes = encodeBplist00({
        schemaVersion: 1,
        organization: unicodeOrg,
        supportUrl: longAscii,
        limits: {
          maxAutonomyLevel: 'medium',
          maxPermissionMode: 'jev-decides',
          allowedDrivers: ['native', 'claude-code', 'codex'],
          allowRemoteAccess: false,
          allowLocalBrowser: false,
          allowThirdPartyPlugins: false,
          requireOsContainment: true,
        },
        lockedSettings: {
          smallInt: 42,
          u16Int: 1024,
          u32Int: 100_000,
          negInt64: -9_876_543_210,
          float32Val: { __tag: 'float32', value: 0.5 },
          float64Val: 0.125,
          utf8Val: { __tag: 'utf8', value: 'Zürich — UTF-8' },
          nullVal: null,
          longArray: Array.from({ length: 18 }, (_, i) => i),
          nestedDict: {
            k0: true,
            k1: false,
            k2: 'short',
            k3: 'longer-than-fifteen-characters-string',
          },
        },
      });
      writeFileSync(plistPath, bplistBytes);

      const loaded = loadManagedPolicyWithSource({ policyPath: plistPath });
      expect(loaded).not.toBeNull();
      expect(loaded!.format).toBe('plist');
      expect(loaded!.sourcePath).toBe(plistPath);
      expect(loaded!.policy).toEqual({
        schemaVersion: 1,
        organization: unicodeOrg,
        supportUrl: longAscii,
        limits: {
          maxAutonomyLevel: 'medium',
          maxPermissionMode: 'jev-decides',
          allowedDrivers: ['native', 'claude-code', 'codex'],
          allowRemoteAccess: false,
          allowLocalBrowser: false,
          allowThirdPartyPlugins: false,
          requireOsContainment: true,
        },
        lockedSettings: {
          smallInt: 42,
          u16Int: 1024,
          u32Int: 100_000,
          negInt64: -9_876_543_210,
          float32Val: 0.5,
          float64Val: 0.125,
          utf8Val: 'Zürich — UTF-8',
          nullVal: null,
          longArray: Array.from({ length: 18 }, (_, i) => i),
          nestedDict: {
            k0: true,
            k1: false,
            k2: 'short',
            k3: 'longer-than-fifteen-characters-string',
          },
        },
      });

      // Also verify 2-byte offsetSize/objectRefSize and non-zero Uint8Array byteOffset view
      const wideBytes = encodeBplist00(
        { schemaVersion: 1, organization: 'Wide Offset Corp' },
        { forceOffsetSize: 2, forceObjectRefSize: 2 },
      );
      const padded = new Uint8Array(wideBytes.byteLength + 16);
      padded.set(wideBytes, 7);
      const sliced = padded.subarray(7, 7 + wideBytes.byteLength);
      expect(parseBinaryPlist(sliced)).toEqual({ schemaVersion: 1, organization: 'Wide Offset Corp' });

      // Strict ManagedPolicySchema still rejects unknown keys inside valid bplist00
      const unknownKeyPath = join(dir, 'unknown-bplist.plist');
      writeFileSync(
        unknownKeyPath,
        encodeBplist00({ schemaVersion: 1, organization: 'Acme', unknownEnterpriseFlag: true }),
      );
      expectManagedPolicyErrorCode(() => loadManagedPolicy({ policyPath: unknownKeyPath }), 'SCHEMA_VALIDATION_FAILED');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('rejects unsupported bplist versions (bplist15, bplist16) with UNSUPPORTED_BINARY_PLIST', () => {
    const v15 = assembleBplist00([new Uint8Array([0x09])], { magic: 'bplist15' });
    const v16 = assembleBplist00([new Uint8Array([0x09])], { magic: 'bplist16' });
    expectManagedPolicyErrorCode(() => parseBinaryPlist(v15), 'UNSUPPORTED_BINARY_PLIST');
    expectManagedPolicyErrorCode(() => parseBinaryPlist(v16), 'UNSUPPORTED_BINARY_PLIST');
  });

  test('fails closed on truncated trailer, invalid trailer fields, and out-of-bounds offsets', () => {
    // Truncated trailer (< 40 bytes)
    expectManagedPolicyErrorCode(() => parseBinaryPlist(Buffer.from('bplist00\x00\x01\x02\x03')), 'MALFORMED_PLIST');
    expectManagedPolicyErrorCode(() => parseBinaryPlist(new Uint8Array(39).fill(0x30)), 'MALFORMED_PLIST');

    // Invalid offsetSize (3)
    const badOffsetSize = assembleBplist00([new Uint8Array([0x09])], {
      mutateTrailer: (t) => {
        t[6] = 3;
      },
    });
    expectManagedPolicyErrorCode(() => parseBinaryPlist(badOffsetSize), 'MALFORMED_PLIST');

    // Invalid objectRefSize (5)
    const badRefSize = assembleBplist00([new Uint8Array([0x09])], {
      mutateTrailer: (t) => {
        t[7] = 5;
      },
    });
    expectManagedPolicyErrorCode(() => parseBinaryPlist(badRefSize), 'MALFORMED_PLIST');

    // topObject >= numObjects
    const badTop = assembleBplist00([new Uint8Array([0x09])], { topObject: 1 });
    expectManagedPolicyErrorCode(() => parseBinaryPlist(badTop), 'MALFORMED_PLIST');

    // Out-of-bounds offset pointing into header (< 8)
    const offsetInHeader = assembleBplist00([new Uint8Array([0x09])], {
      mutateOffsets: (offsets) => {
        offsets[0] = 4;
      },
    });
    expectManagedPolicyErrorCode(() => parseBinaryPlist(offsetInHeader), 'MALFORMED_PLIST');

    // Out-of-bounds offset pointing past offsetTableOffset
    const offsetPastData = assembleBplist00([new Uint8Array([0x09])], {
      mutateOffsets: (offsets, offsetTableOffset) => {
        offsets[0] = offsetTableOffset;
      },
    });
    expectManagedPolicyErrorCode(() => parseBinaryPlist(offsetPastData), 'MALFORMED_PLIST');

    // Out-of-bounds objectRef inside array
    const oobRef = assembleBplist00([new Uint8Array([0xa1, 99])]);
    expectManagedPolicyErrorCode(() => parseBinaryPlist(oobRef), 'MALFORMED_PLIST');
  });

  test('fails closed on cyclic object graphs, DAG expansion bombs, and nesting depth > 32', () => {
    // Direct cycle: object 0 is array [0]
    const selfCycle = assembleBplist00([new Uint8Array([0xa1, 0])]);
    expectManagedPolicyErrorCode(() => parseBinaryPlist(selfCycle), 'MALFORMED_PLIST');

    // Mutual cycle: object 0 is array [1], object 1 is array [0]
    const mutualCycle = assembleBplist00([new Uint8Array([0xa1, 1]), new Uint8Array([0xa1, 0])]);
    expectManagedPolicyErrorCode(() => parseBinaryPlist(mutualCycle), 'MALFORMED_PLIST');

    // DAG billion-laughs expansion bomb: 20 levels of [i+1, i+1] (2^20 nodes with only 21 objects)
    const dagObjs: Uint8Array[] = [];
    for (let i = 0; i < 20; i += 1) {
      dagObjs.push(new Uint8Array([0xa2, i + 1, i + 1]));
    }
    dagObjs.push(new Uint8Array([0x09]));
    const dagBomb = assembleBplist00(dagObjs);
    expectManagedPolicyErrorCode(() => parseBinaryPlist(dagBomb), 'MALFORMED_PLIST');

    // Nesting depth === 32 succeeds (root array at depth 0, leaf bool at depth 32)
    let nested32: BplistTestValue = true;
    for (let i = 0; i < 32; i += 1) {
      nested32 = [nested32];
    }
    expect(() => parseBinaryPlist(encodeBplist00(nested32))).not.toThrow();

    // Nesting depth === 33 fails closed with MALFORMED_PLIST
    let nested33: BplistTestValue = true;
    for (let i = 0; i < 33; i += 1) {
      nested33 = [nested33];
    }
    expectManagedPolicyErrorCode(() => parseBinaryPlist(encodeBplist00(nested33)), 'MALFORMED_PLIST');
  });

  test('fails closed on duplicate dict keys, prototype-polluting keys, and unsupported binary markers', () => {
    // Duplicate dictionary keys
    const dupKeys = encodeBplist00({
      __tag: 'dictEntries',
      entries: [
        ['organization', 'Acme'],
        ['organization', 'Evil Corp'],
      ],
    });
    expectManagedPolicyErrorCode(() => parseBinaryPlist(dupKeys), 'MALFORMED_PLIST');

    // Prototype-polluting keys (__proto__, constructor, prototype)
    for (const forbidden of ['__proto__', 'constructor', 'prototype'] as const) {
      const polluted = encodeBplist00({
        __tag: 'dictEntries',
        entries: [[forbidden, 'bad']],
      });
      expectManagedPolicyErrorCode(() => parseBinaryPlist(polluted), 'MALFORMED_PLIST');
    }

    // Unsupported binary markers: UID (0x8n), set (0xCn), invalid date width (0x32)
    const unsupportedMarkers: readonly (readonly number[])[] = [
      [0x32, 0x00, 0x00, 0x00, 0x00], // invalid date width (must be 0x33)
      [0x80, 0x01], // UID (0x80, 1 byte)
      [0xc0], // set (0xC0, 0 elements)
    ];
    for (const markerBytes of unsupportedMarkers) {
      const plist = encodeBplist00({
        schemaVersion: 1,
        organization: 'Acme',
        lockedSettings: {
          badField: { __tag: 'raw', bytes: markerBytes },
        },
      });
      expectManagedPolicyErrorCode(() => parseBinaryPlist(plist), 'MALFORMED_PLIST');
    }
  });

  test('decodes bplist00 <date> (0x33) and <data> (0x4n) with exact parity to parseXmlPlist', () => {
    // 2026-06-15T12:30:45Z -> Unix seconds = 1781526645 -> CF seconds since 2001-01-01T00:00:00Z = 803219445
    const cfSeconds = (Date.UTC(2026, 5, 15, 12, 30, 45) / 1000) - 978_307_200;
    const dateBytes = new Uint8Array(9);
    dateBytes[0] = 0x33;
    new DataView(dateBytes.buffer).setFloat64(1, cfSeconds, false);
    const dataBytes = [0x44, 0xde, 0xad, 0xbe, 0xef]; // 4 bytes -> base64 "3q2+7w=="

    const bplist = encodeBplist00({
      schemaVersion: 1,
      organization: 'Acme MDM',
      lockedSettings: {
        payloadTimestamp: { __tag: 'raw', bytes: [...dateBytes] },
        payloadBlob: { __tag: 'raw', bytes: dataBytes },
      },
    });
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>schemaVersion</key><integer>1</integer>
  <key>organization</key><string>Acme MDM</string>
  <key>lockedSettings</key>
  <dict>
    <key>payloadTimestamp</key><date>2026-06-15T12:30:45Z</date>
    <key>payloadBlob</key><data>3q2+7w==</data>
  </dict>
</dict>
</plist>`;

    const parsedBin = parseBinaryPlist(bplist);
    const parsedXml = parseXmlPlist(xml);
    expect(parsedBin).toEqual(parsedXml);
    expect(parsedBin).toEqual({
      schemaVersion: 1,
      organization: 'Acme MDM',
      lockedSettings: {
        payloadTimestamp: '2026-06-15T12:30:45Z',
        payloadBlob: '3q2+7w==',
      },
    });

    // Also verifies full loadManagedPolicyWithSource succeeds on MDM bplist00 containing date & data inside lockedSettings
    const dir = makeTempDir('gv-mp-datedata-');
    try {
      const p = join(dir, 'mdm.plist');
      writeFileSync(p, bplist);
      const loaded = loadManagedPolicyWithSource({ policyPath: p });
      expect(loaded?.format).toBe('plist');
      expect(loaded?.policy.lockedSettings?.['payloadTimestamp']).toBe('2026-06-15T12:30:45Z');
      expect(loaded?.policy.lockedSettings?.['payloadBlob']).toBe('3q2+7w==');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('loadManagedPolicyWithSource refuses symlinks and world-writable policy files fail-closed', () => {
    const dir = makeTempDir('gv-mp-symlink-');
    try {
      const target = join(dir, 'real-policy.json');
      const link = join(dir, 'link-policy.json');
      writeFileSync(target, JSON.stringify({ schemaVersion: 1, organization: 'Acme' }), { mode: 0o644 });
      symlinkSync(target, link);

      expectManagedPolicyErrorCode(() => loadManagedPolicyWithSource({ policyPath: link }), 'READ_FAILED');

      if (process.platform !== 'win32') {
        const writable = join(dir, 'world-writable.json');
        writeFileSync(writable, JSON.stringify({ schemaVersion: 1, organization: 'Acme' }), { mode: 0o644 });
        chmodSync(writable, 0o666);
        expectManagedPolicyErrorCode(() => loadManagedPolicyWithSource({ policyPath: writable }), 'READ_FAILED');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ManagedPolicy ceiling clamping & PolicyGate enforcement', () => {
  test('clamps PermissionMode and AutonomyLevel symmetrically using the strictest ceiling', () => {
    const modeCapPolicy: ManagedPolicy = {
      schemaVersion: 1,
      organization: 'Acme',
      limits: { maxPermissionMode: 'ask' },
    };
    expect(applyManagedPolicyToPermissionMode('yolo', modeCapPolicy)).toBe('ask');
    expect(applyManagedPolicyToPermissionMode('just-vibes', modeCapPolicy)).toBe('ask');
    expect(applyManagedPolicyToPermissionMode('jev-decides', modeCapPolicy)).toBe('ask');
    expect(applyManagedPolicyToPermissionMode('ask', modeCapPolicy)).toBe('ask');
    expect(applyManagedPolicyToPermissionMode('plan', modeCapPolicy)).toBe('plan');
    // Cross-clamp autonomy level from maxPermissionMode
    expect(applyManagedPolicyToAutonomyLevel('yolo', modeCapPolicy)).toBe('low');
    expect(applyManagedPolicyToAutonomyLevel('high', modeCapPolicy)).toBe('low');
    expect(applyManagedPolicyToAutonomyLevel('off', modeCapPolicy)).toBe('off');

    const autonomyCapPolicy: ManagedPolicy = {
      schemaVersion: 1,
      organization: 'Acme',
      limits: { maxAutonomyLevel: 'medium' },
    };
    expect(applyManagedPolicyToAutonomyLevel('yolo', autonomyCapPolicy)).toBe('medium');
    expect(applyManagedPolicyToAutonomyLevel('high', autonomyCapPolicy)).toBe('medium');
    expect(applyManagedPolicyToAutonomyLevel('low', autonomyCapPolicy)).toBe('low');
    // Cross-clamp permission mode from maxAutonomyLevel
    expect(applyManagedPolicyToPermissionMode('yolo', autonomyCapPolicy)).toBe('jev-decides');
    expect(applyManagedPolicyToPermissionMode('just-vibes', autonomyCapPolicy)).toBe('jev-decides');
    expect(applyManagedPolicyToPermissionMode('ask', autonomyCapPolicy)).toBe('ask');

    // When both are set, the stricter ceiling wins
    const dualCapPolicy: ManagedPolicy = {
      schemaVersion: 1,
      organization: 'Acme',
      limits: { maxAutonomyLevel: 'high', maxPermissionMode: 'plan' },
    };
    expect(applyManagedPolicyToPermissionMode('yolo', dualCapPolicy)).toBe('plan');
    expect(applyManagedPolicyToAutonomyLevel('yolo', dualCapPolicy)).toBe('off');

    // Null/undefined policy is a no-op
    expect(applyManagedPolicyToPermissionMode('yolo', null)).toBe('yolo');
    expect(applyManagedPolicyToAutonomyLevel('yolo', undefined)).toBe('yolo');
  });

  test('PolicyGate enforces maxPermissionMode, maxAutonomyLevel, and requireOsContainment even when caller requests yolo', async () => {
    const ws = makeTempDir('gv-mp-gate-');
    try {
      const askCappedGate = new PolicyGate({
        managedPolicy: {
          schemaVersion: 1,
          organization: 'Acme Corp',
          limits: { maxPermissionMode: 'ask', requireOsContainment: true },
        },
      });
      expect(askCappedGate.clampPermissionMode('yolo')).toBe('ask');
      expect(askCappedGate.clampAutonomyLevel('max')).toBe('low');
      expect(askCappedGate.requiresOsContainment()).toBe(true);

      // Caller requests YOLO mode for write -> clamped to `ask`, never auto-allowed!
      const writeDecision = await askCappedGate.evaluate({
        sessionId: 's1',
        workspaceRoot: ws,
        toolName: 'write',
        riskClass: 'write',
        summary: 'Write file',
        targetPaths: ['app.ts'],
        mode: 'yolo',
      });
      expect(writeDecision.action).toBe('ask');

      // Explicit unsandboxed exec under requireOsContainment -> denied fail-closed
      const unsandboxedExec = await askCappedGate.evaluate({
        sessionId: 's1',
        workspaceRoot: ws,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'Run echo',
        command: 'echo hello',
        sandboxed: false,
        mode: 'yolo',
      });
      expect(unsandboxedExec.action).toBe('deny');
      expect(unsandboxedExec.reason).toContain('requires OS sandbox containment');

      // Plan-capped via maxAutonomyLevel: 'off' blocks writes & mutating execs even when requesting just-vibes/yolo
      const offCappedGate = new PolicyGate({
        managedPolicy: {
          schemaVersion: 1,
          organization: 'Strict Corp',
          limits: { maxAutonomyLevel: 'off' },
        },
      });
      const blockedWrite = await offCappedGate.evaluate({
        sessionId: 's2',
        workspaceRoot: ws,
        toolName: 'write',
        riskClass: 'write',
        summary: 'Write file',
        targetPaths: ['app.ts'],
        mode: 'yolo',
      });
      expect(blockedWrite.action).toBe('deny');
      expect(blockedWrite.reason).toContain('Plan mode');

      // resolveAutonomousAction clamps `autonomous` profile down to `assisted` when maxAutonomyLevel is `medium`
      const medPolicy: ManagedPolicy = {
        schemaVersion: 1,
        organization: 'Acme Corp',
        limits: { maxAutonomyLevel: 'medium' },
      };
      const autoProceedPort = makeStubPort({
        disposition: 'proceed',
        refuse: 0.01,
      });
      const resolution = await resolveAutonomousAction(
        {
          sessionId: 's3',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: 'Run build',
          command: 'bun run build',
          mode: 'jev-decides',
        },
        { action: 'ask', reason: 'Uncertain command', decidedBy: 'jev' },
        { profile: 'autonomous', port: autoProceedPort, managedPolicy: medPolicy },
      );
      expect(resolution.kind).toBe('ask');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('isolateNetwork propagation from fusedExecGateBattery through evaluator -> PolicyGate -> AutonomyResolution', () => {
  test('surfaces isolateNetwork: true when sandboxNeeds.needsNetwork is false and isolateNetwork: false when needsNetwork is true', async () => {
    const ws = makeTempDir('gv-net-prop-');
    try {
      const noNetPort = makeStubPort({
        workspace_dev: 0.99,
        needsNetwork: 0.02,
      });
      const gateNoNet = new PolicyGate({ jev: createJudgmentPolicyEvaluator(noNetPort) });
      const decNoNet = await gateNoNet.evaluate({
        sessionId: 's-net-1',
        workspaceRoot: ws,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'Run unit tests',
        command: 'bun test ./math.test.ts',
        sandboxed: true,
        mode: 'jev-decides',
      });
      expect(decNoNet.action).toBe('allow');
      if (decNoNet.action === 'allow') {
        expect(decNoNet.isolateNetwork).toBe(true);
      }
      const actNoNet = await resolveAutonomousAction(
        {
          sessionId: 's-net-1',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: 'Run unit tests',
          command: 'bun test ./math.test.ts',
          sandboxed: true,
          mode: 'jev-decides',
        },
        decNoNet,
        { profile: 'assisted' },
      );
      expect(actNoNet.kind).toBe('act');
      if (actNoNet.kind === 'act') {
        expect(actNoNet.isolateNetwork).toBe(true);
      }

      const yesNetPort = makeStubPort({
        workspace_dev: 0.99,
        needsNetwork: 0.98,
      });
      const gateYesNet = new PolicyGate({ jev: createJudgmentPolicyEvaluator(yesNetPort) });
      const decYesNet = await gateYesNet.evaluate({
        sessionId: 's-net-2',
        workspaceRoot: ws,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'Install npm deps',
        command: 'bun install',
        sandboxed: true,
        mode: 'jev-decides',
      });
      expect(decYesNet.action).toBe('allow');
      if (decYesNet.action === 'allow') {
        expect(decYesNet.isolateNetwork).toBe(false);
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('ManagedPolicySchema.supportUrl accepts only http:// and https:// schemes and rejects javascript:/file:/data:', () => {
    expect(
      ManagedPolicySchema.safeParse({
        schemaVersion: 1,
        organization: 'Acme Corp',
        supportUrl: 'https://it.acme.example/help',
      }).success,
    ).toBe(true);
    expect(
      ManagedPolicySchema.safeParse({
        schemaVersion: 1,
        organization: 'Acme Corp',
        supportUrl: 'http://intranet.acme.example/help',
      }).success,
    ).toBe(true);

    for (const unsafeUrl of [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'file:///etc/passwd',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
    ]) {
      const parsed = ManagedPolicySchema.safeParse({
        schemaVersion: 1,
        organization: 'Acme Corp',
        supportUrl: unsafeUrl,
      });
      expect(parsed.success, `supportUrl "${unsafeUrl}" must be rejected`).toBe(false);
    }
  });
});
