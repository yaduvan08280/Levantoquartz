import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/* The Dispatch app. Built into the server's public folder and served at /dispatch. */
export default defineConfig({
  base: '/dispatch/',
  plugins: [react()],
  build: { outDir: '../server/public/dispatch', emptyOutDir: true },
  server: { proxy: { '/api': 'http://127.0.0.1:8080', '/slab-labels.js': 'http://127.0.0.1:8080', '/login': 'http://127.0.0.1:8080' } }
});
