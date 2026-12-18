import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PaymentMethodResponse } from '../payment-methods.controller';
import type { SettlementStatus } from '../settlement.constants';

/** One online payment method's slice of a payout. */
export class SettlementMethodResponse {
  @ApiProperty({ example: 'mbank' }) code!: string;
  @ApiProperty({ example: 'Mobile banking' }) title!: string;
  @ApiProperty({ description: 'Volume collected through this method' })
  amount!: number;
  @ApiProperty({ example: 3, description: 'Fee % applied to this volume' })
  feePercent!: number;
  @ApiProperty({ description: 'Fee deducted from this volume' })
  fee!: number;
}

/**
 * A receipt in a list: what it is and what it settled, but not the file.
 * The document itself comes from the per-receipt route, because a history
 * carries one row per month and each document is megabytes.
 */
export class SettlementReceiptResponse {
  @ApiPropertyOptional({ description: 'Frozen charge breakdown for this transfer, in major units' })
  breakdown?: {
    collected: number; fees: number; courierDeliveryFee: number;
    resellerMargin: number; chargeShortfall: number; duesDeducted: number;
  };
  @ApiProperty({ description: "Position in this cycle's receipts" })
  index!: number;
  @ApiPropertyOptional({ example: 'bkash-sept-payout.pdf' })
  name?: string;
  @ApiProperty({ description: 'When the operator recorded this transfer' })
  at!: string;
  @ApiProperty({ description: 'What the payout stood at, in major units' })
  payout!: number;
  @ApiProperty({ example: 'application/pdf' })
  mime!: string;
}

/** One receipt, document and all. */
export class SettlementProofResponse extends SettlementReceiptResponse {
  @ApiProperty({
    description: 'The receipt as a base64 data URL',
    example: 'data:application/pdf;base64,…',
  })
  data!: string;
}

/** One payout cycle of a shop, either computed live or a paid snapshot. */
export class SettlementMonthResponse {
  @ApiProperty({
    example: '2026-06',
    description:
      'The payout cycle, named for the month it is paid in ("YYYY-MM"). ' +
      'It covers everything delivered in the calendar month before.',
  })
  period!: string;
  @ApiProperty() ordersCount!: number;
  @ApiProperty({ description: 'All paid orders (every method)' })
  total!: number;
  @ApiProperty({ description: 'Collected by the seller in cash - no payout' })
  cod!: number;
  @ApiProperty({ description: 'Platform-held online and CarryBee COD collections' })
  online!: number;
  @ApiProperty({ description: 'Orders recorded manually (no gateway)' })
  other!: number;
  @ApiProperty({
    type: [SettlementMethodResponse],
    description: 'Per-method breakdown of the online volume',
  })
  methods!: SettlementMethodResponse[];
  @ApiProperty({ description: 'Total fees deducted from the online volume' })
  fees!: number;
  @ApiProperty({ description: 'Latest CarryBee delivery charges deducted at settlement; frozen after payment' })
  courierDeliveryFee!: number;
  @ApiProperty({ description: 'Parcels whose courier delivery charge is not yet available' })
  pendingCourierCharges!: number;
  @ApiProperty({ description: 'Whether courier charges were itemized in this payout record' })
  chargesItemized!: boolean;
  @ApiProperty({ description: 'Per-parcel delivery-charge snapshot' })
  courierCharges!: { orderId?: string; reference?: string; consignmentId: string; deliveryFee: number }[];
  @ApiProperty({
    description: 'Reseller margin withheld in full from supplier receipts',
  })
  resellerMargin!: number;
  @ApiProperty({
    description:
      'Online processing not covered by supplier proceeds; carried as supplier debt',
  })
  processingShortfall!: number;
  @ApiProperty({
    description: 'Platform-held collections minus fees, courier delivery charges and supplier deductions',
  })
  payout!: number;
  @ApiPropertyOptional({
    description:
      'Earlier closed cycles, held under the minimum, that this payout ' +
      'would carry - present on an unpaid cycle only',
  })
  carried?: number;
  @ApiPropertyOptional({
    description:
      'What the shop owes on its service-fee balance today, which would be ' +
      'kept back from this payout - present on an unpaid cycle only',
  })
  duesOutstanding?: number;
  @ApiPropertyOptional({
    description: 'Service-fee balance kept back when this payout was sent',
  })
  duesDeducted?: number;
  @ApiProperty({
    description:
      'What is (or was) actually transferred: the payout, plus anything ' +
      'carried, less the service-fee balance kept back',
  })
  transfer!: number;
  @ApiPropertyOptional({
    description:
      'Net additional transfer when new earnings join an already-paid cycle',
  })
  additionalTransfer?: number;
  @ApiPropertyOptional({
    example: 420,
    description:
      'Payout that has arrived since this cycle was marked paid - present ' +
      'only when a settled cycle has kept taking deliveries',
  })
  unrecorded?: number;
  @ApiPropertyOptional({
    type: [SettlementReceiptResponse],
    description: 'Proof of every transfer recorded against this cycle',
  })
  receipts?: SettlementReceiptResponse[];
  @ApiProperty({
    enum: ['accruing', 'scheduled', 'held', 'due', 'overdue', 'paid', 'none'],
  })
  status!: SettlementStatus;
  @ApiProperty({ example: '2026-07-01', description: 'Payout window opens' })
  windowFrom!: string;
  @ApiProperty({ example: '2026-07-07', description: 'Payout window closes' })
  windowTo!: string;
  @ApiProperty({
    description: 'Start of the covered delivery period, ISO instant',
  })
  coveredFrom!: string;
  @ApiProperty({
    description: 'End of the covered delivery period, ISO instant (exclusive)',
  })
  coveredTo!: string;
  @ApiPropertyOptional() paidAt?: string;
  @ApiPropertyOptional({
    description: 'Cycle of the combined transfer that paid this month',
  })
  paidWithPeriod?: string;
  @ApiPropertyOptional({ description: 'Operator payment reference' })
  note?: string;
}

/** Shop-admin settlements page payload. */
export class ShopSettlementsResponse {
  @ApiProperty({
    type: [PaymentMethodResponse],
    description: 'The live payment-method catalog (for fee copy)',
  })
  methods!: PaymentMethodResponse[];
  @ApiProperty({
    nullable: true,
    description: 'Operator-set info banner; null = default copy',
  })
  banner!: string | null;
  @ApiProperty({ type: [SettlementMonthResponse] })
  months!: SettlementMonthResponse[];
  @ApiProperty({ example: 2000, description: 'The least sent in one payout' })
  minPayout!: number;
  @ApiPropertyOptional({
    description:
      'What the shop is owed from closed cycles while that is still under ' +
      'the minimum - held, and carried into the next payout',
  })
  heldAmount?: number;
}
