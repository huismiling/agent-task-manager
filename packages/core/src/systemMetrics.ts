import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import { promisify } from 'node:util';
import { getAugmentedEnv } from './adapters/base.js';
import type {
  CpuMetrics,
  DiskMetrics,
  GpuDeviceMetrics,
  GpuProcessInfo,
  GpuVendor,
  HostMetrics,
  MemoryMetrics,
} from './types.js';

const execFileAsync = promisify(execFile);

export const GPU_VENDOR_LABELS: Record<GpuVendor, string> = {
  nvidia: 'NVIDIA',
  amd: 'AMD ROCm',
  cambricon: 'Cambricon MLU',
  ascend: 'Huawei Ascend',
  apple: 'Apple Silicon',
  intel: 'Intel GPU',
  hygon: 'Hygon DCU',
  mthreads: 'Moore Threads',
  metax: 'MetaX',
  biren: 'Biren',
  enflame: 'Enflame',
  other: 'GPU',
};

async function runCmd(
  cmd: string,
  args: string[],
  timeoutMs = 3000,
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(cmd, args, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: getAugmentedEnv(),
    });
    return stdout;
  } catch {
    return null;
  }
}

function toNum(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const cleaned = v.replace(/[^0-9.+-]/g, '');
    if (!cleaned) return undefined;
    const n = Number.parseFloat(cleaned);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function calcPct(used?: number, total?: number): number | undefined {
  if (used === undefined || total === undefined || total <= 0) return undefined;
  return Math.min(100, Math.max(0, Math.round((used / total) * 1000) / 10));
}

// ---------- CPU / Memory / Disk Collectors ----------

async function sampleCpuUsagePercent(sampleMs = 150): Promise<number> {
  const snap = () =>
    os.cpus().reduce(
      (acc, c) => {
        const t = c.times;
        const total = t.user + t.nice + t.sys + t.idle + t.irq;
        acc.idle += t.idle;
        acc.total += total;
        return acc;
      },
      { idle: 0, total: 0 },
    );
  const s1 = snap();
  if (s1.total === 0) return 0;
  await new Promise((r) => setTimeout(r, sampleMs));
  const s2 = snap();
  const totalDiff = s2.total - s1.total;
  const idleDiff = s2.idle - s1.idle;
  if (totalDiff <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round(((totalDiff - idleDiff) / totalDiff) * 1000) / 10));
}

export async function collectCpuMetrics(): Promise<CpuMetrics> {
  const cpus = os.cpus();
  let model = cpus[0]?.model?.trim() || 'Unknown CPU';
  if (process.platform === 'darwin' && (!model || model === 'Unknown CPU')) {
    const brand = await runCmd('sysctl', ['-n', 'machdep.cpu.brand_string'], 1500);
    if (brand?.trim()) model = brand.trim();
  }
  const usagePercent = await sampleCpuUsagePercent(150);
  const [l1, l5, l15] = os.loadavg();
  return {
    model,
    cores: cpus.length || 1,
    usagePercent,
    loadAvg1m: process.platform !== 'win32' ? Math.round(l1 * 100) / 100 : undefined,
    loadAvg5m: process.platform !== 'win32' ? Math.round(l5 * 100) / 100 : undefined,
    loadAvg15m: process.platform !== 'win32' ? Math.round(l15 * 100) / 100 : undefined,
    speedMHz: cpus[0]?.speed || undefined,
  };
}

export function parseMacVmStat(vmOut: string, totalBytes: number): MemoryMetrics | null {
  const pageSizeMatch = vmOut.match(/page size of (\d+) bytes/i);
  const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 16384;
  const grab = (label: string) => {
    const m = vmOut.match(new RegExp(`${label}:\\s*(\\d+)`, 'i'));
    return m ? Number(m[1]) : 0;
  };
  const active = grab('Pages active');
  const wired = grab('Pages wired down');
  const compressed = grab('Pages occupied by compressor');
  if (active === 0 && wired === 0) return null;
  const usedBytes = Math.min(totalBytes, (active + wired + compressed) * pageSize);
  const freeBytes = Math.max(0, totalBytes - usedBytes);
  return {
    usedBytes,
    totalBytes,
    freeBytes,
    usagePercent: calcPct(usedBytes, totalBytes) ?? 0,
  };
}

export function parseLinuxMemInfo(raw: string): MemoryMetrics | null {
  const grabKb = (key: string) => {
    const m = raw.match(new RegExp(`^${key}:\\s*(\\d+)\\s*kB`, 'm'));
    return m ? Number(m[1]) * 1024 : undefined;
  };
  const totalBytes = grabKb('MemTotal');
  if (!totalBytes) return null;
  const availBytes =
    grabKb('MemAvailable') ??
    ((grabKb('MemFree') ?? 0) + (grabKb('Buffers') ?? 0) + (grabKb('Cached') ?? 0));
  const usedBytes = Math.max(0, totalBytes - availBytes);
  const swapTotalBytes = grabKb('SwapTotal');
  const swapFreeBytes = grabKb('SwapFree');
  const swapUsedBytes =
    swapTotalBytes !== undefined && swapFreeBytes !== undefined
      ? Math.max(0, swapTotalBytes - swapFreeBytes)
      : undefined;
  return {
    usedBytes,
    totalBytes,
    freeBytes: Math.max(0, availBytes),
    usagePercent: calcPct(usedBytes, totalBytes) ?? 0,
    swapUsedBytes,
    swapTotalBytes,
  };
}

