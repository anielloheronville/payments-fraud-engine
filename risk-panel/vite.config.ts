import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    // As regras de alerta são as mesmas do vigia que roda no servidor. O painel as empacota a
    // partir do código-fonte, sem depender de um build do pacote compartilhado.
    alias: {
      '@payments/shared/alerts': fileURLToPath(new URL('../shared/src/alerts.ts', import.meta.url)),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    // O navegador fala só com o painel, que repassa as chamadas: a API não precisa liberar CORS.
    // Passam só as rotas que o painel usa, todas com token de analista. Criar um pagamento por
    // aqui não é possível, nem com o painel aberto na rede Wi-Fi.
    proxy: { '^/v1/(me|live|reviews)\\b': process.env.API_URL ?? 'http://127.0.0.1:3000' },
  },
});
