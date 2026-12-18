import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { Equals, IsString, MaxLength, MinLength } from 'class-validator';

/** Complete an emailed invite: set up the console account and sign in. */
export class AcceptInviteDto {
  @ApiProperty({ example: 'Rafi Ahmed' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(2, { message: 'Name must be at least 2 characters' })
  @MaxLength(160)
  name!: string;

  @Equals(true)
  agreed!: boolean;
}
