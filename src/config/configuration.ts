import { registerAs } from '@nestjs/config';

/**
 * Namespaced, typed config slices. Inject with `ConfigService` and the token,
 * e.g. `config.get('jwt', { infer: true })`, so call sites stay decoupled from
 * raw env-var names.
 */

export const appConfig = registerAs('app', () => {
  const corsOrigins = (process.env.CORS_ORIGINS ?? 'http://localhost:5173')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  return {
    env: process.env.NODE_ENV ?? 'development',
    port: parseInt(process.env.PORT ?? '3000', 10),
    bindHost: process.env.STOREXFLY_BIND_HOST,
    apiPrefix: process.env.API_PREFIX ?? 'api',
    corsOrigins,
    // Public origin of the Vue app - used to build links emailed to users
    // (e.g. the password-reset page). Defaults to the first CORS origin.
    webUrl:
      process.env.PUBLIC_WEB_URL ?? corsOrigins[0] ?? 'http://localhost:5173',
    // Public origin of this API - bKash needs an absolute callback URL that
    // its servers redirect the buyer's browser to.
    apiUrl: process.env.PUBLIC_API_URL ?? 'http://localhost:3000',
  };
});

export const databaseConfig = registerAs('database', () => ({
  url: process.env.DATABASE_URL as string,
}));

export const jwtConfig = registerAs('jwt', () => ({
  secret: process.env.JWT_SECRET as string,
  expiresIn: process.env.JWT_EXPIRES_IN ?? '7d',
}));

export const adminAuthConfig = registerAs('adminAuth', () => ({
  jwtSecret: process.env.ADMIN_JWT_SECRET as string,
  jwtExpiresIn: process.env.ADMIN_JWT_EXPIRES_IN ?? '12h',
  ticketSecret: process.env.ADMIN_2FA_TICKET_SECRET as string,
  ticketExpiresIn: process.env.ADMIN_2FA_TICKET_EXPIRES_IN ?? '5m',
}));

// Platform-admin console (hoomri.com/platform-admin). A single operator
// identity whose credentials come from the environment - no DB row, so the
// console works even on an empty database. Use a strong unique password and
// secret in production.
export const platformAdminConfig = registerAs('platformAdmin', () => ({
  email: (process.env.PLATFORM_ADMIN_EMAIL ?? '').toLowerCase(),
  password: process.env.PLATFORM_ADMIN_PASSWORD as string,
  jwtSecret: process.env.PLATFORM_JWT_SECRET as string,
  jwtExpiresIn: process.env.PLATFORM_JWT_EXPIRES_IN ?? '12h',
}));

export const googleConfig = registerAs('google', () => ({
  clientId: process.env.GOOGLE_CLIENT_ID ?? '',
  clientSecret: process.env.GOOGLE_CLIENT_SECRET ?? '',
  callbackUrl:
    process.env.GOOGLE_CALLBACK_URL ??
    'http://localhost:3000/api/auth/google/callback',
  successRedirect:
    process.env.OAUTH_SUCCESS_REDIRECT ?? 'http://localhost:5173/auth/callback',
  get enabled() {
    return Boolean(this.clientId && this.clientSecret);
  },
}));

// Outbound email (SMTP via nodemailer). When host/user/pass are unset the
// MailService falls back to logging the message in non-production, so the
// password-reset flow is testable without a real mail gateway.
export const mailConfig = registerAs('mail', () => ({
  host: process.env.MAIL_HOST ?? '',
  port: parseInt(process.env.MAIL_PORT ?? '587', 10),
  secure: (process.env.MAIL_SECURE ?? 'false') === 'true',
  user: process.env.MAIL_USER ?? '',
  pass: process.env.MAIL_PASS ?? '',
  from: process.env.MAIL_FROM ?? 'Storexfly <no-reply@storexfly.com>',
  // ── Staff mailbox management (platform-admin console) ───────────
  // The mailserver's flat account file, bind-mounted into this container.
  // Unset (the normal case in development) means the console reports mailbox
  // management as unavailable rather than failing every call.
  accountsFile: process.env.MAIL_ACCOUNTS_FILE ?? '',
  // The one domain the console may create staff mailboxes on. Defaults to
  // whatever MAIL_FROM sends as, which is always the platform's own domain.
  domain:
    process.env.MAIL_DOMAIN ??
    /<?([^<>@\s]+)@([^<>\s]+?)>?$/.exec(process.env.MAIL_FROM ?? '')?.[2] ??
    '',
  get enabled() {
    return Boolean(this.host && this.user && this.pass);
  },
}));

