import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, lt } from 'drizzle-orm';
import {
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';
import { DRIZZLE } from '../../database/database.constants';
import type { DrizzleDB } from '../../database/drizzle.types';
import { loginCodes } from '../../database/schema';
import { MailService } from '../mail/mail.service';
import type {
  EmailCodeDto,
  EmailLoginLinkRequestDto,
  StartEmailLoginDto,
} from './dto/email-login.dto';

type LoginScope = 'account' | 'shop' | 'platform';

const CODE_LIFETIME = 10 * 60_000;
const RESEND_DELAY = 60_000;
const SEND_WINDOW = 60 * 60_000;
const MAX_SENDS = 5;
const MAX_ATTEMPTS = 5;

const HOOMRI_ORIGINS = new Set([
  'https://hoomri.com',
  'https://www.hoomri.com',
  'https://admin.hoomri.com',
  'https://platform.hoomri.com',
]);

@Injectable()
export class LoginCodeService {
  private readonly logger = new Logger(LoginCodeService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly config: ConfigService,
    private readonly mail: MailService,
  ) {}

  async send(
    scope: LoginScope,
    dto: StartEmailLoginDto,
    { eligible = true, workspace = '' } = {},
  ) {
    const { email } = dto;
    if (!this.mail.canDeliver && process.env.NODE_ENV === 'production') {
      throw new ServiceUnavailableException(
        'Email sign-in is temporarily unavailable. Please try again later.',
      );
    }

    const now = new Date();
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const digest = this.digest(['email-login', scope, email, code]).toString(
      'hex',
    );
    const link =
      eligible && dto.link
        ? this.createLink(scope, email, dto.link, workspace)
        : null;
    const key = and(eq(loginCodes.scope, scope), eq(loginCodes.email, email));
    const retryAfterSeconds = await this.db.transaction(async (tx) => {
      // A conflicting insert waits for the other request, including on the
      // first send to this address. The lock also serializes code verification.
      const [row] = await tx
        .insert(loginCodes)
        .values({
          scope,
          email,
          expiresAt: now,
          sentAt: new Date(0),
          windowStart: now,
          sends: 0,
        })
        .onConflictDoUpdate({
          target: [loginCodes.scope, loginCodes.email],
          set: { scope },
        })
        .returning();
      const inWindow = now.getTime() - row.windowStart.getTime() < SEND_WINDOW;
      const cooldown = row.sentAt.getTime() + RESEND_DELAY - now.getTime();
      const wait =
        inWindow && row.sends >= MAX_SENDS
          ? row.windowStart.getTime() + SEND_WINDOW - now.getTime()
          : cooldown;
      if (wait > 0) return Math.ceil(wait / 1000);

      await tx
        .update(loginCodes)
        .set({
          digest: eligible ? digest : null,
          linkDigest: link?.digest ?? null,
          expiresAt: new Date(now.getTime() + CODE_LIFETIME),
          sentAt: now,
          windowStart: inWindow ? row.windowStart : now,
          sends: inWindow ? row.sends + 1 : 1,
          attempts: 0,
        })
        .where(key);
      return 0;
    });

    // Periodic cleanup keeps unused email addresses out of the database.
    if (randomInt(100) === 0) {
      void this.db
        .delete(loginCodes)
        .where(
          lt(loginCodes.windowStart, new Date(now.getTime() - 2 * SEND_WINDOW)),
        )
        .catch(() =>
          this.logger.warn('Could not clean up expired sign-in codes'),
        );
    }

    if (retryAfterSeconds) return { retryAfterSeconds };
    if (eligible) {
      const intro =
        scope === 'platform'
          ? 'Your Hoomri platform console OTP'
          : scope === 'shop'
            ? 'Your Hoomri shop console OTP'
            : 'Your Hoomri OTP';
      try {
        const instructions = link
          ? 'Select the verification button in the same browser where you requested the OTP, or enter the OTP to continue.'
          : 'Enter this one-time password (OTP) to continue.';
        const expiry = link
          ? 'The OTP and link expire in 10 minutes.'
          : 'The OTP expires in 10 minutes.';
        const notice = 'If you didn’t request this, you can ignore this email.';
        const button = link
          ? `<p><a href="${link.url.replace(/&/g, '&amp;')}" style="display:inline-block;padding:12px 18px;border-radius:8px;background:#244dd8;color:#fff;font-weight:700;text-decoration:none">Verify and sign in</a></p>`
          : '';
        await this.mail.send({
          to: email,
          subject: intro,
          text: [
            intro,
            code,
            instructions,
            ...(link ? [link.url] : []),
            expiry,
            notice,
          ].join('\n\n'),
          html: `<p>${intro}</p><p><strong style="font-size:28px;letter-spacing:6px">${code}</strong></p><p>${instructions}</p>${button}<p>${expiry} ${notice}</p>`,
        });
      } catch {
        await this.db
          .update(loginCodes)
          .set({ digest: null, linkDigest: null, sentAt: new Date(0) })
          .where(
            and(key, eq(loginCodes.digest, digest), eq(loginCodes.sentAt, now)),
          );
        this.logger.warn('Sign-in code email delivery failed');
        throw new ServiceUnavailableException(
          'We couldn’t send a sign-in code. Please try again.',
        );
      }
    }
    return { retryAfterSeconds: RESEND_DELAY / 1000 };
  }

  async verify(
    scope: LoginScope,
    dto: EmailCodeDto,
    { consume = true, workspace = '' } = {},
  ) {
    const { email, code, link } = dto;
    if ((code !== undefined) === (link !== undefined)) {
      throw new BadRequestException(
        'Use either your OTP or the email verification link.',
      );
    }

    const key = and(eq(loginCodes.scope, scope), eq(loginCodes.email, email));
    const matched = await this.db.transaction(async (tx) => {
      const [row] = await tx.select().from(loginCodes).where(key).for('update');
      if (!row?.digest || row.expiresAt.getTime() <= Date.now()) return false;

      if (link) {
        const challenge = createHash('sha256')
          .update(link.verifier)
          .digest('hex');
        if (
          !this.matches(
            row.linkDigest,
            this.linkHash(scope, email, workspace, challenge, link.token),
          )
        ) {
          return false;
        }
      } else if (
        row.attempts >= MAX_ATTEMPTS ||
        !this.matches(
          row.digest,
          this.digest(['email-login', scope, email, code]),
        )
      ) {
        if (row.attempts < MAX_ATTEMPTS) {
          await tx
            .update(loginCodes)
            .set({ attempts: row.attempts + 1 })
            .where(key);
        }
        return false;
      }

      // An account still awaiting its name and policy agreement can exchange
      // the same proof again to finish sign-up. Only one exchange can sign in.
      if (consume)
        await tx
          .update(loginCodes)
          .set({ digest: null, linkDigest: null })
          .where(key);
      return true;
    });

    if (!matched) {
      throw new BadRequestException(
        link
          ? {
              code: 'EMAIL_LOGIN_LINK_INVALID',
              message:
                'This verification link has expired or was already used. Enter the OTP from your email.',
            }
          : 'That OTP is invalid or expired. Check it or request a new one.',
      );
    }
  }

  private createLink(
    scope: LoginScope,
    email: string,
    request: EmailLoginLinkRequestDto,
    workspace: string,
  ) {
    const production = process.env.NODE_ENV === 'production';
    const configured = [
      this.config.getOrThrow<string>('app.webUrl'),
      ...(production
        ? []
        : (this.config.get<string[]>('app.corsOrigins') ?? [])),
    ];
    const trusted =
      HOOMRI_ORIGINS.has(request.origin) ||
      configured.some((value) => {
        try {
          const { origin, protocol } = new URL(value);
          return (
            origin === request.origin &&
            (protocol === 'https:' || (!production && protocol === 'http:'))
          );
        } catch {
          return false;
        }
      });
    if (!trusted) return null;

    const token = randomBytes(32).toString('hex');
    const url = new URL('/auth/email-link', request.origin);
    url.hash = new URLSearchParams({
      request: request.challenge,
      token,
    }).toString();
    return {
      url: url.toString(),
      digest: this.linkHash(
        scope,
        email,
        workspace,
        request.challenge,
        token,
      ).toString('hex'),
    };
  }

  private matches(stored: string | null, candidate: Buffer) {
    const digest = Buffer.from(stored ?? '', 'hex');
    return (
      digest.length === candidate.length && timingSafeEqual(digest, candidate)
    );
  }

  private linkHash(
    scope: LoginScope,
    email: string,
    workspace: string,
    challenge: string,
    token: string,
  ) {
    return this.digest([
      'email-login-link',
      scope,
      email,
      workspace,
      challenge,
      token,
    ]);
  }

  private digest(parts: unknown[]) {
    return createHmac('sha256', this.config.getOrThrow<string>('jwt.secret'))
      .update(JSON.stringify(parts))
      .digest();
  }
}
