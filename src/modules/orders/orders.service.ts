import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import {
  PENDING_ORDER_STATUSES,
  type OrderStatusFilter,
} from './dto/order-query.dto';
import { commerceUnitPrice, resellerVariantCombinations, type CommerceMode } from '../../common/commerce/commerce';
import { ConfigService } from '@nestjs/config';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import { centsToDollars, dollarsToCents } from '../../common/utils/money.util';
import {
  deliveryCentsTo,
  resolveDelivery,
  sameDistrict,
  type ProductDeliveryPolicy,
  type ShopDeliveryPolicy,
} from '../../common/constants/delivery';
import {
  DELIVERY_LINE_NAME,
  orderLineKind,
  productLines,
} from '../../common/utils/order-line.util';
import {
  CREDIT_EXHAUSTED_MESSAGE,
  FREE_ORDER_CAP,
  FREE_TIER_LIMIT_MESSAGE,
  PLATFORM_FREE,
  salesFeeBp,
} from '../../common/constants/billing';
import { creditPosition } from '../subscriptions/credit-balance';
import { DRIZZLE } from '../../database/database.constants';
import type { DrizzleDB } from '../../database/drizzle.types';
import {
  resellerListings,
  tradeQuotes,
  combos,
  courierWebhookEvents,
  subscriptions,
  orderAmountAdjustments,
  orderItems,
  orders,
  products,
  shops,
  users,
  type CourierWebhookEventRow,
  type OrderRow,
  type ProductRow,
} from '../../database/schema';
import type { OrderStatus, SalesChannel } from '../../database/schema/enums';
import { CustomersService } from '../customers/customers.service';
import type { CheckoutCaller } from '../risk/checkout-caller';
import { PhoneProofService } from '../risk/phone-proof.service';
import { EmailProofService } from '../risk/email-proof.service';
import {
  RISK_WINDOW_HOURS,
  RiskService,
  type CheckoutRisk,
} from '../risk/risk.service';
import {
  GatewayCheckoutService,
  type CollectingGateway,
} from '../gateways/gateway-checkout.service';
import { CarrybeeBookingUncertain, CarrybeeService } from '../gateways/carrybee.service';
import {
  CARRYBEE_EVENTS,
  CARRYBEE_STATUS_EFFECTS,
  type CarrybeeWebhookBody,
  type CourierEffect,
} from '../gateways/carrybee-events';
import { CourierSettingsService } from '../gateways/courier-settings.service';
import { ShopCourierStoresService } from '../gateways/shop-courier-stores.service';
import { NotificationsService } from '../notifications/notifications.service';
import { MessagesService } from '../chat/messages.service';
import { PaymentMethodsService } from '../settlements/payment-methods.service';
import {
  ShopCouponsService,
  normalizeCouponPhone,
  type CouponBasis,
} from '../shop-coupons/shop-coupons.service';
import type { CouponQuoteResponse } from '../shop-coupons/dto/shop-coupon.response';
import type { PaymentMethodRow, ShopCouponRow } from '../../database/schema';
import type { CheckoutDto, CouponQuoteDto } from './dto/checkout.dto';
import { BuyerOrderDetailResponse } from './dto/buyer-order-detail.response';
import { CheckoutResultResponse } from './dto/checkout-result.response';
import { OrderListResponse } from './dto/order-list.response';
import type { CancelReason } from '../../database/schema/enums';
import { RefundsService } from '../refunds/refunds.service';
import { OrderResponse } from './dto/order.response';
import {
  summarizeSellerOrders,
  type SellerOrderAttention,
} from './seller-order-attention';
import {
  ORDER_DEADLINES,
  TERMINAL_STATUSES,
  orderDeadline,
  withinSellerEditWindow,
} from './order-deadlines';

/**
 * Allowed forward transitions for the order pipeline.
 *
 * 'HandedOver' is where the shop's authority ends. Everything up to it is the
 * seller's to drive by hand; past it only the courier can move the order (see
 * SELLER_ADVANCEABLE and `applyCourierEffect`), because a shop that can mark
 * its own orders shipped, delivered or cancelled can steer them around the
 * sales meter it is billed on.
 */
const STATUS_FLOW: Record<OrderStatus, OrderStatus | null> = {
  New: 'Confirmed',
  Confirmed: 'Packed',
  Packed: 'HandedOver',
  HandedOver: 'Shipped',
  Shipped: 'Delivered',
  Delivered: null,
  Cancelled: null,
  Exchanged: null,
};

/**
 * The steps a seller may take by hand. 'Shipped' and 'Delivered' are missing
 * on purpose - those arrive from the courier's webhook, or from a status
 * refresh against the courier's API, and from nowhere else.
 */
const SELLER_ADVANCEABLE: readonly OrderStatus[] = [
  'New',
  'Confirmed',
  'Packed',
];

/** Statuses from which an order may still be cancelled (before it's packed). */
const CANCELLABLE: readonly OrderStatus[] = ['New', 'Confirmed'];

/**
 * Statuses a seller may set by hand while inside the edit window.
 *
 * The same set the pipeline already lets them drive, but reachable in any
 * order rather than one forward step at a time - which is what makes a
 * mis-click fixable. 'Shipped' and 'Delivered' are still absent, and still for
 * the reason at the top of this file: they are the courier's to report, and a
 * shop that could set them could steer its own billing.
 */
const SELLER_SETTABLE: readonly OrderStatus[] = [
  'New',
  'Confirmed',
  'Packed',
  'HandedOver',
];

/** Statuses a buyer may self-cancel from - only before the seller confirms. */
const BUYER_CANCELLABLE: readonly OrderStatus[] = ['New'];

/** Statuses from which the seller may book the parcel with the courier. */
const COURIER_BOOKABLE: readonly OrderStatus[] = ['Confirmed', 'Packed'];

/**
 * Statuses at which the seller may still propose an amount change: before the
 * parcel leaves their hands. Past handover the total is locked (a courier COD
 * amount is fixed at booking and money has effectively started moving).
 */
const AMOUNT_ADJUSTABLE: readonly OrderStatus[] = [
  'New',
  'Confirmed',
  'Packed',
];

/**
 * How often unprocessed courier callbacks are retried, and how many times
 * before one is left for a human. Five minutes is well inside the window that
 * matters - a parcel's next event is minutes to hours away - and eight
 * attempts spans over half an hour of whatever was briefly broken.
 */
const WEBHOOK_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

/**
 * How often the deadline sweep runs, and how many orders one pass will take
 * on. Fifteen minutes is far finer than the shortest deadline it enforces
 * (72 hours), so nothing waits meaningfully longer than it should, and the
 * batch cap keeps a backlog - the first run after this ships, most of all -
 * from turning into one enormous transaction.
 */
const DEADLINE_SWEEP_INTERVAL_MS = 15 * 60 * 1000;
const DEADLINE_SWEEP_BATCH = 200;
/**
 * How long after boot the first sweep runs.
 *
 * An interval restarts with the process, so on its own it means a project
 * deploying more often than the interval never sweeps at all. A delay
 * guarantees one pass per deploy; the length of it is what keeps a rapid
 * redeploy - a superseded build torn down in seconds - from firing several in
 * a row at the same backlog. Offset from the refund poll so the two do not
 * land together on a cold start.
 */
const DEADLINE_SWEEP_BOOT_DELAY_MS = 45_000;
const MAX_WEBHOOK_ATTEMPTS = 8;
/** Cap per sweep so a backlog can't monopolise a tick. */
const WEBHOOK_SWEEP_BATCH = 200;

/** Buyer-facing copy for status-change notifications. */
const STATUS_NOTIFICATION: Partial<Record<OrderStatus, string>> = {
  Confirmed: 'has been confirmed by the seller',
  Packed: 'has been packed and is getting ready to ship',
  HandedOver: 'has been handed to the courier',
  Shipped: 'is on its way',
  Delivered: 'has been delivered - enjoy!',
};

/** The transaction handle used inside `checkout`. */
type OrdersTx = Parameters<Parameters<DrizzleDB['transaction']>[0]>[0];

/**
 * How a cart is placed for delivery: the shop's own coverage (which items
 * without a choice of their own follow), and whether a blank district is a
 * refusal (checkout) or simply not known yet (a coupon preview).
 */
interface CartDelivery {
  shop: ShopDeliveryPolicy;
  strict: boolean;
}

/** "৳1,500" from integer cents - buyer-facing money in notification copy. */
function formatBdt(cents: number): string {
  return `৳${centsToDollars(cents).toLocaleString('en-US')}`;
}

/** Reduce any BD phone format to the bare national number (same rule as the
 *  notifications matcher), so an order's phone can be matched to a buyer row. */
function normalizePhone(raw: string | null | undefined): string {
  return (raw ?? '').replace(/\D/g, '').replace(/^880/, '').replace(/^0+/, '');
}

/**
 * How far back "already ordered this" looks. Deliberately the same window the
 * risk gates use, so a buyer meets one consistent idea of "recently" across
 * checkout rather than two that expire at different moments.
 *
 * A rolling window rather than a calendar day on purpose: a day boundary makes
 * the rule arbitrary either side of midnight - an order at 11pm blocks nothing
 * an hour later, while one at 1am blocks all day.
 */
export function repeatItemWindowStart(now: number = Date.now()): Date {
  return new Date(now - RISK_WINDOW_HOURS * 60 * 60 * 1000);
}

/**
 * Units to move for one exact variant selection. New products resolve this to
 * a combination counter; legacy products still resolve it to any per-option
 * counters the seller chose to track.
 */
interface VariantDeduction {
  productId: string;
  variantPick: Record<string, string>;
  combinationId?: string | null;
  units: number;
}

/** Priced line items + stock deductions computed for one checkout. */
interface CheckoutCart {
  /** Order total in cents including delivery (lines always sum to this). */
  totalCents: number;
  /** Delivery charge included in the total (0 = free delivery). */
  deliveryCents: number;
  /** Physical units leaving stock - shown as the order's qty. */
  totalUnits: number;
  /** Per-product stock decrements to apply. */
  deductions: { productId: string; units: number }[];
  /** Per-option decrements, on top of the product-level ones above. */
  variantDeductions: VariantDeduction[];
  lines: {
    productId: string | null;
    name: string;
    qty: number;
    /**
     * Physical units this line takes out of stock - `qty` × the pack size,
     * so it only differs from `qty` for multi-buy packs. Null on the lines
     * that aren't stock at all (delivery, coupon, combo adjustment).
     */
    units: number | null;
    unitPriceCents: number;
    variant: string | null;
    /** `{ groupId: optionId }` of what was picked - null when no variants. */
    variantPick: Record<string, string> | null;
    /** Exact matrix row used; null identifies legacy per-option inventory. */
    variantCombinationId?: string | null;
  }[];
}