// Outbound SMS (MiMSMS, https://apidoc.mimsms.com). Carries the phone OTPs.
// Leave the credentials blank to disable real sending - SmsService then logs
// the message in non-production and OtpService hands the code back in the
// response, so the verification flows stay testable without a gateway.
export const smsConfig = registerAs('sms', () => ({
  baseUrl: process.env.SMS_BASE_URL ?? 'https://api.mimsms.com/api',
  apiKey: process.env.SMS_API_KEY ?? '',
  userName: process.env.SMS_USERNAME ?? '',
  // Approved sender ID (a numeric shortcode, or a masking name).
  senderName: process.env.SMS_SENDER_NAME ?? '',
  timeoutMs: parseInt(process.env.SMS_TIMEOUT_MS ?? '10000', 10),
  /**
   * Holds the gateway off while keeping the credentials on file, so a machine
   * that cannot reach MiMSMS - a laptop whose IP is not whitelisted, most of
   * them - can still walk the phone flows end to end. The code comes back in
   * the response and goes to the log, exactly as it does when SMS_* is unset.
   *
   * Ignored outright in production. It is a testing switch, and a deployment
   * that picked it up by accident would silently stop texting anyone while
   * handing out live codes over the wire.
   */
  devMode:
    process.env.SMS_DEV_MODE === 'true' &&
    process.env.NODE_ENV !== 'production',
  get enabled() {
    if (this.devMode) return false;
    return Boolean(this.apiKey && this.userName && this.senderName);
  },
}));

// The live face check an account passes before opening a shop (modules/face).
// FACE_TEMPLATE_KEY rotates every stored face vector: keep it secret, stable
// and backed up apart from the database - lose or change it and every
// registered face stops being comparable (the check then turns itself off).
// Without it, or without the model files, the check reports itself
// unavailable and nobody can open a shop.
//
// The thresholds are cosine similarities, not percentages, and are starting
// points rather than measured operating points (see modules/face/README.md).
const faceNumber = (name: string, fallback: number): number => {
  const n = Number(process.env[name]);
  return process.env[name] && Number.isFinite(n) ? n : fallback;
};
export const faceConfig = registerAs('face', () => ({
  modelsDir: process.env.FACE_MODELS_DIR ?? 'models',
  manifest: process.env.FACE_MODELS_MANIFEST ?? 'face-models.json',
  templateKey: /^[0-9a-f]{32,}$/i.test(process.env.FACE_TEMPLATE_KEY ?? '')
    ? (process.env.FACE_TEMPLATE_KEY as string)
    : '',
  /** Passive anti-spoof: below this a frontal frame is not a live face. */
  livenessMin: faceNumber('FACE_LIVENESS_MIN', 0.5),
  /** Every frontal frame must stay this close to the session's first one. */
  consistencyMin: faceNumber('FACE_CONSISTENCY_MIN', 0.45),
  /** At or above: close to another account - held for a person to look at. */
  reviewMin: faceNumber('FACE_REVIEW_MIN', 0.45),
  /** At or above: the same face as another account - refused. */
  duplicateMin: faceNumber('FACE_DUPLICATE_MIN', 0.55),
  // A testing switch for machines without a camera. Never in production.
  devBypass:
    process.env.FACE_DEV_BYPASS === 'true' &&
    process.env.NODE_ENV !== 'production',
}));

export const throttleConfig = registerAs('throttle', () => ({
  ttl: parseInt(process.env.THROTTLE_TTL ?? '60000', 10),
  limit: parseInt(process.env.THROTTLE_LIMIT ?? '120', 10),
}));

// Cloudflare R2 object storage for user-uploaded media - product photos, shop
// banners, review images, brand logos - plus private chat attachments.
//
// Two buckets: the public one is attached to a custom domain
// (MEDIA_PUBLIC_URL, e.g. https://cdn.hoomri.com) and browsers read it
// straight from Cloudflare's edge; the private one has no public access and is
// read only through routes that check the caller. When unset, StorageService
// stays in passthrough mode and images fall back to inline data URLs.
export const storageConfig = registerAs('storage', () => {
  const accountId = process.env.R2_ACCOUNT_ID ?? '';
  // R2_ENDPOINT overrides the account endpoint, e.g. for a local MinIO.
  const endpoint =
    process.env.R2_ENDPOINT ||
    (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '');
  const cfg = {
    endpoint,
    accessKeyId: process.env.R2_ACCESS_KEY_ID ?? '',
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY ?? '',
    publicBucket: process.env.R2_PUBLIC_BUCKET ?? '',
    privateBucket: process.env.R2_PRIVATE_BUCKET ?? '',
    publicUrl: (process.env.MEDIA_PUBLIC_URL ?? '').replace(/\/+$/, ''),
  };
  return { ...cfg, enabled: Object.values(cfg).every(Boolean) };
});

export const configurations = [
  appConfig,
  databaseConfig,
  jwtConfig,
  adminAuthConfig,
  platformAdminConfig,
  googleConfig,
  mailConfig,
  smsConfig,
  throttleConfig,
  storageConfig,
  faceConfig,
];
