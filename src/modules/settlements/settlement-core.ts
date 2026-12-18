import { platformCourierMoney, type CourierSettlementOrder } from '../../common/utils/courier-settlement.util';
import type {
  PaymentMethodRow,
  SettlementMethodSnapshot,
  SettlementRow,
  SettlementCourierCharge,
} from '../../database/schema';
import {
  CARD_FEE_BP,
  CARRYBEE_COD,
  FIRST_MONTHLY_PERIOD,
  LEGACY_CUTOFF_DAY,
  LEGACY_WINDOW_END_DAY,
  MBANK_FEE_BP,
  MONTHLY_CYCLES_FROM,
  RESELLER_CASH_MARGIN,
  RESELLER_ONLINE_MARGIN,
  SETTLEMENT_WINDOW_END_DAY,
  SETTLEMENT_WINDOW_START_DAY,
  feeCents,
  type SettlementStatus,
} from './settlement.constants';
import { zonedParts, zonedTime } from '../../common/utils/report-window.util';

/**
 * Pure settlement math shared by SettlementsService and the delete-shop
 * flow in ShopsService (which cannot import SettlementsModule - it imports
 * ShopsModule). No providers, no DB: callers bring their own order rows and
 * payment-method catalog.
 */

/** Raw money buckets for one shop-month: per method code, all integer cents. */
export interface Buckets {
  courierDeliveryFeeCents?: number;
  courierCharges?: SettlementCourierCharge[];
  pendingCourierCharges?: number;
  processingShortfallCents: number;
  resellerMarginCents: number;
  ordersCount: number;
  totalCents: number;
  /** Orders recorded manually from the console - no payment method. */
  manualCents: number;
  byCode: Map<string, number>;
}

/** A month classified against the payment-method catalog. */
export interface MonthCore {
  courierDeliveryFeeCents?: number;
  courierCharges?: SettlementCourierCharge[];
  pendingCourierCharges?: number;
  processingShortfallCents: number;
  resellerMarginCents: number;
  ordersCount: number;
  totalCents: number;
  codCents: number;
  otherCents: number;
  /** Online (fee-carrying) methods, each with its fee applied. */
  online: SettlementMethodSnapshot[];
}

export type MethodCatalog = Map<string, PaymentMethodRow>;

export function emptyBuckets(): Buckets {
  return {
    courierDeliveryFeeCents: 0, courierCharges: [], pendingCourierCharges: 0,
    ordersCount: 0,
    totalCents: 0,
    manualCents: 0,
    resellerMarginCents: 0,
    processingShortfallCents: 0,
    byCode: new Map(),
  };
}

export function addOrder(
  b: Buckets,
  method: string | null,
  cents: number,
  count: number,
): void {
  b.ordersCount += count;
  b.totalCents += cents;
  // Orders recorded manually from the console have no gateway - the seller
  // was paid directly, so like COD they carry no fee and no payout.
  if (!method) b.manualCents += cents;
  else b.byCode.set(method, (b.byCode.get(method) ?? 0) + cents);
}

/** Bucket platform-held online/courier receipts, actual delivery costs, and
 * seller-collected cash separately. Delivery is deducted once per parcel. */
