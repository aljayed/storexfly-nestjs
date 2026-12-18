import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, lt } from 'drizzle-orm';
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { DRIZZLE } from '../../database/database.constants';
import type { DrizzleDB } from '../../database/drizzle.types';
import { loginCodes } from '../../database/schema';
import { MailService } from '../mail/mail.service';

type LoginScope = 'account' | 'shop' | 'platform';

const CODE_LIFETIME = 10 * 60_000;
const RESEND_DELAY = 60_000;
const SEND_WINDOW = 60 * 60_000;
const MAX_SENDS = 5;
const MAX_ATTEMPTS = 5;

@Injectable()
export class LoginCodeService {
  private readonly logger = new Logger(LoginCodeService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly config: ConfigService,
    private readonly mail: MailService,
  ) {}

  async send(scope: LoginScope, email: string, eligible = true) {
    if (!this.mail.canDeliver && process.env.NODE_ENV === 'production') {
      throw new ServiceUnavailableException(
        'Email sign-in is temporarily unavailable. Please try again later.',
      );
    }

    const now = new Date();
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const digest = this.digest(scope, email, code).toString('hex');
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
          ? 'Your Hoomri platform console sign-in code'
          : scope === 'shop'
            ? 'Your Hoomri shop console sign-in code'
            : 'Your Hoomri sign-in code';
      try {
        await this.mail.send({
          to: email,
          subject: intro,
          text: `${intro}\n\n${code}\n\nThis code expires in 10 minutes. If you didn’t request it, you can ignore this email.`,
          html: `<p>${intro}</p><p><strong style="font-size:28px;letter-spacing:6px">${code}</strong></p><p>This code expires in 10 minutes. If you didn’t request it, you can ignore this email.</p>`,
        });
      } catch {
        await this.db
          .update(loginCodes)
          .set({ digest: null, sentAt: new Date(0) })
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

  async verify(scope: LoginScope, email: string, code: string, consume = true) {
    const key = and(eq(loginCodes.scope, scope), eq(loginCodes.email, email));
    const matched = await this.db.transaction(async (tx) => {
      const [row] = await tx.select().from(loginCodes).where(key).for('update');
      if (
        !row?.digest ||
        row.expiresAt.getTime() <= Date.now() ||
        row.attempts >= MAX_ATTEMPTS
      )
        return false;

      const valid = timingSafeEqual(
        Buffer.from(row.digest, 'hex'),
        this.digest(scope, email, code),
      );
      await tx
        .update(loginCodes)
        .set({
          attempts: row.attempts + (valid ? 0 : 1),
          ...(valid && consume ? { digest: null } : {}),
        })
        .where(key);
      return valid;
    });
    if (!matched)
      throw new BadRequestException(
        'That code is invalid or expired. Check it or request a new one.',
      );
  }

  private digest(scope: LoginScope, email: string, code: string) {
    return createHmac('sha256', this.config.getOrThrow<string>('jwt.secret'))
      .update(JSON.stringify(['email-login', scope, email, code]))
      .digest();
  }
}
