import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { BlockedWordsModule } from '../blocked-words/blocked-words.module';
import { MailModule } from '../mail/mail.module';
import { ShopsModule } from '../shops/shops.module';
import { SmsModule } from '../sms/sms.module';
import { UsersModule } from '../users/users.module';
import { AdminAuthController } from './admin-auth.controller';
import { AdminAuthService } from './admin-auth.service';
import { AdminUsersService } from './admin-users.service';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { EmailOtpService } from './email-otp.service';
import { OtpService } from './otp.service';
import { LoginCodeService } from './login-code.service';
import { LoginSessionService } from './login-session.service';
import { SessionTransferService } from './session-transfer.service';
import { SessionScopeService } from './session-scope.service';
import { TokenService } from './token.service';
import { AdminJwtStrategy } from './strategies/admin-jwt.strategy';
import { JwtStrategy } from './strategies/jwt.strategy';
import { PlatformJwtStrategy } from './strategies/platform-jwt.strategy';

@Module({
  imports: [
    PassportModule,
    // Secrets/lifetimes are applied per-token in TokenService, so register empty.
    JwtModule.register({}),
    UsersModule,
    ShopsModule,
    MailModule,
    SmsModule,
    BlockedWordsModule,
  ],
  controllers: [AuthController, AdminAuthController],
  providers: [
    AuthService,
    AdminAuthService,
    AdminUsersService,
    TokenService,
    OtpService,
    EmailOtpService,
    LoginCodeService,
    LoginSessionService,
    SessionScopeService,
    SessionTransferService,
    JwtStrategy,
    AdminJwtStrategy,
    PlatformJwtStrategy,
  ],
  exports: [
    LoginCodeService,
    LoginSessionService,
    JwtStrategy,
    AdminJwtStrategy,
    PlatformJwtStrategy,
    AdminUsersService,
    TokenService,
    EmailOtpService,
    OtpService,
    SessionScopeService,
  ],
})
export class AuthModule {}
