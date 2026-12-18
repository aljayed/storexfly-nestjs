import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  and,
  asc,
  gt,
  ilike,
  count,
  desc,
  eq,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import { BRAND_SWATCHES } from '../../common/constants/brand-swatches';
import { SHOP_FACE_VERIFICATION_ENABLED } from '../../common/constants/onboarding';
import { contactComplete } from '../../common/utils/contact-verification.util';
import {
  centsToDollars,
  dollarsToCents,
} from '../../common/utils/money.util';
import { canonicalDistrict } from '../../common/constants/delivery';
import { handleize } from '../../common/utils/slug.util';
import { DRIZZLE } from '../../database/database.constants';
import type { DbExecutor, DrizzleDB } from '../../database/drizzle.types';
import {
  deletedShopSettlements,
  orders,
  paymentLinks,
  resellerListings,
  tradeQuotes,
  products,
  settlements,
  shopDrafts,
  shops,
  subscriptionPayments,
  subscriptions,
  users,
  type PayoutBank,
  type NewShopRow,
  type ShopRow,
} from '../../database/schema';
import {
  addOrder,
  addOrderForSettlement,
  classify,
  emptyBuckets,
  payoutCents,
  periodOf,
  settledOnOf,
  totalFeeCents,
  windowOf,
  type Buckets,
  type MonthCore,
} from '../settlements/settlement-core';
import { serviceFeeBalanceCents } from '../service-fees/service-fee-balance';
import { isUniqueViolationOn } from '../../common/utils/postgres-error.util';
import { EmailOtpService } from '../auth/email-otp.service';
import { BlockedWordsService } from '../blocked-words/blocked-words.service';
import { ShopDeliveryService } from './shop-delivery.service';
import { ShopCourierStoresService } from '../gateways/shop-courier-stores.service';
import { StorageService } from '../storage/storage.service';
import { ProductResponse } from '../products/dto/product.response';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import type { CreateShopDto } from './dto/create-shop.dto';
import type { SubmitKycDto } from './dto/kyc.dto';
import { KycResponse } from './dto/kyc.response';
import { kycSubmissionPatch } from './kyc-submission';
import { ShopResponse } from './dto/shop.response';
import { DiscoverResponse } from './dto/discover.response';
import { DiscoverQuery } from './dto/discover.query';
import type { UpdateShopDto } from './dto/update-shop.dto';

const FEATURED_LIMIT = 8;
// Shop introductions below the public product catalogue.
const DISCOVER_SHOPS = 6;

// EmailOtpService namespace for the delete-shop confirmation codes.
const DELETE_OTP_SCOPE = 'shop-delete';

/** One unsettled payout cycle owed to a shop being deleted. */
interface OwedMonth {
  period: string;
  core: MonthCore;
  payoutCents: number;
  feeCents: number;
}

/**
 * Running more than one shop from a single account is switched off for now -
 * see {@link MULTI_SHOP_ENABLED}. Everything that decides *who* may open a
 * second shop is left intact behind it, so turning it back on is one constant.
 */
const MULTI_SHOP_ENABLED = false;

/** The partial unique index behind "one trade licence, one shop". */
const LICENSE_INDEX = 'shops_kyc_license_unique_idx';

/** Whether a seller who already owns a shop may open another one. */
export interface ShopEligibility {
  shopCount: number;
  /**
   * Retired. Every shop, including the first, opens on a credit pack now;
   * the field stays false so an older client stops offering a free tier
   * instead of showing one that would be refused at checkout.
   */
  freeTrialAvailable: boolean;
  /** Any shop of theirs with a verified trade licence. */
  hasVerifiedBusiness: boolean;
  /** Credit packs this seller has ever bought, across all their shops. */
  creditPacksBought: number;
  /** One is spent per shop opened beyond the free first one. */
  creditPacksUsed: number;
  /**
   * True while second shops are switched off platform-wide. The wizard reads
   * it to say "not yet" rather than sending a seller off to buy a credit pack
   * that would not unlock anything.
   */
  multiShopDisabled: boolean;
  /**
   * The account has passed the live face check, retained for future use.
   */
  faceVerified: boolean;
  faceVerificationRequired: boolean;
  canCreate: boolean;
}

/** "৳1,200" - the platform bills in taka, so no currency lookup is needed. */
function taka(cents: number): string {
  return `৳${(cents / 100).toLocaleString('en-US')}`;
}

/** j***b@gmail.com - enough for the owner to recognise the inbox. */
function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  const first = local.slice(0, 1);
  const last = local.length > 1 ? local.slice(-1) : '';
  return `${first}***${last}@${domain}`;
}

