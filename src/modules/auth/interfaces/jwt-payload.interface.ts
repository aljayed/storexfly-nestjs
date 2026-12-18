import type { SessionScope } from '../../../common/types/principal';
import type { AdminRole } from '../../../database/schema/enums';

/**
 * Claims carried by the account-session JWT - the single login for shopping and
 * selling. (`typ:'seller'` kept for backward compatibility with live tokens.)
 * `scp` narrows what the session may do; absent on tokens minted before scopes
 * existed, which are read as full `account` scope.
 */
export interface SellerJwtPayload {
  sub: string; // account (users) id
  email?: string;
  name: string;
  isAdmin: boolean;
  typ: 'seller';
  sid?: string;
  exp?: number;
  scp?: SessionScope;
}

/** Claims carried by the admin-console JWT (issued post-2FA). */
export interface AdminJwtPayload {
  sub: string; // admin user id
  email: string;
  name: string;
  role: AdminRole;
  shopId: string;
  twoFactorVerified: boolean;
  typ: 'admin';
  sid?: string;
  exp?: number;
  accountId?: string;
}

/**
 * Claims carried by a platform-console session JWT. `sub` is the
 * platform_staff id; `sv` must equal the row's session_version, so bumping
 * it signs the person out everywhere.
 */
export interface PlatformJwtPayload {
  sub: string;
  email: string;
  typ: 'platform';
  sid?: string;
  sv: number;
}

/** Short-lived ticket after email verification, pending an authenticator code. */
export interface PlatformTicketPayload {
  sub: string;
  typ: 'platform-ticket';
  stage: '2fa' | 'enroll';
  secret?: string;
  sv: number;
}

/** Short-lived ticket bridging the credentials and 2FA stages of admin login. */
export interface TwoFactorTicketPayload {
  sub: string; // admin user id
  shopId: string;
  stage: '2fa';
  typ: 'admin-2fa-ticket';
}


/** Validated session claims that can be redeemed once on the shop console. */
export interface SessionTransferClaims {
  seller?: SellerJwtPayload;
  admin?: AdminJwtPayload;
}
