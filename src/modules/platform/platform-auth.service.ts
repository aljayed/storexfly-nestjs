import {
  ForbiddenException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, sql } from 'drizzle-orm';
import type { Request } from 'express';
import { authenticator } from 'otplib';
import * as QRCode from 'qrcode';
import {
  OWNER_GRANTS,
  OWNER_ROLE,
  type PlatformGrants,
} from '../../common/auth/platform-access';
import { DRIZZLE } from '../../database/database.constants';
import type { DrizzleDB } from '../../database/drizzle.types';
import {
  platformRoles,
  platformStaff,
  type PlatformStaffRow,
} from '../../database/schema';
import { TokenService } from '../auth/token.service';
import { PlatformAuditService } from '../platform-audit/platform-audit.service';
import type { PlatformCodeDto } from './dto/platform-login.dto';
import type {
  EmailCodeDto,
  StartEmailLoginDto,
} from '../auth/dto/email-login.dto';
import { LoginCodeService } from '../auth/login-code.service';
import { LoginSessionService } from '../auth/login-session.service';

export interface PlatformStaffProfile {
  id: string;
  name: string;
  email: string;
  role: { key: string; name: string };
  grants: PlatformGrants;
  isOwner: boolean;
}

export type PlatformSignInStep =
  | { stage: '2fa'; ticket: string }
  | {
      stage: 'enroll';
      ticket: string;
      secret: string;
      otpauthUrl: string;
      qrDataUrl: string;
    }
  | { stage: 'done'; token: string; admin: PlatformStaffProfile };

/** Platform email sign-in with a required authenticator step. */
@Injectable()
export class PlatformAuthService {
  constructor(
    private readonly config: ConfigService,
    private readonly tokens: TokenService,
    private readonly loginCodes: LoginCodeService,
    private readonly sessions: LoginSessionService,
    private readonly audit: PlatformAuditService,
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
  ) {}

  async startLogin(dto: StartEmailLoginDto) {
    const { email } = dto;
    const eligible =
      email === this.ownerEmail() || !!(await this.findStaff(email));
    return this.loginCodes.send('platform', dto, { eligible });
  }

  async login(dto: EmailCodeDto, req: Request): Promise<PlatformSignInStep> {
    const { email } = dto;
    await this.loginCodes.verify('platform', dto);
    const staff =
      email === this.ownerEmail()
        ? await this.ensureOwner(email)
        : await this.findStaff(email);

    if (
      !staff ||
      (staff.roleKey === OWNER_ROLE && email !== this.ownerEmail())
    ) {
      await this.audit.record({
        actorEmail: email,
        workspace: 'access',
        action: 'auth.signInFailed',
        outcome: 'failed',
        statusCode: 401,
        req,
      });
      throw new UnauthorizedException(
        'This email does not have platform console access',
      );
    }
    if (staff.status !== 'active') {
      await this.audit.record({
        actorEmail: email,
        workspace: 'access',
        action: 'auth.signInSuspended',
        outcome: 'denied',
        statusCode: 403,
        req,
      });
      throw new ForbiddenException(
        'This account is suspended. Ask the platform owner to restore it.',
      );
    }

    if (staff.twoFactorEnabled && staff.twoFactorSecret) {
      return { stage: '2fa', ticket: await this.ticket(staff, '2fa') };
    }
    // Keep the proposed secret in the short-lived ticket until it's proven.
    const secret = authenticator.generateSecret();
    const otpauthUrl = authenticator.keyuri(
      staff.email,
      'Hoomri Console',
      secret,
    );
    return {
      stage: 'enroll',
      ticket: await this.ticket(staff, 'enroll', secret),
      secret,
      otpauthUrl,
      qrDataUrl: await QRCode.toDataURL(otpauthUrl, { margin: 1, width: 220 }),
    };
  }

  async verifyCode(
    dto: PlatformCodeDto,
    req: Request,
  ): Promise<PlatformSignInStep> {
    const ticket = await this.tokens.verifyPlatformTicket(dto.ticket);
    if (ticket.stage !== '2fa' && ticket.stage !== 'enroll') {
      throw new UnauthorizedException(
        'Request a new email sign-in code to continue',
      );
    }
    const staff = await this.activeStaff(ticket.sub, ticket.sv);
    const secret =
      ticket.stage === 'enroll' ? ticket.secret : staff.twoFactorSecret;
    if (!secret || !authenticator.check(dto.code, secret)) {
      await this.audit.record({
        actor: {
          id: staff.id,
          name: staff.name,
          email: staff.email,
          roleName: staff.roleKey,
        },
        workspace: 'access',
        action: 'auth.wrongCode',
        outcome: 'failed',
        statusCode: 401,
        req,
      });
      throw new UnauthorizedException(
        'That code is wrong or expired. Check the time on your phone and try the newest code.',
      );
    }
    if (ticket.stage === 'enroll') {
      const [enrolled] = await this.db
        .update(platformStaff)
        .set({
          twoFactorEnabled: true,
          twoFactorSecret: secret,
          mustChangePassword: false,
        })
        .where(
          and(
            eq(platformStaff.id, staff.id),
            eq(platformStaff.twoFactorEnabled, false),
            eq(platformStaff.sessionVersion, ticket.sv),
          ),
        )
        .returning();
      if (!enrolled)
        throw new UnauthorizedException(
          'Request a new email sign-in code to continue',
        );
      return this.finish(enrolled, req, true);
    }
    return this.finish(staff, req, false);
  }

