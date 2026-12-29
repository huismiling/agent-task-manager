import assert from 'node:assert/strict';
import test from 'node:test';
import * as zlib from 'node:zlib';
import {
  parseCsvText,
  parseDocxBuffer,
  parsePptxBuffer,
  parseXlsxBuffer,
  readZipEntries,
  renderMarkdownToHtml,
} from '../packages/core/dist/index.js';

/** Minimal ZIP builder for testing DOCX/XLSX/PPTX parsers with real Deflate compression */
function buildTestZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const compBuf = zlib.deflateRawSync(rawBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, compBuf);
    centralParts.push(central);
    offset += local.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(centralParts.length, 8);
  eocd.writeUInt16LE(centralParts.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('parseCsvText handles quoted commas, escaped quotes, and TSV auto-detection', () => {
  const csv = 'Name,Score,Note\n"Alice, A.",98,"Said ""great"""\nBob,87,OK\n';
  const parsed = parseCsvText(csv);
  assert.deepEqual(parsed.headers, ['Name', 'Score', 'Note']);
  assert.deepEqual(parsed.rows, [
    ['Alice, A.', '98', 'Said "great"'],
    ['Bob', '87', 'OK'],
  ]);

  const tsv = 'Model\tLatency\nGPT-5\t120\n';
  const parsedTsv = parseCsvText(tsv);
  assert.equal(parsedTsv.delimiter, '\t');
  assert.deepEqual(parsedTsv.headers, ['Model', 'Latency']);
  assert.deepEqual(parsedTsv.rows, [['GPT-5', '120']]);
});

test('renderMarkdownToHtml renders headings, tables, code blocks, task lists, and blocks javascript: URLs', () => {
  const md = [
    '# Report Title',
    '',
    '- [x] Done item',
    '- [ ] Pending **item**',
    '',
    '| Model | Score |',
    '| --- | --- |',
    '| Gemini | 99 |',
    '',
    '```ts',
    'const x = 1 < 2;',
    '```',
    '',
    '[bad](javascript:alert(1)) [ok](https://example.com)',
  ].join('\n');

  const html = renderMarkdownToHtml(md);
  assert.match(html, /<h1>Report Title<\/h1>/);
  assert.match(html, /type="checkbox" disabled checked/);
  assert.match(html, /<strong>item<\/strong>/);
  assert.match(html, /<table class="md-table">/);
  assert.match(html, /const x = 1 &lt; 2;/);
  assert.doesNotMatch(html, /javascript:alert/);
  assert.match(html, /href="https:\/\/example\.com"/);
});

test('parseDocxBuffer, parseXlsxBuffer, and parsePptxBuffer parse real ZIP-compressed Office docs', () => {
  const docxZip = buildTestZip({
    'word/document.xml': `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Architecture Plan</w:t></w:r></w:p><w:p><w:r><w:t>Hello &amp; Welcome</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Key</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Val</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>GPU</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>A10</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>`,
  });
  assert.equal(readZipEntries(docxZip).has('word/document.xml'), true);
  const docxBlocks = parseDocxBuffer(docxZip);
  assert.equal(docxBlocks.length, 3);
  assert.deepEqual(docxBlocks[0], { type: 'heading', level: 1, text: 'Architecture Plan' });
  assert.deepEqual(docxBlocks[1], { type: 'paragraph', text: 'Hello & Welcome' });
  assert.deepEqual(docxBlocks[2], { type: 'table', rows: [['Key', 'Val'], ['GPU', 'A10']] });

  const xlsxZip = buildTestZip({
    'xl/workbook.xml': `<workbook><sheets><sheet name="Benchmarks" sheetId="1"/></sheets></workbook>`,
    'xl/sharedStrings.xml': `<sst><si><t>Model</t></si><si><t>Throughput</t></si><si><t>MLU370</t></si></sst>`,
    'xl/worksheets/sheet1.xml': `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>450</v></c></row></sheetData></worksheet>`,
  });
  const sheets = parseXlsxBuffer(xlsxZip);
  assert.equal(sheets.length, 1);
  assert.equal(sheets[0].name, 'Benchmarks');
  assert.deepEqual(sheets[0].rows, [
    ['Model', 'Throughput'],
    ['MLU370', '450'],
  ]);

  const pptxZip = buildTestZip({
    'ppt/slides/slide1.xml': `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:r><a:t>Q4 Summary</a:t></a:r></a:p><a:p><a:r><a:t>Latency reduced by 40%</a:t></a:r></a:p></p:sld>`,
  });
  const slides = parsePptxBuffer(pptxZip);
  assert.equal(slides.length, 1);
  assert.deepEqual(slides[0], {
    index: 1,
    title: 'Q4 Summary',
    paragraphs: ['Latency reduced by 40%'],
  });
});
