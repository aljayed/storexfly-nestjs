import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService, type JwtSignOptions } from '@nestjs/jwt';
import type { SessionScope } from '../../common/types/principal';
import type {
  AdminJwtPayload,
  PlatformJwtPayload,
  PlatformTicketPayload,
  SellerJwtPayload,
  TwoFactorTicketPayload,
} from './interfaces/jwt-payload.interface';

/** Signs session JWTs and short-lived authenticator tickets. */
@Injectable()
export class TokenService {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Mints the account session token. `scp` says how much the session may do -
   * see {@link SessionScope}; it is always written so a session can never be
   * silently upgraded by an omitted claim.
   */
  async signSellerToken(
    payload: Omit<SellerJwtPayload, 'typ' | 'scp'>,
    scope: SessionScope = 'account',
  ): Promise<string> {
    const { exp, ...claims } = payload;
    return this.jwt.signAsync(
      {
        ...claims,
        ...(exp === undefined ? {} : { exp }),
        typ: 'seller',
        scp: scope,
      } satisfies SellerJwtPayload,
      {
        secret: this.config.getOrThrow<string>('jwt.secret'),
        ...(payload.sid || exp !== undefined
          ? {}
          : { expiresIn: this.config.getOrThrow<string>('jwt.expiresIn') }),
      } as JwtSignOptions,
    );
  }

  async signAdminToken(payload: Omit<AdminJwtPayload, 'typ'>): Promise<string> {
    const { exp, ...claims } = payload;
    return this.jwt.signAsync(
      {
        ...claims,
        ...(exp === undefined ? {} : { exp }),
        typ: 'admin',
      } satisfies AdminJwtPayload,
      {
        secret: this.config.getOrThrow<string>('adminAuth.jwtSecret'),
        ...(payload.sid || exp !== undefined
          ? {}
          : {
              expiresIn: this.config.getOrThrow<string>(
                'adminAuth.jwtExpiresIn',
              ),
            }),
      } as JwtSignOptions,
    );
  }

  async signPlatformToken(
    staff: {
      id: string;
      email: string;
      sessionVersion: number;
    },
    sid: string,
  ): Promise<string> {
    return this.jwt.signAsync(
      {
        sub: staff.id,
        sid,
        email: staff.email,
        typ: 'platform',
        sv: staff.sessionVersion,
      } satisfies PlatformJwtPayload,
      {
        secret: this.config.getOrThrow<string>('platformAdmin.jwtSecret'),
      } as JwtSignOptions,
    );
  }

  /** Signed with a key derived from the session secret, so it is never a session. */
  private platformTicketSecret(): string {
    return `${this.config.getOrThrow<string>('platformAdmin.jwtSecret')}:ticket`;
  }

  async signPlatformTicket(
    payload: Omit<PlatformTicketPayload, 'typ'>,
  ): Promise<string> {
    return this.jwt.signAsync(
      { ...payload, typ: 'platform-ticket' } satisfies PlatformTicketPayload,
      {
        secret: this.platformTicketSecret(),
        expiresIn: '10m',
      } as JwtSignOptions,
    );
  }

  async verifyPlatformTicket(token: string): Promise<PlatformTicketPayload> {
    try {
      const payload = await this.jwt.verifyAsync<PlatformTicketPayload>(token, {
        secret: this.platformTicketSecret(),
      });
      if (payload.typ !== 'platform-ticket') throw new Error('wrong type');
      return payload;
    } catch {
      throw new UnauthorizedException(
        'Your sign-in step expired. Request a new email sign-in code.',
      );
    }
  }

  async signTwoFactorTicket(
    payload: Omit<TwoFactorTicketPayload, 'typ' | 'stage'>,
  ): Promise<string> {
    return this.jwt.signAsync(
      {
        ...payload,
        stage: '2fa',
        typ: 'admin-2fa-ticket',
      } satisfies TwoFactorTicketPayload,
      {
        secret: this.config.getOrThrow<string>('adminAuth.ticketSecret'),
        expiresIn: this.config.getOrThrow<string>('adminAuth.ticketExpiresIn'),
      } as JwtSignOptions,
    );
  }

  async verifyTwoFactorTicket(token: string): Promise<TwoFactorTicketPayload> {
    try {
      const payload = await this.jwt.verifyAsync<TwoFactorTicketPayload>(
        token,
        {
          secret: this.config.getOrThrow<string>('adminAuth.ticketSecret'),
        },
      );
      if (payload.typ !== 'admin-2fa-ticket') {
        throw new Error('wrong token type');
      }
      return payload;
    } catch {
      throw new UnauthorizedException('Invalid or expired 2FA ticket');
    }
  }
}
