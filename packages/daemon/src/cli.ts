#!/usr/bin/env node
import { AgentHubDaemon } from './server.js';

function parseArgs(argv: string[]) {
  const opts: {
    port: number;
    host: string;
    name?: string;
    token?: string;
    workspaces: string[];
  } = {
    port: Number(process.env.AGENT_HUB_PORT || 7788),
    host: process.env.AGENT_HUB_HOST || '0.0.0.0',
    name: process.env.AGENT_HUB_NAME,
    token: process.env.AGENT_HUB_TOKEN,
    workspaces: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === '--port' || arg === '-p') && argv[i + 1]) {
      opts.port = Number(argv[++i]);
    } else if ((arg === '--host' || arg === '-H') && argv[i + 1]) {
      opts.host = argv[++i];
    } else if ((arg === '--name' || arg === '-n') && argv[i + 1]) {
      opts.name = argv[++i];
    } else if ((arg === '--token' || arg === '-t') && argv[i + 1]) {
      opts.token = argv[++i];
    } else if ((arg === '--workspace' || arg === '-w') && argv[i + 1]) {
      opts.workspaces.push(argv[++i]);
    } else if (arg === '--help' || arg === '-h') {
      console.log(`Agent Hub Remote Daemon

Usage:
  agent-hub-daemon [options]

Options:
  -p, --port <port>          Listen port (default: 7788 or AGENT_HUB_PORT)
  -H, --host <host>          Bind address (default: 0.0.0.0 or AGENT_HUB_HOST)
  -n, --name <name>          Display name for this host
  -t, --token <token>        Optional bearer token for auth (or AGENT_HUB_TOKEN)
  -w, --workspace <dir>      Workspace directory to scan (repeatable)
  -h, --help                 Show this help
`);
      process.exit(0);
    }
  }
  return opts;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const daemon = new AgentHubDaemon({
    port: args.port,
    host: args.host,
    hostName: args.name,
    token: args.token,
    workspaces: args.workspaces,
  });

  const { host, port } = await daemon.start();
  console.log(`[agent-hub-daemon] Listening on http://${host}:${port} (WS: ws://${host}:${port}/ws)`);
  if (args.token) {
    console.log('[agent-hub-daemon] Bearer token authentication enabled.');
  }

  const shutdown = async () => {
    console.log('\n[agent-hub-daemon] Shutting down...');
    await daemon.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('[agent-hub-daemon] Fatal error:', err);
  process.exit(1);
});
