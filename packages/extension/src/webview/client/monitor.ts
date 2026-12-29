import type { AgentTask, GpuDeviceMetrics, HostMetrics, HostStatus } from '@agent-hub/core';

interface VsCodeApi {
  postMessage(message: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

const vscode = acquireVsCodeApi();

interface MonitorState {
  hostId: string;
  host: HostStatus | null;
  hosts: HostStatus[];
  metrics: HostMetrics | null;
  tasks: AgentTask[];
  autoRefresh: boolean;
}

const state: MonitorState = {
  hostId: 'local',
  host: null,
  hosts: [],
  metrics: null,
  tasks: [],
  autoRefresh: true,
};

window.addEventListener('message', (event) => {
  const msg = event.data as Record<string, unknown>;
  if (msg.type === 'monitorState') {
    state.hostId = String(msg.hostId ?? 'local');
    state.host = (msg.host as HostStatus | null) ?? null;
    state.hosts = (msg.hosts as HostStatus[]) ?? [];
    state.metrics = (msg.metrics as HostMetrics | null) ?? null;
    state.tasks = (msg.tasks as AgentTask[]) ?? [];
    state.autoRefresh = Boolean(msg.autoRefresh);
    render();
  }
});

function render(): void {
  const root = document.getElementById('monitor-app');
  if (!root) return;

  const host = state.host;
  const m = state.metrics;

  const hostOptions = state.hosts
    .map(
      (h) =>
        `<option value="${escapeHtml(h.id)}" ${h.id === state.hostId ? 'selected' : ''}>${escapeHtml(h.name)} (${escapeHtml(h.kind)}${h.connected ? '' : ' · offline'})</option>`,
    )
    .join('');

  root.innerHTML = `
    <div class="monitor-shell">
      <header class="header">
        <div class="header-top">
          <div class="title-block">
            <div class="badges">
              <span class="badge ${host?.connected !== false ? 'status-running' : 'status-error'}">${host?.connected !== false ? 'ONLINE' : 'OFFLINE'}</span>
              ${host ? `<span class="badge badge-host">${escapeHtml(host.kind)}</span>` : ''}
              ${m ? `<span class="badge badge-meta">${escapeHtml(m.platform)}/${escapeHtml(m.arch)}</span>` : ''}
              ${m?.gpus.length ? `<span class="badge badge-agent">${m.gpus.length}× Accelerator${m.gpus.length > 1 ? 's' : ''}</span>` : ''}
            </div>
            <h1 class="task-title">${escapeHtml(host?.name ?? m?.hostName ?? 'Machine Monitor')}</h1>
            <div class="meta-row">
              ${m ? `<span>Hostname: <code>${escapeHtml(m.hostname)}</code></span>` : ''}
              ${m?.kernel ? `<span>Kernel: <code>${escapeHtml(m.kernel)}</code></span>` : ''}
              ${m ? `<span>Uptime: ${escapeHtml(formatUptime(m.uptimeSeconds))}</span>` : ''}
              ${m ? `<span>Updated: ${escapeHtml(new Date(m.collectedAt).toLocaleTimeString())}</span>` : ''}
            </div>
          </div>
          <div class="header-actions">
            ${
              state.hosts.length > 1
                ? `<select id="host-select" class="select">${hostOptions}</select>`
                : ''
            }
            <label class="checkbox-label">
              <input type="checkbox" id="chk-auto-refresh" ${state.autoRefresh ? 'checked' : ''} />
              Auto (5s)
            </label>
            <button class="btn btn-primary" id="btn-refresh-metrics">Refresh</button>
          </div>
        </div>
      </header>

      <main class="monitor-body">
        ${
          !m
            ? `<div class="empty-state">Unable to collect metrics from this host.${host?.error ? ` Error: ${escapeHtml(host.error)}` : ''}</div>`
            : `
              <section class="metric-grid">
                ${renderCpuCard(m)}
                ${renderMemoryCard(m)}
                ${renderDiskCard(m)}
              </section>

              <section class="monitor-section">
                <div class="section-header">
                  <h2>GPUs & AI Accelerators (${m.gpus.length})</h2>
                  ${renderVendorBadges(m.gpus)}
                </div>
                ${
                  m.gpus.length === 0
                    ? `<div class="empty-card">${escapeHtml(m.gpuProbeNote || 'No dedicated GPU / NPU detected on this host.')}</div>`
                    : renderGroupedGpuSections(m.gpus)
                }
              </section>

              <section class="monitor-section">
                <div class="section-header">
                  <h2>Agent Tasks on This Host (${state.tasks.length})</h2>
                </div>
                ${
                  state.tasks.length === 0
                    ? `<div class="empty-card">No agent tasks discovered on this host.</div>`
                    : `<div class="host-tasks-list">
                        ${state.tasks
                          .slice(0, 15)
                          .map(
                            (t) => `
                            <button class="host-task-row" data-open-task="${escapeHtml(t.id)}">
                              <span class="badge status-${escapeHtml(t.status)}">${escapeHtml(t.status)}</span>
                              <span class="badge badge-agent">${escapeHtml(t.agentName)}</span>
                              <span class="host-task-title">${escapeHtml(t.title)}</span>
                              <span class="host-task-meta">${escapeHtml(t.preferredModel || t.model || '')}</span>
                            </button>
                          `,
                          )
                          .join('')}
                      </div>`
                }
              </section>
            `
        }
      </main>
    </div>
  `;

  bindEvents();
}

function renderCpuCard(m: HostMetrics): string {
  const pct = clamp(m.cpu.usagePercent);
  const loadText =
    m.cpu.loadAvg1m !== undefined
      ? `Load: ${m.cpu.loadAvg1m} / ${m.cpu.loadAvg5m ?? '-'} / ${m.cpu.loadAvg15m ?? '-'}`
      : '';
  return `
    <div class="metric-card">
      <div class="metric-card-top">
        <span class="metric-label">CPU</span>
        <span class="metric-value ${levelClass(pct)}">${pct.toFixed(1)}%</span>
      </div>
      ${renderBar(pct)}
      <div class="metric-sub">${escapeHtml(m.cpu.model)}</div>
      <div class="metric-meta">
        <span>${m.cpu.cores} cores</span>
        ${m.cpu.speedMHz ? `<span>${(m.cpu.speedMHz / 1000).toFixed(2)} GHz</span>` : ''}
        ${loadText ? `<span>${escapeHtml(loadText)}</span>` : ''}
      </div>
    </div>
  `;
}

function renderMemoryCard(m: HostMetrics): string {
  const pct = clamp(m.memory.usagePercent);
  const swapText =
    m.memory.swapTotalBytes && m.memory.swapTotalBytes > 0
      ? `Swap: ${formatBytes(m.memory.swapUsedBytes ?? 0)} / ${formatBytes(m.memory.swapTotalBytes)}`
      : '';
  return `
    <div class="metric-card">
      <div class="metric-card-top">
        <span class="metric-label">Memory</span>
        <span class="metric-value ${levelClass(pct)}">${pct.toFixed(1)}%</span>
      </div>
      ${renderBar(pct)}
      <div class="metric-sub">${formatBytes(m.memory.usedBytes)} / ${formatBytes(m.memory.totalBytes)}</div>
      <div class="metric-meta">
        <span>Free: ${formatBytes(m.memory.freeBytes)}</span>
        ${swapText ? `<span>${escapeHtml(swapText)}</span>` : ''}
      </div>
    </div>
  `;
}

function renderDiskCard(m: HostMetrics): string {
  const primary = m.disks[0];
  if (!primary) {
    return `
      <div class="metric-card">
        <div class="metric-card-top">
          <span class="metric-label">Disk</span>
          <span class="metric-value">N/A</span>
        </div>
        <div class="metric-sub">Disk metrics unavailable</div>
      </div>
    `;
  }
  const pct = clamp(primary.usagePercent);
  return `
    <div class="metric-card">
      <div class="metric-card-top">
        <span class="metric-label">Disk (${escapeHtml(primary.mount)})</span>
        <span class="metric-value ${levelClass(pct)}">${pct.toFixed(1)}%</span>
      </div>
      ${renderBar(pct)}
      <div class="metric-sub">${formatBytes(primary.usedBytes)} / ${formatBytes(primary.totalBytes)}</div>
      <div class="metric-meta">
        <span>Available: ${formatBytes(primary.availableBytes)}</span>
        ${primary.filesystem ? `<span>${escapeHtml(primary.filesystem)}</span>` : ''}
      </div>
    </div>
  `;
}

function renderVendorBadges(gpus: GpuDeviceMetrics[]): string {
  if (gpus.length === 0) {
    return `<span class="section-sub">NVIDIA · Cambricon MLU · Huawei Ascend · AMD ROCm · Hygon DCU · Apple Silicon · Intel XPU · Moore Threads · MetaX · Biren · Enflame</span>`;
  }
  const counts = new Map<string, { vendor: string; label: string; count: number }>();
  for (const g of gpus) {
    const cur = counts.get(g.vendor) ?? { vendor: g.vendor, label: g.vendorLabel, count: 0 };
    cur.count++;
    counts.set(g.vendor, cur);
  }
  return `<div class="badges">${Array.from(counts.values())
    .map(
      (c) =>
        `<span class="badge badge-vendor vendor-${escapeHtml(c.vendor)}">${escapeHtml(c.label)} (${c.count})</span>`,
    )
    .join('')}</div>`;
}

function renderGroupedGpuSections(gpus: GpuDeviceMetrics[]): string {
  const byVendor = new Map<string, GpuDeviceMetrics[]>();
  for (const g of gpus) {
    const list = byVendor.get(g.vendor) ?? [];
    list.push(g);
    byVendor.set(g.vendor, list);
  }
  if (byVendor.size <= 1) {
    return `<div class="gpu-grid">${gpus.map(renderGpuCard).join('')}</div>`;
  }
  return Array.from(byVendor.values())
    .map((vendorGpus) => {
      const first = vendorGpus[0];
      return `
        <div class="vendor-group">
          <div class="vendor-group-title">
            <span class="badge badge-vendor vendor-${escapeHtml(first.vendor)}">${escapeHtml(first.vendorLabel)}</span>
            <span class="section-sub">${vendorGpus.length} device${vendorGpus.length > 1 ? 's' : ''}</span>
          </div>
          <div class="gpu-grid">${vendorGpus.map(renderGpuCard).join('')}</div>
        </div>
      `;
    })
    .join('');
}

function renderGpuCard(g: GpuDeviceMetrics): string {
  const hasUtil = g.utilizationPercent !== undefined;
  const hasMem = g.memoryTotalMB !== undefined && g.memoryTotalMB > 0;
  const memPct =
    g.memoryPercent !== undefined
      ? clamp(g.memoryPercent)
      : hasMem && g.memoryUsedMB !== undefined
        ? clamp((g.memoryUsedMB / g.memoryTotalMB!) * 100)
        : undefined;

  return `
    <div class="gpu-card">
      <div class="gpu-card-header">
        <span class="badge badge-vendor vendor-${escapeHtml(g.vendor)}">${escapeHtml(g.vendorLabel)}</span>
        <span class="gpu-name">#${g.index} · ${escapeHtml(g.name)}</span>
        ${g.temperatureC !== undefined ? `<span class="gpu-stat">${Math.round(g.temperatureC)}°C</span>` : ''}
        ${
          g.powerDrawW !== undefined
            ? `<span class="gpu-stat">${Math.round(g.powerDrawW)}W${g.powerLimitW ? ` / ${Math.round(g.powerLimitW)}W` : ''}</span>`
            : ''
        }
      </div>

      <div class="gpu-meters">
        <div class="gpu-meter">
          <div class="gpu-meter-label">
            <span>Compute Util</span>
            <strong class="${hasUtil ? levelClass(g.utilizationPercent!) : ''}">${hasUtil ? `${Math.round(g.utilizationPercent!)}%` : 'N/A'}</strong>
          </div>
          ${hasUtil ? renderBar(clamp(g.utilizationPercent!)) : `<div class="progress-track"><div class="progress-fill" style="width:0%"></div></div>`}
        </div>

        <div class="gpu-meter">
          <div class="gpu-meter-label">
            <span>${g.unifiedMemory ? 'Unified Memory' : 'VRAM / HBM'}</span>
            <strong class="${memPct !== undefined ? levelClass(memPct) : ''}">
              ${
                g.memoryUsedMB !== undefined && g.memoryTotalMB !== undefined
                  ? `${formatMB(g.memoryUsedMB)} / ${formatMB(g.memoryTotalMB)}${memPct !== undefined ? ` (${Math.round(memPct)}%)` : ''}`
                  : g.memoryTotalMB !== undefined
                    ? `${formatMB(g.memoryTotalMB)} total`
                    : 'N/A'
              }
            </strong>
          </div>
          ${renderBar(memPct ?? 0)}
        </div>
      </div>

      <div class="metric-meta">
        ${g.coreCount ? `<span>${g.coreCount} GPU cores</span>` : ''}
        ${g.driverVersion ? `<span>Driver: ${escapeHtml(g.driverVersion)}</span>` : ''}
        ${g.pcieBusId ? `<span>PCIe: <code>${escapeHtml(g.pcieBusId)}</code></span>` : ''}
        ${g.fanPercent !== undefined ? `<span>Fan: ${Math.round(g.fanPercent)}%</span>` : ''}
      </div>

      ${
        g.processes && g.processes.length > 0
          ? `<div class="gpu-procs">
              <div class="gpu-procs-title">Active GPU Processes (${g.processes.length})</div>
              ${g.processes
                .slice(0, 6)
                .map(
                  (p) =>
                    `<div class="gpu-proc-row"><code>PID ${p.pid}</code> <span>${escapeHtml(p.name || 'process')}</span> ${p.memoryUsedMB ? `<span class="gpu-proc-mem">${formatMB(p.memoryUsedMB)}</span>` : ''}</div>`,
                )
                .join('')}
            </div>`
          : ''
      }
    </div>
  `;
}

function renderBar(pct: number): string {
  const safe = clamp(pct);
  return `<div class="progress-track"><div class="progress-fill ${levelClass(safe)}" style="width:${safe.toFixed(1)}%"></div></div>`;
}

function levelClass(pct: number): string {
  if (pct >= 85) return 'level-high';
  if (pct >= 60) return 'level-mid';
  return 'level-low';
}

function bindEvents(): void {
  document.getElementById('btn-refresh-metrics')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'refresh' });
  });

  const hostSelect = document.getElementById('host-select') as HTMLSelectElement | null;
  hostSelect?.addEventListener('change', () => {
    vscode.postMessage({ type: 'switchHost', hostId: hostSelect.value });
  });

  const autoChk = document.getElementById('chk-auto-refresh') as HTMLInputElement | null;
  autoChk?.addEventListener('change', () => {
    state.autoRefresh = autoChk.checked;
    vscode.postMessage({ type: 'setAutoRefresh', enabled: autoChk.checked });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-open-task]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.openTask) {
        vscode.postMessage({ type: 'openTask', taskId: btn.dataset.openTask });
      }
    });
  });
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const tb = bytes / 1024 ** 4;
  if (tb >= 1) return `${tb.toFixed(2)} TB`;
  const gb = bytes / 1024 ** 3;
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  const mb = bytes / 1024 ** 2;
  return `${Math.round(mb)} MB`;
}

function formatMB(mb: number): string {
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}

function formatUptime(sec: number): string {
  const days = Math.floor(sec / 86400);
  const hrs = Math.floor((sec % 86400) / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  if (days > 0) return `${days}d ${hrs}h ${mins}m`;
  if (hrs > 0) return `${hrs}h ${mins}m`;
  return `${mins}m`;
}

function clamp(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

vscode.postMessage({ type: 'ready' });
