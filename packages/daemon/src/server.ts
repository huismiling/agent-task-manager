import * as http from 'node:http';
import * as os from 'node:os';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  createDefaultAdapterRegistry,
  LocalHostProvider,
  type ContinueTaskOptions,
  type CustomAgentConfig,
  type DaemonEvent,
  type StartTaskOptions,
  type TakeoverOptions,
} from '@agent-hub/core';

export interface AgentHubDaemonOptions {
  port?: number;
  host?: string;
  hostId?: string;
  hostName?: string;
  homeDir?: string;
  workspaces?: string[];
  token?: string;
  pollIntervalMs?: number;
  customAgents?: CustomAgentConfig[];
}

export class AgentHubDaemon {
  private readonly provider: LocalHostProvider;
  private readonly server: http.Server;
  private readonly wss: WebSocketServer;
  private readonly clients = new Set<WebSocket>();
  private pollTimer?: NodeJS.Timeout;
  private unsubscribeProvider?: () => void;
  private readonly hostId: string;
  private readonly hostName: string;
  private readonly token?: string;

  constructor(private readonly options: AgentHubDaemonOptions = {}) {
    this.hostId = options.hostId || os.hostname();
    this.hostName = options.hostName || os.hostname();
    this.token = options.token;

    const registry = createDefaultAdapterRegistry(options.customAgents ?? []);
    this.provider = new LocalHostProvider(registry, {
      hostId: 'local',
      hostName: this.hostName,
      homeDir: options.homeDir,
      workspaces: options.workspaces,
    });

    this.server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });

    this.wss = new WebSocketServer({ noServer: true });
    this.server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname !== '/ws') {
        socket.destroy();
        return;
      }
      if (!this.isAuthorized(req.headers.authorization, url.searchParams.get('token'))) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.clients.add(ws);
        ws.send(
          JSON.stringify({
            type: 'hello',
            hostId: this.hostId,
            hostName: this.hostName,
            version: '0.1.0',
          } satisfies DaemonEvent),
        );
        ws.on('close', () => this.clients.delete(ws));
        ws.on('error', () => this.clients.delete(ws));
      });
    });

    this.unsubscribeProvider = this.provider.onEvent((event) => {
      this.broadcast(event);
    });
  }

  async start(): Promise<{ port: number; host: string }> {
    const port = this.options.port ?? 7788;
    const host = this.options.host ?? '127.0.0.1';

    await this.provider.listTasks();

    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => {
        this.server.off('error', reject);
        resolve();
      });
    });

    const pollMs = this.options.pollIntervalMs ?? 10_000;
    this.pollTimer = setInterval(async () => {
      try {
        const [tasks, metrics] = await Promise.all([
          this.provider.listTasks(),
          this.provider.getMetrics(),
        ]);
        this.broadcast({
          type: 'tasks_updated',
          hostId: this.hostId,
          tasks,
          timestamp: new Date().toISOString(),
        });
        if (metrics) {
          this.broadcast({
            type: 'host_metrics',
            hostId: this.hostId,
            metrics,
          });
        }
      } catch {
        // ignore transient scan errors
      }
    }, pollMs);

    const addr = this.server.address();
    const boundPort = typeof addr === 'object' && addr ? addr.port : port;
    return { port: boundPort, host };
  }

  async stop(): Promise<void> {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.unsubscribeProvider?.();
    this.provider.dispose();
    for (const ws of this.clients) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private broadcast(event: DaemonEvent): void {
    const payload = JSON.stringify(event);
    for (const ws of this.clients) {
      if (ws.readyState === ws.OPEN) {
        ws.send(payload);
      }
    }
  }

  private isAuthorized(authHeader?: string, queryToken?: string | null): boolean {
    if (!this.token) return true;
    if (queryToken && queryToken === this.token) return true;
    if (!authHeader) return false;
    return authHeader === `Bearer ${this.token}`;
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    res.setHeader('Content-Type', 'application/json; charset=utf-8');

    if (pathname === '/health') {
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          ok: true,
          hostId: this.hostId,
          hostName: this.hostName,
          status: this.provider.getStatus(),
        }),
      );
      return;
    }

    if (!this.isAuthorized(req.headers.authorization, url.searchParams.get('token'))) {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    try {
      if (method === 'GET' && pathname === '/api/tasks') {
        const tasks = await this.provider.listTasks();
        res.end(JSON.stringify({ hostId: this.hostId, hostName: this.hostName, tasks }));
        return;
      }

      if (method === 'GET' && pathname === '/api/agents') {
        const agents = await this.provider.listAgents();
        res.end(JSON.stringify({ agents }));
        return;
      }

      if (method === 'GET' && pathname === '/api/metrics') {
        const metrics = await this.provider.getMetrics();
        res.end(JSON.stringify({ hostId: this.hostId, hostName: this.hostName, metrics }));
        return;
      }

      if (method === 'GET' && pathname === '/api/files') {
        const filePath = url.searchParams.get('path') ?? '';
        const cwd = url.searchParams.get('cwd') ?? undefined;
        const result = await this.provider.readFile(filePath, cwd);
        res.end(JSON.stringify(result));
        return;
      }

      if (method === 'POST' && pathname === '/api/tasks/start') {
        const body = await readJsonBody<StartTaskOptions>(req);
        const result = await this.provider.startNewTask({
          ...body,
          mode: body.mode ?? 'headless',
        });
        res.end(JSON.stringify(result));
        return;
      }

      const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)(?:\/([a-z-]+))?$/);
      if (taskMatch) {
        const taskId = decodeURIComponent(taskMatch[1]);
        const action = taskMatch[2];

        if (method === 'GET' && !action) {
          const detail = await this.provider.getTaskDetail(taskId);
          if (!detail) {
            res.statusCode = 404;
            res.end(JSON.stringify({ error: 'Task not found' }));
            return;
          }
          res.end(JSON.stringify(detail));
          return;
        }

        if (method === 'GET' && action === 'resume-command') {
          const model = url.searchParams.get('model') ?? undefined;
          const command = await this.provider.buildResumeCommand(taskId, model);
          res.end(JSON.stringify({ command }));
          return;
        }

        if (method === 'POST' && action === 'continue') {
          const body = await readJsonBody<ContinueTaskOptions>(req);
          const result = await this.provider.continueTask(taskId, body);
          res.end(JSON.stringify(result));
          return;
        }

        if (method === 'POST' && action === 'takeover') {
          const body = await readJsonBody<TakeoverOptions>(req);
          const result = await this.provider.takeoverTask(taskId, body);
          res.end(JSON.stringify(result));
          return;
        }

        if (method === 'POST' && action === 'model') {
          const body = await readJsonBody<{ model: string; sessionOptions?: Record<string, string> }>(req);
          const result = await this.provider.switchModel(taskId, body.model, body.sessionOptions);
          res.end(JSON.stringify(result));
          return;
        }

        if (method === 'POST' && action === 'stop') {
          const stopped = await this.provider.stopTask(taskId);
          res.end(JSON.stringify({ stopped }));
          return;
        }
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'Not found' }));
    } catch (err) {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
  }
}

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {} as T;
  return JSON.parse(text) as T;
}
