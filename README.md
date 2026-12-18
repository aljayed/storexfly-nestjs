# Hoomri Backend - NestJS API

Enterprise-grade backend for the Hoomri social-SME multi-shop commerce platform.

## Stack

| Layer | Choice |
|---|---|
| Framework | NestJS 11 |
| Database | PostgreSQL 16 (Docker) |
| ORM | Drizzle ORM + drizzle-kit migrations |
| Auth | Email one-time codes · revocable JWT sessions · otplib TOTP for console 2FA |
| Validation | class-validator + class-transformer (global ValidationPipe) |
| Docs | Swagger / OpenAPI at `/api/docs` |
| Security | helmet · @nestjs/throttler · CORS · shop-scope tenant isolation |

## Quick start

```bash
# 1. Copy env
cp .env.example .env          # secrets auto-generated on first copy

# 2. Start Postgres
pnpm db:up                    # docker compose up -d postgres

# 3. Migrate
pnpm db:migrate

# 4. Seed (Mango Shop demo dataset)
pnpm db:seed

# 5. Run dev server
pnpm start:dev
```

API: `http://localhost:3000/api`
Swagger: `http://localhost:3000/api/docs`

## Email sign-in

Use the seeded account `maya@mango-shop.com` to sign in locally. For direct shop console access, use workspace `mango-shop` and the authenticator secret printed by `pnpm db:seed`. When SMTP is unset in development, the API logs the sign-in email.

A sign-in email includes a six-digit OTP and, on trusted origins, a verification button. The link works for ten minutes in the browser that requested it. The OTP works as a fallback from a different browser. Using either credential to sign in consumes both. New accounts still require a name and policy agreement, and consoles keep their existing authenticator checks.

For deployment, apply migrations through `0124_email_login_links` and configure `MAIL_HOST`, `MAIL_PORT`, `MAIL_USER`, `MAIL_PASS`, and `MAIL_FROM`. Set `MAIL_SECURE` to match the SMTP transport. The `PLATFORM_ADMIN_EMAIL` inbox must be accessible to the platform owner. Existing accounts use their current email and retain their account ID, orders, and shops. Sessions issued after a verified email code persist in browser site data and can be revoked on sign-out.

## Project structure

```
src/
├── config/
│   ├── configuration.ts        # namespaced @nestjs/config slices
│   └── env.validation.ts       # boot-time env validation (class-validator)
├── database/
│   ├── schema/                 # Drizzle table + enum definitions
│   │   ├── enums.ts            # all pg enums + derived TS union types
│   │   ├── users.schema.ts
│   │   ├── shops.schema.ts
│   │   ├── admin-users.schema.ts
│   │   ├── products.schema.ts
│   │   ├── reviews.schema.ts
│   │   ├── customers.schema.ts
│   │   ├── orders.schema.ts    # orders + order_items
│   │   └── index.ts            # barrel (imported by drizzle-kit + provider)
│   ├── migrations/             # generated SQL migrations
│   ├── database.module.ts      # Global Drizzle provider (DRIZZLE token)
│   ├── drizzle.types.ts        # DrizzleDB / DrizzleTx / DbExecutor types
│   ├── migrate.ts              # pnpm db:migrate runner
│   └── seed.ts                 # pnpm db:seed (Mango Shop demo data)
├── common/
│   ├── constants/brand-swatches.ts   # 6 per-shop color swatches
│   ├── decorators/             # @Public, @CurrentUser, @Roles
│   ├── filters/                # AllExceptionsFilter (uniform JSON envelope)
│   ├── guards/                 # JwtAuthGuard, AdminJwtAuthGuard, RolesGuard, ShopScopeGuard
│   ├── interceptors/           # LoggingInterceptor
│   ├── types/principal.ts      # SellerPrincipal | AdminPrincipal
│   ├── dto/pagination-query.dto.ts
│   └── utils/                  # money (cents<->dollars), slug (handleize)
└── modules/
    ├── auth/                   # Account and console email sign-in, contact verification, 2FA
    ├── users/                  # UsersService (platform accounts)
    ├── shops/                  # Storefront CRUD + handle-availability check
    ├── products/               # Catalog + admin items; reviews on product detail
    ├── orders/                 # Inline checkout (transaction) + admin pipeline
    ├── customers/              # Lifetime aggregation, segmentation (VIP/Repeat/New)
    ├── reports/                # Dashboard KPIs, 12-mo revenue series, repeat-buyer report, CSV export
    └── health/                 # /api/health liveness probe
```