export async function collectMemoryMetrics(): Promise<MemoryMetrics> {
  const totalBytes = os.totalmem();

  if (process.platform === 'darwin') {
    const vmOut = await runCmd('vm_stat', [], 1500);
    if (vmOut) {
      const parsed = parseMacVmStat(vmOut, totalBytes);
      if (parsed) return parsed;
    }
  }

  if (process.platform === 'linux') {
    try {
      const raw = await fs.readFile('/proc/meminfo', 'utf8');
      const parsed = parseLinuxMemInfo(raw);
      if (parsed) return parsed;
    } catch {
      // fallback
    }
  }

  const freeBytes = os.freemem();
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  return {
    usedBytes,
    totalBytes,
    freeBytes,
    usagePercent: calcPct(usedBytes, totalBytes) ?? 0,
  };
}

export function parseDfOutput(raw: string): DiskMetrics | undefined {
  const lines = raw
    .trim()
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return undefined;
  const cols = lines[lines.length - 1].split(/\s+/);
  if (cols.length < 6) return undefined;
  const filesystem = cols[0];
  const totalKb = Number(cols[1]);
  const usedKb = Number(cols[2]);
  const availKb = Number(cols[3]);
  const mount = cols[cols.length - 1];
  if (!Number.isFinite(totalKb) || totalKb <= 0) return undefined;
  const effectiveUsedKb =
    mount === '/System/Volumes/Data' && Number.isFinite(availKb)
      ? Math.max(usedKb, totalKb - availKb)
      : usedKb;
  const totalBytes = totalKb * 1024;
  const usedBytes = Math.min(totalBytes, Math.max(0, effectiveUsedKb * 1024));
  const availableBytes = Number.isFinite(availKb)
    ? Math.max(0, availKb * 1024)
    : Math.max(0, totalBytes - usedBytes);
  return {
    mount,
    filesystem,
    usedBytes,
    totalBytes,
    availableBytes,
    usagePercent: calcPct(usedBytes, totalBytes) ?? 0,
  };
}

export async function collectDiskMetrics(): Promise<DiskMetrics[]> {
  if (process.platform === 'win32') return [];
  const targetMount = process.platform === 'darwin' ? '/System/Volumes/Data' : '/';
  let out = await runCmd('df', ['-k', targetMount], 1500);
  if (!out && targetMount !== '/') {
    out = await runCmd('df', ['-k', '/'], 1500);
  }
  if (!out) return [];
  const primary = parseDfOutput(out);
  return primary ? [primary] : [];
}

// ---------- Multi-Vendor GPU / NPU / Accelerator Parsers ----------

/** 1. NVIDIA (`nvidia-smi`) */
export function parseNvidiaSmiCsv(raw: string, procsCsv?: string): GpuDeviceMetrics[] {
  const procsByBus = new Map<string, GpuProcessInfo[]>();
  if (procsCsv) {
    for (const line of procsCsv.split('\n')) {
      const cols = line.trim().split(',').map((c) => c.trim());
      if (cols.length < 3) continue;
      const busId = cols[0];
      const pid = toNum(cols[1]);
      if (!busId || pid === undefined) continue;
      const arr = procsByBus.get(busId) ?? [];
      arr.push({ pid, name: cols[2] || undefined, memoryUsedMB: toNum(cols[3]) });
      procsByBus.set(busId, arr);
    }
  }

  const gpus: GpuDeviceMetrics[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cols = trimmed.split(',').map((c) => c.trim());
    if (cols.length < 5) continue;
    const index = toNum(cols[0]) ?? gpus.length;
    const name = cols[1] || `NVIDIA GPU ${index}`;
    const utilizationPercent = toNum(cols[2]);
    const memoryUsedMB = toNum(cols[3]);
    const memoryTotalMB = toNum(cols[4]);
    const temperatureC = toNum(cols[5]);
    const powerDrawW = toNum(cols[6]);
    const powerLimitW = toNum(cols[7]);
    const hasFan = cols.length >= 11;
    const fanPercent = hasFan ? toNum(cols[8]) : undefined;
    const driverCol = hasFan ? cols[9] : cols[8];
    const busCol = hasFan ? cols[10] : cols[9];
    const driverVersion = driverCol && driverCol !== '[N/A]' ? driverCol : undefined;
    const pcieBusId = busCol && busCol !== '[N/A]' ? busCol : undefined;
    const processes = pcieBusId ? procsByBus.get(pcieBusId) : undefined;

    gpus.push({
      index,
      vendor: 'nvidia',
      vendorLabel: GPU_VENDOR_LABELS.nvidia,
      name,
      utilizationPercent,
      memoryUsedMB,
      memoryTotalMB,
      memoryPercent: calcPct(memoryUsedMB, memoryTotalMB),
      temperatureC,
      powerDrawW,
      powerLimitW,
      fanPercent,
      driverVersion,
      pcieBusId,
      processes,
    });
  }
  return gpus;
}

