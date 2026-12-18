import { IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

export class CreateSessionTransferDto {
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  sellerToken?: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  adminToken?: string;
}

export class RedeemSessionTransferDto {
  @IsUUID()
  code!: string;
}
