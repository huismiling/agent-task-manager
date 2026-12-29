import * as zlib from 'node:zlib';

export interface ParsedCsvTable {
  headers: string[];
  rows: string[][];
  delimiter: string;
}

export interface ParsedXlsxSheet {
  name: string;
  rows: string[][];
}

export interface ParsedPptxSlide {
  index: number;
  title?: string;
  paragraphs: string[];
}

export interface ParsedDocxBlock {
  type: 'heading' | 'paragraph' | 'table';
  level?: number;
  text?: string;
  rows?: string[][];
}

export function escapeHtmlText(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Pure-Node ZIP archive entry reader (supports Stored method 0 and Deflated method 8).
 * Used to inspect .docx, .xlsx, and .pptx documents without native dependencies.
 */
export function readZipEntries(buf: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  if (buf.length < 22) return entries;

  // Locate End of Central Directory (EOCD) signature 0x06054b50 from end of file
  const minPos = Math.max(0, buf.length - 65_557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return entries;

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let ptr = cdOffset;

  for (let i = 0; i < totalEntries && ptr + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const name = buf.toString('utf8', ptr + 46, ptr + 46 + nameLen);
    ptr += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/')) continue;
    if (localHeaderOffset + 30 > buf.length) continue;
    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) continue;

    const slice = buf.subarray(dataStart, dataEnd);
    try {
      if (method === 0) {
        entries.set(name, Buffer.from(slice));
      } else if (method === 8) {
        entries.set(name, zlib.inflateRawSync(slice));
      }
    } catch {
      // skip corrupt entry
    }
  }

  return entries;
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec: string) =>
      String.fromCodePoint(Number.parseInt(dec, 10)),
    )
    .replace(/&amp;/g, '&');
}

/**
 * Extracts structured headings, paragraphs, and tables from a Word (.docx) buffer.
 */
export function parseDocxBuffer(buf: Buffer): ParsedDocxBlock[] {
  const entries = readZipEntries(buf);
  const xmlBuf = entries.get('word/document.xml');
  if (!xmlBuf) return [];
  const xml = xmlBuf.toString('utf8');

  const bodyMatch = xml.match(/<w:body\b[^>]*>([\s\S]*?)<\/w:body>/);
  const body = bodyMatch ? bodyMatch[1] : xml;

  const extractParagraphText = (pXml: string): string => {
    const tokens = pXml.match(/<w:t\b[^>]*>[\s\S]*?<\/w:t>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>/g) ?? [];
    return tokens
      .map((tok) => {
        if (tok.startsWith('<w:tab')) return '\t';
        if (tok.startsWith('<w:br')) return '\n';
        return decodeXmlEntities(tok.replace(/^<w:t\b[^>]*>|<\/w:t>$/g, ''));
      })
      .join('');
  };

  const blocks: ParsedDocxBlock[] = [];
  // Scan top-level <w:p> and <w:tbl> elements in document order
  let pos = 0;
  while (pos < body.length) {
    const nextP = body.indexOf('<w:p', pos);
    const nextTbl = body.indexOf('<w:tbl', pos);
    const pValid = nextP >= 0 && (body[nextP + 4] === '>' || body[nextP + 4] === ' ' || body[nextP + 4] === '/');
    const tblValid = nextTbl >= 0 && (body[nextTbl + 6] === '>' || body[nextTbl + 6] === ' ');

    if (!pValid && !tblValid) {
      if (nextP < 0 && nextTbl < 0) break;
      pos = Math.min(nextP >= 0 ? nextP + 4 : Infinity, nextTbl >= 0 ? nextTbl + 6 : Infinity);
      continue;
    }

    if (tblValid && (!pValid || nextTbl < nextP)) {
      const endTbl = body.indexOf('</w:tbl>', nextTbl);
      if (endTbl < 0) break;
      const tblXml = body.slice(nextTbl, endTbl + 8);
      const rows: string[][] = [];
      for (const trMatch of tblXml.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g)) {
        const cells: string[] = [];
        for (const tcMatch of trMatch[1].matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g)) {
          const ps = Array.from(tcMatch[1].matchAll(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g)).map((m) =>
            extractParagraphText(m[0]).trim(),
          );
          cells.push(ps.filter(Boolean).join('\n'));
        }
        if (cells.length > 0) rows.push(cells);
      }
      if (rows.length > 0) {
        blocks.push({ type: 'table', rows });
      }
      pos = endTbl + 8;
    } else {
      const selfClose = body.indexOf('/>', nextP);
      const openEnd = body.indexOf('>', nextP);
      if (openEnd < 0) break;
      if (selfClose >= 0 && selfClose < openEnd) {
        pos = selfClose + 2;
        continue;
      }
      const endP = body.indexOf('</w:p>', openEnd);
      if (endP < 0) break;
      const pXml = body.slice(nextP, endP + 6);
      const text = extractParagraphText(pXml).trim();
      if (text) {
        const styleM = pXml.match(/<w:pStyle\b[^>]*w:val="([^"]+)"/i);
        const headingM = styleM?.[1].match(/^(?:Heading|Title)(\d)?$/i);
        if (headingM) {
          const level = headingM[1] ? Math.min(6, Math.max(1, Number(headingM[1]))) : 1;
          blocks.push({ type: 'heading', level, text });
        } else {
          blocks.push({ type: 'paragraph', text });
        }
      }
      pos = endP + 6;
    }
  }

  return blocks;
}

