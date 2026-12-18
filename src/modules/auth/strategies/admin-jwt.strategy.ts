import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import type { AdminPrincipal } from '../../../common/types/principal';
import { eq } from 'drizzle-orm';
import { DRIZZLE } from '../../../database/database.constants';
import type { DrizzleDB } from '../../../database/drizzle.types';
import { shops } from '../../../database/schema';
import { UsersService } from '../../users/users.service';
import { LoginSessionService } from '../login-session.service';
import { AdminUsersService } from '../admin-users.service';
import type { AdminJwtPayload } from '../interfaces/jwt-payload.interface';

/**
 * Validates the admin-console JWT (separate secret from the seller token) and
 * rehydrates the staff principal, preserving the verified-2FA claim.
 */
@Injectable()
export class AdminJwtStrategy extends PassportStrategy(Strategy, 'admin-jwt') {
  constructor(
    config: ConfigService,
    private readonly adminUsers: AdminUsersService,
    private readonly sessions: LoginSessionService,
    private readonly users: UsersService,
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: config.getOrThrow<string>('adminAuth.jwtSecret'),
    });
  }

  async validate(payload: AdminJwtPayload): Promise<AdminPrincipal> {
    if (payload.typ !== 'admin') {
      throw new UnauthorizedException('Invalid token type');
    }
    const admin = await this.adminUsers.findById(payload.sub);
    if (!admin) {
      throw new UnauthorizedException('Admin account no longer exists');
    }
    const shopId = payload.shopId ?? admin.shopId;
    const accountId = payload.accountId;
    await this.sessions.assertActive(
      payload.sid,
      accountId ? 'seller' : 'admin',
      accountId ?? admin.id,
    );

    let role = shopId === admin.shopId ? admin.role : payload.role;
    if (accountId || shopId !== admin.shopId || payload.role === 'owner') {
      const [shop, owner] = await Promise.all([
        this.db.query.shops.findFirst({ where: eq(shops.id, shopId) }),
        accountId
          ? this.users.findById(accountId)
          : this.users.findByEmail(admin.email),
      ]);
      if (!shop || !owner || shop.ownerId !== owner.id) {
        throw new UnauthorizedException('Workspace access ended');
      }
      role = 'owner';
    }

    return {
      kind: 'admin',
      sessionId: payload.sid,
      id: admin.id,
      email: admin.email,
      name: admin.name,
      role,
      shopId,
      twoFactorVerified: payload.twoFactorVerified === true,
    };
  }
}
