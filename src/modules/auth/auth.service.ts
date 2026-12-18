import {
  BadRequestException,
  ConflictException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import {
  contactComplete,
  type ContactStatus,
} from '../../common/utils/contact-verification.util';
import { isUniqueViolation } from '../../common/utils/postgres-error.util';
import {
  formatDay,
  phoneChangeAllowance,
  recordPhoneChange,
} from '../../common/utils/identity-change.util';
import type { UserRow } from '../../database/schema';
import { BlockedWordsService } from '../blocked-words/blocked-words.service';
import { RiskService } from '../risk/risk.service';
import { UserResponse } from '../users/dto/user.response';
import { UsersService } from '../users/users.service';
import { EmailOtpService } from './email-otp.service';
import type { AccountCodeDto, StartEmailLoginDto } from './dto/email-login.dto';
import { LoginCodeService } from './login-code.service';
import { LoginSessionService } from './login-session.service';
import { OtpService, type PhoneCodeSent } from './otp.service';
import { SessionScopeService } from './session-scope.service';
import { TokenService } from './token.service';

/** OTP scopes for proving contact details on an *existing* account. */
const VERIFY_PHONE_SCOPE = 'account-phone';
const VERIFY_EMAIL_SCOPE = 'account-email';

/**
 * Whether two numbers are the same number. They reach this from different
 * doors in different shapes - "+8801712…" from the verify form, "1712…" off
 * the account row - and a literal comparison would read a re-verification of
 * the number already on file as a change, and spend the allowance on it.
 */
function samePhone(a: string | null | undefined, b: string | null | undefined) {
  const bare = (raw: string | null | undefined) =>
    (raw ?? '').replace(/\D/g, '').replace(/^880/, '').replace(/^0+/, '');
  const left = bare(a);
  return !!left && left === bare(b);
}

export interface AuthResult {
  user: UserResponse;
  token: string;
}

/** Unified account authentication and contact verification. */
@Injectable()
export class AuthService {
  private readonly isProduction = process.env.NODE_ENV === 'production';

  constructor(
    private readonly users: UsersService,
    private readonly tokens: TokenService,
    private readonly otp: OtpService,
    private readonly emailOtp: EmailOtpService,
    private readonly blockedWords: BlockedWordsService,
    private readonly sessionScope: SessionScopeService,
    private readonly loginCodes: LoginCodeService,
    private readonly sessions: LoginSessionService,
    private readonly risk: RiskService,
  ) {}

  startLogin(dto: StartEmailLoginDto) {
    return this.loginCodes.send('account', dto);
  }

  async confirmLogin(
    dto: AccountCodeDto,
    ip?: string,
  ): Promise<AuthResult | { registrationRequired: true }> {
    const existing = await this.users.findByEmail(dto.email);
    const create = !existing && !!dto.name;
    if (create) {
      if (!dto.agreed)
        throw new BadRequestException(
          'Agree to the policies to create your account.',
        );
      await this.blockedWords.assertClean(dto.name!);
    }
    await this.loginCodes.verify('account', dto, {
      consume: !!existing || create,
    });
    if (!existing && !create) return { registrationRequired: true };

    let user: UserRow;
    if (existing) {
      const verified = await this.users.confirmLoginEmail(
        existing.id,
        dto.email,
      );
      if (!verified)
        throw new BadRequestException(
          'This email changed. Request a new code to continue.',
        );
      user = verified;
    } else {
      try {
        user = await this.users.create({
          name: dto.name!,
          email: dto.email,
          emailVerified: true,
          via: 'email',
        });
        void this.risk
          .record('signup', { ip, email: dto.email })
          .catch(() => undefined);
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ConflictException(
            'An account was just created. Request a new code to sign in.',
          );
        }
        throw error;
      }
    }
    const sid = await this.sessions.create('seller', user.id);
    return this.toAuthResult(user, sid);
  }

  async contactStatus(userId: string): Promise<ContactStatus> {
    const user = await this.requireUser(userId);
    return {
      email: user.email ?? undefined,
      emailVerified: user.emailVerified,
      phone: user.phone ?? undefined,
      phoneVerified: user.phoneVerified,
      complete: contactComplete(user),
      phoneChange: phoneChangeAllowance(user.phoneChanges),
    };
  }

  /** Sends a code to a number the signed-in account wants to prove. */
  async startPhoneVerification(
    userId: string,
    phone: string,
  ): Promise<PhoneCodeSent> {
    const user = await this.requireUser(userId);
    const owner = await this.users.findByVerifiedPhone(phone);
    if (owner && owner.id !== user.id) {
      throw new ConflictException(
        'This phone number is already verified on another account',
      );
    }
    // Checked here as well as on confirm, so a spent allowance is answered
    // before an SMS is paid for rather than after the code is typed in.
    this.assertPhoneChangeAllowed(user, phone);
    const issued = await this.otp.issue(phone, VERIFY_PHONE_SCOPE);
    return {
      ok: true,
      retryAfterSeconds: issued.retryAfterSeconds,
      // Never in production, even if SMS is misconfigured there: handing out
      // the code would make the whole check ornamental.
      ...(this.otp.smsEnabled || this.isProduction
        ? {}
        : { devCode: issued.code }),
    };
  }

  /** Confirms the code and stores the number as verified on the account. */
  async confirmPhoneVerification(
    userId: string,
    phone: string,
    code: string,
  ): Promise<UserResponse> {
    const user = await this.requireUser(userId);
    if (!this.otp.verify(phone, code, VERIFY_PHONE_SCOPE)) {
      throw new BadRequestException('Invalid or expired code');
    }
    // Re-check on confirm: another account could have verified the same
    // number between the two calls.
    const owner = await this.users.findByVerifiedPhone(phone);
    if (owner && owner.id !== user.id) {
      throw new ConflictException(
        'This phone number is already verified on another account',
      );
    }
    // The allowance is spent here, not at `start`: sending a code costs
    // nothing about the account, and a code that is never typed in has not
    // changed anything.
    const changing = this.isPhoneChange(user, phone);
    this.assertPhoneChangeAllowed(user, phone);
    return UserResponse.fromRow(
      await this.users.setVerifiedPhone(
        user.id,
        phone,
        changing ? recordPhoneChange(user.phoneChanges) : undefined,
      ),
    );
  }

  /**
   * Whether proving `phone` would move the account off a number it has
   * already proved. Setting the first one is not a change, and re-proving the
   * number already on file is not either - only swapping one verified number
   * for a different one is rationed.
   */
  private isPhoneChange(user: UserRow, phone: string): boolean {
    return user.phoneVerified && !samePhone(user.phone, phone);
  }

  /**
   * Two phone changes per fortnight. A verified number is how a courier
   * reaches the person and how an account is recovered, so a session that can
   * roll it over at will can quietly take the account with it.
   */
  private assertPhoneChangeAllowed(user: UserRow, phone: string): void {
    if (!this.isPhoneChange(user, phone)) return;
    const allowance = phoneChangeAllowance(user.phoneChanges);
    if (allowance.allowed) return;
    throw new ConflictException({
      statusCode: HttpStatus.CONFLICT,
      error: 'PhoneChangeTooSoon',
      nextAllowedAt: allowance.nextAllowedAt,
      message: `A phone number can be changed twice every 14 days. You can change yours again on ${formatDay(allowance.nextAllowedAt)}.`,
    });
  }

  /**
   * Emails a code to an address the signed-in account wants to prove. Used by
   * phone-first accounts (which have no email yet) and by anyone changing the
   * address their shop is opened under.
   */
  async startEmailVerification(
    userId: string,
    email: string,
  ): Promise<{ ok: true; retryAfterSeconds: number }> {
    const user = await this.requireUser(userId);
    const existing = await this.users.findByEmail(email);
    if (existing && existing.id !== user.id) {
      throw new ConflictException('An account with this email already exists');
    }
    const dispatch = await this.emailOtp.start<{
      userId: string;
      email: string;
    }>(
      VERIFY_EMAIL_SCOPE,
      email,
      { userId: user.id, email },
      {
        subject: 'Verify your email',
        heading: 'Verify your email',
        intro: 'Use this code to confirm your email on Hoomri:',
      },
    );
    return { ok: true, retryAfterSeconds: dispatch.retryAfterSeconds };
  }

  async confirmEmailVerification(
    userId: string,
    email: string,
    code: string,
  ): Promise<UserResponse> {
    const user = await this.requireUser(userId);
    const pending = this.emailOtp.verify<{ userId: string; email: string }>(
      VERIFY_EMAIL_SCOPE,
      email,
      code,
    );
    // The code is bound to the account that requested it - a code emailed to
    // one seller can't be pasted into another's session.
    if (!pending || pending.userId !== user.id) {
      throw new BadRequestException('Invalid or expired code');
    }
    const existing = await this.users.findByEmail(pending.email);
    if (existing && existing.id !== user.id) {
      throw new ConflictException('An account with this email already exists');
    }
    return UserResponse.fromRow(
      await this.users.setVerifiedEmail(user.id, pending.email),
    );
  }

  private async requireUser(userId: string): Promise<UserRow> {
    const user = await this.users.findById(userId);
    if (!user) {
      throw new UnauthorizedException('Account no longer exists');
    }
    return user;
  }

  async me(userId: string): Promise<UserResponse> {
    const user = await this.users.findById(userId);
    if (!user) {
      throw new UnauthorizedException('Account no longer exists');
    }
    return UserResponse.fromRow(user);
  }

  private async toAuthResult(user: UserRow, sid?: string): Promise<AuthResult> {
    const token = await this.tokens.signSellerToken(
      {
        sub: user.id,
        sid,
        email: user.email ?? undefined,
        name: user.name,
        isAdmin: user.isAdmin,
      },
      await this.sessionScope.resolve(user),
    );
    return { user: UserResponse.fromRow(user), token };
  }

  /**
   * Re-mint the caller's session at the scope their account now deserves.
   * Called by the client straight after a contact detail is verified, so
   * proving an email or phone lifts a checkout-created storefront session to a
   * full account session without making the shopper sign out and back in.
   */
  async refreshSession(userId: string, sid?: string): Promise<AuthResult> {
    return this.toAuthResult(await this.requireUser(userId), sid);
  }
}
