import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assembleMultiVendorGpus,
  collectLocalHostMetrics,
  formatHostMetricsCompact,
  parseAppleGpuOutputs,
  parseAscendNpuSmiOutput,
  parseCambriconCnmonOutput,
  parseDfOutput,
  parseGenericSmiTable,
  parseIntelXpuSmiJson,
  parseLinuxMemInfo,
  parseMacVmStat,
  parseNvidiaSmiCsv,
  parseRemoteMetricsPayload,
  parseRocmSmiJson,
  RemoteDaemonProvider,
} from '../packages/core/dist/index.js';
import { AgentHubDaemon } from '../packages/daemon/dist/server.js';

test('parseNvidiaSmiCsv parses multi-GPU telemetry and running compute processes', () => {
  const csv = [
    '0, NVIDIA H100 80GB HBM3, 87, 61440, 81920, 68, 420.5, 700.0, 45, 550.90.07, 00000000:17:00.0',
    '1, NVIDIA H100 80GB HBM3, 12, 4096, 81920, 41, 95.0, 700.0, 30, 550.90.07, 00000000:65:00.0',
  ].join('\n');
  const procs = '00000000:17:00.0, 12345, /usr/bin/python3, 58000\n';

  const gpus = parseNvidiaSmiCsv(csv, procs);
  assert.equal(gpus.length, 2);
  assert.equal(gpus[0].vendor, 'nvidia');
  assert.equal(gpus[0].name, 'NVIDIA H100 80GB HBM3');
  assert.equal(gpus[0].utilizationPercent, 87);
  assert.equal(gpus[0].memoryUsedMB, 61440);
  assert.equal(gpus[0].memoryTotalMB, 81920);
  assert.equal(gpus[0].memoryPercent, 75);
  assert.equal(gpus[0].temperatureC, 68);
  assert.equal(gpus[0].powerDrawW, 420.5);
  assert.equal(gpus[0].fanPercent, 45);
  assert.equal(gpus[0].processes?.length, 1);
  assert.equal(gpus[0].processes?.[0].pid, 12345);
});

test('parseCambriconCnmonOutput parses both cnmon ASCII table (with or without VF column) and JSON formats', () => {
  const table = `
| 0     /   MLU590-M9  v2.0.1   | 0000:1a:00.0    Off  |                    0  |
| 35%  48C    185W / 350W |  40960 MiB /  81920 MiB | 76% |
| 1   MLU590-M9          | 0000:3b:00.0    | 0       |
| 30%  44C    120W / 350W |  10240 MiB /  81920 MiB | 25% |
`;
  const gpus = parseCambriconCnmonOutput(table);
  assert.equal(gpus.length, 2);
  assert.equal(gpus[0].vendor, 'cambricon');
  assert.equal(gpus[0].name, 'MLU590-M9');
  assert.equal(gpus[0].utilizationPercent, 76);
  assert.equal(gpus[0].memoryUsedMB, 40960);
  assert.equal(gpus[0].memoryTotalMB, 81920);
  assert.equal(gpus[0].temperatureC, 48);
  assert.equal(gpus[0].powerDrawW, 185);
  assert.equal(gpus[0].powerLimitW, 350);

  const json = JSON.stringify({
    cards: [
      {
        card_id: 0,
        product_name: 'MLU370-X8',
        mlu_util: 64,
        memory_used_mb: 12000,
        memory_total_mb: 24576,
        temperature: 52,
        power_usage: 140,
        power_cap: 250,
      },
    ],
  });
  const fromJson = parseCambriconCnmonOutput(json);
  assert.equal(fromJson.length, 1);
  assert.equal(fromJson[0].name, 'MLU370-X8');
  assert.equal(fromJson[0].utilizationPercent, 64);
});

