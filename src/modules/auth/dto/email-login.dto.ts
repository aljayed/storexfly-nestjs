import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  Equals,
  IsEmail,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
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

export class EmailCodeDto extends EmailLoginDto {
  @ApiProperty({ example: '012345' })
  @IsString()
  @Matches(/^\d{6}$/, { message: 'Enter the six-digit code from your email' })
  code!: string;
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
