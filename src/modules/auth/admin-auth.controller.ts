import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { permissionsForRole } from '../../common/auth/admin-permissions';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { AdminJwtAuthGuard } from '../../common/guards/admin-jwt-auth.guard';
import type {
  AdminPrincipal,
  SellerPrincipal,
} from '../../common/types/principal';
import { AdminAuthService } from './admin-auth.service';
import {
  AdminEmailCodeDto,
  AdminLoginDto,
  AdminSessionDto,
  AdminTwoFactorDto,
} from './dto/admin-login.dto';
import { LoginSessionService } from './login-session.service';

@ApiTags('admin-auth')
@Controller('auth/admin')
export class AdminAuthController {
  constructor(
    private readonly adminAuth: AdminAuthService,
    private readonly sessions: LoginSessionService,
  ) {}

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('login/start')
  @HttpCode(HttpStatus.OK)
  start(@Body() dto: AdminLoginDto) {
    return this.adminAuth.startLogin(dto);
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Header('Cache-Control', 'no-store')
  @Post('login/confirm')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify a shop email sign-in code' })
  login(@Body() dto: AdminEmailCodeDto) {
    return this.adminAuth.login(dto);
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Header('Cache-Control', 'no-store')
  @Post('2fa')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Admin login stage 2 - verify TOTP → console JWT' })
  verify(@Body() dto: AdminTwoFactorDto) {
    return this.adminAuth.verifyTwoFactor(dto);
  }

  // `@Public()` exempts the route from the global seller JwtAuthGuard, which
  // would otherwise verify the admin token against the seller secret and 401.
  // The route-level AdminJwtAuthGuard still enforces a valid, 2FA-verified admin
  // token - see the same pairing on the admin-scoped shop controllers.
  @Public()
  @ApiBearerAuth()
  @UseGuards(AdminJwtAuthGuard)
  @Get('me')
  @ApiOperation({ summary: 'Hydrate the current admin principal' })
  me(@CurrentUser() admin: AdminPrincipal) {
    return { ...admin, permissions: permissionsForRole(admin.role) };
  }

  @Public()
  @ApiBearerAuth()
  @UseGuards(AdminJwtAuthGuard)
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  logout(@CurrentUser() admin: AdminPrincipal) {
    return this.sessions.revoke(admin.sessionId);
  }

  /**
   * Elevate an authenticated seller session to an admin session, or switch the
   * active shop of an existing one. Optional `shopId` selects which owned shop
   * to open (defaults to the most recent).
   */
  @ApiBearerAuth()
  @Header('Cache-Control', 'no-store')
  @Post('session')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Auto-elevate / switch shop → admin JWT (no 2FA)' })
  session(
    @CurrentUser() seller: SellerPrincipal,
    @Body() body: AdminSessionDto,
  ) {
    return this.adminAuth.sellerSession(
      seller.id,
      seller.email ?? '',
      seller.name,
      body?.shopId,
      seller.sessionId,
    );
  }
}
