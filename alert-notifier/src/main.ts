import { ConsoleLogger, Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { Watcher } from './watcher.js';

// Sem servidor HTTP: este serviço só lê a situação do banco e manda avisos.
const app = await NestFactory.createApplicationContext(AppModule, {
  logger: new ConsoleLogger({ json: true, logLevels: ['fatal', 'error', 'warn', 'log'] }),
});
const watcher = app.get(Watcher);

// `--test` manda um aviso de teste e termina: é como se confere que o celular recebe.
if (process.argv.includes('--test')) {
  await watcher.sendTest().catch((error: Error) => {
    new Logger('Teste').error(error.message);
    process.exitCode = 1;
  });
  await app.close();
} else {
  app.enableShutdownHooks();
  watcher.start();
}
