import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  escapeHtmlText,
  parseCsvText,
  parseDocxBuffer,
  parsePptxBuffer,
  parseXlsxBuffer,
  renderMarkdownToHtml,
} from '@agent-hub/core';

export type PreviewKind =
  | 'html'
  | 'markdown'
  | 'csv'
  | 'json'
  | 'jsonl'
  | 'image'
  | 'svg'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'docx'
  | 'xlsx'
  | 'pptx'
  | 'diff'
  | 'xml';

const AUTO_PREVIEW_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.md',
  '.markdown',
  '.mdx',
  '.csv',
  '.tsv',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.ico',
  '.avif',
  '.mp4',
  '.webm',
  '.mov',
  '.m4v',
  '.ogv',
  '.mp3',
  '.wav',
  '.m4a',
  '.ogg',
  '.flac',
  '.aac',
  '.opus',
  '.pdf',
  '.docx',
  '.xlsx',
  '.pptx',
]);

const ALL_PREVIEW_EXTENSIONS = new Set([
  ...AUTO_PREVIEW_EXTENSIONS,
  '.json',
  '.jsonl',
  '.ndjson',
  '.diff',
  '.patch',
  '.xml',
]);

const TEXT_EDITABLE_KINDS = new Set<PreviewKind>([
  'html',
  'markdown',
  'csv',
  'json',
  'jsonl',
  'svg',
  'diff',
  'xml',
]);

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.opus': 'audio/opus',
};