export function addOrderForSettlement(
  bucket: Buckets,
  order: {
    paymentMethod: string | null;
    totalCents: number;
    advanceCents: number;
    pay: string;
    shopId?: string;
    resellerShopId?: string | null;
    resellerMarginCents?: number;
  } & CourierSettlementOrder,
  beneficiaryShopId?: string,
  catalog?: MethodCatalog,
): void {
  const courier = catalog ? platformCourierMoney(order, catalog) : null;
  if (courier && (!order.resellerShopId || beneficiaryShopId !== order.resellerShopId)) {
    if (courier.onlineCents > 0) addOrder(bucket, order.paymentMethod, courier.onlineCents, 1);
    if (courier.cashCents > 0) addOrder(bucket, CARRYBEE_COD.code, courier.cashCents, courier.onlineCents > 0 ? 0 : 1);
    if (courier.sellerHeldCents > 0) {
      // Shown for context like any seller-collected money; never paid out.
      const gateway = order.paymentMethod
        ? catalog?.get(order.paymentMethod)?.gateway
        : undefined;
      addOrder(
        bucket,
        gateway && gateway !== 'none' ? 'cod' : order.paymentMethod,
        courier.sellerHeldCents,
        courier.grossCents > 0 ? 0 : 1,
      );
    } else if (courier.grossCents === 0) addOrder(bucket, null, 0, 1);
    bucket.courierDeliveryFeeCents = (bucket.courierDeliveryFeeCents ?? 0) + courier.deliveryFeeCents;
    bucket.pendingCourierCharges = (bucket.pendingCourierCharges ?? 0) + Number(courier.missingCharge);
    (bucket.courierCharges ??= []).push({ orderId: order.id, reference: order.reference,
      consignmentId: order.courierConsignmentId!, deliveryFeeCents: courier.deliveryFeeCents });
    bucket.resellerMarginCents += courier.marginCents;
    bucket.processingShortfallCents += courier.shortfallCents;
    return;
  }
  if (order.resellerShopId) {
    if (beneficiaryShopId === order.resellerShopId) {
      addOrder(
        bucket,
        RESELLER_ONLINE_MARGIN.code,
        order.resellerMarginCents ?? 0,
        1,
      );
    } else {
      // The wholesaler carries processing on the entire online receipt.
      // The reseller receives their full margin without a second fee.
      addOrder(bucket, order.paymentMethod, order.totalCents, 1);
      if (
        order.paymentMethod &&
        catalog?.get(order.paymentMethod)?.gateway !== 'none' &&
        catalog?.has(order.paymentMethod)
      ) {
        bucket.resellerMarginCents += order.resellerMarginCents ?? 0;
        const processing = feeCents(
          order.totalCents,
          catalog.get(order.paymentMethod)!.feeBp,
        );
        bucket.processingShortfallCents += Math.max(
          0,
          processing - (order.totalCents - (order.resellerMarginCents ?? 0)),
        );
      }
    }
    return;
  }
  if (order.advanceCents > 0) {
    addOrder(bucket, order.paymentMethod, order.advanceCents, 1);
    if (order.pay === 'Paid') {
      addOrder(bucket, 'cod', order.totalCents - order.advanceCents, 0);
    }
    return;
  }
  addOrder(bucket, order.paymentMethod, order.totalCents, 1);
}

/**
 * Splits raw per-code volume into COD / online / other using the method
 * catalog. Only *gateway-collected* methods (bKash etc.) are money the
 * platform actually holds - those carry the fee and the payout. Direct-
 * transfer methods (the seller's own wallet number) and codes the catalog
 * no longer knows join the no-fee/no-payout buckets, so money the platform
 * never touched is never "paid out".
 */
export function classify(b: Buckets, catalog: MethodCatalog): MonthCore {
  let codCents = 0;
  let otherCents = b.manualCents;
  const online: SettlementMethodSnapshot[] = [];
  for (const [code, cents] of b.byCode) {
    if (
      code === RESELLER_CASH_MARGIN.code ||
      code === RESELLER_ONLINE_MARGIN.code
    ) {
      const earnings =
        code === RESELLER_CASH_MARGIN.code
          ? RESELLER_CASH_MARGIN
          : RESELLER_ONLINE_MARGIN;
      online.push({
        code,
        title: earnings.title,
        cents,
        feeBp: 0,
        feeCents: 0,
      });
      continue;
    }
    if (code === CARRYBEE_COD.code) {
      online.push({ code, title: CARRYBEE_COD.title, cents, feeBp: CARRYBEE_COD.feeBp,
        feeCents: feeCents(cents, CARRYBEE_COD.feeBp) });
      continue;
    }
    const method = catalog.get(code);
    if (!method) otherCents += cents;
    else if (method.kind === 'cod') codCents += cents;
    else if (method.gateway === 'none') otherCents += cents;
    else {
      online.push({
        code,
        title: method.title,
        cents,
        feeBp: method.feeBp,
        feeCents: feeCents(cents, method.feeBp),
      });
    }
  }
  online.sort((a, b2) => b2.cents - a.cents);
  return {
    courierDeliveryFeeCents: b.courierDeliveryFeeCents ?? 0,
    courierCharges: b.courierCharges ?? [], pendingCourierCharges: b.pendingCourierCharges ?? 0,
    processingShortfallCents: b.processingShortfallCents ?? 0,
    resellerMarginCents: b.resellerMarginCents ?? 0,
    ordersCount: b.ordersCount,
    totalCents: b.totalCents,
    codCents,
    otherCents,
    online,
  };
}

