import { randomUUID } from 'node:crypto';
import type { LoggerService } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';

export async function startApi(logger: LoggerService | false = false) {
  const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = module.createNestApplication<NestExpressApplication>();
  app.useLogger(logger);
  configureApp(app);
  await app.init();
  return app;
}

export function paymentBody(accountId: string, merchantId: string, overrides: object = {}) {
  return {
    accountId,
    merchantId,
    amountCents: 150_000,
    currency: 'BRL',
    paymentToken: 'tok_visa_9f8e7d6c5b4a',
    cardBrand: 'visa',
    cardLast4: '4242',
    cardBin: '411111',
    ...overrides,
  };
}

export function postPayment(
  app: NestExpressApplication,
  body: object,
  key: string = randomUUID(),
): request.Test {
  return request(app.getHttpServer())
    .post('/v1/transactions')
    .set('Idempotency-Key', key)
    .send(body);
}