## API reference

### Auth - `/api/auth`

| Method | Path | Notes |
|---|---|---|
| POST | `/auth/login/start` | Send a sign-in code to an email address |
| POST | `/auth/login/confirm` | Sign in with a code or finish sign-up with a name and policy agreement |
| GET | `/auth/verify/status` | Which contact details are verified (Bearer) |
| POST | `/auth/verify/phone/start` | OTP to a number the account wants to verify (Bearer) |
| POST | `/auth/verify/phone/confirm` | Confirm the code → phone marked verified |
| POST | `/auth/verify/email/start` | Emailed OTP for an address the account wants to verify |
| POST | `/auth/verify/email/confirm` | Confirm the code → email marked verified |
| GET | `/auth/me` | Hydrate seller principal (Bearer) |
| POST | `/auth/logout` | Revoke the current browser session |
| POST | `/auth/admin/login/start` | Send a shop console sign-in code |
| POST | `/auth/admin/login/confirm` | Verify the code for the requested workspace |
| POST | `/platform/auth/login/start` | Send a platform console sign-in code |
| POST | `/platform/auth/login/confirm` | Verify the email code and start the authenticator step |
| POST | `/auth/admin/2fa` | Admin stage 2 TOTP → admin-scoped JWT |

### Shops

| Method | Path | Auth |
|---|---|---|
| GET | `/shops/check-handle?handle=` | Public |
| POST | `/shops` | Seller JWT - needs a verified email **and** phone (403 `ContactVerificationRequired` otherwise). `plan: 'free'` is accepted only for the seller's first shop; every later shop needs a paid credit (402) |
| GET | `/shops/mine` | Seller JWT |
| GET | `/shops/:handle` | Public (storefront + featured products) |
| PATCH | `/shops/:id` | Seller JWT (owner only) |

### Products

| Method | Path | Auth |
|---|---|---|
| GET | `/shops/:handle/products?cat=` | Public |
| GET | `/shops/:handle/products/:slug` | Public (+ reviews + rating distribution) |
| GET | `/shops/:shopId/items` | Admin JWT |
| POST | `/shops/:shopId/products` | Admin JWT |
| PATCH | `/shops/:shopId/products/:id` | Admin JWT |
| DELETE | `/shops/:shopId/products/:id` | Admin JWT |

### Orders

| Method | Path | Auth |
|---|---|---|
| POST | `/checkout` | Public (buyer) |
| GET | `/shops/:shopId/orders?status=&channel=` | Admin JWT |
| GET | `/shops/:shopId/orders/:id` | Admin JWT |
| PATCH | `/shops/:shopId/orders/:id/status` | Admin JWT |
| POST | `/shops/:shopId/orders/:id/refund` | Admin JWT |

### Customers + Reports

| Method | Path | Auth |
|---|---|---|
| GET | `/shops/:shopId/customers?segment=` | Admin JWT |
| GET | `/shops/:shopId/customers/:id` | Admin JWT (+ order history) |
| GET | `/shops/:shopId/dashboard` | Admin JWT |
| GET | `/shops/:shopId/reports/repeat-buyers` | Admin JWT |
| GET | `/shops/:shopId/reports/export` | Admin JWT (CSV download) |

## Security design

