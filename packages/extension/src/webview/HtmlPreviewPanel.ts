import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import * as vscode from 'vscode';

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
};

export class HtmlPreviewPanel implements vscode.Disposable {
  private static readonly panels = new Map<string, HtmlPreviewPanel>();

  static async openOrReveal(filePath: string): Promise<HtmlPreviewPanel> {
    const resolved = path.resolve(filePath);
    const existing = HtmlPreviewPanel.panels.get(resolved);
    if (existing) {
      existing.panel.reveal(vscode.ViewColumn.Beside);
      existing.reload();
      return existing;
    }

    const baseDir = path.dirname(resolved);
    const fileName = path.basename(resolved);
    const token = crypto.randomBytes(12).toString('hex');

    const { server, port } = await startScopedStaticServer(baseDir, token);

    const panel = vscode.window.createWebviewPanel(
      'agentHtmlPreview',
      `Preview: ${fileName}`,
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        portMapping: [{ webviewPort: port, extensionHostPort: port }],
      },
    );

    const instance = new HtmlPreviewPanel(panel, server, port, token, resolved, fileName);
    HtmlPreviewPanel.panels.set(resolved, instance);
    return instance;
  }

  private readonly disposables: vscode.Disposable[] = [];

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly server: http.Server,
    private readonly port: number,
    private readonly token: string,
    private readonly filePath: string,
    private readonly fileName: string,
  ) {
    this.panel.webview.html = this.renderHtml();

    this.disposables.push(
      this.panel.onDidDispose(() => this.dispose()),
      this.panel.webview.onDidReceiveMessage((msg: { type?: string }) => {
        void this.handleMessage(msg);
      }),
    );
  }

  private get previewUrl(): string {
    return `http://127.0.0.1:${this.port}/${this.token}/${encodeURIComponent(this.fileName)}`;
  }

  reload(): void {
    void this.panel.webview.postMessage({
      type: 'reload',
      url: `${this.previewUrl}?t=${Date.now()}`,
    });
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

    if (msg.type === 'openBrowser') {
      const externalUri = await vscode.env.asExternalUri(vscode.Uri.parse(this.previewUrl));
      await vscode.env.openExternal(externalUri);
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
      this.reload();
    }
  }

  private renderHtml(): string {
    const nonce = crypto.randomBytes(16).toString('hex');
    const frameSrc = `http://127.0.0.1:${this.port}`;
    const initialUrl = this.previewUrl;

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src ${frameSrc}; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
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
      font-size: 12px;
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
    }
    .btn:hover { filter: brightness(1.12); }
    iframe {
      flex: 1;
      width: 100%;
      border: none;
      background: #ffffff;
    }
  </style>
</head>
<body>
  <div class="bar">
    <span class="path" title="${escapeAttr(this.filePath)}">${escapeAttr(this.filePath)}</span>
    <button class="btn" id="btn-edit">Edit Source</button>
    <button class="btn" id="btn-reveal">Reveal in File Manager</button>
    <button class="btn" id="btn-browser">Open in Browser</button>
    <button class="btn" id="btn-reload">Reload</button>
  </div>
  <iframe id="preview-frame" src="${escapeAttr(initialUrl)}" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"></iframe>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const frame = document.getElementById('preview-frame');
    document.getElementById('btn-edit').addEventListener('click', () => vscode.postMessage({ type: 'editSource' }));
    document.getElementById('btn-reveal').addEventListener('click', () => vscode.postMessage({ type: 'reveal' }));
    document.getElementById('btn-browser').addEventListener('click', () => vscode.postMessage({ type: 'openBrowser' }));
    document.getElementById('btn-reload').addEventListener('click', () => vscode.postMessage({ type: 'reload' }));
    window.addEventListener('message', (e) => {
      if (e.data && e.data.type === 'reload' && e.data.url) {
        frame.src = e.data.url;
      }
    });
  </script>
</body>
</html>`;
  }

  dispose(): void {
    HtmlPreviewPanel.panels.delete(this.filePath);
    try {
      this.server.closeAllConnections?.();
      this.server.close();
    } catch {
      // ignore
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

function escapeAttr(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
