import { IsInt, IsIP, IsOptional, IsUUID, Matches, Max, Min } from 'class-validator';

/** Não há campo para o número completo do cartão nem para o CVV: a API só recebe o token. */
export class CreateTransactionDto {
  @IsUUID()
  accountId: string;

  @IsUUID()
  merchantId: string;

  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  amountCents: number;

  @Matches(/^[A-Z]{3}$/, { message: 'currency deve ser um código ISO 4217, como BRL' })
  currency: string = 'BRL';

  // Só dígitos após "tok_" indicaria um número de cartão disfarçado de token.
  @Matches(/^tok_(?!\d+$)[A-Za-z0-9_]{8,120}$/, {
    message: 'paymentToken deve ser um token no formato tok_...',
  })
  paymentToken: string;

  @IsOptional()
  @Matches(/^[a-z_]{2,32}$/, { message: 'cardBrand deve conter apenas letras minúsculas' })
  cardBrand?: string;

  @IsOptional()
  @Matches(/^\d{4}$/, { message: 'cardLast4 deve ter 4 dígitos' })
  cardLast4?: string;

  @IsOptional()
  @Matches(/^\d{6}$/, { message: 'cardBin deve ter 6 dígitos' })
  cardBin?: string;

  /** IP do comprador, informado pelo lojista. É convertido em HMAC e nunca é gravado. */
  @IsOptional()
  @IsIP()
  clientIp?: string;
}