/** 2. Cambricon MLU / 寒武纪 (`cnmon` JSON or ASCII table output) */
export function parseCambriconCnmonOutput(raw: string): GpuDeviceMetrics[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const data = JSON.parse(trimmed) as Record<string, unknown> | unknown[];
      const cards = (
        Array.isArray(data)
          ? data
          : (data.cards ?? data.devices ?? data.mlus ?? data.gpus ?? [])
      ) as Array<Record<string, unknown>>;
      if (Array.isArray(cards) && cards.length > 0) {
        return cards.map((card, i) => {
          const idx = toNum(card.card_id ?? card.index ?? card.id) ?? i;
          const name = String(card.product_name ?? card.model ?? card.name ?? `Cambricon MLU ${idx}`);
          const util = toNum(
            card.mlu_util ??
              card.utilization ??
              (card.utilization as Record<string, unknown> | undefined)?.mlu_average,
          );
          const memObj = card.memory as Record<string, unknown> | undefined;
          const memUsed = toNum(card.memory_used_mb ?? memObj?.used_mb ?? memObj?.used);
          const memTotal = toNum(card.memory_total_mb ?? memObj?.total_mb ?? memObj?.total);
          const temp = toNum(
            card.temperature ?? (card.temperature as Record<string, unknown> | undefined)?.board,
          );
          const power = toNum(
            card.power_usage ?? (card.power as Record<string, unknown> | undefined)?.usage,
          );
          const powerCap = toNum(
            card.power_cap ?? (card.power as Record<string, unknown> | undefined)?.cap,
          );
          return {
            index: idx,
            vendor: 'cambricon',
            vendorLabel: GPU_VENDOR_LABELS.cambricon,
            name,
            utilizationPercent: util,
            memoryUsedMB: memUsed,
            memoryTotalMB: memTotal,
            memoryPercent: calcPct(memUsed, memTotal),
            temperatureC: temp,
            powerDrawW: power,
            powerLimitW: powerCap,
          };
        });
      }
    } catch {
      // fall through
    }
  }

  const gpus: GpuDeviceMetrics[] = [];
  const lines = trimmed.split('\n');
  let pendingCard: { index: number; name: string; pcieBusId?: string } | null = null;

  for (const line of lines) {
    // Handles both `| 0   MLU590-M9  v2.0 |` and `| 0   /   MLU590-M9  v2.0 |` and `| 0 | MLU590 |`
    const headerMatch = line.match(
      /^\|\s*(\d+)\s+(?:[|/]\s+)?([A-Za-z0-9._-]*MLU[A-Za-z0-9._-]*|Cambricon[^\s|]*|CE\d+[A-Za-z0-9._-]*)/i,
    );
    if (headerMatch) {
      const pciM = line.match(/([0-9a-fA-F]{4}:[0-9a-fA-F]{2}:[0-9a-fA-F]{2}\.\d)/);
      pendingCard = {
        index: Number(headerMatch[1]),
        name: headerMatch[2].trim(),
        pcieBusId: pciM?.[1],
      };
      continue;
    }
    if (pendingCard && /MiB|MB|GiB|GB/i.test(line)) {
      const tempMatch = line.match(/(\d+(?:\.\d+)?)\s*C\b/i);
      const powerMatch = line.match(/(\d+(?:\.\d+)?)\s*W\s*\/\s*(\d+(?:\.\d+)?)\s*W/i);
      const memMatch = line.match(
        /(\d+(?:\.\d+)?)\s*(MiB|MB|GiB|GB)\s*\/\s*(\d+(?:\.\d+)?)\s*(MiB|MB|GiB|GB)/i,
      );
      const pctMatches = Array.from(line.matchAll(/(\d+(?:\.\d+)?)\s*%/g)).map((m) => Number(m[1]));
      const util = pctMatches.length > 0 ? pctMatches[pctMatches.length - 1] : undefined;

      let memUsedMB: number | undefined;
      let memTotalMB: number | undefined;
      if (memMatch) {
        const uVal = Number(memMatch[1]);
        const uUnit = memMatch[2].toLowerCase();
        const tVal = Number(memMatch[3]);
        const tUnit = memMatch[4].toLowerCase();
        memUsedMB = uUnit === 'gib' || uUnit === 'gb' ? Math.round(uVal * 1024) : Math.round(uVal);
        memTotalMB = tUnit === 'gib' || tUnit === 'gb' ? Math.round(tVal * 1024) : Math.round(tVal);
      }

      gpus.push({
        index: pendingCard.index,
        vendor: 'cambricon',
        vendorLabel: GPU_VENDOR_LABELS.cambricon,
        name: pendingCard.name,
        utilizationPercent: util,
        memoryUsedMB: memUsedMB,
        memoryTotalMB: memTotalMB,
        memoryPercent: calcPct(memUsedMB, memTotalMB),
        temperatureC: tempMatch ? Number(tempMatch[1]) : undefined,
        powerDrawW: powerMatch ? Number(powerMatch[1]) : undefined,
        powerLimitW: powerMatch ? Number(powerMatch[2]) : undefined,
        pcieBusId: pendingCard.pcieBusId,
      });
      pendingCard = null;
    }
  }
  return gpus;
}

