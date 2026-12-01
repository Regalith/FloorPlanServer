import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The editor lives in ./editor and builds into ./dist, which server.mjs serves.
export default defineConfig({
  root: fileURLToPath(new URL('./editor', import.meta.url)),
  plugins: [react()],
  build: {
    outDir: fileURLToPath(new URL('./dist', import.meta.url)),
    emptyOutDir: true,
  },
});
