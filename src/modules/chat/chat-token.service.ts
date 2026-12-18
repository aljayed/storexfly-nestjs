import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { roleHasPermission } from '../../common/auth/admin-permissions';
import { hasGrant } from '../../common/auth/platform-access';
import type {
  AdminJwtPayload,
  PlatformJwtPayload,
  SellerJwtPayload,
} from '../auth/interfaces/jwt-payload.interface';
import { AdminJwtStrategy } from '../auth/strategies/admin-jwt.strategy';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { PlatformJwtStrategy } from '../auth/strategies/platform-jwt.strategy';
import type { ChatActor } from './chat-actor';
import { SUPPORT_EMAIL, SUPPORT_NAME } from './support.constants';

/** Accepts the same account and console sessions as the rest of Hoomri. */
@Injectable()
export class ChatTokenService {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly accounts: JwtStrategy,
    private readonly admins: AdminJwtStrategy,
    private readonly platform: PlatformJwtStrategy,
  ) {}

  async verify(token: string | undefined): Promise<ChatActor> {
    if (!token) throw new UnauthorizedException('Missing chat credentials');

    const seller = await this.readClaims<SellerJwtPayload>(token, 'jwt.secret');
    if (seller?.typ === 'seller') {
      const account = await this.accounts.validate(seller);
      return {
        role: 'customer',
        id: account.id,
        name: account.name,
        email: account.email ?? '',
      };
    }

    const console = await this.readClaims<AdminJwtPayload>(
      token,
      'adminAuth.jwtSecret',
    );
    if (console?.typ === 'admin') {
      const staff = await this.admins.validate(console);
      if (
        staff.twoFactorVerified &&
        roleHasPermission(staff.role, 'chat.manage')
      ) {
        return {
          role: 'seller',
          id: staff.id,
          shopId: staff.shopId,
          name: staff.name,
        };
      }
    }

    const operator = await this.readClaims<PlatformJwtPayload>(
      token,
      'platformAdmin.jwtSecret',
    );
    if (operator?.typ === 'platform') {
      const staff = await this.platform.validate(operator);
      if (hasGrant(staff.grants, 'support', 'act')) {
        return {
          role: 'support',
          id: staff.id,
          name: SUPPORT_NAME,
          email: SUPPORT_EMAIL,
        };
      }
    }
    throw new UnauthorizedException('Invalid chat credentials');
  }

  private readClaims<T extends object>(token: string, key: string) {
    return this.jwt
      .verifyAsync<T>(token, { secret: this.config.getOrThrow<string>(key) })
      .catch(() => undefined);
  }
}