  async profile(id: string): Promise<PlatformStaffProfile> {
    const [row] = await this.db
      .select({
        id: platformStaff.id,
        name: platformStaff.name,
        email: platformStaff.email,
        roleKey: platformStaff.roleKey,
        roleName: platformRoles.name,
        grants: platformRoles.grants,
      })
      .from(platformStaff)
      .innerJoin(platformRoles, eq(platformRoles.key, platformStaff.roleKey))
      .where(eq(platformStaff.id, id))
      .limit(1);
    if (!row) throw new UnauthorizedException('Session ended');
    const isOwner = row.roleKey === OWNER_ROLE;
    return {
      id: row.id,
      name: row.name,
      email: row.email,
      role: { key: row.roleKey, name: row.roleName },
      grants: isOwner ? OWNER_GRANTS : row.grants,
      isOwner,
    };
  }

  /** Ends every session of the caller (sign out everywhere). */
  async signOutEverywhere(id: string): Promise<{ ok: true }> {
    await this.db
      .update(platformStaff)
      .set({ sessionVersion: sql`${platformStaff.sessionVersion} + 1` })
      .where(eq(platformStaff.id, id));
    return { ok: true };
  }

  private async finish(
    staff: PlatformStaffRow,
    req: Request,
    enrolled: boolean,
  ): Promise<PlatformSignInStep> {
    await this.db
      .update(platformStaff)
      .set({ lastLoginAt: new Date(), mustChangePassword: false })
      .where(
        and(
          eq(platformStaff.id, staff.id),
          eq(platformStaff.sessionVersion, staff.sessionVersion),
        ),
      );
    const admin = await this.profile(staff.id);
    await this.audit.record({
      actor: {
        id: admin.id,
        name: admin.name,
        email: admin.email,
        roleName: admin.role.name,
      },
      workspace: 'access',
      action: enrolled ? 'auth.signedInFirstTime' : 'auth.signedIn',
      req,
    });
    return {
      stage: 'done',
      token: await this.tokens.signPlatformToken(
        staff,
        await this.sessions.create('platform', staff.id),
      ),
      admin,
    };
  }

  private async activeStaff(id: string, sv: number): Promise<PlatformStaffRow> {
    const [row] = await this.db
      .select()
      .from(platformStaff)
      .where(eq(platformStaff.id, id))
      .limit(1);
    if (
      !row ||
      row.status !== 'active' ||
      row.sessionVersion !== sv ||
      (row.roleKey === OWNER_ROLE && row.email !== this.ownerEmail())
    ) {
      throw new UnauthorizedException(
        'Request a new email sign-in code to continue',
      );
    }
    return row;
  }

  private ticket(
    staff: PlatformStaffRow,
    stage: '2fa' | 'enroll',
    secret?: string,
  ) {
    return this.tokens.signPlatformTicket({
      sub: staff.id,
      stage,
      sv: staff.sessionVersion,
      secret,
    });
  }

  private ownerEmail() {
    return this.config
      .getOrThrow<string>('platformAdmin.email')
      .trim()
      .toLowerCase();
  }

  private async findStaff(email: string) {
    const [row] = await this.db
      .select()
      .from(platformStaff)
      .where(eq(platformStaff.email, email))
      .limit(1);
    return row;
  }

  /** Bootstrap the configured owner only after verifying their mailbox. */
  private async ensureOwner(email: string): Promise<PlatformStaffRow> {
    const existing = await this.findStaff(email);
    if (existing?.roleKey === OWNER_ROLE && existing.status === 'active')
      return existing;

    // The configured owner's email may have been provisioned before the first
    // boot. Discard authenticator credentials belonging to that earlier role.
    const [row] = await this.db
      .insert(platformStaff)
      .values({
        name: 'Platform owner',
        email,
        roleKey: OWNER_ROLE,
        mustChangePassword: false,
      })
      .onConflictDoUpdate({
        target: platformStaff.email,
        set: {
          roleKey: OWNER_ROLE,
          status: 'active',
          mustChangePassword: false,
          twoFactorEnabled: false,
          twoFactorSecret: null,
          sessionVersion: sql`${platformStaff.sessionVersion} + 1`,
        },
        setWhere: sql`(${platformStaff.roleKey} <> ${OWNER_ROLE} OR ${platformStaff.status} <> 'active')`,
      })
      .returning();
    return row ?? (await this.findStaff(email))!;
  }
}
