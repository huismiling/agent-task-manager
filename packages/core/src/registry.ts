import * as os from 'node:os';
import {
  mergeModelCatalogs,
  normalizeModelInputs,
  resolveModelIdFromCatalog,
} from './adapters/base.js';
import type {
  AgentAdapter,
  AgentInfo,
  AgentModelOptionInput,
  AgentTask,
  AgentUsageRecord,
  CustomAgentConfig,
  ModelInfo,
} from './types.js';

export interface ListAgentInfosOptions {
  homeDir?: string;
  defaultModels?: Record<string, string>;
  customAgentModels?: Record<string, AgentModelOptionInput[]>;
  observedModelsByAdapter?: Record<string, string[]>;
}

export class AdapterRegistry {
  private readonly adapters = new Map<string, AgentAdapter>();

  register(adapter: AgentAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  unregister(adapterId: string): void {
    this.adapters.delete(adapterId);
  }

  get(adapterId: string): AgentAdapter | undefined {
    return this.adapters.get(adapterId);
  }

  list(): AgentAdapter[] {
    return Array.from(this.adapters.values());
  }

  async resolveAvailableModels(
    adapterId: string,
    options: {
      homeDir?: string;
      customAgentModels?: Record<string, AgentModelOptionInput[]>;
      observedModels?: string[];
    } = {},
  ): Promise<ModelInfo[]> {
    const adapter = this.adapters.get(adapterId);
    if (!adapter) return [];
    const homeDir = options.homeDir ?? os.homedir();

    const discovered = adapter.discoverModels
      ? await adapter.discoverModels(homeDir).catch(() => [] as ModelInfo[])
      : [];
    const userConfigured = normalizeModelInputs(
      options.customAgentModels?.[adapter.id],
      adapter.name,
    );
    const observed = normalizeModelInputs(options.observedModels, adapter.name);

    // Priority order: user custom models -> live CLI discovered models -> built-in presets -> observed in history
    return mergeModelCatalogs(
      userConfigured,
      discovered,
      adapter.availableModels,
      observed,
    );
  }

  async listAgentInfos(
    input: Record<string, string> | ListAgentInfosOptions = {},
  ): Promise<AgentInfo[]> {
    const isOptionsObj =
      'defaultModels' in input ||
      'customAgentModels' in input ||
      'homeDir' in input ||
      'observedModelsByAdapter' in input;

    const opts: ListAgentInfosOptions = isOptionsObj
      ? (input as ListAgentInfosOptions)
      : { defaultModels: input as Record<string, string> };

    const homeDir = opts.homeDir ?? os.homedir();
    const defaultModels = opts.defaultModels ?? {};
    const customAgentModels = opts.customAgentModels ?? {};
    const observedByAdapter = opts.observedModelsByAdapter ?? {};

    const adapters = this.list();
    return Promise.all(
      adapters.map(async (adapter) => {
        const [detection, nativeConfig, availableModels] = await Promise.all([
          adapter.detectInstalled().catch(() => ({
            installed: false,
            version: undefined,
          })),
          adapter.readNativeConfig
            ? adapter.readNativeConfig(homeDir).catch(() => ({
                model: undefined,
                configPath: undefined,
              }))
            : Promise.resolve({ model: undefined, configPath: undefined }),
          this.resolveAvailableModels(adapter.id, {
            homeDir,
            customAgentModels,
            observedModels: observedByAdapter[adapter.id],
          }),
        ]);

        const resolvedNativeModel = resolveModelIdFromCatalog(
          nativeConfig.model,
          availableModels,
        );
        const resolvedOverride = resolveModelIdFromCatalog(
          defaultModels[adapter.id],
          availableModels,
        );
        const finalCatalog = resolvedNativeModel
          ? mergeModelCatalogs(availableModels, [
              { id: resolvedNativeModel, label: nativeConfig.model || resolvedNativeModel },
            ])
          : availableModels;

        return {
          id: adapter.id,
          name: adapter.name,
          category: adapter.category,
          installed: detection.installed,
          cliCommand: adapter.cliCommand,
          version: detection.version,
          defaultModel: resolvedOverride ?? resolvedNativeModel ?? finalCatalog[0]?.id,
          configuredModel: resolvedNativeModel,
          configPath: nativeConfig.configPath,
          availableModels: finalCatalog,
          optionDefinitions: adapter.optionDefinitions,
          capabilities: adapter.capabilities,
          description: adapter.description,
        };
      }),
    );
  }
}

export interface RankedAgentInfo {
  agent: AgentInfo;
  usageCount: number;
  hostUsageCount: number;
  lastUsedAt: number;
}

/**
 * Ranks agents by historical usage frequency (non-subagent task count + explicit launch count),
 * breaking ties by most recent activity, host-specific usage, local installation status, and name.
 */
export function sortAgentsByUsage(
  agents: AgentInfo[],
  tasks: AgentTask[],
  explicitUsage: Record<string, AgentUsageRecord> = {},
  preferredHostId?: string,
): RankedAgentInfo[] {
  const taskCounts = new Map<string, number>();
  const hostCounts = new Map<string, number>();
  const lastActivity = new Map<string, number>();

  for (const t of tasks) {
    if (t.isSubagent) continue;
    taskCounts.set(t.adapterId, (taskCounts.get(t.adapterId) ?? 0) + 1);
    if (preferredHostId && t.hostId === preferredHostId) {
      hostCounts.set(t.adapterId, (hostCounts.get(t.adapterId) ?? 0) + 1);
    }
    const ts = Date.parse(t.updatedAt || t.createdAt);
    if (!Number.isNaN(ts) && ts > (lastActivity.get(t.adapterId) ?? 0)) {
      lastActivity.set(t.adapterId, ts);
    }
  }

  return agents
    .map((agent) => {
      const explicit = explicitUsage[agent.id];
      const usageCount = (taskCounts.get(agent.id) ?? 0) + (explicit?.count ?? 0);
      const hostUsageCount = hostCounts.get(agent.id) ?? 0;
      const lastUsedAt = Math.max(
        lastActivity.get(agent.id) ?? 0,
        explicit?.lastUsedAt ?? 0,
      );
      return { agent, usageCount, hostUsageCount, lastUsedAt };
    })
    .sort((a, b) => {
      if (b.usageCount !== a.usageCount) return b.usageCount - a.usageCount;
      if (b.lastUsedAt !== a.lastUsedAt) return b.lastUsedAt - a.lastUsedAt;
      if (b.hostUsageCount !== a.hostUsageCount) return b.hostUsageCount - a.hostUsageCount;
      if (a.agent.installed !== b.agent.installed) {
        return Number(b.agent.installed) - Number(a.agent.installed);
      }
      return a.agent.name.localeCompare(b.agent.name);
    });
}

export type CustomAdapterFactory = (config: CustomAgentConfig) => AgentAdapter;