/** Rebuilds a MonthCore from a paid snapshot row (legacy rows included). */
export function snapshotCore(paid: SettlementRow): MonthCore {
  // Rows written before per-method snapshots reconstruct their two-bucket
  // breakdown from the legacy mbank/card columns and their frozen rates.
  const online: SettlementMethodSnapshot[] =
    paid.breakdown ??
    [
      {
        code: 'mbank',
        title: 'Mobile banking',
        cents: paid.mbankCents,
        feeBp: paid.mbankFeeBp,
        feeCents: feeCents(paid.mbankCents, paid.mbankFeeBp),
      },
      {
        code: 'card',
        title: 'Card',
        cents: paid.cardCents,
        feeBp: paid.cardFeeBp,
        feeCents: feeCents(paid.cardCents, paid.cardFeeBp),
      },
    ].filter((m) => m.cents > 0);
  return {
    courierDeliveryFeeCents: paid.courierDeliveryFeeCents ?? 0,
    courierCharges: paid.courierCharges ?? [], pendingCourierCharges: 0,
    processingShortfallCents: paid.processingShortfallCents ?? 0,
    resellerMarginCents: paid.resellerMarginCents ?? 0,
    ordersCount: paid.ordersCount,
    totalCents: paid.totalCents,
    codCents: paid.codCents,
    otherCents: paid.otherCents,
    online,
  };
}

export function totalFeeCents(core: MonthCore): number {
  return core.online.reduce((sum, m) => sum + m.feeCents, 0);
}

export function payoutCents(core: MonthCore): number {
  return Math.max(
    0,
    core.online.reduce((sum, m) => sum + m.cents - m.feeCents, 0) -
      (core.courierDeliveryFeeCents ?? 0) -
      (core.resellerMarginCents ?? 0) +
      (core.processingShortfallCents ?? 0),
  );
}

/**
 * When one order becomes payable: the courier's delivery stamp, or the
 * handover for a manually delivered order, which nobody reports. Null means
 * it has not arrived, so it belongs to no cycle yet.
 *
 * SettlementsService keeps the same rule as SQL for the queries that filter
 * in the database; this is for the rows it buckets in memory.
 */
export function settledOnOf(order: {
  deliveredAt: Date | null;
  handedOverAt: Date | null;
  deliveryMode: 'manual' | 'carrybee' | null;
}): Date | null {
  if (order.deliveredAt) return order.deliveredAt;
  return order.deliveryMode === 'manual' ? order.handedOverAt : null;
}

/* ── The payout cycle ──────────────────────────────────────────────
   A cycle is named for the month it is paid out in, and covers the calendar
   month before it. So "2027-02" means everything delivered in January, paid
   in the first seven days of February. Dates are read on the seller's
   calendar, not the server's: a delivery at 1am on the 1st in Dhaka is the
   1st.

   Cycles that closed under the older mid-month rule keep it - see
   MONTHLY_CYCLES_FROM in the constants for why, and for the one short cycle
   that bridges the two. */

