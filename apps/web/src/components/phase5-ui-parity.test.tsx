import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { createInitialClientState, GoodVibesClient } from '@goodvibes/client-runtime';
import type { MessageRecord } from '@goodvibes/contracts';
import {
  detectDocumentKind,
  parseDocxDocument,
  parsePdfDocument,
  parsePptxDocument,
  parseSafeZipArchive,
  parseXlsxDocument,
} from '../lib/document-parsers.ts';
import { subscribeDesktopMenuEvents } from '../lib/desktop-bridge.ts';
import {
  createTerminalBackend,
  readTerminalTheme,
  type GhosttyWasmRuntime,
} from '../lib/terminal-backend.ts';
import { VoiceStreamClient, type VoiceRpcCaller } from '../lib/voice-stream-client.ts';
import { ArtifactsPanel, extractSessionArtifacts } from './ArtifactsPanel.tsx';
import { CloudflareOperatorPanel } from './CloudflareOperatorPanel.tsx';
import { DaemonOpsPanel } from './DaemonOpsPanel.tsx';
import { DocumentArtifactViewer } from './DocumentArtifactViewer.tsx';
import { DriversAndContextPanel } from './DriversAndContextPanel.tsx';
import { ObservabilityOperatorPanel } from './ObservabilityOperatorPanel.tsx';
import { OidcAdminPanel, buildOidcStartUrl } from './OidcSsoControls.tsx';
import { PlacesView } from './PlacesView.tsx';
import { SessionOpsPanel } from './SessionOpsPanel.tsx';
import { XtermTerminal } from './XtermTerminal.tsx';

const noop = (): void => {};

/** Build a valid Stored (method 0) ZIP archive in pure TypeScript for OOXML tests. */
function buildStoredZip(entries: Readonly<Record<string, string>>): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(entries)) {
    const nameBytes = encoder.encode(name);
    const dataBytes = encoder.encode(content);

    const local = new Uint8Array(30 + nameBytes.length + dataBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 0, true); // stored
    lv.setUint32(18, dataBytes.length, true);
    lv.setUint32(22, dataBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(dataBytes, 30 + nameBytes.length);
    localParts.push(local);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(20, dataBytes.length, true);
    cv.setUint32(24, dataBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    cdParts.push(cd);

    offset += local.length;
  }

  const cdSize = cdParts.reduce((sum, p) => sum + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, Object.keys(entries).length, true);
  ev.setUint16(10, Object.keys(entries).length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + cdSize + eocd.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.length;
  }
  for (const p of cdParts) {
    out.set(p, pos);
    pos += p.length;
  }
  out.set(eocd, pos);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin);
}

function buildMinimalPdf(lines: readonly string[]): Uint8Array {
  const escaped = lines.map((line) =>
    line.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)'),
  );
  const streamBody = `BT\n/F1 12 Tf\n${escaped.map((l) => `(${l}) Tj T*`).join('\n')}\nET`;
  const pdf = [
    '%PDF-1.4',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >> endobj',
    `4 0 obj << /Length ${streamBody.length} >>\nstream\n${streamBody}\nendstream\nendobj`,
    '%%EOF',
  ].join('\n');
  return new TextEncoder().encode(pdf);
}

