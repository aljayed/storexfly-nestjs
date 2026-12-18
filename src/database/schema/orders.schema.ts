import type { CommerceMode } from '../../common/commerce/commerce';
import { relations } from 'drizzle-orm';
import {
  boolean,
  index,
  type AnyPgColumn,
  integer,
  jsonb,
  pgTable,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import {
  cancelReasonEnum,
  mobileBankAppEnum,
  orderStatusEnum,
  paymentStatusEnum,
  salesChannelEnum,
} from './enums';
import { shops } from './shops.schema';
import { customers } from './customers.schema';
import { users } from './users.schema';
import { products } from './products.schema';
import { resellerListings, tradeQuotes } from './commerce.schema';
import { orderAmountAdjustments } from './order-amount-adjustments.schema';

/** Shape of the embedded delivery address (maps to `DeliveryAddress`). */
export interface DeliveryAddressValue {
  line: string;
  area: string;
  pincode: string;
  geo?: { lat: number; lng: number } | { x: number; y: number };
}

/**
 * A buyer order. Maps to `Order` in the design handoff. `reference` is the
 * human-facing id (e.g. "#1042"); the surrogate `id` is the real PK. Money in
 * integer cents. The delivery address is embedded as JSON since it is captured
 * once at checkout and never queried relationally.
 */
export const orders = pgTable(
  'orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    reference: varchar('reference', { length: 16 }).notNull(),
    shopId: uuid('shop_id')
      .notNull()
      .references(() => shops.id, { onDelete: 'cascade' }),
    customerId: uuid('customer_id').references(() => customers.id, {
      onDelete: 'set null',
    }),
    /**
     * The account that placed this, when one was signed in - or was linked to
     * it afterwards by claiming. Null for a genuine guest checkout.
     *
     * This is what "my orders" means. It used to be answered by matching the
     * email stored below, which quietly made an email address the buyer's
     * identity: changing it lost their order history, their verified-purchase
     * reviews and their chat threads in one go. The email stays as a record of
     * what they typed at checkout; who they *are* is this.
     */
    userId: uuid('user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    customerName: varchar('customer_name', { length: 160 }).notNull(),
    email: varchar('email', { length: 320 }).notNull(),
    phone: varchar('phone', { length: 24 }),
    qty: integer('qty').notNull(),
    totalCents: integer('total_cents').notNull(),
    // Delivery charge included in `totalCents` (also present as a line item).
    deliveryCents: integer('delivery_cents').notNull().default(0),
    // Snapshot: changing shop settings never reroutes an existing order.
    deliveryMode: varchar('delivery_mode', { length: 16 }).$type<'manual' | 'carrybee'>(),
    courierBookingState: varchar('courier_booking_state', { length: 16 }).$type<'creating' | 'uncertain'>(),
    status: orderStatusEnum('status').notNull().default('New'),
    pay: paymentStatusEnum('pay').notNull().default('Paid'),
    // Code of the `payment_methods` row the buyer paid with ('cod', 'mbank',
    // an operator-added slug, …); null for orders recorded manually.
    paymentMethod: varchar('payment_method', { length: 40 }),
    mobileBankApp: mobileBankAppEnum('mobile_bank_app'),
    // The part of this order intentionally paid before delivery. Zero means a
    // normal full-payment or full-COD order. `advancePaidAt` distinguishes a
    // requested direct transfer from one the seller has actually confirmed.
    advanceCents: integer('advance_cents').notNull().default(0),
    advancePaidAt: timestamp('advance_paid_at', { withTimezone: true }),
    channel: salesChannelEnum('channel').notNull().default('Store'),
    buyerShop: jsonb('buyer_shop').$type<{ name: string; handle: string; supportPhone?: string; supportEmail?: string }>(),
    resellerShopId: uuid('reseller_shop_id').references(() => shops.id, { onDelete: 'restrict' }),
    resellerListingId: uuid('reseller_listing_id').references((): AnyPgColumn => resellerListings.id, { onDelete: 'restrict' }),
    resellerMarginCents: integer('reseller_margin_cents').notNull().default(0),
    tradeQuoteId: uuid('trade_quote_id').references((): AnyPgColumn => tradeQuotes.id, { onDelete: 'restrict' }),
    commerceMode: varchar('commerce_mode', { length: 16 }).$type<CommerceMode>().notNull().default('retail'),
    address: jsonb('address').$type<DeliveryAddressValue>(),
    // ── Shop coupon the buyer redeemed (null = none) ───────────────
    // The code is copied in so the order still reads correctly after the
    // coupon is edited or deleted; `discountCents` is already subtracted
    // from `totalCents` and also appears as a negative line item.
    couponCode: varchar('coupon_code', { length: 40 }),
    discountCents: integer('discount_cents').notNull().default(0),
    // ── Courier consignment (set when the seller books) ────────────
    // Provider recorded at booking. New parcels use CarryBee; keep historical
    // provider values and consignments intact for order and settlement records.
    courierProvider: varchar('courier_provider', { length: 20 }),
    courierConsignmentId: varchar('courier_consignment_id', { length: 64 }),
    courierTrackingCode: varchar('courier_tracking_code', { length: 64 }),
    // Raw delivery status from the provider ('pending', 'delivered', …).
    courierStatus: varchar('courier_status', { length: 40 }),
    // When the provider stamped that status. Webhooks can arrive out of
    // order, so an event older than what's stored is dropped rather than
    // rolling the order backwards.
    courierStatusAt: timestamp('courier_status_at', { withTimezone: true }),
    // What the courier quoted and what it actually collected at the door.
    // `courierCollectedCents` is the figure a COD settlement should trust -
    // a partial delivery collects less than the order total.
    courierDeliveryFeeCents: integer('courier_delivery_fee_cents'),
    courierCodFeeCents: integer('courier_cod_fee_cents'),
    courierCollectedCents: integer('courier_collected_cents'),
    // Expected cash recorded at booking; distinguishes unpaid COD from an
    // already-paid direct transfer when a callback omits collected_amount.
    courierCollectableCents: integer('courier_collectable_cents'),
    courierDeliveryFeePending: boolean('courier_delivery_fee_pending').notNull().default(false),
    // Why the parcel came back, straight from the courier ('customer refused',
    // …). Set on a return/failed delivery so the seller sees the reason.
    courierFailureReason: varchar('courier_failure_reason', { length: 255 }),
    // When the seller accepted the order. This starts the dispatch clock: the
    // parcel has to reach a courier within `dispatchDays` of it or the order
    // cancels itself. Null on rows placed before the column, and on anything
    // still sitting on 'New'.
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    // When the seller physically handed the parcel over - the moment the
    // order stops being theirs to advance.
    handedOverAt: timestamp('handed_over_at', { withTimezone: true }),
    // When the parcel reached the buyer, as the courier reported it. This is
    // what a payout is scheduled on: money is settled once the goods have
    // arrived, so the settlement cycle an order falls into is decided here
    // rather than by the date of sale. Null on an order that has not arrived,
    // and on a manually delivered one - nobody reports those, so settlement
    // falls back to the handover for them.
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    // ── How an order ended ─────────────────────────────────────────
    // `cancelledAt` is the audit trail for a deadline that ran out; the
    // reason is what the buyer's notification is written from, because "the
    // shop cancelled this" and "the shop never confirmed it" are not the
    // same news. Both null on an order that is still alive.
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    cancelReason: cancelReasonEnum('cancel_reason'),
    // Set on the *replacement* order raised when a delivered order is
    // exchanged, pointing back at the one it replaces. The original moves to
    // 'Exchanged' and keeps its money; this one is born already paid for.
    exchangedFromOrderId: uuid('exchanged_from_order_id'),
    // ── Service fee ────────────────────────────────────────────────
    // The platform's service-fee rate this order was placed under, in basis
    // points. Snapshotted so a later rate change never re-prices a sale that
    // has already happened. Zero on every order placed before the fee
    // existed - those owe nothing.
    platformFeeBp: integer('platform_fee_bp').notNull().default(0),
    // Only meaningful on an order whose money the seller collected themself
    // (cash on delivery, a direct transfer): when a payment from the seller
    // covered the service fee - and, on a reseller order, the reseller's
    // margin - this order left them owing. Null while it is still owed. See
    // ServiceFeesService.
    duesPaidAt: timestamp('dues_paid_at', { withTimezone: true }),
    placedAt: timestamp('placed_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex('orders_trade_quote_unique_idx').on(table.tradeQuoteId),
    index('orders_reseller_shop_idx').on(table.resellerShopId, table.placedAt),
    uniqueIndex('orders_shop_reference_unique_idx').on(
      table.shopId,
      table.reference,
    ),
    index('orders_shop_status_idx').on(table.shopId, table.status),
    index('orders_shop_channel_idx').on(table.shopId, table.channel),
    index('orders_customer_idx').on(table.customerId),
    index('orders_user_idx').on(table.userId, table.placedAt),
    // The deadline sweep asks "which live orders are overdue" every few
    // minutes across every shop at once, so it wants status and age together
    // and without a shop to narrow it first.
    index('orders_status_placed_idx').on(table.status, table.placedAt),
    index('orders_status_confirmed_idx').on(table.status, table.confirmedAt),
  ],
);

/**
 * A normalized line item of an order. The denormalized `name`/`unitPriceCents`
 * preserve the product as it was at purchase time even if the catalog changes.
 */
export const orderItems = pgTable(
  'order_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    productId: uuid('product_id').references(() => products.id, {
      onDelete: 'set null',
    }),
    name: varchar('name', { length: 200 }).notNull(),
    qty: integer('qty').notNull(),
    // Physical units this line took out of stock. Differs from `qty` whenever
    // a multi-buy pack is involved - qty counts picks ("2 × Pack of 3"), this
    // counts the 6 units that actually left the shelf, which is what a
    // cancellation has to give back. Null on rows written before this column;
    // the restock path falls back to `qty` for those.
    units: integer('units'),
    unitPriceCents: integer('unit_price_cents').notNull(),
    // Human-readable snapshot of what was picked at purchase time
    // ("Size: L · Red · Pack of 3") - survives later catalog edits.
    variant: varchar('variant', { length: 240 }),
    // Machine-readable twin of `variant`: the picked `{ groupId: optionId }`
    // map. Only options that track their own stock need it - cancelling an
    // order has to know *which* choice to hand the units back to. Null for
    // lines with no variants (and for orders placed before this column).
    variantPick: jsonb('variant_pick').$type<Record<string, string>>(),
    // Stable id of the exact combination whose stock was moved. Null marks a
    // legacy per-option order, so later catalog migrations cannot restock the
    // wrong inventory model on cancellation.
    variantCombinationId: varchar('variant_combination_id', { length: 24 }),
  },
  (table) => [index('order_items_order_idx').on(table.orderId)],
);

export const ordersRelations = relations(orders, ({ one, many }) => ({
  shop: one(shops, {
    fields: [orders.shopId],
    references: [shops.id],
  }),
  customer: one(customers, {
    fields: [orders.customerId],
    references: [customers.id],
  }),
  items: many(orderItems),
  adjustments: many(orderAmountAdjustments),
}));

export const orderItemsRelations = relations(orderItems, ({ one }) => ({
  order: one(orders, {
    fields: [orderItems.orderId],
    references: [orders.id],
  }),
  product: one(products, {
    fields: [orderItems.productId],
    references: [products.id],
  }),
}));

export type OrderRow = typeof orders.$inferSelect;
export type NewOrderRow = typeof orders.$inferInsert;
export type OrderItemRow = typeof orderItems.$inferSelect;
export type NewOrderItemRow = typeof orderItems.$inferInsert;