function colLettersToIndex(letters: string): number {
  let idx = 0;
  for (const ch of letters.toUpperCase()) {
    idx = idx * 26 + (ch.charCodeAt(0) - 64);
  }
  return idx - 1;
}

/**
 * Extracts sheets and rows from an Excel (.xlsx) buffer.
 */
export function parseXlsxBuffer(buf: Buffer): ParsedXlsxSheet[] {
  const entries = readZipEntries(buf);
  const sharedStrings: string[] = [];
  const sstBuf = entries.get('xl/sharedStrings.xml');
  if (sstBuf) {
    const sstXml = sstBuf.toString('utf8');
    for (const siMatch of sstXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      const parts = Array.from(siMatch[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)).map((m) =>
        decodeXmlEntities(m[1]),
      );
      sharedStrings.push(parts.join(''));
    }
  }

  // Map sheet names from xl/workbook.xml
  const sheetNames: string[] = [];
  const wbBuf = entries.get('xl/workbook.xml');
  if (wbBuf) {
    const wbXml = wbBuf.toString('utf8');
    for (const m of wbXml.matchAll(/<sheet\b[^>]*name="([^"]+)"/g)) {
      sheetNames.push(decodeXmlEntities(m[1]));
    }
  }

  const sheetFiles = Array.from(entries.keys())
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number(a.match(/sheet(\d+)/i)?.[1] ?? 0);
      const nb = Number(b.match(/sheet(\d+)/i)?.[1] ?? 0);
      return na - nb;
    });

  const sheets: ParsedXlsxSheet[] = [];
  for (let i = 0; i < sheetFiles.length; i++) {
    const xml = entries.get(sheetFiles[i])?.toString('utf8') ?? '';
    const rows: string[][] = [];
    for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const rowCells: string[] = [];
      let fallbackCol = 0;
      for (const cMatch of rowMatch[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = cMatch[1];
        const inner = cMatch[2];
        const refM = attrs.match(/\br="([A-Z]+)\d+"/i);
        const colIdx = refM ? colLettersToIndex(refM[1]) : fallbackCol;
        fallbackCol = colIdx + 1;

        const typeM = attrs.match(/\bt="([^"]+)"/);
        const cellType = typeM?.[1] ?? '';

        let val = '';
        if (cellType === 's') {
          const vM = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
          const idx = vM ? Number(vM[1].trim()) : -1;
          val = sharedStrings[idx] ?? '';
        } else if (cellType === 'inlineStr') {
          const parts = Array.from(inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)).map((m) =>
            decodeXmlEntities(m[1]),
          );
          val = parts.join('');
        } else {
          const vM = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
          val = vM ? decodeXmlEntities(vM[1]) : '';
          if (cellType === 'b') val = val === '1' ? 'TRUE' : 'FALSE';
        }

        while (rowCells.length <= colIdx) rowCells.push('');
        rowCells[colIdx] = val;
      }
      if (rowCells.some((c) => c !== '')) {
        rows.push(rowCells);
      }
    }
    sheets.push({
      name: sheetNames[i] || `Sheet ${i + 1}`,
      rows,
    });
  }

  return sheets;
}

/**
 * Extracts ordered slide text from a PowerPoint (.pptx) buffer.
 */
export function parsePptxBuffer(buf: Buffer): ParsedPptxSlide[] {
  const entries = readZipEntries(buf);
  const slideFiles = Array.from(entries.keys())
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number(a.match(/slide(\d+)/i)?.[1] ?? 0);
      const nb = Number(b.match(/slide(\d+)/i)?.[1] ?? 0);
      return na - nb;
    });

  const slides: ParsedPptxSlide[] = [];
  for (let i = 0; i < slideFiles.length; i++) {
    const xml = entries.get(slideFiles[i])?.toString('utf8') ?? '';
    const paragraphs: string[] = [];
    for (const pMatch of xml.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)) {
      const texts = Array.from(pMatch[1].matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g)).map((m) =>
        decodeXmlEntities(m[1]),
      );
      const line = texts.join('').trim();
      if (line) paragraphs.push(line);
    }
    slides.push({
      index: i + 1,
      title: paragraphs[0],
      paragraphs: paragraphs.slice(1),
    });
  }
  return slides;
}

/**
 * RFC 4180 CSV/TSV parser supporting quoted fields, embedded commas, and escaped double quotes.
 */
