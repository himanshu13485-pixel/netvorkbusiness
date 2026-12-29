import tailwind from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
const target = process.env.API_TARGET ?? 'http://127.0.0.1:4100';
export default defineConfig({
  plugins: [react(), tailwind()],
  server: { port: 5200, strictPort: true, proxy: { '/api': { target }, '/ws': { target, ws: true } } },
  preview: { strictPort: true, proxy: { '/api': { target }, '/ws': { target, ws: true } } },
  build: { chunkSizeWarningLimit: 700, rollupOptions: { output: { manualChunks: { react: ['react', 'react-dom', 'react-router-dom', '@tanstack/react-query'], charts: ['recharts'], flow: ['@xyflow/react'] } } } },
});
