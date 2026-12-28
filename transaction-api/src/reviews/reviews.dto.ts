import { RISK_RULES, type RiskRule } from '@payments/shared';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, Length, Matches } from 'class-validator';

export class ReviewQueueQuery {
  @IsIn(['risk', 'oldest'])
  sort: 'risk' | 'oldest' = 'risk';

  @IsOptional()
  @IsIn(RISK_RULES)
  rule?: RiskRule;
}

export class ReviewDecisionDto {
  @IsIn(['APPROVE', 'REJECT'])
  decision: 'APPROVE' | 'REJECT';

  // A auditoria não pode ser alterada: um número de cartão escrito aqui ficaria para sempre.
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(5, 500, { message: 'O motivo deve ter entre 5 e 500 caracteres' })
  @Matches(/^(?!.*\d(?:[ .-]?\d){12})/s, {
    message: 'O motivo não pode conter número de cartão nem outra sequência de 13 dígitos ou mais',
  })
  reason: string;
}
