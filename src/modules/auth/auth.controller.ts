import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { StorefrontSession } from '../../common/decorators/storefront-session.decorator';
import type { SellerPrincipal } from '../../common/types/principal';
import { UserResponse } from '../users/dto/user.response';
import { AuthService } from './auth.service';
import { AccountCodeDto, StartEmailLoginDto } from './dto/email-login.dto';
import {
  VerifyEmailConfirmDto,
  VerifyEmailStartDto,
  VerifyPhoneConfirmDto,
  VerifyPhoneStartDto,
} from './dto/verify-contact.dto';
import {
  CreateSessionTransferDto,
  RedeemSessionTransferDto,
} from './dto/session-transfer.dto';
import { SessionTransferService } from './session-transfer.service';
import { LoginSessionService } from './login-session.service';

// Every route here is the account acting on itself - signing in, proving a
// contact detail, reading or ending its own session - so a storefront-scoped
// session is welcome throughout. Proving an email or phone here is also the
// only way such a session is ever upgraded (see `session/refresh` below).
@StorefrontSession()
@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly sessions: LoginSessionService,
    private readonly transfers: SessionTransferService,
  ) {}

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('login/start')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Send a one-time email sign-in code' })
  start(@Body() dto: StartEmailLoginDto) {
    return this.auth.startLogin(dto);
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Header('Cache-Control', 'no-store')
  @Post('login/confirm')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Verify an email code and sign in or create an account',
  })
  confirm(@Body() dto: AccountCodeDto, @Req() request: Request) {
    return this.auth.confirmLogin(dto, request.ip);
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Header('Cache-Control', 'no-store')
  @Post('session/transfer')
  @HttpCode(HttpStatus.OK)
  transfer(@Body() dto: CreateSessionTransferDto) {
    return this.transfers.create(dto.sellerToken, dto.adminToken);
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Header('Cache-Control', 'no-store')
  @Post('session/transfer/redeem')
  @HttpCode(HttpStatus.OK)
  redeemTransfer(@Body() dto: RedeemSessionTransferDto) {
    return this.transfers.redeem(dto.code);
  }

  // ── Contact verification (required before creating a shop) ──
  @ApiBearerAuth()
  @Get('verify/status')
  @ApiOperation({
    summary:
      'Which contact details the account has verified (shop-creation gate)',
  })
  verifyStatus(@CurrentUser() user: SellerPrincipal) {
    return this.auth.contactStatus(user.id);
  }

  @ApiBearerAuth()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('verify/phone/start')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Send an OTP to a phone number the signed-in account wants to verify',
  })
  verifyPhoneStart(
    @CurrentUser() user: SellerPrincipal,
    @Body() dto: VerifyPhoneStartDto,
  ) {
    return this.auth.startPhoneVerification(user.id, dto.phone);
  }

  @ApiBearerAuth()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('verify/phone/confirm')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Confirm the phone OTP and mark the number verified',
  })
  @ApiOkResponse({ type: UserResponse })
  verifyPhoneConfirm(
    @CurrentUser() user: SellerPrincipal,
    @Body() dto: VerifyPhoneConfirmDto,
  ) {
    return this.auth.confirmPhoneVerification(user.id, dto.phone, dto.code);
  }

  @ApiBearerAuth()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('verify/email/start')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Email an OTP to an address the signed-in account wants to verify',
  })
  verifyEmailStart(
    @CurrentUser() user: SellerPrincipal,
    @Body() dto: VerifyEmailStartDto,
  ) {
    return this.auth.startEmailVerification(user.id, dto.email);
  }

  @ApiBearerAuth()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('verify/email/confirm')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Confirm the emailed OTP and mark the email verified',
  })
  @ApiOkResponse({ type: UserResponse })
  verifyEmailConfirm(
    @CurrentUser() user: SellerPrincipal,
    @Body() dto: VerifyEmailConfirmDto,
  ) {
    return this.auth.confirmEmailVerification(user.id, dto.email, dto.code);
  }

  /**
   * Re-mint the caller's session at the scope their account now deserves. The
   * client calls it right after verifying an email or phone number, so a
   * shopper who created their account at checkout and later opens a shop is
   * upgraded in place instead of being bounced to a sign-out/sign-in.
   */
  @ApiBearerAuth()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Header('Cache-Control', 'no-store')
  @Post('session/refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Re-issue the account token at its current scope' })
  refreshSession(@CurrentUser() user: SellerPrincipal) {
    return this.auth.refreshSession(user.id, user.sessionId);
  }

  @ApiBearerAuth()
  @Get('me')
  @ApiOperation({ summary: 'Hydrate the current seller principal' })
  @ApiOkResponse({ type: UserResponse })
  me(@CurrentUser() user: SellerPrincipal) {
    return this.auth.me(user.id);
  }

  @ApiBearerAuth()
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'End the current browser session' })
  logout(@CurrentUser() user: SellerPrincipal) {
    return this.sessions.revoke(user.sessionId);
  }
}
