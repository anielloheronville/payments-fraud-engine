import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { TEST_ENV } from './test/stack.js';

export default defineConfig({
  resolve: {
    // Testa o código-fonte do pacote compartilhado, sem depender de um build atualizado.
    // O caminho mais específico vem antes: vale o primeiro que casar.
    alias: {
      '@payments/shared/alerts': fileURLToPath(new URL('./shared/src/alerts.ts', import.meta.url)),
      '@payments/shared/env': fileURLToPath(new URL('./shared/src/env.ts', import.meta.url)),
      '@payments/shared': fileURLToPath(new URL('./shared/src/index.ts', import.meta.url)),
    },
  },
  test: {
    include: ['test/**/*.spec.ts', '*/test/**/*.spec.ts'],
    globalSetup: './test/global-setup.ts',
    env: TEST_ENV,
    // Os arquivos dividem o mesmo banco e o mesmo Kafka, e alguns os derrubam de propósito.
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
