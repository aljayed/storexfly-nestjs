import { SERVICE_FEE_BP } from '../constants/billing';

export interface CourierSettlementOrder {
  id?: string;
  reference?: string;
  totalCents: number;
  advanceCents: number;
  paymentMethod: string | null;
  pay?: string;
  courierProvider?: string | null;
  courierConsignmentId?: string | null;
  courierCollectedCents?: number | null;
  courierCollectableCents?: number | null;
  courierDeliveryFeeCents?: number | null;
  courierDeliveryFeePending?: boolean;
  resellerShopId?: string | null;
  resellerMarginCents?: number;
}

/** Only consignments booked on Hoomri's courier account enter this ledger. */
export function platformCourierMoney(
  order: CourierSettlementOrder,
  catalog: Map<string, { gateway: string; kind?: string }>,
) {
  if (order.courierProvider !== 'carrybee' || !order.courierConsignmentId) return null;
  const method = order.paymentMethod ? catalog.get(order.paymentMethod) : undefined;
  const onlineCents = method && method.gateway !== 'none'
    ? (order.advanceCents > 0 ? order.advanceCents : order.totalCents) : 0;
  const expected = order.courierCollectableCents ??
    (method?.kind === 'cod' ? Math.max(0, order.totalCents - order.advanceCents) : 0);
  const cashCents = order.pay === 'Paid'
    ? Math.max(0, order.courierCollectedCents ?? expected) : 0;
  const grossCents = onlineCents + cashCents;
  // Money the seller took themself - a transfer confirmed before booking, or
  // an advance sent to their own number. It never reaches the platform, so
  // it is not paid out; its retail fee and any reseller margin stay owed.
  const sellerHeldCents = order.pay === 'Paid'
    ? Math.max(0, order.totalCents - onlineCents - Math.max(expected, cashCents)) : 0;
  const marginCents = order.resellerShopId ? Math.min(grossCents, Math.max(0, order.resellerMarginCents ?? 0)) : 0;
  const serviceFeeCents = Math.round(onlineCents * SERVICE_FEE_BP / 10_000) +
    Math.round(cashCents * SERVICE_FEE_BP / 10_000);
  const deliveryFeeCents = Math.max(0, order.courierDeliveryFeeCents ?? 0);
  const shortfallCents = Math.max(0, serviceFeeCents + deliveryFeeCents - (grossCents - marginCents));
  return { onlineCents, cashCents, grossCents, sellerHeldCents, marginCents, serviceFeeCents, deliveryFeeCents,
    shortfallCents, missingCharge: order.courierDeliveryFeeCents == null || !!order.courierDeliveryFeePending };
}
