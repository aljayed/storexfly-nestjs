import { ServiceUnavailableException } from '@nestjs/common';
import { OrdersService } from './orders.service';
import { CarrybeeBookingUncertain } from '../gateways/carrybee.service';

function harness(mode: 'manual' | 'carrybee' = 'carrybee') {
  const row: any = { id: 'order-1', shopId: 'shop-1', reference: '#1001', status: 'Packed', deliveryMode: mode, courierBookingState: null,
    courierConsignmentId: null, placedAt: new Date(), customerName: 'Buyer', phone: '01712345678', email: 'buyer@example.com',
    address: { line: 'House 7, Road 3', area: 'Dhaka' }, qty: 2, pay: 'Due', totalCents: 150000, deliveryCents: 7000, advanceCents: 0 };
  const writes: any[] = [];
  let failSave = false;
  const db = { query: { orders: { findFirst: jest.fn(async () => ({ ...row })) }, orderItems: { findMany: jest.fn().mockResolvedValue([]) } },
    update: () => ({ set: (patch: any) => ({ where: () => {
      const run = async () => {
        if (patch.courierBookingState === 'creating' && row.courierBookingState) return [];
        if (patch.courierConsignmentId && failSave) throw new Error('Database unavailable');
        writes.push(patch); Object.assign(row, patch); return [{ ...row }];
      };
      return { returning: run, then: (resolve: any, reject: any) => run().then(resolve, reject) };
    } }) }) };
  const courier = { resolveAddress: jest.fn().mockResolvedValue({ cityId: 1, zoneId: 2 }), createOrder: jest.fn().mockResolvedValue({ consignmentId: 'CB-123', deliveryFeeCents: 7000, codFeeCents: 1000 }),
    details: jest.fn(async (_config: unknown, id: string): Promise<any> => ({ consignmentId: id, status: row.courierStatus ?? 'created', deliveryFeeCents: 7000, codFeeCents: 1000, collectedCents: null, reason: null, paymentStatus: null, updatedAt: null })) };
  const settings = { activeCourier: jest.fn().mockResolvedValue({ provider: 'carrybee', config: {} }), courierRequired: jest.fn().mockResolvedValue(true), carrybeeConfig: jest.fn().mockResolvedValue({}) };
  const service = Object.create(OrdersService.prototype) as OrdersService;
  Object.assign(db, { transaction: async (fn: any) => fn(db) });
  Object.assign(service, { db, carrybee: courier, courierSettings: settings, courierStores: { resolve: jest.fn().mockResolvedValue('store-1') }, notifications: { orderEvent: jest.fn() }, logger: { error: jest.fn(), warn: jest.fn() } });
  return { service, row, writes, courier, settings, failSave: () => { failSave = true; } };
}
describe('CarryBee handover', () => {
  it('confirms the unpaid balance collected by the courier for a direct-transfer order', async () => {
    const h = harness();
    Object.assign(h.row, { status: 'Shipped', courierProvider: 'carrybee', courierConsignmentId: 'CB-123', paymentMethod: 'mbank' });
    await h.service.applyCourierEvent({ event: 'order.delivered', consignment_id: 'CB-123' });
    expect(h.row).toMatchObject({ status: 'Delivered', pay: 'Paid' });
  });
  it('automatically advances handed-over COD orders on courier pickup and delivery', async () => {
    const h = harness();
    Object.assign(h.row, { status: 'HandedOver', courierProvider: 'carrybee', courierConsignmentId: 'CB-123', paymentMethod: 'cod' });
    Object.assign(h.service, { paymentMethods: { byCode: async () => new Map([['cod', { kind: 'cod' }]]) } });
    const at = new Date();
    await h.service.applyCourierEvent({ event: 'order.picked', consignment_id: 'CB-123', timestamptz: at.toISOString() });
    expect(h.row).toMatchObject({ status: 'Shipped', pay: 'Due', courierStatus: 'picked' });
    await h.service.applyCourierEvent({ event: 'order.delivered', consignment_id: 'CB-123', timestamptz: new Date(at.getTime() + 1000).toISOString(), collected_amount: 1500 });
    expect(h.row).toMatchObject({ status: 'Delivered', pay: 'Paid', courierStatus: 'delivered', courierCollectedCents: 150000 });
    expect(h.row.deliveredAt).toBeInstanceOf(Date);
  });
  it('recovers a timed-out packing booking from a courier callback', async () => {
    const h = harness();
    Object.assign(h.row, { status: 'Confirmed', courierBookingState: 'uncertain' });
    const db = (h.service as any).db;
    db.query.orders.findFirst.mockResolvedValueOnce(null);
    await h.service.applyCourierEvent({ event: 'order.created', consignment_id: 'CB-123', merchant_order_id: '1001-order-1' });
    expect(h.row).toMatchObject({ status: 'Packed', courierProvider: 'carrybee', courierConsignmentId: 'CB-123', courierBookingState: null });
    expect(h.courier.createOrder).not.toHaveBeenCalled();
  });
  it('books the parcel when packing and hands it over without creating a second parcel', async () => {
    const h = harness(); h.row.status = 'Confirmed';
    const packed = await h.service.updateStatus('shop-1', 'order-1', 'Packed');
    expect(packed).toMatchObject({ status: 'Packed', courierConsignmentId: 'CB-123' });
    expect(h.row.handedOverAt).toBeUndefined();
    await h.service.updateStatus('shop-1', 'order-1', 'HandedOver');
    expect(h.row.status).toBe('HandedOver');
    expect(h.row.handedOverAt).toBeInstanceOf(Date);
    expect(h.courier.createOrder).toHaveBeenCalledTimes(1);
    await expect(h.service.updateStatus('shop-1', 'order-1', 'Shipped')).rejects.toThrow('when the courier reports it');
  });
  it('keeps rejected packing confirmed and retries safely', async () => {
    const h = harness(); h.row.status = 'Confirmed';
    h.courier.createOrder.mockRejectedValueOnce(new ServiceUnavailableException('Rejected'));
    await expect(h.service.updateStatus('shop-1', 'order-1', 'Packed')).rejects.toThrow('still confirmed');
    expect(h.row).toMatchObject({ status: 'Confirmed', courierConsignmentId: null, courierBookingState: null });
    await h.service.updateStatus('shop-1', 'order-1', 'Packed');
    expect(h.row.status).toBe('Packed');
  });
  it('locks uncertain packing against duplicate requests and amount changes', async () => {
    const h = harness(); h.row.status = 'Confirmed';
    h.courier.createOrder.mockRejectedValue(new CarrybeeBookingUncertain());
    await expect(h.service.updateStatus('shop-1', 'order-1', 'Packed')).rejects.toThrow('not confirmed');
    expect(h.row).toMatchObject({ status: 'Confirmed', courierBookingState: 'uncertain' });
    await expect(h.service.updateStatus('shop-1', 'order-1', 'Packed')).rejects.toThrow('booking is being checked');
    await expect(h.service.requestAmountAdjustment('shop-1', 'order-1', { newTotal: 1400, reason: 'Discount' })).rejects.toThrow('amount is locked');
    expect(h.courier.createOrder).toHaveBeenCalledTimes(1);
  });
  it('packs manual delivery without booking a parcel', async () => {
    const h = harness('manual'); h.row.status = 'Confirmed';
    await h.service.updateStatus('shop-1', 'order-1', 'Packed');
    expect(h.row.status).toBe('Packed');
    expect(h.courier.createOrder).not.toHaveBeenCalled();
  });
  it('books legacy default-courier orders when packing', async () => {
    const h = harness(); Object.assign(h.row, { status: 'Confirmed', deliveryMode: null });
    await h.service.updateStatus('shop-1', 'order-1', 'Packed');
    expect(h.row).toMatchObject({ status: 'Packed', courierConsignmentId: 'CB-123' });
  });
  it('prevents stepping a booked order back and changing its payment or amount', async () => {
    const h = harness(); h.row.status = 'Confirmed';
    await h.service.updateStatus('shop-1', 'order-1', 'Packed');
    await expect(h.service.updateStatus('shop-1', 'order-1', 'Confirmed')).rejects.toThrow('cannot move back');
    await expect(h.service.markPaid('shop-1', 'order-1')).rejects.toThrow('confirmed automatically');
    await expect(h.service.requestAmountAdjustment('shop-1', 'order-1', { newTotal: 1400, reason: 'Discount' })).rejects.toThrow('amount is locked');
    await expect((h.service as any).applyAdjustmentDecision({}, h.row, { id: 'adj-1', previousTotalCents: 150000, newTotalCents: 140000 }, true)).rejects.toThrow('can no longer');
  });
  it('books from the shop pickup and commits the consignment and handover together', async () => {
    const h = harness(); const result = await h.service.updateStatus('shop-1', 'order-1', 'HandedOver');
    expect(h.courier.createOrder).toHaveBeenCalledWith({}, expect.objectContaining({ storeId: 'store-1', codAmountCents: 150000 }));
    expect(result).toMatchObject({ status: 'HandedOver', courierConsignmentId: 'CB-123' });
    expect(h.writes.find(p => p.status === 'HandedOver')).toMatchObject({ courierConsignmentId: 'CB-123', courierBookingState: null });
  });
  it('leaves the order packed on rejection and permits a corrected retry', async () => {
    const h = harness(); h.courier.createOrder.mockRejectedValueOnce(new ServiceUnavailableException('Rejected'));
    await expect(h.service.updateStatus('shop-1', 'order-1', 'HandedOver')).rejects.toThrow('Failed to create parcel in CarryBee');
    expect(h.row).toMatchObject({ status: 'Packed', courierConsignmentId: null, courierBookingState: null });
    await h.service.updateStatus('shop-1', 'order-1', 'HandedOver'); expect(h.row.status).toBe('HandedOver');
  });
  it('keeps uncertain requests packed and blocks duplicate creation', async () => {
    const h = harness(); h.courier.createOrder.mockRejectedValue(new CarrybeeBookingUncertain());
    await expect(h.service.updateStatus('shop-1', 'order-1', 'HandedOver')).rejects.toThrow('not confirmed');
    expect(h.row).toMatchObject({ status: 'Packed', courierBookingState: 'uncertain' });
    await expect(h.service.bookCourier('shop-1', 'order-1')).rejects.toThrow('already in progress');
    expect(h.courier.createOrder).toHaveBeenCalledTimes(1);
  });
  it('does not create a second parcel when persisting the first one fails', async () => {
    const h = harness(); h.failSave();
    await expect(h.service.updateStatus('shop-1', 'order-1', 'HandedOver')).rejects.toThrow('not confirmed');
    expect(h.row).toMatchObject({ status: 'Packed', courierBookingState: 'uncertain' });
    await expect(h.service.bookCourier('shop-1', 'order-1')).rejects.toThrow(); expect(h.courier.createOrder).toHaveBeenCalledTimes(1);
  });
  it('serializes simultaneous handover requests', async () => {
    const h = harness(); const results = await Promise.allSettled([h.service.bookCourier('shop-1', 'order-1'), h.service.bookCourier('shop-1', 'order-1')]);
    expect(h.courier.createOrder).toHaveBeenCalledTimes(1); expect(results.some(r => r.status === 'fulfilled')).toBe(true);
  });
  it('repeating a completed handover is idempotent', async () => {
    const h = harness(); await h.service.updateStatus('shop-1', 'order-1', 'HandedOver'); await h.service.updateStatus('shop-1', 'order-1', 'HandedOver');
    expect(h.courier.createOrder).toHaveBeenCalledTimes(1);
  });
  it('requires packing, a delivery address and any outstanding advance', async () => {
    for (const patch of [{ status: 'Confirmed' }, { address: {} }, { advanceCents: 1500, advancePaidAt: null }]) {
      const h = harness(); Object.assign(h.row, patch);
      await expect(h.service.updateStatus('shop-1', 'order-1', 'HandedOver')).rejects.toThrow(); expect(h.courier.createOrder).not.toHaveBeenCalled();
    }
  });
  it('collects only the remaining balance, or nothing for prepaid orders', async () => {
    for (const [patch, amount] of [[{ advanceCents: 15000, advancePaidAt: new Date() }, 135000], [{ pay: 'Paid' }, 0]] as const) {
      const h = harness(); Object.assign(h.row, patch); await h.service.updateStatus('shop-1', 'order-1', 'HandedOver');
      expect(h.courier.createOrder).toHaveBeenCalledWith({}, expect.objectContaining({ codAmountCents: amount }));
    }
  });
  it('books at handover for a packed order with no delivery mode while the platform courier is required', async () => {
    const h = harness(); Object.assign(h.row, { deliveryMode: null });
    const result = await h.service.updateStatus('shop-1', 'order-1', 'HandedOver');
    expect(h.courier.createOrder).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: 'HandedOver', courierConsignmentId: 'CB-123' });
    expect(h.row.courierCollectableCents).toBe(150000);
  });
  it('leaves the step alone when a courier is booked from the delivery panel without a delivery mode', async () => {
    const h = harness(); Object.assign(h.row, { deliveryMode: null });
    await h.service.bookCourier('shop-1', 'order-1');
    expect(h.row).toMatchObject({ status: 'Packed', courierConsignmentId: 'CB-123' });
  });
  it('uses manual delivery without calling a courier even when platform courier is required', async () => {
    const h = harness('manual'); await h.service.updateStatus('shop-1', 'order-1', 'HandedOver');
    expect(h.row.status).toBe('HandedOver'); expect(h.courier.createOrder).not.toHaveBeenCalled();
  });
  it('refuses to silently replace CarryBee with another platform courier', async () => {
    const h = harness(); h.settings.activeCourier.mockResolvedValue({ provider: 'unsupported', config: {} });
    await expect(h.service.updateStatus('shop-1', 'order-1', 'HandedOver')).rejects.toThrow('unavailable'); expect(h.row.status).toBe('Packed');
  });
  it.each(['retired-courier', null])('never sends an archived consignment to CarryBee (%s)', async (provider) => {
    const h = harness();
    Object.assign(h.row, { courierProvider: provider, courierConsignmentId: 'old-parcel' });
    await expect(h.service.refreshCourier('shop-1', 'order-1')).rejects.toThrow('archived courier');
    expect(h.writes).toHaveLength(0);
    expect(h.courier.createOrder).not.toHaveBeenCalled();
  });
  it('ignores archived consignments on callbacks and applies CarryBee delivery events', async () => {
    const h = harness();
    const apply = jest.spyOn(h.service as any, 'applyCourierEffect').mockResolvedValue(null);
    Object.assign(h.row, { courierProvider: 'retired-courier', courierConsignmentId: 'parcel-123' });
    const event = { event: 'order.delivered', consignment_id: 'parcel-123' };
    expect(await h.service.applyCourierEvent(event)).toBeNull();
    expect(apply).not.toHaveBeenCalled();
    h.row.courierProvider = 'carrybee';
    expect(await h.service.applyCourierEvent(event)).toBe('order-1');
    expect(apply).toHaveBeenCalledWith('order-1', expect.objectContaining({ status: 'delivered', effect: 'delivered' }));
  });
});


