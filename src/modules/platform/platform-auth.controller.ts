import {
  Body,
  Controller,
  Get,
  Header,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { PlatformAnyStaff } from '../../common/decorators/platform-area.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { PlatformJwtAuthGuard } from '../../common/guards/platform-jwt-auth.guard';
import type { PlatformPrincipal } from '../../common/types/principal';
import { EmailCodeDto, StartEmailLoginDto } from '../auth/dto/email-login.dto';
import { LoginSessionService } from '../auth/login-session.service';
import { PlatformCodeDto } from './dto/platform-login.dto';
import { PlatformAuthService } from './platform-auth.service';

@ApiTags('platform-admin')
@Controller('platform/auth')
export class PlatformAuthController {
  constructor(
    private readonly auth: PlatformAuthService,
    private readonly sessions: LoginSessionService,
  ) {}

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('login/start')
  start(@Body() dto: StartEmailLoginDto) {
    return this.auth.startLogin(dto);
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Header('Cache-Control', 'no-store')
  @Post('login/confirm')
  @ApiOperation({ summary: 'Platform console: verify an email sign-in code' })
  login(@Body() dto: EmailCodeDto, @Req() req: Request) {
    return this.auth.login(dto, req);
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Header('Cache-Control', 'no-store')
  @Post('code')
  @ApiOperation({ summary: 'Platform console: step 2, authenticator code' })
  code(@Body() dto: PlatformCodeDto, @Req() req: Request) {
    return this.auth.verifyCode(dto, req);
  }

  @Public()
  @UseGuards(PlatformJwtAuthGuard)
  @PlatformAnyStaff()
  @ApiBearerAuth()
  @Get('me')
  @ApiOperation({
    summary: 'Platform console: who is signed in, and their access',
  })
  me(@CurrentUser() user: PlatformPrincipal) {
    return this.auth.profile(user.id);
  }

  @Public()
  @UseGuards(PlatformJwtAuthGuard)
  @PlatformAnyStaff()
  @ApiBearerAuth()
  @Post('logout')
  logout(@CurrentUser() user: PlatformPrincipal) {
    return this.sessions.revoke(user.sessionId);
  }

  @Public()
  @UseGuards(PlatformJwtAuthGuard)
  @PlatformAnyStaff()
  @ApiBearerAuth()
  @Post('sign-out-everywhere')
  @ApiOperation({ summary: 'Platform console: end all my sessions' })
  signOutEverywhere(@CurrentUser() user: PlatformPrincipal) {
    return this.auth.signOutEverywhere(user.id);
  }
}