const pad = (n: number) => String(n).padStart(2, '0');
const MONTHLY_FROM_DAY = `${MONTHLY_CYCLES_FROM.year}-${pad(MONTHLY_CYCLES_FROM.month)}-${pad(MONTHLY_CYCLES_FROM.day)}`;

/** Whether a cycle is one of the old mid-month ones. */
function isLegacyPeriod(period: string): boolean {
  return period < FIRST_MONTHLY_PERIOD;
}

/** Which cycle a delivery is paid out in. */
export function periodOf(d: Date): string {
  const p = zonedParts(d);
  const month = `${p.year}-${pad(p.month)}`;
  if (`${month}-${pad(p.day)}` >= MONTHLY_FROM_DAY) {
    // Delivered this month, paid at the start of the next.
    return shiftPeriod(month, 1);
  }
  // The old rule: on or after the 15th it had missed that month's payout.
  return p.day < LEGACY_CUTOFF_DAY ? month : shiftPeriod(month, 1);
}

/** "YYYY-MM" plus a number of months, as plain calendar arithmetic. */
function shiftPeriod(period: string, months: number): string {
  const [y, m] = period.split('-').map(Number);
  const zero = y * 12 + (m - 1) + months;
  return `${Math.floor(zero / 12)}-${pad((zero % 12) + 1)}`;
}

/** The cycle now collecting deliveries. */
export function currentPeriod(): string {
  return periodOf(new Date());
}

export function previousPeriod(period: string): string {
  return shiftPeriod(period, -1);
}

/**
 * [start, end) instants of one cycle, both at midnight on the seller's
 * calendar: the calendar month before the one it is named for.
 */
export function monthRange(period: string): [Date, Date] {
  const [y, m] = period.split('-').map(Number);
  if (isLegacyPeriod(period)) {
    return [
      zonedTime(y, m - 1, LEGACY_CUTOFF_DAY),
      zonedTime(y, m, LEGACY_CUTOFF_DAY),
    ];
  }
  const from =
    period === FIRST_MONTHLY_PERIOD
      ? zonedTime(
          MONTHLY_CYCLES_FROM.year,
          MONTHLY_CYCLES_FROM.month,
          MONTHLY_CYCLES_FROM.day,
        )
      : zonedTime(y, m - 1, 1);
  return [from, zonedTime(y, m, 1)];
}

/** The days a cycle is paid out in, in its own month. */
export function windowOf(period: string): { from: string; to: string } {
  const iso = (day: number) => `${period}-${pad(day)}`;
  return isLegacyPeriod(period)
    ? { from: iso(LEGACY_CUTOFF_DAY), to: iso(LEGACY_WINDOW_END_DAY) }
    : {
        from: iso(SETTLEMENT_WINDOW_START_DAY),
        to: iso(SETTLEMENT_WINDOW_END_DAY),
      };
}

export function statusOf(
  period: string,
  paid: boolean,
  payout: number,
  /** Everything the shop is owed is still under the minimum payout. */
  held = false,
): SettlementStatus {
  if (paid) return 'paid';
  // Nothing online arrived, so there is no transfer to make - true whether
  // or not the cycle has closed.
  if (payout <= 0) return 'none';
  // The cycle is still taking deliveries. It can be paid out all the same;
  // this only says that more may yet join it.
  if (period >= currentPeriod()) return 'accruing';
  // Closed, but too small to send on its own: it waits for the next cycle
  // to join it, however long ago its own window was.
  if (held) return 'held';
  const { from, to } = windowOf(period);
  // Today on the seller's calendar. Not derived from periodOf: that answers
  // "which payout is this delivery in", which after the 15th is next month.
  const now = zonedParts(new Date());
  const today = `${now.year}-${String(now.month).padStart(2, '0')}-${String(now.day).padStart(2, '0')}`;
  if (today < from) return 'scheduled';
  if (today <= to) return 'due';
  return 'overdue';
}

export { CARD_FEE_BP, MBANK_FEE_BP, feeCents };
