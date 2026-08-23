import { defineConfig } from 'vite';

export default defineConfig({
  appType: 'mpa',
  base: './',
  server: {
    port: 8322,
    strictPort: true,
  },
  preview: {
    port: 8323,
    strictPort: true,
  },
  build: {
    target: 'es2022',
    // increase chunck size for DuckDB (~760 kB) & 3.js (~656 kB)
    chunkSizeWarningLimit: 800,
    rollupOptions: {
      input: {
        index: 'index.html',
        match: 'match/index.html',
      },
    },
  },
});
