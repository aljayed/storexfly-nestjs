import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import type { SellerPrincipal } from '../../../common/types/principal';
import { UsersService } from '../../users/users.service';
import { LoginSessionService } from '../login-session.service';
import type { SellerJwtPayload } from '../interfaces/jwt-payload.interface';

/**
 * Validates the seller-session JWT and rehydrates the principal from the DB so
 * a deleted/disabled account can't keep using a still-valid token.
 */
@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(
    config: ConfigService,
    private readonly users: UsersService,
    private readonly sessions: LoginSessionService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: config.getOrThrow<string>('jwt.secret'),
    });
  }

  async validate(payload: SellerJwtPayload): Promise<SellerPrincipal> {
    if (payload.typ !== 'seller') {
      throw new UnauthorizedException('Invalid token type');
    }
    const user = await this.users.findById(payload.sub);
    if (!user) {
      throw new UnauthorizedException('Account no longer exists');
    }
    if (!payload.sid && user.legacySessionsRevoked) {
      throw new UnauthorizedException('Session ended');
    }
    await this.sessions.assertActive(payload.sid, 'seller', user.id);
    return {
      kind: 'seller',
      sessionId: payload.sid,
      id: user.id,
      email: user.email ?? undefined,
      name: user.name,
      isAdmin: user.isAdmin,
      // Tokens minted before session scopes existed carry no claim - read them
      // as full scope so live sessions are not broken by the rollout.
      scope: payload.scp ?? 'account',
    };
  }
}
