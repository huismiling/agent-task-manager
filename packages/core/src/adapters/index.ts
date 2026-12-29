import { AdapterRegistry } from '../registry.js';
import type { CustomAgentConfig } from '../types.js';
import { AiderAdapter } from './aider.js';
import { ClaudeCodeAdapter } from './claudeCode.js';
import { ClineRooAdapter } from './clineRoo.js';
import { CodexCliAdapter } from './codexCli.js';
import { CopilotChatAdapter } from './copilotChat.js';
import { CursorIdeAdapter } from './cursorIde.js';
import { CustomCliAdapter } from './customCli.js';
import { AntigravityAdapter, GeminiCliAdapter, parseAgyModelsOutput } from './geminiAntigravity.js';
import { OpenCodeAdapter } from './openCode.js';
import { TraeCliAdapter } from './traeCli.js';

export {
  AiderAdapter,
  AntigravityAdapter,
  ClaudeCodeAdapter,
  ClineRooAdapter,
  CodexCliAdapter,
  CopilotChatAdapter,
  CursorIdeAdapter,
  CustomCliAdapter,
  GeminiCliAdapter,
  OpenCodeAdapter,
  TraeCliAdapter,
  parseAgyModelsOutput,
};
export * from './base.js';

export function createDefaultAdapterRegistry(
  customAgents: CustomAgentConfig[] = [],
): AdapterRegistry {
  const registry = new AdapterRegistry();
  registry.register(new ClaudeCodeAdapter());
  registry.register(new CodexCliAdapter());
  registry.register(new TraeCliAdapter());
  registry.register(new AntigravityAdapter());
  registry.register(new GeminiCliAdapter());
  registry.register(new OpenCodeAdapter());
  registry.register(new AiderAdapter());
  registry.register(new CursorIdeAdapter());
  registry.register(new ClineRooAdapter());
  registry.register(new CopilotChatAdapter());

  for (const cfg of customAgents) {
    if (cfg.id && cfg.name && cfg.sessionsDir && cfg.cliCommand) {
      registry.register(new CustomCliAdapter(cfg));
    }
  }
  return registry;
}