/** 3. AMD ROCm (`rocm-smi --json`) & Hygon DCU (`hy-smi --json`) */
export function parseRocmSmiJson(raw: string, vendor: 'amd' | 'hygon' = 'amd'): GpuDeviceMetrics[] {
  try {
    const obj = JSON.parse(raw) as Record<string, Record<string, unknown>>;
    const gpus: GpuDeviceMetrics[] = [];
    for (const [cardKey, info] of Object.entries(obj)) {
      if (!info || typeof info !== 'object') continue;
      const idxMatch = cardKey.match(/(\d+)/);
      const index = idxMatch ? Number(idxMatch[1]) : gpus.length;
      const name = String(
        info['Card series'] ??
          info['Card model'] ??
          info['Market Name'] ??
          info['Product Name'] ??
          (vendor === 'hygon' ? `Hygon DCU ${index}` : `AMD GPU ${index}`),
      );
      const util = toNum(info['GPU use (%)'] ?? info['DCU use (%)'] ?? info['GFX Activity']);
      const vramUsedBytes = toNum(info['VRAM Total Used Memory (B)']);
      const vramTotalBytes = toNum(info['VRAM Total Memory (B)']);
      const memoryUsedMB =
        vramUsedBytes !== undefined ? Math.round(vramUsedBytes / (1024 * 1024)) : undefined;
      const memoryTotalMB =
        vramTotalBytes !== undefined ? Math.round(vramTotalBytes / (1024 * 1024)) : undefined;
      const temperatureC = toNum(
        info['Temperature (Sensor edge) (C)'] ??
          info['Temperature (Sensor junction) (C)'] ??
          info['Temperature (C)'],
      );
      const powerDrawW = toNum(
        info['Average Graphics Package Power (W)'] ??
          info['Current Socket Graphics Package Power (W)'],
      );

      gpus.push({
        index,
        vendor,
        vendorLabel: GPU_VENDOR_LABELS[vendor],
        name,
        utilizationPercent: util,
        memoryUsedMB,
        memoryTotalMB,
        memoryPercent: calcPct(memoryUsedMB, memoryTotalMB),
        temperatureC,
        powerDrawW,
      });
    }
    return gpus;
  } catch {
    return [];
  }
}

/** 4. Huawei Ascend NPU / 华为昇腾 (`npu-smi info`) */
export function parseAscendNpuSmiOutput(raw: string): GpuDeviceMetrics[] {
  const gpus: GpuDeviceMetrics[] = [];
  const lines = raw.split('\n');
  let pending: { index: number; name: string; temp?: number; power?: number } | null = null;

  for (const line of lines) {
    const cardMatch = line.match(
      /^\|\s*(\d+)\s+([A-Za-z0-9._-]+)\s+\|\s*[A-Za-z]+\s+\|\s*(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)/,
    );
    if (cardMatch && !line.includes('NPU') && !line.includes('Chip')) {
      pending = {
        index: Number(cardMatch[1]),
        name: `Ascend ${cardMatch[2]}`,
        power: Number(cardMatch[3]),
        temp: Number(cardMatch[4]),
      };
      continue;
    }
    if (pending && line.includes('/')) {
      const busMatch = line.match(/([0-9a-fA-F]{4}:[0-9a-fA-F]{2}:[0-9a-fA-F]{2}\.\d)/);
      const ratios = Array.from(line.matchAll(/(\d+)\s*\/\s*(\d+)/g));
      let memUsedMB: number | undefined;
      let memTotalMB: number | undefined;
      for (const r of ratios) {
        const u = Number(r[1]);
        const t = Number(r[2]);
        if (t > (memTotalMB ?? 0)) {
          memUsedMB = u;
          memTotalMB = t;
        }
      }
      const afterBus = busMatch ? line.slice(line.indexOf(busMatch[1]) + busMatch[1].length) : line;
      const aicoreMatch = afterBus.match(/\|\s*(\d+(?:\.\d+)?)\s+/);

      gpus.push({
        index: pending.index,
        vendor: 'ascend',
        vendorLabel: GPU_VENDOR_LABELS.ascend,
        name: pending.name,
        utilizationPercent: aicoreMatch ? Number(aicoreMatch[1]) : undefined,
        memoryUsedMB: memUsedMB,
        memoryTotalMB: memTotalMB,
        memoryPercent: calcPct(memUsedMB, memTotalMB),
        temperatureC: pending.temp,
        powerDrawW: pending.power,
        pcieBusId: busMatch?.[1],
      });
      pending = null;
    }
  }
  return gpus;
}

