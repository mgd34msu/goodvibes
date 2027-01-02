import { expect, test } from 'bun:test';
import { officeTextPieces, partsOf, type OfficeKind } from './index.ts';

async function officeText(kind: OfficeKind, bytes: Uint8Array): Promise<string> {
  let text = '';
  for await (const piece of officeTextPieces(kind, partsOf(bytes))) text += piece;
  return text;
}

/** An archive whose files are not compressed. */
function archive(files: Readonly<Record<string, string>>): Uint8Array {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const path = Buffer.from(name);
    const data = Buffer.from(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(path.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(path.length, 28);
    entry.writeUInt32LE(offset, 42);
    parts.push(local, path, data);
    directory.push(entry, path);
    offset += local.length + path.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(Buffer.concat(directory).length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...parts, ...directory, end]));
}

const relations = (entries: Readonly<Record<string, readonly [type: string, target: string]>>): string =>
  `<Relationships>${Object.entries(entries).map(([id, [type, target]]) => `<Relationship Id="${id}" Type="http://x/${type}" Target="${target}"/>`).join('')}</Relationships>`;

test('Word: the text as it reads with its changes accepted, and what was noted on it', async () => {
  const p = (inner: string, style = ''): string => `<w:p><w:pPr>${style}</w:pPr>${inner}</w:p>`;
  const text = await officeText('docx', archive({
    '_rels/.rels': relations({ r1: ['officeDocument', '/word/document2.xml'] }),
    'word/_rels/document2.xml.rels': relations({ r1: ['footnotes', 'footnotes.xml'], r2: ['comments', 'comments.xml'], r3: ['hyperlink', 'https://shop.example/test'] }),
    'word/document2.xml': `<w:document><w:body>${[
      p('<w:r><w:t>Plan</w:t></w:r>', '<w:pStyle w:val="Heading2"/>'),
      p('<w:r><w:t xml:space="preserve">Ship </w:t></w:r><w:del><w:r><w:delText>never</w:delText></w:r></w:del><w:ins><w:r><w:t>soon</w:t><w:footnoteReference w:id="2"/></w:r></w:ins>'),
      p('<w:hyperlink r:id="r3"><w:r><w:t>test</w:t></w:r></w:hyperlink><w:r><w:commentReference w:id="0"/></w:r>', '<w:numPr><w:ilvl w:val="1"/></w:numPr>'),
      `<w:tbl><w:tr><w:tc>${p('<w:r><w:t>a|b</w:t></w:r>')}</w:tc><w:tc>${p('<w:r><w:t>c</w:t></w:r>')}</w:tc></w:tr></w:tbl>`,
    ].join('')}</w:body></w:document>`,
    'word/footnotes.xml': `<w:footnotes><w:footnote w:type="separator" w:id="0">${p('<w:r><w:t>-</w:t></w:r>')}</w:footnote><w:footnote w:id="2">${p('<w:r><w:t>In May.</w:t></w:r>')}</w:footnote></w:footnotes>`,
    'word/comments.xml': `<w:comments><w:comment w:id="0" w:author="Kim">${p('<w:r><w:t>How?</w:t></w:r>')}</w:comment></w:comments>`,
  }));
  expect(text).toBe('## Plan\n\nShip soon[^2]\n\n  - test <https://shop.example/test>[^comment-0]\n\n| a\\|b | c |\n| --- | --- |\n\n[^2]: In May.\n\n[^comment-0]: Kim: How?');
});

test('Excel: the sheets in their order, numbers as Excel shows them, and formulas without a result named', async () => {
  const sheet = (rows: string): string => `<worksheet><sheetData>${rows}</sheetData></worksheet>`;
  const text = await officeText('xlsx', archive({
    'xl/workbook.xml': '<workbook><sheets><sheet name="Second &amp; last" sheetId="1" r:id="rA"/><sheet name="Dates" sheetId="2" r:id="rB"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': relations({ rA: ['worksheet', 'worksheets/sheet2.xml'], rB: ['worksheet', 'worksheets/sheet1.xml'] }),
    'xl/styles.xml': '<styleSheet><numFmts><numFmt numFmtId="170" formatCode="[Red]yyyy\\-mm hh:mm"/><numFmt numFmtId="171" formatCode="&quot;$&quot;#,##0.00;[Red]&quot;$&quot;#,##0.00"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="170"/><xf numFmtId="46"/><xf numFmtId="10"/><xf numFmtId="171"/></cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml': sheet('<row r="1"><c r="A1" s="1"><v>46380</v></c><c r="B1" s="2"><v>46380.5</v></c><c r="D1" t="b"><v>1</v></c><c r="E1" s="3"><v>1.5625</v></c><c r="F1" s="4"><v>0.07</v></c><c r="G1"><v>0.30000000000000004</v></c><c r="H1" s="5"><v>-1234.5</v></c></row>'),
    'xl/worksheets/sheet2.xml': sheet('<row r="1"><c r="A1"/><c r="B1"><f>A1+1</f></c><c r="C1"><v>46380</v></c></row>'),
  }));
  expect(text).toBe('## Second & last\n\n|  |  | 46380 |\n| --- | --- | --- |\n\n## Dates\n\n| 2026-12-24 | 2026-12-24 12:00:00 |  | TRUE | 37:30:00 | 7.00% | 0.3 | -$1,234.50 |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n\n[An empty cell here can hold a formula: the file was saved without the results of some of its formulas.]');
});

test('PowerPoint: the slides in the order they are shown, with their tables and the speaker\'s notes', async () => {
  const text = await officeText('pptx', archive({
    'ppt/presentation.xml': '<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rB"/><p:sldId id="257" r:id="rA"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': relations({ rA: ['slide', 'slides/slide1.xml'], rB: ['slide', 'slides/slide2.xml'] }),
    'ppt/slides/slide1.xml': '<p:sld><a:p><a:r><a:t>End</a:t></a:r></a:p></p:sld>',
    'ppt/slides/slide2.xml': '<p:sld><a:p><a:r><a:t>Start</a:t></a:r></a:p><a:tbl><a:tr><a:tc><a:p><a:r><a:t>x</a:t></a:r></a:p></a:tc><a:tc><a:p><a:r><a:t>y</a:t></a:r></a:p></a:tc></a:tr></a:tbl></p:sld>',
    'ppt/slides/_rels/slide2.xml.rels': relations({ r1: ['notesSlide', '../notesSlides/notesSlide1.xml'] }),
    'ppt/notesSlides/notesSlide1.xml': '<p:notes><p:sp><p:ph type="body" idx="1"/><a:p><a:r><a:t>Say hello</a:t></a:r></a:p></p:sp><p:sp><p:ph type="sldNum"/><a:p><a:r><a:t>1</a:t></a:r></a:p></p:sp></p:notes>',
  }));
  expect(text).toBe('## Slide 1: Start\n\nx | y\n\nNotes: Say hello\n\n## Slide 2: End');
});