describe('Phase 5 D4: Voice RPC parity, PlacesView 7 channels & zero phantom relay URL', () => {
  test('VoiceStreamClient calls real voice.capture.status & voice.spoken.status and never calls phantom voice.spoken.bargeIn', async () => {
    const called: string[] = [];
    const caller: VoiceRpcCaller = {
      async call<T = unknown>(method: string): Promise<T> {
        called.push(method);
        if (method === 'voice.capture.status') {
          return {
            active: true,
            activeSessionId: 'cap_99',
            backend: 'parecord',
            noiseSuppressionSupported: true,
          } as T;
        }
        if (method === 'voice.spoken.status') {
          return {
            active: true,
            activeSessionId: 'spk_99',
            chunkCount: 4,
            interrupted: false,
          } as T;
        }
        if (method === 'voice.spoken.start') return { sessionId: 'spk_99' } as T;
        if (method === 'voice.spoken.interrupt') return { interrupted: true } as T;
        throw new Error(`Unexpected voice RPC: ${method}`);
      },
    };

    const voice = new VoiceStreamClient(caller);
    const cap = await voice.fetchCaptureStatus();
    expect(cap.captureId).toBe('cap_99');
    expect(cap.backend).toBe('parecord');
    expect(cap.state).toBe('capturing');

    await voice.startSpoken('alloy');
    const spk = await voice.fetchSpokenStatus();
    expect(spk.sessionId).toBe('spk_99');
    expect(spk.chunkCount).toBe(4);
    expect(spk.state).toBe('speaking');

    const interrupted = await voice.bargeInSpoken();
    expect(interrupted).toBe(true);
    expect(called).toEqual([
      'voice.capture.status',
      'voice.spoken.start',
      'voice.spoken.status',
      'voice.spoken.interrupt',
    ]);
    expect(called).not.toContain('voice.spoken.bargeIn');

    const voiceClientSrc = readFileSync(resolve('apps/web/src/lib/voice-stream-client.ts'), 'utf8');
    expect(voiceClientSrc).not.toContain('voice.spoken.bargeIn');
  });

  test('PlacesView renders all 7 channel kinds, remove/toggle controls, and zero relay.goodvibes.dev defaults', () => {
    const channelsHtml = renderToStaticMarkup(
      <PlacesView
        client={null}
        state={createInitialClientState()}
        initialTab="channels"
        onNotify={noop}
      />,
    );
    expect(channelsHtml).toContain('Webhook');
    expect(channelsHtml).toContain('Slack');
    expect(channelsHtml).toContain('Discord');
    expect(channelsHtml).toContain('Telegram');
    expect(channelsHtml).toContain('WhatsApp');
    expect(channelsHtml).toContain('ntfy');
    expect(channelsHtml).toContain('Home Assistant');

    const remoteHtml = renderToStaticMarkup(
      <PlacesView
        client={null}
        state={createInitialClientState()}
        initialTab="remote"
        onNotify={noop}
      />,
    );
    expect(remoteHtml).not.toContain('relay.goodvibes.dev');
    expect(remoteHtml).toContain('No relay URL configured');

    const placesSrc = readFileSync(resolve('apps/web/src/components/PlacesView.tsx'), 'utf8');
    expect(placesSrc).not.toContain('relay.goodvibes.dev');
    expect(placesSrc).toContain('channels.removeProfile');
  });
});