/** 5. Moore Threads (`mthreads-gmi`), MetaX (`mx-smi`), Biren (`brsmi`), Enflame (`efsmi`) */
export function parseGenericSmiTable(
  raw: string,
  vendor: 'mthreads' | 'metax' | 'biren' | 'enflame',
): GpuDeviceMetrics[] {
  if (!raw.includes('|') && raw.includes(',')) {
    return parseNvidiaSmiCsv(raw).map((g) => ({
      ...g,
      vendor,
      vendorLabel: GPU_VENDOR_LABELS[vendor],
    }));
  }

  const gpus: GpuDeviceMetrics[] = [];
  const lines = raw.split('\n');
  let pending: { index: number; name: string } | null = null;
  for (const line of lines) {
    const hdr = line.match(/^\|\s*(\d+)\s+([A-Za-z0-9._\-\s]{3,36}?)\s{2,}/);
    if (hdr && !/GPU|Card|Device|Fan|Temp/i.test(hdr[2])) {
      pending = { index: Number(hdr[1]), name: hdr[2].trim() };
      continue;
    }
    if (pending && /MiB|MB|GiB/i.test(line)) {
      const tempM = line.match(/(\d+)\s*C\b/i);
      const powerM = line.match(/(\d+(?:\.\d+)?)\s*W\s*\/\s*(\d+(?:\.\d+)?)\s*W/i);
      const memM = line.match(/(\d+)\s*(MiB|MB|GiB)\s*\/\s*(\d+)\s*(MiB|MB|GiB)/i);
      const pcts = Array.from(line.matchAll(/(\d+)\s*%/g)).map((m) => Number(m[1]));
      const memUsedMB = memM
        ? memM[2].toLowerCase() === 'gib'
          ? Number(memM[1]) * 1024
          : Number(memM[1])
        : undefined;
      const memTotalMB = memM
        ? memM[4].toLowerCase() === 'gib'
          ? Number(memM[3]) * 1024
          : Number(memM[3])
        : undefined;
      gpus.push({
        index: pending.index,
        vendor,
        vendorLabel: GPU_VENDOR_LABELS[vendor],
        name: pending.name,
        utilizationPercent: pcts.at(-1),
        memoryUsedMB: memUsedMB,
        memoryTotalMB: memTotalMB,
        memoryPercent: calcPct(memUsedMB, memTotalMB),
        temperatureC: tempM ? Number(tempM[1]) : undefined,
        powerDrawW: powerM ? Number(powerM[1]) : undefined,
        powerLimitW: powerM ? Number(powerM[2]) : undefined,
      });
      pending = null;
    }
  }
  return gpus;
}

/** 6. Intel XPU (`xpu-smi discovery --json`) */
export function parseIntelXpuSmiJson(raw: string): GpuDeviceMetrics[] {
  try {
    const obj = JSON.parse(raw) as { device_list?: Array<Record<string, unknown>> };
    const list = obj.device_list ?? [];
    return list.map((d, idx) => ({
      index: toNum(d.device_id) ?? idx,
      vendor: 'intel',
      vendorLabel: GPU_VENDOR_LABELS.intel,
      name: String(d.device_name ?? `Intel GPU ${idx}`),
      pcieBusId: typeof d.pci_bdf_address === 'string' ? d.pci_bdf_address : undefined,
    }));
  } catch {
    return [];
  }
}

/** 7. Apple Silicon / macOS GPU (`ioreg` + `system_profiler` + `sysctl`) */
export function parseAppleGpuOutputs(
  memory: MemoryMetrics,
  ioOut?: string | null,
  profOut?: string | null,
  brandOut?: string | null,
): GpuDeviceMetrics[] {
  let coreCount: number | undefined;
  let util: number | undefined;
  let inUseBytes: number | undefined;

  if (ioOut) {
    const coreM = ioOut.match(/"gpu-core-count"\s*=\s*(\d+)/i);
    if (coreM) coreCount = Number(coreM[1]);
    const utilM = ioOut.match(/"Device Utilization %"\s*=\s*(\d+)/i);
    if (utilM) util = Number(utilM[1]);
    const memM = ioOut.match(/"In use system memory"\s*=\s*(\d+)/i);
    if (memM) inUseBytes = Number(memM[1]);
  }

  const totalMemMB = Math.round(memory.totalBytes / (1024 * 1024));
  const usedMB = inUseBytes !== undefined ? Math.round(inUseBytes / (1024 * 1024)) : undefined;

  if (profOut) {
    try {
      const parsed = JSON.parse(profOut) as { SPDisplaysDataType?: Array<Record<string, unknown>> };
      const displays = (parsed.SPDisplaysDataType ?? []).filter((d) => {
        const model = String(d.sppci_model ?? d._name ?? '');
        return model && model !== 'spdisplays_display';
      });
      if (displays.length > 0) {
        return displays.map((disp, idx) => {
          const model = String(disp.sppci_model ?? disp._name ?? 'GPU');
          const vendorStr = String(disp.sppci_vendor ?? model);
          const { vendor, vendorLabel } = classifyPciGpuVendor(vendorStr);
          const isApple = vendor === 'apple';
          const dispCores = toNum(disp.sppci_cores) ?? (isApple ? coreCount : undefined);
          const vramRaw = String(disp.spdisplays_vram ?? disp.spdisplays_vram_shared ?? '');
          const vramM = vramRaw.match(/(\d+(?:\.\d+)?)\s*(GB|MB)/i);
          const vramMB = vramM
            ? vramM[2].toUpperCase() === 'GB'
              ? Math.round(Number(vramM[1]) * 1024)
              : Math.round(Number(vramM[1]))
            : isApple
              ? totalMemMB
              : undefined;
          return {
            index: idx,
            vendor,
            vendorLabel,
            name: dispCores ? `${model} (${dispCores}-core GPU)` : model,
            utilizationPercent: isApple ? util : undefined,
            memoryUsedMB: isApple ? usedMB : undefined,
            memoryTotalMB: vramMB,
            memoryPercent: isApple ? calcPct(usedMB, vramMB) : undefined,
            coreCount: dispCores,
            unifiedMemory: isApple || undefined,
          };
        });
      }
    } catch {
      // ignore
    }
  }

  const fallbackName = brandOut?.trim() || 'Apple Silicon';
  const unified = /Apple\s+M\d/i.test(fallbackName);
  return [
    {
      index: 0,
      vendor: 'apple',
      vendorLabel: GPU_VENDOR_LABELS.apple,
      name: coreCount ? `${fallbackName} (${coreCount}-core GPU)` : `${fallbackName} GPU`,
      utilizationPercent: util,
      memoryUsedMB: usedMB,
      memoryTotalMB: unified ? totalMemMB : undefined,
      memoryPercent: unified ? calcPct(usedMB, totalMemMB) : undefined,
      coreCount,
      unifiedMemory: unified || undefined,
    },
  ];
}

