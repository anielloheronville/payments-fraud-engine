import { randomUUID } from 'node:crypto';
import { createParamDecorator, Logger, type ExecutionContext } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

const VALID_REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;
const logger = new Logger('HTTP');

/**
 * Dá a cada requisição um trace_id, que segue até o evento no Kafka, e registra o resultado.
 * O corpo e os cabeçalhos nunca vão para o log: podem conter dados do pagamento.
 */
export function requestTrace(req: Request, res: Response, next: NextFunction): void {
  const received = req.header('x-request-id');
  const traceId = received && VALID_REQUEST_ID.test(received) ? received : `req-${randomUUID()}`;
  const { method, path } = req;
  const startedAt = performance.now();

  res.locals.traceId = traceId;
  res.setHeader('X-Request-Id', traceId);
  res.on('finish', () => {
    const durationMs = Math.round(performance.now() - startedAt);
    logger.log({ method, path, status: res.statusCode, durationMs, traceId });
  });
  next();
}

export const TraceId = createParamDecorator((_: unknown, context: ExecutionContext): string => {
  return context.switchToHttp().getResponse<Response>().locals.traceId as string;
});
