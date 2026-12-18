import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  Equals,
  IsEmail,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

export class EmailLoginDto {
  @ApiProperty({ example: 'maya@example.com' })
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @IsEmail({}, { message: 'Enter a valid email address' })
  @MaxLength(254)
  email!: string;
}

const HEX_256 = /^[a-f0-9]{64}$/;

export class EmailLoginLinkRequestDto {
  @IsString()
  @MaxLength(255)
  origin!: string;

  @IsString()
  @Matches(HEX_256)
  challenge!: string;
}

export class StartEmailLoginDto extends EmailLoginDto {
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => EmailLoginLinkRequestDto)
  link?: EmailLoginLinkRequestDto;
}

class EmailLoginLinkDto {
  @IsString()
  @Matches(HEX_256)
  token!: string;

  @IsString()
  @Matches(HEX_256)
  verifier!: string;
}

export class EmailCodeDto extends EmailLoginDto {
  @ApiPropertyOptional({ example: '012345' })
  @ValidateIf(
    (dto: EmailCodeDto) => dto.link === undefined || dto.code !== undefined,
  )
  @IsString()
  @Matches(/^\d{6}$/, { message: 'Enter the six-digit OTP from your email' })
  code?: string;

  @ValidateIf((dto: EmailCodeDto) => dto.link !== undefined)
  @IsObject()
  @ValidateNested()
  @Type(() => EmailLoginLinkDto)
  link?: EmailLoginLinkDto;
}

export class AccountCodeDto extends EmailCodeDto {
  @ApiPropertyOptional({
    example: 'Maya Rahman',
    description: 'Full name for a new account',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(160)
  name?: string;

  @ApiPropertyOptional({
    example: true,
    description: 'Policy agreement for a new account',
  })
  @ValidateIf((dto: AccountCodeDto) => dto.name !== undefined)
  @Equals(true)
  agreed?: boolean;
}