export function classifyPciGpuVendor(desc: string): { vendor: GpuVendor; vendorLabel: string } {
  if (/nvidia|geforce|tesla|quadro|h100|h200|a100|b200|l40|rtx/i.test(desc)) {
    return { vendor: 'nvidia', vendorLabel: GPU_VENDOR_LABELS.nvidia };
  }
  if (/cambricon|mlu/i.test(desc)) {
    return { vendor: 'cambricon', vendorLabel: GPU_VENDOR_LABELS.cambricon };
  }
  if (/huawei|ascend|hisilicon|910|310/i.test(desc)) {
    return { vendor: 'ascend', vendorLabel: GPU_VENDOR_LABELS.ascend };
  }
  if (/hygon|dcu/i.test(desc)) {
    return { vendor: 'hygon', vendorLabel: GPU_VENDOR_LABELS.hygon };
  }
  if (/amd|ati|radeon|instinct|mi300|mi250/i.test(desc)) {
    return { vendor: 'amd', vendorLabel: GPU_VENDOR_LABELS.amd };
  }
  if (/moore threads|mtt/i.test(desc)) {
    return { vendor: 'mthreads', vendorLabel: GPU_VENDOR_LABELS.mthreads };
  }
  if (/metax|mxc/i.test(desc)) {
    return { vendor: 'metax', vendorLabel: GPU_VENDOR_LABELS.metax };
  }
  if (/biren|br100/i.test(desc)) {
    return { vendor: 'biren', vendorLabel: GPU_VENDOR_LABELS.biren };
  }
  if (/enflame|dtu/i.test(desc)) {
    return { vendor: 'enflame', vendorLabel: GPU_VENDOR_LABELS.enflame };
  }
  if (/intel|arc|iris|uhd|data center gpu/i.test(desc)) {
    return { vendor: 'intel', vendorLabel: GPU_VENDOR_LABELS.intel };
  }
  if (/apple/i.test(desc)) {
    return { vendor: 'apple', vendorLabel: GPU_VENDOR_LABELS.apple };
  }
  return { vendor: 'other', vendorLabel: GPU_VENDOR_LABELS.other };
}

export function parseLspciGpuOutput(raw: string): GpuDeviceMetrics[] {
  const gpus: GpuDeviceMetrics[] = [];
  for (const line of raw.split('\n')) {
    if (!/(VGA compatible controller|3D controller|Processing accelerators|Display controller)/i.test(line)) {
      continue;
    }
    // Skip virtual/BMC graphics adapters (ASPEED, Matrox, QXL, Cirrus, VMware)
    if (/ASPEED|Matrox|Cirrus|VMware|Red Hat.*QXL|Bochs/i.test(line)) continue;
    const pciM = line.match(/^([0-9a-f:.]+)\s+/i);
    const desc = line.replace(/^[0-9a-f:.]+\s+[^:]+:\s*/i, '').trim();
    const { vendor, vendorLabel } = classifyPciGpuVendor(desc);
    gpus.push({
      index: gpus.filter((g) => g.vendor === vendor).length,
      vendor,
      vendorLabel,
      name: desc,
      pcieBusId: pciM?.[1],
    });
  }
  return gpus;
}

