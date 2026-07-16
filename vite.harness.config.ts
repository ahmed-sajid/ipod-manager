/**
 * Serves the renderer in a plain browser with a mocked window.ipod, so the UI
 * can be driven by the viewport battery. Electron itself can't be pointed at a
 * headless checker; this is the only way to verify layout instead of asserting
 * it. Not part of the shipped app.
 */
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

export default defineConfig({
  root: resolve(__dirname, 'harness'),
  plugins: [react()],
  server: { port: 5199, strictPort: true },
  build: { outDir: resolve(__dirname, 'harness-dist') },
});