@Injectable()
export class OrdersService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OrdersService.name);
  private webhookSweepTimer?: NodeJS.Timeout;
  private deadlineSweepTimer?: NodeJS.Timeout;
  private deadlineBootTimer?: NodeJS.Timeout;

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly customers: CustomersService,
    private readonly risk: RiskService,
    private readonly phoneProof: PhoneProofService,
    private readonly emailProof: EmailProofService,
    private readonly paymentMethods: PaymentMethodsService,
    private readonly notifications: NotificationsService,
    private readonly gatewayCheckout: GatewayCheckoutService,
    private readonly carrybee: CarrybeeService,
    private readonly courierSettings: CourierSettingsService,
    private readonly courierStores: ShopCourierStoresService,
    private readonly config: ConfigService,
    private readonly messages: MessagesService,
    private readonly shopCoupons: ShopCouponsService,
    private readonly refunds: RefundsService,
  ) {}

  onModuleInit(): void {
    // Picks up callbacks whose inline processing failed. Nothing depends on
    // this for the happy path - it exists so a transient fault costs a delay
    // rather than a delivery nobody ever hears about.
    this.webhookSweepTimer = setInterval(() => {
      void this.sweepCourierWebhooks();
    }, WEBHOOK_SWEEP_INTERVAL_MS);
    this.webhookSweepTimer.unref();
    void this.sweepCourierWebhooks();

    /* The order deadlines (see order-deadlines.ts). The interval alone would
       be a trap: it restarts with the process, so deploying more often than
       fifteen minutes would mean deadlines were never enforced at all. The
       delayed first pass guarantees one per deploy without letting a
       superseded build fire one on its way out. */
    this.deadlineBootTimer = setTimeout(() => {
      // Said out loud once per deploy. A sweep that finds nothing is silent,
      // which is right - but it makes "the job is running" and "the job has
      // been dead for a month" look identical in the logs, and that is the
      // exact failure this boot pass exists to prevent.
      this.logger.log('Deadline sweep: first pass after boot');
      void this.sweepOrderDeadlines();
    }, DEADLINE_SWEEP_BOOT_DELAY_MS);
    this.deadlineBootTimer.unref();
    this.deadlineSweepTimer = setInterval(() => {
      void this.sweepOrderDeadlines();
    }, DEADLINE_SWEEP_INTERVAL_MS);
    this.deadlineSweepTimer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.webhookSweepTimer);
    clearTimeout(this.deadlineBootTimer);
    clearInterval(this.deadlineSweepTimer);
  }

  /**
   * Inline product-page checkout - a single product (with optional variant
   * selection and multi-buy pack) or a combo offer. Runs in a transaction
   * that locks the shop row, serializing checkouts per shop so reference
   * allocation and stock arithmetic cannot race; stock updates are still
   * guarded (`stock >= n`) as defense in depth.
   *
   * Payment truth: COD and direct-transfer methods create the order as
   * 'Due' (money not yet verified in hand); a gateway method creates it as
   * 'Pending' and returns a `paymentUrl` to the hosted checkout (bKash or
   * SSLCommerz) - the order only becomes 'Paid' when that gateway confirms
   * the money. With the 15% pre-payment plan the gateway collects only the
   * advance and the order lands on 'Due' for the balance.
   */
  /**
   * Which identity steps this checkout will ask for, so the storefront can say
   * so before the buyer hits the button rather than after.
   * Advisory only - `checkout` re-runs the same assessment and enforces it.
   *
   * `cod` is taken on trust here where checkout reads it off the catalogue,
   * which is the right trade for an advisory answer: the worst a lie can do is
   * promise the buyer a step they then do not meet, or fail to warn them of
   * one they do.
   *
   * `codAvailable` is only worked out for a signed-in caller. Answered for
   * anyone, it would tell whoever types in a number whether that number
   * ordered a given item today. A guest is told `true`, and checkout still
   * refuses a repeat cash-on-delivery order from them with `COD_UNAVAILABLE`.
   */
  async preflight(
    dto: {
      shopId: string;
      phone?: string;
      email?: string;
      cod?: boolean;
      productIds?: string[];
    },
    caller: CheckoutCaller,
  ): Promise<CheckoutRisk & { codAvailable: boolean }> {
    const codAvailable =
      !caller.accountId ||
      !dto.productIds?.length ||
      !(await this.orderedRecently(
        this.db,
        dto.shopId,
        { phone: dto.phone, email: dto.email },
        dto.productIds,
        caller.accountId,
      ));
    const risk = await this.risk.assessCheckout({
      phone: dto.phone,
      email: dto.email,
      ip: caller.ip,
      device: caller.device,
      accountId: caller.accountId,
      cashOnDelivery: dto.cod ?? false,
    });
    // The shop's own door policy sits alongside the platform's spam gates: a
    // guest at a signed-in-only shop is asked to sign in whatever the risk
    // window says, and told so here rather than at the button.
    const shopLogin =
      !caller.accountId && (await this.shopRequiresLogin(dto.shopId));
    const merged: CheckoutRisk = shopLogin
      ? {
          ...risk,
          requireLogin: true,
          reason: risk.reason ?? 'shop_login_only',
        }
      : risk;
    // Do not advertise a step the buyer could not complete.
    return this.phoneProof.canDeliver
      ? { ...merged, codAvailable }
      : { ...merged, requirePhoneVerification: false, codAvailable };
  }

  /**
   * Does this shop take orders from signed-in buyers only?
   *
   * Read outside the checkout transaction on purpose: this decides what to
   * *ask* the buyer, and asking early is the whole point - the seller's answer
   * cannot change between here and the lock in any way that matters, and a
   * buyer sent to sign in after filling a payment screen would rightly read it
   * as a refusal.
   */
  private async shopRequiresLogin(shopId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ requireBuyerLogin: shops.requireBuyerLogin })
      .from(shops)
      .where(eq(shops.id, shopId));
    return !!row?.requireBuyerLogin;
  }

  async checkout(
    dto: CheckoutDto,
    caller: CheckoutCaller = { ip: null, device: null, accountId: null },
  ): Promise<CheckoutResultResponse> {
    const reseller = await this.resellerCheckoutContext(dto, caller.accountId);
    await this.validateTradeQuote(dto, caller.accountId);
    if (!reseller && dto.commerceMode && dto.commerceMode !== 'retail' && !caller.accountId) {
      throw new ForbiddenException('Sign in to place reseller or wholesale orders.');
    }
    // Ahead of the identity gates, because the gates need to know how this
    // order is paid for. The catalog is platform-managed: the code must be
    // live right now, so a method removed by an operator disappears from
    // checkout immediately.
    const method = await this.paymentMethods.findEnabledByCode(
      dto.paymentMethod,
    );
    if (!method) {
      throw new BadRequestException(
        'That payment method is not available - please pick another.',
      );
    }
    await this.assertGatewayAvailable(method);
    // Suppliers may collect reseller orders in cash, then remit the full
    // reseller margin without a wholesale sales fee. Split advances remain
    // unavailable so the margin cannot be stranded across two collectors.
    if (reseller && dto.paymentPlan) throw new BadRequestException('Reseller orders are paid in full - online, or in cash on delivery.');
    const usesCodProtection = dto.paymentPlan !== undefined;
    const wantsCodAdvance = dto.paymentPlan === 'cod_advance';
    const checkoutKind = usesCodProtection ? 'cod' : method.kind;
    if (usesCodProtection && method.kind === 'cod') {
      throw new BadRequestException(
        'Choose bKash or SSLCommerz for the 15% advance payment.',
      );
    }
    /**
     * Nothing at all is collected before this parcel is dispatched. Not the
     * same as "the buyer chose the COD track": the 15% advance is on that
     * track and still moves real money through a gateway first, which is
     * exactly the assurance the code step below stands in for.
     */
    const cashOnDelivery = method.kind === 'cod' && !usesCodProtection;

    // Ahead of the identity gates on purpose: being told cash on delivery is
    // off for this order is worth knowing before being asked to sign in and
    // prove a phone for it. Re-run under the shop lock below, which is what
    // makes it race-proof - this pass is for the buyer, that one is for
    // correctness.
    if (cashOnDelivery) {
      await this.assertCodAllowed(
        this.db,
        dto.shopId,
        dto.contact,
        await this.checkoutProductIds(dto),
        caller.accountId,
      );
    }

    /**
     * Identity gates, before any of the pricing work. None of them refuses the
     * order or narrows how it may be paid for - they ask the buyer to say who
     * they are, and the codes are what the storefront switches on to open the
     * right prompt. Answer them and the same order goes through unchanged.
     */
    // The seller's own door policy, and the first thing asked because it
    // applies to every order at this shop rather than to this buyer's history.
    if (!caller.accountId && (await this.shopRequiresLogin(dto.shopId))) {
      throw new ForbiddenException({
        code: 'SIGN_IN_REQUIRED',
        message:
          'This shop accepts orders from signed-in customers only. Please sign in to place your order.',
      });
    }

    const subject = {
      phone: dto.contact.phone,
      email: dto.contact.email,
      ip: caller.ip,
      device: caller.device,
      accountId: caller.accountId,
      cashOnDelivery,
    };
    const risk = await this.risk.assessCheckout(subject);

    if (risk.requireLogin) {
      throw new ForbiddenException({
        code: 'SIGN_IN_REQUIRED',
        message:
          'Please sign in to confirm this order - another order was just placed with these details.',
      });
    }
    // Only ask for a code that can actually be delivered. With no SMS gateway
    // configured this step would be a wall with no door, and being signed in
    // is already the larger part of the proof - so it is skipped rather than
    // turned into a dead end.
    //
    // The proof names the number it was issued for, so on a Cash-on-Delivery
    // order it is already the delivery number that has to be confirmed - the
    // buyer cannot answer a code at one number and ship to another.
    if (
      risk.requirePhoneVerification &&
      this.phoneProof.canDeliver &&
      !(await this.phoneProof.holds(dto.phoneProof, dto.contact.phone))
    ) {
      throw new ForbiddenException({
        code: 'PHONE_VERIFICATION_REQUIRED',
        message: cashOnDelivery
          ? 'Please confirm the phone number this order will be delivered to.'
          : 'Please confirm your phone number to place this order.',
      });
    }

    /**
     * Money is about to change hands, so the address the receipt, the payment
     * trail and any refund conversation depend on has to be one the buyer can
     * actually open. Applies to the 15% advance exactly as it does to paying
     * in full - both take money now - and never to plain Cash on Delivery,
     * where nothing is collected until the parcel is in their hands.
     *
     * A signed-in buyer whose account email is already verified has answered
     * this once and is not asked again; everyone else answers a code or
     * follows the emailed link, and carries the proof back on the retry.
     */
    if (method.kind !== 'cod') {
      const orderEmail = dto.contact.email?.trim();
      if (!orderEmail) {
        throw new ForbiddenException({
          code: 'EMAIL_VERIFICATION_REQUIRED',
          message: 'Add your email address to pay online.',
        });
      }
      if (
        !(await this.emailProof.satisfies(
          orderEmail,
          dto.emailProof,
          caller.accountId,
        ))
      ) {
        throw new ForbiddenException({
          code: 'EMAIL_VERIFICATION_REQUIRED',
          message: 'Please confirm your email address to pay online.',
        });
      }
    }
    // Exactly one of the three order shapes: a single product, a combo, or a
    // cart of products (all from this one shop).
    const shapes = [dto.productId, dto.comboId, dto.items].filter(Boolean);
    if (shapes.length !== 1) {
      throw new BadRequestException(
        'Provide a product, a combo, or a cart of items to order.',
      );
    }

    const payStatus = method.gateway !== 'none' ? 'Pending' : 'Due';

    const order = await this.db.transaction(async (tx) => {
      // Lock the shop row: all concurrent checkouts for this shop queue here,
      // which makes the "#NNNN" reference and stock math race-free.
      const [shop] = await tx
        .select({
          live: shops.live,
          businessType: shops.businessType,
          deliveryMode: shops.deliveryMode,
          plan: shops.plan,
          ownerId: shops.ownerId,
          codAdvanceEnabled: shops.codAdvanceEnabled,
          paymentMethods: shops.paymentMethods,
          deliveryCoverage: shops.deliveryCoverage,
          deliveryCity: shops.deliveryCity,
          deliveryInsideCents: shops.deliveryInsideCents,
          deliveryOutsideCents: shops.deliveryOutsideCents,
        })
        .from(shops)
        .where(eq(shops.id, dto.shopId))
        .for('update');
      // A switched-off shop is closed to buyers - no orders either.
      if (!shop?.live) {
        throw new ForbiddenException('This shop is currently offline.');
      }
      if (!shop.paymentMethods.includes(checkoutKind)) {
        throw new BadRequestException(
          'That payment method is not enabled for this shop - please pick another.',
        );
      }
      if (usesCodProtection && !shop.codAdvanceEnabled) {
        throw new BadRequestException(
          'This shop does not currently offer 15% advance payment.',
        );
      }

      await this.assertNotOwnShop(
        tx,
        shop.ownerId,
        dto.contact,
        caller.accountId,
      );

      // Free tier: a shop may take 10 orders as a trial; the order that fills
      // the last slot still goes through, then the shop is deactivated until
      // the seller subscribes.
      let priorOrders = 0;
      if (!PLATFORM_FREE && shop.plan === 'free') {
        priorOrders = await this.lifetimeOrderCount(tx, dto.shopId);
        if (priorOrders >= FREE_ORDER_CAP) {
          throw new ForbiddenException(FREE_TIER_LIMIT_MESSAGE);
        }
      }

      // Pre-paid credit, checked under the same lock for the same reason the
      // free quota is: the hourly billing sweep would let a shop sell far past
      // a balance it has already paid for. The order that takes the balance to
      // zero still completes - it is the next one that is refused.
      const credit = await creditPosition(tx, dto.shopId);
      if (credit && credit.balanceCents <= 0) {
        throw new ForbiddenException(CREDIT_EXHAUSTED_MESSAGE);
      }

      const hasLocation = Boolean(dto.address.line?.trim() || dto.address.geo);
      if (
        !dto.contact.name.trim() ||
        !dto.contact.phone.trim() ||
        !hasLocation
      ) {
        throw new BadRequestException(
          'Name, phone and a delivery address (or map pin) are required',
        );
      }

      // Build the priced line items + stock deductions for the picked flow.
      // A partial payment is still the product's COD track; bKash/card only
      // collects the advance. Validate product availability against COD rather
      // than requiring sellers to enable full online payment too.
      const delivery: CartDelivery = { shop, strict: true };
      const cart = dto.items
        ? await this.buildItemsCart(tx, dto, checkoutKind, delivery)
        : dto.comboId
          ? await this.buildComboCart(tx, dto, checkoutKind, delivery)
          : await this.buildProductCart(tx, dto, checkoutKind, delivery);

      let buyerShop: { name: string; handle: string; supportPhone?: string; supportEmail?: string } | undefined;
      let resellerMarginCents = 0;
      if (reseller) {
        const [listing] = await tx.select().from(resellerListings).where(eq(resellerListings.id, reseller.id)).for('update');
        const resellerShop = listing && await tx.query.shops.findFirst({ where: eq(shops.id, listing.shopId) });
        const source = listing && await tx.query.products.findFirst({ where: eq(products.id, listing.productId) });
        if (!listing?.active || !resellerShop?.live || !source || source.shopId !== dto.shopId || !source.commerce.channels.includes('reseller')) throw new ConflictException('This reseller offer is unavailable.');
        buyerShop = { name: resellerShop.name, handle: resellerShop.handle, supportPhone: resellerShop.supportPhone ?? undefined, supportEmail: resellerShop.supportEmail ?? undefined };
        const cost = source.commerce.resellerPriceCents;
        if (cost == null || listing.sellingPriceCents < cost) throw new ConflictException('The supplier price has changed. This offer needs to be updated.');
        const line = cart.lines.find((line) => line.productId === source.id)!;
        const customerPick = this.priceProductPick({ ...source, priceCents: listing.sellingPriceCents, commerce: { channels: ['retail'] },
          variantCombinations: resellerVariantCombinations(source, listing.sellingPriceCents) },
          { qty: dto.qty ?? 1, variant: dto.variant }, null, 'retail');
        resellerMarginCents = (customerPick.line.unitPriceCents - line.unitPriceCents) * line.qty;
        line.unitPriceCents = customerPick.line.unitPriceCents;
        cart.totalCents += resellerMarginCents;
      }
      if (dto.tradeQuoteId) {
        const consumed = await tx.update(tradeQuotes).set({ usedAt: new Date() }).where(and(eq(tradeQuotes.id, dto.tradeQuoteId), isNull(tradeQuotes.usedAt), eq(tradeQuotes.status, 'accepted'))).returning();
        if (!consumed.length) throw new ConflictException('This quotation has already been used.');
      }

      if (!Number.isSafeInteger(cart.totalCents) || cart.totalCents > 2_147_483_647) throw new BadRequestException('This order exceeds the maximum supported value. Split it into smaller orders.');

      // The authoritative pass, under the shop lock that serializes checkouts
      // for this shop - which is what actually stops a double-tapped button
      // placing two cash-on-delivery orders. Reads the priced cart, so it sees
      // a combo's members however the request named them. Before any stock
      // moves.
      if (cashOnDelivery) {
        await this.assertCodAllowed(
          tx,
          dto.shopId,
          dto.contact,
          [
            ...new Set(
              cart.lines
                .map((l) => l.productId)
                .filter((id): id is string => id !== null),
            ),
          ],
          caller.accountId,
        );
      }

      // A coupon takes money off the item subtotal (never delivery - the
      // seller still owes the courier that). A code that doesn't apply is
      // ignored rather than failing the order: the storefront previews it and
      // shows the exact discount before the buyer commits, so a race here
      // (the code expiring mid-checkout) should still place the order.
      const applied = await this.applyCoupon(tx, dto, cart);
      const advanceCents = wantsCodAdvance
        ? Math.max(1, Math.round((cart.totalCents * 15) / 100))
        : 0;

      const placedAt = new Date();
      const reference = await this.nextReference(tx, dto.shopId);

      // Guarded decrement: even though the shop lock serializes checkouts,
      // never let stock go negative if anything else touches it.
      for (const d of cart.deductions) {
        const updated = await tx
          .update(products)
          .set({ stock: sql`${products.stock} - ${d.units}` })
          .where(
            and(eq(products.id, d.productId), gte(products.stock, d.units)),
          )
          .returning({ id: products.id });
        if (!updated.length) {
          throw new ConflictException('Not enough stock for this quantity');
        }
      }
      // Options that carry their own counter come off it too - the product
      // total above is the ceiling, this is the per-choice availability.
      await this.applyVariantStock(tx, cart.variantDeductions, -1);

      const customerId = await this.customers.recordOrder(tx, {
        shopId: dto.shopId,
        name: dto.contact.name,
        email: dto.contact.email ?? `${dto.contact.phone}@phone.local`,
        phone: dto.contact.phone,
        city: dto.address.area,
        amountCents: cart.totalCents,
        placedAt,
      });

      const [order] = await tx
        .insert(orders)
        .values({
          reference,
          shopId: dto.shopId,
          deliveryMode: shop.deliveryMode,
          customerId,
          // Who placed it, when they were signed in. This is what makes the
          // order theirs for good - the email below records what they typed,
          // not who they are.
          userId: caller.accountId,
          customerName: dto.contact.name,
          email: dto.contact.email ?? `${dto.contact.phone}@phone.local`,
          phone: dto.contact.phone,
          qty: cart.totalUnits,
          totalCents: cart.totalCents,
          deliveryCents: cart.deliveryCents,
          status: 'New',
          pay: payStatus,
          paymentMethod: dto.paymentMethod,
          platformFeeBp: salesFeeBp(shop.businessType),
          mobileBankApp: dto.mobileBankApp,
          advanceCents,
          channel: 'Store',
          commerceMode: dto.commerceMode ?? 'retail',
          buyerShop,
          resellerShopId: reseller?.shopId,
          resellerListingId: reseller?.id,
          resellerMarginCents,
          tradeQuoteId: dto.tradeQuoteId,
          couponCode: applied?.coupon.code ?? null,
          discountCents: applied?.discountCents ?? 0,
          address: {
            line: dto.address.line,
            area: dto.address.area,
            pincode: dto.address.pincode,
            geo: dto.address.geo as never,
          },
          placedAt,
        })
        .returning();

      await tx.insert(orderItems).values(
        cart.lines.map((line) => ({
          orderId: order.id,
          productId: line.productId,
          name: line.name,
          qty: line.qty,
          units: line.units,
          unitPriceCents: line.unitPriceCents,
          variant: line.variant,
          variantPick: line.variantPick,
          variantCombinationId: line.variantCombinationId ?? null,
        })),
      );

      // Claim the redemption under the same lock that priced it, so the last
      // use of a capped code can't be handed to two buyers at once.
      if (applied) {
        await this.shopCoupons.redeem(tx, applied.coupon, {
          orderId: order.id,
          phone: normalizeCouponPhone(dto.contact.phone),
          discountCents: applied.discountCents,
        });
      }

      // Filling the free-tier order quota deactivates the shop (this order
      // stands).
      if (
        !PLATFORM_FREE &&
        shop.plan === 'free' &&
        priorOrders + 1 >= FREE_ORDER_CAP
      ) {
        await tx
          .update(shops)
          .set({ live: false })
          .where(eq(shops.id, dto.shopId));
      }

      // Same for the order that spends the last of the credit: it stands, and
      // the shop closes behind it until the seller tops up.
      if (credit && credit.balanceCents - order.totalCents <= 0) {
        await tx
          .update(shops)
          .set({ live: false })
          .where(eq(shops.id, dto.shopId));
        await tx
          .update(subscriptions)
          .set({ creditExhaustedAt: new Date() })
          .where(eq(subscriptions.shopId, dto.shopId));
      }

      // Gateway orders notify once the payment is confirmed instead.
      if (payStatus !== 'Pending') {
        await this.notifications.orderEvent(
          tx,
          order,
          'order_placed',
          `Order ${order.reference} placed`,
          `Your order has been placed. ${
            method.kind === 'cod'
              ? 'Pay in cash when it arrives.'
              : 'The seller will confirm your payment shortly.'
          }`,
        );
      }
      return order;
    });

    // The order stands, so it counts against the next one from this buyer.
    // Recorded after the commit and never allowed to fail the checkout: a
    // ledger write is not worth losing a placed order over.
    void this.risk.record('order', subject).catch(() => undefined);

    // Hosted-gateway leg runs after the commit (never hold a DB transaction
    // across an external HTTP call). If the gateway cannot open a payment the
    // pending order is voided again - stock and customer stats roll back.
    //
    // The amount is the advance when the buyer picked the 15% pre-payment and
    // the full total otherwise, so the same branch serves both plans.
    if (method.gateway !== 'none') {
      try {
        const paymentUrl = await this.openGatewayPayment(
          order,
          method.gateway,
          order.advanceCents || order.totalCents,
        );
        return this.checkoutResult(order, dto, { paymentUrl });
      } catch (err) {
        await this.voidPendingOrder(order.id);
        throw err;
      }
    }

    return this.checkoutResult(order, dto, {});
  }

  /**
   * Evaluate `dto.couponCode` against the priced cart and, if it applies, add
   * the negative discount line and lower the total. Returns what was applied
   * so the caller can record it on the order and claim the redemption.
   *
   * The discount line keeps the invariant every other line relies on: the
   * line totals always sum to the order total, which is what cancel-restock,
   * settlements and reporting read.
   */
  private async applyCoupon(
    tx: OrdersTx,
    dto: CheckoutDto,
    cart: CheckoutCart,
  ): Promise<{ coupon: ShopCouponRow; discountCents: number } | null> {
    if (!dto.couponCode?.trim()) return null;

    const result = await this.shopCoupons.evaluate(
      tx,
      dto.shopId,
      dto.couponCode,
      this.couponBasis(cart, {
        comboId: dto.comboId,
        phone: normalizeCouponPhone(dto.contact.phone),
      }),
    );
    if (!('discountCents' in result)) return null;

    cart.lines.push({
      productId: null,
      name: `Coupon ${result.coupon.code}`.slice(0, 200),
      qty: 1,
      units: null,
      unitPriceCents: -result.discountCents,
      variant: result.coupon.description?.slice(0, 240) ?? null,
      variantPick: null,
    });
    cart.totalCents -= result.discountCents;
    return result;
  }

  /**
   * Describe a priced cart to the coupon rules. `itemsSubtotalCents` excludes
   * delivery (and is already net of any combo discount); `valueByProduct` is
   * what a product-scoped code measures itself against.
   */
  private couponBasis(
    cart: CheckoutCart,
    opts: { comboId?: string; phone: string },
  ): CouponBasis {
    const valueByProduct = new Map<string, number>();
    for (const line of cart.lines) {
      if (!line.productId) continue;
      valueByProduct.set(
        line.productId,
        (valueByProduct.get(line.productId) ?? 0) +
          line.unitPriceCents * line.qty,
      );
    }
    return {
      itemsSubtotalCents: cart.totalCents - cart.deliveryCents,
      valueByProduct,
      comboId: opts.comboId,
      phone: opts.phone,
    };
  }

  /**
   * Storefront preview: price the buyer's cart exactly as checkout would and
   * report what the code takes off, without touching stock or redemptions.
   *
   * It runs the same cart builders as the real checkout, so the number shown
   * is the number charged. Payment-method checks are skipped - the buyer may
   * not have picked one yet, and the method can't change the discount.
   */
  async quoteCoupon(dto: CouponQuoteDto, accountId: string | null = null): Promise<CouponQuoteResponse> {
    if (dto.resellerListingId || dto.tradeQuoteId) throw new BadRequestException('Coupons do not apply to reseller offers or negotiated quotations.');
    if (dto.commerceMode && dto.commerceMode !== 'retail' && !accountId) throw new ForbiddenException('Sign in to price supply orders.');
    const shapes = [dto.productId, dto.comboId, dto.items].filter(Boolean);
    if (shapes.length !== 1) {
      throw new BadRequestException(
        'Provide a product, a combo, or a cart of items to price.',
      );
    }
    // A read-only transaction: the builders take a tx, and rolling it back
    // guarantees a preview can never leave anything behind.
    return this.db.transaction(async (tx) => {
      const checkoutish = {
        ...dto,
        address: { line: '', area: dto.area ?? '', pincode: '' },
      } as unknown as CheckoutDto;

      const [shop] = await tx
        .select({
          deliveryCoverage: shops.deliveryCoverage,
          deliveryCity: shops.deliveryCity,
          deliveryInsideCents: shops.deliveryInsideCents,
          deliveryOutsideCents: shops.deliveryOutsideCents,
        })
        .from(shops)
        .where(eq(shops.id, dto.shopId));
      if (!shop) throw new NotFoundException('Shop not found');
      // Not strict: a buyer may ask about a code before choosing a district.
      const delivery: CartDelivery = { shop, strict: false };
      const cart = dto.items
        ? await this.buildItemsCart(tx, checkoutish, null, delivery)
        : dto.comboId
          ? await this.buildComboCart(tx, checkoutish, null, delivery)
          : await this.buildProductCart(tx, checkoutish, null, delivery);

      const result = await this.shopCoupons.evaluate(
        tx,
        dto.shopId,
        dto.code,
        this.couponBasis(cart, {
          comboId: dto.comboId,
          phone: normalizeCouponPhone(dto.phone),
        }),
      );
      return this.shopCoupons.toQuote(dto.code, result);
    });
  }

  /**
   * Place an order from an accepted chat offer.
   *
   * Deliberately parallel to `checkout` - same shop lock, same guarded stock
   * decrement, same customer stats, notifications and free-tier cap - with
   * one difference: the line prices come from the offer, not the catalog.
   * That is the whole point of an offer, and it's why this can't just call
   * `checkout`, which re-prices from the catalog and would silently discard
   * whatever the seller agreed.
   *
   * Stock is still taken at acceptance, never at offer time, so a standing
   * offer can never oversell.
   */
  async placeFromOffer(args: {
    offer: {
      id: string;
      shopId: string;
      items: {
        productId: string;
        name: string;
        qty: number;
        unitPriceCents: number;
      }[];
      deliveryCents: number;
      totalCents: number;
    };
    buyer: {
      id: string;
      name: string;
      email: string | null;
      phone: string | null;
    };
    address: {
      line: string;
      area: string;
      pincode?: string;
      /** Where the buyer pinned it, when they used the map in the offer sheet. */
      geo?: { lat?: number; lng?: number };
    };
    paymentMethod: string;
    phone?: string;
  }): Promise<{ order: OrderRow; paymentUrl?: string }> {
    const { offer } = args;
    const method = await this.paymentMethods.findEnabledByCode(
      args.paymentMethod,
    );
    if (!method) {
      throw new BadRequestException(
        'That payment method is not available - please pick another.',
      );
    }
    await this.assertGatewayAvailable(method);
    const phone = args.phone?.trim() || args.buyer.phone || '';
    if (!phone) {
      throw new BadRequestException(
        'A phone number is required to place this order.',
      );
    }
    const email = args.buyer.email ?? `${phone}@phone.local`;
    const payStatus = method.gateway !== 'none' ? 'Pending' : 'Due';

    const order = await this.db.transaction(async (tx) => {
      const [shop] = await tx
        .select({
          live: shops.live,
          businessType: shops.businessType,
          deliveryMode: shops.deliveryMode,
          plan: shops.plan,
          ownerId: shops.ownerId,
          paymentMethods: shops.paymentMethods,
        })
        .from(shops)
        .where(eq(shops.id, offer.shopId))
        .for('update');
      if (!shop?.live) {
        throw new ForbiddenException('This shop is currently offline.');
      }
      if (!shop.paymentMethods.includes(method.kind)) {
        throw new BadRequestException(
          'That payment method is not enabled for this shop - please pick another.',
        );
      }
      if (shop.ownerId === args.buyer.id) {
        throw new ForbiddenException(
          'You cannot accept an order offer from your own shop.',
        );
      }

      let priorOrders = 0;
      if (!PLATFORM_FREE && shop.plan === 'free') {
        priorOrders = await this.lifetimeOrderCount(tx, offer.shopId);
        if (priorOrders >= FREE_ORDER_CAP) {
          throw new ForbiddenException(FREE_TIER_LIMIT_MESSAGE);
        }
      }

      // Pre-paid credit, same rule as the storefront checkout: an accepted
      // chat offer is still a sale, and still has to be paid for.
      const credit = await creditPosition(tx, offer.shopId);
      if (credit && credit.balanceCents <= 0) {
        throw new ForbiddenException(CREDIT_EXHAUSTED_MESSAGE);
      }

      // Re-read the products under the lock: an offer can sit in a thread for
      // days, and the item may since have been deleted, delisted, or switched
      // to a payment kind that excludes the buyer's choice.
      const ids = [...new Set(offer.items.map((i) => i.productId))];
      const rows = await tx.query.products.findMany({
        where: and(
          inArray(products.id, ids),
          eq(products.shopId, offer.shopId),
        ),
      });
      const byId = new Map(rows.map((p) => [p.id, p]));

      const lines: CheckoutCart['lines'] = [];
      const unitsByProduct = new Map<string, number>();
      for (const item of offer.items) {
        const product = byId.get(item.productId);
        if (!product || product.listingType !== 'sale') {
          throw new ConflictException(
            `“${item.name}” is no longer available - ask the seller for a new offer.`,
          );
        }
        commerceUnitPrice(product.commerce, 'retail', item.qty, product.priceCents);
        if ((product.variantCombinations ?? []).length) {
          throw new ConflictException(
            `“${product.name}” now has buyer-selectable variants - ask the seller for a new offer.`,
          );
        }
        unitsByProduct.set(
          product.id,
          (unitsByProduct.get(product.id) ?? 0) + item.qty,
        );
        lines.push({
          productId: product.id,
          name: item.name,
          qty: item.qty,
          // Offers are priced per unit - no packs, so picks are units.
          units: item.qty,
          unitPriceCents: item.unitPriceCents,
          variant: null,
          // A seller's chat offer names whole products, never a variant.
          variantPick: null,
        });
      }
      for (const [productId, units] of unitsByProduct) {
        const product = byId.get(productId)!;
        if (product.stock < units) {
          throw new ConflictException(
            `Not enough stock of ${product.name} - ask the seller for a new offer.`,
          );
        }
      }

      if (offer.deliveryCents > 0) {
        lines.push({
          productId: null,
          name: DELIVERY_LINE_NAME,
          qty: 1,
          units: null,
          unitPriceCents: offer.deliveryCents,
          variant: null,
          variantPick: null,
        });
      }

      for (const [productId, units] of unitsByProduct) {
        const updated = await tx
          .update(products)
          .set({ stock: sql`${products.stock} - ${units}` })
          .where(and(eq(products.id, productId), gte(products.stock, units)))
          .returning({ id: products.id });
        if (!updated.length) {
          throw new ConflictException('Not enough stock for this offer');
        }
      }

      const placedAt = new Date();
      const reference = await this.nextReference(tx, offer.shopId);
      const totalUnits = [...unitsByProduct.values()].reduce(
        (a, b) => a + b,
        0,
      );

      const customerId = await this.customers.recordOrder(tx, {
        shopId: offer.shopId,
        name: args.buyer.name,
        email,
        phone,
        city: args.address.area,
        amountCents: offer.totalCents,
        placedAt,
      });

      const [row] = await tx
        .insert(orders)
        .values({
          reference,
          shopId: offer.shopId,
          deliveryMode: shop.deliveryMode,
          customerId,
          // An offer is only ever accepted by a signed-in buyer.
          userId: args.buyer.id,
          customerName: args.buyer.name,
          email,
          phone,
          qty: totalUnits,
          totalCents: offer.totalCents,
          deliveryCents: offer.deliveryCents,
          status: 'New',
          pay: payStatus,
          paymentMethod: args.paymentMethod,
          platformFeeBp: salesFeeBp(shop.businessType),
          channel: 'Store',
          address: {
            line: args.address.line,
            area: args.address.area,
            pincode: args.address.pincode ?? '',
            geo: args.address.geo as never,
          },
          placedAt,
        })
        .returning();

      await tx.insert(orderItems).values(
        lines.map((line) => ({
          orderId: row.id,
          productId: line.productId,
          name: line.name,
          qty: line.qty,
          units: line.units,
          unitPriceCents: line.unitPriceCents,
          variant: line.variant,
          variantPick: line.variantPick,
        })),
      );

      if (
        !PLATFORM_FREE &&
        shop.plan === 'free' &&
        priorOrders + 1 >= FREE_ORDER_CAP
      ) {
        await tx
          .update(shops)
          .set({ live: false })
          .where(eq(shops.id, offer.shopId));
      }

      // The order that spends the last of the credit stands; the shop closes
      // behind it until the seller tops up.
      if (credit && credit.balanceCents - offer.totalCents <= 0) {
        await tx
          .update(shops)
          .set({ live: false })
          .where(eq(shops.id, offer.shopId));
        await tx
          .update(subscriptions)
          .set({ creditExhaustedAt: new Date() })
          .where(eq(subscriptions.shopId, offer.shopId));
      }

      if (payStatus !== 'Pending') {
        await this.notifications.orderEvent(
          tx,
          row,
          'order_placed',
          `Order ${row.reference} placed`,
          `Your order has been placed. ${
            method.kind === 'cod'
              ? 'Pay in cash when it arrives.'
              : 'The seller will confirm your payment shortly.'
          }`,
        );
      }
      return row;
    });

    // Hosted-gateway leg runs after the commit, exactly as in `checkout`. An
    // accepted offer is always paid in full - there is no advance plan here.
    if (method.gateway !== 'none') {
      try {
        const paymentUrl = await this.openGatewayPayment(
          order,
          method.gateway,
          order.totalCents,
        );
        return { order, paymentUrl };
      } catch (err) {
        await this.voidPendingOrder(order.id);
        throw err;
      }
    }
    return { order };
  }

  private checkoutResult(
    order: OrderRow,
    dto: CheckoutDto,
    extra: { paymentUrl?: string },
  ): CheckoutResultResponse {
    return {
      orderId: order.reference,
      total: order.totalCents / 100,
      delivery: order.deliveryCents / 100,
      paymentMethod: dto.paymentMethod,
      qty: order.qty,
      eta: 'Within 2-3 days',
      payStatus: order.pay,
      amountDueNow: (order.advanceCents || order.totalCents) / 100,
      codDue: order.advanceCents
        ? (order.totalCents - order.advanceCents) / 100
        : 0,
      ...extra,
    };
  }

  /**
   * Refuse a gateway method the platform cannot actually collect through, so
   * a half-configured console never strands a buyer on a dead payment page.
   * The message names the route the buyer chose, not the plumbing behind it.
   */
  private async assertGatewayAvailable(
    method: PaymentMethodRow,
  ): Promise<void> {
    if (method.gateway === 'none') return;
    if (await this.gatewayCheckout.isConfigured(method.gateway)) return;
    throw new BadRequestException(
      method.gateway === 'bkash'
        ? 'bKash payments are temporarily unavailable - please pick another method.'
        : 'Card payments are temporarily unavailable - please pick another method.',
    );
  }

  /**
   * Open a hosted payment for a committed-but-pending order and return the
   * page to send the buyer to. `amountCents` is what is collected now - the
   * full total, or just the advance on a 15% pre-payment order.
   *
   * Everything the gateway needs about the buyer is read off the order row
   * rather than the request, so both checkout paths (storefront and accepted
   * chat offer) hand over exactly what was actually recorded.
   *
   * Throws on refusal; the caller voids the pending order.
   */
  private async openGatewayPayment(
    order: OrderRow,
    gateway: CollectingGateway,
    amountCents: number,
  ): Promise<string> {
    const address = order.address;
    const { paymentUrl } = await this.gatewayCheckout.open({
      purpose: 'order',
      gateway,
      amountCents,
      reference: order.reference,
      entityId: order.id,
      productName: `Order ${order.reference}`,
      orderId: order.id,
      customer: {
        name: order.customerName,
        email: order.email,
        phone: order.phone ?? '',
        address: address?.line ?? '',
        city: address?.area ?? '',
        postcode: address?.pincode ?? '',
      },
    });
    return paymentUrl;
  }

  /**
   * A seller cannot buy from their own shop.
   *
   * Checkout is public - most orders arrive with no session at all - so the
   * buyer is identified the only way a guest ever is: the contact details on
   * the order. Matching either the owner's email or their phone is enough,
   * because both are unique per account and both are what the seller would
   * naturally type into their own storefront.
   *
   * A signed-in caller is matched on their account id as well, which is the
   * one identifier they cannot type their way around: a seller browsing their
   * own storefront while logged in is caught whatever contact details they
   * put in the form.
   *
   * This is a self-dealing guard, not a security boundary: a seller who wants
   * to place an order against themselves can sign out and use another address.
   * What it stops is the accidental case, and the obvious inflation of a
   * shop's own order count and review eligibility.
   */
  private async assertNotOwnShop(
    tx: OrdersTx,
    ownerId: string,
    contact: { email?: string; phone: string },
    accountId: string | null = null,
  ): Promise<void> {
    if (accountId && accountId === ownerId) {
      throw new ForbiddenException(
        'You cannot place an order in your own shop.',
      );
    }
    const [owner] = await tx
      .select({ email: users.email, phone: users.phone })
      .from(users)
      .where(eq(users.id, ownerId));
    if (!owner) return;

    const email = contact.email?.trim().toLowerCase();
    const phone = normalizePhone(contact.phone);
    const sameEmail =
      !!email && !!owner.email && owner.email.toLowerCase() === email;
    const samePhone = !!phone && normalizePhone(owner.phone) === phone;

    if (sameEmail || samePhone) {
      throw new ForbiddenException(
        'You cannot place an order in your own shop.',
      );
    }
  }

  /**
   * The products this checkout is about to buy, read straight off the request.
   *
   * Exists so the duplicate check can run *before* the identity gates. Almost
   * every same-item repeat is also a same-contact repeat, so without this the
   * buyer would be made to sign in and answer an SMS code only to be told the
   * order was never going to be placed - three prompts to reach a refusal.
   *
   * A combo names its members rather than a product, so that one shape needs a
   * lookup; the other two are already in the request.
   */
  private async checkoutProductIds(dto: CheckoutDto): Promise<string[]> {
    if (dto.items) return dto.items.map((i) => i.productId);
    if (dto.productId) return [dto.productId];
    if (dto.comboId) {
      const combo = await this.db.query.combos.findFirst({
        where: and(eq(combos.id, dto.comboId), eq(combos.shopId, dto.shopId)),
        with: { items: { columns: { productId: true } } },
      });
      return combo?.items.map((i) => i.productId) ?? [];
    }
    return [];
  }

  /**
   * One cash-on-delivery order of a given item per buyer per
   * {@link RISK_WINDOW_HOURS}.
   *
   * Aimed at the duplicate nobody meant to place - a double-tapped button, a
   * page reopened from history - and at the fake order, which is always cash
   * on delivery because it never intends to pay. Either way the seller pays a
   * courier for a parcel nobody takes.
   *
   * Paying online is never held back. Money moved before dispatch is the
   * proof this rule stands in for, so a buyer who genuinely wants a second
   * one simply pays for it; the storefront greys cash on delivery out and
   * says so. The window then lapses on its own.
   */
  private async assertCodAllowed(
    executor: OrdersTx | DrizzleDB,
    shopId: string,
    contact: { email?: string; phone: string },
    productIds: string[],
    accountId: string | null = null,
  ): Promise<void> {
    const clash = await this.orderedRecently(
      executor,
      shopId,
      contact,
      productIds,
      accountId,
    );
    if (clash) {
      throw new ForbiddenException({
        code: 'COD_UNAVAILABLE',
        message:
          'Cash on delivery is not available for this order right now. Please pay online to place it.',
      });
    }
  }

  /**
   * The name of an item in `productIds` this buyer already ordered from this
   * shop inside the window, or null.
   *
   * Matched on the contact details, like every other buyer-history question
   * here - orders carry no account id, and a regular checking out as a guest
   * is still the same person.
   */
  private async orderedRecently(
    executor: OrdersTx | DrizzleDB,
    shopId: string,
    contact: { email?: string; phone?: string },
    productIds: string[],
    accountId: string | null = null,
  ): Promise<string | null> {
    if (!productIds.length) return null;

    const email = contact.email?.trim().toLowerCase();
    const phone = normalizePhone(contact.phone);
    const who = [
      // The account, when there is one: changing the email on the form is
      // otherwise a way straight past this check.
      accountId ? eq(orders.userId, accountId) : undefined,
      email ? sql`lower(${orders.email}) = ${email}` : undefined,
      phone
        ? sql`regexp_replace(coalesce(${orders.phone}, ''), '\\D', '', 'g') like ${'%' + phone}`
        : undefined,
    ].filter(Boolean);
    if (!who.length) return null;

    // A cancelled order is one that never happened, so it must not stand in
    // the way of ordering the same thing again. Nor does an online payment
    // the buyer walked away from: it is not an order the seller can see, and
    // switching to cash on delivery after abandoning the gateway is exactly
    // when this must not get in the way.
    const [clash] = await executor
      .select({ name: orderItems.name })
      .from(orderItems)
      .innerJoin(orders, eq(orderItems.orderId, orders.id))
      .where(
        and(
          eq(orders.shopId, shopId),
          ne(orders.status, 'Cancelled'),
          ne(orders.pay, 'Pending'),
          gte(orders.placedAt, repeatItemWindowStart()),
          inArray(orderItems.productId, productIds),
          or(...who),
        ),
      )
      .limit(1);

    return clash?.name ?? null;
  }

  /** Lifetime orders (everything not cancelled) - the free-tier cap metric. */
  private async lifetimeOrderCount(
    executor: OrdersTx | DrizzleDB,
    shopId: string,
  ): Promise<number> {
    const [{ n }] = await executor
      .select({
        n: sql<string>`count(*) filter (where ${orders.status} <> 'Cancelled')`,
      })
      .from(orders)
      .where(eq(orders.shopId, shopId));
    return Number(n);
  }

  private async resellerCheckoutContext(dto: CheckoutDto, accountId: string | null) {
    if (!dto.resellerListingId) return null;
    if (dto.items || dto.comboId || dto.packId || dto.tradeQuoteId || dto.couponCode) throw new BadRequestException('A reseller offer is checked out on its own.');
    const listing = await this.db.query.resellerListings.findFirst({ where: eq(resellerListings.id, dto.resellerListingId) });
    const source = listing && await this.db.query.products.findFirst({ where: eq(products.id, listing.productId) });
    const reseller = listing && await this.db.query.shops.findFirst({ where: eq(shops.id, listing.shopId) });
    if (!listing?.active || !source || !reseller?.live || dto.shopId !== listing.shopId || dto.productId !== listing.id) throw new NotFoundException('Reseller offer not found');
    if (accountId === reseller.ownerId) throw new ForbiddenException('You cannot buy from your own reseller store.');
    dto.shopId = source.shopId;
    dto.productId = source.id;
    dto.commerceMode = 'reseller';
    return listing;
  }

  private async validateTradeQuote(dto: CheckoutDto, accountId: string | null) {
    if (!dto.tradeQuoteId) return;
    if (!accountId || dto.items || dto.comboId || dto.packId || dto.couponCode) throw new BadRequestException('Sign in and check out the quoted product on its own.');
    const quote = await this.db.query.tradeQuotes.findFirst({ where: and(eq(tradeQuotes.id, dto.tradeQuoteId), eq(tradeQuotes.buyerId, accountId)) });
    if (!quote || quote.shopId !== dto.shopId || quote.productId !== dto.productId || quote.qty !== dto.qty || quote.usedAt || quote.status !== 'accepted' || !quote.expiresAt || quote.expiresAt <= new Date()) throw new ConflictException('The quote does not match this order or has expired.');
    const entries = (v: Record<string, string>) => JSON.stringify(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)));
    if (entries(quote.variant) !== entries(dto.variant ?? {})) throw new BadRequestException('Use the variant in the accepted quote.');
    dto.commerceMode = 'wholesale';
  }

  /**
   * Price one picked line of a product: the variant selection (one option per
   * group the product defines) and an optional multi-buy pack. Deltas apply
   * per unit, so a pack of N carries N × delta on top of the pack price.
   * Stock is *not* checked here - the caller sums the units a product needs
   * across every line first, then checks once.
   */
  private priceProductPick(
    product: ProductRow,
    pick: { qty: number; variant?: Record<string, string>; packId?: string },
    _payKind: string | null,
    mode: CommerceMode = 'retail',
    quotedPriceCents?: number,
  ): {
    line: CheckoutCart['lines'][number];
    units: number;
    variantPick: Record<string, string>;
    combinationId: string | null;
  } {
    // Showcase items are advertised only - the sale happens offline, so
    // online checkout is never allowed for them.
    if (product.listingType === 'showcase') {
      throw new ConflictException(
        `“${product.name}” cannot be ordered online - please contact the seller.`,
      );
    }
    // One option per variant group is mandatory once a product defines groups.
    const parts: string[] = [];
    const variantPick: Record<string, string> = {};
    let deltaCents = 0;
    for (const group of product.variantGroups ?? []) {
      const option = group.options.find(
        (o) => o.id === pick.variant?.[group.id],
      );
      if (!option) {
        throw new BadRequestException(
          `Please choose an option for “${group.name}” on ${product.name}`,
        );
      }
      deltaCents += option.priceDeltaCents;
      parts.push(`${group.name}: ${option.label}`);
      variantPick[group.id] = option.id;
    }

    // Combination products price and stock the exact cross-group selection.
    // Empty preserves the legacy option-delta behavior below.
    const combination = (product.variantCombinations ?? []).find((c) =>
      Object.entries(variantPick).every(
        ([groupId, optionId]) => c.optionIds[groupId] === optionId,
      ),
    );
    if ((product.variantCombinations ?? []).length && !combination) {
      throw new ConflictException(
        'That option combination is not sold - please pick another.',
      );
    }
    if (combination && !combination.available) {
      throw new ConflictException(
        'That option combination is unavailable - please pick another.',
      );
    }
    if (combination) deltaCents = combination.priceCents - product.priceCents;

    // Not every pair of options exists: a colour may only be made in some of
    // the configurations. The storefront greys those out, so reaching here
    // means a stale page or a hand-made request - either way the combination
    // can't be shipped, so it can't be sold.
    for (const group of combination ? [] : (product.variantGroups ?? [])) {
      const option = group.options.find((o) => o.id === variantPick[group.id])!;
      if (!option.onlyWith?.length) continue;
      const partner = (product.variantGroups ?? []).find(
        (g) => g.id !== group.id,
      );
      const partnerPick = partner ? variantPick[partner.id] : undefined;
      if (partnerPick && !option.onlyWith.includes(partnerPick)) {
        const chosen = partner?.options.find((o) => o.id === partnerPick);
        throw new ConflictException(
          `“${option.label}” isn’t available with ${chosen?.label ?? 'that option'} - please pick another combination.`,
        );
      }
    }

    const baseCents = quotedPriceCents !== undefined ? quotedPriceCents : commerceUnitPrice(product.commerce, mode, pick.qty, product.priceCents);
    if (mode !== 'retail' && pick.packId) throw new BadRequestException('Supply orders use individual units, not retail packs.');

    // A pack re-prices the line: qty counts packs, each consuming pack.units.
    let unitsPerPick = 1;
    let unitPriceCents = quotedPriceCents ?? Math.max(0, baseCents + deltaCents);
    if (pick.packId) {
      const pack = (product.packs ?? []).find((p) => p.id === pick.packId);
      if (!pack) {
        throw new BadRequestException(
          'That pack is no longer available - please reload and pick again.',
        );
      }
      unitsPerPick = pack.units;
      unitPriceCents = Math.max(0, pack.priceCents + pack.units * deltaCents);
      parts.push(pack.label.trim() || `Pack of ${pack.units}`);
    }

    if (combination && combination.stock < unitsPerPick * pick.qty) {
      throw new ConflictException(
        `Only ${combination.stock} left of that combination - please lower the quantity.`,
      );
    }

    return {
      line: {
        productId: product.id,
        name: product.name,
        qty: pick.qty,
        units: unitsPerPick * pick.qty,
        unitPriceCents,
        variant: parts.length ? parts.join(' · ').slice(0, 240) : null,
        variantPick: Object.keys(variantPick).length ? variantPick : null,
        variantCombinationId: combination?.id ?? null,
      },
      units: unitsPerPick * pick.qty,
      variantPick,
      combinationId: combination?.id ?? null,
    };
  }

  /**
   * Take units off (or, with a positive `sign`, hand them back to) whichever
   * inventory model the product uses: the exact-row counters in
   * `products.variant_combinations`, or the legacy per-option counters inside
   * `products.variant_groups`.
   *
   * The counters live in jsonb, so there is no column to guard with a `>=`
   * predicate the way product-level stock is. Instead the product row is
   * locked before the read-modify-write, which serializes concurrent
   * checkouts of the same product regardless of which shop lock they came
   * through. Deltas for the same option are summed first so a cart holding
   * the same variant on two lines is checked once, against the total.
   */
  private async applyVariantStock(
    tx: OrdersTx,
    deductions: VariantDeduction[],
    sign: 1 | -1,
  ): Promise<void> {
    if (!deductions.length) return;
    // Two lines that moved the same thing are one movement, so the check runs
    // against their combined units. The picks are keyed on sorted entries
    // rather than the object's own order: a pick read back out of jsonb comes
    // with Postgres' key order, not the one checkout wrote it in.
    const byProduct = new Map<string, Map<string, VariantDeduction>>();
    for (const d of deductions) {
      const key = d.combinationId
        ? `c:${d.combinationId}`
        : `o:${Object.entries(d.variantPick)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([g, o]) => `${g}=${o}`)
            .join('|')}`;
      const forProduct =
        byProduct.get(d.productId) ?? new Map<string, VariantDeduction>();
      const seen = forProduct.get(key);
      forProduct.set(
        key,
        seen ? { ...seen, units: seen.units + d.units } : { ...d },
      );
      byProduct.set(d.productId, forProduct);
    }

    // Always take the row locks in id order: a checkout and a cancellation
    // touching the same two products can then never hold half of each other's
    // locks (the shop lock only serializes checkouts, not cancels).
    for (const [productId, wanted] of [...byProduct].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      const [row] = await tx
        .select({
          variantGroups: products.variantGroups,
          variantCombinations: products.variantCombinations,
        })
        .from(products)
        .where(eq(products.id, productId))
        .for('update');
      if (!row) continue;

      const moves = [...wanted.values()];
      const combinations = [...(row.variantCombinations ?? [])];
      for (const move of moves) {
        if (!move.combinationId) continue;
        const i = combinations.findIndex((c) => c.id === move.combinationId);
        // The seller reshaped the matrix since the order was placed, so there
        // is no counter left to move. The aggregate recompute below keeps the
        // rows that do still exist honest.
        if (i < 0) continue;
        const current = combinations[i];
        const next = current.stock + sign * move.units;
        if (next < 0) {
          throw new ConflictException(
            `Only ${current.stock} left of that combination - please lower the quantity.`,
          );
        }
        combinations[i] = { ...current, stock: next };
      }

      // Exact-combination orders never touch the legacy per-option counters.
      const perOption = moves.filter((m) => !m.combinationId);
      const groups = (row.variantGroups ?? []).map((g) => ({
        ...g,
        options: g.options.map((o) => {
          const units = perOption.reduce(
            (sum, m) => sum + (m.variantPick[g.id] === o.id ? m.units : 0),
            0,
          );
          // Untouched options, and ones the seller has since stopped tracking,
          // pass through unchanged.
          if (!units || typeof o.stock !== 'number') return o;
          const next = o.stock + sign * units;
          if (next < 0) {
            throw new ConflictException(
              `Only ${o.stock} left of “${o.label}” - please lower the quantity.`,
            );
          }
          return { ...o, stock: next };
        }),
      }));

      await tx
        .update(products)
        .set({
          variantGroups: groups,
          variantCombinations: combinations,
          // Once a product sells exact rows they are the only truth about how
          // much of it exists, so the aggregate is recomputed rather than
          // nudged - that is what keeps it right when a seller disables or
          // deletes a row between checkout and cancellation. A product with no
          // exact rows keeps whatever the caller did to the column itself.
          stock: combinations.length
            ? combinations.reduce(
                (sum, c) => sum + (c.available ? c.stock : 0),
                0,
              )
            : undefined,
        })
        .where(eq(products.id, productId));
    }
  }

  /**
   * Single-product checkout (the product page's inline order card): one
   * priced line plus the product's zone delivery charge.
   */
  private async buildProductCart(
    tx: OrdersTx,
    dto: CheckoutDto,
    payKind: string | null,
    delivery: CartDelivery,
  ): Promise<CheckoutCart> {
    const product = await tx.query.products.findFirst({
      where: and(
        eq(products.id, dto.productId!),
        eq(products.shopId, dto.shopId),
      ),
    });
    if (!product) {
      throw new NotFoundException('Product not found in this shop');
    }

    let quotedPriceCents: number | undefined;
    if (dto.tradeQuoteId) {
      const [quote] = await tx.select().from(tradeQuotes).where(eq(tradeQuotes.id, dto.tradeQuoteId)).for('update');
      if (!quote || quote.status !== 'accepted' || quote.usedAt || !quote.expiresAt || quote.expiresAt <= new Date() || quote.unitPriceCents == null || !product.commerce.channels.includes('wholesale')) throw new ConflictException('The accepted quote is no longer available.');
      quotedPriceCents = quote.unitPriceCents;
    }
    const { line, units, variantPick, combinationId } = this.priceProductPick(
      product,
      { qty: dto.qty ?? 1, variant: dto.variant, packId: dto.packId },
      payKind,
      dto.commerceMode ?? 'retail',
      quotedPriceCents,
    );
    if (product.stock < units) {
      throw new ConflictException('Not enough stock for this quantity');
    }

    const lines: CheckoutCart['lines'] = [line];
    const { deliveryCents, label } = this.deliveryFee(dto, [product], delivery);
    this.pushDeliveryLine(lines, deliveryCents, label);

    return {
      totalCents: line.unitPriceCents * line.qty + deliveryCents,
      deliveryCents,
      totalUnits: units,
      deductions: [{ productId: product.id, units }],
      variantDeductions: Object.keys(variantPick).length
        ? [{ productId: product.id, variantPick, combinationId, units }]
        : [],
      lines,
    };
  }

  /**
   * Cart checkout: several products from one shop in a single order. A cart
   * is per shop by construction (the buyer keeps a separate cart for every
   * shop), and this rejects anything that isn't in `dto.shopId`, so an order
   * can never mix shops. The parcel ships together, so the buyer pays one
   * delivery charge - the highest zone fee among the products in it.
   */
  private async buildItemsCart(
    tx: OrdersTx,
    dto: CheckoutDto,
    payKind: string | null,
    delivery: CartDelivery,
  ): Promise<CheckoutCart> {
    const picks = dto.items!;
    if (dto.commerceMode === 'wholesale' && new Set(picks.map((p) => p.productId + JSON.stringify(Object.entries(p.variant ?? {}).sort()))).size !== picks.length) {
      throw new BadRequestException('Combine duplicate wholesale variants into one quantity.');
    }
    const ids = [...new Set(picks.map((i) => i.productId))];
    const rows = await tx.query.products.findMany({
      where: and(inArray(products.id, ids), eq(products.shopId, dto.shopId)),
    });
    const byId = new Map(rows.map((p) => [p.id, p]));
    const missing = ids.find((id) => !byId.has(id));
    if (missing) {
      throw new NotFoundException(
        'One of the items in your cart is no longer available in this shop.',
      );
    }

    const lines: CheckoutCart['lines'] = [];
    // The same product can appear on several lines (different variants), so
    // stock is only sound once every line's units are summed per product.
    const unitsByProduct = new Map<string, number>();
    const variantDeductions: VariantDeduction[] = [];
    for (const pick of picks) {
      const product = byId.get(pick.productId)!;
      const { line, units, variantPick, combinationId } = this.priceProductPick(
        product,
        pick,
        payKind,
        dto.commerceMode ?? 'retail',
      );
      lines.push(line);
      unitsByProduct.set(
        product.id,
        (unitsByProduct.get(product.id) ?? 0) + units,
      );
      if (Object.keys(variantPick).length) {
        variantDeductions.push({
          productId: product.id,
          variantPick,
          combinationId,
          units,
        });
      }
    }
    for (const [productId, units] of unitsByProduct) {
      const product = byId.get(productId)!;
      if (product.stock < units) {
        throw new ConflictException(
          `Not enough stock of ${product.name} for this quantity`,
        );
      }
    }
    const unitsByCombination = new Map<string, number>();
    for (const d of variantDeductions) {
      if (!d.combinationId) continue;
      const key = `${d.productId}:${d.combinationId}`;
      unitsByCombination.set(key, (unitsByCombination.get(key) ?? 0) + d.units);
    }
    for (const [key, units] of unitsByCombination) {
      const separator = key.indexOf(':');
      const product = byId.get(key.slice(0, separator));
      const combination = product?.variantCombinations?.find(
        (c) => c.id === key.slice(separator + 1),
      );
      if (!combination || !combination.available || combination.stock < units) {
        throw new ConflictException(
          `Not enough stock of ${product?.name ?? 'that combination'} for this quantity`,
        );
      }
    }

    const itemsTotalCents = lines.reduce(
      (sum, l) => sum + l.unitPriceCents * l.qty,
      0,
    );
    const { deliveryCents, label } = this.deliveryFee(dto, rows, delivery);
    this.pushDeliveryLine(lines, deliveryCents, label);

    return {
      totalCents: itemsTotalCents + deliveryCents,
      deliveryCents,
      totalUnits: [...unitsByProduct.values()].reduce((a, b) => a + b, 0),
      deductions: [...unitsByProduct].map(([productId, units]) => ({
        productId,
        units,
      })),
      variantDeductions,
      lines,
    };
  }

  /**
   * Combo checkout: every member is validated + decremented individually and
   * written as a full-price line (so cancel-restock and reporting keep
   * working), with one final negative "combo discount" line bringing the sum
   * down to the combo price, plus the delivery charge (one shipment - the
   * highest member fee for the buyer's zone).
   */
  private async buildComboCart(
    tx: OrdersTx,
    dto: CheckoutDto,
    _payKind: string | null,
    delivery: CartDelivery,
  ): Promise<CheckoutCart> {
    if (dto.commerceMode && dto.commerceMode !== 'retail') throw new BadRequestException('Combo offers are available for retail orders only.');
    const combo = await tx.query.combos.findFirst({
      where: and(eq(combos.id, dto.comboId!), eq(combos.shopId, dto.shopId)),
      with: { items: { with: { product: true } } },
    });
    if (!combo || !combo.active || combo.items.length < 2) {
      throw new NotFoundException('This combo offer is no longer available.');
    }

    // Combo sets ordered (the single-product/combo paths carry qty on the dto).
    const sets = dto.qty ?? 1;
    let membersValueCents = 0;
    let totalUnits = 0;
    const deductions: CheckoutCart['deductions'] = [];
    const lines: CheckoutCart['lines'] = [];
    for (const item of combo.items) {
      const product = item.product;
      commerceUnitPrice(product.commerce, 'retail', item.qty, product.priceCents);
      if (
        product.listingType !== 'sale' ||
        (product.variantCombinations ?? []).length
      ) {
        throw new ConflictException('This combo offer is no longer available.');
      }
      const units = item.qty * sets;
      if (product.stock < units) {
        throw new ConflictException(
          `Not enough stock of ${product.name} for this quantity`,
        );
      }
      membersValueCents += product.priceCents * units;
      totalUnits += units;
      deductions.push({ productId: product.id, units });
      lines.push({
        productId: product.id,
        name: product.name,
        qty: units,
        // Combo member lines are already written in units.
        units,
        unitPriceCents: product.priceCents,
        variant: `Combo: ${combo.name}`.slice(0, 240),
        variantPick: null,
      });
    }

    // One adjustment line reconciles the full-price member lines with the
    // combo price, so line totals always sum to the order total.
    const comboCents = combo.priceCents * sets;
    const adjustCents = comboCents - membersValueCents;
    if (adjustCents !== 0) {
      lines.push({
        productId: null,
        name: `Combo ${adjustCents < 0 ? 'discount' : 'adjustment'} - ${combo.name}`.slice(
          0,
          200,
        ),
        qty: 1,
        units: null,
        unitPriceCents: adjustCents,
        variant: null,
        variantPick: null,
      });
    }

    const { deliveryCents, label } = this.deliveryFee(
      dto,
      combo.items.map((i) => i.product),
      delivery,
    );
    this.pushDeliveryLine(lines, deliveryCents, label);

    return {
      totalCents: comboCents + deliveryCents,
      deliveryCents,
      totalUnits,
      deductions,
      // A combo names whole products, never a variant choice, so there is no
      // per-option counter to move.
      variantDeductions: [],
      lines,
    };
  }

  /**
   * The delivery charge the storefront quoted, for one parcel.
   *
   * Each item is placed against its shop's dispatch city: inside it, it is
   * charged its inside rate; anywhere else, its outside rate - unless it is
   * city-only, in which case it does not go there at all. Every rate is the
   * item's own or, where it has none, the shop's. The parcel ships once, so
   * the buyer pays the highest of those - a combo or cart included. The
   * buyer's chosen district decides it all, the same rule as the UI
   * (composables/delivery.ts).
   *
   * An item that cannot reach the buyer's district refuses the order, named,
   * so the buyer knows which one to take out. A blank district only passes
   * when the caller is not strict (a coupon preview before an address).
   */
  private deliveryFee(
    dto: CheckoutDto,
    items: ({ name: string } & ProductDeliveryPolicy)[],
    delivery: CartDelivery,
  ): { deliveryCents: number; label: string } {
    const district = dto.address.area.trim();
    // The zone the order is labelled with: the shop's city, unless a
    // city-only item has one of its own - then that is where it all goes.
    let city = delivery.shop.deliveryCity;
    let deliveryCents = 0;
    for (const item of items) {
      const placed = resolveDelivery(item, delivery.shop);
      // No district reads as "outside" - never the cheaper zone by default -
      // and is no place for a city-only item at all.
      const cents = district
        ? deliveryCentsTo(placed, district)
        : placed.coverage === 'city'
          ? null
          : placed.outsideCents;
      if (cents === null) {
        if (placed.coverage === 'city' && (district || delivery.strict)) {
          throw new BadRequestException(
            `${item.name} is delivered only within ${placed.city}. ` +
              `Choose a delivery address in ${placed.city}, or order it separately.`,
          );
        }
        continue;
      }
      if (placed.coverage === 'city') city = placed.city;
      deliveryCents = Math.max(deliveryCents, cents);
    }
    // Named in the seller's city, not the buyer's typing of it - the order
    // reads the same zone the seller priced.
    const label = sameDistrict(district, city)
      ? `Inside ${city}`
      : `Outside ${city}`;
    return { deliveryCents, label };
  }

  private pushDeliveryLine(
    lines: CheckoutCart['lines'],
    deliveryCents: number,
    label: string,
  ): void {
    if (deliveryCents <= 0) return;
    lines.push({
      productId: null,
      name: DELIVERY_LINE_NAME,
      qty: 1,
      units: null,
      unitPriceCents: deliveryCents,
      variant: label,
      variantPick: null,
    });
  }

  /** Exact counts across all owned shops, independent of console pagination.
   * Read only the active orders' clock fields, without items or buyer PII. */
  async sellerAttention(ownerId: string): Promise<SellerOrderAttention> {
    const rows = await this.db
      .select({
        id: orders.id,
        reference: orders.reference,
        shopId: orders.shopId,
        shopName: shops.name,
        status: orders.status,
        pay: orders.pay,
        placedAt: orders.placedAt,
        confirmedAt: orders.confirmedAt,
        handedOverAt: orders.handedOverAt,
      })
      .from(orders)
      .innerJoin(shops, eq(orders.shopId, shops.id))
      .where(
        and(
          eq(shops.ownerId, ownerId),
          notInArray(orders.status, [...TERMINAL_STATUSES]),
          ne(orders.pay, 'Pending'),
        ),
      );
    return summarizeSellerOrders(rows);
  }

  /**
   * Paginated admin list. `total` counts the filtered set; `stats` are
   * shop-wide aggregates (one grouped query) so tab counts and KPI cards
   * stay correct regardless of the active page or filter. Orders whose
   * gateway payment is still in flight (pay = 'Pending') are hidden - they
   * only enter the pipeline once the gateway confirms the money.
   */
  async list(
    shopId: string,
    query: {
      status?: OrderStatusFilter;
      channel?: SalesChannel;
      q?: string;
      sort?: 'newest' | 'oldest' | 'total';
      commerceMode?: 'retail' | 'reseller' | 'wholesale' | 'trade';
      page: number;
      limit: number;
      offset: number;
    },
  ): Promise<OrderListResponse> {
    // The channel narrows the whole envelope - rows, tab counts and revenue -
    // so a wholesale screen's numbers describe wholesale alone.
    const mode = query.commerceMode;
    const visible = and(
      eq(orders.shopId, shopId),
      ne(orders.pay, 'Pending'),
      mode === 'trade'
        ? ne(orders.commerceMode, 'retail')
        : mode
          ? eq(orders.commerceMode, mode)
          : undefined,
    )!;
    const conditions = [visible];
    if (query.status === 'Pending') {
      conditions.push(inArray(orders.status, [...PENDING_ORDER_STATUSES]));
    } else if (query.status) {
      conditions.push(eq(orders.status, query.status));
    }
    if (query.channel) conditions.push(eq(orders.channel, query.channel));
    const q = query.q?.trim();
    if (q) {
      const like = `%${q}%`;
      conditions.push(
        or(
          ilike(orders.reference, like),
          ilike(orders.customerName, like),
          ilike(orders.email, like),
        )!,
      );
    }
    const where = and(...conditions);

    const orderBy =
      query.sort === 'oldest'
        ? [asc(orders.placedAt)]
        : query.sort === 'total'
          ? [desc(orders.totalCents)]
          : [desc(orders.placedAt)];

    const [rows, [{ total }], statusRows, [money]] = await Promise.all([
      this.db.query.orders.findMany({
        where,
        orderBy,
        limit: query.limit,
        offset: query.offset,
        with: { items: true, adjustments: true },
      }),
      this.db.select({ total: count() }).from(orders).where(where),
      this.db
        .select({ status: orders.status, n: count() })
        .from(orders)
        .where(visible)
        .groupBy(orders.status),
      this.db
        .select({
          revenueCents: sql<string>`coalesce(sum(${orders.totalCents}) filter (where ${orders.pay} = 'Paid' and ${orders.status} <> 'Cancelled'), 0)`,
          paidCount: sql<string>`count(*) filter (where ${orders.pay} = 'Paid' and ${orders.status} <> 'Cancelled')`,
          refunded: sql<string>`count(*) filter (where ${orders.pay} = 'Refunded')`,
        })
        .from(orders)
        .where(visible),
    ]);

    const counts: Record<string, number> = { All: 0 };
    for (const r of statusRows) {
      counts[r.status] = r.n;
      counts.All += r.n;
    }
    counts.Pending = PENDING_ORDER_STATUSES.reduce(
      (n, s) => n + (counts[s] ?? 0),
      0,
    );
    const revenueCents = Number(money.revenueCents);
    const paidCount = Number(money.paidCount);

    const accountIds = await this.orderIdsWithBuyerAccount(rows);

    return {
      data: rows.map((o) =>
        OrderResponse.fromRow(o, o.items, o.adjustments, accountIds.has(o.id)),
      ),
      total,
      page: query.page,
      limit: query.limit,
      stats: {
        counts,
        revenue: centsToDollars(revenueCents),
        avgOrderValue:
          paidCount > 0
            ? centsToDollars(Math.round(revenueCents / paidCount))
            : 0,
        refunded: Number(money.refunded),
      },
    };
  }

  /**
   * The public contract addresses orders by their human reference ("#1042" -
   * the `id` in OrderResponse); the internal uuid is also accepted.
   */
  private orderIdFilter(shopId: string, id: string) {
    return and(
      eq(orders.shopId, shopId),
      id.startsWith('#') ? eq(orders.reference, id) : eq(orders.id, id),
    );
  }

  async getById(shopId: string, id: string): Promise<OrderResponse> {
    const order = await this.db.query.orders.findFirst({
      where: this.orderIdFilter(shopId, id),
      with: { items: true, adjustments: true },
    });
    if (!order) {
      throw new NotFoundException('Order not found');
    }
    const hasAccount = await this.orderHasBuyerAccount(order);
    return OrderResponse.fromRow(
      order,
      order.items,
      order.adjustments,
      hasAccount,
    );
  }

  /**
   * Advance the pipeline one step, New→Confirmed→Packed→HandedOver.
   *
   * That is as far as a seller can take an order. 'Shipped' and 'Delivered'
   * belong to the courier - it is the one party here a shop cannot edit - and
   * arrive through `applyCourierEvent` or `refreshCourier`. Delivering a COD
   * order also collects its cash, so letting a seller declare a delivery would
   * let them declare the money too.
   */
  async updateStatus(
    shopId: string,
    id: string,
    next: OrderStatus,
    place?: { cityId?: number; zoneId?: number; areaId?: number },
  ): Promise<OrderResponse> {
    const order = await this.requireOwned(shopId, id);
    if (TERMINAL_STATUSES.includes(order.status)) {
      throw new ConflictException(
        `Order ${order.reference} is ${order.status.toLowerCase()} and can no longer change status.`,
      );
    }
    /* Inside the edit window a seller may put the order on any step they own,
       in either direction - correcting "packed" back to "confirmed" is an
       ordinary thing to need, and refusing it only teaches people to cancel
       and re-key the order. Outside the window the pipeline runs forwards one
       step at a time, as it always has. */
    const freeToReorder =
      withinSellerEditWindow(order.placedAt) && SELLER_SETTABLE.includes(next);
    if (!freeToReorder && next !== STATUS_FLOW[order.status]) {
      throw new BadRequestException(
        `Cannot move an order from ${order.status} to ${next}`,
      );
    }
    if (next === order.status) {
      const items = await this.db.query.orderItems.findMany({
        where: eq(orderItems.orderId, order.id),
      });
      return OrderResponse.fromRow(order, items);
    }
    if (!(await this.sellerMayAdvance(order))) {
      throw new ForbiddenException(
        `This parcel is with ${this.courierLabel(order.courierProvider)} now - it moves to ${next} when the courier reports it, not from here.`,
      );
    }
    if (order.courierBookingState) {
      throw new ConflictException('A courier booking is being checked. Please wait before changing this order.');
    }
    if (order.courierConsignmentId && next !== STATUS_FLOW[order.status]) {
      throw new ConflictException('A courier is already booked. This order cannot move back to an earlier step.');
    }
    // Packing is what books the platform's courier. An order packed before
    // that rule (or whose booking failed) is booked at handover instead.
    const booksCourier = (next === 'Packed' || next === 'HandedOver') && !order.courierConsignmentId &&
      (order.deliveryMode === 'carrybee' || (!order.deliveryMode && await this.courierSettings.courierRequired()));
    if (booksCourier && next === 'Packed') {
      if (order.status !== 'Confirmed') throw new BadRequestException('Confirm the order before packing it.');
      return this.bookCourier(shopId, id, place, 'Packed');
    }
    if (booksCourier) {
      if (order.status !== 'Packed') throw new BadRequestException('Pack the order before handing it over to CarryBee.');
      return this.bookCourier(shopId, id, place, 'HandedOver');
    }
    if (next === 'HandedOver') {
      await this.assertHandoverAllowed(order);
    }
    // Only reachable on a manually-delivered order (no consignment, couriers
    // not mandatory) - a courier-booked one never gets this far by hand.
    const codCollected =
      next === 'Delivered' &&
      order.pay === 'Due' &&
      (await this.isCodOrder(order));
    const [row] = await this.db
      .update(orders)
      .set({
        status: next,
        // Starts the dispatch clock. Stamped once - a seller who steps an
        // order back to 'New' and forward again inside the edit window does
        // not get a fresh seven days out of it.
        ...(next === 'Confirmed' &&
          !order.confirmedAt && { confirmedAt: new Date() }),
        ...(next === 'HandedOver' && { handedOverAt: new Date() }),
        ...(codCollected && { pay: 'Paid' as const }),
      })
      .where(and(eq(orders.id, order.id), eq(orders.status, order.status), isNull(orders.courierBookingState)))
      .returning();
    if (!row) throw new ConflictException('This order changed while you were editing it. Refresh and try again.');
    const copy = STATUS_NOTIFICATION[next];
    if (copy) {
      await this.notifications.orderEvent(
        this.db,
        row,
        'order_status',
        `Order ${row.reference} ${next.toLowerCase()}`,
        `Your order ${copy}.`,
      );
    }
    const items = await this.db.query.orderItems.findMany({
      where: eq(orderItems.orderId, order.id),
    });
    return OrderResponse.fromRow(row, items);
  }

  /**
   * Seller confirms a direct transfer (bKash/Nagad "send money" to their own
   * number) actually arrived. Gateway-collected methods confirm themselves,
   * so they are excluded - a seller cannot self-mark platform money as paid.
   */
  async markPaid(shopId: string, id: string): Promise<OrderResponse> {
    const order = await this.requireOwned(shopId, id);
    if (order.pay !== 'Due') {
      throw new ConflictException(
        'Only unpaid (due) orders can be marked paid.',
      );
    }
    if (order.status === 'Cancelled') {
      throw new ConflictException('This order was cancelled.');
    }
    if (order.courierConsignmentId || order.courierBookingState ||
        (order.deliveryMode === 'carrybee' && !AMOUNT_ADJUSTABLE.includes(order.status))) {
      throw new ConflictException('Courier payments are confirmed automatically. This order cannot be marked paid manually.');
    }
    if (order.advancePaidAt && order.status !== 'Delivered') {
      throw new ConflictException(
        'The remaining balance is due on delivery and cannot be confirmed yet.',
      );
    }
    const method = order.paymentMethod
      ? (await this.paymentMethods.byCode()).get(order.paymentMethod)
      : undefined;
    if (method && method.gateway !== 'none') {
      throw new ConflictException(
        'This order is collected by the payment gateway and confirms automatically.',
      );
    }
    // Protected COD has two receipts: the advance, then the balance. The first
    // confirmation records only the advance and intentionally leaves the
    // order Due for the cash collected at delivery.
    const confirmsAdvance = order.advanceCents > 0 && !order.advancePaidAt;
    const [row] = await this.db
      .update(orders)
      .set(
        confirmsAdvance
          ? { advancePaidAt: new Date() }
          : { pay: 'Paid' as const },
      )
      .where(and(eq(orders.id, order.id), eq(orders.pay, 'Due'),
        eq(orders.status, order.status), isNull(orders.courierConsignmentId), isNull(orders.courierBookingState)))
      .returning();
    if (!row) throw new ConflictException('This order changed while confirming payment. Refresh and try again.');
    await this.notifications.orderEvent(
      this.db,
      row,
      'payment_confirmed',
      `Payment received for order ${row.reference}`,
      confirmsAdvance
        ? 'The seller confirmed your advance payment. Pay the remaining balance when your order arrives.'
        : 'The seller confirmed your payment. Thank you!',
    );
    const items = await this.db.query.orderItems.findMany({
      where: eq(orderItems.orderId, order.id),
    });
    return OrderResponse.fromRow(row, items);
  }

  // ── Buyer-approved amount adjustments ────────────────────────

  /**
   * Seller changes an order total (with a reason). A **decrease** only benefits
   * the buyer, so it is auto-applied and the buyer is simply informed (a card in
   * the chat thread). An **increase** needs the buyer's consent: it stays pending
   * and posts an approval card the buyer acts on in chat (or their profile).
   *
   * Only on unpaid (Due) orders that haven't shipped and have no courier booked
   * - so no money has moved and the courier COD figure is still the order total.
   * At most one pending proposal at a time.
   *
   * The buyer must hold a *verified* account matching the order (verified email
   * now; verified phone once that exists): approval is an authenticated,
   * account-only action, so a guest order - or one matched only by an
   * unverified identifier - can't be adjusted (there'd be no owner to approve,
   * and no thread to notify). Such orders are blocked up front.
   */
  async requestAmountAdjustment(
    shopId: string,
    id: string,
    input: { newTotal: number; reason: string },
  ): Promise<OrderResponse> {
    const order = await this.requireOwned(shopId, id);
    if (order.resellerListingId || order.tradeQuoteId) throw new ConflictException('Reseller offers and accepted quotes have fixed prices. Cancel and place a new order to change the amount.');
    const reason = input.reason.trim();
    if (!reason) {
      throw new BadRequestException('Add a short reason for the change.');
    }
    if (
      order.status === 'Cancelled' ||
      !AMOUNT_ADJUSTABLE.includes(order.status)
    ) {
      throw new BadRequestException(
        'This order can no longer be changed - amount changes are only possible before it ships.',
      );
    }
    if (order.pay !== 'Due') {
      throw new ConflictException(
        'Only unpaid (due) orders can have their amount changed for buyer approval.',
      );
    }
    if (order.advancePaidAt) {
      throw new ConflictException(
        'The amount cannot be changed after an advance payment has been received.',
      );
    }
    if (order.courierConsignmentId || order.courierBookingState) {
      throw new ConflictException(
        'A courier is already booked - the amount is locked to the consignment.',
      );
    }
    if (!(await this.orderHasBuyerAccount(order))) {
      // Orders placed with only a phone carry a synthetic "<phone>@phone.local"
      // email - point the seller at the phone number in that case.
      const identifier = order.email.endsWith('@phone.local')
        ? 'phone number'
        : 'email';
      throw new BadRequestException(
        `This order isn't tied to a verified buyer account, so there's no owner to approve a change. It becomes available once the buyer verifies an account using this order's ${identifier}.`,
      );
    }
    const newTotalCents = dollarsToCents(input.newTotal);
    if (!Number.isFinite(newTotalCents) || newTotalCents <= 0) {
      throw new BadRequestException('Enter a valid new amount.');
    }
    if (newTotalCents === order.totalCents) {
      throw new BadRequestException(
        'The new amount is the same as the current total.',
      );
    }
    // The order total always includes delivery, so a change can't drop below it.
    if (newTotalCents < order.deliveryCents) {
      throw new BadRequestException(
        'The new amount cannot be less than the delivery charge.',
      );
    }

    const [existingPending] = await this.db
      .select({ id: orderAmountAdjustments.id })
      .from(orderAmountAdjustments)
      .where(
        and(
          eq(orderAmountAdjustments.orderId, order.id),
          eq(orderAmountAdjustments.status, 'pending'),
        ),
      );
    if (existingPending) {
      throw new ConflictException(
        'This order already has a change waiting for the buyer to approve.',
      );
    }

    const reasonText = reason.slice(0, 300);
    const previousTotalCents = order.totalCents;
    const accountId = await this.resolveOrderAccountId(order);

    if (newTotalCents < previousTotalCents) {
      // ── Decrease: auto-applied, no approval needed ──
      const adjustmentId = await this.db.transaction(async (tx) => {
        const [adj] = await tx
          .insert(orderAmountAdjustments)
          .values({
            orderId: order.id,
            shopId: order.shopId,
            previousTotalCents,
            newTotalCents,
            reason: reasonText,
            status: 'approved',
            resolvedAt: new Date(),
          })
          .returning({ id: orderAmountAdjustments.id });
        await tx
          .update(orders)
          .set({ totalCents: newTotalCents })
          .where(eq(orders.id, order.id));
        if (order.customerId) {
          await this.customers.adjustSpend(
            tx,
            order.customerId,
            newTotalCents - previousTotalCents,
          );
        }
        await this.notifications.orderEvent(
          tx,
          order,
          'order_adjustment',
          `Order ${order.reference} - total lowered`,
          `Good news - the shop lowered your order total to ${formatBdt(newTotalCents)} (${reasonText}).`,
        );
        return adj.id;
      });
      if (accountId) {
        await this.postAdjustmentCard(order, accountId, {
          adjustmentId,
          previousTotalCents,
          newTotalCents,
          reason: reasonText,
          status: 'approved',
        });
      }
    } else {
      // ── Increase: needs the buyer's approval ──
      const [adj] = await this.db
        .insert(orderAmountAdjustments)
        .values({
          orderId: order.id,
          shopId: order.shopId,
          previousTotalCents,
          newTotalCents,
          reason: reasonText,
        })
        .returning({ id: orderAmountAdjustments.id });
      await this.notifications.orderEvent(
        this.db,
        order,
        'order_adjustment',
        `Order ${order.reference} - approval needed`,
        `The seller updated your order total to ${formatBdt(newTotalCents)} (${reasonText}). Approve or decline it in chat or your profile.`,
      );
      if (accountId) {
        await this.postAdjustmentCard(order, accountId, {
          adjustmentId: adj.id,
          previousTotalCents,
          newTotalCents,
          reason: reasonText,
          status: 'pending',
        });
      }
    }

    return this.orderResponseWithHistory(order.id);
  }

  /** The verified account id that owns an order (or null), used to address the
   *  chat thread and confirm ownership - same match rule as the reprice gate. */
  private async resolveOrderAccountId(
    order: Pick<OrderRow, 'userId' | 'email' | 'phone'>,
  ): Promise<string | null> {
    // Placed while signed in, or claimed since - then there is nothing to
    // work out, and no chance of the contact details having moved on.
    if (order.userId) return order.userId;
    const phone = normalizePhone(order.phone);
    const email = order.email.toLowerCase();
    const candidates = await this.db.query.users.findMany({
      where: phone
        ? or(eq(users.email, email), eq(users.phone, phone))
        : eq(users.email, email),
      columns: {
        id: true,
        email: true,
        phone: true,
        emailVerified: true,
        phoneVerified: true,
      },
    });
    const match = candidates.find(
      (b) =>
        (b.emailVerified && b.email === email) ||
        (b.phoneVerified && !!phone && b.phone === phone),
    );
    return match?.id ?? null;
  }

  /** How many ordered lines the chat card shows before it says "+N more". */
  private static readonly ADJUST_CARD_LINES = 3;

  /**
   * Post the order-amount change card into the (buyer, shop) chat thread.
   *
   * The card carries a snapshot of the order it changes - the first few lines
   * with their photos, what shipping costs, when it was placed, how it is
   * being paid - so the buyer can tell what they are approving without leaving
   * the thread. Snapshotted, like every other card: a later catalogue edit
   * must not rewrite what the shop asked them to agree to.
   */
  private async postAdjustmentCard(
    order: OrderRow,
    accountId: string,
    a: {
      adjustmentId: string;
      previousTotalCents: number;
      newTotalCents: number;
      reason: string;
      status: 'pending' | 'approved';
    },
  ): Promise<void> {
    const [shop, lines, methods] = await Promise.all([
      this.db.query.shops.findFirst({
        where: eq(shops.id, order.shopId),
        columns: { currency: true },
      }),
      this.db.query.orderItems.findMany({
        where: eq(orderItems.orderId, order.id),
        with: {
          product: {
            columns: { slug: true, images: true, emoji: true, tone: true },
          },
        },
      }),
      this.paymentMethods.byCode(),
    ]);
    // Shipping and combo-reconciliation rows are not things the buyer bought.
    const bought = productLines(lines);
    const method = order.paymentMethod
      ? methods.get(order.paymentMethod)
      : undefined;

    await this.messages.postShopMessage(order.shopId, accountId, {
      type: 'adjustment',
      adjustment: {
        adjustmentId: a.adjustmentId,
        displayId: order.reference,
        previousTotal: centsToDollars(a.previousTotalCents),
        newTotal: centsToDollars(a.newTotalCents),
        reason: a.reason,
        currency: shop?.currency ?? 'BDT',
        direction:
          a.newTotalCents < a.previousTotalCents ? 'decrease' : 'increase',
        status: a.status,
        items: bought.slice(0, OrdersService.ADJUST_CARD_LINES).map((l) => ({
          name: l.name,
          qty: l.qty,
          variant: l.variant ?? undefined,
          lineTotal: centsToDollars(l.unitPriceCents * l.qty),
          imageUrl: l.product?.images?.[0],
          emoji: l.product?.emoji,
          tone: l.product?.tone,
          slug: l.product?.slug,
        })),
        moreItems: Math.max(0, bought.length - OrdersService.ADJUST_CARD_LINES),
        itemCount: bought.reduce((n, l) => n + l.qty, 0),
        delivery: centsToDollars(order.deliveryCents),
        placedAt: order.placedAt.toISOString(),
        orderStatus: order.status,
        paymentMethod: order.paymentMethod ?? undefined,
        paymentLabel: method?.title,
      },
    });
  }

  /** Seller withdraws their own still-pending amount proposal. */
  async withdrawAmountAdjustment(
    shopId: string,
    id: string,
    adjustmentId: string,
  ): Promise<OrderResponse> {
    const order = await this.requireOwned(shopId, id);
    const [row] = await this.db
      .update(orderAmountAdjustments)
      .set({ status: 'withdrawn', resolvedAt: new Date() })
      .where(
        and(
          eq(orderAmountAdjustments.id, adjustmentId),
          eq(orderAmountAdjustments.orderId, order.id),
          eq(orderAmountAdjustments.status, 'pending'),
        ),
      )
      .returning();
    if (!row) {
      throw new NotFoundException(
        'No pending amount change was found to withdraw.',
      );
    }
    // Reflect on the chat card so its buttons disappear, and tell the buyer.
    await this.messages.updateAdjustmentStatus(adjustmentId, 'withdrawn');
    const accountId = await this.resolveOrderAccountId(order);
    if (accountId) {
      await this.messages.postShopMessage(order.shopId, accountId, {
        type: 'text',
        text: `The amount change for order ${order.reference} was withdrawn by the shop.`,
      });
    }
    return this.orderResponseWithHistory(order.id);
  }

  /**
   * Buyer approves or declines a pending amount change from their profile.
   * Ownership is the order-email ↔ account match (same link the buyer's order
   * list uses). Runs in a transaction so the order total and the adjustment
   * status can't diverge.
   */
  async respondToAdjustmentByBuyer(
    buyerEmail: string,
    shopId: string,
    reference: string,
    adjustmentId: string,
    approve: boolean,
  ): Promise<OrderResponse> {
    const result = await this.db.transaction(async (tx) => {
      const order = await tx.query.orders.findFirst({
        where: and(eq(orders.shopId, shopId), eq(orders.reference, reference)),
      });
      // A foreign/missing order is reported identically so the endpoint can't
      // be used to probe other buyers' orders.
      if (!order || order.email.toLowerCase() !== buyerEmail.toLowerCase()) {
        throw new NotFoundException('Order not found');
      }
      const adjustment = await tx.query.orderAmountAdjustments.findFirst({
        where: and(
          eq(orderAmountAdjustments.id, adjustmentId),
          eq(orderAmountAdjustments.orderId, order.id),
        ),
      });
      if (!adjustment || adjustment.status !== 'pending') {
        throw new ConflictException(
          'This amount change is no longer awaiting your approval.',
        );
      }

      const row = await this.applyAdjustmentDecision(
        tx,
        order,
        adjustment,
        approve,
      );

      const [items, adjustments] = await Promise.all([
        tx.query.orderItems.findMany({
          where: eq(orderItems.orderId, order.id),
        }),
        tx.query.orderAmountAdjustments.findMany({
          where: eq(orderAmountAdjustments.orderId, order.id),
        }),
      ]);
      return {
        response: OrderResponse.fromRow(row, items, adjustments),
        order: row,
        newTotalCents: adjustment.newTotalCents,
      };
    });

    // Post-commit: reflect the outcome on the chat card and add a history line.
    await this.messages.updateAdjustmentStatus(
      adjustmentId,
      approve ? 'approved' : 'rejected',
    );
    const accountId = await this.resolveOrderAccountId(result.order);
    if (accountId) {
      await this.messages.postShopMessage(shopId, accountId, {
        type: 'text',
        text: approve
          ? `Order ${reference} total updated to ${formatBdt(result.newTotalCents)}.`
          : `The amount change for order ${reference} was declined - total stays ${formatBdt(result.order.totalCents)}.`,
      });
    }
    return result.response;
  }

  /**
   * Shared approve/decline core for the buyer path. Marks the adjustment
   * resolved; on approval rewrites the order total (guarding that it hasn't
   * moved since the request) and re-syncs the customer's lifetime spend by the
   * delta. Emits a buyer notification. Returns the possibly-updated order row.
   */
  private async applyAdjustmentDecision(
    tx: OrdersTx,
    order: OrderRow,
    adjustment: {
      id: string;
      previousTotalCents: number;
      newTotalCents: number;
    },
    approve: boolean,
  ): Promise<OrderRow> {
    if (approve && (order.pay !== 'Due' || order.advancePaidAt ||
        order.courierConsignmentId || order.courierBookingState || !AMOUNT_ADJUSTABLE.includes(order.status))) {
      throw new ConflictException('This order can no longer have its amount changed.');
    }
    await tx
      .update(orderAmountAdjustments)
      .set({
        status: approve ? 'approved' : 'rejected',
        resolvedAt: new Date(),
      })
      .where(eq(orderAmountAdjustments.id, adjustment.id));

    let row = order;
    if (approve) {
      // Guard against the total having moved since the proposal was made
      // (another adjustment, a refund, …): only apply from the quoted total.
      if (order.totalCents !== adjustment.previousTotalCents) {
        throw new ConflictException(
          'The order total changed since this request - please ask the seller to send it again.',
        );
      }
      [row] = await tx
        .update(orders)
        .set({ totalCents: adjustment.newTotalCents })
        .where(eq(orders.id, order.id))
        .returning();
      if (order.customerId) {
        await this.customers.adjustSpend(
          tx,
          order.customerId,
          adjustment.newTotalCents - adjustment.previousTotalCents,
        );
      }
    }

    await this.notifications.orderEvent(
      tx,
      row,
      'order_adjustment',
      `Order ${row.reference} - amount ${approve ? 'approved' : 'declined'}`,
      approve
        ? `You approved the updated total of ${formatBdt(adjustment.newTotalCents)}.`
        : `You declined the seller's updated total. Your order total stays ${formatBdt(order.totalCents)}.`,
    );
    return row;
  }

  /** Reload an order as a full OrderResponse (items + amount history). */
  private async orderResponseWithHistory(
    orderId: string,
  ): Promise<OrderResponse> {
    const order = await this.db.query.orders.findFirst({
      where: eq(orders.id, orderId),
      with: { items: true, adjustments: true },
    });
    if (!order) {
      throw new NotFoundException('Order not found');
    }
    const hasAccount = await this.orderHasBuyerAccount(order);
    return OrderResponse.fromRow(
      order,
      order.items,
      order.adjustments,
      hasAccount,
    );
  }

  /**
   * Does this order belong to a buyer who has *verified* the matching
   * identifier? Only a verified email (or, once it exists, a verified phone)
   * counts - a guest order attaches to an account only after the owner proves
   * they own the email/phone it was placed with. This gates repricing so a
   * change can only be approved by the real order owner.
   */
  private async orderHasBuyerAccount(
    order: Pick<OrderRow, 'email' | 'phone'>,
  ): Promise<boolean> {
    const phone = normalizePhone(order.phone);
    const email = order.email.toLowerCase();
    const candidates = await this.db.query.users.findMany({
      where: phone
        ? or(eq(users.email, email), eq(users.phone, phone))
        : eq(users.email, email),
      columns: {
        email: true,
        phone: true,
        emailVerified: true,
        phoneVerified: true,
      },
    });
    return candidates.some(
      (b) =>
        (b.emailVerified && b.email === email) ||
        (b.phoneVerified && !!phone && b.phone === phone),
    );
  }

  /**
   * Batch version of {@link orderHasBuyerAccount} for the list page: one query
   * resolves which of the given orders belong to a verified account. Returns
   * the set of order ids that do.
   */
  private async orderIdsWithBuyerAccount(
    rows: Pick<OrderRow, 'id' | 'email' | 'phone'>[],
  ): Promise<Set<string>> {
    const emails = [
      ...new Set(rows.map((r) => r.email.toLowerCase()).filter(Boolean)),
    ];
    const phones = [
      ...new Set(rows.map((r) => normalizePhone(r.phone)).filter(Boolean)),
    ];
    if (!emails.length && !phones.length) return new Set();
    const accounts = await this.db.query.users.findMany({
      where: or(
        emails.length ? inArray(users.email, emails) : undefined,
        phones.length ? inArray(users.phone, phones) : undefined,
      ),
      columns: {
        email: true,
        phone: true,
        emailVerified: true,
        phoneVerified: true,
      },
    });
    // Only verified identifiers attach an order to an account.
    const verifiedEmails = new Set(
      accounts.filter((a) => a.emailVerified && a.email).map((a) => a.email),
    );
    const verifiedPhones = new Set(
      accounts.filter((a) => a.phoneVerified && a.phone).map((a) => a.phone),
    );
    const out = new Set<string>();
    for (const r of rows) {
      const phone = normalizePhone(r.phone);
      if (
        verifiedEmails.has(r.email.toLowerCase()) ||
        (phone && verifiedPhones.has(phone))
      ) {
        out.add(r.id);
      }
    }
    return out;
  }

  /**
   * Refund a paid order and unwind its contribution to the customer's spend.
   * Cancelled orders were already unwound by `cancel` and cannot also be
   * refunded (that would subtract the money twice).
   */
  async refund(shopId: string, id: string): Promise<OrderResponse> {
    const result = await this.db.transaction(async (tx) => {
      const order = await tx.query.orders.findFirst({
        where: this.orderIdFilter(shopId, id),
      });
      if (!order) {
        throw new NotFoundException('Order not found');
      }
      if (order.pay === 'Refunded') {
        throw new ConflictException('Order is already refunded');
      }
      if (order.pay !== 'Paid') {
        throw new ConflictException('Only paid orders can be refunded');
      }
      if (order.status === 'Cancelled') {
        throw new ConflictException('Cancelled orders cannot be refunded');
      }
      // The money followed the replacement order. Refunding this one too
      // would give back cash the shop has already spent on new goods.
      if (order.status === 'Exchanged') {
        throw new ConflictException(
          'This order was exchanged - refund the replacement order instead.',
        );
      }
      const [row] = await tx
        .update(orders)
        .set({ pay: 'Refunded' })
        .where(eq(orders.id, order.id))
        .returning();
      if (order.customerId) {
        await this.customers.applyRefund(
          tx,
          order.customerId,
          order.totalCents,
        );
      }
      await this.notifications.orderEvent(
        tx,
        row,
        'order_refunded',
        `Order ${row.reference} refunded`,
        'Your payment for this order has been refunded.',
      );
      const items = await tx.query.orderItems.findMany({
        where: eq(orderItems.orderId, order.id),
      });
      return { response: OrderResponse.fromRow(row, items), orderId: order.id };
    });
    await this.fileRefund(
      result.orderId,
      `Refund for order ${result.response.id}`,
      'seller',
    );
    return result.response;
  }

  /**
   * Refunds filed against one of this shop's orders.
   *
   * Deliberately reports where the money *is*, not just that a refund was
   * asked for: 'processing' means the gateway took the request and the buyer
   * does not have it yet, which is the thing a seller answering "where is my
   * money" actually needs to know.
   */
  async refundsFor(shopId: string, id: string) {
    const order = await this.requireOwned(shopId, id);
    const rows = await this.refunds.forOrder(order.id);
    return rows.map((r) => ({
      id: r.id,
      amount: centsToDollars(r.amountCents),
      status: r.status,
      provider: r.provider,
      reference: r.refundRefId ?? undefined,
      reason: r.reason ?? undefined,
      errorReason: r.errorReason ?? undefined,
      initiatedBy: r.initiatedBy,
      requestedAt: r.requestedAt.toISOString(),
      settledAt: r.settledAt?.toISOString(),
    }));
  }

  /**
   * Ask the gateway for the money back, once the order has already been
   * marked refunded and committed.
   *
   * Outside the transaction on purpose: filing a refund is a round trip to
   * another company, and holding the order's row lock across it would let a
   * slow gateway stall everything else touching that order. If it cannot be
   * filed now the refund row survives as 'requested' and the refunds sweep
   * retries it, so the worst case is a delay rather than a buyer who is never
   * paid back.
   */
  private async fileRefund(
    orderId: string,
    reason: string,
    initiatedBy: 'seller' | 'auto',
  ): Promise<void> {
    try {
      await this.refunds.refundOrder(orderId, { reason, initiatedBy });
    } catch (err) {
      this.logger.error(
        `Refund could not be filed for order ${orderId}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Replace a delivered order with a new one for different goods.
   *
   * The buyer already paid; nothing is charged again and nothing is refunded.
   * The original is stamped 'Exchanged' - it keeps its money, its place in the
   * customer's history and its settlement - and a replacement order is raised
   * carrying the same contact and address, already paid for, sitting on
   * 'Confirmed' so the shop's next move is to pack it.
   *
   * The replacement is deliberately excluded from settlement and from the
   * customer's lifetime spend (see `exchangedFromOrderId` in the settlements
   * queries): the money it represents was counted once already, on the order
   * it replaces. Counting it twice would pay the shop twice for one sale.
   */
  async exchange(
    shopId: string,
    id: string,
    items: { productId: string; qty: number }[],
  ): Promise<OrderResponse> {
    if (!items.length) {
      throw new BadRequestException('Choose at least one replacement item');
    }
    return this.db.transaction(async (tx) => {
      const order = await tx.query.orders.findFirst({
        where: this.orderIdFilter(shopId, id),
      });
      if (!order) throw new NotFoundException('Order not found');
      if (order.status !== 'Delivered') {
        throw new ConflictException('Only a delivered order can be exchanged.');
      }
      if (order.pay === 'Refunded') {
        throw new ConflictException(
          'This order was refunded - there is nothing left to exchange.',
        );
      }

      // Price the replacement from today's catalogue, and take its stock the
      // same guarded way checkout does.
      let totalCents = 0;
      let totalUnits = 0;
      const rows: {
        productId: string;
        name: string;
        qty: number;
        unitPriceCents: number;
      }[] = [];
      for (const pick of items) {
        const qty = Math.max(1, Math.floor(pick.qty));
        const product = await tx.query.products.findFirst({
          where: and(
            eq(products.id, pick.productId),
            eq(products.shopId, shopId),
          ),
        });
        if (!product) {
          throw new NotFoundException('Replacement item not found');
        }
        const updated = await tx
          .update(products)
          .set({ stock: sql`${products.stock} - ${qty}` })
          .where(and(eq(products.id, product.id), gte(products.stock, qty)))
          .returning({ id: products.id });
        if (!updated.length) {
          throw new ConflictException(
            `Not enough stock of ${product.name} for this exchange`,
          );
        }
        let replacementPrice = commerceUnitPrice(product.commerce, order.commerceMode ?? 'retail', qty, product.priceCents);
        if (order.resellerListingId) {
          const listing = await tx.query.resellerListings.findFirst({ where: eq(resellerListings.id, order.resellerListingId) });
          if (!listing || listing.productId !== product.id) throw new ConflictException('Reseller exchanges use the original product. Refund the order to substitute another product.');
          replacementPrice = listing.sellingPriceCents;
        }
        totalCents += replacementPrice * qty;
        totalUnits += qty;
        rows.push({
          productId: product.id,
          name: product.name,
          qty,
          unitPriceCents: replacementPrice,
        });
      }

      const reference = await this.nextReference(tx, shopId);
      const [replacement] = await tx
        .insert(orders)
        .values({
          reference,
          shopId,
          customerId: order.customerId,
          userId: order.userId,
          customerName: order.customerName,
          email: order.email,
          phone: order.phone,
          qty: totalUnits,
          totalCents,
          // The buyer paid delivery once already. An exchange the shop is
          // sending out is not a second delivery to charge them for.
          deliveryCents: 0,
          status: 'Confirmed',
          // Already settled on the original, so the replacement is born paid
          // and the shop is never waiting on money that has already arrived.
          pay: 'Paid',
          paymentMethod: order.paymentMethod,
          channel: order.channel,
          commerceMode: order.commerceMode,
          resellerShopId: order.resellerShopId,
          resellerListingId: order.resellerListingId,
          buyerShop: order.buyerShop,
          address: order.address,
          confirmedAt: new Date(),
          exchangedFromOrderId: order.id,
          deliveryMode: order.deliveryMode,
        })
        .returning();

      await tx.insert(orderItems).values(
        rows.map((r) => ({
          orderId: replacement.id,
          productId: r.productId,
          name: r.name,
          qty: r.qty,
          units: r.qty,
          unitPriceCents: r.unitPriceCents,
        })),
      );

      await tx
        .update(orders)
        .set({ status: 'Exchanged' })
        .where(eq(orders.id, order.id));

      await this.notifications.orderEvent(
        tx,
        replacement,
        'order_status',
        `Order ${replacement.reference} is your exchange for ${order.reference}`,
        'The shop has raised a replacement order for you. Nothing more to pay - it will be packed and sent out.',
      );

      const newItems = await tx.query.orderItems.findMany({
        where: eq(orderItems.orderId, replacement.id),
      });
      return OrderResponse.fromRow(replacement, newItems);
    });
  }

  /**
   * Cancel an unconfirmed/confirmed order the customer never went through with.
   * Only allowed before packing. Restocks every line item, marks the order
   * 'Cancelled', and unwinds the order from the customer's lifetime aggregates.
   */
  async cancel(shopId: string, id: string): Promise<OrderResponse> {
    return this.db.transaction(async (tx) => {
      const order = await tx.query.orders.findFirst({
        where: this.orderIdFilter(shopId, id),
      });
      if (!order) {
        throw new NotFoundException('Order not found');
      }
      if (!CANCELLABLE.includes(order.status)) {
        throw new BadRequestException(
          "Only orders that haven't been packed can be cancelled",
        );
      }
      // A refunded order was already unwound from the customer's spend -
      // cancelling it too would subtract the money a second time.
      if (order.pay === 'Refunded') {
        throw new ConflictException(
          'This order was refunded; it can no longer be cancelled.',
        );
      }
      const row = await this.cancelTx(tx, order, { reason: 'seller' });
      await this.notifications.orderEvent(
        tx,
        row,
        'order_cancelled',
        `Order ${row.reference} cancelled`,
        'This order has been cancelled. Any stock has been released.',
      );
      const items = await tx.query.orderItems.findMany({
        where: eq(orderItems.orderId, order.id),
      });
      return OrderResponse.fromRow(row, items);
    });
  }

  /**
   * One of the buyer's own orders in full - what the profile's order drawer
   * renders. The list payload stays deliberately thin (no product media across
   * every order the account ever placed), so the whole picture is fetched one
   * order at a time, when it is actually opened.
   *
   * Ownership is the same order-email ↔ account match the list is built on,
   * and a foreign order is reported exactly like a missing one so references
   * can't be probed.
   */
  async orderDetailForBuyer(
    buyerEmail: string,
    shopId: string,
    reference: string,
  ): Promise<BuyerOrderDetailResponse> {
    const order = await this.db.query.orders.findFirst({
      where: and(eq(orders.shopId, shopId), eq(orders.reference, reference)),
      with: {
        shop: { columns: { name: true, handle: true } },
        adjustments: true,
        items: {
          with: {
            product: {
              columns: { slug: true, images: true, emoji: true, tone: true },
            },
          },
        },
      },
    });
    if (!order || order.email.toLowerCase() !== buyerEmail.toLowerCase()) {
      throw new NotFoundException('Order not found');
    }
    const methods = await this.paymentMethods.byCode();
    const method = order.paymentMethod
      ? methods.get(order.paymentMethod)
      : undefined;

    const items = order.items.map((l) => ({
      name: l.name,
      qty: l.qty,
      variant: l.variant ?? undefined,
      unitPrice: centsToDollars(l.unitPriceCents),
      lineTotal: centsToDollars(l.unitPriceCents * l.qty),
      kind: orderLineKind(l),
      imageUrl: l.product?.images?.[0],
      emoji: l.product?.emoji,
      tone: l.product?.tone,
      slug: l.product?.slug,
    }));
    const bought = items.filter((l) => l.kind === 'product');

    return {
      reference: order.reference,
      shopId: order.shopId,
      shopName: order.buyerShop?.name ?? order.shop?.name ?? 'Shop',
      shopHandle: order.buyerShop?.handle ?? order.shop?.handle ?? '',
      status: order.status,
      pay: order.pay,
      placedAt: order.placedAt.toISOString(),
      paymentMethod: order.paymentMethod ?? undefined,
      paymentLabel: method?.title,
      items,
      qty: bought.reduce((n, l) => n + l.qty, 0),
      itemsSubtotal: bought.reduce((s, l) => s + l.lineTotal, 0),
      delivery: centsToDollars(order.deliveryCents),
      discount: centsToDollars(order.discountCents),
      couponCode: order.couponCode ?? undefined,
      total: centsToDollars(order.totalCents),
      address: order.address ?? undefined,
      courierProvider: order.courierProvider ?? undefined,
      courierTrackingCode: order.courierTrackingCode ?? undefined,
      courierStatus: order.courierStatus ?? undefined,
      courierStatusAt: order.courierStatusAt?.toISOString(),
      adjustments: [...order.adjustments]
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .map((a) => ({
          id: a.id,
          previousTotal: centsToDollars(a.previousTotalCents),
          newTotal: centsToDollars(a.newTotalCents),
          reason: a.reason,
          status: a.status,
          createdAt: a.createdAt.toISOString(),
          resolvedAt: a.resolvedAt?.toISOString(),
        })),
      canCancel:
        BUYER_CANCELLABLE.includes(order.status) && order.pay !== 'Paid',
    };
  }

  /**
   * Buyer self-service cancel - only while the order is still 'New' (the shop
   * admin hasn't confirmed it). Ownership is the order-email ↔ account match,
   * the same link the buyer's order list is built on. Paid orders are excluded:
   * cancelling one implies a refund, which stays a shop-side action.
   */
  async cancelByBuyer(
    buyerEmail: string,
    shopId: string,
    reference: string,
  ): Promise<OrderResponse> {
    return this.db.transaction(async (tx) => {
      const order = await tx.query.orders.findFirst({
        where: and(eq(orders.shopId, shopId), eq(orders.reference, reference)),
      });
      // A foreign order is reported identically to a missing one, so the
      // endpoint can't be used to probe other buyers' references.
      if (!order || order.email.toLowerCase() !== buyerEmail.toLowerCase()) {
        throw new NotFoundException('Order not found');
      }
      if (order.status === 'Cancelled') {
        throw new ConflictException('This order is already cancelled.');
      }
      if (!BUYER_CANCELLABLE.includes(order.status) || order.pay === 'Paid') {
        throw new BadRequestException(
          'The shop has already started processing this order - please contact the shop to cancel it.',
        );
      }
      const row = await this.cancelTx(tx, order, { reason: 'buyer' });
      await this.notifications.orderEvent(
        tx,
        row,
        'order_cancelled',
        `Order ${row.reference} cancelled`,
        'You cancelled this order. Any reserved stock has been released.',
      );
      const items = await tx.query.orderItems.findMany({
        where: eq(orderItems.orderId, order.id),
      });
      return OrderResponse.fromRow(row, items);
    });
  }

  /**
   * Shared cancel core: restock, mark 'Cancelled', unwind customer stats.
   *
   * `restock` is not always right. A parcel that has already been handed to a
   * courier is somewhere on a van, and putting its units back on the shelf
   * would invent inventory the shop does not have - so a cancellation that
   * late records the cancellation and leaves the stock alone.
   */
  private async cancelTx(
    tx: OrdersTx,
    order: OrderRow,
    opts: { reason?: CancelReason; restock?: boolean } = {},
  ): Promise<OrderRow> {
    const { reason, restock = true } = opts;
    const [current] = await tx.select({ bookingState: orders.courierBookingState }).from(orders)
      .where(eq(orders.id, order.id)).for('update');
    if (current?.bookingState) throw new ConflictException('The courier booking must be checked before cancelling this order.');
    const items = await tx.query.orderItems.findMany({
      where: eq(orderItems.orderId, order.id),
    });
    // Put the reserved stock back for every line that still points at a
    // live product (productId is null once a product has been deleted).
    const returns: VariantDeduction[] = [];
    for (const item of restock ? items : []) {
      if (!item.productId) continue;
      // Give back what the line actually took: `units` for anything placed
      // since that column existed, `qty` for older rows - which is also all
      // those orders ever had deducted for non-pack lines.
      const units = item.units ?? item.qty;
      // On a product that still sells exact rows this increment is overwritten
      // a few lines down, where the aggregate is recomputed from those rows -
      // so it neither double-counts nor invents stock for a row the seller has
      // since deleted. It only survives when the product has left the exact
      // model entirely, which is precisely when it is the right place to land.
      await tx
        .update(products)
        .set({ stock: sql`${products.stock} + ${units}` })
        .where(eq(products.id, item.productId));
      // Lines placed before per-option stock existed have no pick recorded;
      // those only ever moved the product-level counter, so there is nothing
      // else to give back.
      if (item.variantPick && Object.keys(item.variantPick).length) {
        returns.push({
          productId: item.productId,
          variantPick: item.variantPick,
          combinationId: item.variantCombinationId,
          units,
        });
      }
    }
    // Options the seller has stopped tracking since the order are skipped by
    // applyVariantStock rather than resurrected with a count.
    await this.applyVariantStock(tx, returns, 1);
    // Hand the coupon use back - a cancelled order shouldn't burn the buyer's
    // one redemption, nor a slot from a capped code.
    await this.shopCoupons.releaseForOrder(tx, order.id);

    /* Money the buyer has actually parted with comes back with the
       cancellation, in the same breath and the same transaction. Note this
       marks the order refunded rather than calling `refund()`: that method
       unwinds the customer's spend on its own, and `unwindOrder` below already
       does it - running both would subtract the same money twice. */
    const refunding = order.pay === 'Paid';
    const [row] = await tx
      .update(orders)
      .set({
        status: 'Cancelled',
        cancelledAt: new Date(),
        ...(reason && { cancelReason: reason }),
        ...(refunding && { pay: 'Refunded' as const }),
      })
      .where(eq(orders.id, order.id))
      .returning();
    if (order.customerId) {
      await this.customers.unwindOrder(tx, order.customerId, order.totalCents);
    }
    return row;
  }

  /* ── The deadlines ────────────────────────────────────────────────
     A shop that goes quiet used to cost the buyer their money and their
     patience indefinitely. These sweeps are the platform declining to wait on
     the shop's behalf past a published limit: unconfirmed for three days,
     undispatched for a week after confirming, or undelivered for a month.

     Everything here is idempotent and re-reads the order inside the
     transaction, so two sweeps overlapping - or a seller confirming in the
     same second - cannot cancel an order twice or refund it twice. */

  /** Copy for the buyer, per clock. They are told which one ran out. */
  private static readonly AUTO_CANCEL_COPY: Record<
    string,
    { title: (ref: string) => string; body: string }
  > = {
    auto_unconfirmed: {
      title: (ref) => `Order ${ref} was cancelled`,
      body: `The shop did not confirm this order within ${ORDER_DEADLINES.confirmHours} hours, so it has been cancelled`,
    },
    auto_undispatched: {
      title: (ref) => `Order ${ref} was cancelled`,
      body: `The shop did not hand this order to a courier within ${ORDER_DEADLINES.dispatchDays} days of confirming it, so it has been cancelled`,
    },
    auto_undelivered: {
      title: (ref) => `Order ${ref} was cancelled`,
      body: `This order was not delivered within ${ORDER_DEADLINES.deliverDays} days, so it has been cancelled`,
    },
  };

  /**
   * Cancel one overdue order and tell the buyer why. Re-checks the deadline
   * against the freshly-read row, so an order the seller rescued between the
   * scan and this call is left alone.
   */
  private async autoCancelOrder(orderId: string): Promise<boolean> {
    const outcome = await this.db.transaction(async (tx) => {
      const order = await tx.query.orders.findFirst({
        where: eq(orders.id, orderId),
      });
      if (!order) return { cancelled: false, refund: null };
      const due = orderDeadline(order);
      if (!due || due.dueAt > new Date()) {
        return { cancelled: false, refund: null };
      }

      const row = await this.cancelTx(tx, order, {
        reason: due.reason,
        // Past handover the goods are with the courier, not on the shelf.
        restock: !order.handedOverAt,
      });
      const copy = OrdersService.AUTO_CANCEL_COPY[due.reason];
      const refunded = order.pay === 'Paid';
      await this.notifications.orderEvent(
        tx,
        row,
        'order_cancelled',
        copy.title(row.reference),
        refunded
          ? `${copy.body}. Your payment of ${formatBdt(order.totalCents)} is being refunded.`
          : `${copy.body}. Nothing is owed.`,
      );
      this.logger.log(
        `Auto-cancelled ${row.reference} (${due.reason})${refunded ? ' + refund' : ''}`,
      );
      return {
        cancelled: true,
        refund: refunded ? { id: row.id, reason: due.reason } : null,
      };
    });
    // The money leaves the transaction behind: the cancellation is already
    // durable, so a gateway that is slow or down delays the payout without
    // putting the cancellation itself at risk.
    if (outcome.refund) {
      await this.fileRefund(
        outcome.refund.id,
        `Order cancelled automatically (${outcome.refund.reason})`,
        'auto',
      );
    }
    return outcome.cancelled;
  }

  /**
   * Find every order past one of its deadlines and cancel it.
   *
   * Deliberately a scan of ids followed by one transaction each, rather than
   * one big statement: a cancellation restocks products, releases coupons,
   * rewrites customer aggregates and notifies a buyer, and doing that for a
   * thousand orders under a single lock would hold half the catalogue.
   */
  async sweepOrderDeadlines(): Promise<number> {
    const now = new Date();
    const hoursAgo = (h: number) => new Date(now.getTime() - h * 3600_000);
    const daysAgo = (d: number) => hoursAgo(d * 24);

    const overdue = await this.db
      .select({ id: orders.id })
      .from(orders)
      .where(
        and(
          notInArray(orders.status, [...TERMINAL_STATUSES]),
          // A gateway payment still in flight belongs to the payments sweep.
          ne(orders.pay, 'Pending'),
          or(
            and(
              eq(orders.status, 'New'),
              lt(orders.placedAt, hoursAgo(ORDER_DEADLINES.confirmHours)),
            ),
            and(
              inArray(orders.status, ['Confirmed', 'Packed']),
              isNull(orders.handedOverAt),
              isNotNull(orders.confirmedAt),
              lt(orders.confirmedAt, daysAgo(ORDER_DEADLINES.dispatchDays)),
            ),
            lt(orders.placedAt, daysAgo(ORDER_DEADLINES.deliverDays)),
          ),
        ),
      )
      .limit(DEADLINE_SWEEP_BATCH);

    let cancelled = 0;
    for (const { id } of overdue) {
      try {
        if (await this.autoCancelOrder(id)) cancelled++;
      } catch (err) {
        // One bad order must not stop the rest of the batch; it will be
        // picked up again on the next pass.
        this.logger.error(
          `Auto-cancel failed for order ${id}: ${(err as Error).message}`,
        );
      }
    }
    if (cancelled) {
      this.logger.log(`Deadline sweep cancelled ${cancelled} order(s)`);
    }
    return cancelled;
  }

  /**
   * Void an order whose gateway payment never completed (the gateway refused
   * to open one, the buyer cancelled on the hosted page, or it expired).
   * Idempotent: only acts while the order is still pending.
   */
  async voidPendingOrder(orderId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const order = await tx.query.orders.findFirst({
        where: eq(orders.id, orderId),
      });
      if (!order || order.pay !== 'Pending' || order.status === 'Cancelled') {
        return;
      }
      await this.cancelTx(tx, order, { reason: 'payment_expired' });
    });
  }

  /** Called by the payments flow when the gateway confirms the money. */
  async confirmGatewayPayment(orderId: string): Promise<OrderRow | null> {
    const order = await this.db.query.orders.findFirst({
      where: eq(orders.id, orderId),
    });
    if (!order || order.pay !== 'Pending') return null;
    const isAdvance = order.advanceCents > 0;
    const [row] = await this.db
      .update(orders)
      .set(
        isAdvance
          ? { pay: 'Due' as const, advancePaidAt: new Date() }
          : { pay: 'Paid' as const },
      )
      .where(and(eq(orders.id, orderId), eq(orders.pay, 'Pending')))
      .returning();
    if (row) {
      await this.notifications.orderEvent(
        this.db,
        row,
        'payment_confirmed',
        `Order ${row.reference} confirmed`,
        isAdvance
          ? 'Your 15% advance was received. Pay the remaining balance when your order arrives.'
          : 'Your payment was received and your order is now with the seller.',
      );
    }
    return row ?? null;
  }

  // ── Courier (platform account: CarryBee) ──
  //
  // Every parcel is booked on the operator's own courier credentials. That is
  // deliberate: the courier is the one party in the chain a shop cannot edit,
  // so its consignment - not the seller's word - decides when an order ships,
  // is delivered, or comes back.

  /** Display name for a provider code, for messages the seller reads. */
  private courierLabel(provider: string | null): string {
    return provider === 'carrybee' ? 'CarryBee' : 'the courier';
  }

  /**
   * Whether the seller may still advance this order by hand.
   *
   * Up to 'HandedOver' they always may. Past it the courier owns the order -
   * unless no courier is behind it at all and the platform doesn't insist on
   * one, in which case the seller is the only party who can move it and
   * manual fulfilment stays open to them.
   */
  private async sellerMayAdvance(order: OrderRow): Promise<boolean> {
    if (SELLER_ADVANCEABLE.includes(order.status)) return true;
    if (order.courierConsignmentId) return false;
    if (order.deliveryMode) return order.deliveryMode === 'manual';
    return !(await this.courierSettings.courierRequired());
  }

  /**
   * Handover is the seller declaring the parcel has physically left. When the
   * platform requires its courier, that declaration has to be backed by a
   * consignment - otherwise "handed over" is just a word, and the order could
   * walk to Delivered with nothing verifiable behind it.
   */
  private async assertHandoverAllowed(order: OrderRow): Promise<void> {
    if (order.advanceCents > 0 && !order.advancePaidAt) {
      throw new BadRequestException(
        'Confirm the 15% advance payment before handing over this order.',
      );
    }
    if (order.courierConsignmentId || order.deliveryMode === 'manual') return;
    if (!(await this.courierSettings.courierRequired())) return;
    throw new BadRequestException(
      'Book the parcel with the courier before marking it handed over.',
    );
  }

  /**
   * Book a parcel for a confirmed/packed order on the platform's courier
   * account. The courier collects the order total in cash when the money is
   * still due (COD), nothing when it was prepaid.
   *
   * CarryBee usually derives its numeric city/zone ids from the written
   * address; the booking modal supplies them when it cannot.
   */
  async bookCourier(shopId: string, id: string, opts?: { cityId?: number; zoneId?: number; areaId?: number }, bookingStatus?: 'Packed' | 'HandedOver'): Promise<OrderResponse> {
    const order = await this.requireOwned(shopId, id);
    if (order.courierConsignmentId) {
      const items = await this.db.query.orderItems.findMany({ where: eq(orderItems.orderId, order.id) });
      return OrderResponse.fromRow(order, items);
    }
    if (order.deliveryMode === 'manual') throw new BadRequestException('This order uses manual delivery. Arrange delivery yourself.');
    if (order.deliveryMode === 'carrybee' && order.status !== (bookingStatus === 'Packed' ? 'Confirmed' : 'Packed')) throw new BadRequestException('Confirm and pack the order before handing it over to CarryBee.');
    if (!COURIER_BOOKABLE.includes(order.status)) throw new BadRequestException('Confirm and pack the order before booking a courier.');
    const [claimed] = await this.db.update(orders).set({ courierBookingState: 'creating' }).where(and(
      eq(orders.id, order.id), eq(orders.status, order.status), isNull(orders.courierConsignmentId), isNull(orders.courierBookingState),
    )).returning();
    if (!claimed) throw new ConflictException('A courier booking is already in progress or needs checking. Refresh the order before trying again.');
    try {
      return await this.performCourierBooking(shopId, id, opts, bookingStatus);
    } catch (error) {
      // A timeout might have created a parcel. Never blindly send a second one.
      await this.db.update(orders).set({ courierBookingState: error instanceof CarrybeeBookingUncertain ? 'uncertain' : null })
        .where(and(eq(orders.id, order.id), isNull(orders.courierConsignmentId)));
      if (order.deliveryMode === 'carrybee' && !(error instanceof BadRequestException) && !(error instanceof ConflictException) && !(error instanceof CarrybeeBookingUncertain)) {
        throw new ServiceUnavailableException(`Failed to create parcel in CarryBee. Your order is still ${order.status.toLowerCase()}. Please check the pickup and delivery details, then try again.`);
      }
      throw error;
    }
  }

  private async performCourierBooking(
    shopId: string,
    id: string,
    opts?: { cityId?: number; zoneId?: number; areaId?: number },
    bookingStatus?: 'Packed' | 'HandedOver',
  ): Promise<OrderResponse> {
    const order = await this.requireOwned(shopId, id);
    // Where a successful booking leaves the order. Booking from the delivery
    // panel of an order with no fixed delivery mode leaves its step alone.
    const bookedStatus = bookingStatus ?? (order.deliveryMode === 'carrybee' ? 'HandedOver' as const : null);
    if (order.courierConsignmentId) {
      throw new ConflictException(
        'A courier is already booked for this order.',
      );
    }
    if (!COURIER_BOOKABLE.includes(order.status)) {
      throw new BadRequestException(
        'Book the courier once the order is confirmed or packed.',
      );
    }
    if (order.pay === 'Pending' || order.pay === 'Refunded') throw new BadRequestException('Confirm payment before booking a courier for this order.');
    if (!order.phone) {
      throw new BadRequestException('This order has no delivery phone number.');
    }
    if (order.advanceCents > 0 && !order.advancePaidAt) {
      throw new BadRequestException(
        'Confirm the 15% advance payment before booking a courier.',
      );
    }
    const address = [
      order.address?.line,
      order.address?.area,
      order.address?.pincode,
    ]
      .filter(Boolean)
      .join(', ');
    if (!address) {
      throw new BadRequestException('This order has no delivery address.');
    }
    const active = await this.courierSettings.activeCourier();
    if (!active) {
      throw new BadRequestException(
        'No courier is set up on the platform yet - the operator configures it in the platform console.',
      );
    }
    if (order.deliveryMode === 'carrybee' && active.provider !== 'carrybee') {
      throw new BadRequestException(`CarryBee is currently unavailable. Your order remains ${order.status.toLowerCase()}. Please try again later.`);
    }
    const items = await this.db.query.orderItems.findMany({ where: eq(orderItems.orderId, order.id) });
    const shipment = {
      invoice: `${order.reference.replace('#', '')}-${order.id.slice(0, 8)}`,
      recipientName: order.customerName,
      recipientPhone: order.phone,
      recipientAddress: address,
      codAmountCents:
        order.pay === 'Due' ? order.totalCents - order.advanceCents : 0,
      note: `Order ${order.reference}`,
    };
    // The seller's picks win; otherwise let CarryBee read the address it
    // was given, and only ask when it can't make sense of it.
    const place =
      opts?.cityId && opts.zoneId
        ? { cityId: opts.cityId, zoneId: opts.zoneId }
        : await this.carrybee.resolveAddress(active.config, address);
    if (!place) {
      throw new BadRequestException(
        'Pick the delivery city and zone to book with CarryBee.',
      );
    }
    // Collected from this shop's own address, not a platform-wide one -
    // registered with the courier on the first booking a shop makes.
    const storeId = await this.courierStores.resolve(shopId, active.config);
    const c = await this.carrybee.createOrder(active.config, {
      ...shipment,
      storeId,
      merchantOrderId: shipment.invoice,
      cityId: place.cityId,
      zoneId: place.zoneId,
      areaId: opts?.areaId,
      itemQuantity: order.qty,
      description: `Order ${order.reference}`,
    });
    // CarryBee has no separate tracking code - the consignment ID is it.
    const booked = {
      consignmentId: c.consignmentId,
      trackingCode: c.consignmentId,
      status: 'created',
      deliveryFeeCents: c.deliveryFeeCents,
      codFeeCents: c.codFeeCents,
    };
    const [saved] = await this.db
      .update(orders)
      .set({
        ...(bookedStatus ? { status: bookedStatus,
          ...(bookedStatus === 'HandedOver' && { handedOverAt: new Date() }) } : {}),
        courierBookingState: null,
        courierProvider: active.provider,
        courierConsignmentId: booked.consignmentId,
        courierTrackingCode: booked.trackingCode,
        courierCollectableCents: shipment.codAmountCents,
        courierStatus: booked.status,
        courierStatusAt: new Date(),
        courierDeliveryFeeCents: booked.deliveryFeeCents,
        courierCodFeeCents: booked.codFeeCents,
      })
      .where(and(eq(orders.id, order.id), isNull(orders.courierConsignmentId)))
      .returning().catch(() => { throw new CarrybeeBookingUncertain(); });
    const row = saved ?? await this.requireOwned(shopId, id);
    if (saved && bookedStatus) {
      try {
        await this.notifications.orderEvent(this.db, row, 'order_status',
          `Order ${row.reference} is awaiting courier pickup`, 'Your order is packed and a CarryBee pickup has been requested.');
      } catch (error) {
        this.logger.warn(`Pickup notification failed for ${row.id}: ${String(error)}`);
      }
    }
    return OrderResponse.fromRow(row, items);
  }

  /**
   * Pull the consignment's current state from its provider. This is the
   * reconciliation path for the webhook - a missed or late delivery event
   * lands here instead - so it funnels into exactly the same effects.
   */
  async refreshCourier(shopId: string, id: string): Promise<OrderResponse> {
    const order = await this.requireOwned(shopId, id);
    if (!order.courierConsignmentId) {
      throw new NotFoundException('No courier is booked for this order.');
    }
    const observed = await this.readCourierState(order);
    let row = order;
    if (observed) {
      row =
        (await this.applyCourierEffect(order.id, observed)) ??
        (await this.requireOwned(shopId, id));
    }
    const items = await this.db.query.orderItems.findMany({
      where: eq(orderItems.orderId, order.id),
    });
    return OrderResponse.fromRow(row, items);
  }

  /**
   * Write a courier callback down, then act on it.
   *
   * The order of those two is the point. The courier decides whether an order
   * shipped, was delivered, and whether its COD cash came in, so an event lost
   * to a transient failure is money - and one handled inline left no record of
   * what was missed. Recording first means the worst case is a delay the sweep
   * closes, not a hole nobody can see.
   *
   * Never throws: the route has already promised CarryBee a 202, and a
   * recorded-but-unprocessed row is exactly what the sweep is for.
   */
  async recordCourierEvent(body: CarrybeeWebhookBody): Promise<void> {
    const at = body.timestamptz ? new Date(body.timestamptz) : null;
    let logged: CourierWebhookEventRow | undefined;
    try {
      [logged] = await this.db
        .insert(courierWebhookEvents)
        .values({
          provider: 'carrybee',
          event: (body.event ?? 'unknown').slice(0, 60),
          consignmentId: body.consignment_id?.trim().slice(0, 64) ?? null,
          merchantOrderId: body.merchant_order_id?.trim().slice(0, 64) ?? null,
          payload: body,
          eventAt: at && !Number.isNaN(at.getTime()) ? at : null,
        })
        .returning();
    } catch (err) {
      // Nothing left to fall back on, so this one really is lost - say so
      // loudly rather than letting it look handled.
      this.logger.error('Could not record a CarryBee webhook', err as Error);
      return;
    }
    // Acknowledge once the event is durable. Charge reconciliation may need
    // another CarryBee request; it must not delay the webhook's 202 response.
    void this.processCourierEvent(logged).catch((err: unknown) => {
      this.logger.error('Could not process a recorded CarryBee webhook; the sweep will retry it', err as Error);
    });
  }

  /**
   * Run one logged callback against its order and mark the row either done or
   * failed. "Done" includes events we knowingly do nothing with - an unknown
   * event name, or a consignment that is not ours - because retrying those
   * forever would bury the ones that are genuinely stuck.
   */
  private async processCourierEvent(
    row: CourierWebhookEventRow,
  ): Promise<void> {
    try {
      const orderId = await this.applyCourierEvent(
        row.payload as CarrybeeWebhookBody,
      );
      await this.db
        .update(courierWebhookEvents)
        .set({
          processedAt: new Date(),
          attempts: row.attempts + 1,
          lastError: null,
          ...(orderId && { orderId }),
        })
        .where(eq(courierWebhookEvents.id, row.id));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.db
        .update(courierWebhookEvents)
        .set({ attempts: row.attempts + 1, lastError: message.slice(0, 500) })
        .where(eq(courierWebhookEvents.id, row.id));
      this.logger.error(
        `CarryBee event ${row.event} (${row.consignmentId ?? '?'}) failed, attempt ${row.attempts + 1}: ${message}`,
      );
    }
  }

  /**
   * Retry callbacks that haven't been processed yet. This is what makes the
   * log a queue - and why a broker would be a third moving part solving a
   * problem one table already solves at this volume.
   *
   * Rows past MAX_WEBHOOK_ATTEMPTS are left alone: something is wrong that
   * retrying will not fix, and they stay in the table as the record of it.
   */
  private async sweepCourierWebhooks(): Promise<void> {
    try {
      const pending = await this.db.query.courierWebhookEvents.findMany({
        where: and(
          isNull(courierWebhookEvents.processedAt),
          lt(courierWebhookEvents.attempts, MAX_WEBHOOK_ATTEMPTS),
        ),
        orderBy: [asc(courierWebhookEvents.receivedAt)],
        limit: WEBHOOK_SWEEP_BATCH,
      });
      for (const row of pending) {
        await this.processCourierEvent(row);
      }
    } catch (err) {
      this.logger.error('CarryBee webhook sweep failed', err as Error);
    }
  }

  /**
   * Apply one CarryBee webhook event to the order behind its consignment.
   * Returns the order id it moved, or null when there was nothing to move (a
   * parcel booked outside the platform, an order since purged, or an event
   * CarryBee has added since this was written - guessing at what a new one
   * means for an order is worse than ignoring it).
   */
  async applyCourierEvent(body: CarrybeeWebhookBody): Promise<string | null> {
    const consignmentId = body.consignment_id?.trim();
    if (!consignmentId || !body.event) return null;
    const rule = CARRYBEE_EVENTS[body.event];
    if (!rule) return null;
    let order = await this.db.query.orders.findFirst({
      where: and(
        eq(orders.courierProvider, 'carrybee'),
        eq(orders.courierConsignmentId, consignmentId),
      ),
    });
    if (!order && body.merchant_order_id) {
      const candidate = await this.db.query.orders.findFirst({ where: and(
        isNull(orders.courierConsignmentId), isNotNull(orders.courierBookingState),
        or(eq(orders.deliveryMode, 'carrybee'), isNull(orders.deliveryMode)),
        sql`concat(replace(${orders.reference}, '#', ''), '-', left(${orders.id}::text, 8)) = ${body.merchant_order_id}`,
      ) });
      if (candidate) {
        [order] = await this.db.update(orders).set({
          courierProvider: 'carrybee', courierConsignmentId: consignmentId, courierTrackingCode: consignmentId,
          courierBookingState: null,
          // What the lost booking asked the courier to collect, so the cash
          // is still recognised as platform-held when it is settled.
          courierCollectableCents: takaFieldToCents(body.collectable_amount) ??
            (candidate.pay === 'Due' ? candidate.totalCents - candidate.advanceCents : 0),
          ...(candidate.status === 'Confirmed' ? { status: 'Packed' as const } : {}),
          ...(candidate.status === 'Packed' && candidate.deliveryMode === 'carrybee'
            ? { status: 'HandedOver' as const, handedOverAt: new Date() } : {}),
        }).where(and(eq(orders.id, candidate.id), isNull(orders.courierConsignmentId))).returning();
      }
    }
    if (!order || order.courierProvider !== 'carrybee') return null;
    const at = body.timestamptz ? new Date(body.timestamptz) : new Date();
    const eventAt = Number.isNaN(at.getTime()) ? new Date() : at;
    const deliveryFeeCents = takaFieldToCents(body.delivery_fee);
    const codFeeCents = takaFieldToCents(body.cod_fee);
    const beforePickup = ['created', 'create_failed', 'pickup_requested',
      'assigned_for_pickup', 'pickup_failed', 'pickup_cancelled'].includes(rule.status);
    const needsChargeLookup = !beforePickup && (deliveryFeeCents == null || codFeeCents == null);
    await this.applyCourierEffect(order.id, {
      status: rule.status,
      effect: rule.effect,
      at: eventAt,
      collectedCents: takaFieldToCents(body.collected_amount),
      deliveryFeeCents,
      codFeeCents,
      deliveryFeePending: deliveryFeeCents != null ? false : needsChargeLookup ? true : undefined,
      reason: [body.reason, body.remarks].filter(Boolean).join(' - ') || null,
    });
    // CarryBee's created/updated callbacks contain fees. Pickup and transit
    // callbacks usually do not: query details after pickup, and again on
    // later events in case weighing changes the original booking quote.
    if (needsChargeLookup) {
      const config = await this.courierSettings.carrybeeConfig();
      const details = config ? await this.carrybee.details(config, consignmentId) : null;
      if (details && details.consignmentId !== consignmentId) {
        throw new ServiceUnavailableException('CarryBee returned charges for a different consignment.');
      }
      if (details) {
        await this.applyCourierEffect(order.id, {
          // A details lookup may lag the webhook's status. Only fill in the
          // missing fees here; never replace its status, cash receipt or date.
          status: rule.status,
          effect: 'none',
          at: eventAt,
          deliveryFeeCents: deliveryFeeCents == null ? details.deliveryFeeCents : null,
          codFeeCents: codFeeCents == null ? details.codFeeCents : null,
          deliveryFeePending: deliveryFeeCents == null && details.deliveryFeeCents == null,
        });
      }
      if ((deliveryFeeCents == null && details?.deliveryFeeCents == null) ||
          (codFeeCents == null && details?.codFeeCents == null)) {
        // The status is already saved. Leave the durable event pending so
        // the existing retry sweep can reconcile charges after a failure.
        throw new ServiceUnavailableException('CarryBee charges are not available yet. The webhook will be retried.');
      }
    }
    return order.id;
  }

  /**
   * The single place a courier observation changes an order.
   *
   * Runs in a transaction and re-reads the order under it, so a webhook and a
   * manual refresh landing together can't both act on the same stale row.
   * Returns the updated row, or null when the observation was ignored.
   */
  private async applyCourierEffect(
    orderId: string,
    observed: {
      status: string;
      effect: CourierEffect;
      at: Date;
      collectedCents?: number | null;
      deliveryFeeCents?: number | null;
      deliveryFeePending?: boolean;
      codFeeCents?: number | null;
      reason?: string | null;
    },
  ): Promise<OrderRow | null> {
    return this.db.transaction(async (tx) => {
      const order = await tx.query.orders.findFirst({
        where: eq(orders.id, orderId),
      });
      if (!order) return null;
      // Webhooks can arrive out of order and a refresh can race one. An
      // observation older than what's stored would roll the order backwards,
      // so it's dropped - the newer state is already the truth.
      if (order.courierStatusAt && order.courierStatusAt > observed.at) {
        return null;
      }
      const nothingNew =
        order.courierStatus === observed.status &&
        (observed.deliveryFeeCents == null || observed.deliveryFeeCents === order.courierDeliveryFeeCents) &&
        (observed.deliveryFeePending == null || observed.deliveryFeePending === !!order.courierDeliveryFeePending) &&
        (observed.codFeeCents == null || observed.codFeeCents === order.courierCodFeeCents) &&
        (observed.collectedCents == null || observed.collectedCents === order.courierCollectedCents) &&
        (observed.reason == null || observed.reason.slice(0, 255) === order.courierFailureReason) &&
        observed.effect !== 'delivered' &&
        observed.effect !== 'returned';
      if (nothingNew) return null;

      const courierPatch = {
        courierStatus: observed.status,
        courierStatusAt: observed.at,
        ...(observed.deliveryFeePending != null && { courierDeliveryFeePending: observed.deliveryFeePending }),
        ...(observed.collectedCents != null && {
          courierCollectedCents: observed.collectedCents,
        }),
        ...(observed.deliveryFeeCents != null && {
          courierDeliveryFeeCents: observed.deliveryFeeCents,
        }),
        ...(observed.codFeeCents != null && {
          courierCodFeeCents: observed.codFeeCents,
        }),
        ...(observed.reason != null && {
          courierFailureReason: observed.reason.slice(0, 255),
        }),
      };
      // Terminal orders keep their badge updated but never move again.
      const terminal =
        order.status === 'Cancelled' || order.status === 'Delivered';

      if (observed.effect === 'returned' && !terminal) {
        // The parcel is physically back: restock it, release the coupon and
        // unwind the customer's totals, exactly as a seller-side cancel does.
        // A returned order is not a sale, and the sales meter agrees.
        await tx
          .update(orders)
          .set(courierPatch)
          .where(eq(orders.id, order.id));
        const row = await this.cancelTx(tx, { ...order, ...courierPatch });
        await this.notifications.orderEvent(
          tx,
          row,
          'order_cancelled',
          `Order ${row.reference} returned`,
          'This order came back to the seller and has been cancelled.',
        );
        return row;
      }

      let nextStatus: OrderStatus | null = null;
      if (!terminal) {
        if (observed.effect === 'delivered') nextStatus = 'Delivered';
        else if (observed.effect === 'shipped' && order.status !== 'Shipped') {
          nextStatus = 'Shipped';
        }
      }
      // Delivery collects the cash on a COD order - which is precisely why a
      // seller can't declare one.
      const codCollected =
        nextStatus === 'Delivered' &&
        order.pay === 'Due' &&
        // Booking sends every unpaid balance as COD, including orders that
        // originally requested a direct transfer but were never paid.
        (!!order.courierConsignmentId || (await this.isCodOrder(order)));

      const [row] = await tx
        .update(orders)
        .set({
          ...courierPatch,
          ...(nextStatus && { status: nextStatus }),
          ...(nextStatus === 'Shipped' &&
            !order.handedOverAt && { handedOverAt: observed.at }),
          // A delivery joins the first-week payout of the following month.
          // Stamped with the courier's own time, not ours, so a webhook that
          // arrives late still lands in the cycle the parcel arrived in.
          ...(nextStatus === 'Delivered' &&
            !order.deliveredAt && { deliveredAt: observed.at }),
          ...(codCollected && { pay: 'Paid' as const }),
        })
        .where(eq(orders.id, order.id))
        .returning();

      const copy = nextStatus ? STATUS_NOTIFICATION[nextStatus] : null;
      if (copy) {
        await this.notifications.orderEvent(
          tx,
          row,
          'order_status',
          `Order ${row.reference} ${nextStatus!.toLowerCase()}`,
          `Your order ${copy}.`,
        );
      }
      return row;
    });
  }

  /** Reconcile CarryBee consignments; archived providers keep their recorded state. */
  private async readCourierState(order: OrderRow): Promise<{
    status: string;
    effect: CourierEffect;
    at: Date;
    collectedCents?: number | null;
    deliveryFeeCents?: number | null;
    deliveryFeePending?: boolean;
    codFeeCents?: number | null;
    reason?: string | null;
  } | null> {
    const consignmentId = order.courierConsignmentId!;
    if (order.courierProvider === 'carrybee') {
      const config = await this.courierSettings.carrybeeConfig();
      if (!config) {
        throw new BadRequestException(
          'CarryBee credentials are missing - the operator needs to restore them in the platform console to track this parcel.',
        );
      }
      const details = await this.carrybee.details(config, consignmentId);
      if (!details?.status) return null;
      return {
        status: details.status,
        effect: CARRYBEE_STATUS_EFFECTS[details.status] ?? 'none',
        at: details.updatedAt ?? new Date(),
        collectedCents: details.collectedCents,
        deliveryFeeCents: details.deliveryFeeCents,
        deliveryFeePending: details.deliveryFeeCents == null,
        codFeeCents: details.codFeeCents,
        reason: details.reason,
      };
    }
    throw new BadRequestException(
      'Tracking is unavailable for this archived courier. Only CarryBee is supported.',
    );
  }

  private async isCodOrder(order: OrderRow): Promise<boolean> {
    if (order.advanceCents > 0) return true;
    if (!order.paymentMethod) return false;
    const method = (await this.paymentMethods.byCode()).get(
      order.paymentMethod,
    );
    return method?.kind === 'cod';
  }

  private async requireOwned(shopId: string, id: string): Promise<OrderRow> {
    const order = await this.db.query.orders.findFirst({
      where: this.orderIdFilter(shopId, id),
    });
    if (!order) {
      throw new NotFoundException('Order not found');
    }
    return order;
  }

  /**
   * Allocates the next "#NNNN" reference for a shop (starts at #1001).
   * Safe because `checkout` holds the shop row lock while calling this.
   */
  private async nextReference(
    tx: Parameters<Parameters<DrizzleDB['transaction']>[0]>[0],
    shopId: string,
  ): Promise<string> {
    const [{ value }] = await tx
      .select({ value: count() })
      .from(orders)
      .where(eq(orders.shopId, shopId));
    return `#${1001 + value}`;
  }
}

/**
 * Money on a CarryBee webhook arrives in Taka, as either a number or a string.
 * An absent field means "unchanged", not zero, so it stays null.
 */
function takaFieldToCents(
  raw: number | string | undefined | null,
): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const value = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(value) ? Math.round(value * 100) : null;
}