test('parseAscendNpuSmiOutput parses Huawei Ascend NPU cards', () => {
  const npuOut = `
| NPU   Name                | Health        | Power(W)    Temp(C)           Hugepages-Usage(page)|
| Chip                      | Bus-Id        | AICore(%)   Memory-Usage(MB)  HBM-Usage(MB)        |
| 0     910B3               | OK            | 142.5       53                0    / 0             |
| 0                         | 0000:C1:00.0  | 81          0    / 0          32768/ 65536         |
`;
  const gpus = parseAscendNpuSmiOutput(npuOut);
  assert.equal(gpus.length, 1);
  assert.equal(gpus[0].vendor, 'ascend');
  assert.equal(gpus[0].name, 'Ascend 910B3');
  assert.equal(gpus[0].utilizationPercent, 81);
  assert.equal(gpus[0].memoryUsedMB, 32768);
  assert.equal(gpus[0].memoryTotalMB, 65536);
  assert.equal(gpus[0].memoryPercent, 50);
  assert.equal(gpus[0].powerDrawW, 142.5);
  assert.equal(gpus[0].temperatureC, 53);
});

test('parseRocmSmiJson, Intel XPU, MetaX, and Apple GPU parsers work', () => {
  const rocm = JSON.stringify({
    card0: {
      'Card series': 'AMD Instinct MI300X',
      'GPU use (%)': '62',
      'VRAM Total Used Memory (B)': String(64 * 1024 ** 3),
      'VRAM Total Memory (B)': String(192 * 1024 ** 3),
      'Temperature (Sensor edge) (C)': '55',
      'Average Graphics Package Power (W)': '310',
    },
  });
  const amd = parseRocmSmiJson(rocm, 'amd');
  assert.equal(amd.length, 1);
  assert.equal(amd[0].vendor, 'amd');
  assert.equal(amd[0].name, 'AMD Instinct MI300X');
  assert.equal(amd[0].utilizationPercent, 62);
  assert.equal(amd[0].memoryTotalMB, 196608);

  const hygon = parseRocmSmiJson(rocm, 'hygon');
  assert.equal(hygon[0].vendor, 'hygon');

  const xpu = parseIntelXpuSmiJson(
    JSON.stringify({
      device_list: [
        {
          device_id: 0,
          device_name: 'Intel Data Center GPU Max 1550',
          pci_bdf_address: '0000:4a:00.0',
        },
      ],
    }),
  );
  assert.equal(xpu.length, 1);
  assert.equal(xpu[0].vendor, 'intel');

  const mx = parseGenericSmiTable(
    `| 0  MXC500        | 0000:08:00.0 |\n| 45%  50C  180W / 350W | 16384 MiB / 65536 MiB | 58% |`,
    'metax',
  );
  assert.equal(mx.length, 1);
  assert.equal(mx[0].vendor, 'metax');
  assert.equal(mx[0].utilizationPercent, 58);

  const mem = parseMacVmStat(
    'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages active: 500000.\nPages wired down: 200000.\n',
    32 * 1024 ** 3,
  );
  assert.ok(mem);
  const apple = parseAppleGpuOutputs(
    mem,
    '"gpu-core-count" = 16\n"Device Utilization %" = 34\n"In use system memory" = 4294967296\n',
    undefined,
    'Apple M4 Pro',
  );
  assert.equal(apple.length, 1);
  assert.equal(apple[0].vendor, 'apple');
  assert.equal(apple[0].utilizationPercent, 34);
  assert.equal(apple[0].coreCount, 16);

  const mixed = assembleMultiVendorGpus({
    nvidiaCsv: '0, NVIDIA L40S, 50, 20480, 46068, 55, 180, 350, 35, 550.54, 0000:01:00.0',
    cambriconText: '| 0 / MLU590-M9 | 0000:1a:00.0 |\n| 30% 45C 150W / 350W | 16384 MiB / 81920 MiB | 70% |',
    lspciText: [
      '01:00.0 3D controller: NVIDIA Corporation AD102GL [L40S]',
      '1a:00.0 Processing accelerators: Cambricon Technologies Corporation MLU590',
      '4a:00.0 Processing accelerators: Huawei Technologies Co., Ltd. Device d802 (Ascend 910B)',
      '00:02.0 VGA compatible controller: ASPEED Technology, Inc. ASPEED Graphics Family',
    ].join('\n'),
  });
  // NVIDIA + Cambricon from SMI + Ascend from lspci fallback (ASPEED BMC ignored, NVIDIA/Cambricon not duplicated)
  assert.equal(mixed.length, 3);
  assert.deepEqual(
    mixed.map((g) => g.vendor),
    ['nvidia', 'cambricon', 'ascend'],
  );

  const summary = formatHostMetricsCompact({
    hostId: 'h1',
    hostName: 'Hybrid',
    hostname: 'hybrid-01',
    platform: 'linux',
    arch: 'x64',
    uptimeSeconds: 100,
    collectedAt: new Date().toISOString(),
    cpu: { model: 'EPYC', cores: 64, usagePercent: 30 },
    memory: { usedBytes: 64 * 1024 ** 3, totalBytes: 256 * 1024 ** 3, freeBytes: 192 * 1024 ** 3, usagePercent: 25 },
    disks: [],
    gpus: mixed,
    gpuVendorsDetected: ['nvidia', 'cambricon', 'ascend'],
  });
  assert.match(summary, /1× NVIDIA 50% \+ 1× Cambricon MLU 70% \+ 1× Huawei Ascend/);
});

