import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, Matches, MaxLength } from 'class-validator';

export class PlatformCodeDto {
  @ApiProperty({ description: 'Ticket from the previous sign-in step' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  ticket!: string;

  @ApiProperty({ example: '123456' })
  @IsString()
  @Matches(/^\d{6}$/, { message: 'Enter the 6-digit code from your app' })
  code!: string;
}
