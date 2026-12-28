import { ValidationPipe } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { requestTrace } from './common/request-trace.js';

/** Configuração HTTP compartilhada entre a aplicação e os testes. */
export function configureApp(app: NestExpressApplication): void {
  app.disable('x-powered-by');
  app.use(requestTrace);
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      // Campo desconhecido é erro: um cliente que envie o número do cartão ou o CVV
      // recebe 400, em vez de o dado ser aceito e descartado em silêncio.
      forbidNonWhitelisted: true,
    }),
  );
}