- **Two separate JWT secrets** - seller tokens and admin tokens share no signing key.
- **2FA ticket** - a third, short-lived (5 min) JWT bridges admin credential and TOTP stages. The full admin-scoped JWT is only issued after TOTP verification.
- **`@Public()` decorator** - globally registered `JwtAuthGuard` skips public routes, so storefront/product/checkout endpoints need no token.
- **`ShopScopeGuard`** - admin routes with a `:shopId` param assert it matches the shop embedded in the JWT, preventing cross-tenant access.
- **Server-side money** - all totals (incl. COD fee) computed server-side; never trusted from the client.
- **Server-side segmentation** - `VIP / Repeat / New` derived from lifetime order count and spend.

## Scripts

```bash
pnpm start:dev        # watch mode
pnpm build            # nest build -> dist/
pnpm start:prod       # node dist/src/main.js
pnpm db:up            # docker compose up -d postgres
pnpm db:down          # docker compose down
pnpm db:generate      # drizzle-kit generate (after schema changes)
pnpm db:migrate       # apply pending migrations
pnpm db:push          # push schema directly (dev only)
pnpm db:studio        # Drizzle Studio browser UI
pnpm db:seed          # seed Mango Shop demo data
pnpm test             # jest unit tests
pnpm test:e2e         # e2e tests
```

## Environment

Copy `.env.example` → `.env` and fill in:

- `DATABASE_URL` - Postgres connection string
- `JWT_SECRET` / `ADMIN_JWT_SECRET` / `ADMIN_2FA_TICKET_SECRET` - strong random values
- `CORS_ORIGINS` - comma-separated Vue app origins

## Retail, reseller, and wholesale commerce

Migration `0107_commerce_channels.sql` adds product selling policies, reseller offers, quote negotiation, trade support cases, and order attribution. Apply with `pnpm db:migrate` before releasing the API, AI search service, and frontend together. Existing products and orders default to retail.

- `/market?mode=retail|reseller|wholesale` uses the same catalog and inventory. Sellers configure channels, supply prices, MOQ, and decreasing quantity tiers in the product editor. MOQ and tiers apply to each variant separately.
- `/admin/commerce` imports supplier products as linked reseller offers. Prices and availability come from the supplier; the reseller owns the selling price and share link. Customer checkout creates a supplier fulfillment order with immutable reseller attribution and margin. Reseller offers use full gateway payment, so the platform can allocate supplier revenue and reseller margin through the existing settlement process after delivery. Customer invoices, labels, order history, and notifications use the reseller brand. Never include supplier cost documents in the customer parcel.
- `/account/trade` manages bulk and sample RFQs, negotiation messages, accepted quotes, trade orders, and disputes. Accepted quotes bind buyer, product, quantity, variant, final unit price, and expiry, and can create only one order. Samples use supplier-approved quotes to buy one unit without bypassing normal wholesale MOQ on ordinary orders.
- Suppliers answer requests in `/admin/commerce`. Support cases hold unpaid settlement while open. Supplier proposals require buyer acceptance; rejected proposals escalate to `/platform-admin/trade-cases` for operator review. Closing a case records the outcome; actual refunds use the existing order refund action.

Commerce APIs live under `/api/commerce`, `/api/shops/:shopId/trade`, `/api/buyer/trade`, and `/api/platform/trade`. Supplier costs are excluded from anonymous product and discovery responses. Stock deductions, cancellation restocks, gateway callbacks, delivery deadlines, and refunds reuse the existing order pipeline.

Validate with `pnpm test --runInBand` and `pnpm build`; run the AI service tests and frontend production build as well. This does not configure live payment/courier credentials or apply a migration to a production database.

## Fees and monthly payouts

Apply migrations `0115`–`0117` before starting this API version. Retail sales carry a 4.5% service fee including processing. Wholesale and reseller sales have no platform commission; wholesale online receipts carry 4.5% processing, while reseller margins are paid in full. Reseller payment links are disabled.

Payouts cover the previous calendar month's eligible receipts and are sent on the 1st–7th, with a ৳2,000 net minimum. Smaller balances carry forward. The November 2026 transition preserves earlier paid cycles and covers November 15–30 in December. Combined transfers keep their per-cycle snapshots and balance deductions; reversing the primary transfer reverses the group atomically.

