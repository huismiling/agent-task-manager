#!/usr/bin/env node
/**
 * One-command release helper for Agent Task Manager (Open VSX + GitHub Releases).
 *
 * Examples:
 *   # 1. Configure publisher & GitHub repo + run checks + build VSIX (dry run, no upload)
 *   node scripts/publish.mjs --publisher my-namespace --repo my-user/agent-task-manager
 *
 *   # 2. Bump version + build + test + publish to Open VSX
 *   OVSX_PAT="..." node scripts/publish.mjs --publisher my-namespace --repo my-user/agent-task-manager --version 0.1.1 --publish-ovsx
 *
 *   # 3. Also create a GitHub Release with VSIX attached (requires `gh` CLI authenticated)
 *   OVSX_PAT="..." node scripts/publish.mjs --publish-ovsx --github-release
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const extDir = path.join(rootDir, 'packages', 'extension');
const extPkgPath = path.join(extDir, 'package.json');
const rootPkgPath = path.join(rootDir, 'package.json');

const args = process.argv.slice(2);
function getFlag(name) {
  const idx = args.indexOf(name);
  if (idx < 0) return undefined;
  return args[idx + 1];
}
const hasFlag = (name) => args.includes(name);

const publisherArg = getFlag('--publisher');
const repoArg = getFlag('--repo'); // owner/repo
const versionArg = getFlag('--version');
const doOvsx = hasFlag('--publish-ovsx');
const doGithubRelease = hasFlag('--github-release');
const skipTests = hasFlag('--skip-tests');

function run(cmd, cmdArgs, cwd = rootDir) {
  const safeArgs = cmdArgs.map((a, idx) =>
    idx > 0 && (cmdArgs[idx - 1] === '-p' || cmdArgs[idx - 1] === '--pat') ? '***' : a,
  );
  console.log(`\n$ ${cmd} ${safeArgs.join(' ')}`);
  execFileSync(cmd, cmdArgs, { cwd, stdio: 'inherit' });
}

const extPkg = JSON.parse(fs.readFileSync(extPkgPath, 'utf8'));
const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'));

let changed = false;
if (publisherArg) {
  extPkg.publisher = publisherArg.trim();
  changed = true;
  console.log(`Updated publisher -> ${extPkg.publisher}`);
}
if (repoArg) {
  const cleanRepo = repoArg.replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  extPkg.repository = { type: 'git', url: `https://github.com/${cleanRepo}.git` };
  extPkg.homepage = `https://github.com/${cleanRepo}#readme`;
  extPkg.bugs = { url: `https://github.com/${cleanRepo}/issues` };
  changed = true;
  console.log(`Updated repository -> https://github.com/${cleanRepo}`);
}
if (versionArg) {
  extPkg.version = versionArg.trim();
  rootPkg.version = versionArg.trim();
  changed = true;
  console.log(`Updated version -> ${extPkg.version}`);
}

if (changed) {
  fs.writeFileSync(extPkgPath, `${JSON.stringify(extPkg, null, 2)}\n`, 'utf8');
  fs.writeFileSync(rootPkgPath, `${JSON.stringify(rootPkg, null, 2)}\n`, 'utf8');
}

// Preflight validation
const iconPath = path.join(extDir, extPkg.icon || 'resources/icon.png');
if (!fs.existsSync(iconPath)) {
  console.error(`ERROR: Missing extension icon at ${iconPath}`);
  process.exit(1);
}
if (Array.isArray(extPkg.keywords) && extPkg.keywords.length > 5) {
  console.error(`ERROR: package.json has ${extPkg.keywords.length} keywords (max 5 allowed).`);
  process.exit(1);
}

// Build, typecheck, test
run('npm', ['run', 'build']);
run('npm', ['run', 'typecheck']);
if (!skipTests) {
  run('npm', ['test']);
}

// Package production VSIX
const vsixName = `${extPkg.name}-${extPkg.version}.vsix`;
const vsixOut = path.join(rootDir, vsixName);
run('node', ['esbuild.config.mjs', '--production'], extDir);
run(
  'npx',
  ['-y', '@vscode/vsce', 'package', '--no-dependencies', '-o', vsixOut],
  extDir,
);
console.log(`\nBuilt VSIX: ${vsixOut}`);

// Publish to Open VSX
if (doOvsx) {
  const token = process.env.OVSX_PAT;
  if (!token) {
    console.error('ERROR: OVSX_PAT environment variable is required for --publish-ovsx.');
    process.exit(1);
  }
  if (extPkg.publisher === 'agent-hub' && !publisherArg) {
    console.warn('WARNING: publisher is still "agent-hub". Make sure you own this Open VSX namespace!');
  }
  run('npx', ['-y', 'ovsx', 'publish', vsixOut, '-p', token], rootDir);
  console.log(`\nPublished ${extPkg.publisher}.${extPkg.name}@${extPkg.version} to Open VSX!`);
}

// Optional GitHub Release
if (doGithubRelease) {
  const tag = `v${extPkg.version}`;
  run('gh', [
    'release',
    'create',
    tag,
    vsixOut,
    '--title',
    `Agent Task Manager ${tag}`,
    '--notes-file',
    path.join(extDir, 'CHANGELOG.md'),
  ]);
  console.log(`\nCreated GitHub Release ${tag}!`);
}
