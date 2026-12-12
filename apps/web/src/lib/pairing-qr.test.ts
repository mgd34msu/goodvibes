import { describe, expect, test } from 'bun:test';
import { extractMemoryIdsFromText } from '../components/MemoryProvenanceChip.tsx';
import { parsePairingPayload } from './pairing-qr.ts';

describe('pairing QR payload parsing & memory provenance extraction', () => {
  test('parses full URLs with #pair, ?pair, goodvibes://pair, and bare codes', () => {
    expect(parsePairingPayload('https://gv.example.ts.net/#pair=GVP-ABCD1234')).toEqual({
      code: 'GVP-ABCD1234',
      daemonUrl: 'https://gv.example.ts.net',
    });

    expect(parsePairingPayload('goodvibes://pair?code=PAIR987654&daemon=https://box.local:4878')).toEqual({
      code: 'PAIR987654',
      daemonUrl: 'https://box.local:4878',
    });

    expect(parsePairingPayload('GVP-12345678')).toEqual({ code: 'GVP-12345678' });
    expect(parsePairingPayload('#pair=ABCDEF1234')).toEqual({ code: 'ABCDEF1234' });
  });

  test('rejects invalid codes, rejects plaintext remote http/ws URLs, and supports url= param', () => {
    expect(parsePairingPayload('')).toBeNull();
    expect(parsePairingPayload('not a code!')).toBeNull();
    expect(parsePairingPayload('https://example.com/no-pair-here')).toBeNull();

    // Unsafe javascript: and plaintext remote http:// or ws:// daemon URLs are stripped
    expect(parsePairingPayload('#pair=SAFE123456&daemon=javascript:alert(1)')).toEqual({ code: 'SAFE123456' });
    expect(parsePairingPayload('#pair=SAFE123456&daemon=ws://evil.example:4878')).toEqual({ code: 'SAFE123456' });
    expect(parsePairingPayload('http://attacker.example:4878/#pair=GVP-123456')).toEqual({ code: 'GVP-123456' });

    // Local loopback HTTP and explicit HTTPS via url= param are accepted
    expect(parsePairingPayload('http://127.0.0.1:4878/#pair=GVP-123456')).toEqual({
      code: 'GVP-123456',
      daemonUrl: 'http://127.0.0.1:4878',
    });
    expect(parsePairingPayload('#pair=GVP-123456&url=https://box.ts.net:4878')).toEqual({
      code: 'GVP-123456',
      daemonUrl: 'https://box.ts.net:4878',
    });
  });

  test('extracts deduplicated mod-memory IDs (mem_<id>) and mem:/memory: citations', () => {
    const ids = extractMemoryIdsFromText('Saved mem_a1b2c3d4-e; also mem:abc_123, memory:def-456, and mem_a1b2c3d4-e.');
    expect(ids).toEqual(['mem_a1b2c3d4-e', 'abc_123', 'def-456']);
    expect(extractMemoryIdsFromText('No citations here.')).toEqual([]);
  });
});
