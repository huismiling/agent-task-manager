import type {
  AgentInfo,
  AgentOptionDefinition,
  ModelInfo,
  TaskDetail,
  TaskStatus,
  WorkLogEntry,
} from '@agent-hub/core';

interface ModelFamilyGroup {
  familyId: string;
  familyLabel: string;
  provider?: string;
  variants: ModelInfo[];
}

const EFFORT_ORDER: Record<string, number> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
};

function formatEffortLabel(effort?: string): string {
  if (!effort) return 'Default';
  const map: Record<string, string> = {
    none: 'None',
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'XHigh',
    max: 'Max',
  };
  return map[effort.toLowerCase()] ?? effort;
}

function formatVariantLabel(variant: string): string {
  const map: Record<string, string> = {
    standard: 'Standard',
    max: 'Max (1M)',
  };
  return map[variant.toLowerCase()] ?? variant;
}

function buildDynamicModelOptions(
  selectedFamily: ModelFamilyGroup | undefined,
  baseOptionDefs: AgentOptionDefinition[],
  familyHasEffortVariants: boolean,
): AgentOptionDefinition[] {
  const singleModel =
    selectedFamily && selectedFamily.variants.length === 1
      ? selectedFamily.variants[0]
      : undefined;
  const out: AgentOptionDefinition[] = [];

  if (!familyHasEffortVariants && singleModel?.supportedEfforts && singleModel.supportedEfforts.length > 0) {
    out.push({
      key: 'effort',
      label: 'Effort',
      choices: [
        { value: '', label: 'Default' },
        ...singleModel.supportedEfforts.map((e) => ({
          value: e,
          label: formatEffortLabel(e),
        })),
      ],
    });
  }

  if (singleModel?.supportedVariants && singleModel.supportedVariants.length > 1) {
    out.push({
      key: 'variant',
      label: 'Context',
      choices: [
        { value: '', label: 'Default' },
        ...singleModel.supportedVariants.map((v) => ({
          value: v,
          label: formatVariantLabel(v),
        })),
      ],
    });
  }

  const dynamicKeys = new Set(out.map((o) => o.key));
  for (const opt of baseOptionDefs) {
    if (opt.key === 'effort' && (familyHasEffortVariants || singleModel?.supportedEfforts !== undefined)) {
      continue;
    }
    if (dynamicKeys.has(opt.key)) continue;
    out.push(opt);
  }
  return out;
}

function groupModelFamilies(models: ModelInfo[]): ModelFamilyGroup[] {
  const map = new Map<string, ModelFamilyGroup>();
  for (const m of models) {
    const familyId = m.familyId || m.id;
    const familyLabel = m.familyLabel || m.label;
    const existing = map.get(familyId);
    if (existing) {
      existing.variants.push(m);
    } else {
      map.set(familyId, {
        familyId,
        familyLabel,
        provider: m.provider,
        variants: [m],
      });
    }
  }
  for (const group of map.values()) {
    group.variants.sort(
      (a, b) =>
        (EFFORT_ORDER[(a.effort ?? '').toLowerCase()] ?? 99) -
        (EFFORT_ORDER[(b.effort ?? '').toLowerCase()] ?? 99),
    );
  }
  return Array.from(map.values());
}

function renderGroupedFamilyOptions(
  families: ModelFamilyGroup[],
  selectedFamilyId: string,
  defaultOptionLabel: string,
  includeCustom = true,
): string {
  const byProvider = new Map<string, ModelFamilyGroup[]>();
  for (const fam of families) {
    const prov = fam.provider || '';
    const list = byProvider.get(prov) ?? [];
    list.push(fam);
    byProvider.set(prov, list);
  }

  const parts: string[] = [`<option value="">${escapeHtml(defaultOptionLabel)}</option>`];
  const hasMultipleProviders = byProvider.size > 1 && Array.from(byProvider.keys()).some(Boolean);

  for (const [provider, list] of byProvider.entries()) {
    const opts = list
      .map(
        (fam) =>
          `<option value="${escapeHtml(fam.familyId)}" ${fam.familyId === selectedFamilyId ? 'selected' : ''}>${escapeHtml(fam.familyLabel)}</option>`,
      )
      .join('');
    if (hasMultipleProviders && provider) {
      parts.push(`<optgroup label="${escapeHtml(provider)}">${opts}</optgroup>`);
    } else {
      parts.push(opts);
    }
  }

  if (includeCustom) {
    parts.push(
      `<option value="__custom__" ${selectedFamilyId === '__custom__' ? 'selected' : ''}>Custom model ID...</option>`,
    );
  }
  return parts.join('');
}

function resolveSelectedModelParts(
  rawModel: string,
  models: ModelInfo[],
): { familyId: string; effort: string; isCustom: boolean } {
  if (!rawModel) return { familyId: '', effort: '', isCustom: false };
  const exact = models.find(
    (m) =>
      m.id === rawModel || m.label.toLowerCase() === rawModel.toLowerCase(),
  );
  if (exact) {
    return {
      familyId: exact.familyId || exact.id,
      effort: exact.effort || '',
      isCustom: false,
    };
  }
  return { familyId: '__custom__', effort: '', isCustom: true };
}

function resolveModelIdFromFamilyAndEffort(
  familyId: string,
  effort: string,
  customValue: string,
  families: ModelFamilyGroup[],
): string {
  if (familyId === '__custom__') return customValue.trim();
  if (!familyId) return '';
  const fam = families.find((f) => f.familyId === familyId);
  if (!fam) return familyId;
  if (fam.variants.length === 1) return fam.variants[0].id;
  const matched = fam.variants.find((v) => (v.effort || '') === effort);
  return matched?.id ?? fam.variants[0].id;
}

interface VsCodeApi {
  postMessage(message: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

const vscode = acquireVsCodeApi();

interface FileItemMeta {
  path: string;
  mtimeMs?: number;
  lastTouchedMs?: number;
}

type FileSortMode = 'time_desc' | 'time_asc' | 'name_asc';

interface AppState {
  detail: TaskDetail | null;
  agents: AgentInfo[];
  fileItems: FileItemMeta[];
  fileSort: FileSortMode;
  filterKind: 'all' | 'conversation' | 'tools' | 'thinking' | 'errors';
  searchQuery: string;
  expandedDrawer: 'files' | 'subagents' | null;
  selectedAgentId: string;
  selectedFamilyId: string;
  selectedEffort: string;
  customModelValue: string;
  selectedOptions: Record<string, string>;
  takeoverAgentId: string;
  takeoverFamilyId: string;
  takeoverEffort: string;
  takeoverCustomModel: string;
  takeoverOptions: Record<string, string>;
  showTakeoverModal: boolean;
  toast: { level: 'info' | 'error'; message: string } | null;
  composerPrompt: string;
  composerMode: 'headless' | 'interactive';
}

const state: AppState = {
  detail: null,
  agents: [],
  fileItems: [],
  fileSort: 'time_desc',
  filterKind: 'all',
  searchQuery: '',
  expandedDrawer: null,
  selectedAgentId: '',
  selectedFamilyId: '',
  selectedEffort: '',
  customModelValue: '',
  selectedOptions: {},
  takeoverAgentId: '',
  takeoverFamilyId: '',
  takeoverEffort: '',
  takeoverCustomModel: '',
  takeoverOptions: {},
  showTakeoverModal: false,
  toast: null,
  composerPrompt: '',
  composerMode: 'headless',
};

let toastTimer: number | undefined;

window.addEventListener('message', (event) => {
  const msg = event.data as Record<string, unknown>;
  if (msg.type === 'taskDetail') {
    const incoming = msg.detail as TaskDetail;
    const isNewTask = state.detail?.task.id !== incoming.task.id;
    state.detail = incoming;
    state.agents = (msg.agents as AgentInfo[]) ?? [];
    state.fileItems =
      (msg.fileItems as FileItemMeta[] | undefined) ??
      (incoming.task.modifiedFiles ?? []).map((p) => ({ path: p }));
    if (isNewTask || !state.selectedAgentId) {
      state.expandedDrawer = null;
      state.selectedAgentId = incoming.task.adapterId;
    }
    const usingSameAgent = state.selectedAgentId === incoming.task.adapterId;
    const agentInfo = state.agents.find((a) => a.id === state.selectedAgentId);
    const models = usingSameAgent
      ? incoming.availableModels.length > 0
        ? incoming.availableModels
        : agentInfo?.availableModels ?? []
      : agentInfo?.availableModels ?? [];
    const activeRaw = usingSameAgent
      ? incoming.task.preferredModel || incoming.task.model || ''
      : agentInfo?.defaultModel || '';
    const resolved = resolveSelectedModelParts(activeRaw, models);
    state.selectedFamilyId = resolved.familyId;
    state.selectedEffort = resolved.effort;
    state.customModelValue = resolved.isCustom ? activeRaw : '';
    if (usingSameAgent) {
      state.selectedOptions = { ...(incoming.task.sessionOptions ?? {}) };
    }
    render();
    if (isNewTask) {
      scrollLogsToBottom();
    }
  } else if (msg.type === 'appendLog' && state.detail) {
    state.detail.logs.push(msg.entry as WorkLogEntry);
    render();
    scrollLogsToBottom();
  } else if (msg.type === 'statusChanged' && state.detail) {
    state.detail.task.status = msg.status as TaskStatus;
    state.detail.task.pid = msg.pid as number | undefined;
    if (typeof msg.message === 'string') {
      showToast('info', msg.message);
    }
    render();
  } else if (msg.type === 'titleUpdated' && state.detail && typeof msg.title === 'string') {
    state.detail.task.title = msg.title;
    render();
  } else if (msg.type === 'toast') {
    showToast(msg.level as 'info' | 'error', String(msg.message ?? ''));
  } else if (msg.type === 'error') {
    showToast('error', String(msg.message ?? 'Error loading task'));
  }
});

function showToast(level: 'info' | 'error', message: string): void {
  state.toast = { level, message };
  renderToastOnly();
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    state.toast = null;
    renderToastOnly();
  }, 4500);
}