describe('CarryBee courier charges', () => {
  function booked(patch: Record<string, unknown> = {}) {
    const h = harness();
    Object.assign(h.row, {
      status: 'HandedOver', courierProvider: 'carrybee', courierConsignmentId: 'CB-123',
      courierStatus: 'created', courierDeliveryFeeCents: 7000, courierCodFeeCents: 1000,
      ...patch,
    });
    return h;
  }
  const event = (name: string, fields: Record<string, unknown> = {}) => ({
    event: name, consignment_id: 'CB-123', timestamptz: '2026-11-16T10:00:00Z', ...fields,
  });

  it('reads decimal fees from the documented created and updated payloads', async () => {
    const h = booked();
    await h.service.applyCourierEvent(event('order.created', { delivery_fee: 83.46, cod_fee: 15 }));
    expect(h.row).toMatchObject({ courierDeliveryFeeCents: 8346, courierCodFeeCents: 1500 });
    await h.service.applyCourierEvent(event('order.updated', { delivery_fee: '120.50', cod_fee: 0 }));
    expect(h.row).toMatchObject({ courierDeliveryFeeCents: 12050, courierCodFeeCents: 0 });
    expect(h.courier.details).not.toHaveBeenCalled();
    expect(h.row).toMatchObject({ totalCents: 150000, deliveryCents: 7000 });
  });

  it('saves fee-only changes on repeated statuses, including a zero fee', async () => {
    const h = booked({ status: 'Shipped', courierStatus: 'updated' });
    await h.service.applyCourierEvent(event('order.updated', { delivery_fee: 125, cod_fee: 0 }));
    expect(h.row).toMatchObject({ status: 'Shipped', courierDeliveryFeeCents: 12500, courierCodFeeCents: 0 });
    const writes = h.writes.length;
    await h.service.applyCourierEvent(event('order.updated', { delivery_fee: 125, cod_fee: 0 }));
    expect(h.writes).toHaveLength(writes);
    expect((h.service as any).notifications.orderEvent).not.toHaveBeenCalled();
  });

  it('queries charges after pickup without replacing the webhook status with a lagging API status', async () => {
    const h = booked();
    h.courier.details.mockResolvedValue({ consignmentId: 'CB-123', status: 'created', deliveryFeeCents: 12000, codFeeCents: 1500 });
    await h.service.applyCourierEvent(event('order.picked'));
    expect(h.courier.details).toHaveBeenCalledWith({}, 'CB-123');
    expect(h.row).toMatchObject({ status: 'Shipped', courierStatus: 'picked', courierDeliveryFeeCents: 12000, courierCodFeeCents: 1500,
      totalCents: 150000, deliveryCents: 7000 });
    expect((h.service as any).notifications.orderEvent).toHaveBeenCalledTimes(1);
  });

  it('rechecks charges on later hub events and repeated pickup events', async () => {
    const h = booked({ status: 'Shipped', courierStatus: 'picked' });
    h.courier.details.mockResolvedValueOnce({ consignmentId: 'CB-123', deliveryFeeCents: 13000, codFeeCents: 1500 })
      .mockResolvedValueOnce({ consignmentId: 'CB-123', deliveryFeeCents: 16000, codFeeCents: 1500 });
    await h.service.applyCourierEvent(event('order.picked'));
    expect(h.row.courierDeliveryFeeCents).toBe(13000);
    await h.service.applyCourierEvent(event('order.at-the-sorting-hub'));
    expect(h.row).toMatchObject({ status: 'Shipped', courierStatus: 'at_the_sorting_hub', courierDeliveryFeeCents: 16000 });
    expect(h.courier.details).toHaveBeenCalledTimes(2);
    expect((h.service as any).notifications.orderEvent).not.toHaveBeenCalled();
  });

  it('keeps a successful status update when charge lookup fails and safely retries it', async () => {
    const h = booked();
    h.courier.details.mockResolvedValueOnce(null);
    await expect(h.service.applyCourierEvent(event('order.picked'))).rejects.toThrow('charges are not available');
    expect(h.row).toMatchObject({ status: 'Shipped', courierStatus: 'picked', courierDeliveryFeeCents: 7000, courierDeliveryFeePending: true });
    h.courier.details.mockResolvedValueOnce({ consignmentId: 'CB-123', deliveryFeeCents: 14500, codFeeCents: 1500 });
    await h.service.applyCourierEvent(event('order.picked'));
    expect(h.row.courierDeliveryFeeCents).toBe(14500);
    expect(h.row.courierDeliveryFeePending).toBe(false);
    expect((h.service as any).notifications.orderEvent).toHaveBeenCalledTimes(1);
  });

  it('saves available charges and leaves the event retryable when a fee is missing', async () => {
    const h = booked();
    h.courier.details.mockResolvedValueOnce({ consignmentId: 'CB-123', deliveryFeeCents: 9500, codFeeCents: null });
    await expect(h.service.applyCourierEvent(event('order.picked'))).rejects.toThrow('charges are not available');
    expect(h.row).toMatchObject({ status: 'Shipped', courierDeliveryFeeCents: 9500, courierCodFeeCents: 1000 });
  });

  it('preserves fees supplied by the webhook when looking up a missing fee', async () => {
    const h = booked();
    h.courier.details.mockResolvedValueOnce({ consignmentId: 'CB-123', deliveryFeeCents: 7000, codFeeCents: 1500 });
    await h.service.applyCourierEvent(event('order.updated', { delivery_fee: 140 }));
    expect(h.row).toMatchObject({ courierDeliveryFeeCents: 14000, courierCodFeeCents: 1500 });
  });

  it('rejects charges for a different consignment without undoing pickup', async () => {
    const h = booked();
    h.courier.details.mockResolvedValueOnce({ consignmentId: 'other-parcel', deliveryFeeCents: 99900, codFeeCents: 5000 });
    await expect(h.service.applyCourierEvent(event('order.picked'))).rejects.toThrow('different consignment');
    expect(h.row).toMatchObject({ status: 'Shipped', courierDeliveryFeeCents: 7000, courierCodFeeCents: 1000 });
  });

  it('does not replace newer charges with an older callback', async () => {
    const h = booked({ status: 'Shipped', courierStatus: 'in_transit', courierStatusAt: new Date('2026-11-16T11:00:00Z'), courierDeliveryFeeCents: 16000 });
    await h.service.applyCourierEvent(event('order.updated', { delivery_fee: 70, cod_fee: 10 }));
    expect(h.row).toMatchObject({ status: 'Shipped', courierStatus: 'in_transit', courierDeliveryFeeCents: 16000 });
    expect(h.writes).toHaveLength(0);
  });

  it('keeps terminal fulfilment and payment intact while saving corrected fees', async () => {
    const h = booked({ status: 'Delivered', pay: 'Paid', courierStatus: 'updated' });
    await h.service.applyCourierEvent(event('order.updated', { delivery_fee: 150, cod_fee: 15 }));
    expect(h.row).toMatchObject({ status: 'Delivered', pay: 'Paid', courierDeliveryFeeCents: 15000 });
    expect((h.service as any).notifications.orderEvent).not.toHaveBeenCalled();
  });

  it.each(['order.pickup-requested', 'order.assigned-for-pickup', 'order.pickup-failed', 'order.pickup-cancelled'])(
    'does not query measured-weight charges before pickup (%s)', async name => {
      const h = booked();
      await h.service.applyCourierEvent(event(name));
      expect(h.courier.details).not.toHaveBeenCalled();
    },
  );

  it('updates fees on a manual refresh even if the courier status did not change', async () => {
    const h = booked({ status: 'Shipped', courierStatus: 'in_transit' });
    h.courier.details.mockResolvedValueOnce({ consignmentId: 'CB-123', status: 'in_transit', deliveryFeeCents: 17000, codFeeCents: 1500 });
    const response = await h.service.refreshCourier('shop-1', 'order-1');
    expect(response).toMatchObject({ status: 'Shipped', courierDeliveryFee: 170 });
    expect((h.service as any).notifications.orderEvent).not.toHaveBeenCalled();
  });

  it('acknowledges a durably stored event before its charge reconciliation finishes', async () => {
    const h = booked();
    const logged = { id: 'event-1', payload: event('order.picked'), attempts: 0 };
    (h.service as any).db.insert = jest.fn(() => ({ values: () => ({ returning: async () => [logged] }) }));
    let finish!: () => void;
    const processing = jest.spyOn(h.service as any, 'processCourierEvent').mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    await h.service.recordCourierEvent(event('order.picked'));
    expect(processing).toHaveBeenCalledWith(logged);
    finish();
  });

  it('leaves charge failures pending in the event queue and marks a successful retry processed', async () => {
    const h = booked();
    const logged = { id: 'event-1', payload: event('order.picked'), attempts: 0 };
    h.courier.details.mockResolvedValueOnce(null);
    await (h.service as any).processCourierEvent(logged);
    expect(h.writes.at(-1)).toMatchObject({ attempts: 1, lastError: expect.stringContaining('charges are not available') });
    expect(h.writes.at(-1).processedAt).toBeUndefined();
    expect(h.row.status).toBe('Shipped');
    await (h.service as any).processCourierEvent({ ...logged, attempts: 1 });
    expect(h.writes.at(-1)).toMatchObject({ attempts: 2, lastError: null, processedAt: expect.any(Date) });
  });
});
