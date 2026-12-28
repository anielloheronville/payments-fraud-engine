import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    // O navegador fala só com o painel, que repassa as chamadas: a API não precisa liberar CORS.
    proxy: { '/v1': process.env.API_URL ?? 'http://127.0.0.1:3000' },
  },
});
