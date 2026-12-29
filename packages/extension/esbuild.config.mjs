import * as esbuild from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';

const isWatch = process.argv.includes('--watch');
const isProd = process.argv.includes('--production');

const extensionConfig = {
  entryPoints: ['src/extension.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  outfile: 'dist/extension.js',
  external: ['vscode'],
  sourcemap: !isProd,
  minify: isProd,
  logLevel: 'info',
};

const webviewConfig = {
  entryPoints: ['src/webview/client/index.ts'],
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  outfile: 'dist/webview/app.js',
  sourcemap: !isProd,
  minify: isProd,
  logLevel: 'info',
};

const monitorWebviewConfig = {
  entryPoints: ['src/webview/client/monitor.ts'],
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  outfile: 'dist/webview/monitor.js',
  sourcemap: !isProd,
  minify: isProd,
  logLevel: 'info',
};

function copyWebviewCss() {
  const srcCss = path.resolve('src/webview/client/styles.css');
  const destDir = path.resolve('dist/webview');
  fs.mkdirSync(destDir, { recursive: true });
  if (fs.existsSync(srcCss)) {
    fs.copyFileSync(srcCss, path.join(destDir, 'styles.css'));
  }
}

async function main() {
  copyWebviewCss();
  if (isWatch) {
    const extCtx = await esbuild.context(extensionConfig);
    const webCtx = await esbuild.context(webviewConfig);
    const monCtx = await esbuild.context(monitorWebviewConfig);
    await Promise.all([extCtx.watch(), webCtx.watch(), monCtx.watch()]);
    console.log('Watching extension and webview bundles...');
  } else {
    await Promise.all([
      esbuild.build(extensionConfig),
      esbuild.build(webviewConfig),
      esbuild.build(monitorWebviewConfig),
    ]);
    copyWebviewCss();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