export function parseCsvText(text: string, forcedDelimiter?: string): ParsedCsvTable {
  const cleaned = text.replace(/^\uFEFF/, '');
  const firstLine = cleaned.split(/\r?\n/, 1)[0] ?? '';
  const delimiter =
    forcedDelimiter ??
    (firstLine.includes('\t') && !firstLine.includes(',') ? '\t' : ',');

  const allRows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (cleaned[i + 1] === '\n') i++;
      row.push(cell);
      allRows.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      allRows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    allRows.push(row);
  }

  const nonEmpty = allRows.filter((r) => r.some((c) => c.trim() !== ''));
  if (nonEmpty.length === 0) {
    return { headers: [], rows: [], delimiter };
  }
  const headers = nonEmpty[0];
  const rows = nonEmpty.slice(1);
  return { headers, rows, delimiter };
}

/**
 * Clean GFM Markdown-to-HTML renderer (headings, tables, fenced code blocks, task lists,
 * blockquotes, lists, bold/italic/strikethrough/inline-code, links & images).
 */
export function renderMarkdownToHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let i = 0;

  const renderInline = (raw: string): string => {
    const placeholders: string[] = [];
    const stash = (html: string) => {
      const idx = placeholders.length;
      placeholders.push(html);
      return `\u0000MD_${idx}\u0000`;
    };

    // Inline code
    let text = raw.replace(/`([^`\n]+)`/g, (_, code: string) =>
      stash(`<code class="md-inline-code">${escapeHtmlText(code)}</code>`),
    );

    // Images: ![alt](src)
    text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, (_, alt: string, src: string, title?: string) =>
      stash(
        `<img class="md-img" src="${escapeHtmlText(src)}" alt="${escapeHtmlText(alt)}"${title ? ` title="${escapeHtmlText(title)}"` : ''} />`,
      ),
    );

    // Links: [label](href)
    text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, (_, label: string, href: string, title?: string) => {
      const safeHref = /^\s*javascript:/i.test(href) ? '#' : href;
      return stash(
        `<a href="${escapeHtmlText(safeHref)}"${title ? ` title="${escapeHtmlText(title)}"` : ''} target="_blank" rel="noopener noreferrer">${escapeHtmlText(label)}</a>`,
      );
    });

    text = escapeHtmlText(text);
    text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    text = text.replace(/__([^_]+)__/g, '<strong>$1</strong>');
    text = text.replace(/~~([^~]+)~~/g, '<del>$1</del>');
    text = text.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '<em>$1</em>');

    return text.replace(/\u0000MD_(\d+)\u0000/g, (_, idxStr: string) => placeholders[Number(idxStr)] ?? '');
  };

  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block
    const fenceM = line.match(/^(`{3,}|~{3,})([\w-]*)\s*$/);
    if (fenceM) {
      const fence = fenceM[1];
      const lang = fenceM[2] || '';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].startsWith(fence)) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      out.push(
        `<div class="md-code-wrap">${lang ? `<div class="md-code-lang">${escapeHtmlText(lang)}</div>` : ''}<pre class="md-pre"><code>${escapeHtmlText(codeLines.join('\n'))}</code></pre></div>`,
      );
      continue;
    }

    // Heading
    const headingM = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (headingM) {
      const level = headingM[1].length;
      out.push(`<h${level}>${renderInline(headingM[2])}</h${level}>`);
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)\s*$/.test(line.trim())) {
      out.push('<hr />');
      i++;
      continue;
    }

    // GFM Table
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[i + 1])
    ) {
      const splitRow = (r: string) =>
        r
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim());
      const headers = splitRow(line);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        bodyRows.push(splitRow(lines[i]));
        i++;
      }
      out.push(
        `<div class="table-scroll"><table class="md-table"><thead><tr>${headers
          .map((h) => `<th>${renderInline(h)}</th>`)
          .join('')}</tr></thead><tbody>${bodyRows
          .map(
            (r) =>
              `<tr>${headers
                .map((_, ci) => `<td>${renderInline(r[ci] ?? '')}</td>`)
                .join('')}</tr>`,
          )
          .join('')}</tbody></table></div>`,
      );
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      out.push(`<blockquote>${renderMarkdownToHtml(quoteLines.join('\n'))}</blockquote>`);
      continue;
    }

    // Unordered or task list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const content = lines[i].replace(/^\s*[-*+]\s+/, '');
        const taskM = content.match(/^\[([ xX])\]\s+(.*)$/);
        if (taskM) {
          const checked = taskM[1].toLowerCase() === 'x';
          items.push(
            `<li class="md-task"><input type="checkbox" disabled ${checked ? 'checked' : ''} /> ${renderInline(taskM[2])}</li>`,
          );
        } else {
          items.push(`<li>${renderInline(content)}</li>`);
        }
        i++;
      }
      out.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    // Paragraph
    const paraLines: string[] = [line];
    i++;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(?:#{1,6}\s|`{3,}|~{3,}|>\s?|\s*[-*+]\s+|\s*\d+\.\s+|---+$|\*\*\*+$)/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    out.push(`<p>${paraLines.map(renderInline).join('<br />')}</p>`);
  }

  return out.join('\n');
}