describe('Phase 5 D4: Lazy Operator Panels (all 64 ui-planned RPCs + D3/D4 surfaces)', () => {
  test('CloudflareOperatorPanel, ObservabilityOperatorPanel, DaemonOpsPanel, DriversAndContextPanel, SessionOpsPanel & OidcAdminPanel render cleanly', () => {
    const cfHtml = renderToStaticMarkup(
      <CloudflareOperatorPanel client={null} accountId="acc_1" onChangeAccountId={noop} onNotify={noop} />,
    );
    expect(cfHtml).toContain('cloudflare-operator-panel');
    expect(cfHtml).toContain('Cloudflare Control Plane');

    const obsHtml = renderToStaticMarkup(
      <ObservabilityOperatorPanel client={null} connected={false} onNotify={noop} />,
    );
    expect(obsHtml).toContain('observability-operator-panel');
    expect(obsHtml).toContain('OpenTelemetry (OTLP)');
    expect(obsHtml).toContain('Decision Calibration');

    const opsHtml = renderToStaticMarkup(
      <DaemonOpsPanel client={null} connected={false} onNotify={noop} />,
    );
    expect(opsHtml).toContain('daemon-ops-panel');
    expect(opsHtml).toContain('Boot Status');
    expect(opsHtml).toContain('Power Policy');

    const drvHtml = renderToStaticMarkup(
      <DriversAndContextPanel client={null} connected={false} onNotify={noop} />,
    );
    expect(drvHtml).toContain('drivers-and-context-panel');
    expect(drvHtml).toContain('CLI Harness Auth Flows');
    expect(drvHtml).toContain('Provider Context Window Overrides');

    const sessHtml = renderToStaticMarkup(
      <SessionOpsPanel client={null} activeSessionId="sess_demo" onNotify={noop} />,
    );
    expect(sessHtml).toContain('session-ops-panel');
    expect(sessHtml).toContain('Compact Session');
    expect(sessHtml).toContain('Restore Checkpoint');

    const oidcHtml = renderToStaticMarkup(
      <OidcAdminPanel client={null} connected={false} onNotify={noop} />,
    );
    expect(oidcHtml).toContain('oidc-admin-panel');
    expect(oidcHtml).toContain('Self-Hosted OIDC SSO');
    expect(buildOidcStartUrl('ws://127.0.0.1:4878/ws')).toBe('http://127.0.0.1:4878/api/auth/oidc/start');
    expect(buildOidcStartUrl('javascript:alert(1)')).toBeNull();
  });

  test('subscribeDesktopMenuEvents delivers goodvibes:switch-host events cleanly', () => {
    const switched: string[] = [];
    const prevWin = globalThis.window;
    const listeners = new Map<string, Set<(ev: Event) => void>>();
    const fakeWin = {
      addEventListener(type: string, fn: (ev: Event) => void) {
        const set = listeners.get(type) ?? new Set<(ev: Event) => void>();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener(type: string, fn: (ev: Event) => void) {
        listeners.get(type)?.delete(fn);
      },
    };
    Object.defineProperty(globalThis, 'window', { value: fakeWin, configurable: true, writable: true });
    try {
      const unsub = subscribeDesktopMenuEvents({
        onSwitchHost: (hostId) => {
          switched.push(hostId);
        },
      });
      const handlers = listeners.get('goodvibes:switch-host') ?? new Set();
      for (const fn of handlers) {
        fn(new CustomEvent('goodvibes:switch-host', { detail: { hostId: 'gpu-box' } }));
        fn(new CustomEvent('goodvibes:switch-host', { detail: { host_id: 'mac-studio' } }));
      }
      unsub();
      expect(switched).toEqual(['gpu-box', 'mac-studio']);
    } finally {
      Object.defineProperty(globalThis, 'window', { value: prevWin, configurable: true, writable: true });
    }
  });
});

describe('Phase 5 D4: TerminalBackend (libghostty WASM + xterm fallback) & Tauri CSP', () => {
  test('createTerminalBackend selects ghostty-wasm when runtime loader succeeds and falls back cleanly to xterm when unavailable', async () => {
    const fedChunks: string[] = [];
    const decoder = new TextDecoder();
    const stubRuntime: GhosttyWasmRuntime = {
      feed(bytes) {
        fedChunks.push(decoder.decode(bytes));
      },
      resize() {},
      snapshotLines() {
        return ['ghostty$ echo ok', 'ok'];
      },
      reset() {
        fedChunks.length = 0;
      },
      dispose() {},
    };

    const prevDoc = globalThis.document;
    Object.defineProperty(globalThis, 'document', { value: {}, configurable: true, writable: true });
    try {
      const selected = await createTerminalBackend({
        convertEol: false,
        theme: readTerminalTheme(),
        preference: 'auto',
        ghosttyRuntimeLoader: async () => stubRuntime,
      });
      expect(selected.backend.kind).toBe('ghostty-wasm');
      expect(selected.fallbackReason).toBeUndefined();
      selected.backend.write('hello ghostty');
      expect(fedChunks).toEqual(['hello ghostty']);
      expect(selected.backend.extractRecentText()).toContain('ghostty$ echo ok');
      selected.backend.dispose();

      // Automatic fallback when libghostty WASM is not provisioned
      const fallback = await createTerminalBackend({
        convertEol: false,
        theme: readTerminalTheme(),
        preference: 'auto',
        ghosttyRuntimeLoader: async () => null,
      });
      expect(fallback.backend.kind).toBe('xterm');
      expect(fallback.fallbackReason).toContain('libghostty');
      fallback.backend.dispose();
    } finally {
      Object.defineProperty(globalThis, 'document', { value: prevDoc, configurable: true, writable: true });
    }

    // XtermTerminal preserves [data-terminal-surface="true"] for shortcut-registry passthrough
    const client = new GoodVibesClient({ wsUrl: 'ws://127.0.0.1:1/ws', reconnect: false });
    const termHtml = renderToStaticMarkup(
      <XtermTerminal client={client} ptyId="pty_1" onNotify={noop} onKill={noop} />,
    );
    expect(termHtml).toContain('data-terminal-surface="true"');
    client.dispose();
  });

  test('tauri.conf.json CSP allows wasm-unsafe-eval and blob workers while preserving strict object-src none', () => {
    const conf = JSON.parse(readFileSync(resolve('apps/desktop/src-tauri/tauri.conf.json'), 'utf8')) as {
      app?: { security?: { csp?: string } };
    };
    const csp = conf.app?.security?.csp ?? '';
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(csp).toContain("worker-src 'self' blob:");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toContain("'unsafe-eval'");
  });
});

describe('Phase 5 D4: Self-hosted PDF & sanitized Office (DOCX/XLSX/PPTX) viewers + XSS safety', () => {
  test('parses PDF, DOCX, XLSX, and PPTX safely, rejects path traversal, and escapes XSS payloads in React output', async () => {
    const xssPayload = '<script>alert("xss")</script><img src=x onerror=alert(1)>';

    // 1. PDF parse + XSS-safe React rendering
    const pdfBytes = buildMinimalPdf(['Quarterly Report', xssPayload]);
    const parsedPdf = await parsePdfDocument(pdfBytes);
    expect(parsedPdf.kind).toBe('pdf');
    expect(parsedPdf.pages.length).toBe(1);
    expect(parsedPdf.pages[0]?.lines).toContain('Quarterly Report');
    const pdfHtml = renderToStaticMarkup(
      <DocumentArtifactViewer kind="pdf" title="report.pdf" preParsed={parsedPdf} />,
    );
    expect(pdfHtml).toContain('Quarterly Report');
    expect(pdfHtml).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
    expect(pdfHtml).not.toContain('<script>');
    expect(pdfHtml).not.toContain('<img src=x');

    // 2. DOCX parse + XSS-safe React rendering
    const docxZip = buildStoredZip({
      'word/document.xml': `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Architecture Spec</w:t></w:r></w:p><w:p><w:r><w:t>&lt;script&gt;alert("docx")&lt;/script&gt;</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Col A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Col B</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>`,
    });
    const parsedDocx = await parseDocxDocument(docxZip);
    expect(parsedDocx.blocks.length).toBe(3);
    const docxHtml = renderToStaticMarkup(
      <DocumentArtifactViewer kind="docx" title="spec.docx" preParsed={parsedDocx} />,
    );
    expect(docxHtml).toContain('Architecture Spec');
    expect(docxHtml).toContain('Col A');
    expect(docxHtml).toContain('&lt;script&gt;alert(&quot;docx&quot;)&lt;/script&gt;');
    expect(docxHtml).not.toContain('<script>');

    // 3. XLSX parse + XSS-safe React rendering
    const xlsxZip = buildStoredZip({
      'xl/workbook.xml': `<workbook><sheets><sheet name="Metrics" sheetId="1"/></sheets></workbook>`,
      'xl/sharedStrings.xml': `<sst><si><t>Latency</t></si><si><t>&lt;img src=x onerror=alert(2)&gt;</t></si></sst>`,
      'xl/worksheets/sheet1.xml': `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>12.5</v></c></row><row r="2"><c r="A2" t="s"><v>1</v></c></row></sheetData></worksheet>`,
    });
    const parsedXlsx = await parseXlsxDocument(xlsxZip);
    expect(parsedXlsx.sheets[0]?.name).toBe('Metrics');
    const xlsxHtml = renderToStaticMarkup(
      <DocumentArtifactViewer kind="xlsx" title="metrics.xlsx" preParsed={parsedXlsx} />,
    );
    expect(xlsxHtml).toContain('Metrics');
    expect(xlsxHtml).toContain('Latency');
    expect(xlsxHtml).toContain('12.5');
    expect(xlsxHtml).not.toContain('<img src=x');

    // 4. PPTX parse + XSS-safe React rendering
    const pptxZip = buildStoredZip({
      'ppt/slides/slide1.xml': `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:t>Release Roadmap</a:t></a:p><a:p><a:t>&lt;script&gt;evil()&lt;/script&gt;</a:t></a:p></p:sld>`,
    });
    const parsedPptx = await parsePptxDocument(pptxZip);
    expect(parsedPptx.slides[0]?.title).toBe('Release Roadmap');
    const pptxHtml = renderToStaticMarkup(
      <DocumentArtifactViewer kind="pptx" title="roadmap.pptx" preParsed={parsedPptx} />,
    );
    expect(pptxHtml).toContain('Release Roadmap');
    expect(pptxHtml).not.toContain('<script>');

    // 5. ZIP path-traversal attack MUST fail closed
    const traversalZip = buildStoredZip({
      '../escape.xml': '<evil/>',
    });
    await expect(parseSafeZipArchive(traversalZip)).rejects.toThrow(/unsafe archive path/i);

    // 6. ArtifactsPanel recognizes PDF & Office attachments cleanly
    expect(detectDocumentKind('application/pdf', 'a.pdf')).toBe('pdf');
    expect(detectDocumentKind('', 'notes.docx')).toBe('docx');
    expect(detectDocumentKind('', 'budget.xlsx')).toBe('xlsx');
    expect(detectDocumentKind('', 'deck.pptx')).toBe('pptx');

    const msgWithDocs: MessageRecord = {
      id: 'msg_docs_1',
      sessionId: 'sess_1',
      role: 'user',
      content: 'See attached files',
      createdAt: 1000,
      updatedAt: 1000,
      deliveryState: 'sent',
      attachments: [
        {
          id: 'att_pdf',
          name: 'report.pdf',
          mimeType: 'application/pdf',
          sizeBytes: pdfBytes.length,
          dataBase64: bytesToBase64(pdfBytes),
        },
        {
          id: 'att_docx',
          name: 'spec.docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          sizeBytes: docxZip.length,
          dataBase64: bytesToBase64(docxZip),
        },
      ],
    };
    const extracted = extractSessionArtifacts([msgWithDocs]);
    expect(extracted.map((a) => a.language)).toEqual(['pdf', 'docx']);

    const panelHtml = renderToStaticMarkup(
      <ArtifactsPanel open={true} messages={[msgWithDocs]} onClose={noop} onNotify={noop} />,
    );
    expect(panelHtml).toContain('Attachment: report.pdf');
    expect(panelHtml).toContain('Attachment: spec.docx');

    // Confirm zero dangerouslySetInnerHTML in DocumentArtifactViewer
    const viewerSrc = readFileSync(resolve('apps/web/src/components/DocumentArtifactViewer.tsx'), 'utf8');
    expect(viewerSrc).not.toContain('dangerouslySetInnerHTML');
  });
});