`node scripts/test-fee-postgres.cjs` runs the migrations and payout/undo/concurrency checks against a temporary local PostgreSQL cluster. Set `PG_BIN` to the folder containing `initdb` and `pg_ctl`. It never reads application database credentials.

The production entrypoint is versioned at `scripts/deploy.sh` and installed on the server as `/opt/storexfly/deploy.sh`. It serializes backend/frontend deployments, backs up PostgreSQL, and runs migrations in a one-off container **before** restarting the API. GitHub deployments continue to call the server entrypoint.

## CarryBee courier

CarryBee is the only supported courier for booking, pickup stores, location lookups and tracking. Apply migration `0118_carrybee_only.sql` with this release: it removes retired courier credentials and pickup stores, and the unused per-shop credential table. Historical order consignments and settlement records remain intact; archived providers cannot be refreshed through CarryBee. If CarryBee is disabled or incomplete, the migration releases the platform courier requirement without enabling an account automatically.

Run `node scripts/test-carrybee-migration.cjs` to verify the upgrade against temporary PostgreSQL, including preservation of historical records. It accepts `PG_BIN` and never uses application database credentials.

CarryBee callbacks accept the saved secret in `X-Carrybee-Webhook-Signature` (documented on Webhook Events) or the existing `X-CB-Webhook-Integration-Header`. If both are supplied, both must match. Created/updated events supply `delivery_fee` and `cod_fee`; pickup and later events query order details for missing charges. Fee changes are saved even when the courier status stays the same. Events are acknowledged after durable storage, and failed charge lookups remain pending for the existing retry sweep. Courier charges are stored separately from the buyer's order total and checkout delivery charge. The event examples do not establish when measured-weight pricing becomes final, so later events continue to reconcile charges.

## Platform payment settings

Apply migration `0122_courier_settlement_charges.sql` before running this version. CarryBee COD collected on Hoomri's account is included in payouts with 4.5% processing; prepaid and courier-COD orders deduct the latest stored courier delivery charge once per parcel. Supplier charges never reduce the reseller's earned margin. B2B seller-arranged COD remains free. Missing courier charges block payout recording. Paid cycles and individual transfer receipts freeze their charge breakdowns; older paid records retain their original amounts and indicate when courier charges were not itemized.

Apply `0119_archive_payment_methods.sql` with this release. Creating a method saves its collection route and availability together. Collection routes cannot change after creation: add a new method for a different collector. Removal archives a method and retains its code for existing orders and settlement accounting; archived codes are never reused. COD remains enabled and cannot be removed. Gateway processing stays fixed at 4.5%; direct collection has no processing deduction.

Checkout lists gateway methods only when the gateway is enabled and its credentials are complete. Disabling a gateway stops new payments while existing callbacks and SSLCommerz refunds can use its saved credentials. Omitted secret fields preserve stored values. Credential changes invalidate cached bKash tokens.

After building, run `node scripts/test-payment-settings.cjs` for real HTTP validation and temporary PostgreSQL checks covering access control, gateway readiness, secret preservation, catalog changes, archiving, concurrent updates and banner settings. It accepts `PG_BIN` and never uses application database credentials or calls live gateways.

## Balance reminder emails

Service-fee and supplier-balance reminders, shop-paused notices, and shop-restored notices use a shared HTML design with a plain-text alternative. Payment actions link to `/admin/settlements#service-fees` using the configured `PUBLIC_WEB_URL`. The link opens the statement; payment starts only when the seller chooses to pay in the console. Restored-shop notices use a “View payouts” action.

After building, run `node scripts/preview-service-fee-emails.cjs` to generate local HTML/text previews for all three notices; it never sends mail. Run `npm test -- --runInBand service-fee-email.spec.ts` to check content, escaping, deadline formatting, links and notification integration. Release with the frontend's balance-link sign-in return support. No database migration is required.