@Injectable()
export class ShopsService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly subscriptionsService: SubscriptionsService,
    private readonly blockedWords: BlockedWordsService,
    private readonly storage: StorageService,
    private readonly emailOtp: EmailOtpService,
    private readonly courierStores: ShopCourierStoresService,
    private readonly delivery: ShopDeliveryService,
  ) {}

  /**
   * Live handle availability check for the onboarding wizard.
   *
   * `ownerId` is the account asking. Their own username counts as available
   * to them - taking your storefront's name from your own handle is the
   * expected thing to do, and only a stranger holding it is a conflict.
   */
  async checkHandle(
    handle: string,
    ownerId?: string,
  ): Promise<{ available: boolean }> {
    const normalized = handleize(handle);
    if (!normalized) {
      return { available: false };
    }
    return { available: !(await this.handleTakenByOther(normalized, ownerId)) };
  }

  /**
   * Whether a handle belongs to someone other than this account.
   *
   * Shops and accounts share one namespace - chat resolves "@name" against
   * both - so checking only `shops` let a storefront take a username somebody
   * already publishes under, which is an impersonation route. Your own
   * username is not a conflict with yourself.
   */
  private async handleTakenByOther(
    handle: string,
    ownerId?: string,
  ): Promise<boolean> {
    const [byShop, byAccount, byDraft] = await Promise.all([
      this.db.query.shops.findFirst({
        where: eq(shops.handle, handle),
        columns: { ownerId: true },
      }),
      this.db.query.users.findFirst({
        where: eq(users.handle, handle),
        columns: { id: true },
      }),
      // A shop being paid for holds its name for the hour it has to pay in.
      // Read against the clock rather than the status alone: the hold lapses
      // on the hour, whether or not the sweep has been round yet.
      this.db.query.shopDrafts.findFirst({
        where: and(
          eq(shopDrafts.handle, handle),
          eq(shopDrafts.status, 'pending'),
          gt(shopDrafts.expiresAt, new Date()),
        ),
        columns: { ownerId: true },
      }),
    ]);
    if (byShop) return true;
    if (byAccount && byAccount.id !== ownerId) return true;
    // Your own unfinished draft is not a stranger holding the name - the
    // wizard is allowed to come back to it and pay.
    if (byDraft && byDraft.ownerId !== ownerId) return true;
    return false;
  }

  /**
   * Everything that has to be true before a shop may be written, and the row
   * it would be written as.
   *
   * Split out because opening a shop is now two moments rather than one: the
   * seller submits the wizard, and some minutes later a gateway says they
   * have paid for it. The first moment is where a mistake can still be
   * pointed at the field that caused it, so all the checking happens there -
   * and it runs again on the way in, because an hour is long enough for a
   * licence to be claimed or a name to be taken.
   */
  async prepareShop(
    ownerId: string,
    dto: CreateShopDto,
    opts: {
      /**
       * The shop has already been paid for. The money is in, so what was
       * settled when the name was held is not asked again: a lost name opens
       * on a temporary link instead of refusing, and the contact check - run
       * when the name was held and again at the pay button - is not repeated.
       */
      paid?: boolean;
    } = {},
  ): Promise<NewShopRow> {
    // Both a verified email and a verified phone - an account nobody can be
    // reached on has no business opening a storefront.
    if (!opts.paid) await this.assertContactVerified(ownerId);
    // Keep the camera check available for a future onboarding policy.
    if (!opts.paid && SHOP_FACE_VERIFICATION_ENABLED) await this.assertFaceVerified(ownerId);
    const owned = await this.db.query.shops.findMany({
      where: eq(shops.ownerId, ownerId),
      columns: { id: true, kycStatus: true },
    });
    if (owned.length) {
      await this.assertSecondShopAllowed(ownerId, owned);
    }
    // A licence that is already vouching for another shop cannot vouch for
    // this one too.
    if (dto.kyc?.licenseNo) {
      await this.assertLicenseUnclaimed(dto.kyc.licenseNo);
    }
    let handle = handleize(dto.handle);
    let handlePending = false;
    await this.blockedWords.assertClean(dto.name);
    await this.blockedWords.assertClean(handle);
    if (await this.handleTakenByOther(handle, ownerId)) {
      if (!opts.paid) {
        throw ShopsService.handleTaken();
      }
      handle = await this.temporaryHandle(ownerId);
      handlePending = true;
    }
    if (!dto.supportEmail?.trim() && !dto.supportPhone?.trim()) {
      throw new BadRequestException({
        error: 'SupportContactRequired',
        message:
          'Give buyers one way to reach the shop - an email address or a phone number.',
      });
    }
    await this.delivery.validate(dto);
    const swatch = BRAND_SWATCHES[dto.brandId];
    return {
      name: dto.name,
      handle,
      handlePending,
      tagline: dto.tagline,
      businessType: dto.businessType ?? 'retail',
      supportEmail: dto.supportEmail,
      supportPhone: dto.supportPhone,
      deliveryMode: dto.deliveryMode,
      pickupDistrict: dto.pickupDistrict,
      // A new shop's delivery zones start from where it packs, when that is
      // one of the districts; otherwise from Dhaka, the column default.
      deliveryCity: canonicalDistrict(dto.pickupDistrict) ?? undefined,
      pickupContactName: dto.pickupContactName,
      pickupPhone: dto.pickupPhone,
      pickupAddress: dto.pickupAddress,
      pickupCityId: dto.pickupCityId,
      pickupZoneId: dto.pickupZoneId,
      pickupAreaId: dto.pickupAreaId,
      cat: dto.cat,
      brandId: dto.brandId,
      brand: swatch.c,
      brandSoft: swatch.soft,
      ownerId,
      // 'paid' is the uncapped tier ('free' was the old ten-order trial).
      // Every shop is uncapped now that the platform charges nothing.
      plan: 'paid',
      // Optional KYC supplied during onboarding - skipped sellers start
      // 'unsubmitted' (the column default).
      ...kycSubmissionPatch(dto.kyc),
    };
  }

  /**
   * A link nobody else holds, made from the owner's permanent account ID -
   * "shop-hm7k3pqr9x", then "-2", "-3" for a seller with more than one. It is
   * a stand-in until they choose a real name, and it cannot collide with a
   * real one because account IDs are unique.
   */
  private async temporaryHandle(ownerId: string): Promise<string> {
    const owner = await this.db.query.users.findFirst({
      where: eq(users.id, ownerId),
      columns: { publicId: true },
    });
    const base = `shop-${(owner?.publicId ?? ownerId.slice(0, 8)).toLowerCase()}`;
    for (let n = 1; n <= 50; n++) {
      const candidate = n === 1 ? base : `${base}-${n}`;
      if (!(await this.handleTakenByOther(candidate))) return candidate;
    }
    // Fifty shops under one account is not a real case; a random tail keeps
    // the shop opening rather than losing a payment over it.
    return `${base}-${Date.now().toString(36)}`;
  }

  /**
   * Give a shop on a temporary link its real name. Allowed once, and only
   * while the link is temporary - after that the link is fixed like any
   * other, because links already shared would break.
   */
  async chooseHandle(shopId: string, raw: string): Promise<ShopResponse> {
    const shop = await this.db.query.shops.findFirst({
      where: eq(shops.id, shopId),
    });
    if (!shop) {
      throw new NotFoundException('Shop not found');
    }
    if (!shop.handlePending) {
      throw new BadRequestException({
        error: 'HandleFixed',
        message:
          'This shop already has its link, and a link cannot be changed once it is set.',
      });
    }
    const handle = handleize(raw);
    if (handle.length < 2 || handle.length > 80) {
      throw new BadRequestException({
        error: 'HandleInvalid',
        message: 'Use 2-80 lowercase letters, numbers or hyphens.',
      });
    }
    await this.blockedWords.assertClean(handle);
    if (await this.handleTakenByOther(handle, shop.ownerId)) {
      throw ShopsService.handleTaken();
    }
    try {
      const [row] = await this.db
        .update(shops)
        .set({ handle, handlePending: false })
        .where(and(eq(shops.id, shopId), eq(shops.handlePending, true)))
        .returning();
      if (!row) {
        throw new BadRequestException({
          error: 'HandleFixed',
          message: 'This shop already has its link.',
        });
      }
      return ShopResponse.fromRowForConsole(row);
    } catch (err) {
      if (isUniqueViolationOn(err, 'shops_handle_unique_idx')) {
        throw ShopsService.handleTaken();
      }
      throw err;
    }
  }

  /**
   * Write the shop and open its (now inert) billing record.
   *
   * `single` holds the one-shop-per-account rule against a double submit:
   * the owner is locked for the transaction and their shops counted again
   * inside it, so two requests racing past {@link prepareShop} cannot both
   * write one.
   */
  async createPreparedShop(
    ownerId: string,
    values: NewShopRow,
    opts: { single?: boolean } = {},
  ): Promise<ShopRow> {
    return this.db.transaction(async (tx) => {
      if (opts.single) {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`shop-open:${ownerId}`}, 0))`,
        );
        const [{ n }] = await tx
          .select({ n: count() })
          .from(shops)
          .where(eq(shops.ownerId, ownerId));
        if (Number(n) > 0) {
          throw ShopsService.oneShopOnly();
        }
      }
      const created = await this.insertShop(values, tx);
      await this.subscriptionsService.openForNewShop(ownerId, created.id, tx);
      return created;
    });
  }

  /**
   * Whether this seller may open another shop, and why. The wizard reads it
   * up front so a locked seller is shown the two ways out instead of filling
   * in five steps and being refused at the end.
   */
  async eligibility(ownerId: string): Promise<ShopEligibility> {
    const owned = await this.db.query.shops.findMany({
      where: eq(shops.ownerId, ownerId),
      columns: { id: true, kycStatus: true },
    });
    return this.additionalShopUnlock(ownerId, owned);
  }

  /**
   * The first shop is free to open - that is the trial. Every shop after it
   * has to come from a seller who has shown they are a real merchant, in one
   * of the two ways the platform already recognises: a verified trade licence,
   * or a credit pack bought for each shop they open. Both are done from the
   * console of a shop they already have, and either one unlocks the next shop
   * the moment it lands.
   */
  private async assertSecondShopAllowed(
    ownerId: string,
    owned: { kycStatus: ShopRow['kycStatus'] }[],
  ): Promise<void> {
    const unlock = await this.additionalShopUnlock(ownerId, owned);
    if (unlock.canCreate) {
      return;
    }
    if (unlock.multiShopDisabled) {
      throw ShopsService.oneShopOnly();
    }
    throw new ForbiddenException({
      statusCode: HttpStatus.FORBIDDEN,
      error: 'AdditionalShopLocked',
      message: unlock.creditPacksBought
        ? `Every shop after your first one opens on its own credit pack, and the ${unlock.creditPacksUsed === 1 ? 'one you bought is' : `${unlock.creditPacksUsed} you bought are`} already carrying the shops you have. Buy another pack - or get your trade licence verified - to open this one.`
        : 'Your first shop is the free trial. To open another one, buy a credit pack or get your trade licence verified from your shop console - the new shop unlocks as soon as either goes through.',
    });
  }

  /**
   * The two things that unlock a seller's second (and every later) shop.
   *
   * A verified trade licence covers every shop they open. Credit packs don't:
   * one is spent per shop beyond the free first one, so a seller running three
   * shops on the pre-paid track has bought at least two packs. Packs are
   * counted per *seller*, not per shop - the ledger row survives its shop
   * being deleted (the FK nulls `shopId`), which also hands the slot back when
   * a shop goes, exactly as it would have if the shop had never been opened.
   */
  private async additionalShopUnlock(
    ownerId: string,
    owned: { kycStatus: ShopRow['kycStatus'] }[],
  ): Promise<ShopEligibility> {
    const [{ n }] = await this.db
      .select({ n: count() })
      .from(subscriptionPayments)
      .where(
        and(
          eq(subscriptionPayments.userId, ownerId),
          eq(subscriptionPayments.type, 'credit_pack'),
          // A payment that bought nothing unlocks nothing.
          isNull(subscriptionPayments.voidedAt),
        ),
      );
    const creditPacksBought = Number(n);
    const creditPacksUsed = Math.max(0, owned.length - 1);
    const hasVerifiedBusiness = owned.some((s) => s.kycStatus === 'verified');
    const owner = await this.db.query.users.findFirst({
      where: eq(users.id, ownerId),
      columns: { faceVerifiedAt: true },
    });
    return {
      faceVerified: !!owner?.faceVerifiedAt,
      faceVerificationRequired: SHOP_FACE_VERIFICATION_ENABLED,
      shopCount: owned.length,
      freeTrialAvailable: false,
      hasVerifiedBusiness,
      creditPacksBought,
      creditPacksUsed,
      multiShopDisabled: !MULTI_SHOP_ENABLED,
      canCreate:
        owned.length === 0 ||
        (MULTI_SHOP_ENABLED &&
          (hasVerifiedBusiness || creditPacksBought > creditPacksUsed)),
    };
  }

  /**
   * Retained face verification gate. Shop creation skips it while
   * SHOP_FACE_VERIFICATION_ENABLED is false.
   */
  async assertFaceVerified(ownerId: string): Promise<void> {
    const user = await this.db.query.users.findFirst({
      where: eq(users.id, ownerId),
      columns: { faceVerifiedAt: true },
    });
    if (!user) {
      throw new ForbiddenException('Account no longer exists');
    }
    if (!user.faceVerifiedAt) {
      throw new ForbiddenException({
        statusCode: HttpStatus.FORBIDDEN,
        error: 'FaceVerificationRequired',
        message:
          'Verify your face before opening your shop - it is how Hoomri keeps to one free shop per person.',
      });
    }
  }

  /**
   * Shop creation also requires both proven ways of reaching the account.
   */
  async assertContactVerified(ownerId: string): Promise<void> {
    const user = await this.db.query.users.findFirst({
      where: eq(users.id, ownerId),
      columns: {
        email: true,
        emailVerified: true,
        phone: true,
        phoneVerified: true,
      },
    });
    if (!user) {
      throw new ForbiddenException('Account no longer exists');
    }
    if (!contactComplete(user)) {
      throw new ForbiddenException({
        statusCode: HttpStatus.FORBIDDEN,
        error: 'ContactVerificationRequired',
        message:
          'Verify both your email address and your phone number before creating a shop.',
      });
    }
  }

  /**
   * Public marketplace feed - live shops plus the newest products across
   * them, for buyers browsing outside any single storefront. Only the cover
   * image travels per product; the full data-URL arrays would put megabytes
   * on what should be a light feed.
   */
  async discover(query: DiscoverQuery = new DiscoverQuery()): Promise<DiscoverResponse> {
    const { q, category: selectedCategory, availability, sort, page, limit } = query;
    const category = sql<string>`coalesce(nullif(trim(${products.cat}), ''), ${shops.cat}::text)`;
    // Literal wildcard characters are searchable; never let a typed '%' turn
    // into an unbounded wildcard or interpolate user input into SQL syntax.
    const term = q ? `%${q.replace(/[\\%_]/g, '\\$&')}%` : undefined;
    const where = and(
      eq(shops.live, true),
      sql`${products.commerce}->'channels' ? ${query.mode ?? 'retail'}`,
      query.mode && query.mode !== 'retail' ? eq(products.listingType, 'sale') : undefined,
      term ? or(ilike(products.name, term), ilike(category, term), ilike(shops.name, term), ilike(shops.handle, term)) : undefined,
      selectedCategory ? eq(category, selectedCategory) : undefined,
      availability === 'stock' ? and(eq(products.listingType, 'sale'), gt(products.stock, 0)) : undefined,
      availability === 'showcase' ? eq(products.listingType, 'showcase') : undefined,
    );
    const order = sort === 'rating'
      ? [desc(products.rating), desc(products.reviewsCount), desc(products.createdAt), desc(products.id)]
      : [desc(products.createdAt), desc(products.id)];
    const [shopRows, productRows, totals, categories] = await Promise.all([
      this.db.select({ name: shops.name, handle: shops.handle, tagline: shops.tagline, cat: shops.cat, brand: shops.brand, brandSoft: shops.brandSoft })
        .from(shops)
        .where(and(eq(shops.live, true), query.mode && query.mode !== 'retail' ? sql`exists (select 1 from ${products} where ${products.shopId} = ${shops.id} and ${products.commerce}->'channels' ? ${query.mode} and ${products.listingType} = 'sale')` : undefined))
        .orderBy(desc(shops.createdAt)).limit(DISCOVER_SHOPS),
      this.db
        .select({
          id: products.id,
          category,
          name: products.name,
          slug: products.slug,
          listingType: products.listingType,
          priceCents: products.priceCents,
          commerce: products.commerce,
          comparePriceCents: products.comparePriceCents,
          unit: products.unit,
          stock: products.stock,
          emoji: products.emoji,
          tone: products.tone,
          tag: products.tag,
          rating: products.rating,
          reviews: products.reviewsCount,
          image: sql<string | null>`(${products.images})[1]`,
          shopHandle: shops.handle,
          shopName: shops.name,
          currency: shops.currency,
        })
        .from(products)
        .innerJoin(shops, eq(products.shopId, shops.id))
        .where(where)
        .orderBy(...order)
        .limit(limit)
        .offset((page - 1) * limit),
      this.db.select({ total: count() }).from(products)
        .innerJoin(shops, eq(products.shopId, shops.id)).where(where),
      // Global categories stay available even when a search has no matches.
      this.db.select({ name: category, count: count() }).from(products)
        .innerJoin(shops, eq(products.shopId, shops.id))
        .where(and(eq(shops.live, true), query.mode && query.mode !== 'retail' ? sql`${products.commerce}->'channels' ? ${query.mode}` : undefined)).groupBy(category)
        .orderBy(desc(count()), asc(category)),
    ]);
    const total = totals[0]?.total ?? 0;
    return {
      total, page, limit, hasMore: page * limit < total, categories,
      shops: shopRows.map((s) => ({ ...s, tagline: s.tagline ?? undefined })),
      products: productRows.map((p) => ({
        id: p.id,
        category: p.category,
        commerceMode: query.mode ?? 'retail',
        wholesaleMoq: p.commerce?.wholesaleMoq ?? 1,
        name: p.name,
        slug: p.slug,
        listingType: p.listingType,
        price: centsToDollars(query.mode === 'wholesale' ? (p.commerce?.wholesaleTiers?.[0]?.unitPriceCents ?? p.priceCents) : p.priceCents),
        comparePrice: (query.mode ?? 'retail') === 'retail' && p.listingType === 'sale' && p.comparePriceCents && p.comparePriceCents > p.priceCents
          ? centsToDollars(p.comparePriceCents) : undefined,
        unit: p.unit,
        stock: p.stock,
        emoji: p.emoji,
        tone: p.tone,
        tag: p.tag ?? undefined,
        rating: p.rating,
        reviews: p.reviews,
        image: p.image ?? undefined,
        shopHandle: p.shopHandle,
        shopName: p.shopName,
        currency: p.currency,
      })),
    };
  }

  /** Public storefront load - shop + a slice of featured products. */
  async getByHandle(handle: string): Promise<{
    shop: ShopResponse;
    featured: ProductResponse[];
  }> {
    const shop = await this.requireLiveByHandle(handle);
    const featured = await this.db.query.products.findMany({
      where: eq(products.shopId, shop.id),
      orderBy: [desc(products.rating), desc(products.reviewsCount)],
      limit: FEATURED_LIMIT,
    });
    return {
      shop: ShopResponse.fromRow(shop),
      featured: featured.map(ProductResponse.fromRow),
    };
  }

  async getById(id: string): Promise<ShopResponse> {
    return ShopResponse.fromRowForConsole(await this.requireById(id));
  }

  async update(
    ownerId: string,
    id: string,
    dto: UpdateShopDto,
  ): Promise<ShopResponse> {
    const shop = await this.requireById(id);
    if (shop.ownerId !== ownerId) {
      throw new ForbiddenException('You do not own this shop');
    }
    return this.applyUpdate(id, dto);
  }

  /**
   * Console-path update - no owner check. Callers must have verified access
   * already (admin JWT scoped to this shop + the `settings.manage`
   * permission), which lets invited full-access managers edit settings.
   */
  async updateFromConsole(
    id: string,
    dto: UpdateShopDto,
  ): Promise<ShopResponse> {
    await this.requireById(id);
    return this.applyUpdate(id, dto);
  }

  private async applyUpdate(
    id: string,
    dto: UpdateShopDto,
  ): Promise<ShopResponse> {
    const current = await this.requireById(id);
    if (dto.name) {
      await this.blockedWords.assertClean(dto.name);
    }
    const patch: Partial<ShopRow> = {
      name: dto.name ?? undefined,
      tagline: dto.tagline ?? undefined,
      cat: dto.cat ?? undefined,
      currency: dto.currency ?? undefined,
      language: dto.language ?? undefined,
    };
    // Support contacts: an empty string clears the saved value.
    if (dto.supportEmail !== undefined) {
      patch.supportEmail = dto.supportEmail.trim() || null;
    }
    if (dto.supportPhone !== undefined) {
      patch.supportPhone = dto.supportPhone.trim() || null;
    }
    if (dto.botChatEnabled !== undefined) {
      patch.botChatEnabled = dto.botChatEnabled;
    }
    if (dto.paymentMethods !== undefined) {
      patch.paymentMethods = dto.paymentMethods;
      // COD protection cannot remain active after COD itself is removed.
      if (!dto.paymentMethods.includes('cod')) patch.codAdvanceEnabled = false;
    }
    if (dto.codAdvanceEnabled !== undefined) {
      const effectiveMethods = dto.paymentMethods ?? current.paymentMethods;
      patch.codAdvanceEnabled =
        effectiveMethods.includes('cod') && dto.codAdvanceEnabled;
    }
    if (dto.requireBuyerLogin !== undefined) {
      patch.requireBuyerLogin = dto.requireBuyerLogin;
    }
    if (dto.businessType !== undefined) {
      patch.businessType = dto.businessType;
    }
    // The buyer-facing delivery window. Deliberately not in `deliveryKeys`
    // below: those are the courier pickup address, and validating a whole
    // pickup store because a seller changed "5 days" to "4" would refuse a
    // save that has nothing to do with it.
    if (dto.deliveryInsideDays !== undefined) {
      patch.deliveryInsideDays = dto.deliveryInsideDays;
    }
    if (dto.deliveryOutsideDays !== undefined) {
      patch.deliveryOutsideDays = dto.deliveryOutsideDays;
    }
    // Where the shop delivers from and to, and what each zone costs -
    // buyer-facing, and like the window above kept apart from the pickup
    // address. The city must be one of the districts, or no buyer's address
    // could ever be matched against it.
    if (dto.deliveryCity !== undefined) {
      const city = canonicalDistrict(dto.deliveryCity);
      if (!city) {
        throw new BadRequestException(
          'Choose your city from the list of districts.',
        );
      }
      patch.deliveryCity = city;
    }
    if (dto.deliveryCoverage !== undefined) {
      patch.deliveryCoverage = dto.deliveryCoverage;
    }
    if (dto.deliveryInsideFee !== undefined) {
      patch.deliveryInsideCents = dollarsToCents(dto.deliveryInsideFee);
    }
    if (dto.deliveryOutsideFee !== undefined) {
      patch.deliveryOutsideCents = dollarsToCents(dto.deliveryOutsideFee);
    }
    const deliveryKeys = ['deliveryMode', 'pickupDistrict', 'pickupContactName', 'pickupPhone', 'pickupAddress', 'pickupCityId', 'pickupZoneId', 'pickupAreaId'] as const;
    if (deliveryKeys.some(key => dto[key] !== undefined)) {
      await this.delivery.validate({ ...current, ...dto, deliveryMode: dto.deliveryMode ?? current.deliveryMode ?? undefined,
        pickupDistrict: dto.pickupDistrict ?? current.pickupDistrict ?? undefined,
        pickupContactName: dto.pickupContactName ?? current.pickupContactName ?? undefined,
        pickupPhone: dto.pickupPhone ?? current.pickupPhone ?? undefined,
        pickupAddress: dto.pickupAddress ?? current.pickupAddress ?? undefined });
    }
    if (dto.deliveryMode !== undefined) patch.deliveryMode = dto.deliveryMode;
    if (dto.pickupDistrict !== undefined) patch.pickupDistrict = dto.pickupDistrict;
    // Pickup address. Empty clears, same as the support contacts.
    if (dto.pickupContactName !== undefined) {
      patch.pickupContactName = dto.pickupContactName.trim() || null;
    }
    if (dto.pickupPhone !== undefined) {
      patch.pickupPhone = dto.pickupPhone.trim() || null;
    }
    if (dto.pickupAddress !== undefined) {
      patch.pickupAddress = dto.pickupAddress.trim() || null;
    }
    if (dto.pickupCityId !== undefined) patch.pickupCityId = dto.pickupCityId;
    if (dto.pickupZoneId !== undefined) patch.pickupZoneId = dto.pickupZoneId;
    if (dto.pickupAreaId !== undefined) patch.pickupAreaId = dto.pickupAreaId;
    // A pickup store is registered with the courier from this address and
    // cannot be re-addressed through their API, so a seller who moves needs a
    // fresh one. Dropping the cached id makes the next booking register it.
    const movedPickup = deliveryKeys.filter(key => key !== 'deliveryMode').some(
      key => dto[key] !== undefined && dto[key] !== current[key],
    );
    if (dto.brandId) {
      const swatch = BRAND_SWATCHES[dto.brandId];
      patch.brandId = dto.brandId;
      patch.brand = swatch.c;
      patch.brandSoft = swatch.soft;
    }
    // Banners are replace-all: an empty array clears them; null keeps the column
    // tidy when there are none left. Newly-added base64 images are uploaded to
    // object storage first; existing /media URLs pass through unchanged.
    if (dto.bannerImages !== undefined) {
      const banners = dto.bannerImages.map((b) => b.trim()).filter(Boolean);
      const uploaded = await this.storage.absorbMany(banners, 'shops');
      patch.bannerImages = uploaded && uploaded.length ? uploaded : null;
    }
    if (dto.floatingImages !== undefined) {
      const floats = dto.floatingImages.map((b) => b.trim()).filter(Boolean);
      const uploaded = await this.storage.absorbMany(floats, 'shops');
      patch.floatingImages = uploaded && uploaded.length ? uploaded : null;
    }
    // Trust badges are replace-all too: normalise text and drop empty-title
    // rows; an empty result stores null so the row stays tidy.
    if (dto.trustBadges !== undefined) {
      const badges = dto.trustBadges
        .map((b) => ({
          icon: b.icon,
          title: b.title.trim(),
          subtitle: b.subtitle.trim(),
          enabled: b.enabled,
        }))
        .filter((b) => b.title.length > 0);
      patch.trustBadges = badges.length ? badges : null;
    }
    const [row] = await this.db
      .update(shops)
      .set(patch)
      .where(eq(shops.id, id))
      .returning();
    if (movedPickup) {
      await this.courierStores.forget(id);
    }
    // Both callers of applyUpdate are seller-side (owner PATCH and the
    // console PATCH), so the reply carries the seller-only settings. The
    // public storefront reads go through getByHandle, which does not.
    return ShopResponse.fromRowForConsole(row);
  }

  /** Owner-only read of the full KYC record (includes the trade licence). */
  async getKyc(ownerId: string, id: string): Promise<KycResponse> {
    const shop = await this.requireById(id);
    if (shop.ownerId !== ownerId) {
      throw new ForbiddenException('You do not own this shop');
    }
    return KycResponse.fromRow(shop);
  }

  /** Only called after the console's owner-role and shop-scope guards. */
  async getKycForConsole(id: string): Promise<KycResponse> {
    const shop = await this.requireById(id);
    return KycResponse.fromRow(shop);
  }

  async submitKycForConsole(
    id: string,
    dto: SubmitKycDto,
  ): Promise<KycResponse> {
    const shop = await this.requireById(id);
    return this.submitKyc(shop.ownerId, id, dto);
  }

  /**
   * Create or update the shop's business verification. Sellers can save
   * text drafts and finish later. Complete submissions and changes to approved
   * identity details move the shop into the pending review state.
   */
  async submitKyc(
    ownerId: string,
    id: string,
    dto: SubmitKycDto,
  ): Promise<KycResponse> {
    const shop = await this.requireById(id);
    if (shop.ownerId !== ownerId) {
      throw new ForbiddenException('You do not own this shop');
    }
    if (dto.licenseNo) {
      await this.assertLicenseUnclaimed(dto.licenseNo, shop.id);
    }
    const patch = kycSubmissionPatch(dto, shop);
    if (Object.keys(patch).length === 0) {
      return KycResponse.fromRow(shop);
    }
    try {
      const [row] = await this.db
        .update(shops)
        .set(patch)
        .where(eq(shops.id, id))
        .returning();
      return KycResponse.fromRow(row);
    } catch (err) {
      if (isUniqueViolationOn(err, LICENSE_INDEX)) {
        throw ShopsService.licenseTaken();
      }
      throw err;
    }
  }

  /**
   * Insert the shop, translating a lost race on the licence index into the
   * same sentence the pre-check gives. Two sellers submitting one licence at
   * the same moment both pass the check and one loses here; without this it
   * would surface as a bare 500.
   */
  private async insertShop(
    values: NewShopRow,
    db: DbExecutor = this.db,
  ): Promise<ShopRow> {
    try {
      const [row] = await db.insert(shops).values(values).returning();
      return row;
    } catch (err) {
      if (isUniqueViolationOn(err, LICENSE_INDEX)) {
        throw ShopsService.licenseTaken();
      }
      if (isUniqueViolationOn(err, 'shops_handle_unique_idx')) {
        throw ShopsService.handleTaken();
      }
      throw err;
    }
  }

  private static oneShopOnly(): ForbiddenException {
    return new ForbiddenException({
      statusCode: HttpStatus.FORBIDDEN,
      error: 'MultiShopDisabled',
      message:
        'Every person gets one free shop on Hoomri, and this account already has one.',
    });
  }

  private static handleTaken(): ConflictException {
    return new ConflictException({
      error: 'HandleTaken',
      message: 'That shop link is already taken. Choose another one.',
    });
  }

  /**
   * A licence number reduced to what actually identifies it: no whitespace,
   * upper case. The same form the unique index compares on - the two must
   * agree, or the friendly error and the database would disagree about what
   * counts as a duplicate.
   */
  private static licenseKey(licenseNo: string): string {
    return licenseNo.replace(/\s+/g, '').toUpperCase();
  }

  /**
   * Refuse a trade licence that already belongs to another shop.
   *
   * The database has the last word (`shops_kyc_license_unique_idx`); this is
   * here so the seller reads a sentence instead of a constraint violation,
   * and so the wizard fails before a shop row is written rather than after.
   *
   * `exceptShopId` is the shop doing the submitting, so a seller correcting a
   * typo on their own licence is not told it is taken by themselves.
   */
  private async assertLicenseUnclaimed(
    licenseNo: string,
    exceptShopId?: string,
  ): Promise<void> {
    const key = ShopsService.licenseKey(licenseNo);
    if (!key) return;
    const clash = await this.db
      .select({ id: shops.id, name: shops.name, handle: shops.handle })
      .from(shops)
      .where(
        and(
          sql`upper(regexp_replace(${shops.kycLicenseNo}, '\s', '', 'g')) = ${key}`,
          exceptShopId ? ne(shops.id, exceptShopId) : undefined,
        ),
      )
      .limit(1);
    if (!clash.length) return;
    throw ShopsService.licenseTaken();
  }

  /**
   * The one sentence a seller sees whichever way the clash was caught - the
   * pre-check above, or the index catching a race between two submissions.
   * `error` is machine-readable so the wizard can put the seller back on the
   * verification step instead of matching on the message text.
   */
  private static licenseTaken(): ConflictException {
    return new ConflictException({
      statusCode: HttpStatus.CONFLICT,
      error: 'LicenseAlreadyUsed',
      message:
        'That trade licence is already registered to another shop. One licence covers one shop - use a different licence, or delete the shop holding it to free the number.',
    });
  }

  async listForOwner(ownerId: string): Promise<ShopResponse[]> {
    const rows = await this.db.query.shops.findMany({
      where: eq(shops.ownerId, ownerId),
      orderBy: [desc(shops.createdAt)],
    });
    return rows.map(ShopResponse.fromRow);
  }

  // ── Payout bank account (where settlements are transferred) ───

  async getPayoutBank(shopId: string): Promise<{ bank: PayoutBank | null }> {
    const shop = await this.requireById(shopId);
    return { bank: shop.payoutBank ?? null };
  }

  /** Owner-set payout destination; `null` clears it. */
  async setPayoutBank(
    shopId: string,
    bank: PayoutBank | null,
  ): Promise<{ bank: PayoutBank | null }> {
    await this.requireById(shopId);
    const [row] = await this.db
      .update(shops)
      .set({ payoutBank: bank })
      .where(eq(shops.id, shopId))
      .returning({ payoutBank: shops.payoutBank });
    return { bank: row.payoutBank ?? null };
  }

  // ── Shop deletion (OTP-confirmed, owner only) ─────────────────

  /**
   * What stands between this shop and deletion, shown in the confirm
   * dialog before any code is sent.
   *
   * Blocking: orders still in progress, and post-paid commission the shop
   * hasn't paid us for the sales it has already made. Not blocking: unsettled
   * payout money (the seller is told when and where it will be transferred,
   * and must have a payout account on file), and pre-paid credit still on the
   * balance - that is the seller's to forfeit, as long as they are told the
   * figure and say they understand it.
   */
  async deletePrecheck(shopId: string): Promise<{
    inProgressOrders: number;
    pendingPayout: number;
    commissionOwed: number;
    creditBalance: number;
    currency: string;
    /** Billing is always in the platform's currency, whatever the shop sells in. */
    billingCurrency: string;
    months: {
      period: string;
      payout: number;
      windowFrom: string;
      windowTo: string;
    }[];
    hasBankAccount: boolean;
  }> {
    const shop = await this.requireById(shopId);
    await this.assertTradeHistoryRetained(shopId);
    const [inProgress, owed, position] = await Promise.all([
      this.inProgressOrderCount(shopId),
      this.owedSettlements(shopId),
      this.subscriptionsService.closingPosition(shopId),
    ]);
    const pendingCents = owed.reduce((sum, o) => sum + o.payoutCents, 0);
    return {
      inProgressOrders: inProgress,
      pendingPayout: centsToDollars(pendingCents),
      commissionOwed: centsToDollars(position.commissionOwedCents),
      creditBalance: centsToDollars(position.creditBalanceCents),
      currency: shop.currency,
      billingCurrency: position.currency,
      months: owed.map((o) => {
        const window = windowOf(o.period);
        return {
          period: o.period,
          payout: centsToDollars(o.payoutCents),
          windowFrom: window.from,
          windowTo: window.to,
        };
      }),
      hasBankAccount: !!shop.payoutBank,
    };
  }

  /**
   * Step 1 of deleting a shop: email a 6-digit confirmation code to the
   * shop *owner* (whoever triggers it, the code always goes to the owner's
   * account email). The code is scoped to this shop and expires in 10
   * minutes. Refused while orders are in progress, or while settlement
   * money is owed but no payout account is on file.
   */
  async requestDeleteOtp(
    shopId: string,
  ): Promise<{ sent: boolean; email: string }> {
    const shop = await this.requireById(shopId);
    await this.assertDeletable(shop);
    const email = await this.requireOwnerEmail(shop);
    await this.emailOtp.start(
      DELETE_OTP_SCOPE,
      email,
      { shopId },
      {
        subject: `Confirm deleting ${shop.name}`,
        heading: 'Confirm shop deletion',
        intro: `You asked to permanently delete your shop "${shop.name}" (hoomri.com/shop/${shop.handle}). This cannot be undone. Your confirmation code is:`,
      },
    );
    return { sent: true, email: maskEmail(email) };
  }

  /**
   * Step 2: verify the emailed code and delete the shop. One transaction:
   * any money still owed to the seller is snapshotted into
   * `deleted_shop_settlements` (with the payout account and owner contact),
   * the subscription is cancelled, and the shop row is removed - billing
   * can never survive the shop (every dependent row, the subscription
   * included, cascades with the delete; the payments ledger is kept with
   * its shop reference nulled), and owed payouts can never be lost with it.
   * The guards re-run here: orders may have arrived after the code was sent.
   */
  async deleteWithOtp(
    shopId: string,
    code: string,
    creditAcknowledged = false,
  ): Promise<{ deleted: boolean; pendingPayout: number; currency: string }> {
    const shop = await this.requireById(shopId);
    const email = await this.requireOwnerEmail(shop);
    const payload = this.emailOtp.verify<{ shopId: string }>(
      DELETE_OTP_SCOPE,
      email,
      code,
    );
    if (!payload || payload.shopId !== shopId) {
      throw new ForbiddenException(
        'That code is invalid or has expired. Request a new one and try again.',
      );
    }
    const owed = await this.assertDeletable(shop, creditAcknowledged);
    return this.performDelete(shop, email, owed);
  }

  /**
   * Delete a shop on the operator's say-so, from the platform console.
   *
   * The same transaction the owner's own deletion runs - money owed is
   * snapshotted, billing is closed - with one extra condition: the shop has
   * to be empty. An operator emptying a catalogue item by item has seen what
   * they are removing; one button that takes a shop and everything in it has
   * not been seen by anybody.
   */
  async deleteAsOperator(
    shopId: string,
  ): Promise<{ deleted: boolean; pendingPayout: number; currency: string }> {
    const shop = await this.requireById(shopId);
    const [{ n }] = await this.db
      .select({ n: count() })
      .from(products)
      .where(eq(products.shopId, shopId));
    const remaining = Number(n);
    if (remaining > 0) {
      throw new ConflictException({
        error: 'ShopNotEmpty',
        message: `This shop still lists ${remaining} product${remaining === 1 ? '' : 's'}. Remove them first - a shop is only deletable once it is empty.`,
      });
    }
    // No code is sent on this path, so a missing owner address is not a
    // reason to refuse - it only leaves the snapshot without one to quote.
    const owner = await this.db.query.users.findFirst({
      where: eq(users.id, shop.ownerId),
      columns: { email: true },
    });
    // The operator is the one acknowledging any forfeited credit here; the
    // figure is on the confirmation they just pressed through.
    const owed = await this.assertDeletable(shop, true);
    return this.performDelete(shop, owner?.email ?? '', owed);
  }

  /** The delete itself: snapshot what is owed, close billing, remove the shop. */
  private async performDelete(
    shop: ShopRow,
    email: string,
    owed: OwedMonth[],
  ): Promise<{ deleted: boolean; pendingPayout: number; currency: string }> {
    const shopId = shop.id;
    await this.db.transaction(async (tx) => {
      if (owed.length) {
        await tx.insert(deletedShopSettlements).values(
          owed.map((o) => ({
            shopId: shop.id,
            shopName: shop.name,
            shopHandle: shop.handle,
            currency: shop.currency,
            ownerId: shop.ownerId,
            ownerEmail: email,
            period: o.period,
            ordersCount: o.core.ordersCount,
            totalCents: o.core.totalCents,
            feeCents: o.feeCents,
            courierDeliveryFeeCents: o.core.courierDeliveryFeeCents ?? 0,
            courierCharges: o.core.courierCharges ?? [],
            payoutCents: o.payoutCents,
            breakdown: o.core.online,
            payoutBank: shop.payoutBank,
          })),
        );
      }
      // Belt and braces on the commission guard above: an order that landed
      // between the check and this transaction is billed rather than lost. The
      // ledger row survives the delete (its shopId is nulled by the FK), so
      // the seller's payment history stays honest - and a merchant can't sell
      // all month post-paid and delete the shop to avoid the bill.
      await this.subscriptionsService.settleOnClose(shopId, tx);
      await tx
        .update(subscriptions)
        .set({ status: 'cancelled', cancelledAt: new Date() })
        .where(eq(subscriptions.shopId, shopId));
      await tx.delete(shops).where(eq(shops.id, shopId));
    });
    return {
      deleted: true,
      pendingPayout: centsToDollars(
        owed.reduce((sum, o) => sum + o.payoutCents, 0),
      ),
      currency: shop.currency,
    };
  }

  /**
   * The deletion guards. Returns the owed settlement months so the delete
   * transaction can snapshot exactly what was checked.
   *
   * `creditAcknowledged` is only meaningful on the final delete: the seller
   * has to have seen the credit they are forfeiting and said so. Asking for it
   * when merely requesting the confirmation code would be premature - the
   * dialog shows the figure at that point, it doesn't have an answer yet.
   */
  private async assertTradeHistoryRetained(shopId: string): Promise<void> {
    const [listings, quote, tradeOrder] = await Promise.all([
      this.db.select({ id: resellerListings.id }).from(resellerListings).innerJoin(products, eq(products.id, resellerListings.productId))
        .where(or(eq(resellerListings.shopId, shopId), eq(products.shopId, shopId))).limit(1),
      this.db.query.tradeQuotes.findFirst({ where: eq(tradeQuotes.shopId, shopId), columns: { id: true } }),
      this.db.query.orders.findFirst({ where: and(or(eq(orders.shopId, shopId), eq(orders.resellerShopId, shopId)), ne(orders.commerceMode, 'retail')), columns: { id: true } }),
    ]);
    if (listings.length || quote || tradeOrder) throw new ConflictException('This shop has trade history that must be retained. Keep the shop offline and contact support to close its business records.');
  }

  private async assertDeletable(
    shop: ShopRow,
    creditAcknowledged = false,
  ): Promise<OwedMonth[]> {
    await this.assertTradeHistoryRetained(shop.id);
    const inProgress = await this.inProgressOrderCount(shop.id);
    if (inProgress > 0) {
      throw new ConflictException(
        `${inProgress} order${inProgress === 1 ? ' is' : 's are'} still in progress. Deliver or cancel every order before deleting the shop.`,
      );
    }
    // Post-paid means we have already let this shop sell on trust. It doesn't
    // get to walk away from the bill for those sales: the seller settles it
    // from Billing, then comes back. Pre-paid credit is the opposite case -
    // that money is already ours, so it only has to be declared.
    const position = await this.subscriptionsService.closingPosition(shop.id);
    if (position.commissionOwedCents > 0) {
      throw new ConflictException(
        `You still owe ${taka(position.commissionOwedCents)} in commission on the sales this shop has already made. Settle it from Billing, then delete the shop.`,
      );
    }
    // The same goes for the service fee on money the seller collected
    // themself - and on a reseller order that balance includes a reseller's
    // margin, which is somebody else's money entirely.
    const feeCents = await serviceFeeBalanceCents(this.db, shop.id);
    if (feeCents > 0) {
      throw new ConflictException(
        `This shop has an outstanding balance of ${taka(feeCents)}. Pay it from Payouts, then delete the shop.`,
      );
    }
    const owed = await this.owedSettlements(shop.id);
    if (owed.length && !shop.payoutBank) {
      throw new BadRequestException(
        'You have settlement money pending. Add the bank account it should be transferred to before deleting the shop.',
      );
    }
    if (position.creditBalanceCents > 0 && !creditAcknowledged) {
      throw new BadRequestException(
        `This shop still holds ${taka(position.creditBalanceCents)} of unused sales credit, which is forfeited when it is deleted. Confirm you understand that before continuing.`,
      );
    }
    return owed;
  }

  /** Orders neither delivered nor cancelled (in-flight gateway payments excluded). */
  private async inProgressOrderCount(shopId: string): Promise<number> {
    const [{ n }] = await this.db
      .select({ n: count() })
      .from(orders)
      .where(
        and(
          eq(orders.shopId, shopId),
          notInArray(orders.status, ['Delivered', 'Cancelled']),
          // Gateway payments still in flight auto-expire - never delivered,
          // never blocking.
          ne(orders.pay, 'Pending'),
        ),
      );
    return Number(n);
  }

  /**
   * Every payout cycle (the open one included) whose online payout is still
   * unpaid - the money the platform owes this seller. Mirrors
   * SettlementsService cycle math via the shared settlement-core helpers.
   */
  private async owedSettlements(shopId: string): Promise<OwedMonth[]> {
    const [methodRows, linkRows, orderRows, paidRows] = await Promise.all([
      this.db.query.paymentMethods.findMany(),
      // Paid payment links are owed too - see SettlementsService.paidLinks.
      this.db.query.paymentLinks.findMany({
        where: and(
          eq(paymentLinks.shopId, shopId),
          eq(paymentLinks.status, 'paid'),
          isNotNull(paymentLinks.paidAt),
        ),
        columns: { settledAmountCents: true, paymentMethod: true, paidAt: true },
      }),
      this.db.query.orders.findMany({
        where: and(
          eq(orders.shopId, shopId),
          or(eq(orders.pay, 'Paid'), isNotNull(orders.advancePaidAt)),
          ne(orders.status, 'Cancelled'),
          ne(orders.pay, 'Refunded'),
        ),
        columns: {
          id: true, reference: true, shopId: true, resellerShopId: true, resellerMarginCents: true,
          courierProvider: true, courierConsignmentId: true, courierCollectedCents: true,
          courierCollectableCents: true, courierDeliveryFeeCents: true, courierDeliveryFeePending: true,
          totalCents: true,
          paymentMethod: true,
          advanceCents: true,
          pay: true,
          deliveredAt: true,
          handedOverAt: true,
          deliveryMode: true,
        },
      }),
      this.db.query.settlements.findMany({
        where: eq(settlements.shopId, shopId),
        columns: { period: true },
      }),
    ]);
    const catalog = new Map(methodRows.map((m) => [m.code, m]));
    const byPeriod = new Map<string, Buckets>();
    for (const r of orderRows) {
      // Undelivered money is not owed yet - it joins the payout cycle the
      // parcel arrives in, which may be after this shop is gone.
      const arrived = settledOnOf(r);
      if (!arrived) continue;
      const period = periodOf(arrived);
      const b = byPeriod.get(period) ?? emptyBuckets();
      addOrderForSettlement(b, r, shopId, catalog);
      byPeriod.set(period, b);
    }
    for (const link of linkRows) {
      if (!link.paidAt) continue;
      const period = periodOf(link.paidAt);
      const b = byPeriod.get(period) ?? emptyBuckets();
      addOrder(b, link.paymentMethod, link.settledAmountCents ?? 0, 1);
      byPeriod.set(period, b);
    }
    const alreadyPaid = new Set(paidRows.map((p) => p.period));
    const owed: OwedMonth[] = [];
    for (const [period, buckets] of byPeriod) {
      if (alreadyPaid.has(period)) continue;
      const core = classify(buckets, catalog);
      if (core.pendingCourierCharges) throw new BadRequestException('Wait for courier delivery charges before deleting this shop.');
      const payout = payoutCents(core);
      if (payout > 0) {
        owed.push({
          period,
          core,
          payoutCents: payout,
          feeCents: totalFeeCents(core),
        });
      }
    }
    owed.sort((a, b) => a.period.localeCompare(b.period));
    return owed;
  }

  private async requireOwnerEmail(shop: ShopRow): Promise<string> {
    const owner = await this.db.query.users.findFirst({
      where: eq(users.id, shop.ownerId),
      columns: { email: true },
    });
    if (!owner?.email) {
      throw new BadRequestException(
        'The shop owner has no email on file, so a confirmation code cannot be sent.',
      );
    }
    return owner.email;
  }

  // ── Internal helpers shared with other modules ───────────────
  async requireById(id: string): Promise<ShopRow> {
    const shop = await this.db.query.shops.findFirst({
      where: eq(shops.id, id),
    });
    if (!shop) {
      throw new NotFoundException('Shop not found');
    }
    return shop;
  }

  async requireByHandle(handle: string): Promise<ShopRow> {
    const shop = await this.db.query.shops.findFirst({
      where: eq(shops.handle, handleize(handle)),
    });
    if (!shop) {
      throw new NotFoundException('Shop not found');
    }
    return shop;
  }

  /**
   * Like `requireByHandle`, but for buyer-facing routes: a shop that has been
   * switched off is invisible to buyers. The `ShopOffline` error code lets
   * the storefront render a dedicated "temporarily closed" page.
   *
   * Suspending already forces `live` false, so the second check is belt and
   * braces - but it is the one thing here that must never be wrong, so it
   * does not rely on the two columns staying in step.
   */
  async requireLiveByHandle(handle: string): Promise<ShopRow> {
    const shop = await this.requireByHandle(handle);
    if (!shop.live || shop.suspendedAt) {
      throw new HttpException(
        {
          statusCode: HttpStatus.FORBIDDEN,
          error: 'ShopOffline',
          message: 'This shop is currently offline.',
        },
        HttpStatus.FORBIDDEN,
      );
    }
    return shop;
  }

  /** True if `handle` is unused by any shop other than `exceptId`. */
  async isHandleFree(handle: string, exceptId?: string): Promise<boolean> {
    const normalized = handleize(handle);
    const existing = await this.db.query.shops.findFirst({
      where: exceptId
        ? and(eq(shops.handle, normalized), ne(shops.id, exceptId))
        : eq(shops.handle, normalized),
      columns: { id: true },
    });
    return !existing;
  }
}
