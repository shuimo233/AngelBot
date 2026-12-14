import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'path';

const host = process.env.TAURI_DEV_HOST;

// Static asset imports can emit files even when a UI branch is removed.
// Only the local desktop command should read these optional, untracked files.
function desktopMarks() {
  const directory = resolve(__dirname, 'artwork/local/provider-marks');
  if (process.env.ANGELBOT_LOCAL_MARKS !== '1' || !existsSync(directory)) return {};
  const marks: Record<string, string> = {};
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const match = /^([a-z]+(?:-dark)?)\.(png|svg|ico)$/.exec(entry.name);
    if (!entry.isFile() || !match) continue;
    const [, name, extension] = match;
    const mime = extension === 'svg' ? 'svg+xml' : extension === 'ico' ? 'x-icon' : 'png';
    const content = readFileSync(resolve(directory, entry.name), 'base64');
    marks[name] = `data:image/${mime};base64,${content}`;
  }
  return marks;
}

export default defineConfig({
  define: { __ANGELBOT_DESKTOP_MARKS__: JSON.stringify(desktopMarks()) },
  plugins: [react()],
  resolve: {
    alias: {
      '$types': resolve(__dirname, 'src/types.ts'),
      '$components': resolve(__dirname, 'src/components'),
      '$stores': resolve(__dirname, 'src/stores'),
      '$lib': resolve(__dirname, 'src/lib'),
    },
  },
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
    // Keep the Vite listener aligned with Tauri's dev URL on Windows.  Letting
    // Vite choose the default can bind only to IPv6 (::1), while `localhost`
    // resolves to IPv4 on some machines and leaves the desktop window blank.
    host: host || '127.0.0.1',
    hmr: host
      ? {
          protocol: 'ws',
          host,
          port: 5174,
        }
      : undefined,
    watch: {
      ignored: ['**/src-tauri/**'],
    },
    proxy: {
      // 转发 Dev HTTP IPC 到后端（绕过 webview localhost 限制）
      '/__tauri__': {
        target: 'http://127.0.0.1:1421',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/__tauri__/, ''),
      },
    },
  },
  build: {
    outDir: 'dist/web',
    target: process.env.TAURI_ENV_PLATFORM === 'windows' ? 'chrome105' : 'safari14',
    minify: !process.env.TAURI_ENV_DEBUG ? 'esbuild' : false,
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
  },
});
