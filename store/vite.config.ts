import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/* The Store app. Built into the server's public folder and served at /store. */
export default defineConfig({
  base: '/store/',
  plugins: [react()],
  build: { outDir: '../server/public/store', emptyOutDir: true },
  server: { proxy: { '/api': 'http://127.0.0.1:8080', '/lev-shell.js': 'http://127.0.0.1:8080', '/login': 'http://127.0.0.1:8080' } }
});
