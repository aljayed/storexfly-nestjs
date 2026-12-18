import { platformCourierMoney } from '../../common/utils/courier-settlement.util';
import { orderDue } from '../service-fees/service-fee-core';
import { addOrderForSettlement, classify, emptyBuckets, payoutCents, snapshotCore, totalFeeCents } from './settlement-core';
import { shareOf } from './settlements.service';

const catalog = new Map([
  ['cod', { code: 'cod', title: 'Cash', kind: 'cod', gateway: 'none', feeBp: 0 }],
  ['card', { code: 'card', title: 'Card', kind: 'card', gateway: 'sslcommerz', feeBp: 450 }],
  ['direct', { code: 'direct', title: 'Direct transfer', kind: 'mbank', gateway: 'none', feeBp: 0 }],
]) as never;
const order = (patch: Record<string, unknown> = {}) => ({
  id: 'order-1', reference: '#1001', shopId: 'supplier', totalCents: 100000, advanceCents: 0,
  paymentMethod: 'cod', pay: 'Paid', platformFeeBp: 450, resellerShopId: null as string | null,
  resellerMarginCents: 0, duesPaidAt: null, deliveryMode: 'carrybee' as 'carrybee' | 'manual',
  courierProvider: 'carrybee', courierConsignmentId: 'CB-123', courierCollectedCents: 100000,
  courierCollectableCents: 100000, courierDeliveryFeeCents: 8000,
  deliveredAt: new Date('2026-11-16T10:00:00Z'), handedOverAt: null,
  ...patch,
});
const settle = (o: ReturnType<typeof order>) => {
  const bucket = emptyBuckets();
  addOrderForSettlement(bucket, o, 'supplier', catalog);
  return classify(bucket, catalog);
};