export function isAutoPreviewableFile(filePath: string): boolean {
  return AUTO_PREVIEW_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export function isPreviewableFile(filePath: string): boolean {
  return ALL_PREVIEW_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export function detectPreviewKind(filePath: string): PreviewKind | null {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.html':
    case '.htm':
      return 'html';
    case '.md':
    case '.markdown':
    case '.mdx':
      return 'markdown';
    case '.csv':
    case '.tsv':
      return 'csv';
    case '.json':
      return 'json';
    case '.jsonl':
    case '.ndjson':
      return 'jsonl';
    case '.svg':
      return 'svg';
    case '.png':
    case '.jpg':
    case '.jpeg':
    case '.gif':
    case '.webp':
    case '.bmp':
    case '.ico':
    case '.avif':
      return 'image';
    case '.mp4':
    case '.webm':
    case '.mov':
    case '.m4v':
    case '.ogv':
      return 'video';
    case '.mp3':
    case '.wav':
    case '.m4a':
    case '.ogg':
    case '.flac':
    case '.aac':
    case '.opus':
      return 'audio';
    case '.pdf':
      return 'pdf';
    case '.docx':
      return 'docx';
    case '.xlsx':
      return 'xlsx';
    case '.pptx':
      return 'pptx';
    case '.diff':
    case '.patch':
      return 'diff';
    case '.xml':
      return 'xml';
    default:
      return null;
  }
}

export class DocumentPreviewPanel implements vscode.Disposable {
  private static readonly panels = new Map<string, DocumentPreviewPanel>();

  static async openOrReveal(
    filePath: string,
    displayPath?: string,
  ): Promise<DocumentPreviewPanel> {
    const resolved = path.resolve(filePath);
    const kind = detectPreviewKind(resolved);
    if (!kind) {
      throw new Error(`Unsupported preview type: ${path.extname(resolved)}`);
    }

    const existing = DocumentPreviewPanel.panels.get(resolved);
    if (existing) {
      existing.displayPath = displayPath || existing.displayPath;
      existing.panel.reveal(vscode.ViewColumn.Beside);
      existing.renderCurrentFile();
      return existing;
    }

    const baseDir = path.dirname(resolved);
    const fileName = path.basename(resolved);

    const panel = vscode.window.createWebviewPanel(
      'agentDocumentPreview',
      `Preview: ${fileName}`,
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.file(baseDir)],
      },
    );

    const instance = new DocumentPreviewPanel(
      panel,
      resolved,
      displayPath || resolved,
      fileName,
      kind,
    );
    DocumentPreviewPanel.panels.set(resolved, instance);
    return instance;
  }

  private readonly disposables: vscode.Disposable[] = [];
  private browserServer?: { server: http.Server; port: number; token: string };

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly filePath: string,
    private displayPath: string,
    private readonly fileName: string,
    private readonly kind: PreviewKind,
  ) {
    this.renderCurrentFile();

    this.disposables.push(
      this.panel.onDidDispose(() => this.dispose()),
      this.panel.webview.onDidReceiveMessage((msg: { type?: string }) => {
        void this.handleMessage(msg);
      }),
    );
  }

  private renderCurrentFile(): void {
    try {
      this.panel.webview.html = this.buildDocumentHtml();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.panel.webview.html = this.wrapShell(
        `<div class="empty-msg">Failed to preview file: ${escapeHtmlText(message)}</div>`,
        '',
      );
    }
  }

  private async handleMessage(msg: { type?: string }): Promise<void> {
    if (msg.type === 'editSource') {
      const uri = vscode.Uri.file(this.filePath);
      try {
        await vscode.commands.executeCommand(
          'vscode.openWith',
          uri,
          'default',
          vscode.ViewColumn.Beside,
        );
      } catch {
        const doc = await vscode.workspace.openTextDocument(uri);
        await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
      }
      return;
    }

    if (msg.type === 'openExternal') {
      if (this.kind === 'html') {
        try {
          if (!this.browserServer) {
            const token = crypto.randomBytes(12).toString('hex');
            const started = await startScopedStaticServer(path.dirname(this.filePath), token);
            this.browserServer = { ...started, token };
          }
          const url = `http://127.0.0.1:${this.browserServer.port}/${this.browserServer.token}/${encodeURIComponent(this.fileName)}`;
          const externalUri = await vscode.env.asExternalUri(vscode.Uri.parse(url));
          await vscode.env.openExternal(externalUri);
          return;
        } catch {
          // fall back to opening file directly
        }
      }
      await vscode.env.openExternal(vscode.Uri.file(this.filePath));
      return;
    }

    if (msg.type === 'reveal') {
      const uri = vscode.Uri.file(this.filePath);
      try {
        await vscode.commands.executeCommand('revealFileInOS', uri);
      } catch {
        await vscode.env.openExternal(vscode.Uri.file(path.dirname(this.filePath)));
      }
      return;
    }

    if (msg.type === 'reload') {
      this.renderCurrentFile();
    }
  }

  private buildDocumentHtml(): string {
    const stat = fs.statSync(this.filePath);
    const sizeLabel = formatBytes(stat.size);
    const baseDir = path.dirname(this.filePath);
    const baseWebviewUri = this.panel.webview
      .asWebviewUri(vscode.Uri.file(baseDir))
      .toString()
      .replace(/\/?$/, '/');

    if (this.kind === 'html') {
      // For large HTML files (> 4 MB, e.g. 30+ MB reports with embedded assets/plots),
      // stream directly inside the Webview via webview.asWebviewUri + fetch() instead of
      // serializing tens of megabytes through Extension Host IPC.
      if (stat.size > 4 * 1024 * 1024) {
        const fileWebviewUri = this.panel.webview
          .asWebviewUri(vscode.Uri.file(this.filePath))
          .toString();
        return this.wrapShell(
          `<div id="html-loading" class="sub-toolbar">
            <span class="muted">Loading large HTML document (${escapeHtmlText(sizeLabel)})... For smoothest scrolling on very large reports, you can also click "Open in Browser".</span>
          </div>
          <iframe id="html-frame" class="html-frame" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"></iframe>`,
          `
          (async () => {
            const loadingEl = document.getElementById('html-loading');
            const htmlFrame = document.getElementById('html-frame');
            try {
              const resp = await fetch(${safeJsonForScript(fileWebviewUri)} + '?t=' + Date.now());
              if (!resp.ok) throw new Error('HTTP ' + resp.status);
              let text = await resp.text();
              if (!/<base\\b[^>]*href=/i.test(text)) {
                const baseTag = '<base href=' + JSON.stringify(${safeJsonForScript(baseWebviewUri)}) + ' />';
                if (/<head\\b[^>]*>/i.test(text)) text = text.replace(/<head\\b[^>]*>/i, (m) => m + '\\n' + baseTag);
              }
              htmlFrame.srcdoc = text;
              if (loadingEl) loadingEl.style.display = 'none';
            } catch (err) {
              if (loadingEl) {
                loadingEl.innerHTML = '<span class="muted">Inline load failed (' + String(err) + '). Click "Open in Browser" above to view.</span>';
              }
            }
          })();
          `,
          { badge: `HTML · ${sizeLabel}`, fullBleed: true, permissiveCsp: true },
        );
      }

      const rawHtml = fs.readFileSync(this.filePath, 'utf8');
      const preparedHtml = injectBaseHref(rawHtml, baseWebviewUri);
      const safeJsonHtml = safeJsonForScript(preparedHtml);
      return this.wrapShell(
        `<iframe id="html-frame" class="html-frame" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"></iframe>`,
        `
        const htmlFrame = document.getElementById('html-frame');
        htmlFrame.srcdoc = ${safeJsonHtml};
        `,
        { badge: `HTML · ${sizeLabel}`, fullBleed: true, permissiveCsp: true },
      );
    }

    if (this.kind === 'markdown') {
      const { text: rawMd, truncated } = readBoundedUtf8(this.filePath, 4 * 1024 * 1024);
      const rendered = renderMarkdownToHtml(rawMd);
      const notice = truncated
        ? `<div class="sub-toolbar"><span class="muted">Large Markdown file (${escapeHtmlText(sizeLabel)}) — previewing first 4 MB. Click "Edit Source" to inspect full file.</span></div>`
        : '';
      return this.wrapShell(
        `${notice}<article class="md-article">${rendered}</article>`,
        '',
        { badge: `Markdown · ${sizeLabel}`, baseHref: baseWebviewUri },
      );
    }

    if (this.kind === 'csv') {
      const { text: rawCsv, truncated: bytesTruncated } = readBoundedUtf8(
        this.filePath,
        6 * 1024 * 1024,
      );
      const ext = path.extname(this.filePath).toLowerCase();
      const parsed = parseCsvText(rawCsv, ext === '.tsv' ? '\t' : undefined);
      const maxRows = 2000;
      const truncated = bytesTruncated || parsed.rows.length > maxRows;
      const payload = safeJsonForScript({
        headers: parsed.headers,
        rows: parsed.rows.slice(0, maxRows),
        totalRows: parsed.rows.length,
        truncated,
      });
      return this.wrapShell(
        `<div class="table-pane">
          <div class="sub-toolbar">
            <input id="tbl-search" class="search-box" type="search" placeholder="Filter rows..." />
            <span id="tbl-count" class="muted"></span>
          </div>
          <div class="table-wrap"><table id="data-table" class="data-table"></table></div>
        </div>`,
        renderInteractiveTableScript(payload),
        {
          badge: `${ext === '.tsv' ? 'TSV' : 'CSV'} · ${sizeLabel}`,
          fullBleed: true,
        },
      );
    }

    if (this.kind === 'json' || this.kind === 'jsonl') {
      const { text: raw, truncated: bytesTruncated } = readBoundedUtf8(
        this.filePath,
        8 * 1024 * 1024,
      );
      let parsedData: unknown;
      let parseError = '';
      if (this.kind === 'json') {
        if (bytesTruncated) {
          return this.wrapShell(
            `<div class="sub-toolbar"><span class="muted">Large JSON file (${escapeHtmlText(sizeLabel)}) — showing raw preview of first 400 KB. Click "Edit Source" to inspect full file.</span></div><pre class="code-view">${escapeHtmlText(raw.slice(0, 400_000))}</pre>`,
            '',
            { badge: `JSON · ${sizeLabel}` },
          );
        }
        try {
          parsedData = JSON.parse(raw);
        } catch (err) {
          parseError = err instanceof Error ? err.message : String(err);
        }
      } else {
        const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
        parsedData = lines.slice(0, 1000).map((line, i) => {
          try {
            return JSON.parse(line);
          } catch {
            return { _line: i + 1, _raw: line };
          }
        });
      }

      if (parseError) {
        return this.wrapShell(
          `<div class="empty-msg">Invalid JSON: ${escapeHtmlText(parseError)}</div><pre class="code-view">${escapeHtmlText(raw.slice(0, 200_000))}</pre>`,
          '',
          { badge: `JSON (Parse Error) · ${sizeLabel}` },
        );
      }

      const payload = safeJsonForScript(parsedData);
      const prettyRaw = safeJsonForScript(JSON.stringify(parsedData, null, 2).slice(0, 500_000));
      return this.wrapShell(
        `<div class="json-pane">
          <div class="sub-toolbar">
            <input id="json-search" class="search-box" type="search" placeholder="Filter keys or values..." />
            <button class="btn" id="btn-expand">Expand All</button>
            <button class="btn" id="btn-collapse">Collapse All</button>
            <button class="btn" id="btn-raw">Raw JSON</button>
          </div>
          <div id="json-tree" class="json-tree"></div>
          <pre id="json-raw" class="code-view" style="display:none"></pre>
        </div>`,
        renderInteractiveJsonScript(payload, prettyRaw),
        { badge: `${this.kind.toUpperCase()} · ${sizeLabel}`, fullBleed: true },
      );
    }

    if (this.kind === 'image' || this.kind === 'svg') {
      const imgUri = this.panel.webview
        .asWebviewUri(vscode.Uri.file(this.filePath))
        .toString();
      return this.wrapShell(
        `<div class="image-pane">
          <div class="sub-toolbar">
            <button class="btn" id="btn-zoom-out">−</button>
            <span id="zoom-label" class="muted">Fit</span>
            <button class="btn" id="btn-zoom-in">+</button>
            <button class="btn" id="btn-zoom-fit">Fit</button>
            <button class="btn" id="btn-zoom-100">100%</button>
            <button class="btn" id="btn-checker">Checkerboard</button>
            <span id="img-dim" class="muted" style="margin-left:auto"></span>
          </div>
          <div id="img-stage" class="img-stage checker">
            <img id="preview-img" src="${escapeHtmlText(imgUri)}?t=${Date.now()}" alt="${escapeHtmlText(this.fileName)}" />
          </div>
        </div>`,
        `
        const img = document.getElementById('preview-img');
        const stage = document.getElementById('img-stage');
        const zoomLabel = document.getElementById('zoom-label');
        const dimEl = document.getElementById('img-dim');
        let scale = 0; // 0 = fit
        function applyZoom() {
          if (scale === 0) {
            img.style.width = '';
            img.style.maxWidth = '100%';
            img.style.maxHeight = '100%';
            zoomLabel.textContent = 'Fit';
          } else {
            img.style.maxWidth = 'none';
            img.style.maxHeight = 'none';
            img.style.width = Math.round((img.naturalWidth || 600) * scale) + 'px';
            zoomLabel.textContent = Math.round(scale * 100) + '%';
          }
        }
        img.addEventListener('load', () => {
          dimEl.textContent = img.naturalWidth + ' × ' + img.naturalHeight + ' px';
        });
        document.getElementById('btn-zoom-in').addEventListener('click', () => { scale = scale === 0 ? 1.25 : Math.min(8, scale * 1.25); applyZoom(); });
        document.getElementById('btn-zoom-out').addEventListener('click', () => { scale = scale === 0 ? 0.75 : Math.max(0.1, scale / 1.25); applyZoom(); });
        document.getElementById('btn-zoom-fit').addEventListener('click', () => { scale = 0; applyZoom(); });
        document.getElementById('btn-zoom-100').addEventListener('click', () => { scale = 1; applyZoom(); });
        document.getElementById('btn-checker').addEventListener('click', () => stage.classList.toggle('checker'));
        `,
        {
          badge: `${this.kind.toUpperCase()} · ${sizeLabel}`,
          fullBleed: true,
        },
      );
    }

    if (this.kind === 'video') {
      const mediaUri = this.panel.webview
        .asWebviewUri(vscode.Uri.file(this.filePath))
        .toString();
      const extLabel = path.extname(this.filePath).slice(1).toUpperCase() || 'VIDEO';
      return this.wrapShell(
        `<div class="media-pane">
          <div class="sub-toolbar">
            <span class="muted">Speed:</span>
            <button class="btn" data-rate="0.5">0.5×</button>
            <button class="btn btn-primary" data-rate="1">1×</button>
            <button class="btn" data-rate="1.5">1.5×</button>
            <button class="btn" data-rate="2">2×</button>
            <button class="btn" id="btn-loop">Loop: Off</button>
            <span id="media-meta" class="muted" style="margin-left:auto"></span>
          </div>
          <div class="media-stage">
            <video id="preview-video" class="preview-video" controls preload="metadata" playsinline src="${escapeHtmlText(mediaUri)}?t=${Date.now()}"></video>
          </div>
        </div>`,
        `
        const video = document.getElementById('preview-video');
        const metaEl = document.getElementById('media-meta');
        const loopBtn = document.getElementById('btn-loop');
        function fmtDur(sec) {
          if (!Number.isFinite(sec)) return '';
          const m = Math.floor(sec / 60);
          const s = Math.floor(sec % 60);
          return m + ':' + String(s).padStart(2, '0');
        }
        video.addEventListener('loadedmetadata', () => {
          const parts = [];
          if (video.videoWidth && video.videoHeight) parts.push(video.videoWidth + ' × ' + video.videoHeight);
          if (Number.isFinite(video.duration)) parts.push(fmtDur(video.duration));
          metaEl.textContent = parts.join(' · ');
        });
        video.addEventListener('error', () => {
          metaEl.textContent = 'Codec not supported inline — click "Open in Default App" above.';
        });
        document.querySelectorAll('[data-rate]').forEach(btn => {
          btn.addEventListener('click', () => {
            video.playbackRate = Number(btn.dataset.rate);
            document.querySelectorAll('[data-rate]').forEach(b => b.classList.remove('btn-primary'));
            btn.classList.add('btn-primary');
          });
        });
        loopBtn.addEventListener('click', () => {
          video.loop = !video.loop;
          loopBtn.textContent = 'Loop: ' + (video.loop ? 'On' : 'Off');
          loopBtn.classList.toggle('btn-primary', video.loop);
        });
        `,
        { badge: `${extLabel} · ${sizeLabel}`, fullBleed: true },
      );
    }

    if (this.kind === 'audio') {
      const mediaUri = this.panel.webview
        .asWebviewUri(vscode.Uri.file(this.filePath))
        .toString();
      const extLabel = path.extname(this.filePath).slice(1).toUpperCase() || 'AUDIO';
      return this.wrapShell(
        `<div class="media-pane">
          <div class="sub-toolbar">
            <span class="muted">Speed:</span>
            <button class="btn" data-rate="0.75">0.75×</button>
            <button class="btn btn-primary" data-rate="1">1×</button>
            <button class="btn" data-rate="1.25">1.25×</button>
            <button class="btn" data-rate="1.5">1.5×</button>
            <button class="btn" data-rate="2">2×</button>
            <span id="media-meta" class="muted" style="margin-left:auto"></span>
          </div>
          <div class="media-stage">
            <div class="audio-card">
              <div class="audio-title">🎵 ${escapeHtmlText(this.fileName)}</div>
              <audio id="preview-audio" class="preview-audio" controls preload="metadata" src="${escapeHtmlText(mediaUri)}?t=${Date.now()}"></audio>
            </div>
          </div>
        </div>`,
        `
        const audio = document.getElementById('preview-audio');
        const metaEl = document.getElementById('media-meta');
        audio.addEventListener('loadedmetadata', () => {
          if (Number.isFinite(audio.duration)) {
            const m = Math.floor(audio.duration / 60);
            const s = Math.floor(audio.duration % 60);
            metaEl.textContent = m + ':' + String(s).padStart(2, '0');
          }
        });
        document.querySelectorAll('[data-rate]').forEach(btn => {
          btn.addEventListener('click', () => {
            audio.playbackRate = Number(btn.dataset.rate);
            document.querySelectorAll('[data-rate]').forEach(b => b.classList.remove('btn-primary'));
            btn.classList.add('btn-primary');
          });
        });
        `,
        { badge: `${extLabel} · ${sizeLabel}`, fullBleed: true },
      );
    }

    if (this.kind === 'pdf') {
      const pdfUri = this.panel.webview
        .asWebviewUri(vscode.Uri.file(this.filePath))
        .toString();
      return this.wrapShell(
        `<div class="pdf-pane">
          <div class="sub-toolbar">
            <span class="muted">If embedded PDF rendering is restricted by VS Code Webview, click "Open in Default App" to view in Preview / Browser.</span>
            <button class="btn btn-primary" id="btn-pdf-external" style="margin-left:auto">Open in Default App</button>
          </div>
          <object class="pdf-frame" data="${escapeHtmlText(pdfUri)}" type="application/pdf">
            <iframe class="pdf-frame" src="${escapeHtmlText(pdfUri)}"></iframe>
          </object>
        </div>`,
        `document.getElementById('btn-pdf-external')?.addEventListener('click', () => vscode.postMessage({ type: 'openExternal' }));`,
        { badge: `PDF · ${sizeLabel}`, fullBleed: true, permissiveCsp: true },
      );
    }

    if (this.kind === 'docx') {
      const buf = fs.readFileSync(this.filePath);
      const blocks = parseDocxBuffer(buf);
      const bodyHtml =
        blocks.length === 0
          ? `<div class="empty-msg">No readable text found in this DOCX file. Click "Open in Default App" to view externally.</div>`
          : blocks
              .map((b) => {
                if (b.type === 'heading') {
                  const lvl = b.level ?? 2;
                  return `<h${lvl}>${escapeHtmlText(b.text ?? '')}</h${lvl}>`;
                }
                if (b.type === 'table' && b.rows) {
                  const [head, ...rest] = b.rows;
                  return `<div class="table-scroll"><table class="md-table"><thead><tr>${head
                    .map((c) => `<th>${escapeHtmlText(c)}</th>`)
                    .join('')}</tr></thead><tbody>${rest
                    .map(
                      (r) =>
                        `<tr>${head
                          .map((_, ci) => `<td>${escapeHtmlText(r[ci] ?? '')}</td>`)
                          .join('')}</tr>`,
                    )
                    .join('')}</tbody></table></div>`;
                }
                return `<p>${escapeHtmlText(b.text ?? '').replace(/\n/g, '<br />')}</p>`;
              })
              .join('\n');
      return this.wrapShell(`<article class="md-article">${bodyHtml}</article>`, '', {
        badge: `Word (DOCX) · ${sizeLabel}`,
      });
    }

    if (this.kind === 'xlsx') {
      const buf = fs.readFileSync(this.filePath);
      const sheets = parseXlsxBuffer(buf);
      if (sheets.length === 0) {
        return this.wrapShell(
          `<div class="empty-msg">No readable worksheets found in this XLSX file. Click "Open in Default App" to open in Excel.</div>`,
          '',
          { badge: `Excel (XLSX) · ${sizeLabel}` },
        );
      }
      const trimmedSheets = sheets.map((s) => ({
        name: s.name,
        headers: s.rows[0] ?? [],
        rows: s.rows.slice(1, 2001),
        totalRows: Math.max(0, s.rows.length - 1),
        truncated: s.rows.length - 1 > 2000,
      }));
      const payload = safeJsonForScript(trimmedSheets);
      return this.wrapShell(
        `<div class="table-pane">
          <div class="sub-toolbar">
            <div id="sheet-tabs" class="sheet-tabs"></div>
            <input id="tbl-search" class="search-box" type="search" placeholder="Filter rows..." />
            <span id="tbl-count" class="muted"></span>
          </div>
          <div class="table-wrap"><table id="data-table" class="data-table"></table></div>
        </div>`,
        renderMultiSheetTableScript(payload),
        {
          badge: `Excel (XLSX) · ${sheets.length} sheet${sheets.length > 1 ? 's' : ''} · ${sizeLabel}`,
          fullBleed: true,
        },
      );
    }

    if (this.kind === 'pptx') {
      const buf = fs.readFileSync(this.filePath);
      const slides = parsePptxBuffer(buf);
      const slidesHtml =
        slides.length === 0
          ? `<div class="empty-msg">No readable slide text found in this PPTX file. Click "Open in Default App" to view in PowerPoint.</div>`
          : slides
              .map(
                (s) => `<section class="slide-card">
                  <div class="slide-badge">Slide ${s.index}</div>
                  ${s.title ? `<h2 class="slide-title">${escapeHtmlText(s.title)}</h2>` : ''}
                  ${
                    s.paragraphs.length > 0
                      ? `<ul class="slide-list">${s.paragraphs
                          .map((p) => `<li>${escapeHtmlText(p)}</li>`)
                          .join('')}</ul>`
                      : ''
                  }
                </section>`,
              )
              .join('\n');
      return this.wrapShell(`<div class="slides-deck">${slidesHtml}</div>`, '', {
        badge: `PowerPoint (PPTX) · ${slides.length} slide${slides.length > 1 ? 's' : ''} · ${sizeLabel}`,
      });
    }

    if (this.kind === 'diff') {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const diffHtml = raw
        .split(/\r?\n/)
        .map((line) => {
          let cls = 'diff-ctx';
          if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git')) {
            cls = 'diff-hdr';
          } else if (line.startsWith('@@')) {
            cls = 'diff-hunk';
          } else if (line.startsWith('+')) {
            cls = 'diff-add';
          } else if (line.startsWith('-')) {
            cls = 'diff-del';
          }
          return `<div class="diff-line ${cls}">${escapeHtmlText(line || ' ')}</div>`;
        })
        .join('');
      return this.wrapShell(`<div class="diff-view">${diffHtml}</div>`, '', {
        badge: `Diff · ${sizeLabel}`,
      });
    }

    // XML fallback
    const rawXml = fs.readFileSync(this.filePath, 'utf8');
    return this.wrapShell(
      `<pre class="code-view">${escapeHtmlText(rawXml.slice(0, 400_000))}</pre>`,
      '',
      { badge: `XML · ${sizeLabel}` },
    );
  }

  private wrapShell(
    bodyContent: string,
    extraScript: string,
    opts?: {
      badge?: string;
      fullBleed?: boolean;
      baseHref?: string;
      permissiveCsp?: boolean;
    },
  ): string {
    const webview = this.panel.webview;
    const canEditSource = TEXT_EDITABLE_KINDS.has(this.kind);
    const externalLabel = this.kind === 'html' ? 'Open in Browser' : 'Open in Default App';

    const csp = opts?.permissiveCsp
      ? `default-src ${webview.cspSource} https: http: data: blob: 'unsafe-inline' 'unsafe-eval'; img-src ${webview.cspSource} https: http: data: blob:; media-src ${webview.cspSource} https: http: data: blob:; style-src ${webview.cspSource} https: http: data: 'unsafe-inline'; script-src ${webview.cspSource} https: http: data: blob: 'unsafe-inline' 'unsafe-eval'; font-src ${webview.cspSource} https: http: data:; frame-src ${webview.cspSource} 'self' data: blob: https: http:; object-src ${webview.cspSource} data: blob:; connect-src ${webview.cspSource} https: http: data: blob:;`
      : `default-src 'none'; img-src ${webview.cspSource} https: http: data: blob:; media-src ${webview.cspSource} https: http: data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src ${webview.cspSource} data:;`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  ${opts?.baseHref ? `<base href="${escapeHtmlText(opts.baseHref)}" />` : ''}
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
      overflow: hidden;
      background: var(--vscode-editor-background);
      color: var(--vscode-editor-foreground);
      font-family: var(--vscode-font-family);
      font-size: 13px;
      display: flex;
      flex-direction: column;
    }
    .bar {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 12px;
      border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.25));
      background: var(--vscode-sideBar-background, var(--vscode-editor-background));
      flex-shrink: 0;
    }
    .kind-badge {
      padding: 2px 7px;
      border-radius: 999px;
      font-size: 10px;
      font-weight: 600;
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
      flex-shrink: 0;
    }
    .path {
      flex: 1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--vscode-descriptionForeground);
      font-family: var(--vscode-editor-font-family);
      font-size: 11px;
    }
    .btn {
      padding: 3px 9px;
      border-radius: 4px;
      border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.3));
      background: var(--vscode-button-secondaryBackground, rgba(128,128,128,0.2));
      color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
      font-size: 11px;
      cursor: pointer;
      flex-shrink: 0;
    }
    .btn:hover { filter: brightness(1.12); }
    .btn-primary {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border-color: transparent;
    }
    .content {
      flex: 1;
      overflow: auto;
      ${opts?.fullBleed ? 'padding: 0; display: flex; flex-direction: column;' : 'padding: 20px 28px;'}
    }
    .html-frame, .pdf-frame {
      flex: 1;
      width: 100%;
      height: 100%;
      border: none;
      background: #ffffff;
    }
    .pdf-pane, .table-pane, .json-pane, .image-pane, .media-pane {
      flex: 1;
      display: flex;
      flex-direction: column;
      height: 100%;
      overflow: hidden;
    }
    .media-stage {
      flex: 1;
      overflow: auto;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 18px;
      background: #0d0d0f;
    }
    .preview-video {
      max-width: 100%;
      max-height: 100%;
      border-radius: 6px;
      background: #000000;
      box-shadow: 0 6px 24px rgba(0,0,0,0.45);
    }
    .audio-card {
      width: min(560px, 92%);
      padding: 20px 24px;
      border-radius: 10px;
      border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.3));
      background: var(--vscode-editorWidget-background, #1e1e1e);
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .audio-title {
      font-size: 14px;
      font-weight: 600;
      word-break: break-all;
    }
    .preview-audio {
      width: 100%;
    }
    .sub-toolbar {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 12px;
      border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.2));
      flex-wrap: wrap;
      flex-shrink: 0;
    }
    .search-box {
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      border: 1px solid var(--vscode-input-border, rgba(128,128,128,0.3));
      border-radius: 4px;
      padding: 4px 8px;
      font-size: 12px;
      min-width: 200px;
    }
    .muted {
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
    }
    .empty-msg {
      padding: 24px;
      color: var(--vscode-descriptionForeground);
      text-align: center;
    }

    /* Markdown / DOCX article */
    .md-article {
      max-width: 900px;
      margin: 0 auto;
      line-height: 1.65;
    }
    .md-article h1, .md-article h2, .md-article h3 {
      margin-top: 1.3em;
      margin-bottom: 0.5em;
      border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.2));
      padding-bottom: 0.25em;
    }
    .md-article h3, .md-article h4, .md-article h5, .md-article h6 { border-bottom: none; }
    .md-article a { color: var(--vscode-textLink-foreground); }
    .md-article blockquote {
      margin: 12px 0;
      padding: 6px 14px;
      border-left: 3px solid var(--vscode-textBlockQuote-border, #58a6ff);
      background: var(--vscode-textBlockQuote-background, rgba(128,128,128,0.1));
    }
    .md-inline-code {
      font-family: var(--vscode-editor-font-family);
      font-size: 0.92em;
      padding: 1px 5px;
      border-radius: 3px;
      background: rgba(128,128,128,0.18);
    }
    .md-code-wrap { margin: 12px 0; border-radius: 6px; overflow: hidden; border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.22)); }
    .md-code-lang {
      font-size: 10px;
      text-transform: uppercase;
      padding: 3px 10px;
      background: rgba(128,128,128,0.16);
      color: var(--vscode-descriptionForeground);
    }
    .md-pre, .code-view {
      margin: 0;
      padding: 12px 14px;
      overflow-x: auto;
      background: var(--vscode-textCodeBlock-background, rgba(0,0,0,0.2));
      font-family: var(--vscode-editor-font-family);
      font-size: 12px;
      line-height: 1.5;
      white-space: pre;
    }
    .md-img { max-width: 100%; border-radius: 4px; margin: 8px 0; }
    .md-task { list-style: none; margin-left: -18px; }
    .table-scroll { overflow-x: auto; margin: 12px 0; }
    .md-table { border-collapse: collapse; width: 100%; font-size: 12px; }
    .md-table th, .md-table td {
      border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.28));
      padding: 6px 10px;
      text-align: left;
    }
    .md-table th { background: rgba(128,128,128,0.14); font-weight: 600; }

    /* Interactive CSV / XLSX table */
    .sheet-tabs { display: flex; gap: 4px; flex-wrap: wrap; }
    .sheet-tab {
      padding: 3px 10px;
      border-radius: 4px;
      border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.3));
      background: transparent;
      color: var(--vscode-foreground);
      font-size: 11px;
      cursor: pointer;
    }
    .sheet-tab.active {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border-color: transparent;
    }
    .table-wrap { flex: 1; overflow: auto; }
    .data-table { border-collapse: collapse; width: 100%; font-size: 12px; font-family: var(--vscode-editor-font-family); }
    .data-table th, .data-table td {
      border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.22));
      padding: 5px 9px;
      text-align: left;
      max-width: 420px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .data-table th {
      position: sticky;
      top: 0;
      background: var(--vscode-sideBar-background, #252526);
      cursor: pointer;
      user-select: none;
      z-index: 2;
    }
    .data-table th:hover { filter: brightness(1.15); }
    .data-table tr:nth-child(even) td { background: rgba(128,128,128,0.06); }

    /* JSON viewer */
    .json-tree {
      flex: 1;
      overflow: auto;
      padding: 12px 16px;
      font-family: var(--vscode-editor-font-family);
      font-size: 12px;
      line-height: 1.55;
    }
    .json-tree details { margin-left: 16px; }
    .json-tree summary { cursor: pointer; }
    .json-leaf { margin-left: 16px; }
    .j-key { color: var(--vscode-symbolIcon-propertyForeground, #9cdcfe); }
    .j-str { color: var(--vscode-debugTokenExpression-string, #ce9178); }
    .j-num { color: var(--vscode-debugTokenExpression-number, #b5cea8); }
    .j-bool { color: var(--vscode-debugTokenExpression-boolean, #569cd6); }
    .j-null { color: var(--vscode-descriptionForeground); font-style: italic; }

    /* Image viewer */
    .img-stage {
      flex: 1;
      overflow: auto;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
    }
    .img-stage.checker {
      background-image:
        linear-gradient(45deg, rgba(128,128,128,0.16) 25%, transparent 25%),
        linear-gradient(-45deg, rgba(128,128,128,0.16) 25%, transparent 25%),
        linear-gradient(45deg, transparent 75%, rgba(128,128,128,0.16) 75%),
        linear-gradient(-45deg, transparent 75%, rgba(128,128,128,0.16) 75%);
      background-size: 16px 16px;
      background-position: 0 0, 0 8px, 8px -8px, -8px 0px;
    }
    #preview-img {
      max-width: 100%;
      max-height: 100%;
      object-fit: contain;
      box-shadow: 0 4px 18px rgba(0,0,0,0.28);
    }

    /* PPTX slides */
    .slides-deck { max-width: 860px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
    .slide-card {
      border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.3));
      border-radius: 8px;
      padding: 18px 22px;
      background: var(--vscode-editorWidget-background, rgba(128,128,128,0.08));
    }
    .slide-badge {
      display: inline-block;
      font-size: 10px;
      font-weight: 700;
      text-transform: uppercase;
      padding: 2px 7px;
      border-radius: 999px;
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
      margin-bottom: 8px;
    }
    .slide-title { margin: 4px 0 10px; font-size: 17px; }
    .slide-list { margin: 0; padding-left: 20px; line-height: 1.6; }

    /* Diff viewer */
    .diff-view { font-family: var(--vscode-editor-font-family); font-size: 12px; line-height: 1.5; }
    .diff-line { padding: 1px 8px; white-space: pre-wrap; word-break: break-all; }
    .diff-add { background: rgba(46, 160, 67, 0.2); color: var(--vscode-charts-green, #3fb950); }
    .diff-del { background: rgba(248, 81, 73, 0.2); color: var(--vscode-charts-red, #f85149); }
    .diff-hunk { background: rgba(56, 139, 253, 0.16); color: var(--vscode-charts-blue, #58a6ff); font-weight: 600; }
    .diff-hdr { font-weight: 700; margin-top: 8px; color: var(--vscode-foreground); }
  </style>
</head>
<body>
  <div class="bar">
    ${opts?.badge ? `<span class="kind-badge">${escapeHtmlText(opts.badge)}</span>` : ''}
    <span class="path" title="${escapeHtmlText(this.displayPath)}">${escapeHtmlText(this.displayPath)}</span>
    ${canEditSource ? '<button class="btn" id="btn-edit">Edit Source</button>' : ''}
    <button class="btn" id="btn-reveal">Reveal in File Manager</button>
    <button class="btn" id="btn-external">${escapeHtmlText(externalLabel)}</button>
    <button class="btn" id="btn-reload">Reload</button>
  </div>
  <div class="content">${bodyContent}</div>
  <script>
    const vscode = acquireVsCodeApi();
    document.getElementById('btn-edit')?.addEventListener('click', () => vscode.postMessage({ type: 'editSource' }));
    document.getElementById('btn-reveal')?.addEventListener('click', () => vscode.postMessage({ type: 'reveal' }));
    document.getElementById('btn-external')?.addEventListener('click', () => vscode.postMessage({ type: 'openExternal' }));
    document.getElementById('btn-reload')?.addEventListener('click', () => vscode.postMessage({ type: 'reload' }));
    ${extraScript}
  </script>
</body>
</html>`;
  }

  dispose(): void {
    DocumentPreviewPanel.panels.delete(this.filePath);
    if (this.browserServer) {
      try {
        this.browserServer.server.closeAllConnections?.();
        this.browserServer.server.close();
      } catch {
        // ignore
      }
      this.browserServer = undefined;
    }
    while (this.disposables.length) {
      this.disposables.pop()?.dispose();
    }
    try {
      this.panel.dispose();
    } catch {
      // ignore
    }
  }
}

function hasRelativeAssetRef(html: string): boolean {
  const matches = html.matchAll(/\b(?:src|href)\s*=\s*["']([^"']+)["']/gi);
  for (const m of matches) {
    const ref = m[1].trim();
    if (
      !ref ||
      ref.startsWith('#') ||
      /^(?:https?:|data:|blob:|mailto:|tel:|javascript:|\/\/)/i.test(ref)
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function injectBaseHref(html: string, baseHref: string): string {
  if (/<base\b[^>]*href=/i.test(html)) return html;
  if (!hasRelativeAssetRef(html)) return html;
  const baseTag = `<base href="${escapeHtmlText(baseHref)}" />`;
  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b[^>]*>/i, (m) => `${m}\n${baseTag}`);
  }
  if (/<html\b[^>]*>/i.test(html)) {
    return html.replace(/<html\b[^>]*>/i, (m) => `${m}\n<head>${baseTag}</head>`);
  }
  return `${baseTag}\n${html}`;
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function readBoundedUtf8(
  filePath: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const st = fs.statSync(filePath);
  if (st.size <= maxBytes) {
    return { text: fs.readFileSync(filePath, 'utf8'), truncated: false };
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    return { text: buf.subarray(0, n).toString('utf8'), truncated: true };
  } finally {
    fs.closeSync(fd);
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function renderInteractiveTableScript(payloadJson: string): string {
  return `
    const DATA = ${payloadJson};
    const tableEl = document.getElementById('data-table');
    const searchEl = document.getElementById('tbl-search');
    const countEl = document.getElementById('tbl-count');
    let sortCol = -1;
    let sortAsc = true;
    let query = '';

    function esc(s) {
      return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
    }

    function renderTable() {
      const q = query.trim().toLowerCase();
      let rows = q ? DATA.rows.filter(r => r.some(c => String(c ?? '').toLowerCase().includes(q))) : DATA.rows.slice();
      if (sortCol >= 0) {
        rows.sort((a, b) => {
          const av = a[sortCol] ?? '';
          const bv = b[sortCol] ?? '';
          const an = Number(av);
          const bn = Number(bv);
          if (av !== '' && bv !== '' && !Number.isNaN(an) && !Number.isNaN(bn)) {
            return sortAsc ? an - bn : bn - an;
          }
          return sortAsc ? String(av).localeCompare(String(bv)) : String(bv).localeCompare(String(av));
        });
      }
      countEl.textContent = rows.length + ' / ' + DATA.totalRows + ' rows' + (DATA.truncated ? ' (showing first 2000)' : '');
      const thead = '<thead><tr><th>#</th>' + DATA.headers.map((h, i) => {
        const arrow = sortCol === i ? (sortAsc ? ' ▲' : ' ▼') : '';
        return '<th data-col="' + i + '">' + esc(h || ('Col ' + (i + 1))) + arrow + '</th>';
      }).join('') + '</tr></thead>';
      const tbody = '<tbody>' + rows.map((r, ri) =>
        '<tr><td class="muted">' + (ri + 1) + '</td>' + DATA.headers.map((_, ci) => '<td title="' + esc(r[ci] ?? '') + '">' + esc(r[ci] ?? '') + '</td>').join('') + '</tr>'
      ).join('') + '</tbody>';
      tableEl.innerHTML = thead + tbody;
      tableEl.querySelectorAll('th[data-col]').forEach(th => {
        th.addEventListener('click', () => {
          const c = Number(th.dataset.col);
          if (sortCol === c) sortAsc = !sortAsc;
          else { sortCol = c; sortAsc = true; }
          renderTable();
        });
      });
    }
    searchEl.addEventListener('input', () => { query = searchEl.value; renderTable(); });
    renderTable();
  `;
}

function renderMultiSheetTableScript(sheetsJson: string): string {
  return `
    const SHEETS = ${sheetsJson};
    const tabsEl = document.getElementById('sheet-tabs');
    const tableEl = document.getElementById('data-table');
    const searchEl = document.getElementById('tbl-search');
    const countEl = document.getElementById('tbl-count');
    let activeSheet = 0;
    let sortCol = -1;
    let sortAsc = true;
    let query = '';

    function esc(s) {
      return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
    }

    function renderTabs() {
      tabsEl.innerHTML = SHEETS.map((s, idx) =>
        '<button class="sheet-tab ' + (idx === activeSheet ? 'active' : '') + '" data-sheet="' + idx + '">' + esc(s.name) + '</button>'
      ).join('');
      tabsEl.querySelectorAll('[data-sheet]').forEach(btn => {
        btn.addEventListener('click', () => {
          activeSheet = Number(btn.dataset.sheet);
          sortCol = -1;
          renderTabs();
          renderTable();
        });
      });
    }

    function renderTable() {
      const sheet = SHEETS[activeSheet];
      if (!sheet) return;
      const q = query.trim().toLowerCase();
      let rows = q ? sheet.rows.filter(r => r.some(c => String(c ?? '').toLowerCase().includes(q))) : sheet.rows.slice();
      if (sortCol >= 0) {
        rows.sort((a, b) => {
          const av = a[sortCol] ?? '';
          const bv = b[sortCol] ?? '';
          const an = Number(av);
          const bn = Number(bv);
          if (av !== '' && bv !== '' && !Number.isNaN(an) && !Number.isNaN(bn)) {
            return sortAsc ? an - bn : bn - an;
          }
          return sortAsc ? String(av).localeCompare(String(bv)) : String(bv).localeCompare(String(av));
        });
      }
      countEl.textContent = rows.length + ' / ' + sheet.totalRows + ' rows' + (sheet.truncated ? ' (showing first 2000)' : '');
      const colCount = Math.max(sheet.headers.length, ...rows.map(r => r.length), 1);
      const headers = Array.from({ length: colCount }, (_, i) => sheet.headers[i] || ('Col ' + (i + 1)));
      const thead = '<thead><tr><th>#</th>' + headers.map((h, i) => {
        const arrow = sortCol === i ? (sortAsc ? ' ▲' : ' ▼') : '';
        return '<th data-col="' + i + '">' + esc(h) + arrow + '</th>';
      }).join('') + '</tr></thead>';
      const tbody = '<tbody>' + rows.map((r, ri) =>
        '<tr><td class="muted">' + (ri + 1) + '</td>' + headers.map((_, ci) => '<td title="' + esc(r[ci] ?? '') + '">' + esc(r[ci] ?? '') + '</td>').join('') + '</tr>'
      ).join('') + '</tbody>';
      tableEl.innerHTML = thead + tbody;
      tableEl.querySelectorAll('th[data-col]').forEach(th => {
        th.addEventListener('click', () => {
          const c = Number(th.dataset.col);
          if (sortCol === c) sortAsc = !sortAsc;
          else { sortCol = c; sortAsc = true; }
          renderTable();
        });
      });
    }
    searchEl.addEventListener('input', () => { query = searchEl.value; renderTable(); });
    renderTabs();
    renderTable();
  `;
}

function renderInteractiveJsonScript(dataJson: string, rawJson: string): string {
  return `
    const JSON_DATA = ${dataJson};
    const RAW_TEXT = ${rawJson};
    const treeEl = document.getElementById('json-tree');
    const rawEl = document.getElementById('json-raw');
    const searchEl = document.getElementById('json-search');
    let showRaw = false;
    rawEl.textContent = RAW_TEXT;

    function esc(s) {
      return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
    }

    function matchesQuery(val, key, q) {
      if (!q) return true;
      if (key && String(key).toLowerCase().includes(q)) return true;
      if (val === null || typeof val !== 'object') {
        return String(val).toLowerCase().includes(q);
      }
      if (Array.isArray(val)) return val.some((v, i) => matchesQuery(v, String(i), q));
      return Object.entries(val).some(([k, v]) => matchesQuery(v, k, q));
    }

    function buildNode(val, key, depth, q) {
      if (!matchesQuery(val, key, q)) return '';
      const keyHtml = key !== null ? '<span class="j-key">"' + esc(key) + '"</span>: ' : '';
      if (val === null) return '<div class="json-leaf">' + keyHtml + '<span class="j-null">null</span></div>';
      if (typeof val === 'boolean') return '<div class="json-leaf">' + keyHtml + '<span class="j-bool">' + val + '</span></div>';
      if (typeof val === 'number') return '<div class="json-leaf">' + keyHtml + '<span class="j-num">' + val + '</span></div>';
      if (typeof val === 'string') return '<div class="json-leaf">' + keyHtml + '<span class="j-str">"' + esc(val) + '"</span></div>';
      const isArr = Array.isArray(val);
      const entries = isArr ? val.map((v, i) => [String(i), v]) : Object.entries(val);
      const openAttr = (depth < 2 || q) ? ' open' : '';
      const summary = keyHtml + (isArr ? '[' + entries.length + ' items]' : '{' + entries.length + ' keys}');
      const children = entries.slice(0, 500).map(([k, v]) => buildNode(v, k, depth + 1, q)).join('');
      const more = entries.length > 500 ? '<div class="json-leaf muted">… ' + (entries.length - 500) + ' more entries</div>' : '';
      return '<details' + openAttr + '><summary>' + summary + '</summary>' + children + more + '</details>';
    }

    function renderTree() {
      const q = searchEl.value.trim().toLowerCase();
      treeEl.innerHTML = buildNode(JSON_DATA, null, 0, q) || '<div class="empty-msg">No matches</div>';
    }

    searchEl.addEventListener('input', renderTree);
    document.getElementById('btn-expand').addEventListener('click', () => {
      treeEl.querySelectorAll('details').forEach(d => d.open = true);
    });
    document.getElementById('btn-collapse').addEventListener('click', () => {
      treeEl.querySelectorAll('details').forEach((d, idx) => d.open = idx === 0);
    });
    document.getElementById('btn-raw').addEventListener('click', (e) => {
      showRaw = !showRaw;
      treeEl.style.display = showRaw ? 'none' : '';
      rawEl.style.display = showRaw ? '' : 'none';
      e.target.textContent = showRaw ? 'Tree View' : 'Raw JSON';
    });
    renderTree();
  `;
}

function startScopedStaticServer(
  baseDir: string,
  token: string,
): Promise<{ server: http.Server; port: number }> {
  const resolvedBase = path.resolve(baseDir);
  const prefix = `/${token}/`;

  const server = http.createServer((req, res) => {
    const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (!urlObj.pathname.startsWith(prefix)) {
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }

    let relPath: string;
    try {
      relPath = decodeURIComponent(urlObj.pathname.slice(prefix.length));
    } catch {
      res.statusCode = 400;
      res.end('Bad Request');
      return;
    }

    const candidate = path.resolve(resolvedBase, relPath);
    if (candidate !== resolvedBase && !candidate.startsWith(`${resolvedBase}${path.sep}`)) {
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }

    fs.stat(candidate, (err, st) => {
      if (err || !st.isFile()) {
        res.statusCode = 404;
        res.end('Not Found');
        return;
      }
      const ext = path.extname(candidate).toLowerCase();
      res.setHeader('Content-Type', MIME_TYPES[ext] ?? 'application/octet-stream');
      res.setHeader('Cache-Control', 'no-store');
      const stream = fs.createReadStream(candidate);
      stream.on('error', () => {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end('Internal Server Error');
        } else {
          res.destroy();
        }
      });
      stream.pipe(res);
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ server, port });
    });
  });
}
