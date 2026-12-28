import { ConsoleLogger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';

// Sem servidor HTTP: este serviço só reage a eventos do Kafka.
const app = await NestFactory.createApplicationContext(AppModule, {
  logger: new ConsoleLogger({ json: true, logLevels: ['fatal', 'error', 'warn', 'log'] }),
});
app.enableShutdownHooks();
