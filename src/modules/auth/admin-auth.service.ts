import {
  ForbiddenException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { authenticator } from 'otplib';
import { DRIZZLE } from '../../database/database.constants';
import type { DrizzleDB } from '../../database/drizzle.types';
import {
  permissionsForRole,
  type AdminPermission,
} from '../../common/auth/admin-permissions';
import { shops, type AdminUserRow } from '../../database/schema';
import type { AdminRole } from '../../database/schema/enums';
import { handleize } from '../../common/utils/slug.util';
import { ShopsService } from '../shops/shops.service';
import { UsersService } from '../users/users.service';
import { AdminUsersService } from './admin-users.service';
import type {
  AdminLoginDto,
  AdminEmailCodeDto,
  AdminTwoFactorDto,
} from './dto/admin-login.dto';
import { LoginCodeService } from './login-code.service';
import { LoginSessionService } from './login-session.service';
import { TokenService } from './token.service';

export interface AdminLoginResult {
  twoFactorRequired: boolean;
  ticket?: string;
  adminUser?: AdminUserView;
  token?: string;
}

export interface AdminAuthResult {
  adminUser: AdminUserView;
  token: string;
}

export interface AdminUserView {
  id: string;
  name: string;
  email: string;
  role: AdminUserRow['role'];
  /** Resolved capability strings for `role` - drives the console UI gating. */
  permissions: readonly AdminPermission[];
  shopId: string;
  twoFactorEnabled: boolean;
}

/** Shop console authentication and workspace selection. */
@Injectable()
export class AdminAuthService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly adminUsers: AdminUsersService,
    private readonly tokens: TokenService,
    private readonly shops: ShopsService,
    private readonly users: UsersService,
    private readonly loginCodes: LoginCodeService,
    private readonly sessions: LoginSessionService,
  ) {}

  startLogin(dto: AdminLoginDto) {
    return this.loginCodes.send('shop', dto, {
      workspace: handleize(dto.workspace),
    });
  }

  async login(dto: AdminEmailCodeDto): Promise<AdminLoginResult> {
    await this.loginCodes.verify('shop', dto, {
      workspace: handleize(dto.workspace),
    });
    const { shop, seller, admin: existing } = await this.findWorkspace(dto);
    if (
      !shop ||
      (shop.ownerId !== seller?.id && existing?.shopId !== shop.id)
    ) {
      throw new UnauthorizedException(
        'This email does not have access to this workspace.',
      );
    }
    const admin =
      existing ??
      (await this.adminUsers.ensureOwner({
        name: seller!.name,
        email: dto.email,
        shopId: shop.id,
      }));

    if (admin.twoFactorEnabled) {
      // Carry the resolved shop through the ticket so 2FA verification scopes
      // the issued token to the workspace the seller actually signed into.
      const ticket = await this.tokens.signTwoFactorTicket({
        sub: admin.id,
        shopId: shop.id,
      });
      return { twoFactorRequired: true, ticket };
    }

    await this.adminUsers.markLogin(admin.id);
    const role = shop.ownerId === seller?.id ? 'owner' : admin.role;
    const token = await this.issueAdminToken(admin, shop.id, role);
    return {
      twoFactorRequired: false,
      adminUser: this.toView(admin, shop.id, role),
      token,
    };
  }

  async verifyTwoFactor(dto: AdminTwoFactorDto): Promise<AdminAuthResult> {
    const ticket = await this.tokens.verifyTwoFactorTicket(dto.ticket);
    const admin = await this.adminUsers.findById(ticket.sub);
    if (
      !admin?.twoFactorEnabled ||
      !admin.twoFactorSecret ||
      !authenticator.check(dto.code, admin.twoFactorSecret)
    ) {
      throw new UnauthorizedException(
        'Invalid authenticator code or expired sign-in.',
      );
    }
    const shopId = ticket.shopId ?? admin.shopId;
    const [shop, seller] = await Promise.all([
      this.db.query.shops.findFirst({ where: eq(shops.id, shopId) }),
      this.users.findByEmail(admin.email),
    ]);
    if (!shop || (shop.ownerId !== seller?.id && shopId !== admin.shopId)) {
      throw new UnauthorizedException('Workspace access ended');
    }
    const role = shop.ownerId === seller?.id ? 'owner' : admin.role;
    await this.adminUsers.markLogin(admin.id);
    const token = await this.issueAdminToken(admin, shopId, role);
    return { adminUser: this.toView(admin, shopId, role), token };
  }

  private async findWorkspace(dto: Pick<AdminLoginDto, 'workspace' | 'email'>) {
    const [shop, seller, admin] = await Promise.all([
      this.db.query.shops.findFirst({
        where: eq(shops.handle, handleize(dto.workspace)),
      }),
      this.users.findByEmail(dto.email),
      this.adminUsers.findByEmail(dto.email),
    ]);
    return { shop, seller, admin };
  }

  /**
   * Elevate an already-authenticated seller session to an admin session, or
   * switch the active shop of an existing one. The seller JWT is proof of
   * identity for a shop they own. An owner may have several shops;
   * `targetShopId` selects which one to open (defaulting to the most recent),
   * and the issued token is scoped to it - verified here to belong to the
   * seller so the token's shop claim can be trusted downstream.
   */
  async sellerSession(
    userId: string,
    email: string,
    name: string,
    targetShopId?: string,
    accountSessionId?: string,
  ): Promise<{ noShop: true } | AdminAuthResult> {
    const userShops = await this.shops.listForOwner(userId);
    if (!userShops.length) {
      return { noShop: true };
    }

    // Resolve the shop to open: the requested one (only if the seller owns it),
    // otherwise the most recently created shop.
    const activeShop =
      (targetShopId && userShops.find((s) => s.id === targetShopId)) ||
      userShops[0];
    if (targetShopId && activeShop.id !== targetShopId) {
      throw new ForbiddenException('You do not have access to this shop');
    }

    const admin = await this.adminUsers.ensureOwner({
      name,
      email,
      shopId: activeShop.id,
    });

    await this.adminUsers.markLogin(admin.id);
    // Ownership of `activeShop` was just verified, so the session is 'owner'
    // regardless of the role their staff row carries for some other shop
    // (e.g. a seller who was also invited to a friend's shop as staff).
    const token = await this.issueAdminToken(
      admin,
      activeShop.id,
      'owner',
      accountSessionId ? { id: userId, sid: accountSessionId } : null,
    );
    return { adminUser: this.toView(admin, activeShop.id, 'owner'), token };
  }

  private async issueAdminToken(
    admin: AdminUserRow,
    shopId: string = admin.shopId,
    role: AdminRole = admin.role,
    account?: { id: string; sid: string } | null,
  ): Promise<string> {
    const sid =
      account === null
        ? undefined
        : (account?.sid ?? (await this.sessions.create('admin', admin.id)));
    return this.tokens.signAdminToken({
      sid,
      accountId: account?.id,
      sub: admin.id,
      email: admin.email,
      name: admin.name,
      role,
      shopId,
      twoFactorVerified: true,
    });
  }

  private toView(
    admin: AdminUserRow,
    shopId: string = admin.shopId,
    role: AdminRole = admin.role,
  ): AdminUserView {
    return {
      id: admin.id,
      name: admin.name,
      email: admin.email,
      role,
      permissions: permissionsForRole(role),
      shopId,
      twoFactorEnabled: admin.twoFactorEnabled,
    };
  }
}