test('Linux meminfo, df, SSH payload parser, and RemoteDaemon /api/metrics work end-to-end', async () => {
  const linuxMem = parseLinuxMemInfo(
    'MemTotal:       65536000 kB\nMemAvailable:   32768000 kB\nSwapTotal:      8192000 kB\nSwapFree:       4096000 kB\n',
  );
  assert.ok(linuxMem);
  assert.equal(linuxMem.usagePercent, 50);

  const disk = parseDfOutput(
    'Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/nvme0n1 100000000 40000000 60000000 40% /\n',
  );
  assert.ok(disk);
  assert.equal(disk.usagePercent, 40);

  const sshParsed = parseRemoteMetricsPayload('ssh-mlu', 'MLU Cluster 01', {
    hostname: 'mlu-node-01',
    platform: 'linux',
    arch: 'x86_64',
    kernel: '6.8.0',
    uptimeSeconds: 86400,
    totalMemBytes: 256 * 1024 ** 3,
    freeMemBytes: 128 * 1024 ** 3,
    cpu: { model: 'AMD EPYC 9654', cores: 96, usagePercent: 42.5, loadAvg1m: 12.4 },
    cnmonOut: '| 0 MLU590-M9 | 0000:1a:00.0 |\n| 40% 50C 200W / 350W | 32768 MiB / 81920 MiB | 80% |',
  });
  assert.equal(sshParsed.gpus.length, 1);
  assert.equal(sshParsed.gpus[0].vendor, 'cambricon');
  assert.match(formatHostMetricsCompact(sshParsed), /Cambricon MLU 80%/);

  const localMetrics = await collectLocalHostMetrics();
  assert.ok(localMetrics.cpu.cores >= 1);
  assert.ok(localMetrics.memory.totalBytes > 0);

  const daemon = new AgentHubDaemon({
    port: 0,
    host: '127.0.0.1',
    hostName: 'Metrics Test Node',
    pollIntervalMs: 60_000,
  });
  const { port } = await daemon.start();
  const client = new RemoteDaemonProvider({
    id: 'rem-metrics',
    name: 'Metrics Test Node',
    url: `http://127.0.0.1:${port}`,
  });
  try {
    const remMetrics = await client.getMetrics();
    assert.ok(remMetrics);
    assert.equal(remMetrics.hostId, 'rem-metrics');
    assert.ok(remMetrics.cpu.cores >= 1);
  } finally {
    client.dispose();
    await daemon.stop();
  }
});
