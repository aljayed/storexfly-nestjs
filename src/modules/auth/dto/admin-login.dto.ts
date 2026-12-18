import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { EmailLoginDto } from './email-login.dto';

/** Stage 1 of admin login - workspace + credentials. */
export class AdminLoginDto extends EmailLoginDto {
  @ApiProperty({
    example: 'mango-shop',
    description: 'Shop handle (workspace) - hoomri.com/admin/<workspace>',
  })
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  workspace!: string;
}

export class AdminEmailCodeDto extends AdminLoginDto {
  @IsString()
  @Matches(/^\d{6}$/, { message: 'Enter the six-digit code from your email' })
  code!: string;
}

/** Seller→admin elevation / shop switch - optionally pick which owned shop. */
export class AdminSessionDto {
  @ApiPropertyOptional({
    description: 'Owned shop to open. Omit to use the most recent shop.',
  })
  @IsOptional()
  @IsUUID()
  shopId?: string;
}

/** Stage 2 of admin login - TOTP verification against the issued ticket. */
export class AdminTwoFactorDto {
  @ApiProperty({ description: 'Ticket returned by /auth/admin/login' })
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  ticket!: string;

  @ApiProperty({ example: '123456', description: '6-digit TOTP code' })
  @IsString()
  @Matches(/^\d{6}$/, { message: 'Code must be 6 digits' })
  code!: string;
}
