import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

export default defineConfig({
  main: {
    // music-metadata is ESM-only. Its CJS entry (lib/node.cjs) exports ONLY an
    // async loadMusicMetadata() -- NOT parseFile. Externalising it means the CJS
    // main bundle does require("music-metadata").parseFile, which is undefined
    // at runtime while typechecking fine (the types point at the ESM build).
    // Bundling it instead keeps the plain `import { parseFile }` honest.
    //
    // ffmpeg-static / ffprobe-static stay EXTERNAL: they ship a native binary
    // that must not be bundled, and transcode.ts require()s them at runtime so
    // it can rewrite app.asar -> app.asar.unpacked in the packaged app.
    plugins: [externalizeDepsPlugin({ exclude: ['music-metadata'] })],
    build: { rollupOptions: { input: resolve(__dirname, 'src/main/index.ts') } },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: { rollupOptions: { input: resolve(__dirname, 'src/preload/index.ts') } },
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    plugins: [react()],
    build: { rollupOptions: { input: resolve(__dirname, 'src/renderer/index.html') } },
  },
});
