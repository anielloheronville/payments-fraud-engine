import { IsInt, IsIP, IsOptional, IsUUID, Matches, Max, Min } from 'class-validator';

/** O Pix só existe em reais, por isso não há campo de moeda. */
export class CreatePixDto {
  /** Conta de origem. */
  @IsUUID()
  accountId: string;

  @IsUUID()
  destinationAccountId: string;

  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  amountCents: number;

  /** IP de quem fez o Pix. É convertido em HMAC e nunca é gravado. */
  @IsOptional()
  @IsIP()
  clientIp?: string;
}

export class CreateDepositDto {
  @IsUUID()
  accountId: string;

  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  amountCents: number;

  @Matches(/^[A-Z]{3}$/, { message: 'currency deve ser um código ISO 4217, como BRL' })
  currency: string = 'BRL';
}