async function probeAppleGpu(memory: MemoryMetrics): Promise<GpuDeviceMetrics[]> {
  if (process.platform !== 'darwin') return [];
  const [ioOut, profOut, brandOut] = await Promise.all([
    runCmd('ioreg', ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator'], 2000),
    runCmd('system_profiler', ['SPDisplaysDataType', '-json'], 2500),
    runCmd('sysctl', ['-n', 'machdep.cpu.brand_string'], 1500),
  ]);
  return parseAppleGpuOutputs(memory, ioOut, profOut, brandOut);
}

export interface RawVendorProbeOutputs {
  nvidiaCsv?: string;
  nvidiaProcs?: string;
  cambriconJson?: string;
  cambriconText?: string;
  rocmJson?: string;
  ascendText?: string;
  hygonJson?: string;
  mthreadsText?: string;
  metaxText?: string;
  intelXpuJson?: string;
  birenText?: string;
  enflameText?: string;
  lspciText?: string;
}

export function assembleMultiVendorGpus(
  raw: RawVendorProbeOutputs,
  extraGpus: GpuDeviceMetrics[] = [],
): GpuDeviceMetrics[] {
  const gpus: GpuDeviceMetrics[] = [];
  if (raw.nvidiaCsv) gpus.push(...parseNvidiaSmiCsv(raw.nvidiaCsv, raw.nvidiaProcs));
  if (raw.cambriconJson) {
    const parsed = parseCambriconCnmonOutput(raw.cambriconJson);
    if (parsed.length > 0) gpus.push(...parsed);
    else if (raw.cambriconText) gpus.push(...parseCambriconCnmonOutput(raw.cambriconText));
  } else if (raw.cambriconText) {
    gpus.push(...parseCambriconCnmonOutput(raw.cambriconText));
  }
  if (raw.rocmJson) gpus.push(...parseRocmSmiJson(raw.rocmJson, 'amd'));
  if (raw.ascendText) gpus.push(...parseAscendNpuSmiOutput(raw.ascendText));
  if (raw.hygonJson) gpus.push(...parseRocmSmiJson(raw.hygonJson, 'hygon'));
  if (raw.mthreadsText) gpus.push(...parseGenericSmiTable(raw.mthreadsText, 'mthreads'));
  if (raw.metaxText) gpus.push(...parseGenericSmiTable(raw.metaxText, 'metax'));
  if (raw.intelXpuJson) gpus.push(...parseIntelXpuSmiJson(raw.intelXpuJson));
  if (raw.birenText) gpus.push(...parseGenericSmiTable(raw.birenText, 'biren'));
  if (raw.enflameText) gpus.push(...parseGenericSmiTable(raw.enflameText, 'enflame'));
  if (extraGpus.length > 0) gpus.push(...extraGpus);

  // Merge any additional PCIe GPU/NPU vendors not already covered by an SMI tool
  if (raw.lspciText) {
    const detectedVendors = new Set(gpus.map((g) => g.vendor));
    const pciGpus = parseLspciGpuOutput(raw.lspciText);
    for (const pg of pciGpus) {
      if (!detectedVendors.has(pg.vendor)) {
        gpus.push(pg);
      }
    }
  }

  return gpus;
}

export async function probeLocalGpus(memory: MemoryMetrics): Promise<GpuDeviceMetrics[]> {
  const [
    nvOut,
    nvProcs,
    cnJsonOut,
    cnTxtOut,
    rocmOut,
    npuOut,
    hyOut,
    mtCsvOut,
    mtTxtOut,
    mxOut,
    xpuOut,
    brOut,
    efOut,
    lspciOut,
    appleGpus,
  ] = await Promise.all([
    runCmd('nvidia-smi', [
      '--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit,fan.speed,driver_version,pci.bus_id',
      '--format=csv,noheader,nounits',
    ]),
    runCmd('nvidia-smi', [
      '--query-compute-apps=gpu_bus_id,pid,process_name,used_memory',
      '--format=csv,noheader,nounits',
    ]),
    runCmd('cnmon', ['info', '-j']),
    runCmd('cnmon', []),
    runCmd('rocm-smi', [
      '--showuse',
      '--showmeminfo',
      'vram',
      '--showtemp',
      '--showpower',
      '--showproductname',
      '--json',
    ]),
    runCmd('npu-smi', ['info']),
    runCmd('hy-smi', ['--showuse', '--showmeminfo', 'vram', '--showtemp', '--showpower', '--json']),
    runCmd('mthreads-gmi', [
      '--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw',
      '--format=csv,noheader,nounits',
    ]),
    runCmd('mthreads-gmi', []),
    runCmd('mx-smi', []),
    runCmd('xpu-smi', ['discovery', '--json']),
    runCmd('brsmi', []),
    runCmd('efsmi', []),
    process.platform === 'linux' ? runCmd('lspci', []) : Promise.resolve(null),
    probeAppleGpu(memory),
  ]);

  return assembleMultiVendorGpus(
    {
      nvidiaCsv: nvOut ?? undefined,
      nvidiaProcs: nvProcs ?? undefined,
      cambriconJson: cnJsonOut ?? undefined,
      cambriconText: cnTxtOut ?? undefined,
      rocmJson: rocmOut ?? undefined,
      ascendText: npuOut ?? undefined,
      hygonJson: hyOut ?? undefined,
      mthreadsText: (mtCsvOut && mtCsvOut.trim() ? mtCsvOut : mtTxtOut) ?? undefined,
      metaxText: mxOut ?? undefined,
      intelXpuJson: xpuOut ?? undefined,
      birenText: brOut ?? undefined,
      enflameText: efOut ?? undefined,
      lspciText: lspciOut ?? undefined,
    },
    appleGpus,
  );
}

export async function collectLocalHostMetrics(
  hostId = 'local',
  hostName = 'Local Machine',
): Promise<HostMetrics> {
  const [cpu, memory, disks] = await Promise.all([
    collectCpuMetrics(),
    collectMemoryMetrics(),
    collectDiskMetrics(),
  ]);
  const gpus = await probeLocalGpus(memory);
  const gpuVendorsDetected = Array.from(new Set(gpus.map((g) => g.vendor)));

  return {
    hostId,
    hostName,
    hostname: os.hostname(),
    platform: process.platform,
    arch: process.arch,
    kernel: os.release(),
    uptimeSeconds: Math.floor(os.uptime()),
    collectedAt: new Date().toISOString(),
    cpu,
    memory,
    disks,
    gpus,
    gpuVendorsDetected,
  };
}

export const collectHostMetrics = collectLocalHostMetrics;

export interface RemoteMetricsRawPayload {
  hostname: string;
  platform: string;
  arch: string;
  kernel?: string;
  uptimeSeconds: number;
  totalMemBytes: number;
  freeMemBytes: number;
  cpu: CpuMetrics;
  meminfo?: string;
  vmStat?: string;
  dfOut?: string;
  nvidiaCsv?: string;
  nvidiaProcs?: string;
  cnmonJson?: string;
  cnmonOut?: string;
  rocmJson?: string;
  npuOut?: string;
  hyJson?: string;
  mthreadsOut?: string;
  mxOut?: string;
  xpuJson?: string;
  brOut?: string;
  efOut?: string;
  lspciOut?: string;
  profilerJson?: string;
  ioregText?: string;
}

export function parseRemoteMetricsPayload(
  hostId: string,
  hostName: string,
  data: RemoteMetricsRawPayload,
): HostMetrics {
  const memory =
    (data.meminfo ? parseLinuxMemInfo(data.meminfo) : null) ??
    (data.vmStat ? parseMacVmStat(data.vmStat, data.totalMemBytes) : null) ?? {
      usedBytes: Math.max(0, data.totalMemBytes - data.freeMemBytes),
      totalBytes: data.totalMemBytes,
      freeBytes: data.freeMemBytes,
      usagePercent:
        calcPct(Math.max(0, data.totalMemBytes - data.freeMemBytes), data.totalMemBytes) ?? 0,
    };

  const disk = data.dfOut ? parseDfOutput(data.dfOut) : undefined;
  const appleGpus =
    data.platform === 'darwin'
      ? parseAppleGpuOutputs(memory, data.ioregText, data.profilerJson, data.cpu?.model)
      : [];
  const gpus = assembleMultiVendorGpus(
    {
      nvidiaCsv: data.nvidiaCsv,
      nvidiaProcs: data.nvidiaProcs,
      cambriconJson: data.cnmonJson,
      cambriconText: data.cnmonOut,
      rocmJson: data.rocmJson,
      ascendText: data.npuOut,
      hygonJson: data.hyJson,
      mthreadsText: data.mthreadsOut,
      metaxText: data.mxOut,
      intelXpuJson: data.xpuJson,
      birenText: data.brOut,
      enflameText: data.efOut,
      lspciText: data.lspciOut,
    },
    appleGpus,
  );
  const gpuVendorsDetected = Array.from(new Set(gpus.map((g) => g.vendor)));

  return {
    hostId,
    hostName,
    hostname: data.hostname || hostName,
    platform: data.platform || 'linux',
    arch: data.arch || 'unknown',
    kernel: data.kernel,
    uptimeSeconds: data.uptimeSeconds || 0,
    collectedAt: new Date().toISOString(),
    cpu: data.cpu ?? { model: 'Unknown CPU', cores: 1, usagePercent: 0 },
    memory,
    disks: disk ? [disk] : [],
    gpus,
    gpuVendorsDetected,
  };
}

export function formatBytesCompact(bytes: number): string {
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 100) return `${gb.toFixed(0)}GB`;
  if (gb >= 1) return `${gb.toFixed(1)}GB`;
  const mb = bytes / (1024 * 1024);
  return `${Math.round(mb)}MB`;
}

