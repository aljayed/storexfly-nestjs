import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import type { UserRow } from '../../../database/schema';

/** Public-facing user shape (the `User` interface from the design handoff). */
export class UserResponse {
  @ApiProperty() id!: string;
  /** Permanent public account id - never changes, unlike email/phone/handle. */
  @ApiProperty({ example: 'HM7K3PQR' }) publicId!: string;
  @ApiProperty() name!: string;
  @ApiPropertyOptional() email?: string;
  @ApiPropertyOptional() phone?: string;
  @ApiProperty({ enum: ['email', 'google', 'phone'] })
  via!: 'email' | 'google' | 'phone';
  @ApiPropertyOptional() isAdmin?: boolean;
  // Shop creation needs both proven - the console reads them off /auth/me.
  @ApiProperty() emailVerified!: boolean;
  @ApiProperty() phoneVerified!: boolean;
  /** The account's own username, so the create-shop wizard can offer it as
   *  the storefront handle rather than making the seller retype it. */
  @ApiPropertyOptional({ example: 'rafiq' }) handle?: string;

  static fromRow(row: UserRow): UserResponse {
    return {
      id: row.id,
      publicId: row.publicId,
      name: row.name,
      email: row.email ?? undefined,
      phone: row.phone ?? undefined,
      via: row.via,
      isAdmin: row.isAdmin,
      emailVerified: row.emailVerified,
      phoneVerified: row.phoneVerified,
      handle: row.handle ?? undefined,
    };
  }
}