describe('courier delivery deductions', () => {
  it('pays collected COD less 4.5% and the latest courier delivery charge', () => {
    const o = order();
    const core = settle(o);
    expect(core.online).toMatchObject([{ code: 'carrybee-cod', cents: 100000, feeBp: 450, feeCents: 4500 }]);
    expect(core.codCents).toBe(0);
    expect(core.courierDeliveryFeeCents).toBe(8000);
    expect(payoutCents(core)).toBe(87500);
    expect(orderDue(o, catalog).dueCents).toBe(0);
    o.courierDeliveryFeeCents = 12000;
    expect(payoutCents(settle(o))).toBe(83500);
  });
  it('deducts delivery once on prepaid orders and split advances', () => {
    for (const patch of [
      { paymentMethod: 'card', courierCollectedCents: 0, courierCollectableCents: 0 },
      { paymentMethod: 'card', advanceCents: 15000, courierCollectedCents: 85000, courierCollectableCents: 85000 },
    ]) {
      const o = order(patch);
      const core = settle(o);
      expect(core.online.reduce((sum, m) => sum + m.cents, 0)).toBe(100000);
      expect(totalFeeCents(core)).toBe(4500);
      expect(payoutCents(core)).toBe(87500);
      expect(orderDue(o, catalog).dueCents).toBe(0);
      expect(core.ordersCount).toBe(1);
    }
  });
  it('uses the amount actually collected on partial deliveries', () => {
    const core = settle(order({ courierCollectedCents: 60000 }));
    expect(totalFeeCents(core)).toBe(2700);
    expect(payoutCents(core)).toBe(49300);
  });
  it('keeps B2B own-courier COD free and outside Hoomri payouts', () => {
    const o = order({ platformFeeBp: 0, deliveryMode: 'manual', courierProvider: null,
      courierConsignmentId: null, courierCollectedCents: null, courierDeliveryFeeCents: null });
    const core = settle(o);
    expect(core.codCents).toBe(100000);
    expect(core.courierDeliveryFeeCents).toBe(0);
    expect(totalFeeCents(core)).toBe(0);
    expect(payoutCents(core)).toBe(0);
    expect(orderDue(o, catalog).dueCents).toBe(0);
  });
  it('pays B2B partner-courier COD after collection processing and delivery', () => {
    const o = order({ platformFeeBp: 0 });
    expect(payoutCents(settle(o))).toBe(87500);
    expect(orderDue(o, catalog).dueCents).toBe(0);
  });
  it('preserves the reseller margin and charges the supplier once', () => {
    const o = order({ resellerShopId: 'reseller', resellerMarginCents: 20000, platformFeeBp: 0 });
    const supplier = emptyBuckets(), reseller = emptyBuckets();
    shareOf(o, 'supplier', catalog)[0].add(supplier);
    shareOf(o, 'reseller', catalog)[0].add(reseller);
    expect(payoutCents(classify(supplier, catalog))).toBe(67500);
    expect(payoutCents(classify(reseller, catalog))).toBe(20000);
    expect(totalFeeCents(classify(reseller, catalog))).toBe(0);
    expect(orderDue(o, catalog).dueCents).toBe(0);
  });
  it('carries uncovered charges as supplier debt without paying a negative amount', () => {
    const o = order({ resellerShopId: 'reseller', resellerMarginCents: 95000, platformFeeBp: 0 });
    const core = settle(o);
    expect(core.processingShortfallCents).toBe(7500);
    expect(payoutCents(core)).toBe(0);
    expect(orderDue(o, catalog)).toMatchObject({ feeCents: 7500, dueCents: 7500, marginCents: 0 });
  });
  it('distinguishes a prepaid direct transfer from cash due to the courier', () => {
    const o = order({ paymentMethod: 'direct', courierCollectedCents: null, courierCollectableCents: 0 });
    expect(platformCourierMoney(o, catalog)?.grossCents).toBe(0);
    // The seller holds the money: the retail fee on it is still owed, plus
    // the delivery charge no platform-held receipt covered.
    expect(orderDue(o, catalog)).toMatchObject({ collectedCents: 100000, feeCents: 12500, dueCents: 12500 });
    const core = settle(o);
    expect(payoutCents(core)).toBe(0);
    expect(core).toMatchObject({ ordersCount: 1, totalCents: 100000, otherCents: 100000, online: [] });
    // A trade shop pays no sales fee on its own collection - delivery only.
    expect(orderDue(order({ paymentMethod: 'direct', courierCollectedCents: null,
      courierCollectableCents: 0, platformFeeBp: 0 }), catalog).dueCents).toBe(8000);
  });
  it('keeps a reseller margin the supplier collected directly owed in full', () => {
    const o = order({ paymentMethod: 'direct', courierCollectedCents: null, courierCollectableCents: 0,
      platformFeeBp: 0, resellerShopId: 'reseller', resellerMarginCents: 20000 });
    expect(orderDue(o, catalog)).toMatchObject({ marginCents: 20000, feeCents: 8000, dueCents: 28000 });
    // The reseller is paid only once the supplier has handed the margin in.
    expect(shareOf(o, 'reseller', catalog)).toEqual([]);
    const paid = shareOf({ ...o, duesPaidAt: new Date('2026-11-20T00:00:00Z') }, 'reseller', catalog);
    const bucket = emptyBuckets(); paid[0].add(bucket);
    expect(payoutCents(classify(bucket, catalog))).toBe(20000);
  });
  it('flags missing charges but accepts an explicit free delivery charge', () => {
    expect(settle(order({ courierDeliveryFeeCents: null })).pendingCourierCharges).toBe(1);
    expect(settle(order({ courierDeliveryFeePending: true })).pendingCourierCharges).toBe(1);
    expect(settle(order({ courierDeliveryFeeCents: 0 })).pendingCourierCharges).toBe(0);
  });
  it('reads historical courier charges from the paid snapshot', () => {
    const live = settle(order());
    const paid = { ...live, breakdown: live.online, courierCharges: live.courierCharges } as never;
    const frozen = snapshotCore(paid);
    expect(frozen.courierDeliveryFeeCents).toBe(8000);
    expect(frozen.courierCharges?.[0]).toMatchObject({ reference: '#1001', deliveryFeeCents: 8000 });
    expect(payoutCents(frozen)).toBe(87500);
  });
});
