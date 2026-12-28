import { BadRequestException, createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';

const VALID_KEY = /^[A-Za-z0-9._:-]{1,128}$/;

export const IdempotencyKey = createParamDecorator(
  (_: unknown, context: ExecutionContext): string => {
    const key = context.switchToHttp().getRequest<Request>().header('idempotency-key');
    if (!key || !VALID_KEY.test(key)) {
      throw new BadRequestException(
        'O cabeçalho Idempotency-Key é obrigatório: até 128 letras, números ou . _ : -',
      );
    }
    return key;
  },
);
