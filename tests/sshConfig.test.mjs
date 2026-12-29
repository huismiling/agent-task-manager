import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
  createDefaultAdapterRegistry,
  parseContainerExecCommand,
  parseSshConfigText,
  readLocalSshConfigHosts,
  SshHostProvider,
  wrapCommandForContainerExec,
} from '../packages/core/dist/index.js';

test('parseSshConfigText parses concrete aliases, ignores wildcards, and inherits Host * defaults', () => {
  const sample = `
# Global defaults
Host *
  User default-user
  ServerAliveInterval 60
  IdentityFile ~/.ssh/id_ed25519

Host gpu-cluster-01 gpu-cluster-alias
  HostName 10.10.0.15
  User mlops
  Port 2222
  ProxyJump bastion

Host *.internal !excluded-box
  User corp

Host dev-box
  HostName=192.168.1.88 # inline comment
`;

  const { entries } = parseSshConfigText(sample);
  assert.equal(entries.length, 3);

  const gpu = entries.find((e) => e.alias === 'gpu-cluster-01');
  assert.ok(gpu);
  assert.equal(gpu.hostName, '10.10.0.15');
  assert.equal(gpu.user, 'mlops');
  assert.equal(gpu.port, 2222);
  assert.equal(gpu.proxyJump, 'bastion');
  assert.equal(gpu.identityFile, '~/.ssh/id_ed25519');

  const dev = entries.find((e) => e.alias === 'dev-box');
  assert.ok(dev);
  assert.equal(dev.hostName, '192.168.1.88');
  assert.equal(dev.user, 'default-user');
});

test('readLocalSshConfigHosts resolves Include globs recursively', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ssh-cfg-test-'));
  try {
    const sshDir = path.join(tmp, '.ssh');
    const confD = path.join(sshDir, 'config.d');
    await fs.mkdir(confD, { recursive: true });

    await fs.writeFile(
      path.join(sshDir, 'config'),
      'Include config.d/*.conf\n\nHost main-host\n  HostName 10.0.0.1\n  User root\n',
    );
    await fs.writeFile(
      path.join(confD, 'mlu.conf'),
      'Host mlu-server\n  HostName 10.0.0.99\n  User ai\n  Port 2200\n',
    );

    const hosts = await readLocalSshConfigHosts(path.join(sshDir, 'config'), tmp);
    assert.equal(hosts.length, 2);
    assert.deepEqual(
      hosts.map((h) => h.alias),
      ['main-host', 'mlu-server'],
    );
    assert.equal(hosts[1].port, 2200);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('parseSshConfigText & parseContainerExecCommand handle docker exec RemoteCommand cleanly', async () => {
  const sample = `
Host zx_ub2404
  HostName 10.98.106.15
  User zhangxiao1
  RequestTTY yes
  RemoteCommand docker exec -it zx_ub2404 bash
`;
  const { entries } = parseSshConfigText(sample);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].remoteCommand, 'docker exec -it zx_ub2404 bash');
  assert.equal(entries[0].requestTty, 'yes');

  const spec = parseContainerExecCommand(entries[0].remoteCommand);
  assert.deepEqual(spec, {
    runtime: 'docker',
    extraArgs: [],
    container: 'zx_ub2404',
    shell: 'bash',
  });

  const batchCmd = wrapCommandForContainerExec(spec, 'node -e "console.log(1)"', false);
  assert.equal(
    batchCmd,
    `docker exec -i zx_ub2404 bash -lc 'node -e "console.log(1)"'`,
  );

  const registry = createDefaultAdapterRegistry();
  const provider = new SshHostProvider(
    {
      id: 'ssh-zx',
      name: 'zx_ub2404',
      host: 'zx_ub2404',
      remoteCommand: 'docker exec -it zx_ub2404 bash',
    },
    registry,
  );
  const startRes = await provider.startNewTask({
    adapterId: 'claude-code',
    prompt: 'hi',
    cwd: '/root/agents',
  });
  assert.equal(startRes.started, true);
  assert.deepEqual(startRes.command?.args.slice(0, 4), [
    '-t',
    '-o',
    'RemoteCommand=none',
    'zx_ub2404',
  ]);
  assert.match(
    startRes.command?.args[4] ?? '',
    /^docker exec -it zx_ub2404 bash -lc /,
  );
  provider.dispose();
});