function renderToastOnly(): void {
  const el = document.getElementById('toast-container');
  if (!el) return;
  if (!state.toast) {
    el.innerHTML = '';
    return;
  }
  el.innerHTML = `<div class="toast toast-${state.toast.level}">${escapeHtml(state.toast.message)}</div>`;
}

function scrollLogsToBottom(): void {
  requestAnimationFrame(() => {
    const list = document.getElementById('logs-container');
    if (list) list.scrollTop = list.scrollHeight;
  });
}

function getFilteredLogs(logs: WorkLogEntry[]): WorkLogEntry[] {
  return logs.filter((entry) => {
    if (state.filterKind === 'conversation' && entry.kind !== 'user' && entry.kind !== 'assistant') {
      return false;
    }
    if (state.filterKind === 'tools' && entry.kind !== 'tool_call' && entry.kind !== 'tool_result') {
      return false;
    }
    if (state.filterKind === 'thinking' && entry.kind !== 'thinking') {
      return false;
    }
    if (state.filterKind === 'errors' && entry.kind !== 'error') {
      return false;
    }
    if (state.searchQuery) {
      const q = state.searchQuery.toLowerCase();
      const hay = `${entry.content} ${entry.toolName ?? ''} ${entry.toolInput ?? ''} ${entry.toolOutput ?? ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function render(preserveScroll = true): void {
  const app = document.getElementById('app');
  if (!app) return;

  const prevLogsEl = document.getElementById('logs-container');
  const prevScrollTop = prevLogsEl?.scrollTop ?? null;
  const wasNearBottom = prevLogsEl
    ? prevLogsEl.scrollHeight - prevLogsEl.scrollTop - prevLogsEl.clientHeight < 48
    : false;

  if (!state.detail) {
    app.innerHTML = `<div class="loading">Loading agent task worklog...</div>`;
    return;
  }

  const { task, logs, availableModels, optionDefinitions, subagents = [], parentTask } = state.detail;
  const effectiveAgentId = state.selectedAgentId || task.adapterId;
  const isCrossAgent = effectiveAgentId !== task.adapterId;
  const selectedAgentInfo = state.agents.find((a) => a.id === effectiveAgentId);
  const selectableAgents = getSelectableAgentsForTask(task.adapterId, state.agents);

  const mergedModels = isCrossAgent
    ? selectedAgentInfo?.availableModels ?? []
    : availableModels.length > 0
      ? availableModels
      : selectedAgentInfo?.availableModels ?? [];
  const families = groupModelFamilies(mergedModels);
  const selectedFamily = families.find((f) => f.familyId === state.selectedFamilyId);
  const familyHasEffortVariants = Boolean(
    selectedFamily &&
      selectedFamily.variants.length > 1 &&
      selectedFamily.variants.some((v) => Boolean(v.effort)),
  );
  const effectiveOptionDefs = buildDynamicModelOptions(
    selectedFamily,
    isCrossAgent
      ? selectedAgentInfo?.optionDefinitions ?? []
      : optionDefinitions ?? selectedAgentInfo?.optionDefinitions ?? [],
    familyHasEffortVariants,
  );

  const agentDefaultModel = selectedAgentInfo?.defaultModel;
  const defaultModelLabel = agentDefaultModel
    ? mergedModels.find((m) => m.id === agentDefaultModel)?.label ?? agentDefaultModel
    : '';
  const filteredLogs = getFilteredLogs(logs);
  const targetAgentLabel = selectedAgentInfo?.name ?? effectiveAgentId;

  const tokenText = task.usage?.totalTokens
    ? `${task.usage.totalTokens.toLocaleString()} tokens`
    : '';
  const shortSession =
    task.sessionId.length > 10 ? task.sessionId.slice(0, 8) : task.sessionId;
  const shortCwd = task.cwd
    ? task.cwd.split(/[\\/]/).filter(Boolean).pop() || task.cwd
    : '';
  const updatedFull = new Date(task.updatedAt).toLocaleString();
  const updatedShort = formatTime(task.updatedAt);

  app.innerHTML = `
    <div id="toast-container"></div>
    <header class="header">
      <div class="header-top">
        <div class="title-block">
          ${
            parentTask
              ? `<div class="parent-breadcrumb">
                  <button class="btn-link" data-open-task="${escapeHtml(parentTask.id)}">← Back to Parent Conversation: ${escapeHtml(parentTask.title)}</button>
                </div>`
              : ''
          }
          <div class="badges">
            <span class="badge status-${escapeHtml(task.status)}">${escapeHtml(task.status.toUpperCase())}</span>
            ${task.isSubagent ? `<span class="badge badge-subagent">SUB-AGENT${task.subagentRole ? ` · ${escapeHtml(task.subagentRole)}` : ''}</span>` : ''}
            <span class="badge badge-agent">${escapeHtml(task.agentName)}</span>
            <span class="badge badge-host">${escapeHtml(task.hostName)} · ${escapeHtml(task.hostKind)}</span>
            ${
              task.remoteSession?.alive
                ? `<span class="badge badge-remote-bg" title="Persistent remote background session (${escapeHtml(task.remoteSession.mux)}:${escapeHtml(task.remoteSession.sessionName)}) — survives SSH disconnect">REMOTE BG · ${escapeHtml(task.remoteSession.mux.toUpperCase())}</span>`
                : ''
            }
            <span class="badge badge-meta" title="Session ID: ${escapeHtml(task.sessionId)}">#${escapeHtml(shortSession)}</span>
            ${shortCwd ? `<button class="badge badge-meta badge-workspace" data-reveal-file="${escapeHtml(task.cwd!)}" title="Workspace: ${escapeHtml(task.cwd!)}&#10;Click to reveal in File Manager">📁 ${escapeHtml(shortCwd)}</button>` : ''}
            <span class="badge badge-meta" title="Updated: ${escapeHtml(updatedFull)}">${escapeHtml(updatedShort)}</span>
            ${task.pid ? `<span class="badge badge-meta">PID ${task.pid}</span>` : ''}
            ${tokenText ? `<span class="badge badge-meta">${escapeHtml(tokenText)}</span>` : ''}
          </div>
          <div class="title-line">
            <h1 class="task-title">${escapeHtml(task.title)}</h1>
            <button class="btn-icon" id="btn-regen-title" title="Generate concise title with small model">✨</button>
          </div>
        </div>
        <div class="header-actions">
          <button class="btn btn-primary" id="btn-resume" title="${isCrossAgent ? `Hand off and continue with ${escapeHtml(targetAgentLabel)} in VS Code Terminal` : task.remoteSession?.alive ? `Attach to live remote background session (${escapeHtml(task.remoteSession.mux)}:${escapeHtml(task.remoteSession.sessionName)})` : 'Resume natively in VS Code Terminal'}">${isCrossAgent ? `Continue in Terminal (${escapeHtml(targetAgentLabel)})` : task.remoteSession?.alive ? 'Attach Remote Terminal' : 'Resume in Terminal'}</button>
          <button class="btn btn-accent" id="btn-takeover" title="Advanced Takeover / Handoff options">Takeover / Handoff</button>
          ${task.status === 'running' || task.pid ? `<button class="btn btn-danger" id="btn-stop">Stop</button>` : ''}
          <button class="btn" id="btn-export">Export MD</button>
          <button class="btn" id="btn-refresh">Refresh</button>
        </div>
      </div>

      <div class="model-bar">
        <div class="control-group">
          <label for="agent-select">Agent</label>
          <select id="agent-select" class="select">
            ${selectableAgents
              .map((a) => {
                const isSrc = a.id === task.adapterId;
                const tag = isSrc ? ' (Current)' : a.installed ? '' : ' (Not detected)';
                return `<option value="${escapeHtml(a.id)}" ${a.id === effectiveAgentId ? 'selected' : ''}>${escapeHtml(a.name)}${escapeHtml(tag)}</option>`;
              })
              .join('')}
          </select>
        </div>

        <div class="control-group">
          <label for="model-family-select">Model</label>
          <select id="model-family-select" class="select">
            ${renderGroupedFamilyOptions(
              families,
              state.selectedFamilyId,
              defaultModelLabel ? `Default (${defaultModelLabel})` : 'Agent Default',
              true,
            )}
          </select>
        </div>

        ${
          familyHasEffortVariants && selectedFamily
            ? `<div class="control-group">
                <label for="model-effort-select">Effort</label>
                <select id="model-effort-select" class="select">
                  ${selectedFamily.variants
                    .map(
                      (v) =>
                        `<option value="${escapeHtml(v.effort || '')}" ${(v.effort || '') === state.selectedEffort ? 'selected' : ''}>${escapeHtml(formatEffortLabel(v.effort))}</option>`,
                    )
                    .join('')}
                </select>
              </div>`
            : ''
        }

        ${
          state.selectedFamilyId === '__custom__'
            ? `<div class="control-group">
                <label for="custom-model-input">Custom ID</label>
                <input id="custom-model-input" class="input" type="text" placeholder="Enter model ID..." value="${escapeHtml(state.customModelValue)}" />
              </div>`
            : ''
        }

        ${effectiveOptionDefs
          .map(
            (opt) => `<div class="control-group">
              <label for="opt-${escapeHtml(opt.key)}">${escapeHtml(opt.label)}</label>
              <select id="opt-${escapeHtml(opt.key)}" class="select" data-session-opt="${escapeHtml(opt.key)}">
                ${opt.choices
                  .map(
                    (c) =>
                      `<option value="${escapeHtml(c.value)}" ${(state.selectedOptions[opt.key] ?? opt.defaultValue ?? '') === c.value ? 'selected' : ''}>${escapeHtml(c.label)}</option>`,
                  )
                  .join('')}
              </select>
            </div>`,
          )
          .join('')}

        ${
          isCrossAgent
            ? `<span class="badge badge-handoff">Handoff: ${escapeHtml(task.agentName)} → ${escapeHtml(targetAgentLabel)}</span>`
            : `<button class="btn btn-secondary" id="btn-apply-model">Apply</button>`
        }
      </div>

      ${renderDrawerStrip(state.fileItems, subagents)}
    </header>

    <div class="filter-bar">
      <div class="filter-chips">
        ${(['all', 'conversation', 'tools', 'thinking', 'errors'] as const)
          .map(
            (k) =>
              `<button class="chip ${state.filterKind === k ? 'chip-active' : ''}" data-filter="${k}">${filterLabel(k)}</button>`,
          )
          .join('')}
      </div>
      <input id="search-input" class="input search-input" type="search" placeholder="Search worklog..." value="${escapeHtml(state.searchQuery)}" />
      <span class="entry-count">${filteredLogs.length} / ${logs.length} entries</span>
    </div>

    <main id="logs-container" class="logs-container">
      ${
        filteredLogs.length === 0
          ? `<div class="empty-state">No worklog entries match the current filter.</div>`
          : filteredLogs.map(renderLogEntry).join('')
      }
    </main>

    <footer class="composer">
      <textarea id="composer-input" class="composer-textarea" rows="2" placeholder="${isCrossAgent ? `Send follow-up to continue with ${escapeHtml(targetAgentLabel)} (auto handoff)... (Ctrl/Cmd+Enter)` : task.remoteSession?.alive ? `Send new message / instruction to live remote background session (${escapeHtml(task.remoteSession.mux)})... (Ctrl/Cmd+Enter)` : 'Send follow-up instruction to continue this task... (Ctrl/Cmd+Enter)'}">${escapeHtml(state.composerPrompt)}</textarea>
      <div class="composer-controls">
        <select id="composer-mode" class="select">
          <option value="headless" ${state.composerMode === 'headless' ? 'selected' : ''}>${task.remoteSession?.alive ? `Send to Remote Background (${escapeHtml(task.remoteSession.mux)})` : task.hostKind === 'ssh' ? 'Continue in Remote Background (Survives Disconnect)' : 'Continue in Panel (Headless Stream)'}</option>
          <option value="interactive" ${state.composerMode === 'interactive' ? 'selected' : ''}>${task.remoteSession?.alive ? `Attach Remote Terminal (${escapeHtml(task.remoteSession.mux)})` : 'Open in Terminal (Interactive)'}</option>
        </select>
        <button class="btn btn-primary" id="btn-send-continue">${isCrossAgent ? `Continue with ${escapeHtml(targetAgentLabel)}` : task.remoteSession?.alive && state.composerMode === 'headless' ? 'Send Instruction' : 'Continue Task'}</button>
      </div>
    </footer>

    ${state.showTakeoverModal ? renderTakeoverModal() : ''}
  `;

  renderToastOnly();
  bindEvents();

  if (preserveScroll && prevScrollTop !== null) {
    const nextLogsEl = document.getElementById('logs-container');
    if (nextLogsEl) {
      nextLogsEl.scrollTop = wasNearBottom ? nextLogsEl.scrollHeight : prevScrollTop;
    }
  }
}

function sortFileItems(items: FileItemMeta[], mode: FileSortMode): FileItemMeta[] {
  const copy = [...items];
  const getTime = (it: FileItemMeta) => it.mtimeMs ?? it.lastTouchedMs ?? 0;
  if (mode === 'time_desc') {
    copy.sort((a, b) => getTime(b) - getTime(a) || a.path.localeCompare(b.path));
  } else if (mode === 'time_asc') {
    copy.sort((a, b) => getTime(a) - getTime(b) || a.path.localeCompare(b.path));
  } else {
    copy.sort((a, b) => shortPath(a.path).localeCompare(shortPath(b.path)));
  }
  return copy;
}

function formatFileTimeTag(item: FileItemMeta): string {
  const ms = item.mtimeMs ?? item.lastTouchedMs;
  if (!ms) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function renderDrawerStrip(
  files: FileItemMeta[],
  subagents: NonNullable<TaskDetail['subagents']>,
): string {
  if (files.length === 0 && subagents.length === 0) return '';

  const filesOpen = state.expandedDrawer === 'files' && files.length > 0;
  const subsOpen = state.expandedDrawer === 'subagents' && subagents.length > 0;

  const toggles: string[] = [];
  if (files.length > 0) {
    toggles.push(
      `<button class="drawer-toggle ${filesOpen ? 'drawer-toggle-active' : ''}" data-drawer="files">${filesOpen ? '▾' : '▸'} Files (${files.length})</button>`,
    );
  }
  if (subagents.length > 0) {
    toggles.push(
      `<button class="drawer-toggle ${subsOpen ? 'drawer-toggle-active' : ''}" data-drawer="subagents">${subsOpen ? '▾' : '▸'} Sub-Agents (${subagents.length})</button>`,
    );
  }

  let body = '';
  if (filesOpen) {
    const sorted = sortFileItems(files, state.fileSort);
    body = `
      <div class="drawer-panel">
        <div class="files-toolbar">
          <span class="files-toolbar-label">Sort:</span>
          <button class="sort-pill ${state.fileSort === 'time_desc' ? 'sort-pill-active' : ''}" data-file-sort="time_desc">Time ↓ (Newest)</button>
          <button class="sort-pill ${state.fileSort === 'time_asc' ? 'sort-pill-active' : ''}" data-file-sort="time_asc">Time ↑ (Oldest)</button>
          <button class="sort-pill ${state.fileSort === 'name_asc' ? 'sort-pill-active' : ''}" data-file-sort="name_asc">Name A-Z</button>
        </div>
        <div class="files-bar">
          ${sorted
            .map((item) => {
              const timeTag = formatFileTimeTag(item);
              const fullTime = item.mtimeMs
                ? `Modified: ${new Date(item.mtimeMs).toLocaleString()}`
                : item.lastTouchedMs
                  ? `Mentioned: ${new Date(item.lastTouchedMs).toLocaleString()}`
                  : '';
              const titleText = fullTime
                ? `${item.path}\n${fullTime}\nRight-click for more options`
                : `${item.path}\nRight-click for more options`;
              return `<span class="file-chip-group"><button class="file-chip" data-file="${escapeHtml(item.path)}" title="${escapeHtml(titleText)}">${escapeHtml(shortPath(item.path))}${timeTag ? `<span class="file-chip-time">${escapeHtml(timeTag)}</span>` : ''}</button><button class="file-chip-reveal" data-reveal-file="${escapeHtml(item.path)}" title="Reveal in File Manager">📂</button></span>`;
            })
            .join('')}
        </div>
      </div>
    `;
  } else if (subsOpen) {
    body = `
      <div class="drawer-panel">
        <div class="subagents-list">
          ${subagents
            .map(
              (sa) => `
              <button class="subagent-card" data-open-task="${escapeHtml(sa.id)}" title="${escapeHtml(sa.title)}">
                <span class="badge status-${escapeHtml(sa.status)}">${escapeHtml(sa.status)}</span>
                <span class="subagent-title">${escapeHtml(sa.title)}</span>
                <span class="subagent-meta">${escapeHtml([sa.model, sa.messageCount ? `${sa.messageCount} entries` : ''].filter(Boolean).join(' · '))}</span>
              </button>
            `,
            )
            .join('')}
        </div>
      </div>
    `;
  }

  return `
    <div class="drawer-strip">
      <div class="drawer-toggles">${toggles.join('')}</div>
      ${body}
    </div>
  `;
}

function renderLogEntry(entry: WorkLogEntry): string {
  const timeStr = formatTime(entry.timestamp);
  const badgeText =
    entry.kind === 'tool_call'
      ? `TOOL · ${entry.toolName ?? 'call'}`
      : entry.kind.toUpperCase();

  if (entry.kind === 'thinking') {
    return `
      <details class="log-entry log-thinking">
        <summary class="log-summary">
          <span class="log-kind kind-thinking">THINKING</span>
          <span class="log-summary-text">${escapeHtml(entry.title || entry.content.slice(0, 120))}</span>
          <span class="log-time">${escapeHtml(timeStr)}</span>
        </summary>
        <pre class="log-pre">${escapeHtml(entry.content)}</pre>
      </details>
    `;
  }

  if (entry.kind === 'tool_call' || entry.kind === 'tool_result') {
    const fileChips =
      entry.files && entry.files.length > 0
        ? `<div class="entry-files">${entry.files
            .slice(0, 8)
            .map(
              (f) =>
                `<span class="file-chip-group"><button class="file-chip" data-file="${escapeHtml(f)}" title="Open ${escapeHtml(f)} (Right-click for more options)">${escapeHtml(shortPath(f))}</button><button class="file-chip-reveal" data-reveal-file="${escapeHtml(f)}" title="Reveal in File Manager">📂</button></span>`,
            )
            .join('')}</div>`
        : '';
    return `
      <details class="log-entry log-${entry.kind}">
        <summary class="log-summary">
          <span class="log-kind kind-${entry.kind}">${escapeHtml(badgeText)}</span>
          <span class="log-summary-text">${escapeHtml((entry.content || entry.toolOutput || '').slice(0, 140))}</span>
          <span class="log-time">${escapeHtml(timeStr)}</span>
        </summary>
        ${fileChips}
        ${entry.toolInput ? `<div class="tool-section"><div class="tool-label">Input</div><pre class="log-pre">${linkifyPlainText(entry.toolInput)}</pre></div>` : ''}
        ${entry.toolOutput ? `<div class="tool-section"><div class="tool-label">Output</div><pre class="log-pre">${linkifyPlainText(entry.toolOutput.slice(0, 8000))}</pre></div>` : ''}
      </details>
    `;
  }

  const displayContent =
    entry.kind === 'user' ? cleanClientUserText(entry.content) : entry.content;

  return `
    <article class="log-entry log-${entry.kind}">
      <div class="log-header">
        <span class="log-kind kind-${entry.kind}">${escapeHtml(badgeText)}</span>
        ${entry.model ? `<span class="log-model">${escapeHtml(entry.model)}</span>` : ''}
        <span class="log-time">${escapeHtml(timeStr)}</span>
      </div>
      <div class="log-body md-body">${formatText(displayContent)}</div>
    </article>
  `;
}

function renderTakeoverModal(): string {
  const task = state.detail!.task;
  const handoffTargets = state.agents.filter((a) => a.capabilities.canReceiveHandoff);
  const activeTarget =
    handoffTargets.find((a) => a.id === state.takeoverAgentId) ??
    handoffTargets.find((a) => a.id === task.adapterId) ??
    handoffTargets.find((a) => a.installed) ??
    handoffTargets[0];

  const targetModels = activeTarget?.availableModels ?? [];
  const targetFamilies = groupModelFamilies(targetModels);
  const selectedFam = targetFamilies.find((f) => f.familyId === state.takeoverFamilyId);
  const hasEffortVariants = Boolean(
    selectedFam &&
      selectedFam.variants.length > 1 &&
      selectedFam.variants.some((v) => Boolean(v.effort)),
  );
  const targetOptionDefs = buildDynamicModelOptions(
    selectedFam,
    activeTarget?.optionDefinitions ?? [],
    hasEffortVariants,
  );

  return `
    <div class="modal-backdrop" id="modal-backdrop">
      <div class="modal">
        <div class="modal-header">
          <h2>Takeover / Cross-Agent Handoff</h2>
          <button class="btn" id="btn-close-modal">✕</button>
        </div>
        <div class="modal-body">
          <p class="modal-hint">
            Generate a structured handoff bundle (worklog + modified files + workspace context) and hand this task over to any supported CLI agent and model.
          </p>
          <div class="form-field">
            <label for="takeover-agent">Target Agent</label>
            <select id="takeover-agent" class="select">
              ${handoffTargets
                .map(
                  (a) =>
                    `<option value="${escapeHtml(a.id)}" ${a.id === activeTarget?.id ? 'selected' : ''}>${escapeHtml(a.name)} ${a.installed ? '(Installed)' : '(Not detected)'}</option>`,
                )
                .join('')}
            </select>
          </div>
          <div class="form-grid">
            <div class="form-field">
              <label for="takeover-family-select">Target Model</label>
              <select id="takeover-family-select" class="select">
                ${renderGroupedFamilyOptions(
                  targetFamilies,
                  state.takeoverFamilyId,
                  'Target Agent Default',
                  true,
                )}
              </select>
            </div>
            ${
              hasEffortVariants && selectedFam
                ? `<div class="form-field">
                    <label for="takeover-effort-select">Effort</label>
                    <select id="takeover-effort-select" class="select">
                      ${selectedFam.variants
                        .map(
                          (v) =>
                            `<option value="${escapeHtml(v.effort || '')}" ${(v.effort || '') === state.takeoverEffort ? 'selected' : ''}>${escapeHtml(formatEffortLabel(v.effort))}</option>`,
                        )
                        .join('')}
                    </select>
                  </div>`
                : ''
            }
            ${targetOptionDefs
              .map(
                (opt) => `<div class="form-field">
                  <label for="takeover-opt-${escapeHtml(opt.key)}">${escapeHtml(opt.label)}</label>
                  <select id="takeover-opt-${escapeHtml(opt.key)}" class="select" data-takeover-opt="${escapeHtml(opt.key)}">
                    ${opt.choices
                      .map(
                        (c) =>
                          `<option value="${escapeHtml(c.value)}" ${(state.takeoverOptions[opt.key] ?? opt.defaultValue ?? '') === c.value ? 'selected' : ''}>${escapeHtml(c.label)}</option>`,
                      )
                      .join('')}
                  </select>
                </div>`,
              )
              .join('')}
          </div>
          ${
            state.takeoverFamilyId === '__custom__'
              ? `<div class="form-field">
                  <label for="takeover-custom-model">Custom Model ID</label>
                  <input id="takeover-custom-model" class="input" type="text" placeholder="Enter custom model ID..." value="${escapeHtml(state.takeoverCustomModel)}" />
                </div>`
              : ''
          }
          <div class="form-field">
            <label for="takeover-mode">Execution Mode</label>
            <select id="takeover-mode" class="select">
              <option value="interactive">Interactive Terminal (Recommended)</option>
              <option value="headless">Headless Stream in Panel</option>
            </select>
          </div>
          <div class="form-row">
            <label class="checkbox-label">
              <input type="checkbox" id="takeover-stop-source" ${task.status === 'running' ? 'checked' : ''} />
              Stop source agent process before takeover
            </label>
            ${
              task.hostKind !== 'local'
                ? `<label class="checkbox-label">
                    <input type="checkbox" id="takeover-local" checked />
                    Pull context and run locally in VS Code (Cross-Host Takeover)
                  </label>`
                : ''
            }
          </div>
          <div class="form-field">
            <label for="takeover-note">Additional Takeover Instructions (optional)</label>
            <textarea id="takeover-note" class="composer-textarea" rows="3" placeholder="e.g. Focus on fixing the remaining failing tests and summarize changes..."></textarea>
          </div>
        </div>
        <div class="modal-footer">
          <button class="btn" id="btn-cancel-modal">Cancel</button>
          <button class="btn btn-primary" id="btn-confirm-takeover">Launch Takeover</button>
        </div>
      </div>
    </div>
  `;
}

function bindEvents(): void {
  document.getElementById('btn-refresh')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'refresh' });
  });

  document.getElementById('btn-regen-title')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'regenerateTitle' });
  });

  document.getElementById('btn-resume')?.addEventListener('click', () => {
    const task = state.detail?.task;
    const model = getSelectedModelId() || undefined;
    const sessionOptions = getCleanOptions(state.selectedOptions);
    if (task && state.selectedAgentId && state.selectedAgentId !== task.adapterId) {
      vscode.postMessage({
        type: 'takeoverTask',
        targetAdapterId: state.selectedAgentId,
        targetModel: model,
        sessionOptions,
        mode: 'interactive',
        stopSource: task.status === 'running',
        executeLocally: false,
      });
      return;
    }
    vscode.postMessage({
      type: 'resumeTerminal',
      model,
      sessionOptions,
    });
  });

  const agentSelect = document.getElementById('agent-select') as HTMLSelectElement | null;
  agentSelect?.addEventListener('change', () => {
    const nextAgentId = agentSelect.value;
    state.selectedAgentId = nextAgentId;
    state.selectedOptions = {};
    state.customModelValue = '';
    const task = state.detail?.task;
    const isSame = task && nextAgentId === task.adapterId;
    const agentInfo = state.agents.find((a) => a.id === nextAgentId);
    const models = isSame
      ? state.detail!.availableModels.length > 0
        ? state.detail!.availableModels
        : agentInfo?.availableModels ?? []
      : agentInfo?.availableModels ?? [];
    const defaultRaw = isSame
      ? task.preferredModel || task.model || agentInfo?.defaultModel || ''
      : agentInfo?.defaultModel || '';
    const resolved = resolveSelectedModelParts(defaultRaw, models);
    state.selectedFamilyId = resolved.familyId;
    state.selectedEffort = resolved.effort;
    if (resolved.isCustom) state.customModelValue = defaultRaw;
    if (isSame && task.sessionOptions) {
      state.selectedOptions = { ...task.sessionOptions };
    }
    render();
  });

  document.getElementById('btn-stop')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'stopTask' });
  });

  document.getElementById('btn-export')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'exportMarkdown' });
  });

  document.getElementById('btn-takeover')?.addEventListener('click', () => {
    const task = state.detail?.task;
    const handoffTargets = state.agents.filter((a) => a.capabilities.canReceiveHandoff);
    const defaultTarget =
      handoffTargets.find((a) => a.id === task?.adapterId) ??
      handoffTargets.find((a) => a.installed) ??
      handoffTargets[0];
    initTakeoverSelectionForAgent(defaultTarget);
    state.showTakeoverModal = true;
    render();
  });

  const modelFamilySel = document.getElementById('model-family-select') as HTMLSelectElement | null;
  modelFamilySel?.addEventListener('change', () => {
    state.selectedFamilyId = modelFamilySel.value;
    const families = getCurrentFamilies();
    const fam = families.find((f) => f.familyId === state.selectedFamilyId);
    if (fam && fam.variants.length > 0) {
      const keep = fam.variants.find((v) => (v.effort || '') === state.selectedEffort);
      const preferred =
        keep ??
        fam.variants.find((v) => v.effort === 'high') ??
        fam.variants.find((v) => v.effort === 'medium') ??
        fam.variants[0];
      state.selectedEffort = preferred.effort || '';
      const single = fam.variants.length === 1 ? fam.variants[0] : undefined;
      if (single?.supportedEfforts && !single.supportedEfforts.includes(state.selectedOptions.effort ?? '')) {
        delete state.selectedOptions.effort;
      }
      if (single?.supportedVariants && !single.supportedVariants.includes(state.selectedOptions.variant ?? '')) {
        delete state.selectedOptions.variant;
      }
    } else {
      state.selectedEffort = '';
    }
    render();
  });

  const modelEffortSel = document.getElementById('model-effort-select') as HTMLSelectElement | null;
  modelEffortSel?.addEventListener('change', () => {
    state.selectedEffort = modelEffortSel.value;
  });

  const customModelInput = document.getElementById('custom-model-input') as HTMLInputElement | null;
  customModelInput?.addEventListener('input', () => {
    state.customModelValue = customModelInput.value;
  });

  document.querySelectorAll<HTMLSelectElement>('[data-session-opt]').forEach((sel) => {
    sel.addEventListener('change', () => {
      const key = sel.dataset.sessionOpt;
      if (key) state.selectedOptions[key] = sel.value;
    });
  });

  document.getElementById('btn-apply-model')?.addEventListener('click', () => {
    const model = getSelectedModelId();
    const opts = getCleanOptions(state.selectedOptions);
    if (!model && Object.keys(opts).length === 0) {
      showToast('error', 'Select a model or option first.');
      return;
    }
    vscode.postMessage({ type: 'switchModel', model, sessionOptions: opts });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.filterKind = btn.dataset.filter as AppState['filterKind'];
      render(false);
      if (state.filterKind === 'conversation' || state.filterKind === 'all') {
        scrollLogsToBottom();
      }
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-file-sort]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.fileSort = btn.dataset.fileSort as FileSortMode;
      render(true);
    });
  });

  document.querySelectorAll<HTMLElement>('[data-file]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      hideFileContextMenu();
      const filePath = el.dataset.file;
      if (!filePath) return;
      const line = el.dataset.line ? Number(el.dataset.line) : undefined;
      const endLine = el.dataset.endLine ? Number(el.dataset.endLine) : undefined;
      const column = el.dataset.column ? Number(el.dataset.column) : undefined;
      vscode.postMessage({ type: 'openFile', filePath, line, endLine, column });
    });

    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const filePath = el.dataset.file;
      if (!filePath) return;
      const line = el.dataset.line ? Number(el.dataset.line) : undefined;
      const endLine = el.dataset.endLine ? Number(el.dataset.endLine) : undefined;
      const column = el.dataset.column ? Number(el.dataset.column) : undefined;
      showFileContextMenu(e.clientX, e.clientY, { filePath, line, endLine, column });
    });
  });

  document.querySelectorAll<HTMLElement>('[data-reveal-file]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      hideFileContextMenu();
      const filePath = el.dataset.revealFile;
      if (!filePath) return;
      vscode.postMessage({ type: 'revealFile', filePath });
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-open-task]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.openTask) {
        vscode.postMessage({ type: 'openTaskById', taskId: btn.dataset.openTask });
      }
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-drawer]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.drawer as 'files' | 'subagents';
      state.expandedDrawer = state.expandedDrawer === target ? null : target;
      render();
    });
  });

  const searchInput = document.getElementById('search-input') as HTMLInputElement | null;
  searchInput?.addEventListener('input', () => {
    state.searchQuery = searchInput.value;
    render();
    const next = document.getElementById('search-input') as HTMLInputElement | null;
    if (next) {
      next.focus();
      next.setSelectionRange(next.value.length, next.value.length);
    }
  });

  const composerInput = document.getElementById('composer-input') as HTMLTextAreaElement | null;
  composerInput?.addEventListener('input', () => {
    state.composerPrompt = composerInput.value;
  });
  composerInput?.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      submitContinue();
    }
  });

  const composerMode = document.getElementById('composer-mode') as HTMLSelectElement | null;
  composerMode?.addEventListener('change', () => {
    state.composerMode = composerMode.value as 'headless' | 'interactive';
  });

  document.getElementById('btn-send-continue')?.addEventListener('click', submitContinue);

  // Modal bindings
  const closeModal = () => {
    state.showTakeoverModal = false;
    render();
  };
  document.getElementById('btn-close-modal')?.addEventListener('click', closeModal);
  document.getElementById('btn-cancel-modal')?.addEventListener('click', closeModal);

  const takeoverAgentSel = document.getElementById('takeover-agent') as HTMLSelectElement | null;
  takeoverAgentSel?.addEventListener('change', () => {
    const agent = state.agents.find((a) => a.id === takeoverAgentSel.value);
    initTakeoverSelectionForAgent(agent);
    render();
  });

  const takeoverFamSel = document.getElementById('takeover-family-select') as HTMLSelectElement | null;
  takeoverFamSel?.addEventListener('change', () => {
    state.takeoverFamilyId = takeoverFamSel.value;
    const agent = state.agents.find((a) => a.id === state.takeoverAgentId);
    const families = groupModelFamilies(agent?.availableModels ?? []);
    const fam = families.find((f) => f.familyId === state.takeoverFamilyId);
    if (fam && fam.variants.length > 0) {
      const keep = fam.variants.find((v) => (v.effort || '') === state.takeoverEffort);
      const preferred =
        keep ??
        fam.variants.find((v) => v.effort === 'high') ??
        fam.variants[0];
      state.takeoverEffort = preferred.effort || '';
    } else {
      state.takeoverEffort = '';
    }
    render();
  });

  const takeoverEffortSel = document.getElementById('takeover-effort-select') as HTMLSelectElement | null;
  takeoverEffortSel?.addEventListener('change', () => {
    state.takeoverEffort = takeoverEffortSel.value;
  });

  const takeoverCustomInput = document.getElementById('takeover-custom-model') as HTMLInputElement | null;
  takeoverCustomInput?.addEventListener('input', () => {
    state.takeoverCustomModel = takeoverCustomInput.value;
  });

  document.querySelectorAll<HTMLSelectElement>('[data-takeover-opt]').forEach((sel) => {
    sel.addEventListener('change', () => {
      const key = sel.dataset.takeoverOpt;
      if (key) state.takeoverOptions[key] = sel.value;
    });
  });

  document.getElementById('btn-confirm-takeover')?.addEventListener('click', () => {
    const targetAdapterId =
      (document.getElementById('takeover-agent') as HTMLSelectElement | null)?.value || 'claude-code';
    const agent = state.agents.find((a) => a.id === targetAdapterId);
    const families = groupModelFamilies(agent?.availableModels ?? []);
    const targetModel =
      resolveModelIdFromFamilyAndEffort(
        state.takeoverFamilyId,
        state.takeoverEffort,
        state.takeoverCustomModel,
        families,
      ) || undefined;
    const sessionOptions = getCleanOptions(state.takeoverOptions);
    const mode =
      ((document.getElementById('takeover-mode') as HTMLSelectElement | null)?.value as
        | 'interactive'
        | 'headless') || 'interactive';
    const stopSource =
      (document.getElementById('takeover-stop-source') as HTMLInputElement | null)?.checked ?? false;
    const executeLocally =
      (document.getElementById('takeover-local') as HTMLInputElement | null)?.checked ?? false;
    const additionalInstruction =
      (document.getElementById('takeover-note') as HTMLTextAreaElement | null)?.value.trim() || undefined;

    state.showTakeoverModal = false;
    render();

    vscode.postMessage({
      type: 'takeoverTask',
      targetAdapterId,
      targetModel,
      sessionOptions,
      mode,
      stopSource,
      executeLocally,
      additionalInstruction,
    });
  });
}

function getSelectableAgentsForTask(
  sourceAdapterId: string,
  agents: AgentInfo[],
): AgentInfo[] {
  const src = agents.find((a) => a.id === sourceAdapterId);
  const others = agents
    .filter((a) => a.id !== sourceAdapterId && a.capabilities.canReceiveHandoff)
    .sort((a, b) => Number(b.installed) - Number(a.installed));
  return src ? [src, ...others] : others;
}

function getCurrentFamilies(): ModelFamilyGroup[] {
  if (!state.detail) return [];
  const effectiveAgentId = state.selectedAgentId || state.detail.task.adapterId;
  const isCrossAgent = effectiveAgentId !== state.detail.task.adapterId;
  const agentInfo = state.agents.find((a) => a.id === effectiveAgentId);
  const models = isCrossAgent
    ? agentInfo?.availableModels ?? []
    : state.detail.availableModels.length > 0
      ? state.detail.availableModels
      : agentInfo?.availableModels ?? [];
  return groupModelFamilies(models);
}

function getSelectedModelId(): string {
  return resolveModelIdFromFamilyAndEffort(
    state.selectedFamilyId,
    state.selectedEffort,
    state.customModelValue,
    getCurrentFamilies(),
  );
}

function getCleanOptions(raw: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v && v.trim()) out[k] = v.trim();
  }
  return out;
}

function initTakeoverSelectionForAgent(agent?: AgentInfo): void {
  state.takeoverAgentId = agent?.id ?? '';
  state.takeoverOptions = {};
  state.takeoverCustomModel = '';
  const models = agent?.availableModels ?? [];
  const defaultRaw = agent?.defaultModel ?? '';
  const resolved = resolveSelectedModelParts(defaultRaw, models);
  state.takeoverFamilyId = resolved.familyId;
  state.takeoverEffort = resolved.effort;
  if (resolved.isCustom) state.takeoverCustomModel = defaultRaw;
}

function submitContinue(): void {
  const prompt = state.composerPrompt.trim();
  if (state.composerMode === 'headless' && !prompt) {
    showToast('error', 'Enter a follow-up prompt to continue in headless mode.');
    return;
  }
  const task = state.detail?.task;
  const model = getSelectedModelId() || undefined;
  const sessionOptions = getCleanOptions(state.selectedOptions);

  if (task && state.selectedAgentId && state.selectedAgentId !== task.adapterId) {
    vscode.postMessage({
      type: 'takeoverTask',
      targetAdapterId: state.selectedAgentId,
      targetModel: model,
      sessionOptions,
      mode: state.composerMode,
      stopSource: task.status === 'running',
      executeLocally: false,
      additionalInstruction: prompt || undefined,
    });
    state.composerPrompt = '';
    render();
    return;
  }

  vscode.postMessage({
    type: 'continueTask',
    prompt,
    mode: state.composerMode,
    model,
    sessionOptions,
  });
  state.composerPrompt = '';
  render();
}

function filterLabel(k: AppState['filterKind']): string {
  switch (k) {
    case 'all':
      return 'All';
    case 'conversation':
      return 'Conversation';
    case 'tools':
      return 'Tool Calls';
    case 'thinking':
      return 'Thinking';
    case 'errors':
      return 'Errors';
  }
}

function shortPath(p: string): string {
  const parts = p.split('/');
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : p;
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString();
  } catch {
    return iso;
  }
}

const FILE_EXT_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|json|jsonl|ndjson|md|markdown|mdx|py|go|rs|java|kt|swift|c|cc|cpp|cxx|h|hpp|cu|cuh|rb|php|sh|zsh|bash|fish|yaml|yml|toml|ini|cfg|conf|css|scss|less|html|htm|xml|svg|sql|graphql|proto|txt|log|env|lock|vsix|vue|svelte|astro|tf|hcl|dockerfile|csv|tsv|pdf|docx|doc|xlsx|xls|pptx|ppt|png|jpg|jpeg|gif|webp|bmp|ico|avif|mp4|webm|mov|m4v|ogv|mp3|wav|m4a|ogg|flac|aac|opus|diff|patch|rtf|odt|ods|odp)$/i;

const SPECIAL_BASENAME_RE =
  /^(?:Dockerfile|Makefile|CMakeLists\.txt|Gemfile|Rakefile|Procfile|Vagrantfile|LICENSE|README)$/i;

function looksLikeFilePath(candidate: string): boolean {
  const cleaned = candidate
    .replace(/^file:\/\//i, '')
    .replace(/#L\d+(?:-L?\d+)?$/i, '')
    .replace(/:\d+(?::\d+)?$/, '');
  if (!cleaned || cleaned.length > 280) return false;
  if (/^https?:\/\//i.test(cleaned) || /^mailto:/i.test(cleaned)) return false;
  if (/[\s<>]/.test(cleaned)) return false;
  const base = cleaned.split(/[\\/]/).pop() || '';
  if (SPECIAL_BASENAME_RE.test(base)) return true;
  if (FILE_EXT_RE.test(cleaned)) return true;
  return false;
}

function renderFileLinkHtml(
  rawHref: string,
  displayText: string,
  extraClass = '',
): string {
  const trimmed = rawHref.trim();
  let pathPart = trimmed;
  let line: number | undefined;
  let endLine: number | undefined;
  let column: number | undefined;

  const hashM = pathPart.match(/#L(\d+)(?:-L?(\d+))?$/i);
  if (hashM) {
    pathPart = pathPart.slice(0, hashM.index);
    line = Number(hashM[1]);
    if (hashM[2]) endLine = Number(hashM[2]);
  }
  const colM = pathPart.match(/:(\d+)(?::(\d+))?$/);
  if (colM && !pathPart.startsWith('file://')) {
    pathPart = pathPart.slice(0, colM.index);
    line = Number(colM[1]);
    if (colM[2]) column = Number(colM[2]);
  }

  const attrs = [
    `class="inline-file-link${extraClass ? ` ${extraClass}` : ''}"`,
    `data-file="${escapeHtml(pathPart)}"`,
    line !== undefined ? `data-line="${line}"` : '',
    endLine !== undefined ? `data-end-line="${endLine}"` : '',
    column !== undefined ? `data-column="${column}"` : '',
    `title="Open ${escapeHtml(trimmed)} (Right-click for more options)"`,
  ]
    .filter(Boolean)
    .join(' ');
  return `<a href="#" ${attrs}>${escapeHtml(displayText)}</a>`;
}

function linkifyPlainText(raw: string): string {
  // Replace bare file:// URIs, absolute paths, and relative paths with line numbers cleanly
  const placeholders: string[] = [];
  const stash = (html: string): string => {
    const idx = placeholders.length;
    placeholders.push(html);
    return `\u0000FLINK_${idx}\u0000`;
  };

  let working = raw;

  // 1. file:// URIs
  working = working.replace(
    /file:\/\/[^\s"'<>()\[\]`]+/gi,
    (match) => stash(renderFileLinkHtml(match, shortPath(match.replace(/^file:\/\//i, '')))),
  );

  // 2. Absolute Unix paths or ~/ paths (avoiding http://... paths)
  working = working.replace(
    /(^|[\s"'(\[【（,=:])((?:~\/|\/(?:Users|home|opt|etc|srv|var|tmp|mnt|data|workspace|app|root|Volumes)\/)[^\s"'<>()\[\]`,;]+?(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)?)(?=[\s"'),\]】），;]|$)/g,
    (full, prefix: string, p: string) => {
      if (!looksLikeFilePath(p)) return full;
      return `${prefix}${stash(renderFileLinkHtml(p, p))}`;
    },
  );

  // 3. Relative paths containing at least one slash (e.g. packages/core/src/types.ts:42)
  working = working.replace(
    /(^|[\s"'(\[【（,])((?:\.\.?\/)?(?:[A-Za-z0-9_@.-]+\/)+[A-Za-z0-9_.-]+\.[a-zA-Z0-9]{1,8}(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)?)(?=[\s"'),\]】），;:]|$)/g,
    (full, prefix: string, p: string) => {
      if (!looksLikeFilePath(p)) return full;
      return `${prefix}${stash(renderFileLinkHtml(p, p))}`;
    },
  );

  let escaped = escapeHtml(working);
  escaped = escaped.replace(/\u0000FLINK_(\d+)\u0000/g, (_, idxStr: string) => {
    return placeholders[Number(idxStr)] ?? '';
  });
  return escaped;
}

function cleanClientUserText(raw: string): string {
  if (!raw) return '';
  let text = raw.replace(/\r\n/g, '\n');
  const reqMatches = Array.from(
    text.matchAll(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/gi),
  )
    .map((m) => m[1].trim())
    .filter(Boolean);
  if (reqMatches.length > 0) {
    text = reqMatches.join('\n\n');
  } else {
    text = text
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
      .replace(/<EPHEMERAL_MESSAGE>[\s\S]*?<\/EPHEMERAL_MESSAGE>/gi, '')
      .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '')
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
      .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, '')
      .replace(/<ide_opened_file>[\s\S]*?<\/ide_opened_file>/gi, '')
      .replace(/<ide_selection>[\s\S]*?<\/ide_selection>/gi, '')
      .replace(/<\/?USER_REQUEST>/gi, '');
  }
  return text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function formatInlineMarkdown(raw: string): string {
  const placeholders: string[] = [];
  const stash = (html: string): string => {
    const idx = placeholders.length;
    placeholders.push(html);
    return `\u0000PTOK_${idx}\u0000`;
  };

  let working = raw;

  // 1. Markdown links: file links -> clickable file opener; http(s) -> external link
  working = working.replace(
    /\[([^\]]+)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g,
    (full, label: string, target: string, title?: string) => {
      if (looksLikeFilePath(target) || target.startsWith('file://')) {
        return stash(renderFileLinkHtml(target, label));
      }
      if (/^https?:\/\//i.test(target)) {
        return stash(
          `<a class="md-ext-link" href="${escapeHtml(target)}"${title ? ` title="${escapeHtml(title)}"` : ''} target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`,
        );
      }
      return full;
    },
  );

  // 2. Inline code spans: `path/to/file.ts:12` or `code`
  working = working.replace(/`([^`\n]+)`/g, (_full, inner: string) => {
    const trimmed = inner.trim();
    if (looksLikeFilePath(trimmed)) {
      return stash(renderFileLinkHtml(trimmed, trimmed, 'inline-code-file'));
    }
    return stash(`<code class="inline-code">${escapeHtml(inner)}</code>`);
  });

  // 3. Bare file paths (and HTML-escape remaining text)
  let html = linkifyPlainText(working);

  // 4. Inline emphasis (only outside stashed placeholders/tags)
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
  html = html.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  html = html.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '<em>$1</em>');

  // 5. Restore stashed spans
  html = html.replace(/\u0000PTOK_(\d+)\u0000/g, (_, idxStr: string) => {
    return placeholders[Number(idxStr)] ?? '';
  });
  return html;
}

function formatText(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block (``` or ~~~)
    const fenceM = line.match(/^\s*(`{3,}|~{3,})([\w.+-]*)\s*$/);
    if (fenceM) {
      const fence = fenceM[1];
      const lang = fenceM[2] || '';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith(fence)) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      out.push(
        `<div class="md-code-wrap">${lang ? `<div class="md-code-lang">${escapeHtml(lang)}</div>` : ''}<pre class="code-block"><code>${linkifyPlainText(codeLines.join('\n'))}</code></pre></div>`,
      );
      continue;
    }

    // Heading (# .. ######)
    const headingM = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (headingM) {
      const lvl = headingM[1].length;
      out.push(`<h${lvl} class="md-h md-h${lvl}">${formatInlineMarkdown(headingM[2])}</h${lvl}>`);
      i++;
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      out.push('<hr class="md-hr" />');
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
        `<div class="md-table-wrap"><table class="md-table"><thead><tr>${headers
          .map((h) => `<th>${formatInlineMarkdown(h)}</th>`)
          .join('')}</tr></thead><tbody>${bodyRows
          .map(
            (r) =>
              `<tr>${headers
                .map((_, ci) => `<td>${formatInlineMarkdown(r[ci] ?? '')}</td>`)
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
      out.push(`<blockquote class="md-blockquote">${formatText(quoteLines.join('\n'))}</blockquote>`);
      continue;
    }

    // Unordered / task list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const content = lines[i].replace(/^\s*[-*+]\s+/, '');
        const taskM = content.match(/^\[([ xX])\]\s+(.*)$/);
        if (taskM) {
          const checked = taskM[1].toLowerCase() === 'x';
          items.push(
            `<li class="md-task"><input type="checkbox" disabled ${checked ? 'checked' : ''} /> ${formatInlineMarkdown(taskM[2])}</li>`,
          );
        } else {
          items.push(`<li>${formatInlineMarkdown(content)}</li>`);
        }
        i++;
      }
      out.push(`<ul class="md-list">${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(`<li>${formatInlineMarkdown(lines[i].replace(/^\s*\d+[.)]\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ol class="md-list">${items.join('')}</ol>`);
      continue;
    }

    // Paragraph (preserve single newlines as <br/>)
    const paraLines: string[] = [line];
    i++;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(?:#{1,6}\s|\s*`{3,}|\s*~{3,}|\s*>\s?|\s*[-*+]\s+|\s*\d+[.)]\s+|\s*(?:---+|\*\*\*+|___+)\s*$)/.test(
        lines[i],
      ) &&
      !(
        lines[i].includes('|') &&
        i + 1 < lines.length &&
        /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[i + 1])
      )
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    out.push(`<p class="md-p">${paraLines.map(formatInlineMarkdown).join('<br/>')}</p>`);
  }

  return out.join('');
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

let activeContextMenu: HTMLElement | null = null;

function hideFileContextMenu(): void {
  if (activeContextMenu) {
    activeContextMenu.remove();
    activeContextMenu = null;
  }
}

const PREVIEWABLE_DOC_RE =
  /\.(?:html|htm|md|markdown|mdx|csv|tsv|json|jsonl|ndjson|svg|png|jpg|jpeg|gif|webp|bmp|ico|avif|mp4|webm|mov|m4v|ogv|mp3|wav|m4a|ogg|flac|aac|opus|pdf|docx|xlsx|pptx|diff|patch|xml)$/i;

const BINARY_ONLY_DOC_RE =
  /\.(?:png|jpg|jpeg|gif|webp|bmp|ico|avif|mp4|webm|mov|m4v|ogv|mp3|wav|m4a|ogg|flac|aac|opus|pdf|docx|doc|xlsx|xls|pptx|ppt)$/i;

function showFileContextMenu(
  x: number,
  y: number,
  target: { filePath: string; line?: number; endLine?: number; column?: number },
): void {
  hideFileContextMenu();
  const isPreviewable = PREVIEWABLE_DOC_RE.test(target.filePath);
  const isBinaryOnly = BINARY_ONLY_DOC_RE.test(target.filePath);

  const menu = document.createElement('div');
  menu.className = 'file-context-menu';

  const items: Array<{ label: string; action: () => void }> = [];

  if (isPreviewable && target.line === undefined) {
    items.push({
      label: '👁 Preview Document',
      action: () =>
        vscode.postMessage({
          type: 'openFile',
          filePath: target.filePath,
          forcePreview: true,
        }),
    });
  }

  if (!isBinaryOnly) {
    items.push({
      label: isPreviewable && target.line === undefined ? '📝 Edit Source in VS Code' : '📄 Open in VS Code',
      action: () =>
        vscode.postMessage({
          type: 'openFile',
          filePath: target.filePath,
          line: target.line,
          endLine: target.endLine,
          column: target.column,
          forceEditor: true,
        }),
    });
  }

  items.push(
    {
      label: '🚀 Open in Default App',
      action: () => vscode.postMessage({ type: 'openExternalFile', filePath: target.filePath }),
    },
    {
      label: '📂 Reveal in File Manager',
      action: () => vscode.postMessage({ type: 'revealFile', filePath: target.filePath }),
    },
    {
      label: '📋 Copy Path',
      action: () => vscode.postMessage({ type: 'copyFilePath', filePath: target.filePath }),
    },
  );

  for (const item of items) {
    const btn = document.createElement('button');
    btn.className = 'file-context-menu-item';
    btn.textContent = item.label;
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      hideFileContextMenu();
      item.action();
    });
    menu.appendChild(btn);
  }

  document.body.appendChild(menu);
  activeContextMenu = menu;

  const rect = menu.getBoundingClientRect();
  const clampedX = Math.min(x, Math.max(8, window.innerWidth - rect.width - 8));
  const clampedY = Math.min(y, Math.max(8, window.innerHeight - rect.height - 8));
  menu.style.left = `${clampedX}px`;
  menu.style.top = `${clampedY}px`;
}

document.addEventListener('click', () => hideFileContextMenu());
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') hideFileContextMenu();
});
window.addEventListener('blur', () => hideFileContextMenu());

// Initial handshake
vscode.postMessage({ type: 'ready' });
