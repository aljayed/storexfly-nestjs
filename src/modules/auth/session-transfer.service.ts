import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { and, eq, gt, lte } from 'drizzle-orm';
import { DRIZZLE } from '../../database/database.constants';
import type { DrizzleDB } from '../../database/drizzle.types';
import { loginTransfers } from '../../database/schema';
import type {
  AdminJwtPayload,
  SellerJwtPayload,
  SessionTransferClaims,
} from './interfaces/jwt-payload.interface';
import { AdminJwtStrategy } from './strategies/admin-jwt.strategy';
import { JwtStrategy } from './strategies/jwt.strategy';
import { TokenService } from './token.service';

@Injectable()
export class SessionTransferService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly config: ConfigService,
    private readonly jwt: JwtService,
    private readonly seller: JwtStrategy,
    private readonly admin: AdminJwtStrategy,
    private readonly tokens: TokenService,
  ) {}

  async create(sellerToken?: string, adminToken?: string) {
    const [seller, admin] = await Promise.all([
      sellerToken ? this.sellerClaims(sellerToken) : undefined,
      adminToken ? this.adminClaims(adminToken) : undefined,
    ]);
    if (!seller && !admin) throw new UnauthorizedException('Session ended');

    const now = Date.now();
    const [transfer] = await this.db
      .insert(loginTransfers)
      .values({
        claims: { seller, admin },
        expiresAt: new Date(now + 60_000),
      })
      .returning({ id: loginTransfers.id });
    await this.db
      .delete(loginTransfers)
      .where(lte(loginTransfers.expiresAt, new Date(now)));
    return { code: transfer.id };
  }

  async redeem(code: string) {
    const [transfer] = await this.db
      .delete(loginTransfers)
      .where(
        and(
          eq(loginTransfers.id, code),
          gt(loginTransfers.expiresAt, new Date()),
        ),
      )
      .returning({ claims: loginTransfers.claims });
    if (!transfer)
      throw new UnauthorizedException('This sign-in link expired.');

    const { seller, admin }: SessionTransferClaims = transfer.claims;
    const result: { sellerToken?: string; adminToken?: string } = {};
    const now = Date.now() / 1000;
    if (seller && (seller.exp === undefined || seller.exp > now)) {
      const principal = await this.seller
        .validate(seller)
        .catch(() => undefined);
      if (principal)
        result.sellerToken = await this.tokens.signSellerToken(
          {
            sub: principal.id,
            email: principal.email,
            name: principal.name,
            isAdmin: principal.isAdmin,
            sid: seller.sid,
            exp: seller.exp,
          },
          principal.scope,
        );
    }
    if (admin && (admin.exp === undefined || admin.exp > now)) {
      const principal = await this.admin.validate(admin).catch(() => undefined);
      if (principal?.twoFactorVerified)
        result.adminToken = await this.tokens.signAdminToken({
          sub: principal.id,
          email: principal.email,
          name: principal.name,
          role: principal.role,
          shopId: principal.shopId,
          twoFactorVerified: true,
          sid: admin.sid,
          accountId: admin.accountId,
          exp: admin.exp,
        });
    }
    if (!result.sellerToken && !result.adminToken)
      throw new UnauthorizedException('Session ended');
    return result;
  }

  private async sellerClaims(token: string) {
    try {
      const claims = await this.jwt.verifyAsync<SellerJwtPayload>(token, {
        secret: this.config.getOrThrow<string>('jwt.secret'),
      });
      await this.seller.validate(claims);
      return claims;
    } catch {
      return undefined;
    }
  }

  private async adminClaims(token: string) {
    try {
      const claims = await this.jwt.verifyAsync<AdminJwtPayload>(token, {
        secret: this.config.getOrThrow<string>('adminAuth.jwtSecret'),
      });
      if ((await this.admin.validate(claims)).twoFactorVerified) return claims;
    } catch {
      return undefined;
    }
  }
}
