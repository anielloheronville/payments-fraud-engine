import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class StatementQuery {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 50;

  /** O nextCursor da página anterior. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  cursor?: string;
}