export function formatHostMetricsCompact(metrics?: HostMetrics): string {
  if (!metrics) return '';
  const parts: string[] = [];
  parts.push(`CPU ${Math.round(metrics.cpu.usagePercent)}%`);
  parts.push(
    `Mem ${formatBytesCompact(metrics.memory.usedBytes)}/${formatBytesCompact(metrics.memory.totalBytes)}`,
  );
  if (metrics.gpus.length > 0) {
    const byVendor = new Map<GpuVendor, GpuDeviceMetrics[]>();
    for (const g of metrics.gpus) {
      const list = byVendor.get(g.vendor) ?? [];
      list.push(g);
      byVendor.set(g.vendor, list);
    }
    const vendorSummaries: string[] = [];
    for (const [vendor, list] of byVendor.entries()) {
      const utils = list
        .map((g) => g.utilizationPercent)
        .filter((u): u is number => u !== undefined);
      const avgUtil =
        utils.length > 0
          ? ` ${Math.round(utils.reduce((a, b) => a + b, 0) / utils.length)}%`
          : '';
      vendorSummaries.push(`${list.length}× ${GPU_VENDOR_LABELS[vendor]}${avgUtil}`);
    }
    parts.push(vendorSummaries.join(' + '));
  }
  return parts.join(' · ');
}
